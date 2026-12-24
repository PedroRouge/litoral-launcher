//! Community commands. Like the chat, everything goes through the Litoral account server.

use launcher_core::communities::{self, Action, ChannelPage, Detail, Inbox};
use launcher_core::yggdrasil;
use serde_json::Value;
use tauri::AppHandle;

use crate::bridge::{friends_account, need_account};

type CmdResult<T> = Result<T, String>;

fn text(e: launcher_core::Error) -> String {
    e.to_string()
}

async fn session(app: &AppHandle) -> CmdResult<(reqwest::Client, yggdrasil::Account)> {
    let account = friends_account(app).await?.ok_or_else(need_account)?;
    Ok((yggdrasil::http_client().map_err(text)?, account))
}

/// Empty without an account, so the UI can poll without caring.
#[tauri::command]
pub async fn chat_inbox(app: AppHandle) -> CmdResult<Inbox> {
    let Some(a) = friends_account(&app).await? else { return Ok(Inbox::default()) };
    let http = yggdrasil::http_client().map_err(text)?;
    communities::inbox(&http, &a).await.map_err(text)
}

#[tauri::command]
pub async fn community_detail(app: AppHandle, id: i64) -> CmdResult<Detail> {
    let (http, a) = session(&app).await?;
    communities::detail(&http, &a, id).await.map_err(text)
}

#[tauri::command]
pub async fn community_messages(app: AppHandle, channel_id: i64, after: i64) -> CmdResult<ChannelPage> {
    let (http, a) = session(&app).await?;
    communities::page(&http, &a, channel_id, after).await.map_err(text)
}

#[tauri::command]
pub async fn community_action(app: AppHandle, action: Action) -> CmdResult<Value> {
    let (http, a) = session(&app).await?;
    communities::act(&http, &a, action).await.map_err(text)
}
