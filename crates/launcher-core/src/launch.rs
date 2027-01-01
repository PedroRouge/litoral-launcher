use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::sync::{mpsc, watch};

use crate::auth::Session;
use crate::error::{Error, Result};
use crate::instance::{self, Instance};
use crate::jvm_flags::{build_flags, parse_custom};
use crate::manifest::{rules_allow, ArgValue, VersionJson};
use crate::paths::Paths;
use crate::util::{no_window, now_ms};

pub const LAUNCHER_NAME: &str = "LitoralLauncher";
pub const LAUNCHER_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LogStream {
    Stdout,
    Stderr,
    Launcher,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogLine {
    pub stream: LogStream,
    pub line: String,
    pub ts_ms: u64,
}

pub type LogTx = mpsc::UnboundedSender<LogLine>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExitInfo {
    pub code: Option<i32>,
    pub playtime_secs: u64,
}

/// Handle to a running game. Cheap to clone.
#[derive(Clone)]
pub struct RunningGame {
    pid: u32,
    kill_tx: mpsc::UnboundedSender<()>,
    exit_rx: watch::Receiver<Option<ExitInfo>>,
}

impl RunningGame {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Ask the supervisor to kill the process. No-op if it already exited.
    pub fn kill(&self) -> Result<()> {
        let _ = self.kill_tx.send(());
        Ok(())
    }

    pub fn is_running(&self) -> bool {
        self.exit_rx.borrow().is_none()
    }

    /// Wait until the game exits.
    pub async fn wait(&self) -> Result<ExitInfo> {
        let mut rx = self.exit_rx.clone();
        loop {
            if let Some(info) = rx.borrow_and_update().clone() {
                return Ok(info);
            }
            rx.changed()
                .await
                .map_err(|_| Error::Task("game supervisor ended unexpectedly".into()))?;
        }
    }
}

fn cp_separator() -> &'static str {
    if cfg!(windows) {
        ";"
    } else {
        ":"
    }
}

fn substitute(s: &str, vars: &HashMap<&str, String>) -> String {
    let mut out = s.to_string();
    for (k, v) in vars {
        out = out.replace(&format!("${{{k}}}"), v);
    }
    out
}

fn expand_args(args: &[ArgValue], vars: &HashMap<&str, String>) -> Vec<String> {
    let mut out = Vec::new();
    for a in args {
        match a {
            ArgValue::Plain(s) => out.push(substitute(s, vars)),
            ArgValue::Conditional { rules, value } => {
                if rules_allow(rules) {
                    out.extend(value.items().into_iter().map(|s| substitute(s, vars)));
                }
            }
        }
    }
    out
}

/// Forge 1.17+ / NeoForge boot through BootstrapLauncher and load a patched client
/// from `libraries/`. The vanilla client jar must stay OFF the classpath there:
/// it would export the same packages as the patched one and fail module resolution.
fn is_module_bootstrap(version: &VersionJson) -> bool {
    version.main_class.to_ascii_lowercase().contains("bootstraplauncher")
}

/// Classpath: applicable library jars (deduplicated) + client jar (not for module bootstrap).
fn build_classpath(paths: &Paths, version: &VersionJson) -> Result<Vec<PathBuf>> {
    let mut seen = HashSet::new();
    let mut cp = Vec::new();
    for lib in version.libraries.iter().filter(|l| l.applicable()) {
        if let Some(f) = lib.artifact() {
            let p = Paths::join_safe(&paths.libraries(), &f.path)?;
            if seen.insert(p.clone()) {
                cp.push(p);
            }
        }
    }
    if !is_module_bootstrap(version) {
        cp.push(paths.client_jar(&version.base_id)?);
    }
    Ok(cp)
}

/// Extract legacy native classifier jars into the instance natives dir.
async fn extract_natives(paths: &Paths, version: &VersionJson, natives_dir: &Path) -> Result<()> {
    let mut jobs: Vec<(PathBuf, Vec<String>)> = Vec::new();
    for lib in version.libraries.iter().filter(|l| l.applicable()) {
        if let Some(f) = lib.native_file() {
            jobs.push((Paths::join_safe(&paths.libraries(), &f.path)?, lib.extract_excludes()));
        }
    }
    let natives_dir = natives_dir.to_path_buf();
    tokio::fs::create_dir_all(&natives_dir).await?;
    tokio::task::spawn_blocking(move || -> Result<()> {
        for (jar, excludes) in jobs {
            let file = std::fs::File::open(&jar)?;
            let mut zip = zip::ZipArchive::new(file)?;
            for i in 0..zip.len() {
                let mut entry = zip.by_index(i)?;
                if entry.is_dir() {
                    continue;
                }
                let Some(rel) = entry.enclosed_name() else {
                    continue;
                };
                let rel_str = rel.to_string_lossy().replace('\\', "/");
                if rel_str.starts_with("META-INF/") || excludes.iter().any(|e| rel_str.starts_with(e.as_str())) {
                    continue;
                }
                let target = natives_dir.join(&rel);
                if let Ok(m) = std::fs::metadata(&target) {
                    if m.len() == entry.size() {
                        continue;
                    }
                }
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let mut out = std::fs::File::create(&target)?;
                std::io::copy(&mut entry, &mut out)?;
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| Error::Task(e.to_string()))?
}

pub(crate) fn emit(tx: &LogTx, stream: LogStream, line: String) {
    let _ = tx.send(LogLine {
        stream,
        line,
        ts_ms: now_ms(),
    });
}

pub(crate) async fn pump<R: AsyncRead + Unpin>(reader: R, stream: LogStream, tx: LogTx) {
    let mut r = BufReader::new(reader);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match r.read_until(b'\n', &mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let text = String::from_utf8_lossy(&buf);
                emit(&tx, stream, text.trim_end_matches(['\r', '\n']).to_string());
            }
        }
    }
}

pub struct LaunchInput<'a> {
    pub paths: &'a Paths,
    pub instance: &'a Instance,
    pub session: &'a Session,
    pub version: &'a VersionJson,
    pub java: &'a Path,
    pub java_major: u32,
    /// Extra JVM system properties, placed right after our own flags.
    pub extra_jvm: &'a [String],
    /// Server to connect to as soon as the game opens (`host` or `host:port`).
    pub join: Option<&'a str>,
}

/// The game arguments that open straight into a server: quick play where the version has it (1.20+),
/// the older `--server` / `--port` pair otherwise.
fn join_args(version: &VersionJson, address: &str) -> Vec<String> {
    let quick = version.arguments.as_ref().is_some_and(|a| {
        a.game.iter().any(|arg| match arg {
            ArgValue::Plain(s) => s == "--quickPlayMultiplayer",
            ArgValue::Conditional { value, .. } => value.items().contains(&"--quickPlayMultiplayer"),
        })
    });
    if quick {
        return vec!["--quickPlayMultiplayer".into(), address.into()];
    }
    let (host, port) = address.split_once(':').unwrap_or((address, "25565"));
    vec!["--server".into(), host.into(), "--port".into(), port.into()]
}

pub async fn launch_game(input: LaunchInput<'_>, log_tx: LogTx) -> Result<RunningGame> {
    let LaunchInput {
        paths,
        instance,
        session,
        version,
        java,
        java_major,
        extra_jvm,
        join,
    } = input;

    if join.is_some_and(|a| !crate::join::address_ok(a)) {
        return Err(Error::Invalid("that is not a valid server address".into()));
    }

    let client_jar = paths.client_jar(&version.base_id)?;
    if !tokio::fs::try_exists(&client_jar).await? {
        return Err(Error::NotFound(format!(
            "client jar for {} (run prepare first)",
            version.id
        )));
    }
    let game_dir = paths.game_dir(&instance.id)?;
    let natives_dir = paths.natives_dir(&instance.id)?;
    tokio::fs::create_dir_all(&game_dir).await?;
    extract_natives(paths, version, &natives_dir).await?;

    let classpath = build_classpath(paths, version)?;
    for p in &classpath {
        if !tokio::fs::try_exists(p).await? {
            return Err(Error::NotFound(format!(
                "classpath entry {} (run prepare first)",
                p.display()
            )));
        }
    }
    let classpath_str = classpath
        .iter()
        .map(|p| p.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(cp_separator());

    let assets_id = version.assets.clone().unwrap_or_else(|| version.asset_index.id.clone());
    let virtual_dir = paths.assets_virtual(&version.asset_index.id);
    let game_assets = if virtual_dir.exists() {
        virtual_dir
    } else {
        paths.assets()
    };

    let mut vars: HashMap<&str, String> = HashMap::new();
    let s = |p: &Path| p.to_string_lossy().into_owned();
    vars.insert("auth_player_name", session.username.clone());
    vars.insert("auth_uuid", session.uuid.clone());
    vars.insert("auth_access_token", session.access_token.clone());
    vars.insert("auth_session", format!("token:{}:{}", session.access_token, session.uuid));
    vars.insert("user_type", session.user_type.clone());
    vars.insert("user_properties", "{}".into());
    vars.insert("clientid", String::new());
    vars.insert("auth_xuid", String::new());
    vars.insert("version_name", version.id.clone());
    vars.insert("version_type", if version.kind.is_empty() { "release".into() } else { version.kind.clone() });
    vars.insert("game_directory", s(&game_dir));
    vars.insert("assets_root", s(&paths.assets()));
    vars.insert("assets_index_name", assets_id);
    vars.insert("game_assets", s(&game_assets));
    vars.insert("natives_directory", s(&natives_dir));
    vars.insert("launcher_name", LAUNCHER_NAME.into());
    vars.insert("launcher_version", LAUNCHER_VERSION.into());
    vars.insert("classpath", classpath_str.clone());
    vars.insert("classpath_separator", cp_separator().into());
    vars.insert("library_directory", s(&paths.libraries()));

    // JVM args: our flags first, then the version's own (they carry -cp / natives path).
    let custom = instance.jvm_args.as_deref().map(parse_custom).unwrap_or_default();
    let mut args = build_flags(instance.ram_mb, java_major, instance.jvm_preset, &custom);
    if let Some(a) = &session.authlib {
        args.extend(a.jvm_args());
    }
    args.extend(extra_jvm.iter().cloned());
    match version.arguments.as_ref() {
        Some(a) if !a.jvm.is_empty() => args.extend(expand_args(&a.jvm, &vars)),
        _ => {
            args.push(format!("-Djava.library.path={}", natives_dir.display()));
            args.push("-cp".into());
            args.push(classpath_str);
        }
    }
    args.push(version.main_class.clone());
    if let Some(a) = version.arguments.as_ref() {
        args.extend(expand_args(&a.game, &vars));
    }
    if let Some(legacy) = version.minecraft_arguments.as_deref() {
        args.extend(legacy.split_whitespace().map(|t| substitute(t, &vars)));
    }
    if let Some(address) = join {
        args.extend(join_args(version, address));
    }

    emit(
        &log_tx,
        LogStream::Launcher,
        format!("Launching {} ({}) with {}", instance.name, version.id, java.display()),
    );

    let mut cmd = tokio::process::Command::new(java);
    cmd.args(&args)
        .current_dir(&game_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(false);
    no_window(&mut cmd);
    let child = cmd
        .spawn()
        .map_err(|e| Error::Java(format!("failed to spawn {}: {e}", java.display())))?;
    Ok(supervise(child, paths, &instance.id, log_tx))
}

/// Takes over a spawned game process: streams its output to `log_tx`, lets it be killed, and when it
/// ends records the playtime and reports the exit. Shared by the Java and the Rust launch.
pub(crate) fn supervise(mut child: tokio::process::Child, paths: &Paths, id: &str, log_tx: LogTx) -> RunningGame {
    let pid = child.id().unwrap_or(0);

    if let Some(out) = child.stdout.take() {
        tokio::spawn(pump(out, LogStream::Stdout, log_tx.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(pump(err, LogStream::Stderr, log_tx.clone()));
    }

    let (kill_tx, mut kill_rx) = mpsc::unbounded_channel::<()>();
    let (exit_tx, exit_rx) = watch::channel::<Option<ExitInfo>>(None);
    let paths = paths.clone();
    let id = id.to_string();
    let started = Instant::now();

    tokio::spawn(async move {
        let status = tokio::select! {
            s = child.wait() => s,
            // `Some(_)` only: once every handle is dropped `recv()` yields `None`, and that must not kill the game.
            Some(_) = kill_rx.recv() => {
                if let Err(e) = child.kill().await {
                    tracing::warn!("kill failed: {e}");
                }
                child.wait().await
            }
        };
        let code = status.ok().and_then(|s| s.code());
        let playtime_secs = started.elapsed().as_secs();
        if let Err(e) = instance::record_session(&paths, &id, playtime_secs).await {
            tracing::warn!("could not record playtime: {e}");
        }
        emit(
            &log_tx,
            LogStream::Launcher,
            format!("Game exited with code {code:?} after {playtime_secs}s"),
        );
        let _ = exit_tx.send(Some(ExitInfo { code, playtime_secs }));
    });

    RunningGame { pid, kill_tx, exit_rx }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn module_bootstrap_detection() {
        let raw: crate::manifest::RawVersion = serde_json::from_str(
            r#"{"id":"x","mainClass":"cpw.mods.bootstraplauncher.BootstrapLauncher",
            "assetIndex":{"id":"1","sha1":"a","size":1,"url":"u"},
            "downloads":{"client":{"sha1":"a","size":1,"url":"u"}}}"#,
        )
        .expect("raw");
        let mut v = crate::manifest::resolve(raw, None).expect("resolve");
        assert!(is_module_bootstrap(&v));
        v.main_class = "net.fabricmc.loader.impl.launch.knot.KnotClient".into();
        assert!(!is_module_bootstrap(&v));
    }

    #[test]
    fn joining_uses_quick_play_only_where_the_version_has_it() {
        let version = |game: &str| {
            let raw: crate::manifest::RawVersion = serde_json::from_str(&format!(
                r#"{{"id":"x","mainClass":"m","assetIndex":{{"id":"1","sha1":"a","size":1,"url":"u"}},
                "downloads":{{"client":{{"sha1":"a","size":1,"url":"u"}}}},"arguments":{{"game":[{game}],"jvm":[]}}}}"#
            ))
            .expect("raw");
            crate::manifest::resolve(raw, None).expect("resolve")
        };
        let modern = version(r#"{"rules":[{"action":"allow","features":{"is_quick_play_multiplayer":true}}],"value":["--quickPlayMultiplayer","${quickPlayMultiplayer}"]}"#);
        assert_eq!(join_args(&modern, "a.example:4000"), ["--quickPlayMultiplayer", "a.example:4000"]);
        let old = version(r#""--username""#);
        assert_eq!(join_args(&old, "a.example:4000"), ["--server", "a.example", "--port", "4000"]);
        assert_eq!(join_args(&old, "a.example"), ["--server", "a.example", "--port", "25565"]);
    }

    #[test]
    fn substitutes_placeholders() {
        let mut v = HashMap::new();
        v.insert("auth_player_name", "Steve".to_string());
        v.insert("game_directory", "C:/g".to_string());
        assert_eq!(
            substitute("--username ${auth_player_name} --dir ${game_directory} ${unknown}", &v),
            "--username Steve --dir C:/g ${unknown}"
        );
    }

    /// A child that lives ~1 s and exits 0 on its own.
    fn short_lived() -> tokio::process::Command {
        #[cfg(windows)]
        let mut c = tokio::process::Command::new("ping");
        #[cfg(windows)]
        c.args(["-n", "2", "127.0.0.1"]);
        #[cfg(not(windows))]
        let mut c = tokio::process::Command::new("sleep");
        #[cfg(not(windows))]
        c.arg("1");
        c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(false);
        c
    }

    #[tokio::test]
    async fn dropping_every_handle_does_not_kill_the_game() {
        let root = std::env::temp_dir().join(format!("ll-sup-{}-a", std::process::id()));
        let (tx, _rx) = mpsc::unbounded_channel();
        let child = short_lived().spawn().expect("spawn");
        let RunningGame { kill_tx, exit_rx, .. } = supervise(child, &Paths::new(root), "inst1", tx);
        drop(kill_tx);
        let mut rx = exit_rx;
        let info = loop {
            if let Some(i) = rx.borrow_and_update().clone() {
                break i;
            }
            rx.changed().await.expect("supervisor alive");
        };
        assert_eq!(info.code, Some(0), "the game must end by itself, not be killed");
    }

    #[tokio::test]
    async fn an_explicit_kill_still_stops_the_game() {
        let root = std::env::temp_dir().join(format!("ll-sup-{}-b", std::process::id()));
        let (tx, _rx) = mpsc::unbounded_channel();
        let child = short_lived().spawn().expect("spawn");
        let game = supervise(child, &Paths::new(root), "inst1", tx);
        game.kill().expect("kill");
        let info = game.wait().await.expect("exit");
        assert_ne!(info.code, Some(0));
    }
}
