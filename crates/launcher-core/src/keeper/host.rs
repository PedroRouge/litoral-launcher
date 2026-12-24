//! The keeper process itself. It ends when the server does, taking its tunnel with it.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, Mutex};

use super::*;
use crate::forward::{Forwarder, SHARE_PORT};
use crate::paths::Paths;
use crate::util::{no_window, now_ms};
use crate::shared::{self, LOCK_BEAT};
use crate::{friends, relay, tunnel, yggdrasil};

const TICK: Duration = Duration::from_millis(200);

/// What is carrying the server to the internet; dropping it closes it.
enum Tunnel {
    Relay(relay::RelayTunnel),
    Playit(Forwarder, tunnel::RunningDaemon),
}

impl Tunnel {
    /// Returns once its local port and its program are gone, so the next tunnel can take them.
    async fn stop(self) {
        match self {
            Tunnel::Relay(r) => r.stop(),
            Tunnel::Playit(forwarder, daemon) => {
                daemon.stop();
                for _ in 0..100 {
                    if !daemon.is_running() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                drop(forwarder);
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }
    }
}

/// Entry point of the keeper process.
pub fn run(dir: PathBuf) {
    match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(rt) => rt.block_on(keep(&dir)),
        Err(e) => fail(&dir, format!("no runtime: {e}")),
    }
}

fn fail(dir: &Path, error: String) {
    let state = State { error: Some(error), ..State::default() };
    if let Err(e) = write_json(&dir.join(STATE), &state) {
        tracing::error!("could not report the failure: {e}");
    }
}

fn spawn_java(dir: &Path, spec: &Spec) -> std::io::Result<tokio::process::Child> {
    let mut cmd = tokio::process::Command::new(&spec.java);
    cmd.args(&spec.args)
        .current_dir(&spec.server_dir)
        .stdin(Stdio::piped())
        .stdout(File::create(dir.join(CONSOLE))?)
        .stderr(File::create(dir.join(ERRORS))?);
    no_window(&mut cmd);
    cmd.spawn()
}

async fn keep(dir: &Path) {
    let Some(spec) = read_json::<Spec>(&dir.join(SPEC)) else { return fail(dir, "the start request is missing".into()) };
    let mut child = match spawn_java(dir, &spec) {
        Ok(c) => c,
        Err(e) => return fail(dir, format!("failed to spawn {}: {e}", spec.java.display())),
    };
    let state = State {
        keeper: ProcessId::of(std::process::id()),
        java: child.id().and_then(ProcessId::of),
        started_ms: now_ms(),
        error: None,
    };
    if let Err(e) = write_json(&dir.join(STATE), &state) {
        // Without it no launcher could ever find this server: better not to run it.
        let _ = child.kill().await;
        return fail(dir, format!("could not save the server state: {e}"));
    }
    let mut stdin = child.stdin.take();
    let tunnel = Arc::new(Mutex::new(None::<Tunnel>));
    let (tx, rx) = mpsc::unbounded_channel::<TunnelRequest>();
    let worker = tokio::spawn(tunnels(dir.to_path_buf(), spec.data_root.clone(), tunnel.clone(), rx));
    let beats = tokio::spawn(renew_lock(dir.to_path_buf(), Paths::new(spec.data_root.clone())));
    let mut offset = 0u64;
    let (mut console, mut ready) = (0u64, false);
    let status = loop {
        tokio::select! {
            s = child.wait() => break s,
            () = tokio::time::sleep(TICK) => {
                // Kept on disk: the line scrolls out of what a later launcher reads again.
                if !ready && new_lines(&dir.join(CONSOLE), &mut console).iter().any(|l| l.contains("Done (") && l.contains("For help")) {
                    ready = std::fs::write(dir.join(READY), b"").is_ok();
                }
                for line in new_lines(&dir.join(COMMANDS), &mut offset) {
                    if let Some(command) = line.strip_prefix(CONSOLE_MARK) {
                        if let Some(w) = stdin.as_mut() {
                            if w.write_all(format!("{command}\n").as_bytes()).await.is_err() || w.flush().await.is_err() {
                                stdin = None;
                            }
                        }
                    } else if let Some(request) = line.strip_prefix(TUNNEL_MARK).and_then(|r| serde_json::from_str(r).ok()) {
                        let _ = tx.send(request);
                    }
                }
            }
        }
    };
    let code = status.ok().and_then(|s| s.code());
    if let Err(e) = write_json(&dir.join(EXIT), &Exit { code }) {
        tracing::error!("could not save the exit code: {e}");
    }
    worker.abort();
    beats.abort();
    let open = tunnel.lock().await.take();
    if let Some(t) = open {
        t.stop().await;
    }
}

/// Renews the lock of a shared server while it runs, so nobody else opens the same world while the
/// launcher is closed. The account is only read.
async fn renew_lock(dir: PathBuf, paths: Paths) {
    let mut last: Option<(String, std::time::Instant)> = None;
    loop {
        tokio::time::sleep(TICK).await;
        let Some(SavedLease { session, .. }) = read_json(&dir.join(LEASE)) else { continue };
        if last.as_ref().is_some_and(|(token, at)| *token == session.token && at.elapsed() < LOCK_BEAT) {
            continue;
        }
        last = Some((session.token.clone(), std::time::Instant::now()));
        let (Ok(Some(account)), Ok(http)) = (yggdrasil::AccountStore::new(&paths).load().await, yggdrasil::http_client()) else { continue };
        if let Err(e) = shared::beat(&http, &account, &session.id, &session.token).await {
            tracing::warn!("could not renew the shared lock: {e}");
        }
    }
}

/// Complete lines appended since `offset`.
fn new_lines(path: &Path, offset: &mut u64) -> Vec<String> {
    let mut read = Vec::new();
    let done = File::open(path).and_then(|mut f| {
        f.seek(SeekFrom::Start(*offset))?;
        f.read_to_end(&mut read)
    });
    let Some(end) = done.ok().and_then(|_| read.iter().rposition(|b| *b == b'\n')) else { return Vec::new() };
    *offset += end as u64 + 1;
    String::from_utf8_lossy(&read[..end]).lines().map(str::to_string).collect()
}

/// Opens and closes tunnels away from the console loop: reaching a relay takes a while.
async fn tunnels(dir: PathBuf, data_root: PathBuf, current: Arc<Mutex<Option<Tunnel>>>, mut rx: mpsc::UnboundedReceiver<TunnelRequest>) {
    let paths = Paths::new(data_root);
    while let Some(request) = rx.recv().await {
        if let Some(old) = current.lock().await.take() {
            old.stop().await;
        }
        let mut reply = TunnelReply::default();
        match request {
            TunnelRequest::Off { seq } => reply.seq = seq,
            TunnelRequest::Relay { seq, relay_addr, port } => {
                reply.seq = seq;
                match relay::RelayTunnel::open(&relay_addr, tickets(paths.clone()), port).await {
                    Ok(t) => {
                        reply.address = Some(t.address().to_string());
                        *current.lock().await = Some(Tunnel::Relay(t));
                    }
                    Err(e) => reply.error = Some(e),
                }
            }
            TunnelRequest::Playit { seq, exe, port } => {
                reply.seq = seq;
                match open_playit(&paths, &exe, port).await {
                    Ok((forwarder, daemon)) => {
                        reply.port = Some(forwarder.port());
                        *current.lock().await = Some(Tunnel::Playit(forwarder, daemon));
                    }
                    Err(e) => reply.error = Some(e),
                }
            }
        }
        if let Err(e) = write_json(&dir.join(TUNNEL), &reply) {
            tracing::warn!("could not answer a tunnel request: {e}");
        }
    }
}

async fn open_playit(paths: &Paths, exe: &Path, port: u16) -> Result<(Forwarder, tunnel::RunningDaemon), String> {
    let forwarder = Forwarder::start(SHARE_PORT, port).await.map_err(|e| e.to_string())?;
    // Nobody reads the daemon's chatter here; it keeps its own log file.
    let daemon = tunnel::start_daemon(paths, exe, mpsc::unbounded_channel().0).await.map_err(|e| e.to_string())?;
    Ok((forwarder, daemon))
}

/// Relay tickets for reconnections. The account is only read: renewing the session is left to the
/// launcher, so two processes never renew it at once.
fn tickets(paths: Paths) -> relay::TicketSource {
    Arc::new(move || {
        let paths = paths.clone();
        Box::pin(async move {
            let account = yggdrasil::AccountStore::new(&paths).load().await.map_err(|e| e.to_string())?.ok_or("signed out")?;
            let http = yggdrasil::http_client().map_err(|e| e.to_string())?;
            friends::relay_ticket(&http, &account).await.map(|(t, _)| t).map_err(|e| e.to_string())
        })
    })
}

/// Runs as a keeper when the command line asks for it; `true` when it did (and the server ended).
pub fn run_if_requested() -> bool {
    let mut args = std::env::args_os().skip(1);
    if args.next().is_none_or(|flag| flag != KEEPER_FLAG) {
        return false;
    }
    if let Some(dir) = args.next() {
        run(PathBuf::from(dir));
    }
    true
}
