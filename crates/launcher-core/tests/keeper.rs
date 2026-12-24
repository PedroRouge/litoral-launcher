//! A real Java process kept by a real keeper: the "launcher" that starts it is a separate process
//! that exits, and another one finds the server again while a friend stays connected through the
//! relay. Skipped when there is no JDK on the PC.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use launcher_core::hosting::{self, HostedServer, RunningServer};
use launcher_core::{LogLine, Paths};
use litoral_relay::server::{mint_ticket, serve, Config, TicketAuth};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;

const ID: &str = "kept";
const SECRET: &str = "test-secret-0123456789";
const KEEPER: &str = env!("CARGO_BIN_EXE_litoral-keeper");
/// Set on the child that plays the launcher which is replaced: `<data root>|<java>`.
const LAUNCHER: &str = "LITORAL_TEST_LAUNCHER";

/// Echoes players on the server port, answers console commands and ends on `stop`.
const SERVER: &str = r#"
import java.io.*; import java.net.*;
public class Fake {
  public static void main(String[] a) throws Exception {
    var port = Integer.parseInt(java.nio.file.Files.readString(java.nio.file.Path.of("server.properties")).split("server-port=")[1].split("\\R")[0]);
    var server = new ServerSocket(port);
    var accept = new Thread(() -> { while (true) try { var s = server.accept(); new Thread(() -> { try { s.getInputStream().transferTo(s.getOutputStream()); } catch (IOException e) {} }).start(); } catch (IOException e) { return; } });
    accept.setDaemon(true); accept.start();
    System.out.println("[12:00:00] [Server thread/INFO]: Done (1.0s)! For help, type \"help\"");
    var in = new BufferedReader(new InputStreamReader(System.in));
    for (String line; (line = in.readLine()) != null; ) {
      System.out.println("got " + line);
      if (line.equals("stop")) System.exit(3);
    }
    System.out.println("console closed");
    Thread.sleep(60000);
  }
}
"#;

fn jdk() -> Option<PathBuf> {
    let exe = if cfg!(windows) { ".exe" } else { "" };
    std::env::split_paths(&std::env::var_os("PATH")?)
        .chain(std::env::var_os("JAVA_HOME").map(|h| PathBuf::from(h).join("bin")))
        .find(|d| ["java", "javac", "jar"].iter().all(|t| d.join(format!("{t}{exe}")).is_file()))
}

fn server(port: u16) -> HostedServer {
    serde_json::from_value(serde_json::json!({
        "id": ID, "name": "Kept", "mcVersion": "1.20.1", "ramMb": 1024, "port": port,
        "litoralOnly": false, "maxPlayers": 5, "createdMs": 1, "loader": "vanilla"
    }))
    .unwrap()
}

async fn wait_for(rx: &mut mpsc::UnboundedReceiver<LogLine>, wanted: &str) {
    let found = async {
        while let Some(l) = rx.recv().await {
            if l.line.contains(wanted) {
                return true;
            }
        }
        false
    };
    assert!(tokio::time::timeout(Duration::from_secs(30), found).await.unwrap_or(false), "no line with {wanted:?}");
}

/// The launcher that is about to be updated: starts the server, shares it and exits.
async fn old_launcher(spec: &str) -> ! {
    let (root, java) = spec.split_once('|').unwrap();
    let paths = Paths::new(PathBuf::from(root));
    let s = hosting::get(&paths, ID).await.unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let run = hosting::start(&paths, &s, Path::new(KEEPER), Path::new(java), 17, None, tx).await.unwrap();
    wait_for(&mut rx, "Done (").await;
    let relay = std::fs::read_to_string(Path::new(root).join("relay-addr")).unwrap();
    let address = run.open_relay(relay, s.port).await.unwrap();
    std::fs::write(Path::new(root).join("address"), address).unwrap();
    std::process::exit(0);
}

/// The heartbeat is one future, so the launcher stops it by aborting its task.
#[tokio::test]
async fn aborting_the_heartbeat_task_stops_the_beats() {
    let account = serde_json::from_value(serde_json::json!({ "api_root": "http://127.0.0.1:1/yggdrasil/", "name": "Host", "uuid": "0".repeat(32), "access_token": "t", "client_token": "c" })).unwrap();
    let beats = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = beats.clone();
    let task = tokio::spawn(async move {
        let http = launcher_core::yggdrasil::http_client().unwrap();
        launcher_core::shared::keep_beating(&http, &account, "w", "t", Duration::from_millis(20), move |_| {
            counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            true
        })
        .await;
    });
    let count = || beats.load(std::sync::atomic::Ordering::SeqCst);
    for _ in 0..600 {
        if count() > 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(count() > 1);
    task.abort();
    let _ = task.await;
    let stopped_at = count();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(count(), stopped_at);
}

/// The relay and the account server, both on this PC.
async fn services(root: &Path) -> Arc<std::sync::Mutex<Vec<String>>> {
    let relay = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = relay.local_addr().unwrap().to_string();
    std::fs::write(root.join("relay-addr"), &addr).unwrap();
    let cfg = Config { bind_ip: [127, 0, 0, 1].into(), port_range: (42100, 42140), public_host: "127.0.0.1".into(), max_tunnels: 4, max_visitors_per_tunnel: 8 };
    tokio::spawn(serve(relay, cfg, Arc::new(TicketAuth::new(SECRET))));
    let api = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let account = serde_json::json!({ "api_root": format!("http://{}/yggdrasil/", api.local_addr().unwrap()), "name": "Host", "uuid": "0".repeat(32), "access_token": "t", "client_token": "c" });
    std::fs::write(root.join("litoral-account.json"), account.to_string()).unwrap();
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = api.accept().await {
            let mut request = [0u8; 4096];
            let n = s.read(&mut request).await.unwrap_or(0);
            let first = String::from_utf8_lossy(&request[..n]).lines().next().unwrap_or_default().to_string();
            log.lock().unwrap().push(first);
            let body = serde_json::json!({ "ticket": mint_ticket(SECRET.as_bytes(), 7, 4_000_000_000), "relay": addr }).to_string();
            let answer = format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            let _ = s.write_all(answer.as_bytes()).await;
        }
    });
    seen
}

async fn echo(player: &mut TcpStream, text: &[u8]) {
    player.write_all(text).await.unwrap();
    let mut got = vec![0; text.len()];
    tokio::time::timeout(Duration::from_secs(10), player.read_exact(&mut got)).await.expect("no answer").unwrap();
    assert_eq!(got, text);
}

async fn ended(run: &RunningServer) -> Option<i32> {
    let mut exit = run.exit_watch();
    let code = tokio::time::timeout(Duration::from_secs(30), exit.wait_for(|v| v.is_some())).await.expect("still running").unwrap();
    code.unwrap()
}

/// A failed test must not leave its server (and keeper) running.
struct Reap(PathBuf);

impl Drop for Reap {
    fn drop(&mut self) {
        if let Some(java) = launcher_core::keeper::running(&self.0) {
            java.kill();
        }
    }
}

#[tokio::test]
async fn a_server_outlives_the_launcher_and_is_controlled_by_the_next_one() {
    if let Ok(spec) = std::env::var(LAUNCHER) {
        old_launcher(&spec).await;
    }
    let Some(jdk) = jdk() else {
        eprintln!("skipped: no JDK");
        return;
    };
    let root = std::env::temp_dir().join(format!("litoral-keeper-{}", std::process::id()));
    let paths = Paths::new(root.clone());
    let dir = hosting::server_dir(&paths, ID).unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    let _reap = Reap(dir.clone());
    let port = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
    std::fs::write(dir.join("server.json"), serde_json::to_vec(&server(port)).unwrap()).unwrap();
    std::fs::write(dir.join("Fake.java"), SERVER).unwrap();
    let tool = |name: &str, args: &[&str]| assert!(Command::new(jdk.join(name)).args(args).current_dir(&dir).status().unwrap().success());
    tool("javac", &["Fake.java"]);
    std::fs::write(dir.join("manifest.txt"), "Main-Class: Fake\n").unwrap();
    let classes: Vec<String> = std::fs::read_dir(&dir).unwrap().filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|n| n.ends_with(".class")).collect();
    let mut jar = vec!["cfm", "server.jar", "manifest.txt"];
    jar.extend(classes.iter().map(String::as_str));
    tool("jar", &jar);
    let requests = services(&root).await;

    // The first launcher runs as its own process and exits with the server up.
    let java = jdk.join(if cfg!(windows) { "java.exe" } else { "java" });
    let status = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "a_server_outlives_the_launcher_and_is_controlled_by_the_next_one", "--nocapture"])
        .env(LAUNCHER, format!("{}|{}", root.display(), java.display()))
        .stdout(std::process::Stdio::null())
        .status()
        .await
        .unwrap();
    assert!(status.success());

    // With no launcher at all the keeper still notes that it loaded and renews the shared lock.
    for _ in 0..100 {
        if launcher_core::keeper::is_ready(&dir) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(launcher_core::keeper::is_ready(&dir));
    let lease = launcher_core::keeper::lease_path(&dir);
    std::fs::write(&lease, serde_json::json!({ "session": { "id": "00000000-0000-0000-0000-000000000001", "token": "lock-token", "was_dirty": false }, "ran": true }).to_string()).unwrap();
    let beaten = || requests.lock().unwrap().iter().any(|r| r.starts_with("PUT ") && r.contains("000000000001/lock"));
    for _ in 0..100 {
        if beaten() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(beaten(), "{:?}", requests.lock().unwrap());
    std::fs::remove_file(&lease).unwrap();

    // With no launcher at all, a friend joins through the tunnel.
    let address = std::fs::read_to_string(root.join("address")).unwrap();
    let mut friend = TcpStream::connect(&address).await.unwrap();
    echo(&mut friend, b"hello without a launcher").await;

    // The next launcher finds it, reads what it printed and types into its console.
    let (tx, mut rx) = mpsc::unbounded_channel();
    let found = hosting::attach(&paths, ID, tx).expect("the server is found again");
    assert!(found.alive && found.server.controllable() && found.started_ms.is_some());
    assert!(found.backlog.iter().any(|l| l.line.contains("Done (")), "{:?}", found.backlog);
    let run = found.server;
    run.command("say hi").unwrap();
    wait_for(&mut rx, "got say hi").await;

    // A second copy of the same world is refused and the first one is left alone.
    let err = hosting::start(&paths, &server(port), Path::new(KEEPER), &java, 17, None, mpsc::unbounded_channel().0).await.err().unwrap();
    assert!(err.to_string().contains("server_already_running"), "{err}");
    echo(&mut friend, b"still connected").await;

    run.stop();
    assert_eq!(ended(&run).await, Some(3), "the real exit code reaches a launcher that did not start it");

    // Ended while nobody was looking: the next launcher gets the code.
    let again = hosting::attach(&paths, ID, mpsc::unbounded_channel().0).expect("its end is still to be handled");
    assert!(!again.alive);
    assert_eq!(ended(&again.server).await, Some(3));
    hosting::forget(&paths, ID);
    assert!(hosting::attach(&paths, ID, mpsc::unbounded_channel().0).is_none());

    // Without its keeper a server cannot be typed into, but it is still found and can be ended.
    let (tx, mut rx) = mpsc::unbounded_channel();
    let _run = hosting::start(&paths, &server(port), Path::new(KEEPER), &java, 17, None, tx).await.unwrap();
    wait_for(&mut rx, "Done (").await;
    let state: serde_json::Value = serde_json::from_slice(&std::fs::read(launcher_core::keeper::keeper_dir(&dir).join("state.json")).unwrap()).unwrap();
    let keeper: launcher_core::keeper::ProcessId = serde_json::from_value(state["keeper"].clone()).unwrap();
    assert!(keeper.kill());
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let orphan = hosting::attach(&paths, ID, mpsc::unbounded_channel().0).unwrap();
    assert!(orphan.alive && !orphan.server.controllable());
    assert!(orphan.server.command("say x").is_err());
    orphan.server.stop();
    ended(&orphan.server).await;
    let _ = std::fs::remove_dir_all(&root);
}

/// The same with a real vanilla server. Run with `--ignored`, `LITORAL_E2E_JAR` (a server.jar) and
/// `LITORAL_E2E_JAVA` (its java). It listens on 127.0.0.1:25643 only.
#[tokio::test]
#[ignore = "needs a Minecraft server jar"]
async fn a_vanilla_server_outlives_the_launcher_and_stops_cleanly() {
    const PORT: u16 = 25643;
    const NAME: &str = "a_vanilla_server_outlives_the_launcher_and_stops_cleanly";
    if let Ok(spec) = std::env::var(LAUNCHER) {
        let (root, java) = spec.split_once('|').unwrap();
        let paths = Paths::new(PathBuf::from(root));
        let s = hosting::get(&paths, ID).await.unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        hosting::start(&paths, &s, Path::new(KEEPER), Path::new(java), 21, None, tx).await.unwrap();
        wait_up(&mut rx).await;
        std::process::exit(0);
    }
    let (jar, java) = (std::env::var("LITORAL_E2E_JAR").unwrap(), std::env::var("LITORAL_E2E_JAVA").unwrap());
    let root = std::env::temp_dir().join(format!("litoral-vanilla-{}", std::process::id()));
    let paths = Paths::new(root.clone());
    let dir = hosting::server_dir(&paths, ID).unwrap();
    std::fs::create_dir_all(&dir).unwrap();
    let _reap = Reap(dir.clone());
    std::fs::write(dir.join("server.json"), serde_json::to_vec(&server(PORT)).unwrap()).unwrap();
    std::fs::copy(jar, dir.join("server.jar")).unwrap();
    std::fs::write(dir.join("server.properties"), "server-ip=127.0.0.1\nlevel-type=minecraft\\:flat\nview-distance=4\nsimulation-distance=4\n").unwrap();

    let status = tokio::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", NAME, "--ignored", "--nocapture"])
        .env(LAUNCHER, format!("{}|{java}", root.display()))
        .stdout(std::process::Stdio::null())
        .status()
        .await
        .unwrap();
    assert!(status.success());

    assert!(launcher_core::keeper::is_ready(&dir));
    ping(PORT).await;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let found = hosting::attach(&paths, ID, tx).expect("the server is found again");
    assert!(found.alive && found.server.controllable());
    found.server.command("say still here").unwrap();
    wait_for(&mut rx, "still here").await;
    ping(PORT).await;
    found.server.stop();
    assert_eq!(ended(&found.server).await, Some(0), "saved and closed");
    assert!(dir.join("world/level.dat").is_file());
    let _ = std::fs::remove_dir_all(&root);
}

async fn wait_up(rx: &mut mpsc::UnboundedReceiver<LogLine>) {
    let up = async {
        while let Some(l) = rx.recv().await {
            if l.line.contains("Done (") {
                return true;
            }
        }
        false
    };
    assert!(tokio::time::timeout(Duration::from_secs(240), up).await.unwrap_or(false), "the server never finished loading");
}

/// The server list ping of the game: a handshake asking for the status, then the request.
async fn ping(port: u16) {
    let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let host = b"127.0.0.1";
    let mut hello = vec![0x00, 0xff, 0x05, host.len() as u8];
    hello.extend_from_slice(host);
    hello.extend_from_slice(&port.to_be_bytes());
    hello.push(1);
    let mut out = vec![hello.len() as u8];
    out.extend(hello);
    out.extend([1, 0]);
    s.write_all(&out).await.unwrap();
    let mut answer = [0u8; 512];
    let n = tokio::time::timeout(Duration::from_secs(10), s.read(&mut answer)).await.expect("no status answer").unwrap();
    assert!(String::from_utf8_lossy(&answer[..n]).contains("1.21"), "not a Minecraft status answer");
}
