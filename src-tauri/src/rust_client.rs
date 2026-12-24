//! Tauri commands of the Rust client: the catalog, its versions, and installing it.
//! Thin: the work is in `launcher_core::rust_client`.

use std::sync::atomic::Ordering;

use launcher_core::rust_client::catalog::{Client, Stability, Support, Text};
use launcher_core::rust_client::InstallStatus;
use launcher_core::{LauncherCore, Progress};
use tauri::{AppHandle, Manager, State};
use tokio::sync::mpsc;

use crate::model::{LocalizedText, RustCatalogView, RustClientInfo, RustVersionView};
use crate::state::AppState;

type CmdResult<T> = Result<T, String>;

fn text(t: &Text) -> Option<LocalizedText> {
    (!t.es.is_empty() || !t.en.is_empty()).then(|| LocalizedText { es: t.es.clone(), en: t.en.clone() })
}

fn version(v: &launcher_core::rust_client::catalog::Version) -> RustVersionView {
    RustVersionView {
        mc: v.mc.clone(),
        support: match v.support {
            Support::Native => "native",
            Support::Translated => "translated",
            Support::Untested => "untested",
        }
        .into(),
        caveat: v.caveat.as_ref().and_then(text),
    }
}

fn info(c: &Client) -> RustClientInfo {
    let (os, arch) = launcher_core::rust_client::install::host();
    let build = launcher_core::rust_client::install::pick_build(c, os, arch);
    RustClientInfo {
        id: c.id.clone(),
        name: c.name.clone(),
        license: c.license.clone(),
        homepage: c.homepage.clone(),
        source_url: c.source_url.clone(),
        based_on: c.based_on.clone(),
        tag: c.tag.clone(),
        stability: match c.stability {
            Stability::Experimental => "experimental",
            Stability::Beta => "beta",
        }
        .into(),
        needs_litoral_account: c.needs_litoral_account,
        available: build.is_some(),
        size_bytes: build.map(|b| b.size),
        sha256: build.map(|b| b.sha256.clone()),
        build_url: build.map(|b| b.url.clone()),
        versions: c.versions.iter().map(version).collect(),
        notes: c.notes.as_ref().and_then(text),
    }
}

fn core(app: &AppHandle) -> LauncherCore {
    app.state::<LauncherCore>().inner().clone()
}

/// The catalog of Rust clients: the copy in the launcher, a saved one or a fresh one. Never fails for
/// lack of network; `refresh` asks for a fresh copy now (a retry from the offline state).
#[tauri::command]
pub async fn rust_catalog(app: AppHandle, refresh: Option<bool>) -> CmdResult<RustCatalogView> {
    let view = core(&app).rust_catalog(refresh.unwrap_or(false)).await.map_err(|e| e.to_string())?;
    for issue in &view.issues {
        tracing::warn!("rust catalog: {issue}");
    }
    Ok(RustCatalogView {
        clients: view.catalog.clients.iter().map(info).collect(),
        source: serde_json::to_value(view.source).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default(),
        stale: view.stale,
        updated: view.catalog.updated.clone(),
    })
}

/// Minecraft versions a client plays, newest first as the catalog lists them.
#[tauri::command]
pub async fn rust_list_versions(app: AppHandle, client: String) -> CmdResult<Vec<RustVersionView>> {
    let view = core(&app).rust_catalog(false).await.map_err(|e| e.to_string())?;
    let found = view.catalog.clients.iter().find(|c| c.id == client);
    found
        .map(|c| c.versions.iter().map(version).collect())
        .ok_or_else(|| format!("rust_unknown_client: no client named {client}"))
}

/// Whether the client is on disk: `{ state: "notInstalled" | "installed" | "unsupported" | "unavailable" }`.
#[tauri::command]
pub async fn rust_status(app: AppHandle, client: String) -> CmdResult<InstallStatus> {
    core(&app).rust_status(&client).await.map_err(|e| e.to_string())
}

/// Downloads and installs the client; progress as `rust-install-progress`. Pause and cancel are
/// `install_pause` and `install_cancel`, like any other download.
#[tauri::command]
pub async fn rust_install(app: AppHandle, state: State<'_, AppState>, client: String) -> CmdResult<InstallStatus> {
    if state.rust_installing.swap(true, Ordering::SeqCst) {
        return Err("rust_install_busy: the Rust client is already being installed".into());
    }
    let (tx, rx) = mpsc::unbounded_channel::<Progress>();
    let fwd = tauri::async_runtime::spawn(crate::bridge::forward_rust_progress(app.clone(), None, client.clone(), rx));
    let result = crate::bridge::controlled_core(&app).rust_install(&client, Some(tx)).await;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), fwd).await;
    state.rust_installing.store(false, Ordering::SeqCst);
    result.map_err(|e| e.to_string())
}

/// Installs the client again over a damaged copy (`rust_missing_library`, `rust_hash_mismatch`,
/// `rust_missing_binary`, a client that will not start). Same progress event, pause and cancel as
/// `rust_install`. Refused with `rust_client_in_use` while an instance that uses the client is running;
/// a failure leaves the old copy as it was.
#[tauri::command]
pub async fn rust_reinstall(app: AppHandle, state: State<'_, AppState>, client: String) -> CmdResult<InstallStatus> {
    let running = crate::state::lock(&state.running).clone();
    if state.rust_installing.swap(true, Ordering::SeqCst) {
        return Err("rust_install_busy: the Rust client is already being installed".into());
    }
    let (tx, rx) = mpsc::unbounded_channel::<Progress>();
    let fwd = tauri::async_runtime::spawn(crate::bridge::forward_rust_progress(app.clone(), None, client.clone(), rx));
    let result = crate::bridge::controlled_core(&app).rust_reinstall(&client, running.as_deref(), Some(tx)).await;
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), fwd).await;
    state.rust_installing.store(false, Ordering::SeqCst);
    result.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn client(builds: &str) -> Client {
        let json = format!(
            r#"{{"schema":1,"updated":"2026-12-24","clients":[{{"id":"litoral-rust-client","name":"T","license":"GPL-3.0-or-later","homepage":"https://example.com","tag":"v1","stability":"experimental","builds":[{builds}],"versions":[{{"mc":"26.3","support":"native"}}]}}]}}"#
        );
        let policy = launcher_core::rust_client::Policy::for_build(false, false);
        launcher_core::rust_client::catalog::parse(json.as_bytes(), &policy).unwrap().0.clients.remove(0)
    }

    #[test]
    fn the_build_of_this_computer_brings_its_hash_and_origin() {
        let (os, arch) = launcher_core::rust_client::install::host();
        let url = "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1/c.zip";
        let sha = "ab".repeat(32);
        let b = format!(r#"{{"os":"{os}","arch":"{arch}","url":"{url}","sha256":"{sha}","size":10,"exe":"c.exe"}}"#);
        let i = info(&client(&b));
        assert_eq!((i.sha256.as_deref(), i.build_url.as_deref(), i.available), (Some(sha.as_str()), Some(url), true));
        let v = serde_json::to_value(&i).unwrap();
        assert_eq!(v["buildUrl"], url);
    }

    #[test]
    fn nothing_published_leaves_them_out() {
        let v = serde_json::to_value(info(&client(""))).unwrap();
        assert!(v.get("sha256").is_none() && v.get("buildUrl").is_none());
        assert_eq!(v["available"], false);
    }
}
