//! Minecraft servers hosted on this PC: process state, console log buffer and the events the UI listens to
//! (`server-log`, `server-state`). The process handling itself lives in `launcher_core::hosting`.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use launcher_core::hosting::{Attached, HostedServer, NewServer, RunningServer};
use launcher_core::keeper;
use launcher_core::server_panel::{self, Health};
use launcher_core::server_watch::{self, RestartPolicy, MAX_RESTARTS};
use launcher_core::{yggdrasil, LauncherCore, LogLine, LogStream};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, oneshot};

use crate::events::now_ms;
use crate::server_copies;
use crate::server_progress::{self, Plan};
use crate::server_timers;
use crate::state::{lock, AppState};

const MAX_LOG_LINES: usize = 1500;
/// Time the port and the world files get to be released before a restart.
const RESTART_DELAY: Duration = Duration::from_secs(5);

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
    /// `stopped` | `preparing` | `starting` | `running` | `stopping` | `saving` | `restarting`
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
    /// `vanilla` | `paper` | `purpur`
    pub software: &'static str,
    /// Build of the Paper or Purpur jar.
    pub software_build: Option<u32>,
    /// Client-only mods of the source instance that the server does not have.
    pub skipped_mods: Vec<String>,
    /// Instance whose mods this server follows.
    pub source_instance_id: Option<String>,
    /// Mods of that instance still waiting to be downloaded by hand.
    pub pending_mods: Vec<String>,
    /// Public address once "share" opened a tunnel to it.
    pub address: Option<String>,
    pub auto_restart: bool,
    pub backup_hours: u32,
    /// Set when this server is shared with friends.
    pub shared_id: Option<String>,
    /// It was already running when this launcher opened.
    pub resumed: bool,
    /// It is up but no command reaches it: it can only be force stopped.
    pub console_lost: bool,
}

#[derive(Default)]
pub(crate) struct Entry {
    pub(crate) status: String,
    pub(crate) handle: Option<RunningServer>,
    logs: VecDeque<ServerLog>,
    address: Option<String>,
    pub(crate) name: String,
    /// The player asked it to stop: its exit is not a crash.
    pub(crate) requested: bool,
    /// Changes on every start and stop, so a restart waiting its turn knows it was called off.
    pub(crate) generation: u64,
    policy: RestartPolicy,
    /// Last fatal line printed by the current process.
    fatal: Option<String>,
    /// Held while the world files are read or must not be: copies, restores and the start of a process.
    pub(crate) world: Arc<tokio::sync::Mutex<()>>,
    /// Fired when the console confirms a `save-all`.
    pub(crate) saved: Option<oneshot::Sender<()>>,
    pub(crate) health: Health,
    /// When the current process started; `None` while there is none.
    pub(crate) started_ms: Option<u64>,
    /// The current process got as far as accepting players, so its world is worth copying.
    ready: bool,
    /// Being deleted: no copy on the way out.
    deleting: bool,
    /// The lock of a shared server while it runs.
    pub(crate) lease: Option<crate::shared::Lease>,
    pub(crate) last_copy_ms: Option<u64>,
    pub(crate) copy_error: Option<String>,
    /// Found running when the launcher opened.
    resumed: bool,
    /// The stop under way is a planned restart.
    pub(crate) planned_restart: bool,
}

/// Everything about running servers, keyed by server id.
#[derive(Default)]
pub struct Servers {
    inner: std::sync::Mutex<HashMap<String, Entry>>,
    /// The launcher is closing: nothing may start again.
    pub(crate) quitting: AtomicBool,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

pub(crate) fn core(app: &AppHandle) -> LauncherCore {
    app.state::<LauncherCore>().inner().clone()
}

pub(crate) fn servers(app: &AppHandle) -> Arc<Servers> {
    app.state::<AppState>().servers.clone()
}

pub(crate) fn set_status(app: &AppHandle, id: &str, status: &str, code: Option<i32>) {
    {
        let s = servers(app);
        let mut m = lock(&s.inner);
        m.entry(id.to_string()).or_default().status = status.to_string();
    }
    let _ = app.emit("server-state", &ServerStateEvent { server_id: id.to_string(), status: status.to_string(), exit_code: code });
    crate::tray::refresh(app);
}

fn active(status: &str) -> bool {
    !matches!(status, "" | "stopped")
}

pub(crate) fn with_entry<T>(app: &AppHandle, id: &str, f: impl FnOnce(&mut Entry) -> T) -> T {
    f(lock(&servers(app).inner).entry(id.to_string()).or_default())
}

pub(crate) fn push_log(app: &AppHandle, id: &str, line: String, level: &str) {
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
    // Paper prints `[12:00:00 ERROR]:`.
    if up.contains("/ERROR]") || up.contains("[ERROR]") || up.contains(" ERROR]:") || up.contains("EXCEPTION") || up.contains("FATAL") {
        "error"
    } else if up.contains("/WARN]") || up.contains("[WARN]") || up.contains(" WARN]:") || l.stream == LogStream::Stderr {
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
    let (status, address, resumed, console_lost) = {
        let sv = servers(app);
        let m = lock(&sv.inner);
        match m.get(&s.id) {
            Some(e) if active(&e.status) => {
                let lost = e.handle.as_ref().is_some_and(|h| h.is_running() && !h.controllable());
                (e.status.clone(), e.address.clone(), e.resumed, lost)
            }
            _ => ("stopped".to_string(), None, false, false),
        }
    };
    let shared_id = crate::shared::link(app, &s.id).map(|l| l.shared_id);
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
        software: s.software.name(),
        software_build: s.software_build,
        skipped_mods: s.skipped_mods,
        source_instance_id: s.source_instance_id,
        pending_mods,
        address,
        auto_restart: s.auto_restart,
        backup_hours: s.backup_hours,
        shared_id,
        resumed,
        console_lost,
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
    lock(&servers(app).inner).get(id).is_some_and(|e| active(&e.status))
}

/// A launcher message in the language of the UI.
pub(crate) fn say(app: &AppHandle, en: impl Into<String>, es: impl Into<String>) -> String {
    if crate::background::prefs(app).spanish { es.into() } else { en.into() }
}

/// Records that the player wants this server down, which also calls off a restart that is waiting.
fn mark_requested(app: &AppHandle, id: &str) {
    let waiting = with_entry(app, id, |e| {
        e.requested = true;
        e.generation += 1;
        if e.status == "restarting" {
            e.address = None;
        }
        e.status == "restarting"
    });
    if waiting {
        push_log(app, id, say(app, "[launcher] Automatic restart cancelled", "[launcher] Reinicio automático cancelado"), "info");
        set_status(app, id, "stopped", None);
        let (app, id) = (app.clone(), id.to_string());
        tauri::async_runtime::spawn(async move { crate::shared::end(&app, &id, crate::shared::Outcome::Broken).await });
    }
}

/// Stops a running server and waits for its process to exit: Windows keeps its files locked until then.
async fn stop_and_wait(app: &AppHandle, id: &str) -> Result<(), String> {
    mark_requested(app, id);
    let Ok(h) = handle_of(app, id) else { return Ok(()) };
    let mut exit = h.exit_watch();
    // A copy in progress finishes before the server is told to write again.
    drop(world_lock(app, id).lock_owned().await);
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
    with_entry(app, id, |e| e.deleting = true);
    let result = async {
        stop_and_wait(app, id).await?;
        // Best effort: an offline delete must still work.
        if let Err(e) = crate::shared::stop_sharing_of(app, id).await {
            tracing::warn!("could not end the sharing of {id}: {e}");
        }
        let _world = world_lock(app, id).lock_owned().await;
        core(app).server_delete(id).await.map_err(err)
    }
    .await;
    if result.is_ok() {
        lock(&servers(app).inner).remove(id);
    } else {
        with_entry(app, id, |e| e.deleting = false);
    }
    result
}

pub async fn start(app: &AppHandle, id: &str) -> Result<(), String> {
    if is_active(app, id) {
        return Err("The server is already running".into());
    }
    with_entry(app, id, |e| {
        e.logs.clear();
        e.address = None;
        e.requested = false;
        e.generation += 1;
        e.policy = RestartPolicy::default();
    });
    // A shared server first takes the lock and receives the newest version.
    if crate::shared::link(app, id).is_some() {
        set_status(app, id, "preparing", None);
        let generation = with_entry(app, id, |e| e.generation);
        if let Err(e) = crate::shared::begin(app, id).await {
            push_log(app, id, say(app, format!("[launcher] Could not start: {e}"), format!("[launcher] No se pudo iniciar: {e}")), "error");
            set_status(app, id, "stopped", None);
            return Err(e);
        }
        if with_entry(app, id, |e| e.generation != generation) {
            crate::shared::end(app, id, crate::shared::Outcome::NeverRan).await;
            set_status(app, id, "stopped", None);
            return Ok(());
        }
    }
    let started = launch(app, id).await;
    if started.is_err() {
        crate::shared::end(app, id, crate::shared::Outcome::NeverRan).await;
        set_status(app, id, "stopped", None);
    }
    started
}

/// Starts the process and follows it. Used by the player's start and by automatic restarts.
async fn launch(app: &AppHandle, id: &str) -> Result<(), String> {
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
    // A crash restart takes the tunnel down with the old process: it is opened again once ready.
    let reshare = with_entry(app, id, |e| e.address.take().is_some());
    with_entry(app, id, |e| {
        e.handle = None;
        e.fatal = None;
        e.resumed = false;
        e.name = server.name.clone();
        e.health = Health::default();
        e.saved = None;
        e.started_ms = None;
        e.ready = false;
        e.planned_restart = false;
    });
    set_status(app, id, "preparing", None);
    push_log(app, id, say(app, "[launcher] Preparing the server (Java and files)", "[launcher] Preparando el servidor (Java y archivos)"), "info");
    let (tx, rx) = mpsc::unbounded_channel::<LogLine>();
    let (ptx, forwarder) = server_progress::channel(app, Some(format!("server:{id}")), Plan::Start);
    // Waits for a copy or a restore that is still touching the world.
    drop(world_lock(app, id).lock_owned().await);
    let started = c.server_start(id, api_root.as_deref(), tx, Some(ptx)).await;
    server_progress::finish(forwarder).await;
    let handle = match started {
        Ok(h) => h,
        Err(e) => {
            push_log(app, id, say(app, format!("[launcher] Could not start: {e}"), format!("[launcher] No se pudo iniciar: {e}")), "error");
            set_status(app, id, "stopped", None);
            return Err(err(e));
        }
    };
    // A stop or a quit that arrived while the files were being prepared.
    let unwanted = servers(app).quitting.load(Ordering::SeqCst)
        || with_entry(app, id, |e| {
            e.handle = Some(handle.clone());
            e.started_ms = Some(now_ms());
            e.requested
        });
    set_status(app, id, "starting", None);
    if unwanted {
        handle.stop();
    }
    follow(app, id, handle, rx, reshare);
    Ok(())
}

/// Reads what the server prints and handles its end, for one just started or one found running.
fn follow(app: &AppHandle, id: &str, handle: RunningServer, mut rx: mpsc::UnboundedReceiver<LogLine>, reshare: bool) {
    let (a1, id1) = (app.clone(), id.to_string());
    let pump = tauri::async_runtime::spawn(async move {
        while let Some(l) = rx.recv().await {
            let level = level_of(&l);
            let done = l.line.contains("Done (") && l.line.contains("For help");
            if let Some(fatal) = server_watch::crash_marker(&l.line) {
                with_entry(&a1, &id1, |e| e.fatal = Some(fatal.to_string()));
            }
            if let Some(player) = server_watch::joined_player(&l.line) {
                let name = with_entry(&a1, &id1, |e| e.name.clone());
                crate::background::player_joined(&a1, &name, player);
            }
            let (hidden, saved) = with_entry(&a1, &id1, |e| {
                let hidden = e.health.observe(&l.line, now_ms());
                let saved = if server_panel::is_save_confirmation(&l.line) { e.saved.take() } else { None };
                (hidden, saved)
            });
            if let Some(saved) = saved {
                let _ = saved.send(());
            }
            if !hidden {
                push_log(&a1, &id1, l.line, level);
            }
            if done {
                with_entry(&a1, &id1, |e| e.ready = true);
                crate::shared::mark_ran(&a1, &id1);
                set_status(&a1, &id1, "running", None);
                server_copies::schedule(&a1, &id1);
                server_timers::watch(&a1, &id1);
                // Whitelist and operators are typed into the console once the server accepts commands.
                apply_access(&a1, &id1).await;
                if reshare {
                    let (app, id) = (a1.clone(), id1.clone());
                    tauri::async_runtime::spawn(async move {
                        if let Err(e) = share(&app, &id).await {
                            push_log(&app, &id, say(&app, format!("[launcher] Could not share it again: {e}"), format!("[launcher] No se pudo volver a compartir: {e}")), "warn");
                        }
                    });
                }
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
        // Let the log pump read the last lines: they say why it ended.
        let _ = tokio::time::timeout(Duration::from_secs(2), pump).await;
        exited(&a2, &id2, code).await;
    });
}

/// Takes over the servers that kept running while the launcher was closed or being updated, and
/// finishes the ones that ended meanwhile.
pub async fn adopt_all(app: &AppHandle) {
    let c = core(app);
    let list = match c.server_list().await {
        Ok(l) => l,
        Err(e) => return tracing::warn!("could not look for running servers: {e}"),
    };
    for server in list {
        let (tx, rx) = mpsc::unbounded_channel::<LogLine>();
        if let Some(found) = launcher_core::hosting::attach(c.paths(), &server.id, tx) {
            adopt(app, server, found, rx);
        }
    }
}

fn adopt(app: &AppHandle, server: HostedServer, found: Attached, rx: mpsc::UnboundedReceiver<LogLine>) {
    let id = server.id.as_str();
    let dir = launcher_core::hosting::server_dir(core(app).paths(), id);
    let address = dir.ok().and_then(|d| keeper::saved_share(&d)).filter(|_| found.alive && found.server.controllable());
    // The keeper noted it on disk even if the line is no longer among what is read again.
    let was_ready = launcher_core::hosting::server_dir(core(app).paths(), id).is_ok_and(|d| keeper::is_ready(&d));
    let ready = with_entry(app, id, |e| {
        e.ready = was_ready;
        e.name = server.name.clone();
        e.started_ms = found.started_ms;
        e.resumed = found.alive;
        // One that ended with no launcher open is not restarted now: it may be days old.
        e.requested = !found.alive;
        e.handle = Some(found.server.clone());
        e.address = address.clone();
        for l in &found.backlog {
            // Old lag warnings are not news: time zero makes them expire at once.
            e.health.observe(&l.line, 0);
            e.ready |= l.line.contains("Done (") && l.line.contains("For help");
        }
        e.ready
    });
    for l in &found.backlog {
        push_log(app, id, l.line.clone(), level_of(l));
    }
    crate::shared::restore(app, id);
    if ready {
        crate::shared::mark_ran(app, id);
    }
    if let Some(address) = &address {
        crate::hosting_offer::set(app, address, server.port, Some(id));
        crate::ingame::keeping(app);
    }
    // Without a console there is no telling whether it finished loading: shown as up.
    set_status(app, id, if ready || (found.alive && !found.server.controllable()) { "running" } else { "starting" }, None);
    if found.alive {
        push_log(app, id, say(app, "[launcher] The server kept running: the launcher has it again", "[launcher] El servidor siguió encendido: el launcher lo retomó"), "info");
        if !found.server.controllable() {
            push_log(app, id, say(app, "[launcher] Its console could not be recovered: it can only be force stopped", "[launcher] No se pudo recuperar su consola: solo se puede forzar la detención"), "warn");
        }
        if ready {
            server_copies::schedule(app, id);
            server_timers::watch(app, id);
            // A copy cut short by closing the launcher would have left saving paused.
            let _ = found.server.command("save-on");
        }
    }
    follow(app, id, found.server, rx, false);
}

/// Boxed to break the cycle `launch` -> watcher -> `exited` -> `launch`.
fn relaunch(app: AppHandle, id: String) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send>> {
    Box::pin(async move { launch(&app, &id).await })
}

/// The process ended: stop, or start it again if it crashed and the server wants that.
async fn exited(app: &AppHandle, id: &str, code: Option<i32>) {
    let (requested, fatal, name, generation) = with_entry(app, id, |e| (e.requested, e.fatal.take(), e.name.clone(), e.generation));
    let quitting = servers(app).quitting.load(Ordering::SeqCst);
    let planned = with_entry(app, id, |e| std::mem::take(&mut e.planned_restart) && !e.deleting);
    if planned && !requested && !quitting {
        restart_planned(app, id, code, generation).await;
        return;
    }
    if quitting || !server_watch::is_crash(requested, code, fatal.is_some()) {
        // Only a clean exit leaves a world worth keeping.
        let ready = with_entry(app, id, |e| e.ready && !e.deleting);
        if code == Some(0) && ready {
            server_copies::after_stop(app, id).await;
        }
        let outcome = if ready && code == Some(0) { crate::shared::Outcome::Clean } else { crate::shared::Outcome::Broken };
        crate::shared::end(app, id, outcome).await;
        finished(app, id, code);
        return;
    }
    // A fatal line of the server is quoted as it was printed.
    let reason = fatal.unwrap_or_else(|| match code {
        Some(c) => say(app, format!("exit code {c}"), format!("código de salida {c}")),
        None => say(app, "the process was ended", "el proceso fue terminado"),
    });
    push_log(app, id, say(app, format!("[launcher] The server crashed: {reason}"), format!("[launcher] El servidor se cayó: {reason}")), "error");
    let mut restarting = false;
    loop {
        let enabled = launcher_core::hosting::get(core(app).paths(), id).await.is_ok_and(|s| s.auto_restart);
        // Checked under the same lock as the change: a stop in between wins.
        let attempt = {
            let sv = servers(app);
            let mut m = lock(&sv.inner);
            let e = m.entry(id.to_string()).or_default();
            if !enabled || e.generation != generation {
                None
            } else {
                let attempt = e.policy.try_restart(now_ms());
                if attempt.is_some() {
                    e.status = "restarting".into();
                }
                attempt
            }
        };
        if !restarting {
            crate::background::server_crashed(app, &name, attempt.is_some());
        }
        let Some(attempt) = attempt else {
            if enabled && with_entry(app, id, |e| e.generation == generation) {
                let text = say(
                    app,
                    format!("[launcher] It crashed too often ({MAX_RESTARTS} restarts in 10 minutes): automatic restart stopped"),
                    format!("[launcher] Se cayó demasiadas veces ({MAX_RESTARTS} reinicios en 10 minutos): no se reinicia más"),
                );
                push_log(app, id, text, "error");
            }
            break;
        };
        restarting = true;
        set_status(app, id, "restarting", code);
        let secs = RESTART_DELAY.as_secs();
        let text = say(
            app,
            format!("[launcher] Restarting in {secs} seconds (attempt {attempt} of {MAX_RESTARTS})"),
            format!("[launcher] Reiniciando en {secs} segundos (intento {attempt} de {MAX_RESTARTS})"),
        );
        push_log(app, id, text, "warn");
        tokio::time::sleep(RESTART_DELAY).await;
        if servers(app).quitting.load(Ordering::SeqCst) || with_entry(app, id, |e| e.generation != generation) {
            return;
        }
        if relaunch(app.clone(), id.to_string()).await.is_ok() {
            return;
        }
    }
    crate::shared::end(app, id, crate::shared::Outcome::Broken).await;
    finished(app, id, code);
}

/// The second half of a planned restart: the process is gone, so the world is at rest to be copied.
async fn restart_planned(app: &AppHandle, id: &str, code: Option<i32>, generation: u64) {
    if code == Some(0) && with_entry(app, id, |e| e.ready) {
        server_copies::before_restart(app, id).await;
    }
    let called_off = || servers(app).quitting.load(Ordering::SeqCst) || with_entry(app, id, |e| e.generation != generation);
    if called_off() {
        crate::shared::end(app, id, crate::shared::Outcome::Clean).await;
        finished(app, id, code);
        return;
    }
    set_status(app, id, "restarting", code);
    tokio::time::sleep(RESTART_DELAY).await;
    // A stop in the meantime already left it stopped.
    if called_off() {
        return;
    }
    if relaunch(app.clone(), id.to_string()).await.is_err() {
        crate::shared::end(app, id, crate::shared::Outcome::Broken).await;
        finished(app, id, code);
    }
}

fn finished(app: &AppHandle, id: &str, code: Option<i32>) {
    with_entry(app, id, |e| e.address = None);
    launcher_core::hosting::forget(core(app).paths(), id);
    set_status(app, id, "stopped", code);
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

pub(crate) fn world_lock(app: &AppHandle, id: &str) -> Arc<tokio::sync::Mutex<()>> {
    with_entry(app, id, |e| e.world.clone())
}

/// World files must not change under a running server.
pub fn ensure_stopped(app: &AppHandle, id: &str) -> Result<(), String> {
    if is_active(app, id) {
        return Err("Stop the server first".into());
    }
    Ok(())
}

pub(crate) fn handle_of(app: &AppHandle, id: &str) -> Result<RunningServer, String> {
    let sv = servers(app);
    let m = lock(&sv.inner);
    m.get(id)
        .and_then(|e| e.handle.clone())
        .filter(|h| h.is_running())
        .ok_or_else(|| "The server is not running".to_string())
}

pub fn stop(app: &AppHandle, id: &str) -> Result<(), String> {
    let (restarting, saving) = with_entry(app, id, |e| (e.status == "restarting", e.status == "saving"));
    mark_requested(app, id);
    // While saving there is no process left: this only calls off a planned restart.
    if restarting || saving {
        return Ok(());
    }
    let h = handle_of(app, id)?;
    if !h.controllable() {
        push_log(app, id, say(app, "[launcher] There is no console for this server: forcing it to stop", "[launcher] Este servidor no tiene consola: se fuerza la detención"), "warn");
    }
    set_status(app, id, "stopping", None);
    let world = world_lock(app, id);
    tauri::async_runtime::spawn(async move {
        // A copy in progress finishes before the server is told to write again.
        drop(world.lock_owned().await);
        h.stop();
    });
    Ok(())
}

pub fn kill(app: &AppHandle, id: &str) -> Result<(), String> {
    let h = handle_of(app, id)?;
    mark_requested(app, id);
    h.kill();
    Ok(())
}

/// Longest console line the launcher passes on to a server.
const MAX_COMMAND_LEN: usize = 1024;

/// What the typed line is, after checking it is ONE plain line.
#[derive(Debug, PartialEq, Eq)]
enum ConsoleLine {
    Empty,
    /// `stop`, `/stop` or `minecraft:stop` (with or without arguments): goes through the button's path.
    Stop,
    Other,
}

/// A line with a line break would reach the server's stdin as several commands (`say hi\nstop`) and slip
/// past the `stop` that is intercepted; control characters and huge lines are not commands either.
fn vet_console_line(line: &str) -> Result<ConsoleLine, String> {
    if line.len() > MAX_COMMAND_LEN {
        return Err(format!("invalid_command: the line is longer than {MAX_COMMAND_LEN} characters"));
    }
    if line.chars().any(|c| c.is_control()) {
        return Err("invalid_command: the line has line breaks or control characters".into());
    }
    let first = line.split_whitespace().next().unwrap_or_default();
    let name = first.trim_start_matches('/');
    let name = name.strip_prefix("minecraft:").unwrap_or(name);
    Ok(match (first.is_empty(), name.eq_ignore_ascii_case("stop")) {
        (true, _) => ConsoleLine::Empty,
        (_, true) => ConsoleLine::Stop,
        _ => ConsoleLine::Other,
    })
}

pub fn command(app: &AppHandle, id: &str, line: &str) -> Result<(), String> {
    let kind = vet_console_line(line)?;
    let h = handle_of(app, id)?;
    if kind == ConsoleLine::Empty {
        return Ok(());
    }
    if kind == ConsoleLine::Stop {
        // Same path as the button, so it cannot cut into a copy.
        push_log(app, id, format!("> {}", line.trim()), "info");
        return stop(app, id);
    }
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
    let handle = handle_of(app, id)?;
    let address = crate::bridge::open_tunnel_to(app, s.port, Some(&handle)).await?;
    if let Ok(dir) = launcher_core::hosting::server_dir(core(app).paths(), id) {
        keeper::save_share(&dir, Some(&address));
    }
    crate::hosting_offer::set(app, &address, s.port, Some(id));
    let sv = servers(app);
    lock(&sv.inner).entry(id.to_string()).or_default().address = Some(address.clone());
    Ok(address)
}

/// Closes the tunnels the keepers hold, except the one of `keep`.
pub async fn unshare_all(app: &AppHandle, keep: Option<u32>) {
    let shared: Vec<(String, Option<RunningServer>)> = lock(&servers(app).inner)
        .iter_mut()
        .filter(|(_, e)| e.address.is_some() && e.handle.as_ref().map(RunningServer::pid) != keep)
        .map(|(id, e)| {
            e.address = None;
            (id.clone(), e.handle.clone())
        })
        .collect();
    for (id, handle) in shared {
        if let Ok(dir) = launcher_core::hosting::server_dir(core(app).paths(), &id) {
            keeper::save_share(&dir, None);
        }
        if let Some(h) = handle.filter(RunningServer::is_running) {
            if let Err(e) = h.close_tunnel().await {
                tracing::warn!("could not close the tunnel of a server: {e}");
            }
        }
    }
}

/// Asks every server to save and stop and calls off pending restarts. `false` if any is still up after `max`.
async fn stop_all(app: &AppHandle, max: Duration) -> bool {
    servers(app).quitting.store(true, Ordering::SeqCst);
    let ids: Vec<String> = lock(&servers(app).inner).keys().cloned().collect();
    for id in &ids {
        mark_requested(app, id);
    }
    let deadline = tokio::time::Instant::now() + max;
    // Copies of running servers finish before anything is told to stop. No new one can begin now.
    let worlds: Vec<_> = lock(&servers(app).inner).values().map(|e| e.world.clone()).collect();
    for world in worlds {
        if tokio::time::timeout_at(deadline, world.lock_owned()).await.is_err() {
            return false;
        }
    }
    let running = || -> Vec<RunningServer> { lock(&servers(app).inner).values().filter_map(|e| e.handle.clone()).filter(|h| h.is_running()).collect() };
    // Also waits for servers still being prepared (`launch` stops them) and for the copy made on stop.
    server_watch::stop_cleanly(running, || any_active(app), deadline.saturating_duration_since(tokio::time::Instant::now())).await
}

/// Used when the launcher quits: a server that does not stop in time is killed.
pub async fn stop_all_and_wait(app: &AppHandle, max: Duration) {
    if !stop_all(app, max).await {
        let handles: Vec<RunningServer> = lock(&servers(app).inner).values().filter_map(|e| e.handle.clone()).collect();
        for h in handles.iter().filter(|h| h.is_running()) {
            h.kill();
        }
        // A copy made on stop may still be writing its zip.
        let copies_done = async {
            while any_active(app) {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(5 * 60), copies_done).await;
    }
}

/// Before an update replaces the launcher. Servers stay on (their keepers do not need the launcher),
/// so this only waits for whatever must not be cut in half: a start, a stop, a copy. Returns how many
/// servers stay on.
pub async fn prepare_update(app: &AppHandle) -> Result<u32, String> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let busy = || {
        say(
            app,
            "server_busy: a hosted server is still starting, stopping or saving. Try the update again in a moment.",
            "server_busy: un servidor todavía está iniciando, deteniéndose o guardando. Volvé a intentar la actualización en un momento.",
        )
    };
    let in_between = || lock(&servers(app).inner).values().any(|e| !matches!(e.status.as_str(), "" | "stopped" | "starting" | "running"));
    while in_between() {
        if tokio::time::Instant::now() >= deadline {
            return Err(busy());
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let worlds: Vec<_> = lock(&servers(app).inner).values().map(|e| e.world.clone()).collect();
    for world in worlds {
        if tokio::time::timeout_at(deadline, world.lock_owned()).await.is_err() {
            return Err(busy());
        }
    }
    let kept = active_servers(app).len();
    if kept > 0 {
        let body = if kept == 1 { ("The server is still on while the launcher updates.", "El servidor sigue encendido mientras se actualiza el launcher.") } else { ("The servers are still on while the launcher updates.", "Los servidores siguen encendidos mientras se actualiza el launcher.") };
        crate::background::show(app, "Litoral Launcher", &say(app, body.0, body.1));
    }
    Ok(u32::try_from(kept).unwrap_or(u32::MAX))
}

/// A server that is up, on its way up or about to be restarted.
pub fn any_active(app: &AppHandle) -> bool {
    lock(&servers(app).inner).values().any(|e| active(&e.status))
}

/// `(name, status)` of every active server, for the tray menu.
pub fn active_servers(app: &AppHandle) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = lock(&servers(app).inner).values().filter(|e| active(&e.status)).map(|e| (e.name.clone(), e.status.clone())).collect();
    out.sort();
    out
}

pub async fn set_auto_restart(app: &AppHandle, id: &str, enabled: bool) -> Result<(), String> {
    launcher_core::hosting::set_auto_restart(core(app).paths(), id, enabled).await.map_err(err)
}

#[cfg(test)]
mod console_line_tests {
    use super::*;

    #[test]
    fn a_console_line_is_one_plain_line() {
        assert_eq!(vet_console_line("say hola"), Ok(ConsoleLine::Other));
        assert_eq!(vet_console_line("   "), Ok(ConsoleLine::Empty));
        for stop in ["stop", "/stop", "  /stop  ", "minecraft:stop", "/minecraft:stop", "STOP", "stop now"] {
            assert_eq!(vet_console_line(stop), Ok(ConsoleLine::Stop), "{stop}");
        }
        assert_eq!(vet_console_line("stopwatch"), Ok(ConsoleLine::Other));
        // the trick: a second command hidden behind a line break
        for bad in ["say hi\nstop", "say hi\r\nstop", "say hi\rstop", "say \0hi", "say \u{7}"] {
            let e = vet_console_line(bad).unwrap_err();
            assert!(e.starts_with("invalid_command:"), "{bad:?}: {e}");
        }
        assert!(vet_console_line(&"a".repeat(MAX_COMMAND_LEN)).is_ok());
        assert!(vet_console_line(&"a".repeat(MAX_COMMAND_LEN + 1)).is_err());
    }
}
