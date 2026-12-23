//! Turns the core's progress of a server install into the same `install-progress` event instances use.

use std::time::Duration;

use launcher_core::Progress;
use tauri::async_runtime::JoinHandle;
use tauri::AppHandle;
use tokio::sync::mpsc;

use crate::events;
use crate::model::InstallProgress;

const MAX_MESSAGE: usize = 100;

/// Which stages a run goes through, so one bar can cover all of them.
#[derive(Clone, Copy)]
pub enum Plan {
    Vanilla,
    Modded,
    /// Starting a server: only Java and a missing loader.
    Start,
}

impl Plan {
    /// Slice of the whole bar that belongs to `stage`.
    fn range(self, stage: &str) -> (f32, f32) {
        match (self, stage) {
            (Plan::Vanilla, _) => (0.0, 1.0),
            (Plan::Modded, "server") => (0.0, 0.1),
            (Plan::Modded, "java") => (0.1, 0.4),
            (Plan::Modded, "loader") => (0.4, 0.55),
            (Plan::Modded, "mods") => (0.55, 0.9),
            (Plan::Modded, _) => (0.9, 1.0),
            (Plan::Start, "java") => (0.0, 0.7),
            (Plan::Start, _) => (0.7, 1.0),
        }
    }
}

fn message(p: &Progress) -> String {
    if let Some(line) = &p.message {
        return line.chars().take(MAX_MESSAGE).collect();
    }
    let (verb, what) = match p.stage.as_str() {
        "java" => ("Downloading", "Java"),
        "server" => ("Downloading", "server"),
        "loader" => ("Downloading", "loader"),
        "configs" => ("Copying", "configs"),
        _ if p.bytes_total > 0 => ("Downloading", "mods"),
        _ => ("Copying", "mods"),
    };
    format!("{verb} {what} {}/{}", p.files_done, p.files_total)
}

/// A sender for the core and the task that forwards what it receives. `instance_id` is `server:<id>` for a
/// server being started and `None` for the queued "new server" download.
pub fn channel(app: &AppHandle, instance_id: Option<String>, plan: Plan) -> (mpsc::UnboundedSender<Progress>, JoinHandle<()>) {
    let (tx, mut rx) = mpsc::unbounded_channel::<Progress>();
    let app = app.clone();
    let task = tauri::async_runtime::spawn(async move {
        let mut best = 0.0f32;
        while let Some(p) = rx.recv().await {
            let (done, total) = if p.bytes_total > 0 { (p.bytes_done, p.bytes_total) } else { (p.files_done, p.files_total) };
            let frac = if total > 0 { (done as f32 / total as f32).clamp(0.0, 1.0) } else { 0.0 };
            let (lo, hi) = plan.range(&p.stage);
            best = best.max(lo + (hi - lo) * frac);
            let message = message(&p);
            events::emit_install_progress(&app, InstallProgress { instance_id: instance_id.clone(), stage: p.stage, progress: best, message });
        }
    });
    (tx, task)
}

/// Waits for the last events, without hanging on a sender that was never dropped.
pub async fn finish(task: JoinHandle<()>) {
    if tokio::time::timeout(Duration::from_secs(2), task).await.is_err() {
        tracing::warn!("server progress forwarder did not finish in time");
    }
}
