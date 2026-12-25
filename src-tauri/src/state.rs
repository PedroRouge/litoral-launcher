use std::collections::VecDeque;
use std::sync::atomic::AtomicBool;
use std::sync::{Mutex, MutexGuard};

use launcher_core::RunningGame;
use tauri::async_runtime::JoinHandle;

use crate::model::{GameLog, GameSettings};

pub const MAX_LOG_LINES: usize = 2000;

#[derive(Default)]
pub struct AppState {
    /// Close the webview while a game runs (set from Settings).
    pub low_power: AtomicBool,
    /// Freeing and rebuilding the window.
    pub sleep: crate::sleep::Sleep,
    /// A voice call is ringing or on: the window must stay.
    pub call_active: AtomicBool,
    /// Global shortcuts registered for push-to-talk.
    pub ptt: Mutex<Vec<tauri_plugin_global_shortcut::Shortcut>>,
    /// Tray and notification choices pushed by the UI.
    pub background: Mutex<crate::background::Prefs>,
    /// Instance id of the game currently starting or running.
    pub running: Mutex<Option<String>>,
    /// Handle of the task driving the launch (aborted by `kill_game` while preparing).
    pub task: Mutex<Option<JoinHandle<()>>>,
    /// Live game process handle, present once Java has been spawned.
    pub game: Mutex<Option<RunningGame>>,
    /// Set by `kill_game` so the exit is reported as user-initiated (code null).
    pub killed: AtomicBool,
    /// Why the Rust client of the last run ended badly (stable code), taken by `game-exit`.
    pub exit_reason: Mutex<Option<String>>,
    /// The `key=value` facts that go with `exit_reason`.
    pub exit_detail: Mutex<Option<String>>,
    /// A Rust client is being downloaded.
    pub rust_installing: AtomicBool,
    /// Global Java / JVM settings pushed by the UI, applied to the instance at launch.
    pub settings: Mutex<GameSettings>,
    /// Tunnel program and caches behind the in-game invites mod.
    pub ingame: std::sync::Arc<crate::ingame::Shared>,
    /// Servers hosted on this PC (processes, console buffers, tunnel addresses).
    pub servers: std::sync::Arc<crate::servers::Servers>,
    /// Pause / cancel of the install in progress.
    pub install: Mutex<launcher_core::Control>,
    /// Port of the world the running game opened to LAN.
    pub lan_port: Mutex<Option<u16>>,
    /// Ring buffer so a re-opened window can replay the log.
    pub logs: Mutex<VecDeque<GameLog>>,
}

/// Lock without propagating poisoning: a panicked writer must not brick the app.
pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
