//! Runs the planned restarts and daily copies of a server while it is up. The launcher keeps doing it
//! from the tray with its window closed; a time missed while the PC slept is skipped.

use std::time::Duration;

use chrono::Local;
use launcher_core::hosting;
use launcher_core::server_schedule::{self, next_daily, next_restart, warning_due, Schedule, LATE_MS};
use serde::Serialize;
use tauri::AppHandle;

use crate::events::now_ms;
use crate::server_copies;
use crate::servers::{core, handle_of, push_log, say, set_status, with_entry, world_lock};

/// How often the plan is looked at; a changed one applies within this time.
const TICK: Duration = Duration::from_secs(5);

/// A schedule and when its next actions are due, for the server panel.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleView {
    pub schedule: Schedule,
    /// `None` while the server is stopped or no restart is planned.
    pub next_restart_ms: Option<u64>,
    /// Next daily copy; the hourly interval is not included.
    pub next_backup_ms: Option<u64>,
}

pub fn view(app: &AppHandle, id: &str, schedule: Schedule) -> ScheduleView {
    let (up, started) = with_entry(app, id, |e| (e.status == "running", e.started_ms));
    let started = started.filter(|_| up);
    let now = now_ms();
    ScheduleView {
        next_restart_ms: started.and_then(|s| next_restart(&schedule, s, now, &Local)),
        next_backup_ms: started.and_then(|_| next_daily(&schedule.backup_times, now, &Local)),
        schedule,
    }
}

/// Follows the process that just became ready.
pub fn watch(app: &AppHandle, id: &str) {
    let (app, id) = (app.clone(), id.to_string());
    let (generation, started) = with_entry(&app, &id, |e| (e.generation, e.started_ms));
    tauri::async_runtime::spawn(async move {
        let Some(started) = started else { return };
        let Ok(dir) = hosting::server_dir(core(&app).paths(), &id) else { return };
        let mut last = Schedule::default();
        let mut restart_at: Option<u64> = None;
        let mut copy_at: Option<u64> = None;
        let mut warned = Vec::new();
        loop {
            tokio::time::sleep(TICK).await;
            let alive = with_entry(&app, &id, |e| e.generation == generation && e.started_ms == Some(started) && e.status == "running" && !e.requested);
            if !alive {
                return;
            }
            let schedule = server_schedule::read(&dir);
            if schedule != last {
                (restart_at, copy_at) = (None, None);
                warned.clear();
                last = schedule.clone();
            }
            let now = now_ms();
            if let Some(at) = copy_at.filter(|at| now >= *at) {
                copy_at = None;
                if now - at <= LATE_MS {
                    server_copies::scheduled(&app, &id).await;
                }
            }
            if copy_at.is_none() {
                copy_at = next_daily(&schedule.backup_times, now_ms(), &Local);
            }
            if restart_at.is_none() {
                restart_at = next_restart(&schedule, started, now, &Local);
                warned.clear();
            }
            let Some(at) = restart_at else { continue };
            if now < at {
                if let Some(minutes) = warning_due(&schedule.warn_minutes, &mut warned, at - now) {
                    warn(&app, &id, minutes);
                }
            } else if now - at <= LATE_MS {
                restart(&app, &id, generation).await;
                return;
            } else {
                restart_at = None;
            }
        }
    });
}

/// Tells the players through the server's own chat.
fn warn(app: &AppHandle, id: &str, minutes: u64) {
    let Ok(handle) = handle_of(app, id) else { return };
    let unit_en = if minutes == 1 { "minute" } else { "minutes" };
    let unit_es = if minutes == 1 { "minuto" } else { "minutos" };
    let line = format!(
        "say {}",
        say(app, format!("The server restarts in {minutes} {unit_en}"), format!("El servidor se reinicia en {minutes} {unit_es}"))
    );
    if handle.command(&line).is_ok() {
        push_log(app, id, format!("> {line}"), "info");
    }
}

/// Stops the server cleanly; `servers` starts it again once the process is gone.
async fn restart(app: &AppHandle, id: &str, generation: u64) {
    // Without a console it could only be killed, and a plan is not worth a world.
    let Some(handle) = handle_of(app, id).ok().filter(|h| h.controllable()) else { return };
    // A copy in progress finishes before the server is told to write again.
    drop(world_lock(app, id).lock_owned().await);
    let wanted = with_entry(app, id, |e| {
        let wanted = e.generation == generation && e.status == "running" && !e.requested;
        e.planned_restart |= wanted;
        wanted
    });
    if wanted {
        push_log(app, id, say(app, "[launcher] Planned restart", "[launcher] Reinicio programado"), "info");
        set_status(app, id, "stopping", None);
        handle.stop();
    }
}
