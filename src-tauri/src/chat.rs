//! Chat commands, and the Windows notification for messages that arrive while the launcher is not in front.

use std::sync::OnceLock;
use std::time::Duration;

use launcher_core::chat::{self, ChatPage, Seen, Unread, Upload};
use launcher_core::communities::{self, Summary};
use launcher_core::yggdrasil;
use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

use crate::bridge::{friends_account, need_account};
use crate::{background, events};

type CmdResult<T> = Result<T, String>;

/// How often unread messages are checked while the window is not in front. While it is, the UI does it.
const WATCH_EVERY: Duration = Duration::from_secs(60);

fn text(e: launcher_core::Error) -> String {
    e.to_string()
}

/// One client for chat and communities, so sending and polling reuse the connection instead of paying a
/// new TLS handshake every time.
pub(crate) fn http() -> CmdResult<reqwest::Client> {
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

#[tauri::command]
pub async fn chat_send(app: AppHandle, username: String, text: String, reply_to: Option<i64>, client_id: Option<String>, retry: bool) -> CmdResult<i64> {
    let (http, a) = session(&app).await?;
    chat::send_text(&http, &a, &username, &text, reply_to, client_id.as_deref(), retry).await.map_err(self::text)
}

#[tauri::command]
pub async fn chat_conversation(app: AppHandle, with: String, after: i64) -> CmdResult<ChatPage> {
    let (http, a) = session(&app).await?;
    chat::conversation(&http, &a, &with, after).await.map_err(text)
}

#[tauri::command]
pub async fn chat_react(app: AppHandle, with: String, id: i64, emoji: String, on: bool) -> CmdResult<()> {
    let (http, a) = session(&app).await?;
    chat::react(&http, &a, &with, id, &emoji, on).await.map_err(text)
}

#[tauri::command]
pub async fn chat_typing(app: AppHandle, with: String) -> CmdResult<()> {
    let (http, a) = session(&app).await?;
    chat::typing(&http, &a, &with).await.map_err(text)
}

#[derive(Clone, Serialize)]
struct UploadProgress {
    id: String,
    sent: u64,
    total: u64,
}

fn percent_decode(s: &str) -> Option<String> {
    let mut out = Vec::with_capacity(s.len());
    let mut bytes = s.bytes();
    while let Some(b) = bytes.next() {
        if b != b'%' {
            out.push(b);
            continue;
        }
        let hex = [bytes.next()?, bytes.next()?];
        out.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
    }
    String::from_utf8(out).ok()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadMeta {
    upload_id: String,
    #[serde(flatten)]
    file: Upload,
}

/// The file arrives as the raw IPC body and its description in the `x-meta` header (percent-encoded JSON).
#[tauri::command]
pub async fn chat_upload(app: AppHandle, request: Request<'_>) -> CmdResult<i64> {
    let bad = || "invalid_upload: the file could not be read".to_string();
    let InvokeBody::Raw(bytes) = request.body() else { return Err(bad()) };
    let meta = request.headers().get("x-meta").and_then(|v| v.to_str().ok()).and_then(percent_decode).ok_or_else(bad)?;
    let meta: UploadMeta = serde_json::from_str(&meta).map_err(|_| bad())?;
    let (http, a) = session(&app).await?;
    let (handle, id) = (app.clone(), meta.upload_id);
    chat::upload(&http, &a, &meta.file, bytes.clone(), move |sent, total| {
        let _ = handle.emit("chat-upload", UploadProgress { id: id.clone(), sent, total });
    })
    .await
    .map_err(text)
}

/// The bytes of an attachment, handed to the UI without turning them into JSON.
#[tauri::command]
pub async fn chat_file(app: AppHandle, id: i64) -> CmdResult<Response> {
    let (http, a) = session(&app).await?;
    Ok(Response::new(chat::download(&http, &a, id).await.map_err(text)?))
}

/// Saves an attachment where the player chooses. The path comes from the system dialog, never from the page.
/// Returns false when they cancel.
#[tauri::command]
pub async fn chat_file_save(app: AppHandle, id: i64, name: String) -> CmdResult<bool> {
    let name = std::path::Path::new(&name).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "archivo".into());
    let dialog = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.dialog().file().set_file_name(name).blocking_save_file())
        .await
        .map_err(|e| format!("save_failed: {e}"))?;
    let Some(path) = picked else { return Ok(false) };
    let path = path.into_path().map_err(|e| format!("save_failed: {e}"))?;
    let (http, a) = session(&app).await?;
    let bytes = chat::download(&http, &a, id).await.map_err(text)?;
    tokio::fs::write(&path, bytes).await.map_err(|e| format!("save_failed: {e}"))?;
    Ok(true)
}

pub(crate) fn in_front(app: &AppHandle) -> bool {
    app.get_webview_window(events::MAIN).is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
}

/// Communities with something unread, keyed by id so that two with the same name stay apart.
fn community_news(list: &[Summary]) -> Vec<Unread> {
    list.iter().filter(|c| !c.muted && c.unread > 0).map(|c| Unread { username: c.id.to_string(), count: c.unread, last_id: c.last_id }).collect()
}

/// Announces new messages with a Windows notification while the launcher is minimized, in the tray or behind.
/// It asks the server once a minute and only then; in front, the UI shows its own notice.
pub async fn watch(app: AppHandle) {
    let mut tick = tokio::time::interval(WATCH_EVERY);
    let (mut seen, mut groups) = (Seen::default(), Seen::default());
    let mut who = String::new();
    loop {
        tick.tick().await;
        if !background::prefs(&app).notify || (seen.ready() && in_front(&app)) {
            continue;
        }
        let Ok(Some(account)) = friends_account(&app).await else { continue };
        if account.uuid != who {
            (who, seen, groups) = (account.uuid.clone(), Seen::default(), Seen::default());
        }
        let Ok(http) = http() else { continue };
        let Ok(inbox) = communities::inbox(&http, &account).await else { continue };
        let news = seen.news(&inbox.unread);
        let group_news = groups.news(&community_news(&inbox.communities));
        if in_front(&app) {
            continue;
        }
        let spanish = background::prefs(&app).spanish;
        for name in news {
            background::show(&app, &name, if spanish { "Te escribió en el chat" } else { "Sent you a message" });
        }
        for id in group_news {
            if let Some(c) = inbox.communities.iter().find(|c| c.id.to_string() == id) {
                background::show(&app, &c.name, if spanish { "Hay mensajes nuevos en la comunidad" } else { "New messages in the community" });
            }
        }
    }
}
