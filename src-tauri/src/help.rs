//! Commands of the diagnosis dialog and the memory advice.

use std::path::PathBuf;

use launcher_core::help::{RamAdvice, Report, TargetKind};
use tauri::AppHandle;

use crate::servers::{core, logs};

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// A server's console lives here; the game's is sent by the window.
fn console(app: &AppHandle, kind: TargetKind, id: &str, sent: Vec<String>) -> Vec<String> {
    match kind {
        TargetKind::Instance => sent,
        TargetKind::Server => logs(app, id).into_iter().map(|l| l.line).collect(),
    }
}

#[tauri::command]
pub async fn diagnose(app: AppHandle, kind: TargetKind, id: String, lines: Vec<String>) -> Result<Report, String> {
    let lines = console(&app, kind, &id, lines);
    core(&app).diagnose(kind, &id, lines).await.map_err(err)
}

/// `names` are the offline account names the window knows, to be removed from the zip.
#[tauri::command]
pub async fn diag_export(app: AppHandle, kind: TargetKind, id: String, lines: Vec<String>, names: Vec<String>, dest: String) -> Result<u32, String> {
    let lines = console(&app, kind, &id, lines);
    core(&app).diag_export(kind, &id, lines, names, PathBuf::from(dest)).await.map_err(err)
}

#[tauri::command]
pub async fn ram_advice(app: AppHandle, kind: TargetKind, id: String) -> Result<RamAdvice, String> {
    core(&app).ram_advice(kind, &id).await.map_err(err)
}

#[tauri::command]
pub async fn server_set_ram(app: AppHandle, id: String, ram_mb: u32) -> Result<(), String> {
    launcher_core::hosting::set_ram(core(&app).paths(), &id, ram_mb).await.map_err(err)
}
