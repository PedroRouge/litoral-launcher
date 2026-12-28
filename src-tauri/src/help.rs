//! Commands of the diagnosis dialog and the memory advice.

use std::path::PathBuf;

use launcher_core::help::{RamAdvice, Report, TargetKind};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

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
/// The destination comes from the native save dialog opened here, never from the page.
/// `None` means the player cancelled the dialog.
#[tauri::command]
pub async fn diag_export(app: AppHandle, kind: TargetKind, id: String, lines: Vec<String>, names: Vec<String>, default_name: String) -> Result<Option<u32>, String> {
    let lines = console(&app, kind, &id, lines);
    let name = suggested_name(&default_name);
    let dialog = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.dialog().file().set_file_name(name).add_filter("Zip", &["zip"]).blocking_save_file())
        .await
        .map_err(|e| format!("save_failed: {e}"))?;
    let Some(path) = picked else { return Ok(None) };
    let path: PathBuf = path.into_path().map_err(|e| format!("save_failed: {e}"))?;
    core(&app).diag_export(kind, &id, lines, names, path).await.map(Some).map_err(err)
}

/// Only a bare file name is taken from the page as a suggestion: no directories, always `.zip`.
fn suggested_name(raw: &str) -> String {
    let base: String = raw.rsplit(['/', '\\']).next().unwrap_or("").chars().filter(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_')).take(80).collect();
    let base = base.trim_matches('.');
    if base.is_empty() { "diagnostic.zip".into() } else if base.to_ascii_lowercase().ends_with(".zip") { base.into() } else { format!("{base}.zip") }
}

#[cfg(test)]
mod tests {
    use super::suggested_name;

    #[test]
    fn suggested_name_is_a_bare_zip_name() {
        assert_eq!(suggested_name("diagnostic-Mi_mundo.zip"), "diagnostic-Mi_mundo.zip");
        assert_eq!(suggested_name("..\\..\\evil"), "evil.zip");
        assert_eq!(suggested_name("C:/x/y/a.ZIP"), "a.ZIP");
        assert_eq!(suggested_name(""), "diagnostic.zip");
        assert_eq!(suggested_name("..."), "diagnostic.zip");
    }
}

#[tauri::command]
pub async fn ram_advice(app: AppHandle, kind: TargetKind, id: String) -> Result<RamAdvice, String> {
    core(&app).ram_advice(kind, &id).await.map_err(err)
}

#[tauri::command]
pub async fn server_set_ram(app: AppHandle, id: String, ram_mb: u32) -> Result<(), String> {
    launcher_core::hosting::set_ram(core(&app).paths(), &id, ram_mb).await.map_err(err)
}
