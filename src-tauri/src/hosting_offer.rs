//! What this PC offers to friends while it hosts: the public address of the tunnel and the manifest of
//! what they need to join. It is published with the presence, so it vanishes when the hosting ends.

use std::time::Duration;

use launcher_core::join::{JoinInfo, JoinManifest};
use launcher_core::{Loader, LauncherCore};
use tauri::{AppHandle, Manager};

use crate::state::{lock, AppState};

/// How long the world or server has to answer on this PC before it counts as closed.
const PROBE: Duration = Duration::from_millis(500);

/// The one thing the tunnel points at right now.
#[derive(Clone)]
pub struct Offer {
    pub address: String,
    pub port: u16,
    /// A hosted server; `None` is the world of the running game.
    pub server_id: Option<String>,
    /// Built once per source: hashing a whole pack every minute would be wasteful.
    manifest: Option<(String, JoinManifest)>,
}

/// Records what the tunnel that was just opened points at.
pub fn set(app: &AppHandle, address: &str, port: u16, server_id: Option<&str>) {
    let offer = Offer { address: address.to_ascii_lowercase(), port, server_id: server_id.map(str::to_string), manifest: None };
    *lock(&app.state::<AppState>().ingame.offer) = Some(offer);
}

async fn listening(port: u16) -> bool {
    tokio::time::timeout(PROBE, tokio::net::TcpStream::connect(("127.0.0.1", port))).await.is_ok_and(|r| r.is_ok())
}

async fn build(app: &AppHandle, core: &LauncherCore, offer: &Offer) -> Option<(String, JoinManifest)> {
    let Some(id) = offer.server_id.as_deref() else {
        let running = lock(&app.state::<AppState>().running).clone()?;
        let manifest = core.join_manifest(&running).await.ok()?;
        return Some((running, manifest));
    };
    let server = launcher_core::hosting::get(core.paths(), id).await.ok()?;
    let mut manifest = match server.source_instance_id.as_deref() {
        Some(source) => core.join_manifest(source).await.ok()?,
        // Without its instance there is no telling which mods a modded server needs.
        None if server.loader == Loader::Vanilla => JoinManifest { name: String::new(), mc_version: server.mc_version.clone(), loader: "vanilla".into(), loader_version: None, modpack: None, mods: Vec::new() },
        None => return None,
    };
    if manifest.mc_version != server.mc_version || manifest.loader != server.loader.to_string() {
        return None;
    }
    manifest.name = server.name.chars().take(32).collect();
    Some((id.to_string(), manifest))
}

/// What to publish now, or `None` when nothing can be joined.
pub async fn current(app: &AppHandle) -> Option<JoinInfo> {
    let shared = app.state::<AppState>().ingame.clone();
    let offer = lock(&shared.offer).clone()?;
    if !shared.tunnel_up() {
        return None;
    }
    let alive = match offer.server_id.as_deref() {
        Some(id) => crate::servers::is_running(app, id),
        None => lock(&app.state::<AppState>().running).is_some(),
    };
    if !alive || !listening(offer.port).await {
        return None;
    }
    let core = app.state::<LauncherCore>().inner().clone();
    let manifest = match &offer.manifest {
        Some((_, m)) => m.clone(),
        None => {
            let (key, manifest) = build(app, &core, &offer).await?;
            // Another share may have replaced the offer while this one was being built.
            if let Some(o) = lock(&shared.offer).as_mut().filter(|o| o.address == offer.address && o.server_id == offer.server_id) {
                o.manifest = Some((key, manifest.clone()));
            }
            manifest
        }
    };
    Some(JoinInfo { address: offer.address, manifest })
}
