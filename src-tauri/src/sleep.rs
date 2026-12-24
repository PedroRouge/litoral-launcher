//! Frees the webview (and its GPU memory) while nobody is looking at it: minimized, hidden in the tray
//! or behind a running game in low-power mode. The page has the last word, because only it knows whether
//! something on screen would be lost; the window is rebuilt where it was when it is opened again.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};
use tokio::time::Instant;

use crate::events::MAIN;
use crate::state::{lock, AppState};
use crate::{background, tray};

const TICK: Duration = Duration::from_secs(2);
/// A window minimized for a moment comes back instantly; only a real absence frees it.
const GRACE: Duration = Duration::from_secs(20);
/// How often the page is asked again while it has something that keeps it alive.
const ASK_AGAIN: Duration = Duration::from_secs(15);

/// Where the player was, so the rebuilt page opens on the same screen.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiSnapshot {
    view: String,
    chat_peer: Option<String>,
    selected_id: Option<String>,
}

#[derive(Clone, Copy)]
struct Geometry {
    position: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    maximized: bool,
}

#[derive(Default)]
pub struct Sleep {
    /// The window was destroyed on purpose: the process must not quit for lack of windows.
    asleep: AtomicBool,
    /// A game is running in low-power mode and the window has not gone yet.
    low_power_wanted: AtomicBool,
    snapshot: Mutex<Option<UiSnapshot>>,
    geometry: Mutex<Option<Geometry>>,
}

impl Sleep {
    pub fn is_asleep(&self) -> bool {
        self.asleep.load(Ordering::Relaxed)
    }

    fn wake(&self) {
        self.asleep.store(false, Ordering::Relaxed);
        self.low_power_wanted.store(false, Ordering::Relaxed);
    }
}

fn away(win: &WebviewWindow) -> bool {
    win.is_minimized().unwrap_or(false) || !win.is_visible().unwrap_or(true)
}

fn ask(app: &AppHandle) {
    let _ = app.emit("sleep-request", ());
}

/// The game is up and low-power mode is on: free the window as soon as the page allows it.
pub fn want_low_power(app: &AppHandle) {
    app.state::<AppState>().sleep.low_power_wanted.store(true, Ordering::Relaxed);
    ask(app);
}

fn record_geometry(app: &AppHandle, win: &WebviewWindow) {
    let (Ok(position), Ok(size), Ok(maximized)) = (win.outer_position(), win.inner_size(), win.is_maximized()) else { return };
    *lock(&app.state::<AppState>().sleep.geometry) = Some(Geometry { position, size, maximized });
}

/// Called before the window is shown or rebuilt.
pub fn wake(app: &AppHandle) {
    app.state::<AppState>().sleep.wake();
}

/// Puts a rebuilt window where the old one was.
pub fn restore_geometry(app: &AppHandle, win: &WebviewWindow) {
    let Some(g) = *lock(&app.state::<AppState>().sleep.geometry) else { return };
    let placed = if g.maximized { win.maximize() } else { win.set_size(g.size).and_then(|()| win.set_position(g.position)) };
    if let Err(e) = placed {
        tracing::warn!("could not restore the window position: {e}");
    }
}

/// Tells the page when it is out of sight and asks it to let go once it has been for a while.
pub async fn watch(app: AppHandle) {
    let mut tick = tokio::time::interval(TICK);
    let mut gone_since: Option<Instant> = None;
    let mut asked: Option<Instant> = None;
    let mut told = false;
    loop {
        tick.tick().await;
        let Some(win) = app.get_webview_window(MAIN) else {
            (gone_since, asked, told) = (None, None, false);
            continue;
        };
        let gone = away(&win);
        if gone != told {
            told = gone;
            let _ = win.emit("window-away", gone);
        }
        if gone {
            gone_since.get_or_insert_with(Instant::now);
        } else {
            gone_since = None;
            record_geometry(&app, &win);
        }
        let low_power = app.state::<AppState>().sleep.low_power_wanted.load(Ordering::Relaxed);
        let due = low_power || gone_since.is_some_and(|since| since.elapsed() >= GRACE);
        if due && asked.is_none_or(|at| at.elapsed() >= ASK_AGAIN) {
            asked = Some(Instant::now());
            ask(&app);
        }
    }
}

/// The page has nothing to lose: destroys the window, leaving the tray icon. Returns false when the
/// reason to do it is gone (the player is back, or a call is on).
#[tauri::command]
pub async fn ui_sleep(app: AppHandle, snapshot: UiSnapshot) -> bool {
    let Some(win) = app.get_webview_window(MAIN) else { return false };
    let state = app.state::<AppState>();
    if state.call_active.load(Ordering::Relaxed) {
        return false;
    }
    let low_power = state.sleep.low_power_wanted.load(Ordering::Relaxed)
        && state.low_power.load(Ordering::Relaxed)
        && lock(&state.running).is_some();
    if !low_power && !away(&win) {
        return false;
    }
    // Tray first so the process never ends up with no way back in.
    if let Err(e) = tray::show(&app) {
        tracing::warn!("could not create the tray icon: {e}");
        return false;
    }
    *lock(&state.sleep.snapshot) = Some(snapshot);
    state.sleep.low_power_wanted.store(false, Ordering::Relaxed);
    state.sleep.asleep.store(true, Ordering::Relaxed);
    // `destroy`, not `close`: closing by hand with a server running only hides the window.
    if let Err(e) = win.destroy() {
        tracing::warn!("could not free the window: {e}");
        state.sleep.asleep.store(false, Ordering::Relaxed);
        return false;
    }
    if !low_power {
        background::tray_notice(&app);
    }
    true
}

/// Where the player was before the window was freed; empty on a normal start.
#[tauri::command]
pub fn ui_restore(app: AppHandle) -> Option<UiSnapshot> {
    lock(&app.state::<AppState>().sleep.snapshot).take()
}
