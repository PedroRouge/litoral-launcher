//! World copies of hosted servers: by hand, every few hours while one runs, and when it stops.
//! Every operation holds the server's world lock, which `servers` also takes before stopping,
//! starting or deleting it, so a copy never overlaps with any of them.

use std::sync::atomic::Ordering;
use std::time::Duration;

use launcher_core::{server_panel, server_schedule};
use tauri::AppHandle;
use tokio::sync::oneshot;

use crate::events::now_ms;
use crate::servers::{core, handle_of, push_log, say, servers, set_status, with_entry, world_lock};

/// Flushing a big modded world can take a while.
const SAVE_WAIT: Duration = Duration::from_secs(90);
/// How often the schedule is looked at; a new interval applies within this time.
const TICK: Duration = Duration::from_secs(30);

/// Which worlds to copy.
enum Worlds {
    All,
    One(String),
}

async fn zip(app: &AppHandle, id: &str, worlds: Worlds, reason: &'static str) -> Result<Vec<crate::model::WorldBackup>, launcher_core::Error> {
    let paths = core(app).paths().clone();
    let id = id.to_string();
    tokio::task::spawn_blocking(move || {
        let store = server_schedule::store(&paths, &id)?;
        let names = match worlds {
            Worlds::All => store.list_worlds()?,
            Worlds::One(w) => vec![w],
        };
        names
            .iter()
            .map(|w| store.backup_world(w, reason).map(|b| crate::model::WorldBackup { id: b.id, world: b.world, reason: b.reason, created: b.created, size: b.size, partial: b.partial }))
            .collect()
    })
    .await
    .map_err(|e| launcher_core::Error::Invalid(e.to_string()))?
}

/// Copies worlds of a server that is up (saving paused) or stopped (files at rest).
async fn copy(app: &AppHandle, id: &str, worlds: Worlds, reason: &'static str) -> Result<Vec<crate::model::WorldBackup>, String> {
    let world = world_lock(app, id);
    let _world = world.lock().await;
    let (status, requested) = with_entry(app, id, |e| (e.status.clone(), e.requested));
    let made = match status.as_str() {
        "" | "stopped" => zip(app, id, worlds, reason).await,
        "running" if !requested && !servers(app).quitting.load(Ordering::SeqCst) => copy_live(app, id, worlds, reason).await,
        _ => return Err(say(app, "The server is starting or stopping: wait a moment and try again", "El servidor está iniciando o deteniéndose: esperá un momento y volvé a intentar")),
    };
    record(app, id, made)
}

async fn copy_live(app: &AppHandle, id: &str, worlds: Worlds, reason: &'static str) -> Result<Vec<crate::model::WorldBackup>, launcher_core::Error> {
    let handle = handle_of(app, id).map_err(launcher_core::Error::Invalid)?;
    let (tx, rx) = oneshot::channel();
    with_entry(app, id, |e| e.saved = Some(tx));
    let type_line = |line: &str| {
        handle.command(line)?;
        push_log(app, id, format!("> {line}"), "info");
        Ok(())
    };
    let made = server_panel::copy_while_running(type_line, rx, SAVE_WAIT, zip(app, id, worlds, reason)).await?;
    // Stopped from inside the game while copying: the files may have changed underneath.
    if !handle.is_running() {
        if let Ok(store) = server_schedule::store(core(app).paths(), id) {
            for b in &made {
                let _ = store.delete_backup(&b.id);
            }
        }
        return Err(launcher_core::Error::Invalid("stopped_during_copy: the server stopped during the copy, which was discarded".into()));
    }
    Ok(made)
}

/// Writes the outcome to the console and remembers it for the panel.
fn record(app: &AppHandle, id: &str, made: Result<Vec<crate::model::WorldBackup>, launcher_core::Error>) -> Result<Vec<crate::model::WorldBackup>, String> {
    match made {
        Ok(list) => {
            if !list.is_empty() {
                with_entry(app, id, |e| {
                    e.last_copy_ms = Some(now_ms());
                    e.copy_error = None;
                });
                let n = list.len();
                push_log(app, id, say(app, format!("[launcher] World copy saved ({n})"), format!("[launcher] Copia del mundo guardada ({n})")), "info");
            }
            Ok(list)
        }
        Err(e) => {
            let detail = e.to_string();
            let text = readable(app, &detail);
            with_entry(app, id, |entry| entry.copy_error = Some(text.clone()));
            push_log(app, id, say(app, format!("[launcher] World copy failed: {detail}"), format!("[launcher] No se pudo copiar el mundo: {detail}")), "error");
            Err(text)
        }
    }
}

/// What the panel says about a failed copy; the console keeps the technical detail.
fn readable(app: &AppHandle, error: &str) -> String {
    if error.contains("disk_full") {
        say(app, "Not enough free disk space for the world copy. Free up some space.", "No hay espacio libre en el disco para copiar el mundo. Liberá espacio.")
    } else if error.contains("save_timeout") {
        say(app, "The server did not confirm the save, so the world was not copied.", "El servidor no confirmó el guardado, así que no se copió el mundo.")
    } else if error.contains("stopped_during_copy") {
        say(app, "The server stopped during the copy, so it was discarded.", "El servidor se detuvo durante la copia, así que se descartó.")
    } else {
        say(app, "The world could not be copied. Check the console.", "No se pudo copiar el mundo. Mirá la consola.")
    }
}

async fn hours_of(app: &AppHandle, id: &str) -> u32 {
    launcher_core::hosting::get(core(app).paths(), id).await.map_or(0, |s| s.backup_hours)
}

fn notify_failure(app: &AppHandle, id: &str) {
    let name = with_entry(app, id, |e| e.name.clone());
    crate::background::copy_failed(app, &name);
}

/// Follows the process that just became ready and copies its world every few hours.
pub fn schedule(app: &AppHandle, id: &str) {
    let (app, id) = (app.clone(), id.to_string());
    let generation = with_entry(&app, &id, |e| e.generation);
    let started = with_entry(&app, &id, |e| e.started_ms);
    tauri::async_runtime::spawn(async move {
        let Some(started) = started else { return };
        let mut since = started;
        loop {
            tokio::time::sleep(TICK).await;
            let (alive, last) = with_entry(&app, &id, |e| (e.generation == generation && e.started_ms == Some(started) && e.status == "running", e.last_copy_ms));
            if !alive {
                return;
            }
            since = since.max(last.unwrap_or(0));
            if server_panel::copy_due(hours_of(&app, &id).await, since, now_ms()) {
                // A failed attempt also waits for the next turn.
                since = now_ms();
                if copy(&app, &id, Worlds::All, "auto").await.is_err() {
                    notify_failure(&app, &id);
                }
            }
        }
    });
}

/// The copy made once a stopped server's process is gone. The status keeps start, restore, delete,
/// quit and update waiting until it ends.
pub async fn after_stop(app: &AppHandle, id: &str) {
    if hours_of(app, id).await == 0 {
        return;
    }
    copy_stopped(app, id).await;
}

async fn copy_stopped(app: &AppHandle, id: &str) {
    set_status(app, id, "saving", None);
    let world = world_lock(app, id);
    let _world = world.lock().await;
    let made = zip(app, id, Worlds::All, "auto").await;
    if record(app, id, made).is_err() {
        notify_failure(app, id);
    }
}

/// A daily copy at its planned time.
pub async fn scheduled(app: &AppHandle, id: &str) {
    if copy(app, id, Worlds::All, "auto").await.is_err() {
        notify_failure(app, id);
    }
}

/// The copy made between the stop and the start of a planned restart, unless turned off.
pub async fn before_restart(app: &AppHandle, id: &str) {
    let Ok(dir) = launcher_core::hosting::server_dir(core(app).paths(), id) else { return };
    if launcher_core::server_schedule::read(&dir).backup_before_restart {
        copy_stopped(app, id).await;
    }
}

pub async fn copy_world(app: &AppHandle, id: &str, world: String) -> Result<crate::model::WorldBackup, String> {
    copy(app, id, Worlds::One(world), "manual").await?.pop().ok_or_else(|| say(app, "No world was copied", "No se copió ningún mundo"))
}

/// How many worlds were copied.
pub async fn copy_all(app: &AppHandle, id: &str) -> Result<u32, String> {
    let made = copy(app, id, Worlds::All, "manual").await?;
    if made.is_empty() {
        return Err(say(app, "This server has no world yet", "Este servidor todavía no tiene mundo"));
    }
    Ok(u32::try_from(made.len()).unwrap_or(u32::MAX))
}

pub async fn set_hours(app: &AppHandle, id: &str, hours: u32) -> Result<(), String> {
    launcher_core::hosting::set_backup_hours(core(app).paths(), id, hours).await.map_err(|e| e.to_string())
}
