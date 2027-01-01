//! Wire types shared with the UI (camelCase JSON, mirrors `ui/src/lib/types.ts`).
//! They are intentionally independent from `launcher-core` types: `bridge.rs`
//! is the only place that converts between the two.

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Loader {
    Vanilla,
    Fabric,
    Quilt,
    Forge,
    Neoforge,
}

/// What runs an instance: Java (the default) or the Litoral Rust client.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Runtime {
    #[default]
    Java,
    Rust,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum SceneId {
    Atm,
    Forest,
    Castle,
    Gear,
    Plain,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Instance {
    pub id: String,
    pub name: String,
    pub full_name: String,
    pub mc_version: String,
    pub loader: Loader,
    /// Pinned loader build; `None` = newest stable (resolved at first launch).
    pub loader_version: Option<String>,
    pub mod_count: u32,
    pub playtime_min: u64,
    /// Epoch milliseconds.
    pub last_played_at: Option<u64>,
    pub ram_mb: u32,
    /// `light`, `balanced` or `max`; absent = memory chosen by hand.
    pub perf_profile: Option<String>,
    pub scene: SceneId,
    /// `java` or `rust`.
    #[serde(default)]
    pub runtime: Runtime,
    /// Rust instances: id of the client of the catalog that plays them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rust_client: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NewInstance {
    pub name: String,
    pub mc_version: String,
    pub loader: Loader,
    #[serde(default)]
    pub loader_version: Option<String>,
    pub ram_mb: u32,
    /// Absent = Java. `rust` needs `rustClient` and takes no loader nor memory.
    #[serde(default)]
    pub runtime: Option<Runtime>,
    #[serde(default)]
    pub rust_client: Option<String>,
}

#[derive(Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct InstancePatch {
    pub name: Option<String>,
    pub mc_version: Option<String>,
    pub loader: Option<Loader>,
    /// `Some("")` clears the pin (Latest stable); absent keeps the current one.
    pub loader_version: Option<String>,
    pub ram_mb: Option<u32>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoaderVersion {
    pub version: String,
    pub stable: bool,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum LaunchPhase {
    Verifying,
    Downloading,
    Launching,
    Running,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LaunchProgress {
    pub instance_id: String,
    pub phase: LaunchPhase,
    /// 0.0 ..= 1.0
    pub progress: f32,
    pub message: String,
    /// Core stage (`loader`, `libraries`, `assets`, `java`) while downloading; empty otherwise.
    pub stage: String,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Info,
    Warn,
    #[allow(dead_code)] // emitted once ridge.rs forwards real stderr lines
    Error,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GameLog {
    pub line: String,
    pub level: LogLevel,
    /// Epoch milliseconds.
    pub ts: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GameExit {
    pub instance_id: String,
    pub code: Option<i32>,
    /// Stable code of why a Rust client ended badly (`rust_no_vulkan`, ...); absent for a clean exit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Facts about the reason as `key=value` words (`distro=debian lib=libasound.so.2`); never a path or a name.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum JvmPreset {
    /// Picks `low` on a low-end PC (<= 3 GB of RAM or 1-2 cores), Aikar otherwise.
    #[default]
    Auto,
    Aikar,
    Zgc,
    Low,
    Custom,
}

/// Global Java settings from the Settings view. Applied to the instance on `play`.
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct GameSettings {
    /// Empty = automatic (managed Java 17 / 21).
    pub java_path: String,
    pub jvm_preset: JvmPreset,
    /// Only used when `jvm_preset` is `custom`.
    pub jvm_flags: String,
    /// Back up worlds that changed when the game closes.
    pub auto_backup: bool,
}

impl Default for GameSettings {
    fn default() -> Self {
        GameSettings { java_path: String::new(), jvm_preset: JvmPreset::Auto, jvm_flags: String::new(), auto_backup: true }
    }
}

// ---------------------------------------------------------------------------
// CurseForge (Fase 5). camelCase wire types; `bridge.rs` converts from core.
// ---------------------------------------------------------------------------

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum CfKind {
    Mods,
    Modpacks,
    ResourcePacks,
    Shaders,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum CfSort {
    Featured,
    #[default]
    Popularity,
    Updated,
    Name,
    Downloads,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CfProject {
    pub id: u32,
    pub name: String,
    pub slug: String,
    pub summary: String,
    pub logo_url: Option<String>,
    pub download_count: u64,
    pub author: String,
    pub website_url: String,
    pub categories: Vec<String>,
    pub class_id: Option<u32>,
    /// `false`: third-party launchers cannot download it; the UI should link to `websiteUrl`.
    pub allow_mod_distribution: Option<bool>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CfSearchResult {
    pub projects: Vec<CfProject>,
    pub total: u32,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CfDependency {
    pub project_id: u32,
    /// `required` | `optional` | `embedded` | `tool` | `incompatible` | `include` | `unknown`
    pub relation: launcher_core::curseforge::Relation,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CfFile {
    pub id: u32,
    pub project_id: u32,
    pub display_name: String,
    pub file_name: String,
    /// `release` | `beta` | `alpha`
    pub release_type: launcher_core::curseforge::ReleaseType,
    pub game_versions: Vec<String>,
    /// False when the author blocks third-party downloads (manual download needed).
    pub downloadable: bool,
    pub date: String,
    pub dependencies: Vec<CfDependency>,
    pub file_length: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct InstalledMod {
    pub project_id: u32,
    pub file_id: u32,
    pub file_name: String,
    pub project_name: String,
    pub auto_dependency: bool,
    /// `mods` | `resourcepacks` | `shaderpacks`
    pub folder: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BlockedFile {
    pub project_id: u32,
    pub file_id: u32,
    /// Project name.
    pub name: String,
    pub file_name: String,
    /// CurseForge page where the user downloads it manually.
    pub website_url: String,
    pub folder: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FailedFile {
    pub project_id: u32,
    pub file_id: u32,
    pub name: String,
    pub reason: String,
}

/// A friend's hosting and what this PC has for it.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JoinCheck {
    pub address: String,
    pub manifest: launcher_core::join::JoinManifest,
    /// Whether this launcher can set up that version and loader at all.
    pub supported: bool,
    pub candidate: Option<launcher_core::join::JoinCandidate>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JoinPrepared {
    pub instance_id: String,
    pub installed: u32,
    pub blocked_files: Vec<BlockedFile>,
    pub failed_files: Vec<FailedFile>,
    /// Files of the host that no catalog has.
    pub unavailable: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModInstallResult {
    pub installed: Vec<InstalledMod>,
    pub blocked_files: Vec<BlockedFile>,
    pub failed_files: Vec<FailedFile>,
    pub unresolved_dependencies: Vec<u32>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModpackInstallResult {
    pub instance: Instance,
    pub pack_name: String,
    pub pack_version: String,
    pub installed: u32,
    pub total: u32,
    pub blocked_files: Vec<BlockedFile>,
    pub failed_files: Vec<FailedFile>,
    /// JVM arguments of an imported `.litoralpack` that were not applied (they could run code).
    pub dropped_jvm_args: Vec<String>,
}

/// An instance copied over from another launcher.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub instance: Instance,
    pub files: u32,
    pub bytes: u64,
    /// Links that were not copied.
    pub skipped: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ManualImportResult {
    pub imported: Vec<InstalledMod>,
    pub remaining: Vec<BlockedFile>,
}

/// Event `install-progress`. `instanceId` is null until a modpack's instance exists.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct InstallProgress {
    pub instance_id: Option<String>,
    /// `pack` | `instance` | `mods` | `overrides` | `import` | `done`
    pub stage: String,
    /// 0.0 ..= 1.0, monotonic per operation.
    pub progress: f32,
    pub message: String,
}

/// The signed-in Litoral account, as the UI sees it. Never carries tokens.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LitoralAccount {
    pub name: String,
    pub uuid: String,
    /// Host of the account server, for display.
    pub server: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModUpdate {
    pub project_id: u32,
    pub project_name: String,
    pub folder: String,
    pub current_file_id: u32,
    pub current_file_name: String,
    pub new_file_id: u32,
    pub new_file_name: String,
    pub new_display_name: String,
    /// `release` | `beta` | `alpha`
    pub new_release_type: String,
    pub new_date: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModUpdateOutcome {
    pub project_id: u32,
    pub project_name: String,
    pub updated: bool,
    pub reason: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModUpdateResult {
    pub outcomes: Vec<ModUpdateOutcome>,
    pub backup_id: Option<String>,
    pub blocked_files: Vec<BlockedFile>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    pub path: String,
    pub files: u32,
    pub bytes: u64,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PerfRec {
    pub profile: String,
    pub ram_mb: u32,
    /// `aikar` or `zgc`.
    pub preset: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WorldBackup {
    pub id: String,
    pub world: String,
    pub reason: String,
    /// Unix seconds.
    pub created: u64,
    pub size: u64,
    /// Some files were open in the game and are not in the copy.
    pub partial: bool,
}

/// Progress of the first-run Java download.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JavaPrefetch {
    /// `installing`, `done` or `error`.
    pub state: String,
    pub major: u32,
    pub message: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MrInstallOut {
    /// Names of what was installed (the mod and its required dependencies).
    pub installed: Vec<String>,
    pub failed: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MrInstalledOut {
    pub project_id: String,
    pub version_id: String,
    pub name: String,
    pub file_name: String,
    pub folder: String,
    pub auto_dependency: bool,
    /// Newest compatible release, when it differs from the installed one.
    pub update_version_id: Option<String>,
    pub update_name: Option<String>,
}

// ---------------------------------------------------------------------------
// Rust client
// ---------------------------------------------------------------------------

/// A text in both languages of the launcher; the interface picks.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct LocalizedText {
    pub es: String,
    pub en: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RustVersionView {
    pub mc: String,
    /// `native`, `translated` or `untested`.
    pub support: String,
    pub caveat: Option<LocalizedText>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RustClientInfo {
    pub id: String,
    pub name: String,
    pub license: String,
    pub homepage: String,
    pub source_url: Option<String>,
    pub based_on: Option<String>,
    pub tag: String,
    /// `experimental` or `beta`.
    pub stability: String,
    /// Plays only with a Litoral account, on Litoral servers and LAN worlds.
    pub needs_litoral_account: bool,
    /// A build for this computer is published.
    pub available: bool,
    /// Size of the download for this computer, in bytes.
    pub size_bytes: Option<u64>,
    /// SHA-256 pinned by the catalog for this computer's build; absent when nothing is published.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    /// Where that build is downloaded from; absent when nothing is published.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build_url: Option<String>,
    pub versions: Vec<RustVersionView>,
    pub notes: Option<LocalizedText>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RustCatalogView {
    pub clients: Vec<RustClientInfo>,
    /// `embedded`, `cache`, `remote` or `local`.
    pub source: String,
    /// The copy shown is older than it should be because it could not be refreshed.
    pub stale: bool,
    pub updated: String,
}

/// Event `rust-install-progress`.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RustInstallProgress {
    pub client: String,
    /// `download` | `verify` | `extract` | `done`
    pub phase: String,
    pub received: u64,
    pub total: u64,
    /// 0.0 ..= 1.0, monotonic.
    pub progress: f32,
    pub message: String,
}
