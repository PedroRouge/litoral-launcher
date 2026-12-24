//! Friend invitation links: the `litoral://` protocol and the commands behind it.
//! A link only ever leaves a code waiting; the window asks the player before anything is redeemed.

use std::sync::Mutex;

use launcher_core::friend_invites::{self, InviteInfo, NewInvite, Redeemed, SentInvite};
use launcher_core::yggdrasil::{self, Account};
use tauri::{App, AppHandle, Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;

use crate::bridge::{friends_account, need_account};
use crate::events;
use crate::state::lock;

/// The code of the last link opened, until the window picks it up.
#[derive(Default)]
struct PendingInvite(Mutex<Option<String>>);

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn keep<'a>(app: &AppHandle, links: impl Iterator<Item = &'a str>) {
    let Some(code) = links.filter_map(friend_invites::code_from_link).last() else { return };
    *lock(&app.state::<PendingInvite>().0) = Some(code);
    events::show_window(app);
    // A window being rebuilt misses this and asks on its own when it loads.
    let _ = app.emit("friend-invite", ());
}

pub fn setup(app: &App) {
    app.manage(PendingInvite::default());
    // Installs register the scheme, but not the portable Linux build or a copy that was moved.
    #[cfg(any(windows, target_os = "linux"))]
    if let Err(e) = app.deep_link().register_all() {
        tracing::warn!("could not register the litoral:// links: {e}");
    }
    let handle = app.handle().clone();
    app.deep_link().on_open_url(move |event| {
        keep(&handle, event.urls().iter().map(|u| u.as_str()));
    });
    // The link that started the launcher.
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        keep(app.handle(), urls.iter().map(|u| u.as_str()));
    }
}

async fn account(app: &AppHandle) -> Result<Account, String> {
    friends_account(app).await?.ok_or_else(need_account)
}

#[tauri::command]
pub fn friend_invite_take(app: AppHandle) -> Option<String> {
    lock(&app.state::<PendingInvite>().0).take()
}

#[tauri::command]
pub async fn friend_invite_create(app: AppHandle, days: Option<u32>) -> Result<NewInvite, String> {
    let a = account(&app).await?;
    let http = yggdrasil::http_client().map_err(err)?;
    friend_invites::create(&http, &a, days).await.map_err(err)
}

#[tauri::command]
pub async fn friend_invites_list(app: AppHandle) -> Result<Vec<SentInvite>, String> {
    let a = account(&app).await?;
    let http = yggdrasil::http_client().map_err(err)?;
    friend_invites::list(&http, &a).await.map_err(err)
}

#[tauri::command]
pub async fn friend_invite_revoke(app: AppHandle, id: i64) -> Result<(), String> {
    let a = account(&app).await?;
    let http = yggdrasil::http_client().map_err(err)?;
    friend_invites::revoke(&http, &a, id).await.map_err(err)
}

#[tauri::command]
pub async fn friend_invite_lookup(app: AppHandle, code: String) -> Result<InviteInfo, String> {
    let a = account(&app).await?;
    let http = yggdrasil::http_client().map_err(err)?;
    friend_invites::lookup(&http, &a, &code).await.map_err(err)
}

#[tauri::command]
pub async fn friend_invite_redeem(app: AppHandle, code: String) -> Result<Redeemed, String> {
    let a = account(&app).await?;
    let http = yggdrasil::http_client().map_err(err)?;
    friend_invites::redeem(&http, &a, &code).await.map_err(err)
}
