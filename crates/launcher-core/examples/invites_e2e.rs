//! Manual end-to-end check (needs internet and a desktop): starts a real vanilla 1.21.1 game through the
//! launcher with the invites mod, answers its local-API calls and reports what it asked for.
//!
//!   cargo run -p launcher-core --example invites_e2e -- <empty data dir> [minecraft version]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use launcher_core::localapi::{ApiResponse, Handler};
use launcher_core::{AuthProvider, Loader, OfflineAuth};
use serde_json::json;
use tokio::sync::mpsc;

#[tokio::main]
async fn main() {
    let dir = std::path::PathBuf::from(std::env::args().nth(1).expect("data dir"));
    let mc = std::env::args().nth(2).unwrap_or_else(|| "1.21.1".into());
    let core = launcher_core::LauncherCore::new(Some(dir)).await.expect("core");
    core.set_invites_mod(true);
    println!("bundled mod: {}", launcher_core::invitesmod::bundled());
    let inst = core.create_instance_with("e2e", &mc, Loader::Vanilla, None, Some(3072)).await.expect("instance");

    let (ptx, mut prx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let mut last = String::new();
        while let Some(p) = prx.recv().await {
            let line = format!("{p:?}");
            if line.len() > 90 { continue; }
            if line != last { println!("  progress {line}"); last = line; }
        }
    });
    let prepared = core.prepare(&inst.id, ptx).await.expect("prepare");
    println!("prepared {} with Java {}", prepared.version_id, prepared.java_major);

    let hits: Arc<Mutex<Vec<String>>> = Arc::default();
    let h2 = hits.clone();
    let handler: Handler = Arc::new(move |r| {
        let h = h2.clone();
        Box::pin(async move {
            h.lock().unwrap().push(format!("{} {}", r.method, r.path));
            if r.path == "/v1/state" {
                ApiResponse::ok(json!({"signedIn": true, "friends": [{"username": "Alex", "online": true, "status": "online", "activity": ""}], "invites": [{"id": 1, "from": "Alex", "address": "example.invalid", "world": "Mundo"}]}))
            } else {
                ApiResponse::error(404, "not_found", "x")
            }
        })
    });
    let api = launcher_core::localapi::start(handler).await.expect("api");
    let session = OfflineAuth::new("E2E").unwrap().authenticate().await.unwrap();
    let (ltx, mut lrx) = mpsc::unbounded_channel();
    let game = core.launch_with(&inst.id, session, api.jvm_args(), ltx).await.expect("launch");
    println!("game started, pid {}", game.pid());
    let title_up = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let problems = Arc::new(Mutex::new(Vec::<String>::new()));
    let (t2, p2) = (title_up.clone(), problems.clone());
    tokio::spawn(async move {
        while let Some(l) = lrx.recv().await {
            let t = l.line.to_lowercase();
            // the sound engine starts once the resource reload that precedes the title screen is done
            if t.contains("sound engine started") { t2.store(true, std::sync::atomic::Ordering::SeqCst); }
            if t.contains("mixin") && (t.contains("error") || t.contains("fail") || t.contains("invalid")) || t.contains("exception") || t.contains("crash") {
                p2.lock().unwrap().push(l.line.clone());
            }
        }
    });
    for _ in 0..90 {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if title_up.load(std::sync::atomic::Ordering::SeqCst) { break; }
    }
    // a few seconds on the title screen, so its mixin and the tick hook run
    tokio::time::sleep(Duration::from_secs(8)).await;
    println!("title screen reached: {}", title_up.load(std::sync::atomic::Ordering::SeqCst));
    println!("problems in the game log: {:?}", problems.lock().unwrap());
    let seen = hits.lock().unwrap().clone();
    println!("mod calls: {seen:?}");
    let _ = game.kill();
    drop(api);
    if title_up.load(std::sync::atomic::Ordering::SeqCst) && problems.lock().unwrap().is_empty() && seen.iter().any(|h| h == "GET /v1/state") {
        println!("E2E OK: the mod ran inside the game and reached the launcher");
    } else {
        println!("E2E FAILED: the mod never called the launcher");
        std::process::exit(1);
    }
}
