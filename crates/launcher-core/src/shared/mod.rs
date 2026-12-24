//! Shared servers: friends take turns hosting one world. The account server keeps who may use it,
//! a lock with a heartbeat and the list of files; the bytes only pass through it on their way from
//! one PC to the other and are deleted once everyone has them.

mod api;
mod files;
mod mods;
mod sync;

pub use api::{add_member, beat, destroy, list, release, remove_member, SharedList, SharedMember, SharedServer, SharedUsage};
pub use sync::{Preview, Resolution, SharedSession, Transfer};
pub use api::{keep_beating, LOCK_BEAT};

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::util::write_atomic;

const STATE: &str = "litoral-shared.json";

/// What this PC knows about its link to a shared server (`litoral-shared.json` in the server folder).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Link {
    pub shared_id: String,
    /// Version the local files come from.
    pub base: u64,
    /// The server ran since the last upload: there may be changes nobody else has.
    pub dirty: bool,
    /// The last received version was confirmed to the account server.
    pub acked: bool,
    /// Chunk hashes of files that did not change since they were hashed, by path.
    cache: BTreeMap<String, files::Cached>,
    /// Jars this sync put in `mods/` or uploaded from it: the only ones it may delete.
    managed: BTreeSet<String>,
    /// Referenced mods this PC could not download; kept in the list until the jar shows up.
    missing_mods: Vec<mods::ModRef>,
    /// Version whose new jars the player was asked about, and the one they accepted.
    offered: u64,
    trusted: u64,
    /// Just joined by invitation: accepting it covered the jars of the first download.
    invited: bool,
}

/// The link of a server folder; `None` for a server that is not shared.
pub fn link_of(dir: &Path) -> Option<Link> {
    serde_json::from_slice::<Link>(&std::fs::read(dir.join(STATE)).ok()?).ok().filter(|l| !l.shared_id.is_empty())
}

async fn save_link(dir: &Path, link: &Link) -> Result<()> {
    write_atomic(&dir.join(STATE), &serde_json::to_vec(link)?).await
}

/// Turns a shared server back into a normal one. The local files stay.
pub async fn unlink(dir: &Path) -> Result<()> {
    match tokio::fs::remove_file(dir.join(STATE)).await {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> impl std::future::Future<Output = Result<T>> {
    async move { tokio::task::spawn_blocking(f).await.map_err(|e| Error::Task(e.to_string()))? }
}

#[cfg(test)]
mod tests;
