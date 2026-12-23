//! Minecraft servers the player hosts on their own PC (vanilla server jar, one folder per server).
//!
//! Friends sign in with their Litoral account, so the server runs authlib-injector against the same
//! account server unless the host chooses to let anyone in. Reaching it from outside is the job of
//! `tunnel`; this module only knows how to create, configure, start and stop the process.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, watch};

use crate::download::{DownloadTask, Downloader, ProgressTx, Tracker};
use crate::error::{Error, Result};
use crate::instance::Loader;
use crate::serverfiles;
use crate::jvm_flags::{build_flags, JvmPreset};
use crate::launch::{emit, pump, LogStream, LogTx};
use crate::manifest::FileRef;
use crate::paths::{validate_instance_id, Paths};
use crate::util::{no_window, now_ms, write_atomic};

pub const DEFAULT_PORT: u16 = 25565;
const MAX_NAME: usize = 40;
const MAX_PLAYERS: u32 = 20;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedServer {
    pub id: String,
    pub name: String,
    pub mc_version: String,
    pub ram_mb: u32,
    /// Local port the server listens on; the tunnel points here.
    pub port: u16,
    /// Only Litoral accounts can join (server verifies them through authlib-injector).
    pub litoral_only: bool,
    pub max_players: u32,
    pub created_ms: u64,
    /// Mod loader of the server; vanilla for servers made before loaders were supported.
    #[serde(default = "vanilla")]
    pub loader: Loader,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loader_version: Option<String>,
    /// Client-only mods of the instance that were left out of the server.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped_mods: Vec<String>,
    /// Instance the server was made from; its mods are kept in step with it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_instance_id: Option<String>,
    /// Start it again when it crashes.
    #[serde(default = "yes")]
    pub auto_restart: bool,
    /// Hours between automatic world copies (one more is made on stop); 0 turns them off.
    #[serde(default = "default_backup_hours")]
    pub backup_hours: u32,
}

pub const DEFAULT_BACKUP_HOURS: u32 = 3;
pub const MAX_BACKUP_HOURS: u32 = 24;

fn default_backup_hours() -> u32 {
    DEFAULT_BACKUP_HOURS
}

fn yes() -> bool {
    true
}

fn vanilla() -> Loader {
    Loader::Vanilla
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewServer {
    pub name: String,
    pub mc_version: String,
    pub ram_mb: u32,
    pub litoral_only: bool,
    /// The host must accept Mojang's EULA (https://aka.ms/MinecraftEULA) before a server can run.
    pub accept_eula: bool,
    /// Instance whose loader and mods the server is made from (`None` = plain Minecraft).
    #[serde(default)]
    pub instance_id: Option<String>,
}

fn servers_dir(paths: &Paths) -> PathBuf {
    paths.root().join("servers")
}

pub fn server_dir(paths: &Paths, id: &str) -> Result<PathBuf> {
    validate_instance_id(id)?;
    Ok(servers_dir(paths).join(id))
}

const EULA: &[u8] = b"# Accepted by the host in Litoral Launcher: https://aka.ms/MinecraftEULA\neula=true\n";

pub(crate) fn jar_path(dir: &Path) -> PathBuf {
    dir.join("server.jar")
}

/// Folders still being set up: they already have a `server.json` but cannot be started or listed yet.
static INSTALLING: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

/// Keeps a server out of [`list`] until dropped.
pub(crate) struct Installing(PathBuf);

impl Installing {
    pub(crate) fn hide(dir: PathBuf) -> Self {
        INSTALLING.lock().unwrap_or_else(|e| e.into_inner()).push(dir.clone());
        Self(dir)
    }
}

impl Drop for Installing {
    fn drop(&mut self) {
        INSTALLING.lock().unwrap_or_else(|e| e.into_inner()).retain(|d| d != &self.0);
    }
}

/// Servers that are ready to use.
pub async fn list(paths: &Paths) -> Result<Vec<HostedServer>> {
    let mut out = list_all(paths).await?;
    let installing = INSTALLING.lock().unwrap_or_else(|e| e.into_inner());
    out.retain(|s| !installing.contains(&servers_dir(paths).join(&s.id)));
    Ok(out)
}

async fn list_all(paths: &Paths) -> Result<Vec<HostedServer>> {
    let mut out = Vec::new();
    let mut rd = match tokio::fs::read_dir(servers_dir(paths)).await {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e.into()),
    };
    while let Some(entry) = rd.next_entry().await? {
        if let Ok(bytes) = tokio::fs::read(entry.path().join("server.json")).await {
            if let Ok(s) = serde_json::from_slice::<HostedServer>(&bytes) {
                out.push(s);
            }
        }
    }
    out.sort_by_key(|s| s.created_ms);
    Ok(out)
}

pub async fn get(paths: &Paths, id: &str) -> Result<HostedServer> {
    let bytes = tokio::fs::read(server_dir(paths, id)?.join("server.json"))
        .await
        .map_err(|_| Error::NotFound(format!("server {id}")))?;
    serde_json::from_slice(&bytes).map_err(|e| Error::Invalid(format!("server {id} is damaged: {e}")))
}

pub async fn set_auto_restart(paths: &Paths, id: &str, enabled: bool) -> Result<()> {
    let mut s = get(paths, id).await?;
    s.auto_restart = enabled;
    write_atomic(&server_dir(paths, id)?.join("server.json"), &serde_json::to_vec_pretty(&s)?).await
}

pub async fn set_backup_hours(paths: &Paths, id: &str, hours: u32) -> Result<()> {
    if hours > MAX_BACKUP_HOURS {
        return Err(Error::Invalid(format!("automatic copies can be at most {MAX_BACKUP_HOURS} hours apart")));
    }
    let mut s = get(paths, id).await?;
    s.backup_hours = hours;
    write_atomic(&server_dir(paths, id)?.join("server.json"), &serde_json::to_vec_pretty(&s)?).await
}

pub const MIN_RAM_MB: u32 = 1024;
pub const MAX_RAM_MB: u32 = 64 * 1024;

/// New memory for the server; it applies the next time it starts.
pub async fn set_ram(paths: &Paths, id: &str, ram_mb: u32) -> Result<()> {
    if !(MIN_RAM_MB..=MAX_RAM_MB).contains(&ram_mb) {
        return Err(Error::Invalid(format!("server memory must be between {MIN_RAM_MB} and {MAX_RAM_MB} MB")));
    }
    let mut s = get(paths, id).await?;
    s.ram_mb = ram_mb;
    write_atomic(&server_dir(paths, id)?.join("server.json"), &serde_json::to_vec_pretty(&s)?).await
}

/// Keeps the saved operator list in step with an `op` / `deop` typed from the server panel. A name
/// too short for the lists is only sent to the console.
pub async fn access_set_op(paths: &Paths, id: &str, name: &str, op: bool) -> Result<()> {
    let dir = server_dir(paths, id)?;
    if clean_names(&[name.to_string()]).is_err() {
        return Ok(());
    }
    let mut a = access_get(paths, id).await?;
    for list in [&mut a.ops, &mut a.applied_ops] {
        list.retain(|n| !n.eq_ignore_ascii_case(name));
        if op {
            list.push(name.to_string());
        }
    }
    write_atomic(&access_path(&dir), &serde_json::to_vec_pretty(&a)?).await
}

/// Names the running server lists as operators (`ops.json`).
pub async fn operators(paths: &Paths, id: &str) -> Result<Vec<String>> {
    #[derive(Deserialize)]
    struct Op {
        name: String,
    }
    let bytes = tokio::fs::read(server_dir(paths, id)?.join("ops.json")).await.unwrap_or_default();
    Ok(serde_json::from_slice::<Vec<Op>>(&bytes).unwrap_or_default().into_iter().map(|o| o.name).collect())
}

fn slug(name: &str) -> String {
    let s: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let s = s.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-");
    let s: String = s.chars().take(24).collect();
    if s.is_empty() { "server".into() } else { s }
}

/// Creates the folder, downloads `server.jar` (SHA-1 checked) and writes the EULA and properties.
pub async fn create(dl: &Downloader, paths: &Paths, req: NewServer, jar: &FileRef, progress: Option<ProgressTx>) -> Result<HostedServer> {
    let name = req.name.trim().to_string();
    if name.is_empty() || name.chars().count() > MAX_NAME || name.chars().any(char::is_control) {
        return Err(Error::Invalid(format!("the server name must have 1 to {MAX_NAME} characters")));
    }
    if !req.accept_eula {
        return Err(Error::Invalid("eula_not_accepted: accept the Minecraft EULA to host a server".into()));
    }
    if jar.url.is_empty() {
        return Err(Error::Invalid(format!("Minecraft {} has no server download", req.mc_version)));
    }
    let existing = list_all(paths).await?;
    let port = (DEFAULT_PORT..DEFAULT_PORT + 200)
        .find(|p| !existing.iter().any(|s| s.port == *p))
        .ok_or_else(|| Error::Invalid("too many servers".into()))?;
    let id = format!("{}-{:04x}", slug(&name), now_ms() & 0xffff);
    let dir = server_dir(paths, &id)?;
    tokio::fs::create_dir_all(&dir).await?;

    let made = async {
        let task = DownloadTask {
            url: jar.url.clone(),
            path: jar_path(&dir),
            sha1: (!jar.sha1.is_empty()).then(|| jar.sha1.clone()),
            size: (jar.size > 0).then_some(jar.size),
        };
        dl.download_all(vec![task], Tracker::new("server", progress)).await?;
        let server = HostedServer {
            id: id.clone(),
            name: name.clone(),
            mc_version: req.mc_version.clone(),
            ram_mb: req.ram_mb.clamp(1024, 32768),
            port,
            litoral_only: req.litoral_only,
            max_players: MAX_PLAYERS,
            created_ms: now_ms(),
            loader: Loader::Vanilla,
            loader_version: None,
            skipped_mods: Vec::new(),
            source_instance_id: None,
            auto_restart: true,
            backup_hours: DEFAULT_BACKUP_HOURS,
        };
        write_atomic(&dir.join("eula.txt"), EULA).await?;
        write_properties(&dir, &server).await?;
        write_atomic(&dir.join("server.json"), &serde_json::to_vec_pretty(&server)?).await?;
        Ok::<_, Error>(server)
    }
    .await;
    if made.is_err() {
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
    made
}

/// Applies `set` over an existing `server.properties`: known keys are replaced in place, the rest is kept.
pub fn merge_properties(existing: &str, set: &[(&str, String)]) -> String {
    let mut done = vec![false; set.len()];
    let mut out = Vec::new();
    for line in existing.lines() {
        let key = line.split('=').next().unwrap_or("").trim();
        match set.iter().position(|(k, _)| *k == key) {
            Some(i) if !line.trim_start().starts_with('#') => {
                out.push(format!("{}={}", set[i].0, set[i].1));
                done[i] = true;
            }
            _ => out.push(line.to_string()),
        }
    }
    for (i, (k, v)) in set.iter().enumerate() {
        if !done[i] {
            out.push(format!("{k}={v}"));
        }
    }
    out.join("\n") + "\n"
}

/// Who may join and who is an operator. Names are applied through the server console, so the
/// server itself resolves each name to the right UUID (Mojang or Litoral).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Access {
    #[serde(default)]
    pub whitelist_enabled: bool,
    #[serde(default)]
    pub whitelist: Vec<String>,
    #[serde(default)]
    pub ops: Vec<String>,
    /// What was last sent to the server, to know which names to take away.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    applied_whitelist: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    applied_ops: Vec<String>,
}

const MAX_NAMES: usize = 200;

fn access_path(dir: &Path) -> PathBuf {
    dir.join("litoral-access.json")
}

fn clean_names(list: &[String]) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for n in list {
        let n = n.trim();
        if n.is_empty() {
            continue;
        }
        if n.len() < 3 || n.len() > 16 || !n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(Error::Invalid(format!("\"{n}\" is not a valid player name (3 to 16 letters, numbers or underscores)")));
        }
        if !out.iter().any(|o| o.eq_ignore_ascii_case(n)) {
            out.push(n.to_string());
        }
    }
    if out.len() > MAX_NAMES {
        return Err(Error::Invalid(format!("at most {MAX_NAMES} names per list")));
    }
    Ok(out)
}

pub async fn access_get(paths: &Paths, id: &str) -> Result<Access> {
    let dir = server_dir(paths, id)?;
    Ok(match tokio::fs::read(access_path(&dir)).await {
        Ok(b) => serde_json::from_slice(&b).unwrap_or_default(),
        Err(_) => Access::default(),
    })
}

/// Saves the lists (names are validated). Returns the stored value; call `access_pending` to learn what to type.
pub async fn access_set(paths: &Paths, id: &str, whitelist_enabled: bool, whitelist: &[String], ops: &[String]) -> Result<Access> {
    get(paths, id).await?;
    let dir = server_dir(paths, id)?;
    let mut a = access_get(paths, id).await?;
    a.whitelist_enabled = whitelist_enabled;
    a.whitelist = clean_names(whitelist)?;
    a.ops = clean_names(ops)?;
    write_atomic(&access_path(&dir), &serde_json::to_vec_pretty(&a)?).await?;
    Ok(a)
}

fn missing<'a>(from: &'a [String], to: &'a [String]) -> impl Iterator<Item = &'a String> {
    from.iter().filter(move |n| !to.iter().any(|t| t.eq_ignore_ascii_case(n)))
}

/// Console commands that bring a running server in line with `a`.
pub fn access_pending(a: &Access) -> Vec<String> {
    let mut c = Vec::new();
    // Additions are sent every time: the server can reject a name (unknown player, lookup down) without
    // telling us, and adding one that is already there does nothing.
    for n in &a.whitelist {
        c.push(format!("whitelist add {n}"));
    }
    for n in missing(&a.applied_whitelist, &a.whitelist) {
        c.push(format!("whitelist remove {n}"));
    }
    for n in &a.ops {
        c.push(format!("op {n}"));
    }
    for n in missing(&a.applied_ops, &a.ops) {
        c.push(format!("deop {n}"));
    }
    c.push(format!("whitelist {}", if a.whitelist_enabled { "on" } else { "off" }));
    c
}

/// Records that `access_pending` was sent.
pub async fn access_mark_applied(paths: &Paths, id: &str) -> Result<()> {
    let dir = server_dir(paths, id)?;
    let mut a = access_get(paths, id).await?;
    a.applied_whitelist = a.whitelist.clone();
    a.applied_ops = a.ops.clone();
    write_atomic(&access_path(&dir), &serde_json::to_vec_pretty(&a)?).await
}

/// Writes `server.json` and the matching `server.properties`.
pub(crate) async fn save(dir: &Path, s: &HostedServer) -> Result<()> {
    write_properties(dir, s).await?;
    write_atomic(&dir.join("server.json"), &serde_json::to_vec_pretty(s)?).await
}

async fn write_properties(dir: &Path, s: &HostedServer) -> Result<()> {
    let wl = match tokio::fs::read(access_path(dir)).await {
        Ok(b) => serde_json::from_slice::<Access>(&b).map(|a| a.whitelist_enabled).unwrap_or(false),
        Err(_) => false,
    };
    let path = dir.join("server.properties");
    let current = tokio::fs::read_to_string(&path).await.unwrap_or_default();
    let motd: String = s.name.chars().filter(|c| !c.is_control() && *c != '=').collect();
    let merged = merge_properties(
        &current,
        &[
            ("server-port", s.port.to_string()),
            ("max-players", s.max_players.to_string()),
            ("motd", motd),
            // With authlib-injector the server checks logins against the Litoral account server.
            ("online-mode", s.litoral_only.to_string()),
            // Chat signing keys come from Mojang, which Litoral accounts do not have.
            ("enforce-secure-profile", "false".into()),
            ("white-list", wl.to_string()),
            ("enforce-whitelist", wl.to_string()),
        ],
    );
    write_atomic(&path, merged.as_bytes()).await
}

pub async fn delete(paths: &Paths, id: &str) -> Result<()> {
    let dir = server_dir(paths, id)?;
    if !dir.join("server.json").exists() {
        return Err(Error::NotFound(format!("server {id}")));
    }
    stop_leftovers(&dir, id).await;
    crate::removal::remove_dir(paths, &dir).await
}

/// JVM property that marks which hosted server a process belongs to.
fn marker(id: &str) -> String {
    format!("-Dlitoral.server={id}")
}

/// Ends a Java process of this server that the launcher no longer controls: one that
/// outlived a launcher that crashed or was closed by force, and still holds the files.
pub async fn stop_leftovers(dir: &Path, id: &str) -> usize {
    let (dir, mark) = (dir.to_path_buf(), marker(id));
    tokio::task::spawn_blocking(move || crate::removal::kill_java(&dir, &mark)).await.unwrap_or(0)
}

/// Command line for `java`, without the executable. Exposed so the exact flags can be tested.
pub fn java_args(s: &HostedServer, java_major: u32, authlib: Option<(&Path, &str)>, target: &[String]) -> Vec<String> {
    let mut args = build_flags(s.ram_mb, java_major, JvmPreset::Aikar, &[]);
    if s.litoral_only {
        if let Some((jar, api_root)) = authlib {
            args.push(format!("-javaagent:{}={}", jar.display(), api_root));
        }
    }
    args.push(marker(&s.id));
    args.extend(target.iter().cloned());
    args.push("nogui".into());
    args
}

/// Handle to a running server. Cheap to clone.
#[derive(Clone)]
pub struct RunningServer {
    pid: u32,
    cmd_tx: mpsc::UnboundedSender<String>,
    kill_tx: mpsc::UnboundedSender<()>,
    exit_rx: watch::Receiver<Option<Option<i32>>>,
}

impl RunningServer {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// Types a console command (`say hi`, `op Steve`...). One line only.
    pub fn command(&self, line: &str) -> Result<()> {
        let line = line.trim();
        if line.is_empty() || line.contains(['\n', '\r']) {
            return Err(Error::Invalid("a command is a single non-empty line".into()));
        }
        self.cmd_tx.send(line.to_string()).map_err(|_| Error::Invalid("the server is not running".into()))
    }

    /// Asks the server to save and stop.
    pub fn stop(&self) {
        let _ = self.cmd_tx.send("stop".into());
    }

    /// Kills the process without saving. Last resort when `stop` does not answer.
    pub fn kill(&self) {
        let _ = self.kill_tx.send(());
    }

    /// `None` while running; `Some(code)` after it exits.
    pub fn exit_watch(&self) -> watch::Receiver<Option<Option<i32>>> {
        self.exit_rx.clone()
    }

    pub fn is_running(&self) -> bool {
        self.exit_rx.borrow().is_none()
    }
}

/// Spawns the server. `authlib` is `(authlib-injector.jar, yggdrasil api root)`.
pub async fn start(
    paths: &Paths,
    server: &HostedServer,
    java: &Path,
    java_major: u32,
    authlib: Option<(&Path, &str)>,
    log_tx: LogTx,
) -> Result<RunningServer> {
    let dir = server_dir(paths, &server.id)?;
    // Only vanilla runs `server.jar`; the loaders start from their own files.
    if server.loader == Loader::Vanilla && !jar_path(&dir).exists() {
        return Err(Error::NotFound(format!("server.jar of {}", server.name)));
    }
    let target = serverfiles::launch_target(&dir, server)
        .ok_or_else(|| Error::NotFound(format!("{} server files of {}", server.loader, server.name)))?;
    if stop_leftovers(&dir, &server.id).await > 0 {
        emit(&log_tx, LogStream::Launcher, "Closed a previous process of this server that was still running".to_string());
    }
    if server.litoral_only && authlib.is_none() {
        return Err(Error::Invalid("this server only accepts Litoral accounts, sign in with one to host it".into()));
    }
    // A server only exists once its EULA was accepted, so a lost file is written again.
    if !dir.join("eula.txt").is_file() {
        write_atomic(&dir.join("eula.txt"), EULA).await?;
    }
    // Keep the port in server.properties in step with server.json, in case a file was edited by hand.
    write_properties(&dir, server).await?;
    let args = java_args(server, java_major, authlib, &target);
    emit(&log_tx, LogStream::Launcher, format!("Starting {} ({}) with {}", server.name, server.mc_version, java.display()));

    let mut cmd = tokio::process::Command::new(java);
    cmd.args(&args).current_dir(&dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| Error::Java(format!("failed to spawn {}: {e}", java.display())))?;
    let pid = child.id().unwrap_or(0);
    if let Some(out) = child.stdout.take() {
        tokio::spawn(pump(out, LogStream::Stdout, log_tx.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(pump(err, LogStream::Stderr, log_tx.clone()));
    }
    let mut stdin = child.stdin.take();
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<String>();
    let (kill_tx, mut kill_rx) = mpsc::unbounded_channel::<()>();
    let (exit_tx, exit_rx) = watch::channel::<Option<Option<i32>>>(None);

    tokio::spawn(async move {
        let status = loop {
            tokio::select! {
                s = child.wait() => break s,
                Some(line) = cmd_rx.recv() => {
                    if let Some(w) = stdin.as_mut() {
                        if w.write_all(format!("{line}\n").as_bytes()).await.is_err() || w.flush().await.is_err() {
                            stdin = None;
                        }
                    }
                }
                _ = kill_rx.recv() => {
                    let _ = child.kill().await;
                    break child.wait().await;
                }
            }
        };
        emit(&log_tx, LogStream::Launcher, format!("Server exited with code {:?}", status.as_ref().ok().and_then(|s| s.code())));
        let _ = exit_tx.send(Some(status.ok().and_then(|s| s.code())));
    });

    Ok(RunningServer { pid, cmd_tx, kill_tx, exit_rx })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{start as mock_start, Req, Resp};
    use sha1::{Digest, Sha1};

    fn tmp(tag: &str) -> Paths {
        let d = std::env::temp_dir().join(format!("litoral-host-{tag}-{}", now_ms()));
        Paths::new(d)
    }

    #[tokio::test]
    async fn access_lists_are_validated_diffed_and_drive_the_whitelist_property() {
        let paths = tmp("access");
        let bytes = b"jar";
        let srv = mock_start(move |_r: &Req| Resp::bytes(bytes.to_vec())).await;
        let dl = Downloader::new(reqwest::Client::new());
        let s = create(&dl, &paths, new_req("Amigos", false, true), &file_ref(format!("{}/server.jar", srv.base), bytes), None).await.unwrap();
        let dir = server_dir(&paths, &s.id).unwrap();
        // default: open server, nothing to apply but "whitelist off"
        let a0 = access_get(&paths, &s.id).await.unwrap();
        assert_eq!(access_pending(&a0), vec!["whitelist off"]);
        assert!(std::fs::read_to_string(dir.join("server.properties")).unwrap().contains("white-list=false"));

        for bad in ["a", "has space", "../x", "waytoolongnameforminecraft"] {
            assert!(access_set(&paths, &s.id, true, &[bad.to_string()], &[]).await.is_err(), "{bad}");
        }
        let a = access_set(&paths, &s.id, true, &["Alex".into(), "alex".into(), " Sam_1 ".into()], &["Alex".into()]).await.unwrap();
        assert_eq!(a.whitelist, vec!["Alex", "Sam_1"], "duplicates (any case) collapse");
        assert_eq!(access_pending(&a), vec!["whitelist add Alex", "whitelist add Sam_1", "op Alex", "whitelist on"]);
        access_mark_applied(&paths, &s.id).await.unwrap();

        // afterwards: every wanted name again, plus the removals
        let a = access_set(&paths, &s.id, true, &["Alex".into(), "Kim".into()], &[]).await.unwrap();
        assert_eq!(access_pending(&a), vec!["whitelist add Alex", "whitelist add Kim", "whitelist remove Sam_1", "deop Alex", "whitelist on"]);

        // starting writes the whitelist switch into server.properties
        write_properties(&dir, &s).await.unwrap();
        let props = std::fs::read_to_string(dir.join("server.properties")).unwrap();
        assert!(props.contains("white-list=true") && props.contains("enforce-whitelist=true"), "{props}");
        let _ = std::fs::remove_dir_all(paths.root());
    }

    fn new_req(name: &str, litoral_only: bool, eula: bool) -> NewServer {
        NewServer { name: name.into(), mc_version: "1.20.1".into(), ram_mb: 2048, litoral_only, accept_eula: eula, instance_id: None }
    }

    fn file_ref(url: String, bytes: &[u8]) -> FileRef {
        FileRef { path: None, sha1: hex(&Sha1::digest(bytes)), size: bytes.len() as u64, url }
    }

    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    #[test]
    fn properties_keep_unknown_lines_and_replace_known_ones() {
        let out = merge_properties("# comment\nserver-port=1\ndifficulty=hard\nmotd=old\n", &[("server-port", "25566".into()), ("online-mode", "true".into())]);
        assert_eq!(out, "# comment\nserver-port=25566\ndifficulty=hard\nmotd=old\nonline-mode=true\n");
        assert_eq!(merge_properties("", &[("a", "1".into())]), "a=1\n");
    }

    #[test]
    fn litoral_only_servers_get_the_agent_and_open_ones_do_not() {
        let mut s = HostedServer { id: "s".into(), name: "S".into(), mc_version: "1.20.1".into(), ram_mb: 2048, port: 25565, litoral_only: true, max_players: 20, created_ms: 0, loader: Loader::Vanilla, loader_version: None, skipped_mods: Vec::new(), source_instance_id: None, auto_restart: true, backup_hours: 3 };
        let jar: Vec<String> = vec!["-jar".into(), "server.jar".into()];
        let with = java_args(&s, 17, Some((Path::new("/x/ali.jar"), "https://api.test/yggdrasil/")), &jar);
        assert!(with.iter().any(|a| a == "-javaagent:/x/ali.jar=https://api.test/yggdrasil/"));
        assert_eq!(with[with.len() - 3..], ["-jar", "server.jar", "nogui"]);
        s.litoral_only = false;
        assert!(!java_args(&s, 17, Some((Path::new("/x/ali.jar"), "r")), &jar).iter().any(|a| a.starts_with("-javaagent")));
    }

    #[tokio::test]
    async fn create_downloads_the_jar_accepts_the_eula_and_gives_each_server_its_own_port() {
        let jar = b"fake-server-jar".to_vec();
        let j2 = jar.clone();
        let srv = mock_start(move |r: &Req| if r.path == "/server.jar" { Resp::bytes(j2.clone()) } else { Resp::status(404) }).await;
        let paths = tmp("create");
        let dl = Downloader::new(reqwest::Client::new());
        let fref = file_ref(format!("{}/server.jar", srv.base), &jar);

        // the EULA has to be accepted first, and nothing is left behind when it is not
        assert!(create(&dl, &paths, new_req("Mi server", true, false), &fref, None).await.is_err());
        assert!(list(&paths).await.unwrap().is_empty());

        let a = create(&dl, &paths, new_req("Mi server!", true, true), &fref, None).await.unwrap();
        let b = create(&dl, &paths, new_req("Otro", false, true), &fref, None).await.unwrap();
        assert_eq!((a.port, b.port), (25565, 25566));
        assert!(a.id.starts_with("mi-server-"));
        assert!(a.auto_restart, "on by default");
        set_auto_restart(&paths, &a.id, false).await.unwrap();
        assert!(!get(&paths, &a.id).await.unwrap().auto_restart);
        let dir = server_dir(&paths, &a.id).unwrap();
        assert_eq!(std::fs::read(dir.join("server.jar")).unwrap(), jar);
        assert!(std::fs::read_to_string(dir.join("eula.txt")).unwrap().contains("eula=true"));
        let props = std::fs::read_to_string(dir.join("server.properties")).unwrap();
        assert!(props.contains("server-port=25565") && props.contains("online-mode=true") && props.contains("enforce-secure-profile=false"));
        assert!(std::fs::read_to_string(server_dir(&paths, &b.id).unwrap().join("server.properties")).unwrap().contains("online-mode=false"));
        assert_eq!(list(&paths).await.unwrap().len(), 2);

        // a corrupt download is rejected and cleaned up
        let bad = FileRef { sha1: "0".repeat(40), ..fref.clone() };
        assert!(create(&dl, &paths, new_req("Roto", false, true), &bad, None).await.is_err());
        assert_eq!(list(&paths).await.unwrap().len(), 2);
        assert_eq!(std::fs::read_dir(servers_dir(&paths)).unwrap().count(), 2);

        delete(&paths, &a.id).await.unwrap();
        assert_eq!(list(&paths).await.unwrap().len(), 1);
        assert!(delete(&paths, "../x").await.is_err());
        let _ = std::fs::remove_dir_all(paths.root());
    }

    /// NeoForge and Forge start from their libraries: no `server.jar` is needed.
    #[tokio::test]
    async fn a_modded_server_starts_without_server_jar_and_restores_the_eula() {
        let paths = tmp("modded-start");
        let dl = Downloader::new(reqwest::Client::new());
        let jar = b"x".to_vec();
        let j2 = jar.clone();
        let srv = mock_start(move |_: &Req| Resp::bytes(j2.clone())).await;
        let mut s = create(&dl, &paths, new_req("Mods", false, true), &file_ref(format!("{}/server.jar", srv.base), &jar), None).await.unwrap();
        s.loader = Loader::NeoForge;
        s.loader_version = Some("21.1.1".into());
        let dir = server_dir(&paths, &s.id).unwrap();
        std::fs::remove_file(dir.join("server.jar")).unwrap();
        std::fs::remove_file(dir.join("eula.txt")).unwrap();
        let args = dir.join("libraries/net/neoforged/neoforge/21.1.1");
        std::fs::create_dir_all(&args).unwrap();
        std::fs::write(args.join(if cfg!(windows) { "win_args.txt" } else { "unix_args.txt" }), "").unwrap();

        let missing_java = paths.root().join("no-java");
        let err = start(&paths, &s, &missing_java, 21, None, mpsc::unbounded_channel().0).await.err().unwrap();
        assert!(matches!(err, Error::Java(_)), "{err}");
        assert!(dir.join("eula.txt").is_file());
        let _ = std::fs::remove_dir_all(paths.root());
    }

    /// A stand-in for `java` that prints, echoes commands and exits on `stop`.
    #[cfg(unix)]
    #[tokio::test]
    async fn start_streams_output_takes_commands_and_stops() {
        use std::os::unix::fs::PermissionsExt;
        let paths = tmp("run");
        let dl = Downloader::new(reqwest::Client::new());
        let jar = b"x".to_vec();
        let j2 = jar.clone();
        let srv = mock_start(move |_: &Req| Resp::bytes(j2.clone())).await;
        let s = create(&dl, &paths, new_req("Run", false, true), &file_ref(format!("{}/server.jar", srv.base), &jar), None).await.unwrap();
        let fake = paths.root().join("fakejava.sh");
        std::fs::write(&fake, "#!/bin/sh\necho Done booting\nwhile read l; do echo \"got $l\"; [ \"$l\" = stop ] && exit 3; done\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();

        let (tx, mut rx) = mpsc::unbounded_channel();
        let run = start(&paths, &s, &fake, 17, None, tx).await.unwrap();
        assert!(run.is_running() && run.pid() > 0);
        assert!(run.command("say hi\nop x").is_err() && run.command("  ").is_err());
        run.command("say hi").unwrap();
        run.stop();
        let mut exit = run.exit_watch();
        tokio::time::timeout(std::time::Duration::from_secs(10), exit.wait_for(|v| v.is_some())).await.unwrap().unwrap();
        assert_eq!(*exit.borrow(), Some(Some(3)));
        let mut lines = Vec::new();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        while let Ok(l) = rx.try_recv() {
            lines.push(l.line);
        }
        assert!(lines.iter().any(|l| l == "Done booting") && lines.iter().any(|l| l == "got say hi") && lines.iter().any(|l| l == "got stop"), "{lines:?}");
        assert!(start(&paths, &HostedServer { litoral_only: true, ..s.clone() }, &fake, 17, None, mpsc::unbounded_channel().0).await.is_err());
        let _ = std::fs::remove_dir_all(paths.root());
    }
}
