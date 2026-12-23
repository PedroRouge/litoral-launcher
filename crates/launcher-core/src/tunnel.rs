//! Reaching a hosted server from the internet without opening ports, through playit.gg.
//!
//! The launcher runs playit's official daemon (`playitd`, pinned by hash) and talks to playit's HTTP
//! API with the agent secret that a one-time browser approval ("claim") produces. A Minecraft Java
//! tunnel gets a name like `edu-mold.tun.ply.gg`; playit publishes an SRV record for it, so friends
//! type just that name in the game's server list.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use reqwest::Client;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, watch};

use crate::error::{Error, Result};
use crate::launch::{emit, pump, LogStream, LogTx};
use crate::paths::Paths;
use crate::util::{no_window, write_atomic};

pub const API_BASE: &str = "https://api.playit.gg";
const AGENT_VERSION: &str = "2.1.1";
const DAEMON_URL: &str = "https://github.com/playit-cloud/playit-agent/releases/download/v2.1.1/playitd-windows-x86_64-signed.exe";
/// SHA-256 of that exact file (Authenticode-signed by playit's company). Anything else is refused.
const DAEMON_SHA256: &str = "7b39d362b045b929e93c52a389172bfc0f323c4e0578255854391a9478d0b636";
const DAEMON_SIZE: usize = 7_911_008;
/// How playit (API and daemon log) says that the saved agent key no longer works.
const INVALID_KEY: &str = "InvalidAgentKey";

fn tunnel_dir(paths: &Paths) -> PathBuf {
    paths.root().join("tunnel")
}

fn secret_path(paths: &Paths) -> PathBuf {
    tunnel_dir(paths).join("secret")
}

/// True once the player has approved this launcher in their playit account.
pub async fn is_linked(paths: &Paths) -> bool {
    tokio::fs::read_to_string(secret_path(paths)).await.is_ok_and(|s| s.trim().len() >= 32)
}

/// Forget the link (the playit account keeps the agent; the player can delete it there).
pub async fn unlink(paths: &Paths) -> Result<()> {
    match tokio::fs::remove_file(secret_path(paths)).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Forgets the link only when playit rejected the saved key, either in `error` (its API) or in what the
/// daemon logged after `mark`. Network and any other failures keep the key. True when it was discarded.
pub async fn discard_rejected_key(paths: &Paths, error: Option<&Error>, mark: u64) -> Result<bool> {
    let rejected = error.is_some_and(|e| e.is_tunnel("tunnel_invalid_key")) || new_log(paths, mark).await.is_some_and(|l| l.contains(INVALID_KEY));
    if rejected {
        unlink(paths).await?;
    }
    Ok(rejected)
}

async fn read_secret(paths: &Paths) -> Result<String> {
    let s = tokio::fs::read_to_string(secret_path(paths)).await.map_err(|_| Error::tunnel("tunnel_not_linked", "link your playit account first"))?;
    let s = s.trim().to_string();
    if s.len() < 32 {
        return Err(Error::tunnel("tunnel_not_linked", "link your playit account first"));
    }
    Ok(s)
}

/* ------------------------------------------------------------------ */
/* HTTP API                                                            */
/* ------------------------------------------------------------------ */

#[derive(Clone)]
pub struct Playit {
    http: Client,
    base: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimState {
    /// The player has not approved yet.
    Waiting,
    Accepted,
    Rejected,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimStart {
    pub code: String,
    /// The page the player opens in the browser to approve this launcher.
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelInfo {
    pub id: String,
    pub name: String,
    /// What friends type in the server list, e.g. `edu-mold.tun.ply.gg`.
    pub address: String,
    pub public_port: u16,
    pub local_port: u16,
}

#[derive(Debug, Clone)]
pub struct RunData {
    pub agent_id: String,
    pub tunnels: Vec<TunnelInfo>,
    /// Created but not yet assigned an address: `(id, name)`.
    pub pending: Vec<(String, String)>,
}

impl Playit {
    pub fn new(http: Client) -> Self {
        Self { http, base: API_BASE.into() }
    }

    #[cfg(test)]
    pub fn with_base(http: Client, base: &str) -> Self {
        Self { http, base: base.trim_end_matches('/').into() }
    }

    async fn call(&self, path: &str, body: Value, secret: Option<&str>) -> Result<Value> {
        let mut req = self.http.post(format!("{}{}", self.base, path)).json(&body);
        if let Some(s) = secret {
            req = req.header("authorization", format!("Agent-Key {s}"));
        }
        let resp = req.send().await.map_err(|e| Error::tunnel("tunnel_unreachable", format!("could not reach playit.gg: {e}")))?;
        let status = resp.status();
        let v: Value = resp.json().await.unwrap_or(Value::Null);
        match v.get("status").and_then(Value::as_str) {
            Some("success") => Ok(v["data"].clone()),
            Some("fail") => Err(Error::tunnel(v["data"].as_str().unwrap_or("fail"), format!("playit refused the request: {}", v["data"]))),
            Some("error") => {
                let kind = v["data"]["type"].as_str().unwrap_or("error");
                let msg = v["data"]["message"].as_str().map(str::to_string).unwrap_or_else(|| v["data"]["message"].to_string());
                let code = match kind {
                    "auth" if msg.contains(INVALID_KEY) => "tunnel_invalid_key",
                    "auth" => "tunnel_auth",
                    _ => "tunnel_api",
                };
                Err(Error::tunnel(code, format!("{kind}: {msg}")))
            }
            _ => Err(Error::tunnel("tunnel_api", format!("unexpected answer from playit.gg ({status})"))),
        }
    }

    /// Step 1 of linking: a fresh code and the page where the player approves it.
    pub async fn claim_start(&self) -> Result<ClaimStart> {
        let mut raw = [0u8; 5];
        getrandom::getrandom(&mut raw).map_err(|e| Error::tunnel("tunnel_api", format!("no randomness: {e}")))?;
        let code = hex::encode(raw);
        self.claim_state(&code).await?;
        Ok(ClaimStart { url: format!("https://playit.gg/claim/{code}"), code })
    }

    /// Asking also registers the code, so it is the same call for the first and the later checks.
    pub async fn claim_state(&self, code: &str) -> Result<ClaimState> {
        let d = self.call("/claim/setup", json!({ "code": code, "agent_type": "self-managed", "version": AGENT_VERSION }), None).await?;
        Ok(match d.as_str() {
            Some("UserAccepted") => ClaimState::Accepted,
            Some("UserRejected") => ClaimState::Rejected,
            _ => ClaimState::Waiting,
        })
    }

    /// Final step: swaps an accepted code for the agent secret.
    pub async fn claim_exchange(&self, code: &str) -> Result<String> {
        let d = self.call("/claim/exchange", json!({ "code": code }), None).await?;
        d["secret_key"].as_str().map(str::to_string).filter(|s| s.len() >= 32).ok_or_else(|| Error::tunnel("tunnel_api", "playit sent no key"))
    }

    pub async fn run_data(&self, secret: &str) -> Result<RunData> {
        let d = self.call("/agents/rundata", json!({}), Some(secret)).await?;
        let agent_id = d["agent_id"].as_str().unwrap_or_default().to_string();
        let tunnels = d["tunnels"]
            .as_array()
            .map(|a| a.iter().filter_map(parse_tunnel).collect())
            .unwrap_or_default();
        let pending = d["pending"]
            .as_array()
            .map(|a| a.iter().filter_map(|t| Some((t["id"].as_str()?.to_string(), t["name"].as_str()?.to_string()))).collect())
            .unwrap_or_default();
        Ok(RunData { agent_id, tunnels, pending })
    }

    /// Creates a Minecraft Java tunnel to `127.0.0.1:local_port`. playit refuses this until the daemon
    /// has connected once (`AgentVersionTooOld`), so callers retry that error briefly.
    pub async fn create_tunnel(&self, secret: &str, agent_id: &str, name: &str, local_port: u16) -> Result<String> {
        let body = json!({
            "name": name,
            "tunnel_type": "minecraft-java",
            "port_type": "tcp",
            "port_count": 1,
            "origin": { "type": "agent", "data": { "agent_id": agent_id, "local_ip": "127.0.0.1", "local_port": local_port } },
            "enabled": true,
            "alloc": null,
            "firewall_id": null,
        });
        let d = self.call("/tunnels/create", body, Some(secret)).await?;
        d["id"].as_str().map(str::to_string).ok_or_else(|| Error::tunnel("tunnel_api", "playit sent no tunnel id"))
    }

    pub async fn delete_tunnel(&self, secret: &str, tunnel_id: &str) -> Result<()> {
        self.call("/tunnels/delete", json!({ "tunnel_id": tunnel_id }), Some(secret)).await.map(|_| ())
    }
}

fn parse_tunnel(t: &Value) -> Option<TunnelInfo> {
    // Only agent-run Minecraft tunnels with an assigned name are shown to friends.
    let address = t["assigned_domain"].as_str().or_else(|| t["custom_domain"].as_str())?.to_string();
    Some(TunnelInfo {
        id: t["id"].as_str()?.to_string(),
        name: t["name"].as_str().unwrap_or_default().to_string(),
        address,
        public_port: t["port"]["from"].as_u64().and_then(|p| u16::try_from(p).ok()).unwrap_or(25565),
        local_port: t["local_port"].as_u64().and_then(|p| u16::try_from(p).ok()).unwrap_or(25565),
    })
}

/// playit tunnel name for a hosted server: short, ASCII, and unique per server.
pub fn tunnel_name(server_id: &str) -> String {
    let tail: String = server_id.chars().rev().take(21).collect::<Vec<_>>().into_iter().rev().collect();
    format!("ll-{tail}")
}

/* ------------------------------------------------------------------ */
/* Daemon                                                              */
/* ------------------------------------------------------------------ */

/// Downloads playit's daemon once and checks it against the pinned hash.
pub async fn ensure_daemon(http: &Client, paths: &Paths) -> Result<PathBuf> {
    ensure_daemon_from(http, paths, DAEMON_URL, DAEMON_SHA256, DAEMON_SIZE).await
}

async fn ensure_daemon_from(http: &Client, paths: &Paths, url: &str, sha256: &str, size: usize) -> Result<PathBuf> {
    if !cfg!(windows) {
        return Err(Error::tunnel("tunnel_unsupported", "tunnels are only available on Windows for now"));
    }
    let path = tunnel_dir(paths).join("playitd.exe");
    if let Ok(bytes) = tokio::fs::read(&path).await {
        if hex::encode(Sha256::digest(&bytes)) == sha256 {
            return Ok(path);
        }
    }
    let resp = http.get(url).send().await.and_then(|r| r.error_for_status()).map_err(|e| Error::tunnel("tunnel_download", format!("could not download the tunnel program: {e}")))?;
    if resp.content_length().is_some_and(|n| n as usize > size) {
        return Err(Error::tunnel("tunnel_download", "the tunnel program is bigger than expected"));
    }
    let bytes = resp.bytes().await.map_err(|e| Error::tunnel("tunnel_download", format!("download interrupted: {e}")))?;
    if bytes.len() != size || hex::encode(Sha256::digest(&bytes)) != sha256 {
        return Err(Error::tunnel("tunnel_download", "the downloaded tunnel program does not match the expected file"));
    }
    write_atomic(&path, &bytes).await?;
    Ok(path)
}

/// A running `playitd`. It stops when the launcher exits or `stop` is called.
#[derive(Clone)]
pub struct RunningDaemon {
    kill_tx: mpsc::UnboundedSender<()>,
    exit_rx: watch::Receiver<bool>,
}

impl RunningDaemon {
    pub fn stop(&self) {
        let _ = self.kill_tx.send(());
    }
    pub fn is_running(&self) -> bool {
        !*self.exit_rx.borrow()
    }
}

/// Starts the daemon in `stdio` mode: no pipe or port of its own, and it ends when we drop its stdin.
pub async fn start_daemon(paths: &Paths, exe: &Path, log_tx: LogTx) -> Result<RunningDaemon> {
    // The secret is read from a file, never passed on the command line where other programs could see it.
    read_secret(paths).await?;
    let mut cmd = tokio::process::Command::new(exe);
    cmd.arg("--secret-path")
        .arg(secret_path(paths))
        .args(["--ipc", "stdio", "--log-path"])
        .arg(tunnel_dir(paths).join("daemon.log"))
        .current_dir(tunnel_dir(paths))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    no_window(&mut cmd);
    let mut child = cmd.spawn().map_err(|e| Error::tunnel("tunnel_start", format!("could not start the tunnel program: {e}")))?;
    if let Some(out) = child.stdout.take() {
        tokio::spawn(pump(out, LogStream::Launcher, log_tx.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(pump(err, LogStream::Launcher, log_tx.clone()));
    }
    let stdin = child.stdin.take();
    let (kill_tx, mut kill_rx) = mpsc::unbounded_channel::<()>();
    let (exit_tx, exit_rx) = watch::channel(false);
    tokio::spawn(async move {
        let _keep_open = stdin; // dropping this is what tells the daemon to shut down
        tokio::select! {
            _ = child.wait() => {}
            _ = kill_rx.recv() => {
                let _ = child.kill().await;
                let _ = child.wait().await;
            }
        }
        emit(&log_tx, LogStream::Launcher, "Tunnel program stopped".into());
        let _ = exit_tx.send(true);
    });
    Ok(RunningDaemon { kill_tx, exit_rx })
}

/// How much the daemon has written so far; pass it to `wait_until_loaded` for a daemon started afterwards.
pub async fn log_mark(paths: &Paths) -> u64 {
    tokio::fs::metadata(tunnel_dir(paths).join("daemon.log")).await.map_or(0, |m| m.len())
}

/// True when the log says the daemon is carrying at least one tunnel.
fn log_has_tunnel(log: &str) -> bool {
    log.lines().any(|l| {
        l.split_whitespace()
            .filter_map(|w| w.strip_prefix("tunnel_count="))
            .any(|n| n.parse::<u32>().is_ok_and(|n| n > 0))
    })
}

/// What the daemon logged after `mark`.
async fn new_log(paths: &Paths, mark: u64) -> Option<String> {
    let bytes = tokio::fs::read(tunnel_dir(paths).join("daemon.log")).await.ok()?;
    // A log shorter than the mark was rotated: read it whole.
    let new = usize::try_from(mark).ok().and_then(|m| bytes.get(m..)).unwrap_or(&bytes);
    Some(String::from_utf8_lossy(new).into_owned())
}

/// playit lists a tunnel before the daemon on this PC carries it, and whoever connects in that
/// gap is disconnected. Waits for the daemon to report it; `false` if it never did in time.
pub async fn wait_until_loaded(paths: &Paths, mark: u64, wait: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        if let Some(log) = new_log(paths, mark).await {
            if log_has_tunnel(&log) {
                return true;
            }
            // No tunnel will ever load with a rejected key.
            if log.contains(INVALID_KEY) {
                return false;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/* ------------------------------------------------------------------ */
/* Putting it together                                                 */
/* ------------------------------------------------------------------ */

/// Link flow, polled by the UI: returns the secret's presence once approved.
pub async fn finish_claim(api: &Playit, paths: &Paths, code: &str) -> Result<ClaimState> {
    let state = api.claim_state(code).await?;
    if state == ClaimState::Accepted {
        let secret = api.claim_exchange(code).await?;
        write_atomic(&secret_path(paths), secret.as_bytes()).await?;
    }
    Ok(state)
}

/// Makes sure a tunnel to `local_port` exists for this server and returns its public address. The daemon
/// must already be running.
pub async fn open_tunnel(api: &Playit, paths: &Paths, server_id: &str, local_port: u16, wait: Duration) -> Result<TunnelInfo> {
    let secret = read_secret(paths).await?;
    let name = tunnel_name(server_id);
    let deadline = tokio::time::Instant::now() + wait;
    let mut created = false;
    loop {
        let data = api.run_data(&secret).await?;
        if let Some(t) = data.tunnels.iter().find(|t| t.name == name) {
            if t.local_port == local_port {
                return Ok(t.clone());
            }
            // The server moved to another port: replace the tunnel.
            api.delete_tunnel(&secret, &t.id).await?;
            created = false;
        } else if !created && !data.pending.iter().any(|(_, n)| *n == name) {
            match api.create_tunnel(&secret, &data.agent_id, &name, local_port).await {
                Ok(_) => created = true,
                // The daemon has not registered itself yet: try again in a moment.
                Err(e) if e.is_tunnel("AgentVersionTooOld") => {}
                Err(e) => return Err(e),
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(Error::tunnel("tunnel_timeout", "playit did not assign an address in time"));
        }
        tokio::time::sleep(Duration::from_millis(1500)).await;
    }
}

/// Removes the tunnel of a deleted server. Not finding it is fine.
pub async fn close_tunnel(api: &Playit, paths: &Paths, server_id: &str) -> Result<()> {
    let secret = match read_secret(paths).await {
        Ok(s) => s,
        Err(_) => return Ok(()),
    };
    let name = tunnel_name(server_id);
    for t in api.run_data(&secret).await?.tunnels.into_iter().filter(|t| t.name == name) {
        api.delete_tunnel(&secret, &t.id).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{start, Req, Resp};
    use crate::util::now_ms;
    use std::sync::{Arc, Mutex};

    fn paths(tag: &str) -> Paths {
        Paths::new(std::env::temp_dir().join(format!("litoral-tunnel-{tag}-{}", now_ms())))
    }

    fn ok(data: Value) -> Resp {
        Resp::json(json!({ "status": "success", "data": data }))
    }

    const SECRET: &str = "e245888c4100870de107734ddcf335156a31077195e17fa135cb75d53e1f862c";

    #[test]
    fn tunnel_names_are_short_and_end_with_the_servers_unique_suffix() {
        assert_eq!(tunnel_name("mi-server-1a2b"), "ll-mi-server-1a2b");
        let long = tunnel_name("a-very-long-server-name-x-1a2b");
        assert!(long.len() <= 24 && long.ends_with("1a2b"), "{long}");
    }

    #[tokio::test]
    async fn waits_for_the_daemon_to_carry_the_tunnel() {
        let p = paths("loaded");
        std::fs::create_dir_all(tunnel_dir(&p)).unwrap();
        let log = tunnel_dir(&p).join("daemon.log");
        std::fs::write(&log, "old session tunnel_count=1\n").unwrap();
        let mark = log_mark(&p).await;
        let before = "old session tunnel_count=1\nplayit connected; tunnels loaded tunnel_count=0 pending_tunnel_count=1\n";
        std::fs::write(&log, before).unwrap();
        assert!(!wait_until_loaded(&p, mark, Duration::from_millis(10)).await, "pending is not loaded");
        std::fs::write(&log, format!("{before}tunnel state updated tunnel_count=1 pending_tunnel_count=0\n")).unwrap();
        assert!(wait_until_loaded(&p, mark, Duration::from_millis(10)).await);
    }

    #[tokio::test]
    async fn linking_walks_waiting_accepted_and_stores_the_secret() {
        let step = Arc::new(Mutex::new(0));
        let s2 = step.clone();
        let srv = start(move |r: &Req| match r.path.as_str() {
            "/claim/setup" => {
                assert_eq!(r.json()["agent_type"], "self-managed");
                let mut n = s2.lock().unwrap();
                *n += 1;
                ok(json!(if *n < 3 { "WaitingForUserVisit" } else { "UserAccepted" }))
            }
            "/claim/exchange" => ok(json!({ "secret_key": SECRET })),
            _ => Resp::status(404),
        })
        .await;
        let p = paths("claim");
        let api = Playit::with_base(Client::new(), &srv.base);
        assert!(!is_linked(&p).await);
        let start = api.claim_start().await.unwrap();
        assert_eq!(start.code.len(), 10);
        assert_eq!(start.url, format!("https://playit.gg/claim/{}", start.code));
        assert_eq!(finish_claim(&api, &p, &start.code).await.unwrap(), ClaimState::Waiting);
        assert!(!is_linked(&p).await);
        assert_eq!(finish_claim(&api, &p, &start.code).await.unwrap(), ClaimState::Accepted);
        assert!(is_linked(&p).await);
        unlink(&p).await.unwrap();
        assert!(!is_linked(&p).await);
        let _ = std::fs::remove_dir_all(p.root());
    }

    #[tokio::test]
    async fn open_tunnel_retries_until_the_daemon_registers_then_waits_for_the_address() {
        let calls = Arc::new(Mutex::new((0u32, 0u32))); // (create attempts, rundata calls)
        let c2 = calls.clone();
        let srv = start(move |r: &Req| {
            assert_eq!(r.header("authorization"), Some(format!("Agent-Key {SECRET}").as_str()));
            let mut c = c2.lock().unwrap();
            match r.path.as_str() {
                "/agents/rundata" => {
                    c.1 += 1;
                    // after a successful create: pending once, then assigned
                    let tunnels = if c.0 >= 2 && c.1 >= 5 {
                        json!([{ "id": "t-1", "name": "ll-mi-server-1a2b", "assigned_domain": "edu-mold.tun.ply.gg", "port": {"from": 50374, "to": 50375}, "local_port": 25565 }])
                    } else {
                        json!([])
                    };
                    let pending = if c.0 >= 2 && c.1 < 5 { json!([{ "id": "t-1", "name": "ll-mi-server-1a2b" }]) } else { json!([]) };
                    ok(json!({ "agent_id": "agent-1", "tunnels": tunnels, "pending": pending }))
                }
                "/tunnels/create" => {
                    c.0 += 1;
                    if c.0 == 1 {
                        Resp::json(json!({ "status": "fail", "data": "AgentVersionTooOld" }))
                    } else {
                        let b = r.json();
                        assert_eq!(b["tunnel_type"], "minecraft-java");
                        assert_eq!(b["origin"]["data"]["local_port"], 25565);
                        assert_eq!(b["origin"]["data"]["agent_id"], "agent-1");
                        ok(json!({ "id": "t-1" }))
                    }
                }
                _ => Resp::status(404),
            }
        })
        .await;
        let p = paths("open");
        tokio::fs::create_dir_all(tunnel_dir(&p)).await.unwrap();
        tokio::fs::write(secret_path(&p), SECRET).await.unwrap();
        let api = Playit::with_base(Client::new(), &srv.base);
        let t = open_tunnel(&api, &p, "mi-server-1a2b", 25565, Duration::from_secs(30)).await.unwrap();
        assert_eq!((t.address.as_str(), t.public_port, t.local_port), ("edu-mold.tun.ply.gg", 50374, 25565));
        assert_eq!(calls.lock().unwrap().0, 2, "one refusal, one creation, never a duplicate");
        let _ = std::fs::remove_dir_all(p.root());
    }

    #[tokio::test]
    async fn an_existing_tunnel_is_reused_replaced_on_port_change_and_removed_with_its_server() {
        let deleted = Arc::new(Mutex::new(Vec::<String>::new()));
        let d2 = deleted.clone();
        let srv = start(move |r: &Req| match r.path.as_str() {
            "/agents/rundata" => ok(json!({ "agent_id": "a", "tunnels": [
                { "id": "t-9", "name": "ll-mi-server-1a2b", "assigned_domain": "x.tun.ply.gg", "port": {"from": 50000}, "local_port": 25565 },
                { "id": "t-8", "name": "ll-other-0001", "assigned_domain": "y.tun.ply.gg", "port": {"from": 50001}, "local_port": 25566 }
            ], "pending": [] })),
            "/tunnels/delete" => {
                d2.lock().unwrap().push(r.json()["tunnel_id"].as_str().unwrap().to_string());
                ok(json!(null))
            }
            _ => Resp::status(404),
        })
        .await;
        let p = paths("reuse");
        tokio::fs::create_dir_all(tunnel_dir(&p)).await.unwrap();
        tokio::fs::write(secret_path(&p), SECRET).await.unwrap();
        let api = Playit::with_base(Client::new(), &srv.base);
        assert_eq!(open_tunnel(&api, &p, "mi-server-1a2b", 25565, Duration::from_secs(5)).await.unwrap().address, "x.tun.ply.gg");
        assert!(deleted.lock().unwrap().is_empty());
        close_tunnel(&api, &p, "mi-server-1a2b").await.unwrap();
        assert_eq!(*deleted.lock().unwrap(), vec!["t-9"]);
        // an unlinked launcher has nothing to close
        let q = paths("none");
        close_tunnel(&api, &q, "mi-server-1a2b").await.unwrap();
        let _ = std::fs::remove_dir_all(p.root());
    }

    #[tokio::test]
    async fn api_errors_are_named_and_a_wrong_download_is_refused() {
        let srv = start(|r: &Req| match r.path.as_str() {
            "/agents/rundata" => Resp::json(json!({ "status": "error", "data": { "type": "auth", "message": "InvalidHeader" } })),
            "/daemon.exe" => Resp::bytes(b"not the real daemon".to_vec()),
            _ => Resp::status(404),
        })
        .await;
        let api = Playit::with_base(Client::new(), &srv.base);
        assert!(api.run_data("x").await.unwrap_err().is_tunnel("tunnel_auth"));
        let p = paths("dl");
        let err = ensure_daemon_from(&Client::new(), &p, &format!("{}/daemon.exe", srv.base), DAEMON_SHA256, DAEMON_SIZE).await.unwrap_err();
        // on Windows the hash check refuses it; elsewhere tunnels are unsupported. Either way nothing is kept.
        assert!(err.is_tunnel("tunnel_download") || err.is_tunnel("tunnel_unsupported"), "{err}");
        assert!(!tunnel_dir(&p).join("playitd.exe").exists());
    }

    #[tokio::test]
    async fn only_a_rejected_key_is_forgotten() {
        let srv = start(|r: &Req| match r.path.as_str() {
            "/agents/rundata" => Resp::json(json!({ "status": "error", "data": { "type": "auth", "message": "InvalidAgentKey" } })),
            _ => Resp::json(json!({ "status": "error", "data": { "type": "internal", "message": "trace" } })),
        })
        .await;
        let p = paths("rejected");
        tokio::fs::create_dir_all(tunnel_dir(&p)).await.unwrap();
        tokio::fs::write(secret_path(&p), SECRET).await.unwrap();
        let log = tunnel_dir(&p).join("daemon.log");
        std::fs::write(&log, "old ApiError(Auth(InvalidAgentKey))\n").unwrap();
        let mark = log_mark(&p).await;

        let api = Playit::with_base(Client::new(), &srv.base);
        let other = api.delete_tunnel(SECRET, "t").await.unwrap_err();
        let offline = Playit::with_base(Client::new(), "http://127.0.0.1:1").run_data(SECRET).await.unwrap_err();
        assert!(offline.is_tunnel("tunnel_unreachable"));
        for e in [&other, &offline] {
            assert!(!discard_rejected_key(&p, Some(e), mark).await.unwrap(), "{e}");
        }
        assert!(is_linked(&p).await, "old log lines and other failures keep the key");

        let bad = open_tunnel(&api, &p, "s", 25565, Duration::from_secs(1)).await.unwrap_err();
        assert!(bad.is_tunnel("tunnel_invalid_key"), "{bad}");
        assert!(discard_rejected_key(&p, Some(&bad), mark).await.unwrap());
        assert!(!is_linked(&p).await);

        tokio::fs::write(secret_path(&p), SECRET).await.unwrap();
        std::fs::write(&log, "old\nApiError(Auth(InvalidAgentKey))\nWaiting for frontend secret provisioning\n").unwrap();
        assert!(!wait_until_loaded(&p, 4, Duration::from_secs(60)).await);
        assert!(discard_rejected_key(&p, None, 4).await.unwrap());
        assert!(!is_linked(&p).await);
        let _ = std::fs::remove_dir_all(p.root());
    }

    /// A stand-in daemon: records its arguments, then waits until its stdin closes like the real one.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_daemon_gets_the_secret_by_path_and_stops_on_request() {
        use std::os::unix::fs::PermissionsExt;
        let p = paths("daemon");
        tokio::fs::create_dir_all(tunnel_dir(&p)).await.unwrap();
        assert!(start_daemon(&p, Path::new("/bin/true"), mpsc::unbounded_channel().0).await.is_err(), "refuses to start unlinked");
        tokio::fs::write(secret_path(&p), SECRET).await.unwrap();
        let fake = tunnel_dir(&p).join("fake.sh");
        std::fs::write(&fake, "#!/bin/sh\necho \"args: $@\"\ncat >/dev/null\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let d = start_daemon(&p, &fake, tx).await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(d.is_running());
        d.stop();
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!d.is_running());
        let mut all = String::new();
        while let Ok(l) = rx.try_recv() {
            all.push_str(&l.line);
            all.push('\n');
        }
        assert!(all.contains("--ipc stdio") && all.contains("--secret-path") && all.contains("secret"), "{all}");
        assert!(!all.contains(SECRET), "the secret must never be on the command line or in logs");
        let _ = std::fs::remove_dir_all(p.root());
    }
}
