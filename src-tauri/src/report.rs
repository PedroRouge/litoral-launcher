//! Commands of "Send log". Thin: the work (draft, cleaning, sending, receipts) is in `launcher_core::report`.
//! Nothing here sends by itself; the window calls `report_send` after the player agreed.

use std::path::PathBuf;

use launcher_core::report::{PreviewArgs, ReportPreview, ReportReceipt, ReportScope};
use serde::Deserialize;
use tauri::{AppHandle, Manager};

use crate::servers::core;
use crate::state::{lock, AppState};

type CmdResult<T> = Result<T, String>;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCmd {
    scope: ReportScope,
    reason: Option<String>,
    exit_code: Option<i32>,
    lang: Option<String>,
    /// Console lines of the window; when it sends none, the ones the launcher kept are used.
    lines: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextCmd {
    draft_id: String,
    #[serde(default)]
    include: Vec<String>,
    comment: Option<String>,
    /// `report_save_file` only.
    dest: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendCmd {
    draft_id: String,
    #[serde(default)]
    include: Vec<String>,
    comment: Option<String>,
    consent: bool,
}

/// Builds the cleaned draft of a report and returns its exact text. Reads logs; sends nothing.
#[tauri::command]
pub async fn report_preview(app: AppHandle, args: PreviewCmd) -> CmdResult<ReportPreview> {
    let lines = match args.lines {
        Some(l) => l,
        None => lock(&app.state::<AppState>().logs).iter().map(|l| l.line.clone()).collect(),
    };
    let a = PreviewArgs { reason: args.reason, exit_code: args.exit_code, lang: args.lang, lines };
    core(&app).report_preview(args.scope, a).await.map_err(err)
}

/// The exact text that would be sent for these sections, to copy it.
#[tauri::command]
pub async fn report_text(app: AppHandle, args: TextCmd) -> CmdResult<String> {
    core(&app).report_text(&args.draft_id, &args.include, args.comment.as_deref()).map_err(err)
}

/// Writes that text to a file the player chose.
#[tauri::command]
pub async fn report_save_file(app: AppHandle, args: TextCmd) -> CmdResult<()> {
    let dest = args.dest.ok_or_else(|| "report_server_error: no destination".to_string())?;
    core(&app).report_save_file(&args.draft_id, &args.include, args.comment.as_deref(), &PathBuf::from(dest)).await.map_err(err)
}

/// Sends the previewed draft. Refused without `consent: true`.
#[tauri::command]
pub async fn report_send(app: AppHandle, args: SendCmd) -> CmdResult<ReportReceipt> {
    core(&app).report_send(&args.draft_id, &args.include, args.comment.as_deref(), args.consent).await.map_err(err)
}

/// Reports this computer sent, newest first (the key to erase them stays on disk).
#[tauri::command]
pub async fn report_list(app: AppHandle) -> CmdResult<Vec<ReportReceipt>> {
    Ok(core(&app).report_list().await)
}

/// Asks the server to erase a report with the key kept when it was sent.
#[tauri::command]
pub async fn report_erase(app: AppHandle, code: String) -> CmdResult<()> {
    core(&app).report_erase(&code).await.map_err(err)
}
