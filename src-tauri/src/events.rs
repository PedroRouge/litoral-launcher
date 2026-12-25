//! Single place that talks to the UI: emits events, keeps the log buffer,
//! and reopens the window (freeing it lives in `sleep`).

use std::sync::atomic::Ordering;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Emitter, Manager, WebviewWindowBuilder};

use crate::model::{GameExit, GameLog, InstallProgress, LaunchPhase, LaunchProgress, LogLevel};
use crate::state::{lock, AppState, MAX_LOG_LINES};
use crate::{sleep, tray};

pub const MAIN: &str = "main";

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn emit_progress(app: &AppHandle, p: LaunchProgress) {
    let enter_low_power = p.phase == LaunchPhase::Running
        && app.state::<AppState>().low_power.load(Ordering::Relaxed);
    let _ = app.emit("launch-progress", &p);
    if enter_low_power {
        close_for_low_power(app);
    }
}

/// Frees the window while a game runs. A call lives in the window: it stays while there is one.
pub fn close_for_low_power(app: &AppHandle) {
    if !app.state::<AppState>().call_active.load(Ordering::Relaxed) {
        sleep::want_low_power(app);
    }
}

pub fn emit_install_progress(app: &AppHandle, p: InstallProgress) {
    let _ = app.emit("install-progress", &p);
}

pub fn emit_log(app: &AppHandle, line: impl Into<String>, level: LogLevel) {
    let entry = GameLog { line: line.into(), level, ts: now_ms() };
    store_log(app, &entry);
    let _ = app.emit("game-log", &entry);
}

/// Appends to the replay buffer without notifying the webview (used when the
/// live feed is rate limited; `get_logs` still returns the line).
pub fn store_log(app: &AppHandle, entry: &GameLog) {
    let state = app.state::<AppState>();
    let mut logs = lock(&state.logs);
    if logs.len() >= MAX_LOG_LINES {
        logs.pop_front();
    }
    logs.push_back(entry.clone());
}

/// Emits to the webview only (line already stored with `store_log`).
pub fn emit_stored_log(app: &AppHandle, entry: &GameLog) {
    let _ = app.emit("game-log", entry);
}

pub fn emit_exit(app: &AppHandle, instance_id: String, code: Option<i32>, reason: Option<String>, detail: Option<String>) {
    {
        let state = app.state::<AppState>();
        *lock(&state.running) = None;
        *lock(&state.task) = None;
        *lock(&state.game) = None;
    }
    show_window(app);
    let _ = app.emit("game-exit", &GameExit { instance_id, code, reason, detail });
}

/// Re-creates the main window from `tauri.conf.json` if it was freed, then focuses it.
pub fn show_window(app: &AppHandle) {
    sleep::wake(app);
    if app.get_webview_window(MAIN).is_some() {
        bring_forward(app);
        return;
    }
    // Off the event loop: on Windows, building a webview inside a tray or plugin handler deadlocks.
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(cfg) = app.config().app.windows.first() else { return };
        match WebviewWindowBuilder::from_config(&app, cfg).and_then(|b| b.build()) {
            Ok(win) => {
                sleep::restore_geometry(&app, &win);
                bring_forward(&app);
            }
            // Two quick clicks: the first one is already building it.
            Err(e) => tracing::warn!("could not open the window: {e}"),
        }
    });
}

fn bring_forward(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN) {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        tray::hide(app);
    }
}
