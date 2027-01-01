//! What the "Litoral Invites" mod inside the game can ask the launcher: friends, invites, and opening the
//! player's world to friends through a tunnel. The mod is the same small piece for every loader and version;
//! everything that needs the account, the network or the tunnel program lives here.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use launcher_core::forward::{Forwarder, SHARE_PORT};
use launcher_core::hosting::RunningServer;
use launcher_core::localapi::{ApiRequest, ApiResponse, Handler, LocalApi};
use launcher_core::tunnel::{self, ClaimState, RunningDaemon};
use launcher_core::{friends, yggdrasil, LauncherCore};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::mpsc;

use crate::events;
use crate::model::LogLevel;
use crate::state::{lock, AppState};

/// Fixed name of the one tunnel used for "the world I am playing right now".
const WORLD_TUNNEL: &str = "world";
/// How long the player has to approve the tunnel program in the browser the first time.
const LINK_WAIT: Duration = Duration::from_secs(100);
/// How long to wait for the tunnel program to start carrying a tunnel.
const TUNNEL_LOAD_WAIT: Duration = Duration::from_secs(25);
/// Friends and invites are cached so a mod polling every few seconds does not hammer the server.
const STATE_TTL: Duration = Duration::from_secs(8);

#[derive(Default)]
pub struct Shared {
    daemon: Mutex<Option<RunningDaemon>>,
    /// Fixed local port the playit tunnel points at, whatever port the world is on.
    forwarder: Mutex<Option<Arc<Forwarder>>>,
    /// Litoral's own tunnel, tried before playit.gg.
    relay: Mutex<Option<launcher_core::relay::RelayTunnel>>,
    cached: Mutex<Option<(Instant, Value)>>,
    /// Tunnel approval in progress: (code, page the player opens).
    claim: Mutex<Option<(String, String)>>,
    /// What friends can join through the tunnel, if anything.
    pub(crate) offer: Mutex<Option<crate::hosting_offer::Offer>>,
    /// Serializes `share` so two clicks never start two tunnel programs.
    share_gate: tokio::sync::Mutex<()>,
    /// A hosted server's keeper is carrying the tunnel, not this process.
    kept: AtomicBool,
}

pub async fn start(app: AppHandle, shared: Arc<Shared>) -> Result<LocalApi, String> {
    let handler: Handler = Arc::new(move |req: ApiRequest| {
        let (app, shared) = (app.clone(), shared.clone());
        Box::pin(async move { route(app, shared, req).await })
    });
    launcher_core::localapi::start(handler).await.map_err(|e| e.to_string())
}

impl Shared {
    /// Whether something is still carrying the tunnel.
    pub(crate) fn tunnel_up(&self) -> bool {
        self.kept.load(Ordering::Relaxed) || lock(&self.relay).is_some() || lock(&self.daemon).as_ref().is_some_and(|d| d.is_running())
    }
}

/// Stops what this process carries, when the game closes. A server shared through its keeper stays.
pub fn stop(shared: &Shared) {
    if let Some(d) = lock(&shared.daemon).take() {
        d.stop();
    }
    if let Some(r) = lock(&shared.relay).take() {
        r.stop();
    }
    *lock(&shared.cached) = None;
    if !shared.kept.load(Ordering::Relaxed) {
        *lock(&shared.offer) = None;
    }
}

/// The player stopped sharing: everything closes.
pub async fn unshare(app: &AppHandle) {
    let shared = app.state::<AppState>().ingame.clone();
    shared.kept.store(false, Ordering::Relaxed);
    crate::servers::unshare_all(app, None).await;
    stop(&shared);
}

/// A server found running is still shared through its keeper.
pub fn keeping(app: &AppHandle) {
    app.state::<AppState>().ingame.kept.store(true, Ordering::Relaxed);
}

fn bad(e: impl std::fmt::Display) -> ApiResponse {
    ApiResponse::error(502, "failed", &e.to_string())
}

async fn account(app: &AppHandle) -> Option<yggdrasil::Account> {
    let core = app.state::<LauncherCore>().inner().clone();
    let store = yggdrasil::AccountStore::new(core.paths());
    let mut a = store.load().await.ok()??;
    let http = yggdrasil::http_client().ok()?;
    if yggdrasil::ensure_valid(&http, &mut a).await.ok()? {
        let _ = store.save(&a).await;
    }
    Some(a)
}

async fn route(app: AppHandle, shared: Arc<Shared>, req: ApiRequest) -> ApiResponse {
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/v1/state") => state(&app, &shared).await,
        ("POST", "/v1/share") => share(&app, &shared, &req.body).await,
        ("POST", "/v1/invite") => invite(&app, &shared, &req.body).await,
        ("POST", "/v1/invites/dismiss") => dismiss(&app, &shared, &req.body).await,
        _ => ApiResponse::error(404, "not_found", "no such route"),
    }
}

async fn state(app: &AppHandle, shared: &Shared) -> ApiResponse {
    if let Some((t, v)) = lock(&shared.cached).as_ref() {
        if t.elapsed() < STATE_TTL {
            return ApiResponse::ok(v.clone());
        }
    }
    let Some(a) = account(app).await else {
        return ApiResponse::ok(json!({ "signedIn": false, "friends": [], "invites": [] }));
    };
    let http = match yggdrasil::http_client() {
        Ok(h) => h,
        Err(e) => return bad(e),
    };
    let (fr, inv) = tokio::join!(friends::list(&http, &a), friends::game_invites(&http, &a));
    let friend_list: Vec<Value> = match fr {
        Ok(s) => s
            .friends
            .iter()
            .map(|f| json!({ "username": f.username, "online": f.online, "status": f.status, "activity": f.activity }))
            .collect(),
        Err(e) => return bad(e),
    };
    // A failed invites call must not hide friends: the two are independent.
    let invites: Vec<Value> = inv
        .unwrap_or_default()
        .iter()
        .map(|i| json!({ "id": i.id, "from": i.from, "address": i.address, "world": i.world }))
        .collect();
    let v = json!({ "signedIn": true, "friends": friend_list, "invites": invites });
    *lock(&shared.cached) = Some((Instant::now(), v.clone()));
    ApiResponse::ok(v)
}

async fn invite(app: &AppHandle, shared: &Shared, body: &Value) -> ApiResponse {
    let (Some(user), Some(address)) = (body["username"].as_str(), body["address"].as_str()) else {
        return ApiResponse::error(400, "bad_request", "username and address are required");
    };
    let Some(a) = account(app).await else {
        return ApiResponse::error(401, "signed_out", "Sign in with your Litoral account in the launcher.");
    };
    let http = match yggdrasil::http_client() {
        Ok(h) => h,
        Err(e) => return bad(e),
    };
    match friends::send_game_invite(&http, &a, user, address, body["world"].as_str(), body["version"].as_str()).await {
        Ok(()) => {
            *lock(&shared.cached) = None;
            ApiResponse::ok(json!({ "ok": true }))
        }
        Err(e) => ApiResponse::error(502, "invite_failed", &e.to_string()),
    }
}

async fn dismiss(app: &AppHandle, shared: &Shared, body: &Value) -> ApiResponse {
    let Some(id) = body["id"].as_i64() else {
        return ApiResponse::error(400, "bad_request", "id is required");
    };
    let Some(a) = account(app).await else {
        return ApiResponse::ok(json!({ "ok": true }));
    };
    if let Ok(http) = yggdrasil::http_client() {
        let _ = friends::dismiss_game_invite(&http, &a, id).await;
    }
    *lock(&shared.cached) = None;
    ApiResponse::ok(json!({ "ok": true }))
}

/// Whether a mod may ask for a public tunnel to `port`: only the world the player opened to the network
/// (the port the launcher saw the game announce) or a server the launcher hosts. Any other local
/// service (remote desktop, a database) must not be exposed by something running inside the game.
fn share_port_allowed(port: u16, lan_port: Option<u16>, hosted: &[u16]) -> bool {
    lan_port == Some(port) || hosted.contains(&port)
}

/// Opens a tunnel to the world the player just opened to the network and answers with the address friends use.
async fn share(app: &AppHandle, shared: &Shared, body: &Value) -> ApiResponse {
    let Some(port) = body["port"].as_u64().filter(|p| (1024..=65535).contains(p)).map(|p| p as u16) else {
        return ApiResponse::error(400, "bad_port", "That is not a valid port.");
    };
    let core = app.state::<LauncherCore>().inner().clone();
    let hosted: Vec<u16> = launcher_core::hosting::list(core.paths()).await.map(|l| l.iter().map(|s| s.port).collect()).unwrap_or_default();
    if !share_port_allowed(port, crate::bridge::lan_port(app), &hosted) {
        return ApiResponse::error(403, "port_not_shareable", "Only the world you opened to the network can be shared.");
    }
    // The game must never hang on the browser step: it gets "needs approval" plus the page and asks again.
    match open_world(app, shared, port, false, None).await {
        Ok(address) => {
            crate::hosting_offer::set(app, &address, port, None);
            ApiResponse::ok(json!({ "address": address }))
        }
        Err(r) => r,
    }
}

/// Shared by the in-game button and the launcher's "Share my world": link the tunnel program the first time,
/// keep it running, and make sure a tunnel points at `port`.
pub async fn open_world(app: &AppHandle, shared: &Shared, port: u16, wait_for_link: bool, keeper: Option<&RunningServer>) -> Result<String, ApiResponse> {
    if !(1024..=65535).contains(&port) {
        return Err(ApiResponse::error(400, "bad_port", "That is not a valid port."));
    }
    let Some(acct) = account(app).await else {
        return Err(ApiResponse::error(401, "signed_out", "Sign in with your Litoral account in the launcher."));
    };
    let _one_at_a_time = shared.share_gate.lock().await;
    let core = app.state::<LauncherCore>().inner().clone();
    let api = core.playit();

    // One thing is shared at a time: whatever else was open closes first.
    crate::servers::unshare_all(app, keeper.map(RunningServer::pid)).await;
    shared.kept.store(false, Ordering::Relaxed);
    if keeper.is_some() {
        if let Some(d) = lock(&shared.daemon).take() {
            d.stop();
        }
        if let Some(r) = lock(&shared.relay).take() {
            r.stop();
        }
    }

    // Litoral's own relay first (no browser step); playit.gg stays as the alternative.
    let relayed = match keeper {
        Some(server) => kept_relay(shared, &acct, server, port).await,
        None => open_relay(app, shared, &acct, port).await,
    };
    match relayed {
        Ok(address) => return Ok(address),
        Err(why) => events::emit_log(app, format!("[tunnel] Litoral relay not used ({why}); trying playit.gg"), LogLevel::Info),
    }

    if !tunnel::is_linked(core.paths()).await {
        link(app, &core, &api, shared, wait_for_link).await?;
    }
    let unavailable = |e: launcher_core::Error| ApiResponse::error(502, "tunnel_unavailable", &e.to_string());
    let running = keeper.is_none() && lock(&shared.daemon).as_ref().is_some_and(|d| d.is_running());
    let mark = tunnel::log_mark(core.paths()).await;
    let port = if let Some(server) = keeper {
        let exe = core.tunnel_daemon_path().await.map_err(unavailable)?;
        let port = server.open_playit(exe, port).await.map_err(unavailable)?;
        shared.kept.store(true, Ordering::Relaxed);
        port
    } else {
        let port = forward_to(shared, port).await?;
        if !running {
            let exe = core.tunnel_daemon_path().await.map_err(unavailable)?;
            let (tx, mut rx) = mpsc::unbounded_channel::<launcher_core::LogLine>();
            tauri::async_runtime::spawn(async move {
                while let Some(l) = rx.recv().await {
                    tracing::debug!(target: "tunnel", "{}", l.line);
                }
            });
            let d = tunnel::start_daemon(core.paths(), &exe, tx).await.map_err(unavailable)?;
            *lock(&shared.daemon) = Some(d);
        }
        port
    };
    let t = match tunnel::open_tunnel(&api, core.paths(), WORLD_TUNNEL, port, Duration::from_secs(60)).await {
        Ok(t) => t,
        Err(e) => {
            forget_if_rejected(&core, shared, Some(&e), mark).await?;
            return Err(ApiResponse::error(502, "tunnel_failed", &e.to_string()));
        }
    };
    if !running && !tunnel::wait_until_loaded(core.paths(), mark, TUNNEL_LOAD_WAIT).await {
        forget_if_rejected(&core, shared, None, mark).await?;
        events::emit_log(app, "[tunnel] The tunnel is taking longer than usual: the first connection may need a retry.", LogLevel::Info);
    }
    events::emit_log(app, format!("[tunnel] Your world is open at {}", t.address), LogLevel::Info);
    Ok(t.address)
}

/// When playit rejects the saved key, drops it and the daemon using it, so sharing again links afresh.
async fn forget_if_rejected(core: &LauncherCore, shared: &Shared, error: Option<&launcher_core::Error>, mark: u64) -> Result<(), ApiResponse> {
    let discarded = tunnel::discard_rejected_key(core.paths(), error, mark)
        .await
        .map_err(|e| ApiResponse::error(502, "tunnel_unavailable", &e.to_string()))?;
    if !discarded {
        return Ok(());
    }
    if let Some(d) = lock(&shared.daemon).take() {
        d.stop();
    }
    *lock(&shared.claim) = None;
    Err(ApiResponse::error(401, "tunnel_invalid_key", "playit.gg no longer accepts the saved link. Share again to link it anew."))
}

/// The relay tunnel of a hosted server, carried by its keeper.
async fn kept_relay(shared: &Shared, acct: &yggdrasil::Account, server: &RunningServer, port: u16) -> Result<String, String> {
    let http = yggdrasil::http_client().map_err(|e| e.to_string())?;
    let (_, relay_addr) = friends::relay_ticket(&http, acct).await.map_err(|e| e.to_string())?;
    let address = server.open_relay(relay_addr, port).await.map_err(|e| e.to_string())?;
    shared.kept.store(true, Ordering::Relaxed);
    Ok(address)
}

/// Points the fixed share port at the world on `port` and returns the fixed port.
async fn forward_to(shared: &Shared, port: u16) -> Result<u16, ApiResponse> {
    if let Some(f) = lock(&shared.forwarder).as_ref() {
        f.set_target(port);
        return Ok(f.port());
    }
    let f = Forwarder::start(SHARE_PORT, port)
        .await
        .map_err(|e| ApiResponse::error(502, "tunnel_unavailable", &e.to_string()))?;
    let fixed = f.port();
    *lock(&shared.forwarder) = Some(Arc::new(f));
    Ok(fixed)
}

/// Opens (or re-points) the tunnel through the Litoral relay. The error text says why it was not used.
async fn open_relay(app: &AppHandle, shared: &Shared, acct: &yggdrasil::Account, port: u16) -> Result<String, String> {
    use std::sync::Arc;
    let http = yggdrasil::http_client().map_err(|e| e.to_string())?;
    let (_, relay_addr) = friends::relay_ticket(&http, acct).await.map_err(|e| e.to_string())?;
    // A previous tunnel (maybe for another port) is closed first.
    if let Some(old) = lock(&shared.relay).take() {
        old.stop();
    }
    let acct2 = acct.clone();
    let tickets: launcher_core::relay::TicketSource = Arc::new(move || {
        let (http, a) = (yggdrasil::http_client(), acct2.clone());
        Box::pin(async move {
            let http = http.map_err(|e| e.to_string())?;
            friends::relay_ticket(&http, &a).await.map(|(t, _)| t).map_err(|e| e.to_string())
        })
    });
    let t = launcher_core::relay::RelayTunnel::open(&relay_addr, tickets, port).await?;
    let address = t.address().to_string();
    *lock(&shared.relay) = Some(t);
    events::emit_log(app, format!("[tunnel] Your world is open at {address} (Litoral relay)"), LogLevel::Info);
    Ok(address)
}

/// First use: the player approves the tunnel program once, in the browser (a free playit.gg account).
/// With `wait` the call blocks until approved (launcher window); without it the answer is "needs approval" and
/// the caller asks again, so the game never hangs on this step.
async fn link(app: &AppHandle, core: &LauncherCore, api: &tunnel::Playit, shared: &Shared, wait: bool) -> Result<(), ApiResponse> {
    let unavailable = |e: launcher_core::Error| ApiResponse::error(502, "tunnel_unavailable", &e.to_string());
    let existing = lock(&shared.claim).clone();
    let (code, url) = match existing {
        Some(c) => c,
        None => {
            let c = api.claim_start().await.map_err(unavailable)?;
            let pair = (c.code, c.url);
            *lock(&shared.claim) = Some(pair.clone());
            events::emit_log(app, "[tunnel] Approve the tunnel in the browser that just opened (free playit.gg account).", LogLevel::Info);
            let _ = app.opener().open_url(&pair.1, None::<&str>);
            pair
        }
    };
    let deadline = Instant::now() + if wait { LINK_WAIT } else { Duration::ZERO };
    loop {
        match tunnel::finish_claim(api, core.paths(), &code).await {
            Ok(ClaimState::Accepted) => {
                *lock(&shared.claim) = None;
                return Ok(());
            }
            Ok(ClaimState::Rejected) => {
                *lock(&shared.claim) = None;
                return Err(ApiResponse::error(403, "link_rejected", "The tunnel was not approved."));
            }
            Ok(ClaimState::Waiting) => {}
            Err(e) => return Err(unavailable(e)),
        }
        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    if wait {
        *lock(&shared.claim) = None;
        return Err(ApiResponse::error(408, "link_timeout", "The tunnel was not approved in time. Try again."));
    }
    Err(ApiResponse { status: 202, body: json!({ "needsLink": true, "url": url, "message": "Approve the tunnel in your browser." }) })
}

#[cfg(test)]
mod share_port_tests {
    use super::share_port_allowed;

    #[test]
    fn only_the_open_world_or_a_hosted_server_can_be_shared() {
        assert!(share_port_allowed(54321, Some(54321), &[]));
        assert!(share_port_allowed(25565, None, &[25565, 25566]));
        assert!(!share_port_allowed(3389, Some(54321), &[25565]), "remote desktop");
        assert!(!share_port_allowed(5432, None, &[]), "nothing is open");
        assert!(!share_port_allowed(54321, None, &[]), "no LAN world seen yet");
    }
}
