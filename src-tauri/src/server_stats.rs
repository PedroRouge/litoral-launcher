//! The live panel of a running server: players, memory, performance, uptime and player actions.

use launcher_core::server_panel;
use serde::Serialize;
use tauri::AppHandle;

use crate::events::now_ms;
use crate::servers::{core, handle_of, push_log, with_entry, world_lock};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PlayerRow {
    pub name: String,
    pub op: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ServerStats {
    pub players: Vec<PlayerRow>,
    /// Resident memory of the Java process.
    pub memory_mb: Option<u64>,
    pub uptime_ms: u64,
    /// Average time per tick, where `tick query` exists.
    pub tick_ms: Option<f32>,
    pub tps: Option<f32>,
    /// "Can't keep up" warnings of the last ten minutes.
    pub lag_warnings: usize,
    pub last_lag_ms: Option<u64>,
    pub last_copy_ms: Option<u64>,
    pub copy_error: Option<String>,
    pub copying: bool,
}

pub async fn stats(app: &AppHandle, id: &str) -> Result<ServerStats, String> {
    let handle = handle_of(app, id)?;
    let c = core(app);
    let server = launcher_core::hosting::get(c.paths(), id).await.map_err(|e| e.to_string())?;
    let now = now_ms();
    let busy = world_lock(app, id).try_lock().is_err();
    // The answer arrives on the console and is read before the next refresh of the panel.
    if !busy && server_panel::supports_tick_query(&server.mc_version) && with_entry(app, id, |e| e.status == "running") {
        with_entry(app, id, |e| e.health.query_sent(now));
        let _ = handle.command("tick query");
    }
    let pid = handle.pid();
    let memory_mb = tokio::task::spawn_blocking(move || launcher_core::system::process_memory_mb(pid)).await.ok().flatten();
    let ops = launcher_core::hosting::operators(c.paths(), id).await.map_err(|e| e.to_string())?;
    Ok(with_entry(app, id, |e| {
        let (lag_warnings, last_lag_ms) = e.health.lag(now);
        let players = e.health.players().into_iter().map(|name| PlayerRow { op: ops.iter().any(|o| o.eq_ignore_ascii_case(&name)), name }).collect();
        ServerStats {
            players,
            memory_mb,
            uptime_ms: e.started_ms.map_or(0, |s| now.saturating_sub(s)),
            tick_ms: e.health.tick_ms(),
            tps: e.health.tick_ms().map(server_panel::tps),
            lag_warnings,
            last_lag_ms,
            last_copy_ms: e.last_copy_ms,
            copy_error: e.copy_error.clone(),
            copying: busy,
        }
    }))
}

pub async fn player_action(app: &AppHandle, id: &str, action: &str, name: &str) -> Result<(), String> {
    let line = server_panel::player_command(action, name).map_err(|e| e.to_string())?;
    let handle = handle_of(app, id)?;
    handle.command(&line).map_err(|e| e.to_string())?;
    push_log(app, id, format!("> {line}"), "info");
    if action != "kick" {
        // Kept in the saved list, or the next start would undo it.
        launcher_core::hosting::access_set_op(core(app).paths(), id, name, action == "op").await.map_err(|e| e.to_string())?;
    }
    Ok(())
}
