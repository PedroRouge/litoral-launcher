//! The launcher's side of a keeper: start one, find it again, type commands and follow the output.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::sync::watch;

use super::*;
use crate::error::{Error, Result};
use crate::launch::{emit, LogLine, LogStream, LogTx};
use crate::util::now_ms;

const TICK: Duration = Duration::from_millis(250);
/// Ticks between two looks at whether Java is still there.
const ALIVE_EVERY: u32 = 4;
const START_WAIT: Duration = Duration::from_secs(20);
const TUNNEL_WAIT: Duration = Duration::from_secs(45);
/// How much of each output file is read again when a server is found running.
const BACKLOG_BYTES: u64 = 16 * 1024 * 1024;

/// Handle to a hosted server, started by this launcher or found running. Cheap to clone.
/// Dropping it leaves the server running.
#[derive(Clone)]
pub struct RunningServer {
    dir: PathBuf,
    java: ProcessId,
    /// `None` for a process found without its keeper: it can only be ended.
    keeper: Option<ProcessId>,
    exit_rx: watch::Receiver<Option<Option<i32>>>,
}

impl RunningServer {
    pub fn pid(&self) -> u32 {
        self.java.pid
    }

    /// Whether commands (and so a clean stop) can still reach the server.
    pub fn controllable(&self) -> bool {
        self.keeper.is_some_and(ProcessId::alive)
    }

    fn send(&self, line: String) -> Result<()> {
        if !self.controllable() {
            return Err(Error::Invalid("server_uncontrolled: the launcher lost the console of this server, it can only be force stopped".into()));
        }
        let mut file = OpenOptions::new().append(true).open(self.dir.join(COMMANDS))?;
        file.write_all(format!("{line}\n").as_bytes())?;
        Ok(())
    }

    /// Types a console command (`say hi`, `op Steve`...). One line only.
    pub fn command(&self, line: &str) -> Result<()> {
        let line = line.trim();
        if line.is_empty() || line.contains(['\n', '\r']) {
            return Err(Error::Invalid("a command is a single non-empty line".into()));
        }
        self.send(format!("{CONSOLE_MARK}{line}"))
    }

    /// Asks the server to save and stop. One whose console is lost is ended instead.
    pub fn stop(&self) {
        if self.command("stop").is_err() {
            self.kill();
        }
    }

    /// Kills the process without saving. Last resort when `stop` does not answer.
    pub fn kill(&self) {
        self.java.kill();
    }

    /// `None` while running; `Some(code)` after it exits.
    pub fn exit_watch(&self) -> watch::Receiver<Option<Option<i32>>> {
        self.exit_rx.clone()
    }

    pub fn is_running(&self) -> bool {
        self.exit_rx.borrow().is_none()
    }

    async fn tunnel(&self, request: impl FnOnce(u64) -> TunnelRequest) -> Result<TunnelReply> {
        let failed = |e: String| Error::tunnel("tunnel_start", e);
        let seq = now_ms();
        let line = serde_json::to_string(&request(seq))?;
        self.send(format!("{TUNNEL_MARK}{line}"))?;
        let deadline = tokio::time::Instant::now() + TUNNEL_WAIT;
        loop {
            if let Some(reply) = read_json::<TunnelReply>(&self.dir.join(TUNNEL)).filter(|r| r.seq == seq) {
                return match reply.error {
                    Some(e) => Err(failed(e)),
                    None => Ok(reply),
                };
            }
            if tokio::time::Instant::now() >= deadline || !self.is_running() {
                return Err(failed("the tunnel did not answer".into()));
            }
            tokio::time::sleep(TICK).await;
        }
    }

    /// Opens a relay tunnel that lives as long as the server; returns its public address.
    pub async fn open_relay(&self, relay_addr: String, port: u16) -> Result<String> {
        let reply = self.tunnel(|seq| TunnelRequest::Relay { seq, relay_addr, port }).await?;
        reply.address.ok_or_else(|| Error::tunnel("tunnel_start", "no address"))
    }

    /// Starts playit's daemon next to the server; returns the local port its tunnel has to point at.
    pub async fn open_playit(&self, exe: PathBuf, port: u16) -> Result<u16> {
        let reply = self.tunnel(|seq| TunnelRequest::Playit { seq, exe, port }).await?;
        reply.port.ok_or_else(|| Error::tunnel("tunnel_start", "no port"))
    }

    pub async fn close_tunnel(&self) -> Result<()> {
        self.tunnel(|seq| TunnelRequest::Off { seq }).await.map(|_| ())
    }
}

/// The Java process a keeper left running in this server folder, if any.
pub fn running(server_dir: &Path) -> Option<ProcessId> {
    let state: State = read_json(&keeper_dir(server_dir).join(STATE))?;
    state.java.filter(|j| j.alive())
}

/// Removes what a keeper left, once its server's end has been dealt with.
pub fn forget(server_dir: &Path) {
    let dir = keeper_dir(server_dir);
    for name in [STATE, EXIT, SPEC, COMMANDS, TUNNEL, SHARE, READY] {
        match std::fs::remove_file(dir.join(name)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => tracing::warn!("could not remove {name}: {e}"),
            _ => {}
        }
    }
}

/// The public address a server is shared at, so the next launcher offers it again; `None` forgets it.
pub fn save_share(server_dir: &Path, address: Option<&str>) {
    let path = keeper_dir(server_dir).join(SHARE);
    let done = match address {
        Some(a) => std::fs::write(&path, a),
        None => std::fs::remove_file(&path),
    };
    match done {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => tracing::warn!("could not remember the shared address: {e}"),
        _ => {}
    }
}

pub fn saved_share(server_dir: &Path) -> Option<String> {
    std::fs::read_to_string(keeper_dir(server_dir).join(SHARE)).ok().filter(|a| !a.is_empty())
}

/// Puts a copy of this program where replacing the launcher does not touch it, and returns its path.
/// Keepers started by other versions keep running from their own copy.
pub fn install(data_root: &Path) -> std::io::Result<PathBuf> {
    let current = std::env::current_exe()?;
    let size = std::fs::metadata(&current)?.len();
    let folder = data_root.join("keeper");
    std::fs::create_dir_all(&folder)?;
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    let target = folder.join(format!("litoral-keeper-{}-{size}{suffix}", crate::launch::LAUNCHER_VERSION));
    if std::fs::metadata(&target).map_or(true, |m| m.len() != size) {
        std::fs::copy(&current, &target)?;
    }
    for old in std::fs::read_dir(&folder)?.flatten() {
        // One still in use cannot be removed; a later start takes it.
        if old.path() != target {
            let _ = std::fs::remove_file(old.path());
        }
    }
    Ok(target)
}

fn launch_keeper(exe: &Path, dir: &Path) -> std::io::Result<std::process::Child> {
    let command = || {
        let mut cmd = std::process::Command::new(exe);
        cmd.arg(KEEPER_FLAG).arg(dir).current_dir(dir).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        cmd
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const NO_WINDOW: u32 = 0x0800_0000;
        const NEW_GROUP: u32 = 0x0000_0200;
        const BREAKAWAY: u32 = 0x0100_0000;
        // Out of any job the launcher is in, when the job allows it.
        command().creation_flags(NO_WINDOW | NEW_GROUP | BREAKAWAY).spawn().or_else(|_| command().creation_flags(NO_WINDOW | NEW_GROUP).spawn())
    }
    #[cfg(not(windows))]
    {
        command().spawn()
    }
}

/// Starts a keeper that runs `java args` in `server_dir` and follows it.
pub(crate) async fn spawn(exe: &Path, server_dir: &Path, data_root: &Path, java: &Path, args: Vec<String>, log_tx: LogTx) -> Result<RunningServer> {
    forget(server_dir);
    let dir = keeper_dir(server_dir);
    std::fs::create_dir_all(&dir)?;
    let spec = Spec { java: java.to_path_buf(), args, server_dir: server_dir.to_path_buf(), data_root: data_root.to_path_buf() };
    write_json(&dir.join(SPEC), &spec)?;
    File::create(dir.join(COMMANDS))?;
    let mut child = launch_keeper(exe, &dir).map_err(|e| Error::Java(format!("failed to start the server keeper: {e}")))?;
    let deadline = tokio::time::Instant::now() + START_WAIT;
    let state = loop {
        if let Some(state) = read_json::<State>(&dir.join(STATE)) {
            break state;
        }
        let gone = !matches!(child.try_wait(), Ok(None));
        if gone || tokio::time::Instant::now() >= deadline {
            let _ = child.kill();
            return Err(Error::Java("the server keeper did not start".into()));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    // Collected when it ends, so this launcher does not pile up zombies while it stays open.
    #[cfg(unix)]
    std::thread::spawn(move || child.wait());
    if let Some(e) = state.error {
        return Err(Error::Java(e));
    }
    // A server that ended at once is still reported through its exit code.
    let java = state.java.unwrap_or(ProcessId { pid: 0, started: 0 });
    Ok(follow(dir, java, state.keeper, [0, 0], log_tx))
}

/// A server found when the launcher opens.
pub struct Attached {
    pub server: RunningServer,
    /// What it printed while nobody was reading, or before the launcher was replaced.
    pub backlog: Vec<LogLine>,
    pub started_ms: Option<u64>,
    /// `false` when it ended while the launcher was closed; its exit is waiting to be handled.
    pub alive: bool,
}

/// Finds the server of this folder again. `orphans` are Java processes of the server without a
/// keeper's record.
pub fn attach(server_dir: &Path, orphan: Option<ProcessId>, log_tx: LogTx) -> Option<Attached> {
    let dir = keeper_dir(server_dir);
    let state = read_json::<State>(&dir.join(STATE)).filter(|s| s.java.is_some());
    let (java, keeper, started_ms) = match state {
        Some(s) if s.java.is_some_and(ProcessId::alive) || orphan.is_none() => (s.java?, s.keeper, Some(s.started_ms)),
        _ => (orphan?, None, None),
    };
    let mut backlog = Vec::new();
    let mut offsets = [0, 0];
    if started_ms.is_some() {
        for (offset, (name, stream)) in offsets.iter_mut().zip(OUTPUT) {
            let path = dir.join(name);
            *offset = std::fs::metadata(&path).map_or(0, |m| m.len().saturating_sub(BACKLOG_BYTES));
            backlog.extend(read_output(&path, offset, false).into_iter().map(|line| LogLine { stream, line, ts_ms: now_ms() }));
        }
    }
    let alive = java.alive();
    Some(Attached { server: follow(dir, java, keeper, offsets, log_tx), backlog, started_ms, alive })
}

const OUTPUT: [(&str, LogStream); 2] = [(CONSOLE, LogStream::Stdout), (ERRORS, LogStream::Stderr)];

/// Whole lines written after `offset`; `rest` also takes a last one without its newline.
fn read_output(path: &Path, offset: &mut u64, rest: bool) -> Vec<String> {
    let mut read = Vec::new();
    let done = File::open(path).and_then(|mut f| {
        f.seek(SeekFrom::Start(*offset))?;
        f.read_to_end(&mut read)
    });
    if done.is_err() || read.is_empty() {
        return Vec::new();
    }
    let end = match read.iter().rposition(|b| *b == b'\n') {
        _ if rest => read.len(),
        Some(i) => i + 1,
        None => return Vec::new(),
    };
    *offset += end as u64;
    String::from_utf8_lossy(&read[..end]).lines().map(str::to_string).collect()
}

fn follow(dir: PathBuf, java: ProcessId, keeper: Option<ProcessId>, mut offsets: [u64; 2], log_tx: LogTx) -> RunningServer {
    let (exit_tx, exit_rx) = watch::channel(None);
    let files = dir.clone();
    tokio::spawn(async move {
        let mut tick = 0u32;
        let code = loop {
            let mut ended = read_json::<Exit>(&files.join(EXIT)).map(|e| e.code);
            if ended.is_none() && tick.is_multiple_of(ALIVE_EVERY) && !java.alive() {
                // The keeper writes the code right after Java ends.
                if keeper.is_some_and(ProcessId::alive) {
                    tokio::time::sleep(TICK * 2).await;
                }
                ended = Some(read_json::<Exit>(&files.join(EXIT)).and_then(|e| e.code));
            }
            for (offset, (name, stream)) in offsets.iter_mut().zip(OUTPUT) {
                for line in read_output(&files.join(name), offset, ended.is_some()) {
                    emit(&log_tx, stream, line);
                }
            }
            if let Some(code) = ended {
                break code;
            }
            tick = tick.wrapping_add(1);
            tokio::time::sleep(TICK).await;
        };
        emit(&log_tx, LogStream::Launcher, format!("Server exited with code {code:?}"));
        let _ = exit_tx.send(Some(code));
    });
    RunningServer { dir, java, keeper, exit_rx }
}
