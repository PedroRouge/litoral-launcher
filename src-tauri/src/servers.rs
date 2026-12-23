//! Minecraft servers hosted on this PC: process state, console log buffer and the events the UI listens to
//! (`server-log`, `server-state`). The process handling itself lives in `launcher_core::hosting`.

use std::collections::{HashMap, VecDeque};
use std::time::Duration;

use launcher_core::hosting::{HostedServer, NewServer, RunningServer};
use launcher_core::{yggdrasil, LauncherCore, LogLine, LogStream};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc;

use crate::events::now_ms;
use crate::server_progress::{self, Plan};
use crate::state::{lock, AppState};

const MAX_LOG_LINES: usize = 1500;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServerLog {
    pub server_id: String,
    pub line: String,
    /// `info` | `warn` | `error`
    pub level: String,
    pub ts: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServerStateEvent {
    pub server_id: String,
    /// `stopped` | `preparing` | `starting` | `running` | `stopping`
    pub status: String,
    pub exit_code: Option<i32>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub id: String,
    pub name: String,
    pub mc_version: String,
    pub ram_mb: u32,
    pub port: u16,
    pub litoral_only: bool,
    pub max_players: u32,
    pub status: String,
    /// `vanilla` | `fabric` | `forge` | `neoforge`
    pub loader: String,
    /// Client-only mods of the source instance that the server does not have.
    pub skipped_mods: Vec<String>,
    /// Instance whose mods this server follows.
    pub source_instance_id: Option<String>,
    /// Mods of that instance still waiting to be downloaded by hand.
    pub pending_mods: Vec<String>,
    /// Public address once "share" opened a tunnel to it.
    pub address: Option<String>,
}

#[derive(Default)]
struct Entry {
    status: String,
    handle: Option<RunningServer>,
    logs: VecDeque<ServerLog>,
    address: Option<String>,
}

/// Everything about running servers, keyed by server id.
#[derive(Default)]
pub struct Servers {
    inner: std::sync::Mutex<HashMap<String, Entry>>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn core(app: &AppHandle) -> LauncherCore {
    app.state::<LauncherCore>().inner().clone()
}

fn servers(app: &AppHandle) -> std::sync::Arc<Servers> {
    app.state::<AppState>().servers.clone()
}

fn set_status(app: &AppHandle, id: &str, status: &str, code: Option<i32>) {
    {
        let s = servers(app);
        let mut m = lock(&s.inner);
        m.entry(id.to_string()).or_default().status = status.to_string();
    }
    let _ = app.emit("server-state", &ServerStateEvent { server_id: id.to_string(), status: status.to_string(), exit_code: code });
}

fn push_log(app: &AppHandle, id: &str, line: String, level: &str) {
    let entry = ServerLog { server_id: id.to_string(), line, level: level.into(), ts: now_ms() };
    {
        let s = servers(app);
        let mut m = lock(&s.inner);
        let e = m.entry(id.to_string()).or_default();
        if e.logs.len() >= MAX_LOG_LINES {
            e.logs.pop_front();
        }
        e.logs.push_back(entry.clone());
    }
    let _ = app.emit("server-log", &entry);
}

fn level_of(l: &LogLine) -> &'static str {
    let up = l.line.to_ascii_uppercase();
    if up.contains("/ERROR]") || up.contains("[ERROR]") || up.contains("EXCEPTION") || up.contains("FATAL") {
        "error"
    } else if up.contains("/WARN]") || up.contains("[WARN]") || l.stream == LogStream::Stderr {
        "warn"
    } else {
        "info"
    }
}

async fn info(app: &AppHandle, s: HostedServer) -> ServerInfo {
    let pending_mods = match &s.source_instance_id {
        // A deleted instance has nothing pending.
        Some(id) => core(app).cf_pending_manual_files(id).await.unwrap_or_default(),
        None => Vec::new(),
    };
    let pending_mods = pending_mods.into_iter().filter(|f| f.folder == "mods").map(|f| f.name).collect();
    let (status, address) = {
        let sv = servers(app);
        let m = lock(&sv.inner);
        match m.get(&s.id) {
            Some(e) if e.handle.as_ref().is_some_and(|h| h.is_running()) || e.status == "preparing" => {
                (e.status.clone(), e.address.clone())
            }
            _ => ("stopped".to_string(), None),
        }
    };
    ServerInfo {
        id: s.id,
        name: s.name,
        mc_version: s.mc_version,
        ram_mb: s.ram_mb,
        port: s.port,
        litoral_only: s.litoral_only,
        max_players: s.max_players,
        status,
        loader: s.loader.to_string(),
        skipped_mods: s.skipped_mods,
        source_instance_id: s.source_instance_id,
        pending_mods,
        address,
    }
}

pub async fn list(app: &AppHandle) -> Result<Vec<ServerInfo>, String> {
    let l = core(app).server_list().await.map_err(err)?;
    let mut out = Vec::with_capacity(l.len());
    for s in l {
        out.push(info(app, s).await);
    }
    Ok(out)
}

pub async fn create(app: &AppHandle, req: NewServer) -> Result<ServerInfo, String> {
    let modded = req.instance_id.is_some();
    let (tx, forwarder) = server_progress::channel(app, None, if modded { Plan::Modded } else { Plan::Vanilla });
    // Same pause and cancel buttons as an instance install.
    let made = crate::bridge::controlled_core(app).server_create(req, Some(tx)).await;
    server_progress::finish(forwarder).await;
    let s = made.map_err(err)?;
    Ok(info(app, s).await)
}

pub async fn sync_mods(app: &AppHandle, id: &str, instance_id: Option<String>) -> Result<launcher_core::serversync::SyncReport, String> {
    ensure_stopped(app, id)?;
    core(app).server_sync_mods(id, instance_id.as_deref()).await.map_err(err)
}

/// Started and accepting players.
pub fn is_running(app: &AppHandle, id: &str) -> bool {
    lock(&servers(app).inner).get(id).is_some_and(|e| e.status == "running")
}

fn is_active(app: &AppHandle, id: &str) -> bool {
    let sv = servers(app);
    let m = lock(&sv.inner);
    m.get(id).is_some_and(|e| e.status == "preparing" || e.handle.as_ref().is_some_and(|h| h.is_running()))
}

/// Stops a running server and waits for its process to exit: Windows keeps its files locked until then.
async fn stop_and_wait(app: &AppHandle, id: &str) -> Result<(), String> {
    let Ok(h) = handle_of(app, id) else { return Ok(()) };
    let mut exit = h.exit_watch();
    h.stop();
    if tokio::time::timeout(Duration::from_secs(20), exit.wait_for(|v| v.is_some())).await.is_err() {
        h.kill();
        if tokio::time::timeout(Duration::from_secs(10), exit.wait_for(|v| v.is_some())).await.is_err() {
            return Err("The server did not close. Close its Java process and try again.".into());
        }
    }
    Ok(())
}

pub async fn delete(app: &AppHandle, id: &str) -> Result<(), String> {
    if lock(&servers(app).inner).get(id).is_some_and(|e| e.status == "preparing") {
        return Err("The server is still starting: wait a moment and try again".into());
    }
    stop_and_wait(app, id).await?;
    core(app).server_delete(id).await.map_err(err)?;
    lock(&servers(app).inner).remove(id);
    Ok(())
}

pub async fn start(app: &AppHandle, id: &str) -> Result<(), String> {
    if is_active(app, id) {
        return Err("The server is already running".into());
    }
    let c = core(app);
    let server = launcher_core::hosting::get(c.paths(), id).await.map_err(err)?;
    // A Litoral-only server checks logins against the host's own account server.
    let api_root = if server.litoral_only {
        let store = yggdrasil::AccountStore::new(c.paths());
        let acct = store.load().await.map_err(err)?.ok_or("Sign in with your Litoral account to host a Litoral-only server")?;
        Some(acct.api_root)
    } else {
        None
    };
    {
        let sv = servers(app);
        let mut m = lock(&sv.inner);
        let e = m.entry(id.to_string()).or_default();
        e.logs.clear();
        e.handle = None;
        e.address = None;
    }
    set_status(app, id, "preparing", None);
    push_log(app, id, "[launcher] Preparing the server (Java and files)".into(), "info");
    let (tx, mut rx) = mpsc::unbounded_channel::<LogLine>();
    let (ptx, forwarder) = server_progress::channel(app, Some(format!("server:{id}")), Plan::Start);
    let started = c.server_start(id, api_root.as_deref(), tx, Some(ptx)).await;
    server_progress::finish(forwarder).await;
    let handle = match started {
        Ok(h) => h,
        Err(e) => {
            push_log(app, id, format!("[launcher] Could not start: {e}"), "error");
            set_status(app, id, "stopped", None);
            return Err(err(e));
        }
    };
    {
        let sv = servers(app);
        lock(&sv.inner).entry(id.to_string()).or_default().handle = Some(handle.clone());
    }
    set_status(app, id, "starting", None);

    let (a1, id1) = (app.clone(), id.to_string());
    tauri::async_runtime::spawn(async move {
        while let Some(l) = rx.recv().await {
            let level = level_of(&l);
            let done = l.line.contains("Done (") && l.line.contains("For help");
            push_log(&a1, &id1, l.line, level);
            if done {
                set_status(&a1, &id1, "running", None);
                // Whitelist and operators are typed into the console once the server accepts commands.
                apply_access(&a1, &id1).await;
            }
        }
    });
    let (a2, id2) = (app.clone(), id.to_string());
    tauri::async_runtime::spawn(async move {
        let mut w = handle.exit_watch();
        let code = loop {
            if let Some(code) = *w.borrow() {
                break code;
            }
            if w.changed().await.is_err() {
                break None;
            }
        };
        // Give the log pump a moment to flush the last lines before announcing the stop.
        tokio::time::sleep(Duration::from_millis(200)).await;
        {
            let sv = servers(&a2);
            let mut m = lock(&sv.inner);
            if let Some(e) = m.get_mut(&id2) {
                e.address = None;
            }
        }
        set_status(&a2, &id2, "stopped", code);
    });
    Ok(())
}

/// Sends the whitelist / operator changes the server does not have yet.
async fn apply_access(app: &AppHandle, id: &str) {
    let c = core(app);
    let Ok(a) = launcher_core::hosting::access_get(c.paths(), id).await else { return };
    let Ok(h) = handle_of(app, id) else { return };
    for line in launcher_core::hosting::access_pending(&a) {
        if h.command(&line).is_ok() {
            push_log(app, id, format!("> {line}"), "info");
        }
    }
    let _ = launcher_core::hosting::access_mark_applied(c.paths(), id).await;
}

pub async fn access_get(app: &AppHandle, id: &str) -> Result<launcher_core::hosting::Access, String> {
    launcher_core::hosting::access_get(core(app).paths(), id).await.map_err(err)
}

/// What saving the player lists did.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AccessSaved {
    pub access: launcher_core::hosting::Access,
    /// New names with no account: they were left out.
    pub unknown: Vec<String>,
    /// `verified` (every new name exists), `unverified` (the account server did not answer)
    /// or `open` (an offline-mode server takes any name, so there is nothing to check).
    pub check: &'static str,
}

/// The new names that have no account on the server the players sign in to.
async fn unknown_names(app: &AppHandle, id: &str, added: &[String]) -> (Vec<String>, &'static str) {
    if added.is_empty() {
        return (Vec::new(), "verified");
    }
    let c = core(app);
    match launcher_core::hosting::get(c.paths(), id).await {
        Ok(s) if !s.litoral_only => return (Vec::new(), "open"),
        Ok(_) => {}
        Err(_) => return (Vec::new(), "unverified"),
    }
    let account = yggdrasil::AccountStore::new(c.paths()).load().await.ok().flatten();
    let (Some(account), Ok(http)) = (account, yggdrasil::http_client()) else { return (Vec::new(), "unverified") };
    match yggdrasil::existing_names(&http, &account.api_root, added).await {
        Ok(found) => (added.iter().filter(|n| !found.iter().any(|f| f.eq_ignore_ascii_case(n))).cloned().collect(), "verified"),
        Err(e) => {
            tracing::warn!("{e}");
            (Vec::new(), "unverified")
        }
    }
}

/// Saves the lists; a running server gets the changes right away, a stopped one at its next start.
pub async fn access_set(app: &AppHandle, id: &str, enabled: bool, whitelist: Vec<String>, ops: Vec<String>) -> Result<AccessSaved, String> {
    let before = launcher_core::hosting::access_get(core(app).paths(), id).await.map_err(err)?;
    let known: Vec<String> = before.whitelist.iter().chain(&before.ops).map(|n| n.to_ascii_lowercase()).collect();
    let mut added: Vec<String> = Vec::new();
    for n in whitelist.iter().chain(&ops).map(|n| n.trim()).filter(|n| !n.is_empty()) {
        if !known.contains(&n.to_ascii_lowercase()) && !added.iter().any(|a| a.eq_ignore_ascii_case(n)) {
            added.push(n.to_string());
        }
    }
    let (unknown, check) = unknown_names(app, id, &added).await;
    let keep = |list: Vec<String>| -> Vec<String> {
        list.into_iter().filter(|n| !unknown.iter().any(|u| u.eq_ignore_ascii_case(n.trim()))).collect()
    };
    let access = launcher_core::hosting::access_set(core(app).paths(), id, enabled, &keep(whitelist), &keep(ops)).await.map_err(err)?;
    if handle_of(app, id).is_ok() {
        apply_access(app, id).await;
    }
    Ok(AccessSaved { access, unknown, check })
}

/// World files must not change under a running server.
pub fn ensure_stopped(app: &AppHandle, id: &str) -> Result<(), String> {
    if is_active(app, id) {
        return Err("Stop the server first".into());
    }
    Ok(())
}

fn handle_of(app: &AppHandle, id: &str) -> Result<RunningServer, String> {
    let sv = servers(app);
    let m = lock(&sv.inner);
    m.get(id)
        .and_then(|e| e.handle.clone())
        .filter(|h| h.is_running())
        .ok_or_else(|| "The server is not running".to_string())
}

pub fn stop(app: &AppHandle, id: &str) -> Result<(), String> {
    let h = handle_of(app, id)?;
    set_status(app, id, "stopping", None);
    h.stop();
    Ok(())
}

pub fn kill(app: &AppHandle, id: &str) -> Result<(), String> {
    handle_of(app, id)?.kill();
    Ok(())
}

pub fn command(app: &AppHandle, id: &str, line: &str) -> Result<(), String> {
    let h = handle_of(app, id)?;
    h.command(line).map_err(err)?;
    push_log(app, id, format!("> {}", line.trim()), "info");
    Ok(())
}

pub fn logs(app: &AppHandle, id: &str) -> Vec<ServerLog> {
    let sv = servers(app);
    let m = lock(&sv.inner);
    m.get(id).map(|e| e.logs.iter().cloned().collect()).unwrap_or_default()
}

/// Opens (or re-points) the tunnel to this server's port and remembers the public address.
pub async fn share(app: &AppHandle, id: &str) -> Result<String, String> {
    let s = launcher_core::hosting::get(core(app).paths(), id).await.map_err(err)?;
    let address = crate::bridge::open_tunnel_to(app, s.port).await?;
    crate::hosting_offer::set(app, &address, s.port, Some(id));
    let sv = servers(app);
    lock(&sv.inner).entry(id.to_string()).or_default().address = Some(address.clone());
    Ok(address)
}

/// Used when the launcher quits: asks every running server to save and stop, and waits for them.
pub async fn stop_all_and_wait(app: &AppHandle, max: Duration) {
    let handles: Vec<RunningServer> = {
        let sv = servers(app);
        let m = lock(&sv.inner);
        m.values().filter_map(|e| e.handle.clone()).filter(|h| h.is_running()).collect()
    };
    for h in &handles {
        h.stop();
    }
    let deadline = tokio::time::Instant::now() + max;
    while handles.iter().any(|h| h.is_running()) && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    for h in &handles {
        if h.is_running() {
            h.kill();
        }
    }
}

pub fn any_running(app: &AppHandle) -> bool {
    let sv = servers(app);
    let m = lock(&sv.inner);
    m.values().any(|e| e.handle.as_ref().is_some_and(|h| h.is_running()))
}
