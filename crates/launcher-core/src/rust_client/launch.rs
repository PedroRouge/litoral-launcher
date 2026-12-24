//! Starting an installed Rust client for an instance, and making sense of how it ended.
//!
//! The client is a program of somebody else's: it gets only what it needs to play (the account of
//! the Litoral session and folders inside the launcher's own), it is started without a shell, and
//! the account token is kept out of every log line this launcher writes or forwards.

use std::collections::VecDeque;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::catalog::Client;
use super::install::{self, InstallStatus};
use crate::error::{Error, Result};
use crate::instance::Instance;
use crate::launch::{emit, supervise, ExitInfo, LogLine, LogStream, LogTx, RunningGame};
use crate::paths::Paths;
use crate::util::no_window;

/// The session of a Litoral account, as the client takes it.
#[derive(Clone)]
pub struct Credentials {
    pub username: String,
    /// 32 hex characters, or with dashes.
    pub uuid: String,
    pub access_token: String,
    /// Yggdrasil API root of the account server (`https://host/yggdrasil/`).
    pub auth_server: String,
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("username", &self.username)
            .field("uuid", &self.uuid)
            .field("access_token", &"<hidden>")
            .field("auth_server", &self.auth_server)
            .finish()
    }
}

/// An account server the client may be pointed at: https, or http on this very computer.
pub fn auth_root(root: &str) -> Result<String> {
    let bad = || Error::rust("rust_auth_server_invalid", "the account server must be an https address");
    let url = reqwest::Url::parse(root.trim()).map_err(|_| bad())?;
    let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    let scheme_ok = url.scheme() == "https" || (url.scheme() == "http" && loopback);
    if !scheme_ok || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err(bad());
    }
    let mut out = url.to_string();
    if !out.ends_with('/') {
        out.push('/');
    }
    Ok(out)
}

fn uuid_ok(u: &str) -> bool {
    let hex = |s: &str| s.chars().all(|c| c.is_ascii_hexdigit());
    match u.len() {
        32 => hex(u),
        36 => u.split('-').map(str::len).eq([8, 4, 4, 4, 12]) && hex(&u.replace('-', "")),
        _ => false,
    }
}

impl Credentials {
    /// Checks what is about to go on a command line and returns the account server in its final form.
    pub fn checked(&self) -> Result<String> {
        let bad = |what: &str| Error::rust("rust_account_invalid", format!("the Litoral session has an invalid {what}"));
        if self.username.is_empty() || self.username.chars().count() > 32 || self.username.chars().any(char::is_control) {
            return Err(bad("name"));
        }
        if !uuid_ok(&self.uuid) {
            return Err(bad("id"));
        }
        let t = &self.access_token;
        if t.is_empty() || t.len() > 4096 || t.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(bad("token"));
        }
        auth_root(&self.auth_server)
    }
}

/// Everything that goes on the command line.
pub struct Spec<'a> {
    pub mc_version: &'a str,
    pub game_dir: &'a Path,
    pub assets_dir: &'a Path,
    pub versions_dir: &'a Path,
    pub auth_server: &'a str,
    pub creds: &'a Credentials,
    pub join: Option<&'a str>,
}

/// Arguments of the client (`litoral-rust-client --help`). Each value is glued to its flag with `=`, so
/// a value that looks like a flag (a player called `--version`) can only ever be a value.
pub fn build_args(s: &Spec<'_>) -> Vec<String> {
    let mut a = vec![
        format!("--version={}", s.mc_version),
        format!("--game-dir={}", s.game_dir.display()),
        format!("--assets-dir={}", s.assets_dir.display()),
        format!("--versions-dir={}", s.versions_dir.display()),
        // This launcher decides which build is installed.
        "--no-update".to_string(),
        format!("--auth-server={}", s.auth_server),
        format!("--username={}", s.creds.username),
        format!("--uuid={}", s.creds.uuid),
        format!("--access-token={}", s.creds.access_token),
    ];
    if let Some(addr) = s.join {
        a.push(format!("--quick-access-multiplayer={addr}"));
    }
    a
}

/// The command line as it may be written down: the token is never in it.
pub fn redacted(args: &[String]) -> String {
    args.iter()
        .map(|a| if a.starts_with("--access-token=") { "--access-token=<hidden>" } else { a.as_str() })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Replaces every secret in a line of the client's output.
fn scrub(line: &str, secrets: &[String]) -> String {
    let mut out = line.to_string();
    for s in secrets.iter().filter(|s| s.len() >= 6) {
        if out.contains(s.as_str()) {
            out = out.replace(s.as_str(), "<hidden>");
        }
    }
    out
}

/// Why a run that did not end well did, with a stable code the interface turns into text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExitIssue {
    pub code: &'static str,
    /// English, for the console; the interface has both languages.
    pub message: &'static str,
}

const NO_VULKAN: ExitIssue = ExitIssue {
    code: "rust_no_vulkan",
    message: "The graphics card or its driver does not offer Vulkan. Update the graphics driver and try again.",
};
const MISSING_LIBRARY: ExitIssue = ExitIssue {
    code: "rust_missing_library",
    message: "The client could not load a library it needs. Reinstall it, or install the Visual C++ runtime.",
};
const EARLY_EXIT: ExitIssue = ExitIssue {
    code: "rust_early_exit",
    message: "The client closed right after starting. Open the game log for the reason.",
};
const CRASHED: ExitIssue = ExitIssue {
    code: "rust_crashed",
    message: "The client stopped with an error. Open the game log for the reason.",
};

/// Windows: STATUS_DLL_NOT_FOUND.
const WIN_DLL_NOT_FOUND: i32 = 0xC000_0135_u32 as i32;
/// A run that ends in error before this is a start-up failure.
const EARLY_SECS: u64 = 10;

const VULKAN_HINTS: &[&str] = &[
    "vk_error_incompatible_driver",
    "vk_error_initialization_failed",
    "vk_error_extension_not_present",
    "vkcreateinstance",
    "failed to load vulkan",
    "vulkan-1.dll",
    "libvulkan",
    "no suitable gpu",
    "no suitable adapter",
    "no vulkan",
    "vulkan is not",
];

/// How a run ended. `None` for a clean exit; the caller does not call this for a run the player stopped.
pub fn classify_exit(code: Option<i32>, secs: u64, tail: &[String]) -> Option<ExitIssue> {
    if code == Some(0) {
        return None;
    }
    if code == Some(WIN_DLL_NOT_FOUND) {
        return Some(MISSING_LIBRARY);
    }
    let lower = tail.iter().map(|l| l.to_ascii_lowercase()).collect::<Vec<_>>().join("\n");
    if VULKAN_HINTS.iter().any(|h| lower.contains(h)) {
        return Some(NO_VULKAN);
    }
    if secs < EARLY_SECS {
        return Some(EARLY_EXIT);
    }
    Some(CRASHED)
}

const TAIL_LINES: usize = 120;

/// A running Rust client. Cheap to share through [`RustGame::game`].
pub struct RustGame {
    game: RunningGame,
    tail: Arc<Mutex<VecDeque<String>>>,
    forwarder: Mutex<Option<JoinHandle<()>>>,
}

impl RustGame {
    /// The process handle the launcher keeps to kill it and to know it is running.
    pub fn game(&self) -> RunningGame {
        self.game.clone()
    }

    /// Waits for the client to end. The issue is `None` for a clean exit (a killed run is the caller's to tell apart).
    pub async fn finish(&self) -> Result<(ExitInfo, Option<ExitIssue>)> {
        let exit = self.game.wait().await?;
        let forwarder = self.forwarder.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let Some(f) = forwarder {
            // The last lines are still on their way when the process is gone; never wait long for them.
            let _ = tokio::time::timeout(Duration::from_secs(3), f).await;
        }
        let tail: Vec<String> = self.tail.lock().unwrap_or_else(|e| e.into_inner()).iter().cloned().collect();
        Ok((exit.clone(), classify_exit(exit.code, exit.playtime_secs, &tail)))
    }
}

/// Environment variables that look like secrets are not handed to the client.
fn secret_looking(name: &str) -> bool {
    let n = name.to_ascii_uppercase();
    ["TOKEN", "SECRET", "PASSWORD", "API_KEY", "APIKEY", "CREDENTIAL"].iter().any(|w| n.contains(w))
}

/// Starts `exe` with `args` and supervises it. Nothing about the account may reach the log: `secrets`
/// are masked in every line of output.
pub(crate) async fn spawn(
    paths: &Paths,
    instance_id: &str,
    exe: &Path,
    args: &[String],
    cwd: &Path,
    secrets: Vec<String>,
    log_tx: LogTx,
) -> Result<RustGame> {
    let mut cmd = tokio::process::Command::new(exe);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false);
    for (name, _) in std::env::vars_os().filter_map(|(k, v)| k.into_string().ok().map(|k| (k, v))) {
        if secret_looking(&name) {
            cmd.env_remove(&name);
        }
    }
    no_window(&mut cmd);
    let child = cmd.spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Error::rust("rust_missing_binary", format!("{} is not there", exe.display())),
        _ => Error::rust("rust_spawn_failed", format!("could not start {}: {e}", exe.display())),
    })?;

    // Between the process and the console: masks secrets and keeps the last lines for `finish`.
    let tail = Arc::new(Mutex::new(VecDeque::with_capacity(TAIL_LINES)));
    let (itx, mut irx) = mpsc::unbounded_channel::<LogLine>();
    let keep = tail.clone();
    let forwarder = tokio::spawn(async move {
        while let Some(mut line) = irx.recv().await {
            line.line = scrub(&line.line, &secrets);
            if line.stream != LogStream::Launcher {
                let mut t = keep.lock().unwrap_or_else(|e| e.into_inner());
                if t.len() == TAIL_LINES {
                    t.pop_front();
                }
                t.push_back(line.line.clone());
            }
            let _ = log_tx.send(line);
        }
    });
    let game = supervise(child, paths, instance_id, itx);
    Ok(RustGame { game, tail, forwarder: Mutex::new(Some(forwarder)) })
}

/// Starts the installed client of `client` for a Rust instance.
pub(crate) async fn start(
    paths: &Paths,
    inst: &Instance,
    client: &Client,
    creds: Credentials,
    join: Option<&str>,
    log_tx: LogTx,
) -> Result<RustGame> {
    let auth_server = creds.checked()?;
    if join.is_some_and(|a| !crate::join::address_ok(a)) {
        return Err(Error::Invalid("that is not a valid server address".into()));
    }
    if inst.mc_version.is_empty() || !client.versions.iter().any(|v| v.mc == inst.mc_version) {
        return Err(Error::rust("rust_version_unavailable", format!("{} has no build for Minecraft {}", client.name, inst.mc_version)));
    }
    let (os, arch) = install::host();
    let build = install::pick_build(client, os, arch)
        .ok_or_else(|| Error::rust("rust_unsupported_platform", format!("{} has no build for {os} {arch}", client.name)))?;
    if !matches!(install::status(paths, client).await, InstallStatus::Installed { .. }) {
        return Err(Error::rust("rust_not_installed", format!("{} is not installed", client.name)));
    }
    let exe = install::exe_path(paths, client, build)?;

    let shared = paths.rust_shared(&client.id);
    let game_dir = paths.game_dir(&inst.id)?;
    let (assets_dir, versions_dir) = (shared.join("assets"), shared.join("versions"));
    for d in [&game_dir, &assets_dir, &versions_dir] {
        tokio::fs::create_dir_all(d).await?;
    }
    let args = build_args(&Spec {
        mc_version: &inst.mc_version,
        game_dir: &game_dir,
        assets_dir: &assets_dir,
        versions_dir: &versions_dir,
        auth_server: &auth_server,
        creds: &creds,
        join,
    });
    emit(
        &log_tx,
        LogStream::Launcher,
        format!("Launching {} ({}) with {} {}", inst.name, inst.mc_version, client.name, client.tag),
    );
    tracing::info!(exe = %exe.display(), args = %redacted(&args), "starting the rust client");
    spawn(paths, &inst.id, &exe, &args, &game_dir, vec![creds.access_token.clone()], log_tx).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const TOKEN: &str = "tok-SECRET-0123456789abcdef";

    fn creds() -> Credentials {
        Credentials {
            username: "Steve".into(),
            uuid: "5627dd98e6be3c21b8a8e92344183641".into(),
            access_token: TOKEN.into(),
            auth_server: "https://litoral.example/yggdrasil".into(),
        }
    }

    fn args_for(c: &Credentials, join: Option<&str>) -> Vec<String> {
        let root = auth_root(&c.auth_server).unwrap();
        build_args(&Spec {
            mc_version: "26.3",
            game_dir: &PathBuf::from("D:/L/instances/a/minecraft"),
            assets_dir: &PathBuf::from("D:/L/rust/litoral-rust-client/assets"),
            versions_dir: &PathBuf::from("D:/L/rust/litoral-rust-client/versions"),
            auth_server: &root,
            creds: c,
            join,
        })
    }

    #[test]
    fn the_command_line_has_the_flags_of_the_client_and_nothing_else() {
        let a = args_for(&creds(), Some("play.example:25565"));
        assert_eq!(
            a,
            [
                "--version=26.3",
                "--game-dir=D:/L/instances/a/minecraft",
                "--assets-dir=D:/L/rust/litoral-rust-client/assets",
                "--versions-dir=D:/L/rust/litoral-rust-client/versions",
                "--no-update",
                "--auth-server=https://litoral.example/yggdrasil/",
                "--username=Steve",
                "--uuid=5627dd98e6be3c21b8a8e92344183641",
                &format!("--access-token={TOKEN}"),
                "--quick-access-multiplayer=play.example:25565",
            ]
        );
        assert_eq!(args_for(&creds(), None).len(), 9, "no server, no quick access");
    }

    #[test]
    fn a_value_that_looks_like_a_flag_stays_a_value() {
        let mut c = creds();
        c.username = "--version".into();
        let a = args_for(&c, Some("--help"));
        assert!(a.contains(&"--username=--version".to_string()));
        assert!(a.iter().all(|x| x.starts_with("--")), "every argument is one flag with its value attached");
        assert!(a.contains(&"--quick-access-multiplayer=--help".to_string()));
    }

    #[test]
    fn the_token_is_never_in_what_is_written_down() {
        let a = args_for(&creds(), None);
        let shown = redacted(&a);
        assert!(!shown.contains(TOKEN), "{shown}");
        assert!(shown.contains("--access-token=<hidden>"));
        assert!(shown.contains("--username=Steve"));
        let debug = format!("{:?}", creds());
        assert!(!debug.contains(TOKEN), "{debug}");
        assert_eq!(scrub(&format!("sent {TOKEN} to server"), &[TOKEN.to_string()]), "sent <hidden> to server");
    }

    #[test]
    fn the_account_server_must_be_https_or_this_computer() {
        assert_eq!(auth_root("https://a.example/yggdrasil").unwrap(), "https://a.example/yggdrasil/");
        assert_eq!(auth_root("http://127.0.0.1:8799/yggdrasil/").unwrap(), "http://127.0.0.1:8799/yggdrasil/");
        for bad in [
            "http://a.example/yggdrasil/",
            "ftp://a.example/",
            "file:///C:/x",
            "https://user:pw@a.example/",
            "https://a.example/?x=1",
            "a.example/yggdrasil",
            "",
        ] {
            assert!(auth_root(bad).unwrap_err().is_rust("rust_auth_server_invalid"), "{bad}");
        }
    }

    #[test]
    fn a_session_with_odd_values_is_refused_before_anything_starts() {
        assert!(creds().checked().is_ok());
        for mutate in [
            (|c: &mut Credentials| c.username = String::new()) as fn(&mut Credentials),
            |c| c.username = "a\nb".into(),
            |c| c.uuid = "not-a-uuid".into(),
            |c| c.uuid = "zz27dd98e6be3c21b8a8e92344183641".into(),
            |c| c.access_token = String::new(),
            |c| c.access_token = "a b".into(),
            |c| c.access_token = "a\nb".into(),
            |c| c.auth_server = "http://evil.example/".into(),
        ] {
            let mut c = creds();
            mutate(&mut c);
            assert!(c.checked().is_err());
        }
        let mut dashed = creds();
        dashed.uuid = "5627dd98-e6be-3c21-b8a8-e92344183641".into();
        assert!(dashed.checked().is_ok());
    }

    fn lines(l: &[&str]) -> Vec<String> {
        l.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn exits_are_told_apart() {
        assert_eq!(classify_exit(Some(0), 3600, &[]), None);
        assert_eq!(classify_exit(Some(WIN_DLL_NOT_FOUND), 1, &[]), Some(MISSING_LIBRARY));
        assert_eq!(classify_exit(Some(101), 2, &lines(&["INFO start", "ERROR vkCreateInstance failed: VK_ERROR_INCOMPATIBLE_DRIVER"])), Some(NO_VULKAN));
        assert_eq!(classify_exit(Some(1), 400, &lines(&["Failed to load Vulkan library"])), Some(NO_VULKAN), "Vulkan is told apart however long it ran");
        assert_eq!(classify_exit(Some(101), 3, &lines(&["panic"])), Some(EARLY_EXIT));
        assert_eq!(classify_exit(Some(101), 900, &lines(&["panic"])), Some(CRASHED));
        assert_eq!(classify_exit(None, 900, &[]), Some(CRASHED), "ended by a signal");
    }

    #[test]
    fn secret_looking_variables_are_recognised() {
        assert!(secret_looking("GITHUB_TOKEN") && secret_looking("my_api_key") && secret_looking("DB_PASSWORD"));
        assert!(!secret_looking("PATH") && !secret_looking("SystemRoot") && !secret_looking("LOCALAPPDATA"));
    }

    fn echo_command(word: &str) -> (PathBuf, Vec<String>) {
        if cfg!(windows) {
            (PathBuf::from("cmd.exe"), vec!["/C".into(), "echo".into(), word.into()])
        } else {
            (PathBuf::from("/bin/echo"), vec![word.into()])
        }
    }

    #[tokio::test]
    async fn the_client_output_reaches_the_console_without_the_token() {
        let dir = crate::util::scratch("rustrun");
        std::fs::create_dir_all(&dir).unwrap();
        let paths = Paths::new(dir.clone());
        let (exe, args) = echo_command(&format!("hello {TOKEN} bye"));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let game = spawn(&paths, "ghost", &exe, &args, &dir, vec![TOKEN.to_string()], tx).await.unwrap();
        let (exit, issue) = game.finish().await.unwrap();
        assert_eq!(exit.code, Some(0));
        assert_eq!(issue, None);
        let mut all = Vec::new();
        while let Ok(l) = rx.try_recv() {
            all.push(l.line);
        }
        let text = all.join("\n");
        assert!(text.contains("hello <hidden> bye"), "{text}");
        assert!(!text.contains(TOKEN), "{text}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_program_that_is_not_there_is_a_clear_error() {
        let dir = crate::util::scratch("rustrun-missing");
        std::fs::create_dir_all(&dir).unwrap();
        let (tx, _rx) = mpsc::unbounded_channel();
        let e = spawn(&Paths::new(dir.clone()), "ghost", &dir.join("nope.exe"), &[], &dir, vec![], tx).await.err().expect("fails");
        assert!(e.is_rust("rust_missing_binary"), "{e}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
