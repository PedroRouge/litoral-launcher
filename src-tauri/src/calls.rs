//! Voice call commands, the incoming-call watcher for when the window is gone (low power while playing)
//! and the global push-to-talk key. The audio itself lives in the window.

use std::sync::atomic::Ordering;
use std::sync::OnceLock;
use std::time::Duration;

use launcher_core::calls::{self, CallPoll, RelayPass};
use launcher_core::yggdrasil;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use crate::bridge::{friends_account, need_account};
use crate::state::{lock, AppState};
use crate::{background, events};

type CmdResult<T> = Result<T, String>;

/// How often an incoming call is looked for while there is no window. With one, the window does it.
const WATCH_EVERY: Duration = Duration::from_secs(12);

fn text(e: launcher_core::Error) -> String {
    e.to_string()
}

/// One client for every call request: a new one each time paid a fresh TLS handshake, which was most of
/// the wait while two players connected.
fn http() -> CmdResult<reqwest::Client> {
    static HTTP: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(client) = HTTP.get() {
        return Ok(client.clone());
    }
    let client = yggdrasil::http_client().map_err(text)?;
    Ok(HTTP.get_or_init(|| client).clone())
}

async fn session(app: &AppHandle) -> CmdResult<(reqwest::Client, yggdrasil::Account)> {
    let account = friends_account(app).await?.ok_or_else(need_account)?;
    Ok((http()?, account))
}

/// Empty without an account, so the UI can poll without caring.
#[tauri::command]
pub async fn call_poll(app: AppHandle, after: i64) -> CmdResult<CallPoll> {
    let Some(a) = friends_account(&app).await? else { return Ok(CallPoll::default()) };
    calls::poll(&http()?, &a, after).await.map_err(text)
}

#[tauri::command]
pub async fn call_start(app: AppHandle, username: String) -> CmdResult<i64> {
    let (http, a) = session(&app).await?;
    calls::start(&http, &a, &username).await.map_err(text)
}

#[tauri::command]
pub async fn call_accept(app: AppHandle, id: i64) -> CmdResult<()> {
    let (http, a) = session(&app).await?;
    calls::accept(&http, &a, id).await.map_err(text)
}

#[tauri::command]
pub async fn call_leave(app: AppHandle, id: i64) -> CmdResult<()> {
    let (http, a) = session(&app).await?;
    calls::leave(&http, &a, id).await.map_err(text)
}

#[tauri::command]
pub async fn call_signal(app: AppHandle, id: i64, to: String, kind: String, sdp: String) -> CmdResult<()> {
    let (http, a) = session(&app).await?;
    calls::signal(&http, &a, id, &to, &kind, &sdp).await.map_err(text)
}

#[tauri::command]
pub async fn call_escalate(app: AppHandle, id: i64) -> CmdResult<&'static str> {
    let (http, a) = session(&app).await?;
    calls::escalate(&http, &a, id).await.map_err(text)
}

#[tauri::command]
pub async fn call_token(app: AppHandle, id: i64) -> CmdResult<RelayPass> {
    let (http, a) = session(&app).await?;
    calls::token(&http, &a, id).await.map_err(text)
}

#[tauri::command]
pub async fn voice_join(app: AppHandle, channel: i64) -> CmdResult<()> {
    let (http, a) = session(&app).await?;
    calls::voice_join(&http, &a, channel).await.map_err(text)
}

#[tauri::command]
pub async fn voice_leave(app: AppHandle, channel: i64) -> CmdResult<()> {
    let (http, a) = session(&app).await?;
    calls::voice_leave(&http, &a, channel).await.map_err(text)
}

#[tauri::command]
pub async fn voice_poll(app: AppHandle, channel: i64, after: i64) -> CmdResult<CallPoll> {
    let (http, a) = session(&app).await?;
    calls::voice_poll(&http, &a, channel, after).await.map_err(text)
}

#[tauri::command]
pub async fn voice_signal(app: AppHandle, channel: i64, to: String, kind: String, sdp: String) -> CmdResult<()> {
    let (http, a) = session(&app).await?;
    calls::voice_signal(&http, &a, channel, &to, &kind, &sdp).await.map_err(text)
}

#[tauri::command]
pub async fn voice_escalate(app: AppHandle, channel: i64) -> CmdResult<&'static str> {
    let (http, a) = session(&app).await?;
    calls::voice_escalate(&http, &a, channel).await.map_err(text)
}

#[tauri::command]
pub async fn voice_token(app: AppHandle, channel: i64) -> CmdResult<RelayPass> {
    let (http, a) = session(&app).await?;
    calls::voice_token(&http, &a, channel).await.map_err(text)
}

/// While a call is on, the window is neither destroyed for low power nor quit by closing it.
#[tauri::command]
pub fn call_set_active(app: AppHandle, active: bool) {
    let state = app.state::<AppState>();
    if !state.call_active.swap(active, Ordering::Relaxed) || active {
        return;
    }
    // The call kept the window open over a running game: low power applies again, unless it is being used.
    let focused = app.get_webview_window(events::MAIN).is_some_and(|w| w.is_focused().unwrap_or(false));
    if !focused && state.low_power.load(Ordering::Relaxed) && lock(&state.running).is_some() {
        events::close_for_low_power(&app);
    }
}

/// Windows notification for an incoming call, unless the launcher is already in front.
#[tauri::command]
pub fn call_announce(app: AppHandle, from: String) {
    announce(&app, &from);
}

fn announce(app: &AppHandle, from: &str) {
    let prefs = background::prefs(app);
    if !prefs.notify || crate::chat::in_front(app) {
        return;
    }
    let body = if prefs.spanish { "Te está llamando. Abrí el launcher para atender." } else { "Is calling you. Open the launcher to answer." };
    background::show(app, from, body);
}

/// With the window closed (low power while playing) the ringing is noticed here, without bringing
/// the window back: a Windows notification says who it is, and opening the launcher from the tray
/// shows the call, ready to answer.
pub async fn watch(app: AppHandle) {
    let mut tick = tokio::time::interval(WATCH_EVERY);
    let mut rung = 0;
    let mut http = None;
    loop {
        tick.tick().await;
        if app.get_webview_window(events::MAIN).is_some() {
            http = None;
            continue;
        }
        // A window that is gone cannot be in a call.
        app.state::<AppState>().call_active.store(false, Ordering::Relaxed);
        let Ok(Some(account)) = friends_account(&app).await else { continue };
        if http.is_none() {
            http = yggdrasil::http_client().ok();
        }
        let Some(client) = &http else { continue };
        let Ok(CallPoll { call: Some(call), .. }) = calls::poll(client, &account, 0).await else { continue };
        if call.state == "ringing" && call.id != rung {
            rung = call.id;
            announce(&app, &call.from);
        }
    }
}

/// Registers `key` (a `KeyboardEvent.code`, e.g. `KeyV` or `F8`) as the push-to-talk key, or releases it
/// with `None`. Also with Ctrl and Shift held, which Minecraft uses to sprint and sneak.
/// Windows reserves a registered key: while it is on, other programs, the game included, do not get it.
#[tauri::command]
pub fn call_ptt_key(app: AppHandle, key: Option<String>) -> CmdResult<()> {
    let shortcuts = app.global_shortcut();
    let failed = |e: tauri_plugin_global_shortcut::Error| format!("ptt_unavailable: {e}");
    let state = app.state::<AppState>();
    let mut held = lock(&state.ptt);
    for s in held.drain(..) {
        if let Err(e) = shortcuts.unregister(s) {
            tracing::warn!("could not release the talk key: {e}");
        }
    }
    let Some(key) = key else { return Ok(()) };
    let code: Code = key.parse().map_err(|_| "ptt_unavailable: that key cannot be used".to_string())?;
    for mods in [Modifiers::empty(), Modifiers::CONTROL, Modifiers::SHIFT, Modifiers::CONTROL | Modifiers::SHIFT] {
        let shortcut = Shortcut::new(Some(mods), code);
        let registered = shortcuts.on_shortcut(shortcut, |app, _, event| {
            let _ = app.emit("ptt", event.state == ShortcutState::Pressed);
        });
        match registered {
            Ok(()) => held.push(shortcut),
            // The plain key is required; a taken modifier combination is not worth failing for.
            Err(e) if mods.is_empty() => return Err(failed(e)),
            Err(e) => tracing::debug!("talk key with modifiers not available: {e}"),
        }
    }
    Ok(())
}
