//! The relay program.

use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use sha2::Sha256;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Notify, Semaphore};

use crate::proto::{random_id, random_u32, read_msg, to_line, ClientMsg, ServerMsg};

const PING_EVERY: Duration = Duration::from_secs(3);
const VISITOR_WAIT: Duration = Duration::from_secs(10);
const MAX_HANDSHAKES: usize = 256;

pub struct Config {
    /// Interface the public tunnel ports listen on.
    pub bind_ip: IpAddr,
    /// Public ports handed to hosts, inclusive.
    pub port_range: (u16, u16),
    /// Name friends use to reach the relay (shown in the address). Empty = the host's own relay name.
    pub public_host: String,
    pub max_tunnels: usize,
    pub max_visitors_per_tunnel: usize,
}

impl Default for Config {
    fn default() -> Self {
        Config { bind_ip: [0, 0, 0, 0].into(), port_range: (20000, 20999), public_host: String::new(), max_tunnels: 50, max_visitors_per_tunnel: 32 }
    }
}

/// Decides who may open a tunnel. Returns the account id.
pub trait Authenticator: Send + Sync {
    fn verify(&self, ticket: &str) -> Result<u64, String>;
}

/// Tickets issued by the Litoral account server: `v1.<user id>.<expires unix>.<hex hmac-sha256>`.
pub struct TicketAuth {
    secret: Vec<u8>,
}

fn unix_now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn sign(secret: &[u8], body: &str) -> Vec<u8> {
    let mut m = Hmac::<Sha256>::new_from_slice(secret).expect("hmac accepts any key length");
    m.update(body.as_bytes());
    m.finalize().into_bytes().to_vec()
}

/// For tests and tooling; the Worker produces the same format.
pub fn mint_ticket(secret: &[u8], user_id: u64, expires: u64) -> String {
    let body = format!("v1.{user_id}.{expires}");
    format!("{body}.{}", hex::encode(sign(secret, &body)))
}

impl TicketAuth {
    pub fn new(secret: &str) -> Self {
        TicketAuth { secret: secret.as_bytes().to_vec() }
    }
}

impl Authenticator for TicketAuth {
    fn verify(&self, ticket: &str) -> Result<u64, String> {
        let parts: Vec<&str> = ticket.split('.').collect();
        let [v, uid, exp, sig] = parts[..] else { return Err("malformed ticket".into()) };
        if v != "v1" {
            return Err("unknown ticket version".into());
        }
        let (uid, exp): (u64, u64) = (uid.parse().map_err(|_| "malformed ticket")?, exp.parse().map_err(|_| "malformed ticket")?);
        let sig = hex::decode(sig).map_err(|_| "malformed ticket")?;
        let mut m = Hmac::<Sha256>::new_from_slice(&self.secret).map_err(|_| "bad secret")?;
        m.update(format!("v1.{uid}.{exp}").as_bytes());
        m.verify_slice(&sig).map_err(|_| "invalid ticket")?;
        if exp < unix_now() {
            return Err("ticket expired".into());
        }
        Ok(uid)
    }
}

struct Tunnel {
    token: u64,
    cancel: Arc<Notify>,
}

struct State {
    cfg: Config,
    auth: Arc<dyn Authenticator>,
    tunnels: Mutex<HashMap<u64, Tunnel>>,
    pending: Mutex<HashMap<String, oneshot::Sender<TcpStream>>>,
    next_token: AtomicU64,
    handshakes: Arc<Semaphore>,
}

/// Accepts control and visitor connections on `listener` until the task is dropped.
pub async fn serve(listener: TcpListener, cfg: Config, auth: Arc<dyn Authenticator>) -> io::Result<()> {
    let st = Arc::new(State {
        cfg,
        auth,
        tunnels: Mutex::new(HashMap::new()),
        pending: Mutex::new(HashMap::new()),
        next_token: AtomicU64::new(1),
        handshakes: Arc::new(Semaphore::new(MAX_HANDSHAKES)),
    });
    loop {
        let (stream, peer) = listener.accept().await?;
        let st = st.clone();
        tokio::spawn(async move {
            // Strangers that never finish a handshake cannot pile up.
            let Ok(permit) = st.handshakes.clone().try_acquire_owned() else { return };
            let r = handle(st.clone(), stream, permit).await;
            if let Err(e) = r {
                tracing::debug!("connection from {peer} ended: {e}");
            }
        });
    }
}

async fn reply_err(s: &mut TcpStream, code: &str, message: &str) {
    let _ = s.write_all(&to_line(&ServerMsg::Error { code: code.into(), message: message.into() })).await;
}

async fn handle(st: Arc<State>, mut stream: TcpStream, permit: tokio::sync::OwnedSemaphorePermit) -> io::Result<()> {
    let _ = stream.set_nodelay(true);
    let first: ClientMsg = read_msg(&mut stream).await?;
    drop(permit);
    match first {
        ClientMsg::Accept { id } => {
            let tx = st.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            match tx {
                Some(tx) => {
                    let _ = tx.send(stream);
                }
                None => reply_err(&mut stream, "relay_unknown_visitor", "that connection is no longer waiting").await,
            }
            Ok(())
        }
        ClientMsg::Hello { ticket, want_port } => {
            let uid = match st.auth.verify(&ticket) {
                Ok(u) => u,
                Err(m) => {
                    reply_err(&mut stream, "relay_denied", &m).await;
                    return Ok(());
                }
            };
            control(st, stream, uid, want_port).await
        }
    }
}

async fn bind_public(cfg: &Config, want: Option<u16>) -> io::Result<TcpListener> {
    let (lo, hi) = cfg.port_range;
    let span = u32::from(hi.saturating_sub(lo)) + 1;
    if let Some(p) = want.filter(|p| (lo..=hi).contains(p)) {
        // A tunnel being replaced may still hold the port for a moment.
        for _ in 0..10 {
            if let Ok(l) = TcpListener::bind(SocketAddr::new(cfg.bind_ip, p)).await {
                return Ok(l);
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }
    for _ in 0..60 {
        let p = lo + (random_u32() % span) as u16;
        if let Ok(l) = TcpListener::bind(SocketAddr::new(cfg.bind_ip, p)).await {
            return Ok(l);
        }
    }
    Err(io::Error::new(io::ErrorKind::AddrInUse, "no free public port"))
}

async fn control(st: Arc<State>, mut stream: TcpStream, uid: u64, want_port: Option<u16>) -> io::Result<()> {
    // One tunnel per account: opening a new one replaces the old (a host that crashed and came back).
    let token = st.next_token.fetch_add(1, Ordering::Relaxed);
    let cancel = Arc::new(Notify::new());
    let full = {
        let mut t = st.tunnels.lock().unwrap_or_else(|e| e.into_inner());
        if !t.contains_key(&uid) && t.len() >= st.cfg.max_tunnels {
            true
        } else {
            if let Some(old) = t.insert(uid, Tunnel { token, cancel: cancel.clone() }) {
                old.cancel.notify_one();
            }
            false
        }
    };
    if full {
        reply_err(&mut stream, "relay_full", "the relay has no free tunnels right now").await;
        return Ok(());
    }
    let result = run_tunnel(&st, &mut stream, &cancel, want_port).await;
    {
        let mut t = st.tunnels.lock().unwrap_or_else(|e| e.into_inner());
        if t.get(&uid).is_some_and(|x| x.token == token) {
            t.remove(&uid);
        }
    }
    result
}

async fn run_tunnel(st: &Arc<State>, stream: &mut TcpStream, cancel: &Arc<Notify>, want_port: Option<u16>) -> io::Result<()> {
    let public = match bind_public(&st.cfg, want_port).await {
        Ok(l) => l,
        Err(_) => {
            reply_err(stream, "relay_full", "no public port is free right now").await;
            return Ok(());
        }
    };
    let port = public.local_addr()?.port();
    stream.write_all(&to_line(&ServerMsg::Ready { port, host: st.cfg.public_host.clone() })).await?;
    let active = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut ping = tokio::time::interval(PING_EVERY);
    let mut scratch = [0u8; 64];
    loop {
        tokio::select! {
            _ = cancel.notified() => return Ok(()),
            _ = ping.tick() => stream.write_all(&to_line(&ServerMsg::Ping)).await?,
            // The host never sends anything after `hello`; EOF means it left.
            r = stream.read(&mut scratch) => { if r? == 0 { return Ok(()); } }
            acc = public.accept() => {
                let (visitor, _) = acc?;
                if active.load(Ordering::Relaxed) >= st.cfg.max_visitors_per_tunnel {
                    continue;
                }
                let id = random_id();
                let (tx, rx) = oneshot::channel();
                st.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), tx);
                stream.write_all(&to_line(&ServerMsg::Visitor { id: id.clone() })).await?;
                active.fetch_add(1, Ordering::Relaxed);
                let (st2, active2) = (st.clone(), active.clone());
                tokio::spawn(async move {
                    let _ = pipe(visitor, rx).await;
                    st2.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                    active2.fetch_sub(1, Ordering::Relaxed);
                });
            }
        }
    }
}

async fn pipe(mut visitor: TcpStream, rx: oneshot::Receiver<TcpStream>) -> io::Result<()> {
    let _ = visitor.set_nodelay(true);
    let mut host = tokio::time::timeout(VISITOR_WAIT, rx)
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "host did not answer"))?
        .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "dropped"))?;
    tokio::io::copy_bidirectional(&mut visitor, &mut host).await?;
    Ok(())
}
