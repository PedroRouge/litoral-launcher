//! Tauri commands exposed to the UI. Thin: validate, then delegate to `bridge`.

use std::sync::atomic::Ordering;

use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::model::{ModUpdate, ModUpdateResult, 
    CfFile, CfKind, CfSearchResult, CfSort, GameLog, GameSettings, Instance, InstancePatch,
    InstalledMod, Loader, LoaderVersion, ManualImportResult, ModInstallResult, ModpackInstallResult, NewInstance,
};
use crate::state::{lock, AppState};
use crate::bridge;

type CmdResult<T> = Result<T, String>;

#[tauri::command]
pub async fn list_instances(app: AppHandle) -> CmdResult<Vec<Instance>> {
    bridge::list_instances(&app).await
}

#[tauri::command]
pub async fn create_instance(app: AppHandle, data: NewInstance) -> CmdResult<Instance> {
    if data.name.trim().len() < 2 {
        return Err("Instance name must have at least 2 characters".into());
    }
    let rust = data.runtime == Some(crate::model::Runtime::Rust);
    if !rust && !(1024..=262_144).contains(&data.ram_mb) {
        return Err("RAM must be between 1 GB and 256 GB".into());
    }
    bridge::create_instance(&app, data).await
}

#[tauri::command]
pub async fn delete_instance(app: AppHandle, state: State<'_, AppState>, id: String) -> CmdResult<()> {
    if lock(&state.running).as_deref() == Some(id.as_str()) {
        return Err("Stop the game before deleting this instance".into());
    }
    bridge::delete_instance(&app, &id).await
}

#[tauri::command]
pub async fn update_instance(app: AppHandle, id: String, patch: InstancePatch) -> CmdResult<Instance> {
    bridge::update_instance(&app, &id, patch).await
}

#[tauri::command]
pub fn system_ram_mb() -> u64 {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    sys.total_memory() / (1024 * 1024)
}

/// Starts the launch; progress arrives as `launch-progress`, output as `game-log`,
/// and the end as `game-exit`. Returns as soon as the launch task is spawned.
#[tauri::command]
pub async fn play(
    app: AppHandle,
    state: State<'_, AppState>,
    instance_id: String,
    username: String,
    // True when the player picked their signed-in Litoral account instead of an offline name.
    online: Option<bool>,
    // Server to open the game into (joining a friend).
    server: Option<String>,
) -> CmdResult<()> {
    let name = username.trim();
    let online = online.unwrap_or(false);
    if !online && (!(3..=16).contains(&name.len()) || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')) {
        return Err("Username must be 3-16 letters, numbers or underscores".into());
    }
    {
        let mut running = lock(&state.running);
        if running.is_some() {
            return Err("A game is already running".into());
        }
        *running = Some(instance_id.clone());
    }
    let who = if online { bridge::Who::Litoral } else { bridge::Who::Offline(name.to_string()) };
    if let Err(e) = bridge::play(app, instance_id, who, server).await {
        *lock(&state.running) = None;
        return Err(e);
    }
    Ok(())
}

#[tauri::command]
pub async fn kill_game(app: AppHandle) -> CmdResult<()> {
    bridge::kill(&app).await
}

#[tauri::command]
pub fn set_low_power(state: State<'_, AppState>, enabled: bool) {
    state.low_power.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
pub fn set_background_prefs(app: AppHandle, state: State<'_, AppState>, close_to_tray: bool, notify: bool, language: String) {
    *lock(&state.background) = crate::background::Prefs { close_to_tray, notify, spanish: language == "es" };
    crate::tray::refresh(&app);
}

#[tauri::command]
pub async fn server_set_auto_restart(app: AppHandle, id: String, enabled: bool) -> CmdResult<()> {
    crate::servers::set_auto_restart(&app, &id, enabled).await
}

#[tauri::command]
pub async fn servers_prepare_update(app: AppHandle) -> CmdResult<u32> {
    crate::servers::prepare_update(&app).await
}

#[tauri::command]
pub fn get_logs(state: State<'_, AppState>) -> Vec<GameLog> {
    lock(&state.logs).iter().cloned().collect()
}

/// Id of the instance currently starting/running, so a re-opened window can resync.
#[tauri::command]
pub fn running_instance(state: State<'_, AppState>) -> Option<String> {
    lock(&state.running).clone()
}

/// Stable Minecraft release ids (newest first) for the create-instance dialog.
#[tauri::command]
pub async fn list_versions(app: AppHandle, loader: Option<Loader>) -> CmdResult<Vec<String>> {
    bridge::list_versions(&app, loader).await
}

/// Loader builds available for a Minecraft version (empty for Vanilla).
#[tauri::command]
pub async fn list_loader_versions(app: AppHandle, loader: Loader, mc_version: String) -> CmdResult<Vec<LoaderVersion>> {
    bridge::list_loader_versions(&app, loader, mc_version.trim()).await
}

/// Global Java path / JVM flags; applied to the instance when a game starts.
#[tauri::command]
pub fn set_game_settings(app: AppHandle, settings: GameSettings) {
    bridge::set_settings(&app, settings);
}

/// Checks a Java executable path typed in Settings. Empty = automatic, always valid. It never RUNS the
/// file (this fires while the player types): it must exist, be named java/javaw and not be a network path.
/// Errors: `java_not_found`, `java_invalid`.
#[tauri::command]
pub async fn validate_java(path: String) -> CmdResult<()> {
    let p = path.trim();
    if p.is_empty() {
        return Ok(());
    }
    launcher_core::java::check_java_path(std::path::Path::new(p)).map_err(|e| e.to_string())
}

/// Runs the chosen Java with `-version` (5 s limit) and returns its major version. Only for the explicit
/// "Test" button in Settings, never while typing. Errors: `java_not_found`, `java_invalid`.
#[tauri::command]
pub async fn probe_java_path(path: String) -> CmdResult<u32> {
    launcher_core::java::probe_java(std::path::Path::new(path.trim()), std::time::Duration::from_secs(5)).await.map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// CurseForge (Fase 5). Errors carry a machine code prefix, e.g.
// `curseforge_key_missing: ...` / `curseforge_key_invalid: ...`: the UI should then
// send the user to https://console.curseforge.com/ to get a key.
// ---------------------------------------------------------------------------

/// Validates (online) and stores the key locally. The key is never returned or logged.
#[tauri::command]
pub async fn cf_set_key(app: AppHandle, key: String) -> CmdResult<()> {
    let k = key.trim();
    if k.is_empty() || k.len() > 200 {
        return Err("curseforge_key_invalid: the key is empty or too long".into());
    }
    bridge::cf_set_key(&app, k).await
}

/// `true` when a key is configured (stored or `CURSEFORGE_API_KEY`). Never the key.
#[tauri::command]
pub async fn cf_key_status(app: AppHandle) -> bool {
    bridge::cf_key_status(&app).await
}

#[tauri::command]
pub async fn cf_search(
    app: AppHandle,
    kind: CfKind,
    query: String,
    mc_version: Option<String>,
    loader: Option<Loader>,
    sort: Option<CfSort>,
    page: Option<u32>,
) -> CmdResult<CfSearchResult> {
    let mc = mc_version.as_deref().map(str::trim).filter(|v| !v.is_empty());
    bridge::cf_search(&app, kind, query.trim(), mc, loader, sort.unwrap_or_default(), page.unwrap_or(0)).await
}

#[tauri::command]
pub async fn cf_list_files(
    app: AppHandle,
    project_id: u32,
    mc_version: Option<String>,
    loader: Option<Loader>,
) -> CmdResult<Vec<CfFile>> {
    let mc = mc_version.as_deref().map(str::trim).filter(|v| !v.is_empty());
    bridge::cf_list_files(&app, project_id, mc, loader).await
}

/// Installs a mod plus its required dependencies; progress as `install-progress`.
#[tauri::command]
pub async fn cf_install_mod(
    app: AppHandle,
    state: State<'_, AppState>,
    instance_id: String,
    project_id: u32,
    file_id: Option<u32>,
) -> CmdResult<ModInstallResult> {
    if lock(&state.running).as_deref() == Some(instance_id.as_str()) {
        return Err("Stop the game before changing its mods".into());
    }
    bridge::cf_install_mod(&app, &instance_id, project_id, file_id).await
}

#[tauri::command]
pub async fn cf_remove_mod(
    app: AppHandle,
    state: State<'_, AppState>,
    instance_id: String,
    project_id: u32,
) -> CmdResult<()> {
    if lock(&state.running).as_deref() == Some(instance_id.as_str()) {
        return Err("Stop the game before changing its mods".into());
    }
    bridge::cf_remove_mod(&app, &instance_id, project_id).await
}

fn ensure_stopped(state: &State<'_, AppState>, instance_id: &str) -> CmdResult<()> {
    if lock(&state.running).as_deref() == Some(instance_id) {
        return Err("Stop the game before changing its mods".into());
    }
    Ok(())
}

/// Newer compatible files for the tracked mods / resource packs / shaders of an instance.
#[tauri::command]
pub async fn cf_check_mod_updates(app: AppHandle, instance_id: String) -> CmdResult<Vec<ModUpdate>> {
    bridge::cf_check_mod_updates(&app, &instance_id).await
}

/// Updates the given projects (all outdated ones when `projectIds` is null), keeping a backup of what is replaced.
#[tauri::command]
pub async fn cf_update_mods(
    app: AppHandle,
    state: State<'_, AppState>,
    instance_id: String,
    project_ids: Option<Vec<u32>>,
) -> CmdResult<ModUpdateResult> {
    ensure_stopped(&state, &instance_id)?;
    bridge::cf_update_mods(&app, &instance_id, project_ids).await
}

#[tauri::command]
pub async fn cf_list_mod_backups(app: AppHandle, instance_id: String) -> CmdResult<Vec<launcher_core::ModBackupInfo>> {
    bridge::cf_list_mod_backups(&app, &instance_id).await
}

#[tauri::command]
pub async fn cf_restore_mod_backup(
    app: AppHandle,
    state: State<'_, AppState>,
    instance_id: String,
    backup_id: String,
) -> CmdResult<u32> {
    ensure_stopped(&state, &instance_id)?;
    bridge::cf_restore_mod_backup(&app, &instance_id, &backup_id).await
}

#[tauri::command]
pub async fn cf_list_installed_mods(app: AppHandle, instance_id: String) -> CmdResult<Vec<InstalledMod>> {
    bridge::cf_list_installed_mods(&app, &instance_id).await
}

/// Creates a new instance from a CurseForge modpack. `blockedFiles` lists files the
/// authors do not allow launchers to download: show them and call `cf_import_manual_files`.
#[tauri::command]
pub async fn cf_install_modpack(
    app: AppHandle,
    project_id: u32,
    file_id: Option<u32>,
    name: Option<String>,
) -> CmdResult<ModpackInstallResult> {
    bridge::cf_install_modpack(&app, project_id, file_id, name.filter(|n| !n.trim().is_empty())).await
}

/// Copies files the user downloaded by hand (matched by SHA-1 / name) into the instance.
/// An empty `dir` means the Downloads folder.
#[tauri::command]
pub async fn cf_import_manual_files(app: AppHandle, instance_id: String, dir: String) -> CmdResult<ManualImportResult> {
    bridge::cf_import_manual_files(&app, &instance_id, dir.trim()).await
}

/// Modrinth `.mrpack` import (no API key needed).
#[tauri::command]
pub async fn import_mrpack(app: AppHandle, path: String, name: Option<String>) -> CmdResult<ModpackInstallResult> {
    let lower = path.trim().to_ascii_lowercase();
    if !lower.ends_with(".mrpack") && !lower.ends_with(".litoralpack") {
        return Err("Pick a .mrpack or .litoralpack file".into());
    }
    bridge::import_mrpack(&app, path.trim().to_string(), name.filter(|n| !n.trim().is_empty())).await
}

/// Instances of other launchers: their default folders, or one the player picked.
#[tauri::command]
pub async fn import_scan(app: AppHandle, folder: Option<String>) -> CmdResult<launcher_core::ImportScan> {
    bridge::import_scan(&app, folder.filter(|f| !f.trim().is_empty())).await
}

#[tauri::command]
pub async fn import_preview(app: AppHandle, origin: String, path: String) -> CmdResult<launcher_core::ImportPreview> {
    bridge::import_preview(&app, origin, path).await
}

#[tauri::command]
pub async fn import_run(app: AppHandle, origin: String, path: String, name: Option<String>) -> CmdResult<crate::model::ImportResult> {
    bridge::import_run(&app, origin, path, name).await
}

#[tauri::command]
pub async fn screenshots_list(app: AppHandle, instance_id: String) -> CmdResult<Vec<launcher_core::screenshots::Screenshot>> {
    bridge::screenshots_list(&app, instance_id).await
}

#[tauri::command]
pub async fn screenshot_thumbnail(app: AppHandle, instance_id: String, name: String) -> CmdResult<String> {
    bridge::screenshot_thumbnail(&app, instance_id, name).await
}

#[tauri::command]
pub async fn screenshot_image(app: AppHandle, instance_id: String, name: String) -> CmdResult<String> {
    bridge::screenshot_image(&app, instance_id, name).await
}

#[tauri::command]
pub async fn screenshot_delete(app: AppHandle, instance_id: String, name: String) -> CmdResult<()> {
    bridge::screenshot_delete(&app, instance_id, name).await
}

#[tauri::command]
pub async fn screenshots_open(app: AppHandle, instance_id: String) -> CmdResult<()> {
    bridge::screenshots_open(&app, instance_id).await
}

/// The port of the world the running game has open to LAN, if any.
#[tauri::command]
pub fn lan_port(app: AppHandle) -> Option<u16> {
    bridge::lan_port(&app)
}

/// Only a bare file name is taken from the page as a suggestion: no directories, always `.litoralpack`.
fn pack_file_name(raw: &str) -> String {
    let base: String = raw.rsplit(['/', '\\']).next().unwrap_or("").chars().filter(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_')).take(80).collect();
    let base = base.trim_matches('.');
    let stem = if base.to_ascii_lowercase().ends_with(".litoralpack") { &base[..base.len() - ".litoralpack".len()] } else { base };
    let stem = stem.trim_matches('.');
    format!("{}.litoralpack", if stem.is_empty() { "instance" } else { stem })
}

/// Exports an instance to one `.litoralpack` file. Worlds and personal data are left out unless asked for.
/// The destination is chosen in the system save dialog opened here, never a path sent by the page: the page
/// only suggests a file name. Returns `null` when the player cancels the dialog.
#[tauri::command]
pub async fn export_instance(
    app: AppHandle,
    state: State<'_, AppState>,
    instance_id: String,
    suggested_name: String,
    include_worlds: bool,
    include_personal: bool,
) -> CmdResult<Option<crate::model::ExportSummary>> {
    ensure_stopped(&state, &instance_id)?;
    let name = pack_file_name(&suggested_name);
    let dialog = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.dialog().file().set_file_name(name).add_filter("Litoral instance", &["litoralpack"]).blocking_save_file())
        .await
        .map_err(|e| format!("save_failed: {e}"))?;
    let Some(path) = picked else { return Ok(None) };
    let mut dest = path.into_path().map_err(|e| format!("save_failed: {e}"))?.to_string_lossy().into_owned();
    // The system dialog always gives an absolute path; anything else is not what the player picked.
    if !std::path::Path::new(&dest).is_absolute() {
        return Err("save_failed: that location cannot be used".into());
    }
    if !dest.to_ascii_lowercase().ends_with(".litoralpack") {
        dest.push_str(".litoralpack");
    }
    bridge::export_instance(&app, &instance_id, dest, include_worlds, include_personal).await.map(Some)
}

#[cfg(test)]
mod pack_name_tests {
    use super::pack_file_name;

    #[test]
    fn the_suggested_name_is_a_bare_litoralpack_name() {
        assert_eq!(pack_file_name("Mi_mundo.litoralpack"), "Mi_mundo.litoralpack");
        assert_eq!(pack_file_name("Mi_mundo"), "Mi_mundo.litoralpack");
        assert_eq!(pack_file_name("..\\..\\evil"), "evil.litoralpack");
        assert_eq!(pack_file_name("\\\\host\\share\\x.LITORALPACK"), "x.litoralpack");
        assert_eq!(pack_file_name("C:/x/y/a.b"), "a.b.litoralpack");
        assert_eq!(pack_file_name(""), "instance.litoralpack");
        assert_eq!(pack_file_name("..."), "instance.litoralpack");
    }
}

#[tauri::command]
pub async fn friends_list(app: AppHandle) -> CmdResult<Option<launcher_core::friends::FriendsState>> {
    bridge::friends_list(&app).await
}

#[tauri::command]
pub async fn friends_request(app: AppHandle, username: String) -> CmdResult<String> {
    bridge::friends_request(&app, username).await
}

#[tauri::command]
pub async fn friends_respond(app: AppHandle, id: i64, accept: bool) -> CmdResult<()> {
    bridge::friends_respond(&app, id, accept).await
}

#[tauri::command]
pub async fn friends_remove(app: AppHandle, username: String) -> CmdResult<()> {
    bridge::friends_remove(&app, username).await
}

#[tauri::command]
pub async fn friends_presence(app: AppHandle, status: String, activity: Option<String>) -> CmdResult<()> {
    bridge::friends_presence(&app, status, activity).await
}

/// The signed-in Litoral account, if any. Tokens never leave the Rust side.
#[tauri::command]
pub async fn litoral_skin(app: AppHandle) -> CmdResult<Option<String>> {
    bridge::litoral_skin(&app).await
}

#[tauri::command]
pub async fn litoral_public(app: AppHandle, server: String, what: String) -> CmdResult<serde_json::Value> {
    bridge::litoral_public(&app, server, what).await
}

#[tauri::command]
pub async fn litoral_status(app: AppHandle) -> CmdResult<Option<crate::model::LitoralAccount>> {
    bridge::litoral_status(&app).await
}

/// Signs in with an account name and password. `server` is what the player typed (a domain is enough).
#[tauri::command]
pub async fn litoral_login(app: AppHandle, server: String, username: String, password: String) -> CmdResult<crate::model::LitoralAccount> {
    bridge::litoral_login(&app, server, username, password).await
}

#[tauri::command]
pub async fn litoral_logout(app: AppHandle) -> CmdResult<()> {
    bridge::litoral_logout(&app).await
}

#[tauri::command]
pub async fn friend_join_check(app: AppHandle, username: String) -> CmdResult<crate::model::JoinCheck> {
    bridge::friend_join_check(&app, username).await
}

#[tauri::command]
pub async fn friend_join_address(app: AppHandle, username: String) -> CmdResult<String> {
    bridge::friend_join_address(&app, username).await
}

#[tauri::command]
pub async fn friend_join_prepare(app: AppHandle, manifest: launcher_core::join::JoinManifest, instance_id: Option<String>) -> CmdResult<crate::model::JoinPrepared> {
    bridge::friend_join_prepare(&app, manifest, instance_id).await
}

#[tauri::command]
pub async fn world_share(app: AppHandle, port: u16) -> CmdResult<String> {
    bridge::world_share(&app, port).await
}

#[tauri::command]
pub async fn world_unshare(app: AppHandle) {
    bridge::world_unshare(&app).await
}

#[tauri::command]
pub async fn game_invites(app: AppHandle) -> CmdResult<Vec<launcher_core::friends::GameInvite>> {
    bridge::game_invites(&app).await
}

#[tauri::command]
pub async fn game_invite_send(app: AppHandle, username: String, address: String, world: Option<String>) -> CmdResult<()> {
    bridge::game_invite_send(&app, username, address, world).await
}

#[tauri::command]
pub async fn game_invite_dismiss(app: AppHandle, id: i64) -> CmdResult<()> {
    bridge::game_invite_dismiss(&app, id).await
}

// ----- servers hosted on this PC -----

#[tauri::command]
pub async fn server_list(app: AppHandle) -> CmdResult<Vec<crate::servers::ServerInfo>> {
    crate::servers::list(&app).await
}

/// `acceptEula` must be true: the host accepts https://aka.ms/MinecraftEULA in the UI.
#[tauri::command]
pub async fn server_create(
    app: AppHandle,
    name: String,
    mc_version: String,
    ram_mb: u32,
    litoral_only: bool,
    accept_eula: bool,
    instance_id: Option<String>,
    software: Option<launcher_core::software::Software>,
    allow_experimental: Option<bool>,
) -> CmdResult<crate::servers::ServerInfo> {
    let software = software.unwrap_or_default();
    let allow_experimental = allow_experimental.unwrap_or(false);
    crate::servers::create(&app, launcher_core::hosting::NewServer { name, mc_version, ram_mb, litoral_only, accept_eula, instance_id, software, allow_experimental }).await
}

#[tauri::command]
pub async fn server_delete(app: AppHandle, id: String) -> CmdResult<()> {
    crate::servers::delete(&app, &id).await
}

#[tauri::command]
pub async fn server_start(app: AppHandle, id: String) -> CmdResult<()> {
    crate::servers::start(&app, &id).await
}

/// `instanceId` links a server that has no source instance yet.
#[tauri::command]
pub async fn server_sync_mods(app: AppHandle, id: String, instance_id: Option<String>) -> CmdResult<launcher_core::serversync::SyncReport> {
    crate::servers::sync_mods(&app, &id, instance_id).await
}

/// Asks the server to save and stop.
#[tauri::command]
pub fn server_stop(app: AppHandle, id: String) -> CmdResult<()> {
    crate::servers::stop(&app, &id)
}

/// Kills the process without saving.
#[tauri::command]
pub fn server_kill(app: AppHandle, id: String) -> CmdResult<()> {
    crate::servers::kill(&app, &id)
}

#[tauri::command]
pub fn server_command(app: AppHandle, id: String, line: String) -> CmdResult<()> {
    crate::servers::command(&app, &id, &line)
}

#[tauri::command]
pub fn server_logs(app: AppHandle, id: String) -> Vec<crate::servers::ServerLog> {
    crate::servers::logs(&app, &id)
}

/// Opens the tunnel to the server and returns the address friends use.
#[tauri::command]
pub async fn server_share(app: AppHandle, id: String) -> CmdResult<String> {
    crate::servers::share(&app, &id).await
}

#[tauri::command]
pub async fn server_unshare(app: AppHandle) {
    crate::bridge::world_unshare(&app).await;
}

#[tauri::command]
pub async fn perf_recommend(app: AppHandle, id: String) -> CmdResult<Vec<crate::model::PerfRec>> {
    bridge::perf_recommend(&app, &id).await
}

#[tauri::command]
pub async fn perf_apply(app: AppHandle, state: State<'_, AppState>, id: String, profile: Option<String>) -> CmdResult<Instance> {
    ensure_stopped(&state, &id)?;
    bridge::perf_apply(&app, &id, profile).await
}

#[tauri::command]
pub async fn backup_worlds(app: AppHandle, id: String) -> CmdResult<Vec<String>> {
    bridge::backup_worlds(&app, &id).await
}

#[tauri::command]
pub async fn backup_list(app: AppHandle, id: String) -> CmdResult<Vec<crate::model::WorldBackup>> {
    bridge::backup_list(&app, &id).await
}

#[tauri::command]
pub async fn backup_create(app: AppHandle, id: String, world: String) -> CmdResult<crate::model::WorldBackup> {
    bridge::backup_create(&app, &id, world).await
}

#[tauri::command]
pub async fn backup_restore(app: AppHandle, state: State<'_, AppState>, id: String, backup: String) -> CmdResult<crate::model::WorldBackup> {
    ensure_stopped(&state, &id)?;
    bridge::backup_restore(&app, &id, backup).await
}

#[tauri::command]
pub async fn backup_delete(app: AppHandle, id: String, backup: String) -> CmdResult<()> {
    bridge::backup_delete(&app, &id, &backup).await
}

// ----- Modrinth -----

#[tauri::command]
pub async fn mr_search(
    app: AppHandle,
    kind: CfKind,
    query: String,
    mc_version: Option<String>,
    loader: Option<Loader>,
    sort: CfSort,
    page: u32,
) -> CmdResult<launcher_core::curseforge::MrSearchResult> {
    bridge::mr_search(&app, kind, query.trim(), mc_version.as_deref(), loader, sort, page).await
}

#[tauri::command]
pub async fn mr_list_versions(app: AppHandle, project: String, mc_version: Option<String>, loader: Option<Loader>) -> CmdResult<Vec<launcher_core::curseforge::MrVersion>> {
    bridge::mr_list_versions(&app, &project, mc_version.as_deref(), loader).await
}

#[tauri::command]
pub async fn mr_install(app: AppHandle, state: State<'_, AppState>, instance_id: String, project: String, version: Option<String>, kind: CfKind) -> CmdResult<crate::model::MrInstallOut> {
    ensure_stopped(&state, &instance_id)?;
    bridge::mr_install(&app, &instance_id, &project, version, kind).await
}

#[tauri::command]
pub async fn mr_install_modpack(app: AppHandle, project: String, version: Option<String>, name: Option<String>) -> CmdResult<ModpackInstallResult> {
    bridge::mr_install_modpack(&app, project, version, name).await
}

// ----- chat, sharing, skin -----

#[tauri::command]
pub async fn share_preview(app: AppHandle, instance_id: String) -> CmdResult<launcher_core::share::RecipeBuild> {
    bridge::share_preview(&app, &instance_id).await
}

#[tauri::command]
pub async fn share_send(app: AppHandle, instance_id: String, username: String) -> CmdResult<launcher_core::share::RecipeBuild> {
    bridge::share_send(&app, &instance_id, username).await
}

#[tauri::command]
pub async fn share_install(app: AppHandle, recipe: launcher_core::share::SharedInstance) -> CmdResult<launcher_core::share::RecipeInstall> {
    bridge::share_install(&app, recipe).await
}

#[tauri::command]
pub async fn skin_get(app: AppHandle) -> CmdResult<Option<launcher_core::friends::SkinInfo>> {
    bridge::skin_get(&app).await
}

#[tauri::command]
pub async fn skin_set(app: AppHandle, path: String, model: String) -> CmdResult<()> {
    bridge::skin_set(&app, path, model).await
}

#[tauri::command]
pub async fn skin_remove(app: AppHandle) -> CmdResult<()> {
    bridge::skin_remove(&app).await
}

#[tauri::command]
pub async fn server_access_get(app: AppHandle, id: String) -> CmdResult<launcher_core::hosting::Access> {
    crate::servers::access_get(&app, &id).await
}

#[tauri::command]
pub async fn server_access_set(app: AppHandle, id: String, whitelist_enabled: bool, whitelist: Vec<String>, ops: Vec<String>) -> CmdResult<crate::servers::AccessSaved> {
    crate::servers::access_set(&app, &id, whitelist_enabled, whitelist, ops).await
}

#[tauri::command]
pub async fn mr_list_installed(app: AppHandle, instance_id: String, check_updates: bool) -> CmdResult<Vec<crate::model::MrInstalledOut>> {
    bridge::mr_list_installed(&app, &instance_id, check_updates).await
}

#[tauri::command]
pub async fn mr_remove(app: AppHandle, state: State<'_, AppState>, instance_id: String, project: String) -> CmdResult<()> {
    ensure_stopped(&state, &instance_id)?;
    bridge::mr_remove(&app, &instance_id, &project).await
}

// ----- install control, updates and server backups -----

#[tauri::command]
pub async fn install_cancel(app: AppHandle) -> CmdResult<()> {
    bridge::install_cancel(&app);
    Ok(())
}

#[tauri::command]
pub async fn install_pause(app: AppHandle, paused: bool) -> CmdResult<()> {
    bridge::install_pause(&app, paused);
    Ok(())
}

#[tauri::command]
pub async fn mr_update_all(app: AppHandle, state: State<'_, AppState>, instance_id: String) -> CmdResult<launcher_core::MrUpdateResult> {
    ensure_stopped(&state, &instance_id)?;
    bridge::mr_update_all(&app, &instance_id).await
}

#[tauri::command]
pub async fn mod_orphans(app: AppHandle, instance_id: String) -> CmdResult<Vec<launcher_core::Orphan>> {
    bridge::mod_orphans(&app, &instance_id).await
}

#[tauri::command]
pub async fn pack_status(app: AppHandle, instance_id: String) -> CmdResult<Option<launcher_core::PackStatus>> {
    bridge::pack_status(&app, &instance_id).await
}

#[tauri::command]
pub async fn pack_update(app: AppHandle, state: State<'_, AppState>, instance_id: String, version_id: String) -> CmdResult<launcher_core::PackUpdateResult> {
    ensure_stopped(&state, &instance_id)?;
    bridge::pack_update(&app, &instance_id, version_id).await
}

#[tauri::command]
pub async fn server_backup_worlds(app: AppHandle, id: String) -> CmdResult<Vec<String>> {
    bridge::server_backup_worlds(&app, &id).await
}

#[tauri::command]
pub async fn server_backup_list(app: AppHandle, id: String) -> CmdResult<Vec<crate::model::WorldBackup>> {
    bridge::server_backup_list(&app, &id).await
}

#[tauri::command]
pub async fn server_backup_create(app: AppHandle, id: String, world: String) -> CmdResult<crate::model::WorldBackup> {
    crate::server_copies::copy_world(&app, &id, world).await
}

/// Manual copy of every world, also while the server runs.
#[tauri::command]
pub async fn server_backup_now(app: AppHandle, id: String) -> CmdResult<u32> {
    crate::server_copies::copy_all(&app, &id).await
}

#[tauri::command]
pub async fn server_set_backup_hours(app: AppHandle, id: String, hours: u32) -> CmdResult<()> {
    crate::server_copies::set_hours(&app, &id, hours).await
}

#[tauri::command]
pub async fn server_stats(app: AppHandle, id: String) -> CmdResult<crate::server_stats::ServerStats> {
    crate::server_stats::stats(&app, &id).await
}

/// `kick`, `op` or `deop` on a connected player.
#[tauri::command]
pub async fn server_player_action(app: AppHandle, id: String, action: String, name: String) -> CmdResult<()> {
    crate::server_stats::player_action(&app, &id, &action, &name).await
}

#[tauri::command]
pub async fn server_backup_restore(app: AppHandle, id: String, backup: String) -> CmdResult<crate::model::WorldBackup> {
    let _world = crate::servers::world_lock(&app, &id).lock_owned().await;
    crate::servers::ensure_stopped(&app, &id)?;
    bridge::server_backup_restore(&app, &id, backup).await
}

#[tauri::command]
pub async fn server_backup_delete(app: AppHandle, id: String, backup: String) -> CmdResult<()> {
    bridge::server_backup_delete(&app, &id, backup).await
}

// ----- shared servers -----

#[tauri::command]
pub async fn shared_list(app: AppHandle) -> CmdResult<launcher_core::shared::SharedList> {
    crate::shared::list(&app).await
}

#[tauri::command]
pub async fn shared_preview(app: AppHandle, id: String) -> CmdResult<launcher_core::shared::Preview> {
    crate::shared::preview(&app, &id).await
}

#[tauri::command]
pub async fn shared_share(app: AppHandle, id: String, username: String) -> CmdResult<launcher_core::shared::Transfer> {
    crate::shared::share(&app, &id, &username).await
}

#[tauri::command]
pub async fn shared_sync(app: AppHandle, id: String) -> CmdResult<launcher_core::shared::Transfer> {
    crate::shared::sync(&app, &id).await
}

#[tauri::command]
pub async fn shared_resolve(app: AppHandle, id: String, choice: launcher_core::shared::Resolution) -> CmdResult<()> {
    crate::shared::resolve(&app, &id, choice).await
}

#[tauri::command]
pub async fn shared_join(app: AppHandle, shared_id: String, accept_eula: bool) -> CmdResult<crate::shared::Joined> {
    crate::shared::join(&app, &shared_id, accept_eula).await
}

#[tauri::command]
pub async fn shared_remove_member(app: AppHandle, shared_id: String, username: String) -> CmdResult<()> {
    crate::shared::remove_member(&app, &shared_id, &username).await
}

/// Ends the link of a local server: the owner deletes the share, a friend leaves it.
#[tauri::command]
pub async fn shared_stop(app: AppHandle, id: String) -> CmdResult<()> {
    crate::shared::stop_sharing(&app, &id).await
}
