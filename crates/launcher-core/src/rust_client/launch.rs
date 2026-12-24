//! Starting an installed Rust client for an instance, and making sense of how it ended.
//!
//! The client is a program of somebody else's: it gets only what it needs to play (the account of
//! the Litoral session and folders inside the launcher's own), it is started without a shell, and
//! the account token is kept out of every log line this launcher writes or forwards.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::catalog::Client;
use super::install::{self, InstallStatus};
use crate::control::Control;
use crate::download::{Progress, ProgressTx};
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

/// The variable the client reads the access token from (it has priority over any flag).
pub const TOKEN_ENV: &str = "LITORAL_ACCESS_TOKEN";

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

/// Arguments of the client (`litoral-rust-client --help`); never the access token. Each value is glued to its flag with `=`, so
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
        // The token is NOT here: a command line can be read by any process of the same user. It goes
        // in the environment of the child (`TOKEN_ENV`), which the client reads before any flag.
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
const BAD_ARGS: ExitIssue = ExitIssue {
    code: "rust_spawn_failed",
    message: "The client did not accept what the launcher passed it (exit code 2). Reinstall the client or update the launcher.",
};
const ASSETS_FAILED: ExitIssue = ExitIssue {
    code: "rust_assets_download_failed",
    message: "The client could not download the game resources. Check the connection and try again.",
};
const CRASHED: ExitIssue = ExitIssue {
    code: "rust_crashed",
    message: "The client stopped with an error. Open the game log for the reason.",
};

/// Exit codes of the client: 0 normal, 1 fatal (see `logs/latest.log`), 2 bad arguments, 3 the
/// resource download failed, 4 no renderer (no Vulkan).
const EXIT_FATAL: i32 = 1;
const EXIT_ARGS: i32 = 2;
const EXIT_INSTALL: i32 = 3;
const EXIT_NO_RENDERER: i32 = 4;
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
    if code == Some(EXIT_NO_RENDERER) {
        return Some(NO_VULKAN);
    }
    let lower = tail.iter().map(|l| l.to_ascii_lowercase()).collect::<Vec<_>>().join("\n");
    if VULKAN_HINTS.iter().any(|h| lower.contains(h)) {
        return Some(NO_VULKAN);
    }
    match code {
        Some(EXIT_ARGS) => return Some(BAD_ARGS),
        Some(EXIT_INSTALL) => return Some(ASSETS_FAILED),
        Some(EXIT_FATAL) => return Some(CRASHED),
        _ => {}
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
    /// Where `logs/latest.log` of the client is, and where its last lines go when the run ended badly.
    game_dir: PathBuf,
    log_tx: Mutex<Option<LogTx>>,
    secrets: Vec<String>,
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
        let issue = classify_exit(exit.code, exit.playtime_secs, &tail);
        let log_tx = self.log_tx.lock().unwrap_or_else(|e| e.into_inner()).take();
        if let (Some(tx), Some(_)) = (log_tx, issue) {
            // The client's own log says why it stopped; its last lines go to the console, masked.
            for line in latest_log_tail(&self.game_dir, &self.secrets, LOG_TAIL_LINES).await {
                emit(&tx, LogStream::Launcher, format!("latest.log: {line}"));
            }
        }
        Ok((exit.clone(), issue))
    }
}

const LOG_TAIL_LINES: usize = 30;

/// The last lines of `<game dir>/logs/latest.log`, with secrets masked. Reads only the end of the file.
async fn latest_log_tail(game_dir: &Path, secrets: &[String], lines: usize) -> Vec<String> {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    const WINDOW: u64 = 64 * 1024;
    let path = game_dir.join("logs").join("latest.log");
    let Ok(mut file) = tokio::fs::File::open(&path).await else { return Vec::new() };
    let Ok(len) = file.metadata().await.map(|m| m.len()) else { return Vec::new() };
    if file.seek(std::io::SeekFrom::Start(len.saturating_sub(WINDOW))).await.is_err() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    if file.take(WINDOW).read_to_end(&mut buf).await.is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let all: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    all[all.len().saturating_sub(lines)..].iter().map(|l| scrub(l, secrets)).collect()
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
    envs: &[(&str, &str)],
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
    // After the clean-up above, which would take the token variable away like any other secret.
    for (k, v) in envs {
        cmd.env(k, v);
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
    let log_tx_for_tail = log_tx.clone();
    let secrets_for_tail = secrets.clone();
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
    Ok(RustGame {
        game,
        tail,
        forwarder: Mutex::new(Some(forwarder)),
        game_dir: cwd.to_path_buf(),
        log_tx: Mutex::new(Some(log_tx_for_tail)),
        secrets: secrets_for_tail,
    })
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
    spawn(paths, &inst.id, &exe, &args, &game_dir, &[(TOKEN_ENV, creds.access_token.as_str())], vec![creds.access_token.clone()], log_tx).await
}

/// Before the first window: the client downloads the game resources of the version (and the ones older
/// versions borrow from) with `--install-only`, so the start is not a window hanging on a download.
/// Reports `INSTALL <percent> <status>` lines as progress of stage `assets` (`bytes_done` = percent of
/// 100, `message` = the client's status). Exit 3 is `rust_assets_download_failed`.
pub(crate) async fn preinstall(
    paths: &Paths,
    inst: &Instance,
    client: &Client,
    control: &Control,
    tx: Option<ProgressTx>,
) -> Result<()> {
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
    let args = [
        "--install-only".to_string(),
        format!("--version={}", inst.mc_version),
        format!("--game-dir={}", game_dir.display()),
        format!("--assets-dir={}", assets_dir.display()),
        format!("--versions-dir={}", versions_dir.display()),
    ];
    run_install_only(&exe, &args, &game_dir, control, tx).await
}

async fn run_install_only(exe: &Path, args: &[String], cwd: &Path, control: &Control, tx: Option<ProgressTx>) -> Result<()> {
    let mut cmd = tokio::process::Command::new(exe);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (name, _) in std::env::vars_os().filter_map(|(k, v)| k.into_string().ok().map(|k| (k, v))) {
        if secret_looking(&name) {
            cmd.env_remove(&name);
        }
    }
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Error::rust("rust_missing_binary", format!("{} is not there", exe.display())),
        _ => Error::rust("rust_spawn_failed", format!("could not start {}: {e}", exe.display())),
    })?;
    let stdout = child.stdout.take().ok_or_else(|| Error::rust("rust_spawn_failed", "no output from the client"))?;
    let stderr = child.stderr.take().ok_or_else(|| Error::rust("rust_spawn_failed", "no output from the client"))?;
    // What the client says when it fails; only the last line is kept.
    let err_task = tokio::spawn(async move {
        let mut last = String::new();
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            if !l.trim().is_empty() {
                last = l;
            }
        }
        last
    });
    let mut lines = BufReader::new(stdout).lines();
    loop {
        tokio::select! {
            _ = control.interrupted() => {
                if control.is_cancelled() {
                    let _ = child.kill().await;
                    return Err(Error::Cancelled);
                }
                // Paused: the download of the client cannot be held, only stopped; wait here until resumed.
                control.ready().await?;
            }
            line = lines.next_line() => match line {
                Ok(Some(l)) => {
                    if let Some((pct, status)) = parse_install_line(&l) {
                        if let Some(tx) = &tx {
                            let _ = tx.send(Progress {
                                stage: "assets".into(),
                                bytes_done: pct,
                                bytes_total: 100,
                                files_done: 0,
                                files_total: 0,
                                message: Some(status),
                            });
                        }
                    }
                }
                _ => break,
            },
        }
    }
    let status = child.wait().await?;
    let detail = tokio::time::timeout(Duration::from_secs(2), err_task).await.ok().and_then(|r| r.ok()).unwrap_or_default();
    match status.code() {
        Some(0) => Ok(()),
        Some(EXIT_INSTALL) => Err(Error::rust(
            "rust_assets_download_failed",
            if detail.is_empty() { "the game resources could not be downloaded".to_string() } else { detail },
        )),
        other => Err(Error::rust("rust_spawn_failed", format!("the client ended while preparing its resources (exit code {other:?})"))),
    }
}

/// `INSTALL 42 downloading assets` -> `(42, "downloading assets")`.
fn parse_install_line(line: &str) -> Option<(u64, String)> {
    let rest = line.trim().strip_prefix("INSTALL ")?;
    let (pct, status) = rest.split_once(' ').unwrap_or((rest, ""));
    let pct: u64 = pct.parse().ok()?;
    Some((pct.min(100), status.trim().chars().take(120).collect()))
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
                "--quick-access-multiplayer=play.example:25565",
            ]
        );
        assert_eq!(args_for(&creds(), None).len(), 8, "no server, no quick access");
        for joined in [args_for(&creds(), Some("play.example")), args_for(&creds(), None)] {
            assert!(joined.iter().all(|a| !a.contains(TOKEN) && !a.starts_with("--access-token")), "the token is not on the command line");
        }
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
        assert!(shown.contains("--username=Steve"));
        assert_eq!(redacted(&["--access-token=abc".to_string()]), "--access-token=<hidden>", "a flag from somewhere else is masked too");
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
        // The client's own exit codes.
        assert_eq!(classify_exit(Some(4), 1, &[]), Some(NO_VULKAN), "no renderer");
        assert_eq!(classify_exit(Some(4), 900, &[]), Some(NO_VULKAN));
        assert_eq!(classify_exit(Some(1), 2, &[]), Some(CRASHED), "fatal, whatever the time");
        assert_eq!(classify_exit(Some(2), 1, &[]).map(|i| i.code), Some("rust_spawn_failed"));
        assert_eq!(classify_exit(Some(3), 1, &[]).map(|i| i.code), Some("rust_assets_download_failed"));
        assert_eq!(classify_exit(Some(0), 1, &[]), None, "closing the window is a clean exit");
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
        let game = spawn(&paths, "ghost", &exe, &args, &dir, &[], vec![TOKEN.to_string()], tx).await.unwrap();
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
        let e = spawn(&Paths::new(dir.clone()), "ghost", &dir.join("nope.exe"), &[], &dir, &[], vec![], tx).await.err().expect("fails");
        assert!(e.is_rust("rust_missing_binary"), "{e}");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A command that prints the token variable it was given.
    fn print_env_command() -> (PathBuf, Vec<String>) {
        if cfg!(windows) {
            (PathBuf::from("cmd.exe"), vec!["/C".into(), format!("echo got=%{TOKEN_ENV}%")])
        } else {
            (PathBuf::from("/bin/sh"), vec!["-c".into(), format!("echo got=${TOKEN_ENV}")])
        }
    }

    #[tokio::test]
    async fn the_token_reaches_the_client_by_environment_and_stays_masked_in_the_console() {
        let dir = crate::util::scratch("rustenv");
        std::fs::create_dir_all(&dir).unwrap();
        let paths = Paths::new(dir.clone());
        let (exe, args) = print_env_command();
        // The command line does not hold it.
        assert!(args.iter().all(|a| !a.contains(TOKEN)));
        let (tx, mut rx) = mpsc::unbounded_channel();
        // Even if this very process had a secret-looking variable of the same name, the one given wins.
        let game = spawn(&paths, "ghost", &exe, &args, &dir, &[(TOKEN_ENV, TOKEN)], vec![TOKEN.to_string()], tx).await.unwrap();
        let (exit, _) = game.finish().await.unwrap();
        assert_eq!(exit.code, Some(0));
        let mut all = Vec::new();
        while let Ok(l) = rx.try_recv() {
            all.push(l.line);
        }
        let text = all.join("\n");
        assert!(text.contains("got=<hidden>"), "the client got a value, and the console shows it masked: {text}");
        assert!(!text.contains(TOKEN), "{text}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn without_the_variable_given_the_client_gets_none() {
        let dir = crate::util::scratch("rustenv-none");
        std::fs::create_dir_all(&dir).unwrap();
        let paths = Paths::new(dir.clone());
        let (exe, args) = print_env_command();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let game = spawn(&paths, "ghost", &exe, &args, &dir, &[], vec![], tx).await.unwrap();
        game.finish().await.unwrap();
        let mut all = Vec::new();
        while let Ok(l) = rx.try_recv() {
            all.push(l.line);
        }
        assert!(!all.join("\n").contains(&format!("got={TOKEN}")));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn the_install_only_lines_are_read() {
        assert_eq!(parse_install_line("INSTALL 42 downloading assets"), Some((42, "downloading assets".into())));
        assert_eq!(parse_install_line("INSTALL 100 done\r"), Some((100, "done".into())));
        assert_eq!(parse_install_line("INSTALL 250 x"), Some((100, "x".into())));
        assert_eq!(parse_install_line("INSTALL 7"), Some((7, String::new())));
        assert_eq!(parse_install_line("INSTALL x y"), None);
        assert_eq!(parse_install_line("something else"), None);
    }

    /// A stand-in for the client: prints install lines and exits with a code.
    fn script(lines: &[&str], code: i32) -> (PathBuf, Vec<String>) {
        if cfg!(windows) {
            let mut cmd = lines.iter().map(|l| format!("echo {l}")).collect::<Vec<_>>().join(" & ");
            if !cmd.is_empty() {
                cmd.push_str(" & ");
            }
            cmd.push_str(&format!("exit /b {code}"));
            (PathBuf::from("cmd.exe"), vec!["/C".into(), cmd])
        } else {
            let mut cmd = lines.iter().map(|l| format!("echo '{l}'")).collect::<Vec<_>>().join("; ");
            cmd.push_str(&format!("; exit {code}"));
            (PathBuf::from("/bin/sh"), vec!["-c".into(), cmd])
        }
    }

    #[tokio::test]
    async fn the_resources_download_reports_progress_and_a_failure_is_its_own_error() {
        let dir = crate::util::scratch("rustpre");
        std::fs::create_dir_all(&dir).unwrap();
        let (exe, args) = script(&["INSTALL 10 assets", "INSTALL 55 version", "INSTALL 100 done"], 0);
        let (tx, mut rx) = mpsc::unbounded_channel();
        run_install_only(&exe, &args, &dir, &Control::default(), Some(tx)).await.expect("exit 0 is fine");
        let mut seen = Vec::new();
        while let Ok(p) = rx.try_recv() {
            assert_eq!((p.stage.as_str(), p.bytes_total), ("assets", 100));
            seen.push(p.bytes_done);
        }
        assert_eq!(seen, [10, 55, 100]);

        let (exe, args) = script(&["INSTALL 5 assets"], 3);
        let e = run_install_only(&exe, &args, &dir, &Control::default(), None).await.unwrap_err();
        assert!(e.is_rust("rust_assets_download_failed"), "{e}");
        let (exe, args) = script(&[], 2);
        let e = run_install_only(&exe, &args, &dir, &Control::default(), None).await.unwrap_err();
        assert!(e.is_rust("rust_spawn_failed"), "{e}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_cancelled_resources_download_stops_the_client() {
        let dir = crate::util::scratch("rustpre-cancel");
        std::fs::create_dir_all(&dir).unwrap();
        let (exe, args) = if cfg!(windows) {
            (PathBuf::from("cmd.exe"), vec!["/C".to_string(), "ping -n 30 127.0.0.1 > nul".to_string()])
        } else {
            (PathBuf::from("/bin/sleep"), vec!["30".to_string()])
        };
        let control = Control::default();
        let c2 = control.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            c2.cancel();
        });
        let t = std::time::Instant::now();
        let e = run_install_only(&exe, &args, &dir, &control, None).await.unwrap_err();
        assert!(matches!(e, Error::Cancelled), "{e}");
        assert!(t.elapsed() < Duration::from_secs(10));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn the_last_lines_of_the_client_log_are_read_masked() {
        let dir = crate::util::scratch("rustlog");
        std::fs::create_dir_all(dir.join("logs")).unwrap();
        let body: String = (0..100).map(|i| format!("line {i}\n")).collect::<String>() + &format!("token {TOKEN} leaked\n");
        std::fs::write(dir.join("logs").join("latest.log"), body).unwrap();
        let tail = latest_log_tail(&dir, &[TOKEN.to_string()], 5).await;
        assert_eq!(tail.len(), 5);
        assert_eq!(tail.last().unwrap(), "token <hidden> leaked");
        assert!(latest_log_tail(&dir.join("nope"), &[], 5).await.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
