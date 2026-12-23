use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use litoral_relay::client::{RelayTunnel, TicketSource};
use litoral_relay::proto::{read_line, to_line, ClientMsg, ServerMsg};
use litoral_relay::server::{mint_ticket, serve, Config, TicketAuth};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const SECRET: &str = "test-secret-0123456789";

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs()
}

/// Local "Minecraft server": answers `ping:<x>` with `pong:<x>` and keeps the connection open.
async fn fake_server() -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let (mut s, _) = l.accept().await.unwrap();
            tokio::spawn(async move {
                let mut buf = [0u8; 256];
                while let Ok(n) = s.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let msg = String::from_utf8_lossy(&buf[..n]).replace("ping:", "pong:");
                    if s.write_all(msg.as_bytes()).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    port
}

/// Starts a relay and returns its control address.
async fn relay(range: (u16, u16), max_tunnels: usize) -> String {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap().to_string();
    let cfg = Config { bind_ip: [127, 0, 0, 1].into(), port_range: range, public_host: "127.0.0.1".into(), max_tunnels, max_visitors_per_tunnel: 8 };
    tokio::spawn(async move {
        let _ = serve(l, cfg, Arc::new(TicketAuth::new(SECRET))).await;
    });
    addr
}

fn tickets(secret: &'static str, uid: u64, ttl: i64) -> TicketSource {
    Arc::new(move || {
        Box::pin(async move { Ok(mint_ticket(secret.as_bytes(), uid, (now() as i64 + ttl) as u64)) })
    })
}

async fn talk(addr: &str, msg: &str) -> String {
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(msg.as_bytes()).await.unwrap();
    s.write_all(b"\n").await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), read_line(&mut s)).await.unwrap().unwrap_or_default()
}

#[tokio::test]
async fn visitors_reach_the_local_server_through_the_relay() {
    let mc = fake_server().await;
    let r = relay((31000, 31019), 10).await;
    let t = RelayTunnel::open(&r, tickets(SECRET, 7, 60), mc).await.unwrap();
    assert!(t.address().starts_with("127.0.0.1:"), "{}", t.address());

    // Two visitors at once, each gets its own pipe.
    let addr = t.address().to_string();
    let mut tasks = Vec::new();
    for i in 0..2 {
        let addr = addr.clone();
        tasks.push(tokio::spawn(async move {
            let mut v = TcpStream::connect(&addr).await.unwrap();
            v.write_all(format!("ping:{i}").as_bytes()).await.unwrap();
            let mut buf = [0u8; 16];
            let n = tokio::time::timeout(Duration::from_secs(5), v.read(&mut buf)).await.unwrap().unwrap();
            String::from_utf8_lossy(&buf[..n]).to_string()
        }));
    }
    let mut got: Vec<String> = Vec::new();
    for t in tasks {
        got.push(t.await.unwrap());
    }
    got.sort();
    assert_eq!(got, vec!["pong:0", "pong:1"]);

    t.stop();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!t.is_running());
    // The public port closes with the tunnel.
    assert!(TcpStream::connect(&addr).await.is_err() || {
        let mut s = TcpStream::connect(&addr).await.unwrap();
        s.write_all(b"ping:x").await.unwrap();
        let mut b = [0u8; 8];
        matches!(tokio::time::timeout(Duration::from_secs(1), s.read(&mut b)).await, Ok(Ok(0)) | Ok(Err(_)) | Err(_))
    });
}

#[tokio::test]
async fn rejects_bad_expired_and_foreign_tickets() {
    let mc = fake_server().await;
    let r = relay((31020, 31039), 10).await;
    for (label, src) in [
        ("wrong secret", tickets("another-secret-0123456789", 1, 60)),
        ("expired", tickets(SECRET, 1, -10)),
    ] {
        let e = RelayTunnel::open(&r, src, mc).await.err().unwrap_or_else(|| panic!("{label} was accepted"));
        assert!(e.starts_with("relay_denied"), "{label}: {e}");
    }
    let garbage: TicketSource = Arc::new(|| Box::pin(async { Ok("v1.1.9999999999.00".to_string()) }));
    assert!(RelayTunnel::open(&r, garbage, mc).await.err().unwrap().starts_with("relay_denied"));

    // A visitor id nobody is waiting for is refused, and junk never crashes the relay.
    let a = talk(&r, &serde_json::to_string(&ClientMsg::Accept { id: "00".repeat(16) }).unwrap()).await;
    assert!(a.contains("relay_unknown_visitor"), "{a}");
    let _ = talk(&r, "this is not json").await;
    let ok = RelayTunnel::open(&r, tickets(SECRET, 2, 60), mc).await;
    assert!(ok.is_ok(), "relay still serves after junk");
}

#[tokio::test]
async fn one_tunnel_per_account_and_a_capacity_limit() {
    let mc = fake_server().await;
    let r = relay((31040, 31059), 2).await;
    let first = RelayTunnel::open(&r, tickets(SECRET, 10, 60), mc).await.unwrap();
    let second = RelayTunnel::open(&r, tickets(SECRET, 10, 60), mc).await.unwrap();
    // The same account re-opening replaces its previous tunnel.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut v = TcpStream::connect(second.address()).await.unwrap();
    v.write_all(b"ping:1").await.unwrap();
    let mut b = [0u8; 16];
    let n = tokio::time::timeout(Duration::from_secs(5), v.read(&mut b)).await.unwrap().unwrap();
    assert_eq!(&b[..n], b"pong:1");
    drop(first);

    let _other = RelayTunnel::open(&r, tickets(SECRET, 11, 60), mc).await.unwrap();
    let full = RelayTunnel::open(&r, tickets(SECRET, 12, 60), mc).await.err().unwrap();
    assert!(full.starts_with("relay_full"), "{full}");
}

#[tokio::test]
async fn protocol_lines_roundtrip() {
    let m = ServerMsg::Ready { port: 1234, host: "h".into() };
    assert_eq!(String::from_utf8(to_line(&m)).unwrap(), "{\"ready\":{\"port\":1234,\"host\":\"h\"}}\n");
}
