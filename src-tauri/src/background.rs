//! What the launcher does while its window is out of sight: keeping servers up from the tray and
//! telling the host what happens through Windows notifications.

use tauri::{AppHandle, Manager, Window, WindowEvent};
use tauri_plugin_notification::NotificationExt;

use crate::state::{lock, AppState};
use crate::{events, servers, tray};

/// Choices made in Settings, pushed by the UI at start and on every change.
#[derive(Clone, Copy)]
pub struct Prefs {
    pub close_to_tray: bool,
    pub notify: bool,
    pub spanish: bool,
}

impl Default for Prefs {
    fn default() -> Self {
        Self { close_to_tray: true, notify: true, spanish: true }
    }
}

pub fn prefs(app: &AppHandle) -> Prefs {
    *lock(&app.state::<AppState>().background)
}

pub(crate) fn show(app: &AppHandle, title: &str, body: &str) {
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        tracing::warn!("could not show a notification: {e}");
    }
}

pub fn player_joined(app: &AppHandle, server: &str, player: &str) {
    let p = prefs(app);
    if p.notify {
        let body = if p.spanish { format!("{player} entró al servidor") } else { format!("{player} joined the server") };
        show(app, server, &body);
    }
}

pub fn server_crashed(app: &AppHandle, server: &str, restarting: bool) {
    let p = prefs(app);
    if !p.notify {
        return;
    }
    let body = match (p.spanish, restarting) {
        (true, true) => "El servidor se cayó y se está reiniciando",
        (true, false) => "El servidor se cayó y quedó detenido",
        (false, true) => "The server crashed and is restarting",
        (false, false) => "The server crashed and is stopped",
    };
    show(app, server, body);
}

pub fn copy_failed(app: &AppHandle, server: &str) {
    let p = prefs(app);
    if p.notify {
        let body = if p.spanish { "No se pudo copiar el mundo. Mirá la consola." } else { "The world copy failed. Check the console." };
        show(app, server, body);
    }
}

/// Said once ever, the first time the window goes to the tray.
pub(crate) fn tray_notice(app: &AppHandle) {
    let marker = app.state::<launcher_core::LauncherCore>().paths().root().join("tray-notice-shown");
    if marker.exists() {
        return;
    }
    let body = match (prefs(app).spanish, servers::any_active(app)) {
        (true, true) => "Tu servidor sigue encendido. Abrí el launcher o salí desde el ícono de la bandeja.",
        (false, true) => "Your server keeps running. Open the launcher or quit from the tray icon.",
        (true, false) => "El launcher sigue en la bandeja para ahorrar memoria. Abrilo o salí desde su ícono.",
        (false, false) => "The launcher stays in the tray to save memory. Open it or quit from its icon.",
    };
    show(app, "Litoral Launcher", body);
    if let Err(e) = std::fs::write(&marker, b"") {
        tracing::warn!("could not remember the tray notice: {e}");
    }
}

/// Closing the window with a server up or a call on hides it and leaves the tray icon instead of quitting.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else { return };
    let app = window.app_handle();
    let in_call = app.state::<AppState>().call_active.load(std::sync::atomic::Ordering::Relaxed);
    let server = servers::any_active(app);
    if window.label() != events::MAIN || !prefs(app).close_to_tray || !(server || in_call) {
        return;
    }
    // Without a tray icon there would be no way back in, so the window closes as usual.
    match tray::show(app) {
        Ok(()) => {
            api.prevent_close();
            let _ = window.hide();
            if server {
                tray_notice(app);
            }
        }
        Err(e) => tracing::warn!("could not create the tray icon: {e}"),
    }
}
