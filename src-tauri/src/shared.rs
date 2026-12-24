//! Shared servers in the app: the lock and its heartbeat while one runs, the transfers before and
//! after, and the commands of the sharing panel. The work itself is in `launcher_core::shared`.

use launcher_core::shared::{self, Link, Preview, Resolution, SharedList, SharedSession, Transfer, LOCK_BEAT};
use launcher_core::{yggdrasil, LauncherCore, Progress, ProgressTx};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;

use crate::bridge::{ensure_catalog, friends_account, need_account};
use crate::servers::{core, ensure_stopped, push_log, say, set_status, with_entry, world_lock};

/// The lock of a running shared server and the task that keeps it alive.
pub struct Lease {
    session: SharedSession,
    heart: tauri::async_runtime::JoinHandle<()>,
    /// The server finished loading at least once while this lock was held.
    ran: bool,
}

pub enum Outcome {
    /// Stopped by itself or by the player: publish.
    Clean,
    /// Crashed or killed: the files stay on this PC until the player sends them.
    Broken,
    NeverRan,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SharedProgress {
    /// Local server id, or the shared id while joining.
    id: String,
    #[serde(flatten)]
    progress: Progress,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Joined {
    pub server_id: String,
    pub received: Transfer,
    /// Why the files did not arrive yet; the server was added anyway.
    pub pending: Option<String>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn progress(app: &AppHandle, id: &str) -> ProgressTx {
    let (tx, mut rx) = mpsc::unbounded_channel::<Progress>();
    let (app, id) = (app.clone(), id.to_string());
    tauri::async_runtime::spawn(async move {
        while let Some(progress) = rx.recv().await {
            let _ = app.emit("shared-progress", &SharedProgress { id: id.clone(), progress });
        }
    });
    tx
}

async fn account(app: &AppHandle) -> Result<yggdrasil::Account, String> {
    let account = friends_account(app).await?.ok_or_else(need_account)?;
    ensure_catalog(app).await;
    Ok(account)
}

pub fn link(app: &AppHandle, server_id: &str) -> Option<Link> {
    let dir = launcher_core::hosting::server_dir(core(app).paths(), server_id).ok()?;
    shared::link_of(&dir)
}

fn note_transfer(app: &AppHandle, id: &str, t: &Transfer) {
    if !t.manual_mods.is_empty() {
        let list = t.manual_mods.join(", ");
        push_log(app, id, say(app, format!("[launcher] Download these mods by hand into the server's mods folder: {list}"), format!("[launcher] Descargá a mano estos mods en la carpeta mods del servidor: {list}")), "warn");
    }
    if !t.withheld.is_empty() {
        let list = t.withheld.join(", ");
        push_log(app, id, say(app, format!("[launcher] Not sent because they look like they contain keys: {list}"), format!("[launcher] No se enviaron porque parecen tener claves: {list}")), "warn");
    }
}

/// Keeps the lock alive while the launcher is open.
fn beating(app: &AppHandle, id: &str, account: yggdrasil::Account, session: &SharedSession) -> tauri::async_runtime::JoinHandle<()> {
    let (app2, id2, shared_id, token) = (app.clone(), id.to_string(), session.id.clone(), session.token.clone());
    tauri::async_runtime::spawn(async move {
        let Ok(http) = yggdrasil::http_client() else { return };
        let mut offline = false;
        loop {
            tokio::time::sleep(LOCK_BEAT).await;
            match shared::beat(&http, &account, &shared_id, &token).await {
                Ok(()) => offline = false,
                Err(e) if e.is_auth("lock_lost") || e.is_auth("shared_gone") => {
                    push_log(&app2, &id2, say(&app2, "[launcher] WARNING: this server is no longer yours to run (a friend took over or access was removed). Stop it: these changes may not be sent.", "[launcher] ATENCIÓN: ya no tenés el turno de este servidor (lo tomó tu amigo o te quitaron el acceso). Detenelo: puede que estos cambios no se envíen."), "error");
                    return;
                }
                Err(_) if !offline => {
                    offline = true;
                    push_log(&app2, &id2, say(&app2, "[launcher] No connection to the account server. In 3 minutes a friend could start the server too.", "[launcher] Sin conexión con el servidor de cuentas. En 3 minutos tu amigo también podría iniciar el servidor."), "warn");
                }
                Err(_) => {}
            }
        }
    })
}

/// The held lock as written beside the server, so a launcher opened later takes it over.
#[derive(Serialize, Deserialize)]
struct Saved {
    session: SharedSession,
    ran: bool,
}

fn lease_file(app: &AppHandle, id: &str) -> Option<std::path::PathBuf> {
    let dir = launcher_core::hosting::server_dir(core(app).paths(), id).ok()?;
    Some(launcher_core::keeper::keeper_dir(&dir).join("lease.json"))
}

fn remember(app: &AppHandle, id: &str) {
    let saved = with_entry(app, id, |e| e.lease.as_ref().map(|l| Saved { session: l.session.clone(), ran: l.ran }));
    let (Some(saved), Some(path)) = (saved, lease_file(app, id)) else { return };
    let written = serde_json::to_vec(&saved).map_err(std::io::Error::from).and_then(|bytes| {
        std::fs::create_dir_all(path.parent().unwrap_or(&path))?;
        std::fs::write(&path, bytes)
    });
    if let Err(e) = written {
        tracing::warn!("could not save the shared lock of {id}: {e}");
    }
}

fn forget(app: &AppHandle, id: &str) {
    if let Some(path) = lease_file(app, id) {
        let _ = std::fs::remove_file(path);
    }
}

/// Takes over the lock a previous launcher held for a server that is still running (or ended since).
/// The heartbeat starts once the account is at hand.
pub fn restore(app: &AppHandle, id: &str) {
    let Some(bytes) = lease_file(app, id).and_then(|p| std::fs::read(p).ok()) else { return };
    let Ok(Saved { session, ran }) = serde_json::from_slice(&bytes) else { return };
    let (app2, id2, held) = (app.clone(), id.to_string(), session.clone());
    let heart = tauri::async_runtime::spawn(async move {
        match account(&app2).await {
            Ok(a) => {
                let _ = beating(&app2, &id2, a, &held).await;
            }
            Err(e) => push_log(&app2, &id2, say(&app2, format!("[launcher] The shared lock could not be renewed: {e}"), format!("[launcher] No se pudo renovar el turno compartido: {e}")), "warn"),
        }
    });
    with_entry(app, id, |e| e.lease = Some(Lease { session, heart, ran }));
}

/// Lock, newest version, heartbeat.
pub async fn begin(app: &AppHandle, id: &str) -> Result<(), String> {
    let account = account(app).await?;
    let core: LauncherCore = core(app);
    let _world = world_lock(app, id).lock_owned().await;
    push_log(app, id, say(app, "[launcher] Checking the shared server", "[launcher] Revisando el servidor compartido"), "info");
    let session = core.shared_begin(&account, id, Some(&progress(app, id))).await.map_err(err)?;
    note_transfer(app, id, &session.received);
    if session.received.files > 0 {
        push_log(app, id, say(app, format!("[launcher] Received {} changed files", session.received.files), format!("[launcher] Llegaron {} archivos con cambios", session.received.files)), "info");
    }
    let heart = beating(app, id, account, &session);
    with_entry(app, id, |e| e.lease = Some(Lease { session, heart, ran: false }));
    remember(app, id);
    Ok(())
}

pub fn mark_ran(app: &AppHandle, id: &str) {
    with_entry(app, id, |e| {
        if let Some(lease) = e.lease.as_mut() {
            lease.ran = true;
        }
    });
    remember(app, id);
}

/// After the process is gone: publish if it ended well, free the lock. Does nothing without a lease.
pub async fn end(app: &AppHandle, id: &str, outcome: Outcome) {
    let Some(lease) = with_entry(app, id, |e| e.lease.take()) else { return };
    let account = match account(app).await {
        Ok(a) => a,
        Err(e) => {
            lease.heart.abort();
            push_log(app, id, say(app, format!("[launcher] Changes not sent: {e}"), format!("[launcher] No se enviaron los cambios: {e}")), "error");
            return;
        }
    };
    let c = core(app);
    // A server that never finished loading changed nothing worth keeping track of.
    let outcome = if lease.ran { outcome } else { Outcome::NeverRan };
    let result = match outcome {
        Outcome::NeverRan => c.shared_abort(&account, id, &lease.session).await.map(|()| None),
        Outcome::Broken => c.shared_finish(&account, id, &lease.session.token, false, None).await,
        Outcome::Clean => {
            set_status(app, id, "saving", None);
            let _world = world_lock(app, id).lock_owned().await;
            push_log(app, id, say(app, "[launcher] Sending the changes to your friends", "[launcher] Enviando los cambios a tus amigos"), "info");
            c.shared_finish(&account, id, &lease.session.token, true, Some(&progress(app, id))).await
        }
    };
    // Kept alive while the upload ran.
    lease.heart.abort();
    forget(app, id);
    match result {
        Ok(Some(t)) => {
            note_transfer(app, id, &t);
            push_log(app, id, say(app, "[launcher] Changes sent", "[launcher] Cambios enviados"), "info");
        }
        Ok(None) => {
            if matches!(outcome, Outcome::Broken) {
                push_log(app, id, say(app, "[launcher] The server did not stop cleanly, so nothing was sent. Check it and press Send changes.", "[launcher] El servidor no se cerró bien, así que no se envió nada. Revisalo y tocá Enviar cambios."), "warn");
            }
        }
        Err(e) => {
            push_log(app, id, say(app, format!("[launcher] Changes not sent: {e}. They stay on this PC: press Send changes when you can."), format!("[launcher] No se enviaron los cambios: {e}. Siguen en esta PC: tocá Enviar cambios cuando puedas.")), "error");
        }
    }
}

/// Runs a transfer on a stopped server, keeping start, delete and quit waiting.
async fn busy<T>(app: &AppHandle, id: &str, work: impl std::future::Future<Output = Result<T, launcher_core::Error>>) -> Result<T, String> {
    ensure_stopped(app, id)?;
    set_status(app, id, "saving", None);
    let world = world_lock(app, id);
    let _world = world.lock().await;
    let out = work.await.map_err(err);
    set_status(app, id, "stopped", None);
    out
}

pub async fn list(app: &AppHandle) -> Result<SharedList, String> {
    let account = account(app).await?;
    let http = yggdrasil::http_client().map_err(err)?;
    shared::list(&http, &account).await.map_err(err)
}

pub async fn preview(app: &AppHandle, id: &str) -> Result<Preview, String> {
    ensure_catalog(app).await;
    ensure_stopped(app, id)?;
    core(app).shared_preview(id).await.map_err(err)
}

pub async fn share(app: &AppHandle, id: &str, username: &str) -> Result<Transfer, String> {
    let account = account(app).await?;
    let (c, tx) = (core(app), progress(app, id));
    let sent = busy(app, id, c.shared_share(&account, id, username, Some(&tx))).await?;
    note_transfer(app, id, &sent);
    Ok(sent)
}

pub async fn sync(app: &AppHandle, id: &str) -> Result<Transfer, String> {
    let account = account(app).await?;
    let (c, tx) = (core(app), progress(app, id));
    let done = busy(app, id, c.shared_sync(&account, id, Some(&tx))).await?;
    note_transfer(app, id, &done);
    Ok(done)
}

pub async fn resolve(app: &AppHandle, id: &str, choice: Resolution) -> Result<(), String> {
    ensure_stopped(app, id)?;
    let account = account(app).await?;
    core(app).shared_resolve(&account, id, choice).await.map_err(err)
}

pub async fn join(app: &AppHandle, shared_id: &str, accept_eula: bool) -> Result<Joined, String> {
    let account = account(app).await?;
    let tx = progress(app, shared_id);
    match core(app).shared_join(&account, shared_id, accept_eula, Some(&tx)).await {
        Ok((server, received)) => Ok(Joined { server_id: server.id, received, pending: None }),
        Err(e) => {
            // Added but still without files (they expired, no connection): say so instead of failing.
            let added = core(app).server_list().await.map_err(err)?.into_iter().find(|s| link(app, &s.id).is_some_and(|l| l.shared_id == shared_id));
            match added {
                Some(s) => Ok(Joined { server_id: s.id, received: Transfer::default(), pending: Some(e.to_string()) }),
                None => Err(e.to_string()),
            }
        }
    }
}

pub async fn remove_member(app: &AppHandle, shared_id: &str, username: &str) -> Result<(), String> {
    let account = account(app).await?;
    let http = yggdrasil::http_client().map_err(err)?;
    shared::remove_member(&http, &account, shared_id, username).await.map_err(err)
}

/// Ends the sharing on the account server, if this server is shared.
pub async fn stop_sharing_of(app: &AppHandle, id: &str) -> Result<(), String> {
    let Some(link) = link(app, id) else { return Ok(()) };
    let account = account(app).await?;
    let http = yggdrasil::http_client().map_err(err)?;
    let mine = shared::list(&http, &account).await.map_err(err)?.items.into_iter().find(|s| s.id == link.shared_id).map(|s| s.mine);
    let done = match mine {
        Some(true) => shared::destroy(&http, &account, &link.shared_id).await,
        Some(false) => shared::remove_member(&http, &account, &link.shared_id, &account.name).await,
        None => Ok(()),
    };
    done.map_err(err)
}

pub async fn stop_sharing(app: &AppHandle, id: &str) -> Result<(), String> {
    ensure_stopped(app, id)?;
    stop_sharing_of(app, id).await?;
    let dir = launcher_core::hosting::server_dir(core(app).paths(), id).map_err(err)?;
    shared::unlink(&dir).await.map_err(err)
}
