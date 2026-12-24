//! Commands of plugin servers (Paper, Purpur), planned restarts and copies, and the "fix it" button.

use std::path::PathBuf;

use launcher_core::fixes::{Fix, FixResult};
use launcher_core::help::TargetKind;
use launcher_core::server_schedule::{self, Schedule};
use launcher_core::software::{self, Plugin, Software, SoftwareBuild, SoftwareUpdate};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::server_progress::{self, Plan};
use crate::server_timers::{self, ScheduleView};
use crate::servers::{core, ensure_stopped, logs, world_lock};
use crate::state::{lock, AppState};

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn server_software_versions(app: AppHandle, software: Software) -> Result<Vec<String>, String> {
    core(&app).software_versions(software).await.map_err(err)
}

#[tauri::command]
pub async fn server_software_build(app: AppHandle, software: Software, mc_version: String) -> Result<SoftwareBuild, String> {
    core(&app).software_latest(software, &mc_version).await.map_err(err)
}

#[tauri::command]
pub async fn server_software_update(app: AppHandle, id: String, mc_version: Option<String>, allow_experimental: bool) -> Result<SoftwareUpdate, String> {
    let _world = world_lock(&app, &id).lock_owned().await;
    ensure_stopped(&app, &id)?;
    let (tx, forwarder) = server_progress::channel(&app, Some(format!("server:{id}")), Plan::Vanilla);
    let done = core(&app).software_update(&id, mc_version.as_deref(), allow_experimental, Some(tx)).await;
    server_progress::finish(forwarder).await;
    done.map_err(err)
}

#[tauri::command]
pub async fn server_plugins_list(app: AppHandle, id: String) -> Result<Vec<Plugin>, String> {
    software::plugins(core(&app).paths(), &id).await.map_err(err)
}

/// Plugins only change while the server is stopped: a running one holds its jars open.
/// A plugin is code that runs on this PC, so the path comes from the system dialog, never from the page.
/// Returns `None` when the player cancels.
#[tauri::command]
pub async fn server_plugin_add(app: AppHandle, id: String) -> Result<Option<Plugin>, String> {
    let dialog = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.dialog().file().add_filter("Plugin", &["jar"]).blocking_pick_file())
        .await
        .map_err(err)?;
    let Some(picked) = picked else { return Ok(None) };
    let path: PathBuf = picked.into_path().map_err(err)?;
    let _world = world_lock(&app, &id).lock_owned().await;
    ensure_stopped(&app, &id)?;
    software::add_plugin(core(&app).paths(), &id, path).await.map(Some).map_err(err)
}

#[tauri::command]
pub async fn server_plugin_set_enabled(app: AppHandle, id: String, file: String, enabled: bool) -> Result<Plugin, String> {
    let _world = world_lock(&app, &id).lock_owned().await;
    ensure_stopped(&app, &id)?;
    software::set_plugin_enabled(core(&app).paths(), &id, &file, enabled).await.map_err(err)
}

#[tauri::command]
pub async fn server_plugin_remove(app: AppHandle, id: String, file: String) -> Result<(), String> {
    let _world = world_lock(&app, &id).lock_owned().await;
    ensure_stopped(&app, &id)?;
    software::remove_plugin(core(&app).paths(), &id, &file).await.map_err(err)
}

/// Opens the `plugins/` folder in the file explorer.
#[tauri::command]
pub async fn server_plugins_open(app: AppHandle, id: String) -> Result<(), String> {
    let dir = software::plugins_dir(core(&app).paths(), &id).await.map_err(err)?;
    app.opener().open_path(dir.to_string_lossy(), None::<&str>).map_err(err)
}

#[tauri::command]
pub async fn server_schedule_get(app: AppHandle, id: String) -> Result<ScheduleView, String> {
    let schedule = server_schedule::get(core(&app).paths(), &id).await.map_err(err)?;
    Ok(server_timers::view(&app, &id, schedule))
}

#[tauri::command]
pub async fn server_schedule_set(app: AppHandle, id: String, schedule: Schedule) -> Result<ScheduleView, String> {
    let saved = server_schedule::set(core(&app).paths(), &id, schedule).await.map_err(err)?;
    Ok(server_timers::view(&app, &id, saved))
}

/// A server's console lives here; the game's is sent by the window.
fn console(app: &AppHandle, kind: TargetKind, id: &str, sent: Vec<String>) -> Vec<String> {
    match kind {
        TargetKind::Instance => sent,
        TargetKind::Server => logs(app, id).into_iter().map(|l| l.line).collect(),
    }
}

#[tauri::command]
pub async fn diagnose_fixes(app: AppHandle, kind: TargetKind, id: String, lines: Vec<String>) -> Result<Vec<Fix>, String> {
    let lines = console(&app, kind, &id, lines);
    core(&app).fix_plan(kind, &id, lines).await.map_err(err)
}

fn game_in_use(app: &AppHandle, instance: &str) -> Result<(), String> {
    if lock(&app.state::<AppState>().running).as_deref() == Some(instance) {
        return Err("game_running: close the game first".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn apply_fix(app: AppHandle, kind: TargetKind, id: String, fix_id: String, lines: Vec<String>) -> Result<FixResult, String> {
    let lines = console(&app, kind, &id, lines);
    let world = match kind {
        TargetKind::Instance => {
            game_in_use(&app, &id)?;
            None
        }
        TargetKind::Server => {
            let guard = world_lock(&app, &id).lock_owned().await;
            ensure_stopped(&app, &id)?;
            // Some fixes add the mod to the instance the server follows.
            let server = launcher_core::hosting::get(core(&app).paths(), &id).await.map_err(err)?;
            if let Some(source) = &server.source_instance_id {
                game_in_use(&app, source)?;
            }
            Some(guard)
        }
    };
    let done = core(&app).apply_fix(kind, &id, &fix_id, lines).await.map_err(err);
    drop(world);
    done
}
