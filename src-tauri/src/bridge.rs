//! Bridge between the Tauri commands and `launcher-core`.
//!
//! The commands layer never touches `launcher_core` directly. This module owns
//! the conversion between core and wire types and drives prepare -> launch ->
//! wait, translating core channels (`Progress`, `LogLine`) into the UI events
//! `launch-progress`, `game-log` and `game-exit`.

use std::sync::atomic::Ordering;
use std::time::Duration;

use launcher_core::{
    yggdrasil, AuthProvider, Instance as CoreInstance, JvmPreset as CoreJvmPreset, LauncherCore, LogLine,
    LogStream, OfflineAuth, Progress, Session,
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::mpsc;
use tokio::time::MissedTickBehavior;

use crate::events;
use crate::model::{
    BlockedFile, CfDependency, CfFile, CfKind, CfProject, CfSearchResult, CfSort, FailedFile, GameLog,
    GameSettings, Instance, InstallProgress, InstalledMod, InstancePatch, JvmPreset, LaunchPhase,
    LaunchProgress, LitoralAccount, Loader, LoaderVersion, LogLevel, ManualImportResult, ModInstallResult,
    ModpackInstallResult, NewInstance, SceneId,
};
use crate::model::{ModUpdate, ModUpdateOutcome, ModUpdateResult};
use crate::state::{lock, AppState};

/// Log lines forwarded to the webview per flush window; the rest only reach the replay buffer.
const LIVE_LINES_PER_FLUSH: usize = 120;
const LOG_FLUSH: Duration = Duration::from_millis(50);

fn core(app: &AppHandle) -> LauncherCore {
    app.state::<LauncherCore>().inner().clone()
}

fn err(e: launcher_core::Error) -> String {
    e.to_string()
}

fn scene_for(loader: Loader) -> SceneId {
    match loader {
        Loader::Vanilla => SceneId::Forest,
        Loader::Fabric => SceneId::Castle,
        Loader::Forge => SceneId::Gear,
        Loader::Neoforge => SceneId::Atm,
        Loader::Quilt => SceneId::Castle,
    }
}

fn loader_from_core(l: launcher_core::Loader) -> Loader {
    match l {
        launcher_core::Loader::Vanilla => Loader::Vanilla,
        launcher_core::Loader::Fabric => Loader::Fabric,
        launcher_core::Loader::Forge => Loader::Forge,
        launcher_core::Loader::NeoForge => Loader::Neoforge,
        launcher_core::Loader::Quilt => Loader::Quilt,
    }
}

fn loader_to_core(l: Loader) -> launcher_core::Loader {
    match l {
        Loader::Vanilla => launcher_core::Loader::Vanilla,
        Loader::Fabric => launcher_core::Loader::Fabric,
        Loader::Forge => launcher_core::Loader::Forge,
        Loader::Neoforge => launcher_core::Loader::NeoForge,
        Loader::Quilt => launcher_core::Loader::Quilt,
    }
}

fn profile_name(p: launcher_core::PerfProfile) -> String {
    match p {
        launcher_core::PerfProfile::Light => "light",
        launcher_core::PerfProfile::Balanced => "balanced",
        launcher_core::PerfProfile::Max => "max",
    }
    .to_string()
}

fn profile_from(s: &str) -> Result<launcher_core::PerfProfile, String> {
    match s {
        "light" => Ok(launcher_core::PerfProfile::Light),
        "balanced" => Ok(launcher_core::PerfProfile::Balanced),
        "max" => Ok(launcher_core::PerfProfile::Max),
        _ => Err("unknown performance profile".into()),
    }
}

fn to_rec(r: launcher_core::Recommendation) -> crate::model::PerfRec {
    crate::model::PerfRec {
        profile: profile_name(r.profile),
        ram_mb: r.ram_mb,
        preset: if r.preset == CoreJvmPreset::Zgc { "zgc" } else { "aikar" }.to_string(),
    }
}

/// The three profiles with the numbers this PC and this instance would get.
pub async fn perf_recommend(app: &AppHandle, id: &str) -> Result<Vec<crate::model::PerfRec>, String> {
    let core = core(app);
    let inst = core.get_instance(id).await.map_err(err)?;
    let java = launcher_core::java_major_for(&inst.mc_version);
    Ok(launcher_core::recommend_all(core.total_ram_mb(), inst.mod_count, java).into_iter().map(to_rec).collect())
}

/// Applies a profile (memory now; the GC preset at launch) or clears it with `None`.
pub async fn perf_apply(app: &AppHandle, id: &str, profile: Option<String>) -> Result<Instance, String> {
    let core = core(app);
    let mut inst = core.get_instance(id).await.map_err(err)?;
    launcher_core::rust_client::require_java(&inst, "memory profiles").map_err(err)?;
    match profile.as_deref() {
        None | Some("") => inst.perf_profile = None,
        Some(p) => {
            let p = profile_from(p)?;
            let r = launcher_core::recommend(p, core.total_ram_mb(), inst.mod_count, launcher_core::java_major_for(&inst.mc_version));
            inst.ram_mb = r.ram_mb;
            inst.perf_profile = Some(p);
        }
    }
    Ok(to_model(&core.update_instance(inst).await.map_err(err)?))
}

fn to_model(i: &CoreInstance) -> Instance {
    let loader = loader_from_core(i.loader);
    Instance {
        id: i.id.clone(),
        name: i.name.clone(),
        full_name: i.name.clone(),
        mc_version: i.mc_version.clone(),
        loader,
        loader_version: i.loader_version.clone(),
        mod_count: i.mod_count,
        playtime_min: i.playtime_secs / 60,
        last_played_at: i.last_played.map(|s| s.saturating_mul(1000)),
        ram_mb: i.ram_mb,
        perf_profile: i.perf_profile.map(profile_name),
        scene: scene_for(loader),
        runtime: runtime_from_core(i.runtime),
        rust_client: i.rust_client.clone(),
    }
}

fn runtime_from_core(r: launcher_core::Runtime) -> crate::model::Runtime {
    match r {
        launcher_core::Runtime::Java => crate::model::Runtime::Java,
        launcher_core::Runtime::Rust => crate::model::Runtime::Rust,
    }
}

pub async fn list_instances(app: &AppHandle) -> Result<Vec<Instance>, String> {
    let list = core(app).list_instances().await.map_err(err)?;
    Ok(list.iter().map(to_model).collect())
}

pub async fn create_instance(app: &AppHandle, data: NewInstance) -> Result<Instance, String> {
    if data.runtime == Some(crate::model::Runtime::Rust) {
        let client = data.rust_client.as_deref().map(str::trim).filter(|c| !c.is_empty());
        let client = client.ok_or_else(|| "rust_unknown_client: pick the Rust client to use".to_string())?;
        let inst = core(app).create_rust_instance(data.name.trim(), &data.mc_version, client).await.map_err(err)?;
        return Ok(to_model(&inst));
    }
    let pin = data.loader_version.filter(|v| !v.trim().is_empty() && data.loader != Loader::Vanilla);
    let inst = core(app)
        .create_instance_with(data.name.trim(), &data.mc_version, loader_to_core(data.loader), pin, Some(data.ram_mb))
        .await
        .map_err(err)?;
    Ok(to_model(&inst))
}

pub async fn delete_instance(app: &AppHandle, id: &str) -> Result<(), String> {
    core(app).delete_instance(id).await.map_err(err)
}

pub async fn update_instance(app: &AppHandle, id: &str, patch: InstancePatch) -> Result<Instance, String> {
    let core = core(app);
    let mut inst = core.get_instance(id).await.map_err(err)?;
    if inst.runtime == launcher_core::Runtime::Rust {
        // Name and version only: no loader, no memory.
        if patch.loader.is_some_and(|l| l != Loader::Vanilla) || patch.loader_version.is_some_and(|v| !v.trim().is_empty()) {
            launcher_core::rust_client::require_java(&inst, "a mod loader").map_err(err)?;
        }
        if patch.ram_mb.is_some_and(|r| r != inst.ram_mb) {
            launcher_core::rust_client::require_java(&inst, "memory settings").map_err(err)?;
        }
        if let Some(name) = patch.name {
            inst.name = name.trim().to_string();
        }
        if let Some(v) = patch.mc_version.filter(|v| *v != inst.mc_version) {
            let client = inst.rust_client.clone().unwrap_or_default();
            core.rust_check_version(&client, &v).await.map_err(err)?;
            inst.mc_version = v;
        }
        return Ok(to_model(&core.update_instance(inst).await.map_err(err)?));
    }
    if let Some(name) = patch.name {
        inst.name = name.trim().to_string();
    }
    if let Some(v) = patch.mc_version {
        inst.mc_version = v;
    }
    if let Some(l) = patch.loader {
        inst.loader = loader_to_core(l);
    }
    if let Some(v) = patch.loader_version {
        let v = v.trim();
        inst.loader_version = (!v.is_empty()).then(|| v.to_string());
    }
    if inst.loader == launcher_core::Loader::Vanilla {
        inst.loader_version = None;
    }
    if let Some(r) = patch.ram_mb {
        inst.ram_mb = r;
    }
    let out = core.update_instance(inst).await.map_err(err)?;
    Ok(to_model(&out))
}

/// Release ids only, newest first. With a loader, only the ones it can be installed on; if its
/// own listing cannot be reached the full list is returned and the build lookup still decides.
pub async fn list_versions(app: &AppHandle, loader: Option<Loader>) -> Result<Vec<String>, String> {
    let c = core(app);
    let all = c.list_versions().await.map_err(err)?;
    let releases = all.into_iter().filter(|v| v.kind == "release").map(|v| v.id);
    let supported = match loader {
        Some(l) if l != Loader::Vanilla => c.loader_game_versions(loader_to_core(l)).await.ok().flatten(),
        _ => None,
    };
    Ok(match supported {
        Some(ok) => releases.filter(|v| ok.contains(v)).collect(),
        None => releases.collect(),
    })
}

/// Selectable loader builds for a Minecraft version, newest first.
pub async fn list_loader_versions(app: &AppHandle, loader: Loader, mc_version: &str) -> Result<Vec<LoaderVersion>, String> {
    if loader == Loader::Vanilla {
        return Ok(Vec::new());
    }
    let list = core(app).list_loader_versions(loader_to_core(loader), mc_version).await.map_err(err)?;
    Ok(list.into_iter().map(|v| LoaderVersion { version: v.version, stable: v.stable }).collect())
}

pub fn set_settings(app: &AppHandle, settings: GameSettings) {
    *lock(&app.state::<AppState>().settings) = settings;
}

/// Pushes the global Java settings into the instance file when they differ.
async fn apply_settings(core: &LauncherCore, mut inst: CoreInstance, s: &GameSettings) -> Result<CoreInstance, String> {
    let java_path = match s.java_path.trim() {
        "" => None,
        p => {
            let path = std::path::PathBuf::from(p);
            if !path.is_file() {
                return Err(format!("Java executable not found: {p}"));
            }
            Some(path)
        }
    };
    let (preset, args) = match s.jvm_preset {
        JvmPreset::Auto => (launcher_core::auto_preset(core.total_ram_mb(), launcher_core::cpu_cores()), None),
        JvmPreset::Low => (CoreJvmPreset::Low, None),
        JvmPreset::Aikar => (CoreJvmPreset::Aikar, None),
        JvmPreset::Zgc => (CoreJvmPreset::Zgc, None),
        JvmPreset::Custom => {
            let flags = s.jvm_flags.trim();
            (CoreJvmPreset::None, (!flags.is_empty()).then(|| flags.to_string()))
        }
    };
    // A performance profile picks the GC preset unless the player changed the global one from the default.
    let preset = match (s.jvm_preset, inst.perf_profile) {
        // `auto` on a low-end PC stays `low`; on a normal PC it follows the profile like the default did.
        (JvmPreset::Auto, Some(_)) if preset == CoreJvmPreset::Low => preset,
        (JvmPreset::Auto | JvmPreset::Aikar, Some(p)) => launcher_core::recommend(p, core.total_ram_mb(), inst.mod_count, launcher_core::java_major_for(&inst.mc_version)).preset,
        _ => preset,
    };
    if inst.java_path == java_path && inst.jvm_preset == preset && inst.jvm_args == args {
        return Ok(inst);
    }
    inst.java_path = java_path;
    inst.jvm_preset = preset;
    inst.jvm_args = args;
    core.update_instance(inst).await.map_err(err)
}

/// Which account starts the game.
pub enum Who {
    /// An offline name typed by the player.
    Offline(String),
    /// The signed-in Litoral account (skins, online-mode servers that use authlib-injector).
    Litoral,
}

pub async fn play(app: AppHandle, instance_id: String, who: Who, server: Option<String>) -> Result<(), String> {
    let core = core(&app);
    let inst = core.get_instance(&instance_id).await.map_err(err)?;
    if inst.runtime == launcher_core::Runtime::Rust {
        // The Rust client signs in only with a Litoral account.
        if !matches!(who, Who::Litoral) {
            return Err(rust_needs_account());
        }
    } else if let Who::Offline(name) = &who {
        // Fail fast on a bad name, before the launch task exists.
        OfflineAuth::new(name.clone()).map_err(err)?;
    }

    let state = app.state::<AppState>();
    state.killed.store(false, Ordering::SeqCst);
    let a = app.clone();
    let mut task = lock(&state.task);
    *task = Some(tauri::async_runtime::spawn(async move { run(a, core, inst, who, server).await }));
    Ok(())
}

async fn run(app: AppHandle, core: LauncherCore, inst: CoreInstance, who: Who, server: Option<String>) {
    let id = inst.id.clone();
    tracing::info!(instance = %id, "launch requested");
    *lock(&app.state::<AppState>().exit_reason) = None;
    *lock(&app.state::<AppState>().exit_detail) = None;
    let code = match run_inner(&app, &core, inst, who, server).await {
        Ok(code) => code,
        Err(e) => {
            tracing::error!(instance = %id, "launch failed: {e}");
            events::emit_log(&app, format!("[launcher] Launch failed: {e}"), LogLevel::Error);
            // A coded failure of the Rust client reaches the interface as the reason of the exit.
            if let Some(code) = e.split(':').next().filter(|c| c.starts_with("rust_")) {
                *lock(&app.state::<AppState>().exit_reason) = Some(code.to_string());
                *lock(&app.state::<AppState>().exit_detail) = launcher_core::rust_client::launch::detail_of_error(&e);
            }
            Some(-1)
        }
    };
    let killed = app.state::<AppState>().killed.load(Ordering::SeqCst);
    let reason = lock(&app.state::<AppState>().exit_reason).take().filter(|_| !killed);
    let detail = lock(&app.state::<AppState>().exit_detail).take().filter(|_| !killed);
    events::emit_exit(&app, id.clone(), if killed { None } else { code }, reason, detail);
    if lock(&app.state::<AppState>().settings).auto_backup {
        let paths = core.paths().clone();
        let made = tokio::task::spawn_blocking(move || launcher_core::backups::backup_changed_worlds(&paths, &id)).await;
        if let Ok(Ok(list)) = made {
            if !list.is_empty() {
                events::emit_log(&app, format!("[backup] Saved {} world backup(s)", list.len()), LogLevel::Info);
            }
        }
    }
}

fn wb(b: launcher_core::WorldBackup) -> crate::model::WorldBackup {
    crate::model::WorldBackup { id: b.id, world: b.world, reason: b.reason, created: b.created, size: b.size }
}

pub async fn backup_worlds(app: &AppHandle, id: &str) -> Result<Vec<String>, String> {
    launcher_core::backups::list_worlds(core(app).paths(), id).map_err(err)
}

pub async fn backup_list(app: &AppHandle, id: &str) -> Result<Vec<crate::model::WorldBackup>, String> {
    launcher_core::backups::list_backups(core(app).paths(), id).map(|v| v.into_iter().map(wb).collect()).map_err(err)
}

pub async fn backup_create(app: &AppHandle, id: &str, world: String) -> Result<crate::model::WorldBackup, String> {
    let (paths, id) = (core(app).paths().clone(), id.to_string());
    tokio::task::spawn_blocking(move || launcher_core::backups::backup_world(&paths, &id, &world, "manual"))
        .await
        .map_err(|e| e.to_string())?
        .map(wb)
        .map_err(err)
}

pub async fn backup_restore(app: &AppHandle, id: &str, backup: String) -> Result<crate::model::WorldBackup, String> {
    let (paths, id) = (core(app).paths().clone(), id.to_string());
    tokio::task::spawn_blocking(move || launcher_core::backups::restore_backup(&paths, &id, &backup))
        .await
        .map_err(|e| e.to_string())?
        .map(wb)
        .map_err(err)
}

pub async fn backup_delete(app: &AppHandle, id: &str, backup: &str) -> Result<(), String> {
    launcher_core::backups::delete_backup(core(app).paths(), id, backup).map_err(err)
}

/// Runs a backup operation on a server's worlds off the async threads.
async fn server_store<T: Send + 'static>(
    app: &AppHandle,
    id: &str,
    run: impl FnOnce(launcher_core::backups::Store) -> launcher_core::Result<T> + Send + 'static,
) -> Result<T, String> {
    let (paths, id) = (core(app).paths().clone(), id.to_string());
    tokio::task::spawn_blocking(move || run(launcher_core::server_schedule::store(&paths, &id)?))
        .await
        .map_err(|e| e.to_string())?
        .map_err(err)
}

pub async fn server_backup_worlds(app: &AppHandle, id: &str) -> Result<Vec<String>, String> {
    server_store(app, id, |s| s.list_worlds()).await
}

pub async fn server_backup_list(app: &AppHandle, id: &str) -> Result<Vec<crate::model::WorldBackup>, String> {
    server_store(app, id, |s| Ok(s.list_backups()?.into_iter().map(wb).collect())).await
}

pub async fn server_backup_restore(app: &AppHandle, id: &str, backup: String) -> Result<crate::model::WorldBackup, String> {
    server_store(app, id, move |s| s.restore_backup(&backup).map(wb)).await
}

pub async fn server_backup_delete(app: &AppHandle, id: &str, backup: String) -> Result<(), String> {
    server_store(app, id, move |s| s.delete_backup(&backup)).await
}

/// Downloads Java 21 and 17 in the background the first time the launcher runs, so the first launch does not wait for it.
pub async fn java_prefetch(app: &AppHandle) {
    let core = core(app);
    for major in [21u32, 17] {
        if launcher_core::java::find_java(core.paths(), major).await.is_some() {
            continue;
        }
        let _ = app.emit("java-prefetch", &crate::model::JavaPrefetch { state: "installing".into(), major, message: format!("Installing Java {major}") });
        let (state, message) = match core.ensure_java_major(major, None).await {
            Ok(_) => ("done", format!("Java {major} ready")),
            Err(e) => ("error", e.to_string()),
        };
        let _ = app.emit("java-prefetch", &crate::model::JavaPrefetch { state: state.into(), major, message });
    }
}

fn progress(app: &AppHandle, id: &str, phase: LaunchPhase, progress: f32, message: impl Into<String>) {
    progress_in(app, id, phase, progress, message, "");
}

fn progress_in(
    app: &AppHandle,
    id: &str,
    phase: LaunchPhase,
    progress: f32,
    message: impl Into<String>,
    stage: &str,
) {
    events::emit_progress(
        app,
        LaunchProgress {
            instance_id: id.to_string(),
            phase,
            progress,
            message: message.into(),
            stage: stage.to_string(),
        },
    );
}

async fn run_inner(
    app: &AppHandle,
    core: &LauncherCore,
    inst: CoreInstance,
    who: Who,
    server: Option<String>,
) -> Result<Option<i32>, String> {
    let id = inst.id.clone();
    if inst.runtime == launcher_core::Runtime::Rust {
        return run_rust(app, core, inst, who, server).await;
    }
    let session = resolve_session(app, core, &id, who).await?;
    // With a Litoral account the game gets the invites mod (Fabric, or vanilla through Fabric Loader).
    let litoral = session.authlib.is_some();
    core.set_invites_mod(litoral);
    let settings = lock(&app.state::<AppState>().settings).clone();
    let inst = apply_settings(core, inst, &settings).await?;

    events::emit_log(
        app,
        format!("[launcher] Preparing {} ({}) as {}", inst.name, inst.mc_version, session.username),
        LogLevel::Info,
    );
    progress(app, &id, LaunchPhase::Verifying, 0.0, "Verifying files");

    let (ptx, prx) = mpsc::unbounded_channel::<Progress>();
    let forward = tauri::async_runtime::spawn(forward_progress(app.clone(), id.clone(), prx));
    let prepared = core.prepare(&id, ptx).await;
    // The sender is dropped with `prepare`; give the forwarder a moment to drain, never hang on it.
    if tokio::time::timeout(Duration::from_secs(2), forward).await.is_err() {
        tracing::warn!("progress forwarder did not finish in time");
    }
    let prepared = prepared.map_err(err)?;
    tracing::info!(java = %prepared.java_path.display(), major = prepared.java_major, "prepared");

    progress(app, &id, LaunchPhase::Launching, 1.0, "Starting Java");
    let (ltx, lrx) = mpsc::unbounded_channel::<LogLine>();
    let pump = tauri::async_runtime::spawn(pump_logs(app.clone(), lrx));
    // The mod talks to this launcher through a port on this computer only, protected by a per-run secret.
    let shared = app.state::<AppState>().ingame.clone();
    let local_api = if litoral && launcher_core::invitesmod::applies(&inst, true) {
        match crate::ingame::start(app.clone(), shared.clone()).await {
            Ok(api) => Some(api),
            Err(e) => {
                tracing::warn!("in-game invites unavailable: {e}");
                None
            }
        }
    } else {
        None
    };
    let extra_jvm = local_api.as_ref().map(|a| a.jvm_args()).unwrap_or_default();
    let game = core.launch_joining(&id, session, extra_jvm, server.as_deref(), ltx).await.map_err(err)?;
    tracing::info!(pid = game.pid(), "game spawned");
    *lock(&app.state::<AppState>().game) = Some(game.clone());
    if app.state::<AppState>().killed.load(Ordering::SeqCst) {
        let _ = game.kill();
    }
    progress(app, &id, LaunchPhase::Running, 1.0, "Running");

    let exit = game.wait().await.map_err(err);
    drop(local_api);
    crate::ingame::stop(&shared);
    // All senders are gone once the process pipes close; let the last lines flush first.
    let _ = tokio::time::timeout(Duration::from_secs(3), pump).await;
    let exit = exit?;
    tracing::info!(code = ?exit.code, secs = exit.playtime_secs, "game exited");
    Ok(exit.code)
}

/// The signed-in Litoral account with tokens that work (refreshed and saved when they had expired).
async fn fresh_account(core: &LauncherCore) -> Result<(yggdrasil::Account, reqwest::Client), String> {
    let store = yggdrasil::AccountStore::new(core.paths());
    let mut account = store
        .load()
        .await
        .map_err(err)?
        .ok_or_else(|| "Sign in to your Litoral account first (account menu, bottom left).".to_string())?;
    let http = yggdrasil::http_client().map_err(err)?;
    if yggdrasil::ensure_valid(&http, &mut account).await.map_err(err)? {
        store.save(&account).await.map_err(err)?;
    }
    Ok((account, http))
}

fn rust_needs_account() -> String {
    err(launcher_core::Error::rust("rust_needs_litoral_account", "Rust instances require a Litoral account"))
}

/// The branch of a launch for an instance that runs on the Rust client: no Java, no loader, no
/// invites mod; the client signs in with the Litoral account and talks to its account server.
async fn run_rust(
    app: &AppHandle,
    core: &LauncherCore,
    inst: CoreInstance,
    who: Who,
    server: Option<String>,
) -> Result<Option<i32>, String> {
    let id = inst.id.clone();
    if !matches!(who, Who::Litoral) {
        return Err(rust_needs_account());
    }
    let client = inst.rust_client.clone().ok_or_else(|| "rust_unknown_client: the instance names no client".to_string())?;
    events::emit_log(app, format!("[launcher] Preparing {} ({}) with the Rust client", inst.name, inst.mc_version), LogLevel::Info);
    progress_in(app, &id, LaunchPhase::Verifying, 0.0, "Signing in", "rust-account");
    let (account, _) = fresh_account(core).await?;
    let creds = launcher_core::rust_client::launch::Credentials {
        username: account.name.clone(),
        uuid: account.uuid.clone(),
        access_token: account.access_token.clone(),
        auth_server: account.api_root.clone(),
    };
    events::emit_log(app, format!("[launcher] Signed in as {} (Litoral account)", account.name), LogLevel::Info);

    // Download the client first if it is not on disk (it checks its own hash; nothing runs unverified).
    progress_in(app, &id, LaunchPhase::Verifying, 0.0, "Verifying the Rust client", "rust-client");
    let (ptx, prx) = mpsc::unbounded_channel::<Progress>();
    let forward = tauri::async_runtime::spawn(forward_rust_progress(app.clone(), Some(id.clone()), client.clone(), prx));
    let installed = controlled_core(app).rust_install(&client, Some(ptx)).await;
    if tokio::time::timeout(Duration::from_secs(2), forward).await.is_err() {
        tracing::warn!("progress forwarder did not finish in time");
    }
    installed.map_err(err)?;

    // The game resources are downloaded before any window opens, with their own progress, so a first
    // start is a progress bar and not a window that hangs.
    if launcher_core::rust_client::first_start(core.paths(), &client) {
        events::emit_log(app, "[launcher] First start: downloading the game resources from Mojang. This can take a few minutes.", LogLevel::Info);
    }
    progress_in(app, &id, LaunchPhase::Downloading, 0.0, "Preparing the game resources", "rust-first-start");
    let (atx, arx) = mpsc::unbounded_channel::<Progress>();
    let aforward = tauri::async_runtime::spawn(forward_rust_progress(app.clone(), Some(id.clone()), client.clone(), arx));
    let prepared = controlled_core(app).rust_prepare(&id, Some(atx)).await;
    if tokio::time::timeout(Duration::from_secs(2), aforward).await.is_err() {
        tracing::warn!("progress forwarder did not finish in time");
    }
    if let Err(e) = prepared {
        events::emit_log(app, format!("[launcher] {e}"), LogLevel::Error);
        return Err(err(e));
    }
    progress_in(app, &id, LaunchPhase::Launching, 1.0, "Starting the Rust client", "rust-start");
    let (ltx, lrx) = mpsc::unbounded_channel::<LogLine>();
    let pump = tauri::async_runtime::spawn(pump_logs(app.clone(), lrx));
    let rust = core.rust_launch(&id, creds, server.as_deref(), ltx).await.map_err(err)?;
    let game = rust.game();
    tracing::info!(pid = game.pid(), "rust client spawned");
    *lock(&app.state::<AppState>().game) = Some(game.clone());
    if app.state::<AppState>().killed.load(Ordering::SeqCst) {
        let _ = game.kill();
    }
    progress_in(app, &id, LaunchPhase::Running, 1.0, "Running", "rust-start");

    let finished = rust.finish().await.map_err(err);
    let _ = tokio::time::timeout(Duration::from_secs(3), pump).await;
    let (exit, issue) = finished?;
    tracing::info!(code = ?exit.code, secs = exit.playtime_secs, "rust client exited");
    let killed = app.state::<AppState>().killed.load(Ordering::SeqCst);
    if let Some(issue) = issue.filter(|_| !killed) {
        let facts = issue.detail.as_deref().map(|d| format!(" ({d})")).unwrap_or_default();
        events::emit_log(app, format!("[launcher] {}: {}{facts}", issue.code, issue.message), LogLevel::Error);
        *lock(&app.state::<AppState>().exit_reason) = Some(issue.code.to_string());
        *lock(&app.state::<AppState>().exit_detail) = issue.detail.clone();
    }
    Ok(exit.code)
}

/// Streams the progress of a Rust client install as `rust-install-progress` (and as `launch-progress`
/// while it is part of a launch).
pub(crate) async fn forward_rust_progress(
    app: AppHandle,
    launching: Option<String>,
    client: String,
    mut rx: mpsc::UnboundedReceiver<Progress>,
) {
    let mut best = 0.0f32;
    while let Some(p) = rx.recv().await {
        let frac = if p.bytes_total > 0 { (p.bytes_done as f32 / p.bytes_total as f32).clamp(0.0, 1.0) } else { 1.0 };
        if p.stage == "assets" {
            // Game resources, downloaded by the client itself before its window: only part of a launch.
            if let Some(id) = &launching {
                best = best.max(frac);
                let status = p.message.clone().unwrap_or_default();
                let text = format!("Downloading game resources ({}%) {status}", (frac * 100.0).round() as u32);
                progress_in(&app, id, LaunchPhase::Downloading, best, text.trim().to_string(), "rust-first-start");
            }
            continue;
        }
        let (lo, hi, label) = match p.stage.as_str() {
            "download" => (0.0, 0.85, "Downloading the Rust client"),
            "verify" => (0.85, 0.9, "Verifying the Rust client"),
            "extract" => (0.9, 0.99, "Unpacking the Rust client"),
            _ => (1.0, 1.0, "Rust client ready"),
        };
        best = best.max(lo + (hi - lo) * frac);
        let message = label.to_string();
        if let Some(id) = &launching {
            progress_in(&app, id, LaunchPhase::Downloading, best, message.clone(), &format!("rust-{}", p.stage));
        }
        let _ = app.emit(
            "rust-install-progress",
            &crate::model::RustInstallProgress {
                client: client.clone(),
                phase: p.stage.clone(),
                received: p.bytes_done,
                total: p.bytes_total,
                progress: best,
                message,
            },
        );
    }
}

/// Turns the chosen account into a launch session. For a Litoral account this refreshes the tokens
/// if needed and makes sure authlib-injector is on disk; any failure stops the launch with a clear message.
async fn resolve_session(app: &AppHandle, core: &LauncherCore, id: &str, who: Who) -> Result<Session, String> {
    match who {
        Who::Offline(name) => OfflineAuth::new(name).map_err(err)?.authenticate().await.map_err(err),
        Who::Litoral => {
            progress(app, id, LaunchPhase::Verifying, 0.0, "Signing in");
            let (account, http) = fresh_account(core).await?;
            let (metadata, _) = yggdrasil::fetch_metadata(&http, &account.api_root).await.map_err(err)?;
            let jar = yggdrasil::ensure_injector(core.paths(), &http, yggdrasil::INJECTOR_SOURCES).await.map_err(err)?;
            events::emit_log(app, format!("[launcher] Signed in as {} (Litoral account)", account.name), LogLevel::Info);
            Ok(yggdrasil::session_for(&account, jar, &metadata))
        }
    }
}

/// Mod catalog access for players without a CurseForge key: while signed in to a Litoral server, catalog
/// calls go through that server (`/cf/v1`) with the account token. Signed out, only the player's own key is used.
pub async fn sync_catalog(app: &AppHandle) {
    let core = core(app);
    let store = yggdrasil::AccountStore::new(core.paths());
    let proxy = match store.load().await {
        Ok(Some(mut account)) => match yggdrasil::http_client() {
            Ok(http) => match yggdrasil::ensure_valid(&http, &mut account).await {
                Ok(changed) => {
                    if changed {
                        let _ = store.save(&account).await;
                    }
                    catalog_proxy(&account)
                }
                Err(e) => {
                    tracing::debug!("catalog proxy not available: {e}");
                    None
                }
            },
            Err(_) => None,
        },
        _ => None,
    };
    if let Err(e) = core.cf_use_proxy(proxy) {
        tracing::debug!("catalog proxy rejected: {e}");
    }
}

/// Only Litoral's own server layout (`<origin>/yggdrasil/`) has a catalog proxy next to it.
fn catalog_proxy(account: &yggdrasil::Account) -> Option<(String, String)> {
    let origin = account.api_root.trim_end_matches('/').strip_suffix("/yggdrasil")?;
    Some((format!("{origin}/cf/v1"), account.access_token.clone()))
}

static LAST_CATALOG_SYNC: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// Re-checks the account at most every 20 minutes, so a catalog call never uses a stale token.
pub(crate) async fn ensure_catalog(app: &AppHandle) {
    {
        let mut last = LAST_CATALOG_SYNC.lock().unwrap_or_else(|e| e.into_inner());
        if last.is_some_and(|t| t.elapsed() < Duration::from_secs(20 * 60)) {
            return;
        }
        *last = Some(std::time::Instant::now());
    }
    sync_catalog(app).await;
}

/// What anyone may read from an account server: its status and its news. No session is sent.
pub async fn litoral_public(app: &AppHandle, server: String, what: String) -> Result<serde_json::Value, String> {
    let path = match what.as_str() {
        "status" => "/v1/status",
        "news" => "/v1/news",
        _ => return Err("invalid: unknown page".into()),
    };
    let base = match friends_account(app).await? {
        Some(a) => a.api_root.trim_end_matches('/').trim_end_matches("/yggdrasil").to_string(),
        None => server.trim().trim_end_matches('/').to_string(),
    };
    if !base.starts_with("https://") {
        return Err("invalid: the account server must use https".into());
    }
    let http = yggdrasil::http_client().map_err(err)?;
    let answer = http.get(format!("{base}{path}")).send().await.and_then(|r| r.error_for_status()).map_err(|e| format!("auth_server: could not reach the server: {e}"))?;
    answer.json().await.map_err(|_| "auth_server: the server sent an invalid answer".to_string())
}

pub async fn litoral_status(app: &AppHandle) -> Result<Option<LitoralAccount>, String> {
    let core = core(app);
    let account = yggdrasil::AccountStore::new(core.paths()).load().await.map_err(err)?;
    Ok(account.map(|a| to_litoral(&a)))
}

fn to_litoral(a: &yggdrasil::Account) -> LitoralAccount {
    let server = yggdrasil::host_of(&a.api_root);
    LitoralAccount { name: a.name.clone(), uuid: a.uuid.clone(), server }
}

/// The signed-in account's skin as a PNG data URL, or None (no account, no skin, or the server is unreachable).
pub async fn litoral_skin(app: &AppHandle) -> Result<Option<String>, String> {
    use base64::Engine;
    let core = core(app);
    let Some(account) = yggdrasil::AccountStore::new(core.paths()).load().await.map_err(err)? else {
        return Ok(None);
    };
    let http = crate::chat::http()?;
    let png = yggdrasil::fetch_skin(&http, &account).await.map_err(err)?;
    Ok(png.map(|b| format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(b))))
}

/// The signed-in account, for the friends calls. `None` when nobody is signed in with a Litoral account.
pub(crate) async fn friends_account(app: &AppHandle) -> Result<Option<yggdrasil::Account>, String> {
    yggdrasil::AccountStore::new(core(app).paths()).load().await.map_err(err)
}

pub(crate) fn need_account() -> String {
    err(launcher_core::Error::auth("auth_session_expired", "sign in with your Litoral account first"))
}

pub async fn friends_list(app: &AppHandle) -> Result<Option<launcher_core::friends::FriendsState>, String> {
    let Some(a) = friends_account(app).await? else { return Ok(None) };
    let http = yggdrasil::http_client().map_err(err)?;
    launcher_core::friends::list(&http, &a).await.map(Some).map_err(err)
}

pub async fn friends_request(app: &AppHandle, username: String) -> Result<String, String> {
    let a = friends_account(app).await?.ok_or_else(need_account)?;
    let http = yggdrasil::http_client().map_err(err)?;
    launcher_core::friends::request(&http, &a, &username).await.map_err(err)
}

pub async fn friends_respond(app: &AppHandle, id: i64, accept: bool) -> Result<(), String> {
    let a = friends_account(app).await?.ok_or_else(need_account)?;
    let http = yggdrasil::http_client().map_err(err)?;
    launcher_core::friends::respond(&http, &a, id, accept).await.map_err(err)
}

pub async fn friends_remove(app: &AppHandle, username: String) -> Result<(), String> {
    let a = friends_account(app).await?.ok_or_else(need_account)?;
    let http = yggdrasil::http_client().map_err(err)?;
    launcher_core::friends::remove(&http, &a, &username).await.map_err(err)
}

/// "Jugando <instance>", within the 40 characters the server accepts (counted as JavaScript does).
fn activity_label(name: &str) -> String {
    let mut used = 0;
    format!("Jugando {name}").chars().take_while(|c| {
        used += c.len_utf16();
        used <= 40
    }).collect()
}

/// What the running game is, if there is one.
async fn playing(app: &AppHandle) -> Option<String> {
    let id = lock(&app.state::<AppState>().running).clone()?;
    core(app).get_instance(&id).await.ok().map(|i| activity_label(&i.name))
}

/// Tells friends we are here. It runs in the app itself because the window may be closed (minimized,
/// tray, low power) or throttled by Windows, and friends would see the player as offline.
pub async fn presence_heartbeat(app: AppHandle) {
    // What was last told: the game being played and the address being offered.
    let mut tick = tokio::time::interval(Duration::from_secs(20));
    type Told = (Option<String>, Option<String>);
    let mut last: Option<(Told, tokio::time::Instant)> = None;
    loop {
        tick.tick().await;
        let now = (playing(&app).await, crate::hosting_offer::current(&app).await.map(|j| j.address));
        // Without a window nobody else pings, so the player would drop off the friends' lists.
        let alone = app.get_webview_window(crate::events::MAIN).is_none();
        let active = now.0.is_some() || now.1.is_some() || alone;
        let due = presence_due(last.as_ref().map(|(sent, at)| (*sent != now, at.elapsed())), active);
        if due && friends_presence(&app, "online".into(), None).await.is_ok() {
            last = Some((now, tokio::time::Instant::now()));
        }
    }
}

/// Sent at once when a game or a hosting starts or ends, then every minute while there is a reason.
/// `last` is whether what was told has changed since, and how long ago it was told.
fn presence_due(last: Option<(bool, Duration)>, active: bool) -> bool {
    match last {
        None => active,
        Some((changed, ago)) => changed || (active && ago >= Duration::from_secs(60)),
    }
}

/// Quietly does nothing without a Litoral account, so the UI can ping on a timer.
pub async fn friends_presence(app: &AppHandle, status: String, activity: Option<String>) -> Result<(), String> {
    let Some(a) = friends_account(app).await? else { return Ok(()) };
    let activity = playing(app).await.or(activity);
    let join = crate::hosting_offer::current(app).await;
    let http = yggdrasil::http_client().map_err(err)?;
    launcher_core::friends::set_presence(&http, &a, &status, activity.as_deref(), join.as_ref()).await.map_err(err)
}

/// A friend's hosting next to what this PC has for it.
pub async fn friend_join_check(app: &AppHandle, username: String) -> Result<crate::model::JoinCheck, String> {
    let a = friends_account(app).await?.ok_or_else(need_account)?;
    let http = yggdrasil::http_client().map_err(err)?;
    let info = launcher_core::friends::join_info(&http, &a, &username).await.map_err(err)?;
    let core = core(app);
    // An unreachable version list is no reason to refuse: installing will say what is wrong.
    let known = core.list_versions().await.map_or(true, |v| v.iter().any(|v| v.id == info.manifest.mc_version));
    let supported = known && info.manifest.loader.parse::<launcher_core::Loader>().is_ok();
    let candidate = if supported { core.join_candidate(&info.manifest).await.map_err(err)? } else { None };
    Ok(crate::model::JoinCheck { address: info.address, manifest: info.manifest, supported, candidate })
}

/// The address a friend is offering right now.
pub async fn friend_join_address(app: &AppHandle, username: String) -> Result<String, String> {
    let a = friends_account(app).await?.ok_or_else(need_account)?;
    let http = yggdrasil::http_client().map_err(err)?;
    launcher_core::friends::join_info(&http, &a, &username).await.map(|i| i.address).map_err(err)
}

/// Gets an instance ready for a friend's game: adds what an existing one lacks, or makes a new one.
pub async fn friend_join_prepare(app: &AppHandle, manifest: launcher_core::join::JoinManifest, instance_id: Option<String>) -> Result<crate::model::JoinPrepared, String> {
    ensure_catalog(app).await;
    let target = instance_id.clone();
    let r = with_install_progress(app, instance_id, false, |c, tx| async move {
        match target {
            Some(id) => c.join_apply(&id, &manifest, Some(tx)).await,
            None => c.join_install(&manifest, Some(tx)).await,
        }
    })
    .await?;
    emit_done(app, Some(r.instance_id.clone()), "Instance ready");
    Ok(crate::model::JoinPrepared {
        instance_id: r.instance_id,
        installed: r.installed,
        blocked_files: r.blocked_files.into_iter().map(cf_blocked).collect(),
        failed_files: r.failed_files.into_iter().map(cf_failed).collect(),
        unavailable: r.unavailable,
    })
}

pub async fn litoral_login(app: &AppHandle, server: String, username: String, password: String) -> Result<LitoralAccount, String> {
    let core = core(app);
    let http = yggdrasil::http_client().map_err(err)?;
    let root = yggdrasil::resolve_api_root(&http, &server).await.map_err(err)?;
    // Proves the address is an authentication server before a password is sent to it.
    yggdrasil::fetch_metadata(&http, &root).await.map_err(err)?;
    let account = yggdrasil::login(&http, &root, &username, &password).await.map_err(err)?;
    yggdrasil::AccountStore::new(core.paths()).save(&account).await.map_err(err)?;
    sync_catalog(app).await;
    Ok(to_litoral(&account))
}

pub async fn litoral_logout(app: &AppHandle) -> Result<(), String> {
    let core = core(app);
    let store = yggdrasil::AccountStore::new(core.paths());
    if let Some(account) = store.load().await.map_err(err)? {
        if let Ok(http) = yggdrasil::http_client() {
            yggdrasil::revoke(&http, &account).await;
        }
    }
    let cleared = store.clear().await.map_err(err);
    let _ = core.cf_use_proxy(None);
    cleared
}

/// Maps core stage progress onto a single monotonic 0..1 bar.
async fn forward_progress(app: AppHandle, id: String, mut rx: mpsc::UnboundedReceiver<Progress>) {
    let mut best = 0.0f32;
    while let Some(p) = rx.recv().await {
        let frac = if p.bytes_total > 0 {
            p.bytes_done as f32 / p.bytes_total as f32
        } else if p.files_total > 0 {
            p.files_done as f32 / p.files_total as f32
        } else {
            1.0
        }
        .clamp(0.0, 1.0);
        let (lo, hi, label) = match p.stage.as_str() {
            "loader" => (0.0, 0.05, "loader"),
            "libraries" => (0.05, 0.35, "libraries"),
            "assets" => (0.35, 0.85, "assets"),
            "java" => (0.85, 1.0, "Java runtime"),
            _ => (0.0, 1.0, "files"),
        };
        best = best.max(lo + (hi - lo) * frac);
        let message = if let Some(m) = &p.message {
            m.clone()
        } else if p.files_total == 0 {
            format!("Verifying {label}")
        } else {
            format!("Downloading {label} {}/{}", p.files_done, p.files_total)
        };
        progress_in(&app, &id, LaunchPhase::Downloading, best, message, &p.stage);
    }
}

fn classify(l: &LogLine) -> LogLevel {
    let up = l.line.to_ascii_uppercase();
    if up.contains("/ERROR]") || up.contains("[ERROR]") || up.contains("EXCEPTION") || up.contains("FATAL") {
        LogLevel::Error
    } else if up.contains("/WARN]") || up.contains("[WARN]") {
        LogLevel::Warn
    } else if l.stream == LogStream::Stderr {
        LogLevel::Warn
    } else {
        LogLevel::Info
    }
}

/// Batches game output: every line is kept in the replay buffer, but at most
/// `LIVE_LINES_PER_FLUSH` per 50 ms window reach the webview.
async fn pump_logs(app: AppHandle, mut rx: mpsc::UnboundedReceiver<LogLine>) {
    let mut tick = tokio::time::interval(LOG_FLUSH);
    tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut batch: Vec<LogLine> = Vec::new();
    loop {
        tokio::select! {
            line = rx.recv() => match line {
                Some(l) => {
                    watch_lan(&app, &l);
                    batch.push(l);
                }
                None => {
                    flush(&app, &mut batch);
                    set_lan_port(&app, None);
                    break;
                }
            },
            _ = tick.tick() => flush(&app, &mut batch),
        }
    }
}

fn watch_lan(app: &AppHandle, line: &LogLine) {
    use launcher_core::lan::{scan_line, LanEvent};
    match scan_line(&line.line) {
        Some(LanEvent::Opened(port)) => set_lan_port(app, Some(port)),
        Some(LanEvent::Closed) => set_lan_port(app, None),
        None => {}
    }
}

/// Remembers the port for a window opened later and tells the one that is open.
fn set_lan_port(app: &AppHandle, port: Option<u16>) {
    let state = app.state::<AppState>();
    let changed = std::mem::replace(&mut *lock(&state.lan_port), port) != port;
    if changed {
        if let Err(e) = app.emit("lan-port", &port) {
            tracing::debug!("could not tell the window about the LAN port: {e}");
        }
    }
}

pub fn lan_port(app: &AppHandle) -> Option<u16> {
    *lock(&app.state::<AppState>().lan_port)
}

fn flush(app: &AppHandle, batch: &mut Vec<LogLine>) {
    if batch.is_empty() {
        return;
    }
    let skipped = batch.len().saturating_sub(LIVE_LINES_PER_FLUSH);
    for (n, l) in batch.drain(..).enumerate() {
        let entry = GameLog { level: classify(&l), line: l.line, ts: l.ts_ms };
        events::store_log(app, &entry);
        if n < LIVE_LINES_PER_FLUSH {
            events::emit_stored_log(app, &entry);
        }
    }
    if skipped > 0 {
        events::emit_log(app, format!("[launcher] {skipped} log lines skipped in the live view"), LogLevel::Warn);
    }
}

pub async fn kill(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    state.killed.store(true, Ordering::SeqCst);
    let game = lock(&state.game).clone();
    if let Some(game) = game {
        // The supervisor reports the exit; `run` then emits game-exit with code null.
        events::emit_log(app, "[launcher] Stopping game", LogLevel::Warn);
        return game.kill().map_err(err);
    }
    // Still preparing: no process yet, cancel the task and report the exit ourselves.
    let id = lock(&state.running).clone();
    if let Some(task) = lock(&state.task).take() {
        task.abort();
    }
    if let Some(id) = id {
        events::emit_log(app, "[launcher] Launch cancelled", LogLevel::Warn);
        events::emit_exit(app, id, None, None, None);
    }
    Ok(())
}

/// Stops the game and waits (at most `limit`) until its process is gone. `kill` only hands the order to the
/// supervisor; a caller that then exits the launcher would leave a `javaw` alive with nobody to close it.
pub async fn kill_and_wait(app: &AppHandle, limit: Duration) {
    let game = lock(&app.state::<AppState>().game).clone();
    let _ = kill(app).await;
    if let Some(game) = game {
        if tokio::time::timeout(limit, game.wait()).await.is_err() {
            tracing::warn!("the game did not exit within {limit:?}");
        }
    }
}

// ---------------------------------------------------------------------------
// CurseForge (Fase 5)
// ---------------------------------------------------------------------------

fn cf_project(p: launcher_core::CfProject) -> CfProject {
    CfProject {
        id: p.id,
        name: p.name,
        slug: p.slug,
        summary: p.summary,
        logo_url: p.logo_url,
        download_count: p.download_count,
        author: p.author,
        website_url: p.website_url,
        categories: p.categories,
        class_id: p.class_id,
        allow_mod_distribution: p.allow_mod_distribution,
    }
}

fn cf_file(f: launcher_core::CfFile) -> CfFile {
    CfFile {
        id: f.id,
        project_id: f.project_id,
        display_name: f.display_name,
        file_name: f.file_name,
        release_type: f.release_type,
        game_versions: f.game_versions,
        downloadable: f.download_url.is_some(),
        date: f.date,
        dependencies: f
            .dependencies
            .into_iter()
            .map(|d| CfDependency { project_id: d.project_id, relation: d.relation })
            .collect(),
        file_length: f.file_length,
    }
}

fn cf_installed(m: launcher_core::InstalledMod) -> InstalledMod {
    InstalledMod {
        project_id: m.project_id,
        file_id: m.file_id,
        file_name: m.file_name,
        project_name: m.project_name,
        auto_dependency: m.auto_dependency,
        folder: m.folder,
    }
}

fn cf_blocked(b: launcher_core::BlockedFile) -> BlockedFile {
    BlockedFile {
        project_id: b.project_id,
        file_id: b.file_id,
        name: b.name,
        file_name: b.file_name,
        website_url: b.website_url,
        folder: b.folder,
    }
}

fn cf_failed(f: launcher_core::FailedFile) -> FailedFile {
    FailedFile { project_id: f.project_id, file_id: f.file_id, name: f.name, reason: f.reason }
}

fn core_loader_opt(l: Option<Loader>) -> Option<launcher_core::Loader> {
    l.filter(|l| *l != Loader::Vanilla).map(loader_to_core)
}

pub async fn cf_set_key(app: &AppHandle, key: &str) -> Result<(), String> {
    core(app).cf_set_key(key).await.map_err(err)
}

/// Whether a key is available. The key itself never crosses the IPC boundary.
pub async fn cf_key_status(app: &AppHandle) -> bool {
    ensure_catalog(app).await;
    core(app).cf_has_key()
}

pub async fn cf_search(
    app: &AppHandle,
    kind: CfKind,
    query: &str,
    mc_version: Option<&str>,
    loader: Option<Loader>,
    sort: CfSort,
    page: u32,
) -> Result<CfSearchResult, String> {
    ensure_catalog(app).await;
    let kind = match kind {
        CfKind::Mods => launcher_core::CfKind::Mods,
        CfKind::Modpacks => launcher_core::CfKind::Modpacks,
        CfKind::ResourcePacks => launcher_core::CfKind::ResourcePacks,
        CfKind::Shaders => launcher_core::CfKind::Shaders,
    };
    let sort = match sort {
        CfSort::Featured => launcher_core::CfSort::Featured,
        CfSort::Popularity => launcher_core::CfSort::Popularity,
        CfSort::Updated => launcher_core::CfSort::Updated,
        CfSort::Name => launcher_core::CfSort::Name,
        CfSort::Downloads => launcher_core::CfSort::Downloads,
    };
    let r = core(app)
        .cf_search(kind, query, mc_version, core_loader_opt(loader), sort, page)
        .await
        .map_err(err)?;
    Ok(CfSearchResult { total: r.total, projects: r.projects.into_iter().map(cf_project).collect() })
}

pub async fn cf_list_files(
    app: &AppHandle,
    project_id: u32,
    mc_version: Option<&str>,
    loader: Option<Loader>,
) -> Result<Vec<CfFile>, String> {
    ensure_catalog(app).await;
    let files = core(app)
        .cf_list_files(project_id, mc_version, core_loader_opt(loader))
        .await
        .map_err(err)?;
    Ok(files.into_iter().map(cf_file).collect())
}

pub async fn cf_list_installed_mods(app: &AppHandle, instance_id: &str) -> Result<Vec<InstalledMod>, String> {
    let l = core(app).cf_list_installed_mods(instance_id).await.map_err(err)?;
    Ok(l.into_iter().map(cf_installed).collect())
}

pub async fn cf_remove_mod(app: &AppHandle, instance_id: &str, project_id: u32) -> Result<(), String> {
    core(app).cf_remove_mod(instance_id, project_id).await.map(|_| ()).map_err(err)
}

/// Streams core install progress as `install-progress`. `instance` (message = new id)
/// binds the instance id; ranges per stage keep one monotonic 0..1 bar.
async fn forward_install(
    app: AppHandle,
    mut instance_id: Option<String>,
    pack: bool,
    mut rx: mpsc::UnboundedReceiver<Progress>,
) {
    let mut best = 0.0f32;
    while let Some(p) = rx.recv().await {
        if p.stage == "instance" {
            instance_id = p.message;
            continue;
        }
        let frac = if p.bytes_total > 0 {
            p.bytes_done as f32 / p.bytes_total as f32
        } else if p.files_total > 0 {
            p.files_done as f32 / p.files_total as f32
        } else {
            0.0
        }
        .clamp(0.0, 1.0);
        let (lo, hi, label) = match (p.stage.as_str(), pack) {
            ("pack", _) => (0.0, 0.05, "modpack"),
            ("mods", true) => (0.05, 0.95, "mods"),
            ("mods" | "join", false) => (0.0, 1.0, "mods"),
            ("overrides", _) => (0.95, 1.0, "pack files"),
            _ => (0.0, 1.0, "files"),
        };
        best = best.max(lo + (hi - lo) * frac);
        let message = match &p.message {
            Some(m) => m.clone(),
            None if p.stage == "import" => format!("Copying files {}/{}", p.files_done, p.files_total),
            None if p.files_total == 0 => format!("Verifying {label}"),
            None => format!("Downloading {label} {}/{}", p.files_done, p.files_total),
        };
        events::emit_install_progress(
            &app,
            InstallProgress { instance_id: instance_id.clone(), stage: p.stage, progress: best, message },
        );
    }
}

async fn with_install_progress<T, F, Fut>(
    app: &AppHandle,
    instance_id: Option<String>,
    pack: bool,
    run: F,
) -> Result<T, String>
where
    F: FnOnce(LauncherCore, mpsc::UnboundedSender<Progress>) -> Fut,
    Fut: std::future::Future<Output = launcher_core::Result<T>>,
{
    let (tx, rx) = mpsc::unbounded_channel::<Progress>();
    let fwd = tauri::async_runtime::spawn(forward_install(app.clone(), instance_id.clone(), pack, rx));
    let res = run(controlled_core(app), tx).await;
    if tokio::time::timeout(Duration::from_secs(2), fwd).await.is_err() {
        tracing::warn!("install progress forwarder did not finish in time");
    }
    if let Err(e) = res.as_ref() {
        if !matches!(e, launcher_core::Error::Cancelled) {
            log_install_error(app, instance_id.as_deref(), &e.to_string());
        }
    }
    res.map_err(err)
}

/// A core whose downloads obey the pause and cancel buttons until the next install starts.
pub(crate) fn controlled_core(app: &AppHandle) -> LauncherCore {
    let control = launcher_core::Control::default();
    *lock(&app.state::<AppState>().install) = control.clone();
    core(app).with_control(control)
}

pub fn install_cancel(app: &AppHandle) {
    lock(&app.state::<AppState>().install).cancel();
}

pub fn install_pause(app: &AppHandle, paused: bool) {
    let state = app.state::<AppState>();
    let control = lock(&state.install);
    if paused {
        control.pause();
    } else {
        control.resume();
    }
}

/// Keeps what made an install fail in `<data>/logs/install.log`, so it can still be read later.
fn log_install_error(app: &AppHandle, instance_id: Option<&str>, message: &str) {
    use std::io::Write;
    let dir = core(app).paths().root().join("logs");
    let line = format!("{} [{}] {message}\n", events::now_ms(), instance_id.unwrap_or("new pack"));
    let written = std::fs::create_dir_all(&dir)
        .and_then(|()| std::fs::OpenOptions::new().create(true).append(true).open(dir.join("install.log")))
        .and_then(|mut f| f.write_all(line.as_bytes()));
    if let Err(e) = written {
        tracing::warn!("could not write install.log: {e}");
    }
}

fn emit_done(app: &AppHandle, instance_id: Option<String>, message: &str) {
    events::emit_install_progress(
        app,
        InstallProgress { instance_id, stage: "done".into(), progress: 1.0, message: message.into() },
    );
}

pub async fn cf_install_mod(
    app: &AppHandle,
    instance_id: &str,
    project_id: u32,
    file_id: Option<u32>,
) -> Result<ModInstallResult, String> {
    ensure_catalog(app).await;
    let id = instance_id.to_string();
    let r = with_install_progress(app, Some(id.clone()), false, |c, tx| async move {
        c.cf_install_mod(&id, project_id, file_id, Some(tx)).await
    })
    .await?;
    emit_done(app, Some(instance_id.to_string()), "Mod installed");
    Ok(ModInstallResult {
        installed: r.installed.into_iter().map(cf_installed).collect(),
        blocked_files: r.blocked_files.into_iter().map(cf_blocked).collect(),
        failed_files: r.failed_files.into_iter().map(cf_failed).collect(),
        unresolved_dependencies: r.unresolved_dependencies,
    })
}

pub async fn cf_check_mod_updates(app: &AppHandle, instance_id: &str) -> Result<Vec<ModUpdate>, String> {
    ensure_catalog(app).await;
    let l = core(app).cf_check_mod_updates(instance_id).await.map_err(err)?;
    Ok(l.into_iter()
        .map(|u| ModUpdate {
            project_id: u.project_id,
            project_name: u.project_name,
            folder: u.folder,
            current_file_id: u.current_file_id,
            current_file_name: u.current_file_name,
            new_file_id: u.new_file_id,
            new_file_name: u.new_file_name,
            new_display_name: u.new_display_name,
            new_release_type: format!("{:?}", u.new_release_type).to_lowercase(),
            new_date: u.new_date,
        })
        .collect())
}

/// Progress of a mod update run: the core says "i/n name" (stage `update`) and then reports each
/// download as `mods`; the bar covers the slice (i-1)/n .. i/n of the whole run.
async fn forward_update(app: AppHandle, instance_id: String, mut rx: mpsc::UnboundedReceiver<Progress>) {
    let (mut i, mut n) = (1u32, 1u32);
    let mut label = String::new();
    let mut best = 0.0f32;
    while let Some(p) = rx.recv().await {
        if p.stage == "update" {
            let m = p.message.unwrap_or_default();
            if let Some((cnt, name)) = m.split_once(' ') {
                if let Some((a, b)) = cnt.split_once('/') {
                    i = a.parse().unwrap_or(i).max(1);
                    n = b.parse().unwrap_or(n).max(1);
                }
                label = name.to_string();
            }
        }
        let frac = if p.stage == "update" {
            0.0
        } else if p.bytes_total > 0 {
            (p.bytes_done as f32 / p.bytes_total as f32).clamp(0.0, 1.0)
        } else if p.files_total > 0 {
            (p.files_done as f32 / p.files_total as f32).clamp(0.0, 1.0)
        } else {
            0.0
        };
        best = best.max(((i - 1) as f32 + frac) / n as f32);
        events::emit_install_progress(
            &app,
            InstallProgress {
                instance_id: Some(instance_id.clone()),
                stage: "update".into(),
                progress: best.min(0.99),
                message: format!("{i}/{n} {label}"),
            },
        );
    }
}

pub async fn cf_update_mods(
    app: &AppHandle,
    instance_id: &str,
    project_ids: Option<Vec<u32>>,
) -> Result<ModUpdateResult, String> {
    ensure_catalog(app).await;
    let c = controlled_core(app);
    let id = instance_id.to_string();
    let (tx, rx) = mpsc::unbounded_channel::<Progress>();
    let fwd = tauri::async_runtime::spawn(forward_update(app.clone(), id.clone(), rx));
    let res = c.cf_update_mods(&id, project_ids, Some(tx)).await;
    if tokio::time::timeout(Duration::from_secs(2), fwd).await.is_err() {
        tracing::warn!("update progress forwarder did not finish in time");
    }
    let r = res.map_err(err)?;
    emit_done(app, Some(instance_id.to_string()), "Updated");
    Ok(ModUpdateResult {
        outcomes: r
            .outcomes
            .into_iter()
            .map(|o| ModUpdateOutcome { project_id: o.project_id, project_name: o.project_name, updated: o.updated, reason: o.reason })
            .collect(),
        backup_id: r.backup_id,
        blocked_files: r.blocked_files.into_iter().map(cf_blocked).collect(),
    })
}

pub async fn cf_list_mod_backups(app: &AppHandle, instance_id: &str) -> Result<Vec<launcher_core::ModBackupInfo>, String> {
    core(app).cf_list_mod_backups(instance_id).await.map_err(err)
}

pub async fn cf_restore_mod_backup(app: &AppHandle, instance_id: &str, backup_id: &str) -> Result<u32, String> {
    core(app).cf_restore_mod_backup(instance_id, backup_id).await.map_err(err)
}

pub async fn mr_update_all(app: &AppHandle, instance_id: &str) -> Result<launcher_core::MrUpdateResult, String> {
    let c = controlled_core(app);
    let id = instance_id.to_string();
    let (tx, rx) = mpsc::unbounded_channel::<Progress>();
    let fwd = tauri::async_runtime::spawn(forward_update(app.clone(), id.clone(), rx));
    let res = c.mr_update_all(&id, Some(tx)).await;
    if tokio::time::timeout(Duration::from_secs(2), fwd).await.is_err() {
        tracing::warn!("update progress forwarder did not finish in time");
    }
    let r = res.map_err(err)?;
    emit_done(app, Some(instance_id.to_string()), "Updated");
    Ok(r)
}

pub async fn mod_orphans(app: &AppHandle, instance_id: &str) -> Result<Vec<launcher_core::Orphan>, String> {
    ensure_catalog(app).await;
    core(app).mod_orphans(instance_id).await.map_err(err)
}

pub async fn pack_status(app: &AppHandle, instance_id: &str) -> Result<Option<launcher_core::PackStatus>, String> {
    ensure_catalog(app).await;
    core(app).pack_status(instance_id).await.map_err(err)
}

pub async fn pack_update(app: &AppHandle, instance_id: &str, version_id: String) -> Result<launcher_core::PackUpdateResult, String> {
    ensure_catalog(app).await;
    let id = instance_id.to_string();
    let r = with_install_progress(app, Some(id.clone()), false, |c, tx| async move { c.pack_update(&id, &version_id, Some(tx)).await }).await?;
    emit_done(app, Some(instance_id.to_string()), "Modpack updated");
    Ok(r)
}

fn modpack_result(r: launcher_core::ModpackInstallResult) -> ModpackInstallResult {
    ModpackInstallResult {
        instance: to_model(&r.instance),
        pack_name: r.pack_name,
        pack_version: r.pack_version,
        installed: r.installed,
        total: r.total,
        blocked_files: r.blocked_files.into_iter().map(cf_blocked).collect(),
        failed_files: r.failed_files.into_iter().map(cf_failed).collect(),
        dropped_jvm_args: Vec::new(),
    }
}

pub async fn cf_install_modpack(
    app: &AppHandle,
    project_id: u32,
    file_id: Option<u32>,
    name: Option<String>,
) -> Result<ModpackInstallResult, String> {
    ensure_catalog(app).await;
    let r = with_install_progress(app, None, true, |c, tx| async move {
        c.cf_install_modpack(project_id, file_id, name.as_deref(), Some(tx)).await
    })
    .await?;
    emit_done(app, Some(r.instance.id.clone()), "Modpack installed");
    Ok(modpack_result(r))
}

pub async fn import_mrpack(app: &AppHandle, path: String, name: Option<String>) -> Result<ModpackInstallResult, String> {
    // A `.litoralpack` (exported by this launcher) or a Modrinth `.mrpack`.
    if path.to_ascii_lowercase().ends_with(".litoralpack") {
        let r = with_install_progress(app, None, false, |c, tx| async move {
            c.import_instance(std::path::Path::new(&path), name.as_deref(), Some(tx)).await
        })
        .await?;
        emit_done(app, Some(r.instance.id.clone()), "Instance imported");
        return Ok(ModpackInstallResult {
            pack_name: r.instance.name.clone(),
            pack_version: String::new(),
            installed: r.files,
            total: r.files,
            instance: to_model(&r.instance),
            blocked_files: vec![],
            failed_files: vec![],
            dropped_jvm_args: r.dropped_jvm_args,
        });
    }
    let r = with_install_progress(app, None, true, |c, tx| async move {
        c.install_mrpack(std::path::Path::new(&path), name.as_deref(), Some(tx)).await
    })
    .await?;
    emit_done(app, Some(r.instance.id.clone()), "Modpack imported");
    Ok(modpack_result(r))
}

pub async fn import_scan(app: &AppHandle, folder: Option<String>) -> Result<launcher_core::ImportScan, String> {
    core(app).import_scan(folder.as_deref().map(std::path::Path::new)).await.map_err(err)
}

pub async fn import_preview(app: &AppHandle, origin: String, path: String) -> Result<launcher_core::ImportPreview, String> {
    core(app).import_preview(&origin, &path).await.map_err(err)
}

pub async fn import_run(app: &AppHandle, origin: String, path: String, name: Option<String>) -> Result<crate::model::ImportResult, String> {
    let r = with_install_progress(app, None, false, |c, tx| async move {
        c.import_foreign(&origin, &path, name.as_deref(), Some(tx)).await
    })
    .await?;
    emit_done(app, Some(r.instance.id.clone()), "Instance imported");
    Ok(crate::model::ImportResult { instance: to_model(&r.instance), files: r.files, bytes: r.bytes, skipped: r.skipped })
}

/// Screenshot work reads and decodes images: off the async threads.
async fn screenshot_task<T: Send + 'static>(
    app: &AppHandle,
    run: impl FnOnce(&launcher_core::Paths) -> launcher_core::Result<T> + Send + 'static,
) -> Result<T, String> {
    let paths = core(app).paths().clone();
    tauri::async_runtime::spawn_blocking(move || run(&paths).map_err(err))
        .await
        .map_err(|e| format!("task: {e}"))?
}

pub async fn screenshots_list(app: &AppHandle, id: String) -> Result<Vec<launcher_core::screenshots::Screenshot>, String> {
    screenshot_task(app, move |p| launcher_core::screenshots::list(p, &id)).await
}

pub async fn screenshot_thumbnail(app: &AppHandle, id: String, name: String) -> Result<String, String> {
    screenshot_task(app, move |p| launcher_core::screenshots::thumbnail_url(p, &id, &name)).await
}

pub async fn screenshot_image(app: &AppHandle, id: String, name: String) -> Result<String, String> {
    screenshot_task(app, move |p| launcher_core::screenshots::image_url(p, &id, &name)).await
}

pub async fn screenshot_delete(app: &AppHandle, id: String, name: String) -> Result<(), String> {
    screenshot_task(app, move |p| launcher_core::screenshots::delete(p, &id, &name)).await
}

pub async fn screenshots_open(app: &AppHandle, id: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let core = core(app);
    core.get_instance(&id).await.map_err(err)?;
    let dir = launcher_core::screenshots::dir(core.paths(), &id).map_err(err)?;
    tokio::fs::create_dir_all(&dir).await.map_err(|e| format!("io: {e}"))?;
    app.opener().open_path(dir.to_string_lossy(), None::<&str>).map_err(|e| format!("io: {e}"))
}

pub async fn export_instance(
    app: &AppHandle,
    instance_id: &str,
    dest: String,
    include_worlds: bool,
    include_personal: bool,
) -> Result<crate::model::ExportSummary, String> {
    let id = instance_id.to_string();
    let r = with_install_progress(app, Some(id.clone()), false, |c, tx| async move {
        c.export_instance(
            &id,
            std::path::Path::new(&dest),
            launcher_core::curseforge::ExportOptions { include_worlds, include_personal },
            Some(tx),
        )
        .await
    })
    .await?;
    emit_done(app, Some(instance_id.to_string()), "Instance exported");
    Ok(crate::model::ExportSummary { path: r.path.to_string_lossy().to_string(), files: r.files, bytes: r.bytes })
}

/// The folder the player picked, or their Downloads folder when none was given.
fn manual_dir(dir: &str) -> Result<std::path::PathBuf, String> {
    if dir.is_empty() {
        return dirs::download_dir().ok_or_else(|| "The Downloads folder was not found".to_string());
    }
    Ok(dir.into())
}

pub async fn cf_import_manual_files(app: &AppHandle, instance_id: &str, dir: &str) -> Result<ManualImportResult, String> {
    let r = core(app)
        .cf_import_manual_files(instance_id, &manual_dir(dir)?)
        .await
        .map_err(err)?;
    Ok(ManualImportResult {
        imported: r.imported.into_iter().map(cf_installed).collect(),
        remaining: r.remaining.into_iter().map(cf_blocked).collect(),
    })
}

/// "Share my world" from the launcher, for any version or loader: the player opens the world to LAN in the game
/// and gives the port the game shows; this opens the tunnel and returns the address friends use.
pub async fn world_share(app: &AppHandle, port: u16) -> Result<String, String> {
    let address = open_tunnel_to(app, port, None).await?;
    crate::hosting_offer::set(app, &address, port, None);
    Ok(address)
}

/// Opens (or re-points) the tunnel to a local port and returns the public address.
/// With `keeper`, the tunnel is carried by that hosted server's keeper and outlives the launcher.
pub async fn open_tunnel_to(app: &AppHandle, port: u16, keeper: Option<&launcher_core::hosting::RunningServer>) -> Result<String, String> {
    let shared = app.state::<AppState>().ingame.clone();
    crate::ingame::open_world(app, &shared, port, true, keeper).await.map_err(|r| {
        let code = r.body["error"].as_str().unwrap_or("failed").to_string();
        let msg = r.body["message"].as_str().unwrap_or("The tunnel could not be opened.").to_string();
        format!("{code}: {msg}")
    })
}

pub async fn world_unshare(app: &AppHandle) {
    crate::ingame::unshare(app).await;
}

pub async fn game_invites(app: &AppHandle) -> Result<Vec<launcher_core::friends::GameInvite>, String> {
    let Some(a) = friends_account(app).await? else { return Ok(Vec::new()) };
    let http = yggdrasil::http_client().map_err(err)?;
    launcher_core::friends::game_invites(&http, &a).await.map_err(err)
}

pub async fn game_invite_send(app: &AppHandle, username: String, address: String, world: Option<String>) -> Result<(), String> {
    let a = friends_account(app).await?.ok_or_else(need_account)?;
    let http = yggdrasil::http_client().map_err(err)?;
    launcher_core::friends::send_game_invite(&http, &a, &username, &address, world.as_deref(), None).await.map_err(err)
}

pub async fn game_invite_dismiss(app: &AppHandle, id: i64) -> Result<(), String> {
    let a = friends_account(app).await?.ok_or_else(need_account)?;
    let http = yggdrasil::http_client().map_err(err)?;
    launcher_core::friends::dismiss_game_invite(&http, &a, id).await.map_err(err)
}

// ---------------------------------------------------------------------------
// Modrinth catalog
// ---------------------------------------------------------------------------

fn core_kind(kind: CfKind) -> launcher_core::CfKind {
    match kind {
        CfKind::Mods => launcher_core::CfKind::Mods,
        CfKind::Modpacks => launcher_core::CfKind::Modpacks,
        CfKind::ResourcePacks => launcher_core::CfKind::ResourcePacks,
        CfKind::Shaders => launcher_core::CfKind::Shaders,
    }
}

fn core_sort(sort: CfSort) -> launcher_core::CfSort {
    match sort {
        CfSort::Featured => launcher_core::CfSort::Featured,
        CfSort::Popularity => launcher_core::CfSort::Popularity,
        CfSort::Updated => launcher_core::CfSort::Updated,
        CfSort::Name => launcher_core::CfSort::Name,
        CfSort::Downloads => launcher_core::CfSort::Downloads,
    }
}

pub async fn mr_search(
    app: &AppHandle,
    kind: CfKind,
    query: &str,
    mc_version: Option<&str>,
    loader: Option<Loader>,
    sort: CfSort,
    page: u32,
) -> Result<launcher_core::curseforge::MrSearchResult, String> {
    core(app).mr_search(core_kind(kind), query, mc_version, core_loader_opt(loader), core_sort(sort), page).await.map_err(err)
}

pub async fn mr_list_versions(app: &AppHandle, project: &str, mc_version: Option<&str>, loader: Option<Loader>) -> Result<Vec<launcher_core::curseforge::MrVersion>, String> {
    core(app).mr_list_versions(project, mc_version, core_loader_opt(loader)).await.map_err(err)
}

pub async fn mr_install(app: &AppHandle, instance_id: &str, project: &str, version: Option<String>, kind: CfKind) -> Result<crate::model::MrInstallOut, String> {
    let (id, project) = (instance_id.to_string(), project.to_string());
    let r = with_install_progress(app, Some(id.clone()), false, |c, tx| async move {
        c.mr_install(&id, &project, version.as_deref(), core_kind(kind), Some(tx)).await
    })
    .await?;
    emit_done(app, Some(instance_id.to_string()), "Installed");
    Ok(crate::model::MrInstallOut {
        installed: r.installed.into_iter().map(|m| m.name).collect(),
        failed: r.failed_files.into_iter().map(|f| format!("{}: {}", f.name, f.reason)).collect(),
    })
}

pub async fn mr_install_modpack(app: &AppHandle, project: String, version: Option<String>, name: Option<String>) -> Result<ModpackInstallResult, String> {
    let r = with_install_progress(app, None, true, |c, tx| async move {
        c.mr_install_modpack(&project, version.as_deref(), name.as_deref(), Some(tx)).await
    })
    .await?;
    emit_done(app, Some(r.instance.id.clone()), "Modpack installed");
    Ok(modpack_result(r))
}

// ---------------------------------------------------------------------------
// Chat, sharing and skin
// ---------------------------------------------------------------------------

pub async fn share_preview(app: &AppHandle, instance_id: &str) -> Result<launcher_core::share::RecipeBuild, String> {
    core(app).share_build(instance_id).await.map_err(err)
}

pub async fn share_send(app: &AppHandle, instance_id: &str, username: String) -> Result<launcher_core::share::RecipeBuild, String> {
    let a = friends_account(app).await?.ok_or_else(need_account)?;
    let http = yggdrasil::http_client().map_err(err)?;
    let built = core(app).share_build(instance_id).await.map_err(err)?;
    launcher_core::chat::send_instance(&http, &a, &username, &built.recipe).await.map_err(err)?;
    Ok(built)
}

pub async fn share_install(app: &AppHandle, recipe: launcher_core::share::SharedInstance) -> Result<launcher_core::share::RecipeInstall, String> {
    ensure_catalog(app).await;
    let r = with_install_progress(app, None, false, |c, tx| async move { c.share_install(&recipe, Some(tx)).await }).await?;
    emit_done(app, Some(r.instance_id.clone()), "Instance installed");
    Ok(r)
}

pub async fn skin_get(app: &AppHandle) -> Result<Option<launcher_core::friends::SkinInfo>, String> {
    let Some(a) = friends_account(app).await? else { return Ok(None) };
    let http = crate::chat::http()?;
    launcher_core::friends::skin_get(&http, &a).await.map_err(err)
}

pub async fn skin_set(app: &AppHandle, path: String, model: String) -> Result<(), String> {
    let a = friends_account(app).await?.ok_or_else(need_account)?;
    let http = yggdrasil::http_client().map_err(err)?;
    let meta = tokio::fs::metadata(&path).await.map_err(|e| e.to_string())?;
    if meta.len() > 16 * 1024 {
        return Err("The skin file is larger than 16 KB.".into());
    }
    let png = tokio::fs::read(&path).await.map_err(|e| e.to_string())?;
    launcher_core::friends::skin_put(&http, &a, &png, &model).await.map_err(err)
}

pub async fn skin_remove(app: &AppHandle) -> Result<(), String> {
    let a = friends_account(app).await?.ok_or_else(need_account)?;
    let http = yggdrasil::http_client().map_err(err)?;
    launcher_core::friends::skin_remove(&http, &a).await.map_err(err)
}

/// Tracked Modrinth files of an instance, each flagged with its newer release when there is one.
pub async fn mr_list_installed(app: &AppHandle, instance_id: &str, check_updates: bool) -> Result<Vec<crate::model::MrInstalledOut>, String> {
    let c = core(app);
    let list = c.mr_list_installed(instance_id).await.map_err(err)?;
    let ups = if check_updates { c.mr_check_updates(instance_id).await.map_err(err)? } else { Vec::new() };
    Ok(list
        .into_iter()
        .map(|m| {
            let up = ups.iter().find(|(o, _)| o.project_id == m.project_id).map(|(_, v)| v);
            crate::model::MrInstalledOut {
                update_version_id: up.map(|v| v.id.clone()),
                update_name: up.map(|v| if v.name.is_empty() { v.version_number.clone() } else { v.name.clone() }),
                project_id: m.project_id,
                version_id: m.version_id,
                name: m.name,
                file_name: m.file_name,
                folder: m.folder,
                auto_dependency: m.auto_dependency,
            }
        })
        .collect())
}

pub async fn mr_remove(app: &AppHandle, instance_id: &str, project: &str) -> Result<(), String> {
    core(app).mr_remove(instance_id, project).await.map(|_| ()).map_err(err)
}

#[cfg(test)]
mod presence_tests {
    use std::time::Duration;

    #[test]
    fn presence_is_sent_on_changes_and_every_minute_while_active() {
        let secs = Duration::from_secs;
        assert!(!super::presence_due(None, false));
        assert!(super::presence_due(None, true));
        assert!(super::presence_due(Some((true, secs(1))), false));
        assert!(!super::presence_due(Some((false, secs(59))), true));
        assert!(super::presence_due(Some((false, secs(60))), true));
        assert!(!super::presence_due(Some((false, secs(600))), false));
    }

    #[test]
    fn the_activity_fits_the_server_limit() {
        assert_eq!(super::activity_label("All the Mods 10"), "Jugando All the Mods 10");
        let long = super::activity_label(&"\u{1F600}".repeat(40));
        assert!(long.encode_utf16().count() <= 40 && long.starts_with("Jugando "));
    }
}
