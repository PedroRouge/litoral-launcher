//! Host side: keeps a tunnel open and forwards each visitor to the local Minecraft server.

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::Notify;

use crate::proto::{read_line, read_msg, to_line, ClientMsg, ServerMsg};

/// Server pings every few seconds; silence for this long means the connection is dead.
const IDLE_TIMEOUT: Duration = Duration::from_secs(15);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_RECONNECTS: u32 = 40;

/// Gives a fresh ticket each time one is needed (they expire within minutes).
pub type TicketSource = Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>> + Send + Sync>;

pub struct RelayTunnel {
    address: String,
    running: Arc<AtomicBool>,
    stop: Arc<Notify>,
}

impl RelayTunnel {
    /// `host:port` friends type into Minecraft.
    pub fn address(&self) -> &str {
        &self.address
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::Relaxed)
    }

    pub fn stop(&self) {
        self.running.store(false, Ordering::Relaxed);
        self.stop.notify_waiters();
        self.stop.notify_one();
    }

    /// Connects to `relay` (`host:port` of its control port) and forwards visitors to `127.0.0.1:local_port`.
    /// Errors carry a stable code before the colon (`relay_unreachable`, `relay_denied`, `relay_full`, ...).
    pub async fn open(relay: &str, tickets: TicketSource, local_port: u16) -> Result<RelayTunnel, String> {
        let (mut reader, port, host) = connect_control(relay, &tickets, None).await?;
        let host = if host.is_empty() { relay.rsplit_once(':').map(|(h, _)| h.to_string()).unwrap_or_default() } else { host };
        let address = format!("{host}:{port}");
        let running = Arc::new(AtomicBool::new(true));
        let stop = Arc::new(Notify::new());
        let (r2, s2, relay2) = (running.clone(), stop.clone(), relay.to_string());
        tokio::spawn(async move {
            let mut failures = 0u32;
            loop {
                let ended = control_loop(&mut reader, &relay2, local_port, &s2).await;
                if !r2.load(Ordering::Relaxed) || ended == Ended::Stopped {
                    break;
                }
                // Lost the control connection: take the same public port again.
                let mut got = None;
                while failures < MAX_RECONNECTS && r2.load(Ordering::Relaxed) {
                    failures += 1;
                    tokio::select! {
                        _ = s2.notified() => { failures = MAX_RECONNECTS; break; }
                        _ = tokio::time::sleep(Duration::from_secs(u64::from(failures.min(8)))) => {}
                    }
                    match connect_control(&relay2, &tickets, Some(port)).await {
                        Ok((r, p, _)) if p == port => {
                            got = Some(r);
                            failures = 0;
                            break;
                        }
                        Ok(_) => {}
                        Err(e) if e.starts_with("relay_denied") => {
                            failures = MAX_RECONNECTS;
                        }
                        Err(_) => {}
                    }
                }
                match got {
                    Some(r) => reader = r,
                    None => break,
                }
            }
            r2.store(false, Ordering::Relaxed);
        });
        Ok(RelayTunnel { address, running, stop })
    }
}

#[derive(PartialEq)]
enum Ended {
    Stopped,
    Lost,
}

async fn connect_tcp(addr: &str) -> io::Result<TcpStream> {
    let s = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "connect timed out"))??;
    let _ = s.set_nodelay(true);
    Ok(s)
}

async fn connect_control(
    relay: &str,
    tickets: &TicketSource,
    want_port: Option<u16>,
) -> Result<(BufReader<tokio::net::tcp::OwnedReadHalf>, u16, String), String> {
    let ticket = tickets().await.map_err(|e| format!("relay_ticket: {e}"))?;
    let stream = connect_tcp(relay).await.map_err(|e| format!("relay_unreachable: {e}"))?;
    let (rd, mut wr) = stream.into_split();
    // The write half stays open for as long as the reader lives: it is parked in a task that ends when it closes.
    wr.write_all(&to_line(&ClientMsg::Hello { ticket, want_port })).await.map_err(|e| format!("relay_unreachable: {e}"))?;
    let mut rd = BufReader::new(rd);
    match read_msg::<ServerMsg, _>(&mut rd).await {
        Ok(ServerMsg::Ready { port, host }) => {
            tokio::spawn(async move {
                // Hold the write half so the relay does not see the host disconnect; ends when the reader drops.
                let _wr = wr;
                tokio::time::sleep(Duration::from_secs(60 * 60 * 24 * 365)).await;
            });
            Ok((rd, port, host))
        }
        Ok(ServerMsg::Error { code, message }) => Err(format!("{code}: {message}")),
        Ok(_) => Err("relay_protocol: unexpected answer".into()),
        Err(e) => Err(format!("relay_unreachable: {e}")),
    }
}

async fn control_loop(rd: &mut BufReader<tokio::net::tcp::OwnedReadHalf>, relay: &str, local_port: u16, stop: &Notify) -> Ended {
    loop {
        let line = tokio::select! {
            _ = stop.notified() => return Ended::Stopped,
            r = tokio::time::timeout(IDLE_TIMEOUT, read_line(rd)) => match r {
                Ok(Ok(l)) => l,
                _ => return Ended::Lost,
            },
        };
        match serde_json::from_str::<ServerMsg>(&line) {
            Ok(ServerMsg::Visitor { id }) => {
                let relay = relay.to_string();
                tokio::spawn(async move {
                    if let Err(e) = bridge(&relay, &id, local_port).await {
                        tracing::debug!("relay visitor ended: {e}");
                    }
                });
            }
            Ok(ServerMsg::Ping) => {}
            Ok(ServerMsg::Error { .. }) => return Ended::Lost,
            _ => {}
        }
    }
}

async fn bridge(relay: &str, id: &str, local_port: u16) -> io::Result<()> {
    let mut remote = connect_tcp(relay).await?;
    remote.write_all(&to_line(&ClientMsg::Accept { id: id.to_string() })).await?;
    let mut local = connect_tcp(&format!("127.0.0.1:{local_port}")).await?;
    tokio::io::copy_bidirectional(&mut remote, &mut local).await?;
    Ok(())
}
