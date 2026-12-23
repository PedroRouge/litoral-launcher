//! A fixed local port in front of the world being shared.
//!
//! Minecraft picks a new port every time a world is opened to the network. A tunnel
//! points at one port, so following the game meant deleting the tunnel and creating
//! another one, with a new address that takes a while to start working. The tunnel
//! points here instead, and only the target behind it changes.

use std::io;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;

/// Outside the range given to hosted servers (25565 and up).
pub const SHARE_PORT: u16 = 27365;
const PORT_TRIES: u16 = 20;
const CONNECT_TRIES: u32 = 10;
const CONNECT_PAUSE: Duration = Duration::from_millis(300);

pub struct Forwarder {
    port: u16,
    target: Arc<AtomicU16>,
    task: JoinHandle<()>,
}

impl Forwarder {
    /// Listens on `preferred` or the next free port after it, forwarding to `127.0.0.1:target`.
    pub async fn start(preferred: u16, target: u16) -> io::Result<Self> {
        let mut bound = None;
        for port in preferred..preferred.saturating_add(PORT_TRIES) {
            if let Ok(l) = TcpListener::bind(("127.0.0.1", port)).await {
                bound = Some(l);
                break;
            }
        }
        let listener = match bound {
            Some(l) => l,
            None => TcpListener::bind(("127.0.0.1", 0)).await?,
        };
        let port = listener.local_addr()?.port();
        let target = Arc::new(AtomicU16::new(target));
        let shared = target.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((visitor, _)) = listener.accept().await else {
                    tokio::time::sleep(CONNECT_PAUSE).await;
                    continue;
                };
                tokio::spawn(pipe(visitor, shared.load(Ordering::Relaxed)));
            }
        });
        Ok(Self { port, target, task })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn set_target(&self, port: u16) {
        self.target.store(port, Ordering::Relaxed);
    }
}

impl Drop for Forwarder {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A world that is still starting is waited for instead of dropping the friend.
async fn pipe(mut visitor: TcpStream, port: u16) {
    for _ in 0..CONNECT_TRIES {
        match TcpStream::connect(("127.0.0.1", port)).await {
            Ok(mut world) => {
                let _ = visitor.set_nodelay(true);
                let _ = world.set_nodelay(true);
                if let Err(e) = tokio::io::copy_bidirectional(&mut visitor, &mut world).await {
                    tracing::debug!("shared world connection ended: {e}");
                }
                return;
            }
            Err(_) => tokio::time::sleep(CONNECT_PAUSE).await,
        }
    }
    tracing::warn!("nothing is listening on the shared port {port}");
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;

    /// A "world" that greets with `name`.
    fn world(listener: TcpListener, name: &'static [u8]) {
        tokio::spawn(async move {
            while let Ok((mut s, _)) = listener.accept().await {
                let _ = s.write_all(name).await;
            }
        });
    }

    async fn visit(port: u16) -> Vec<u8> {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let mut out = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut out)).await.unwrap().unwrap();
        out
    }

    #[tokio::test]
    async fn the_shared_port_stays_while_the_world_behind_it_changes_or_is_late() {
        let first = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let first_port = first.local_addr().unwrap().port();
        world(first, b"first");
        let f = Forwarder::start(0, first_port).await.unwrap();
        assert_eq!(visit(f.port()).await, b"first");

        // The second world opens only after the friend has already connected.
        let free = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let late_port = free.local_addr().unwrap().port();
        drop(free);
        f.set_target(late_port);
        let friend = tokio::spawn(visit(f.port()));
        tokio::time::sleep(Duration::from_millis(700)).await;
        world(TcpListener::bind(("127.0.0.1", late_port)).await.unwrap(), b"second");
        assert_eq!(friend.await.unwrap(), b"second");
    }
}
