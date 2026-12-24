//! Keeping a hosted server up without the launcher.
//!
//! The server's Java process is not a child of the launcher but of a small *keeper* process (the
//! launcher's own program, started with [`KEEPER_FLAG`] from a copy an update does not touch). The
//! keeper holds the console pipe, writes the output to files and carries the tunnel friends connect
//! through, so the launcher can be replaced while everybody stays connected. A launcher that opens
//! later finds the server again through the files in [`keeper_dir`].
//!
//! Nothing listens on the network for this: commands travel through a file in the server folder.

mod client;
pub mod host;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sysinfo::{Pid, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};

pub use client::{attach, forget, install, running, saved_share, save_share, Attached, RunningServer};
pub(crate) use client::spawn;

/// First argument that turns the launcher's executable into a keeper; the second is [`keeper_dir`].
pub const KEEPER_FLAG: &str = "--litoral-keeper";

const SPEC: &str = "spec.json";
const STATE: &str = "state.json";
const EXIT: &str = "exit.json";
const COMMANDS: &str = "commands";
const TUNNEL: &str = "tunnel.json";
const SHARE: &str = "share.txt";
const READY: &str = "ready";
const LEASE: &str = "lease.json";
const CONSOLE: &str = "console.log";
const ERRORS: &str = "errors.log";
/// Marks a command line meant for the keeper itself; everything else starts with [`CONSOLE_MARK`].
const TUNNEL_MARK: char = '!';
const CONSOLE_MARK: char = '>';

/// The lock of a shared server as written beside it: the next launcher takes it over, and the keeper
/// renews it meanwhile. It holds the lock token only; the account stays in its own file.
#[derive(Debug, Serialize, Deserialize)]
pub struct SavedLease {
    pub session: crate::shared::SharedSession,
    /// The server finished loading at least once while the lock was held.
    pub ran: bool,
}

/// Where the [`SavedLease`] of a server is.
pub fn lease_path(server_dir: &Path) -> PathBuf {
    keeper_dir(server_dir).join(LEASE)
}

/// Whether the running server finished loading, however long ago.
pub fn is_ready(server_dir: &Path) -> bool {
    keeper_dir(server_dir).join(READY).is_file()
}

/// Where the keeper of a server leaves its files.
pub fn keeper_dir(server_dir: &Path) -> PathBuf {
    server_dir.join(".litoral-keeper")
}

/// A process told apart from a later one that reused its id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessId {
    pub pid: u32,
    /// Seconds since the epoch, as the system reports it.
    pub started: u64,
}

impl ProcessId {
    fn look<T>(pid: u32, f: impl FnOnce(&sysinfo::Process) -> T) -> Option<T> {
        let pid = Pid::from_u32(pid);
        let mut sys = System::new();
        sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, ProcessRefreshKind::nothing());
        // On Unix an ended process stays listed until its parent collects it. It holds no file or
        // port any more, so it counts as gone.
        sys.process(pid).filter(|p| !matches!(p.status(), ProcessStatus::Zombie | ProcessStatus::Dead)).map(f)
    }

    pub fn of(pid: u32) -> Option<Self> {
        Self::look(pid, |p| Self { pid, started: p.start_time() })
    }

    pub fn alive(self) -> bool {
        Self::of(self.pid) == Some(self)
    }

    /// Ends this process, never another one that got its id.
    pub fn kill(self) -> bool {
        Self::look(self.pid, |p| p.start_time() == self.started && p.kill()).unwrap_or(false)
    }
}

/// What the keeper has to run.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Spec {
    java: PathBuf,
    args: Vec<String>,
    server_dir: PathBuf,
    data_root: PathBuf,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    keeper: Option<ProcessId>,
    java: Option<ProcessId>,
    started_ms: u64,
    /// Why Java could not be started.
    error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Exit {
    code: Option<i32>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum TunnelRequest {
    /// Litoral's own relay.
    Relay { seq: u64, relay_addr: String, port: u16 },
    /// playit's daemon behind a fixed local port.
    Playit { seq: u64, exe: PathBuf, port: u16 },
    Off { seq: u64 },
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TunnelReply {
    seq: u64,
    /// Public address (relay).
    address: Option<String>,
    /// Local port playit has to point at.
    port: Option<u16>,
    error: Option<String>,
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

/// Written through a temporary file, so the other process never reads half of it.
fn write_json(path: &Path, value: &impl Serialize) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_vec(value)?)?;
    std::fs::rename(&tmp, path)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn an_ended_process_nobody_collected_is_not_alive() {
        let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let id = ProcessId::of(child.id()).unwrap();
        child.kill().unwrap();
        // Not waited for yet: it is a zombie until `wait` below.
        for _ in 0..100 {
            if !id.alive() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(!id.alive());
        child.wait().unwrap();
    }
}
