//! Tray icon shown while the window is out of sight: closed for low-power play, or hidden so hosted
//! servers keep running.

use std::time::Duration;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

use crate::state::{lock, AppState};
use crate::{background, bridge, events, servers};

const TRAY_ID: &str = "launcher-tray";

fn status_label(status: &str, spanish: bool) -> &'static str {
    match (status, spanish) {
        ("preparing", false) => "preparing",
        ("preparing", true) => "preparando",
        ("starting", false) => "starting",
        ("starting", true) => "iniciando",
        ("running", false) => "running",
        ("running", true) => "en marcha",
        ("stopping", false) => "stopping",
        ("stopping", true) => "deteniendo",
        ("saving", false) => "saving a world copy",
        ("saving", true) => "guardando copia",
        (_, false) => "restarting",
        (_, true) => "reiniciando",
    }
}

fn menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let es = background::prefs(app).spanish;
    let t = |en: &'static str, spanish: &'static str| if es { spanish } else { en };
    let active = servers::active_servers(app);
    let playing = lock(&app.state::<AppState>().running).is_some();
    let menu = Menu::new(app)?;
    let item = |id: &str, text: &str, enabled: bool| MenuItem::with_id(app, id, text, enabled, None::<&str>);
    menu.append(&item("show", t("Open", "Abrir"), true)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    if active.is_empty() {
        menu.append(&item("status", t("No server running", "Ningún servidor en marcha"), false)?)?;
    }
    for (i, (name, status)) in active.iter().enumerate() {
        menu.append(&item(&format!("status-{i}"), &format!("{name}: {}", status_label(status, es)), false)?)?;
    }
    if playing {
        menu.append(&item("stop-game", t("Stop game", "Cerrar el juego"), true)?)?;
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    let quit = match active.len() {
        0 => t("Quit", "Salir"),
        1 => t("Stop server and quit", "Detener servidor y salir"),
        _ => t("Stop servers and quit", "Detener servidores y salir"),
    };
    menu.append(&item("quit", quit, true)?)?;
    Ok(menu)
}

pub fn show(app: &AppHandle) -> tauri::Result<()> {
    if app.tray_by_id(TRAY_ID).is_some() {
        refresh(app);
        return Ok(());
    }
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Litoral Launcher")
        .menu(&menu(app)?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                events::show_window(app);
            }
            "stop-game" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = bridge::kill(&app).await;
                });
            }
            "quit" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    // Servers save and stop first: exiting would cut them off mid-save.
                    servers::stop_all_and_wait(&app, Duration::from_secs(30)).await;
                    let playing = lock(&app.state::<AppState>().running).is_some();
                    if playing {
                        // Exiting right after the order would leave the game's process running with no launcher.
                        bridge::kill_and_wait(&app, Duration::from_secs(5)).await;
                    }
                    app.exit(0);
                });
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                events::show_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

/// Brings the menu up to date; does nothing while there is no tray icon.
pub fn refresh(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else { return };
    if let Err(e) = menu(app).and_then(|m| tray.set_menu(Some(m))) {
        tracing::warn!("could not update the tray menu: {e}");
    }
}

pub fn hide(app: &AppHandle) {
    let _ = app.remove_tray_by_id(TRAY_ID);
}
