//! CurseForge catalog (mods / modpacks) and installation into instances.
//!
//! * The API key is never embedded: it lives in `<data dir>/curseforge.json`
//!   (user-only permissions on unix; on Windows it inherits the per-user
//!   `%APPDATA%` ACL) with `CURSEFORGE_API_KEY` as fallback. It is sent only as
//!   the `x-api-key` header (marked sensitive) and never logged or returned.
//! * Terms of use: a file without `downloadUrl`, or whose project has
//!   `allowModDistribution == false`, is NEVER downloaded by this module. It is
//!   reported as a [`BlockedFile`] so the UI can send the user to the CurseForge
//!   page, and [`LauncherCore::cf_import_manual_files`] places what they download.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use reqwest::header::{HeaderValue, ACCEPT, RETRY_AFTER};
use reqwest::Method;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::download::{sha1_file, DownloadTask, Progress, ProgressTx, Tracker};
use crate::error::{Error, Result};
use crate::instance::{self, Instance, Loader};
use crate::paths::Paths;
use crate::util::write_atomic;
use crate::LauncherCore;

mod mirror;
mod modbackup;
mod orphans;
mod packupdate;
mod portable;
mod modrinth;
mod updates;
pub use portable::{ExportOptions, ExportSummary, ImportSummary};
pub use modrinth::{MrInstallResult, MrUpdateResult, MrInstalled, MrProject, MrSearchResult, MrVersion, MODRINTH_API};
pub use modbackup::ModBackupInfo;
pub use orphans::Orphan;
pub use packupdate::{PackStatus, PackUpdateResult, PackVersion};
pub use updates::{ModUpdate, ModUpdateOutcome, ModUpdateResult};

/// The Litoral server's catalog proxy, used by everyone unless they bring their own CurseForge key.
pub const DEFAULT_PROXY: &str = "https://litoral-launcher-api.pedrorouge2022.workers.dev/cf/v1";
/// Sent when nobody is signed in; the server treats unknown tokens as anonymous.
const ANONYMOUS_TOKEN: &str = "anonymous";
const DEFAULT_BASE: &str = "https://api.curseforge.com/v1";
const GAME_ID: u32 = 432;
const CLASS_MODS: u32 = 6;
const CLASS_MODPACKS: u32 = 4471;
const CLASS_RESOURCEPACKS: u32 = 12;
const CLASS_SHADERS: u32 = 6552;
const PAGE_SIZE: u32 = 20;
const FILES_PAGE: u32 = 50;
const BATCH: usize = 500;
const MAX_ATTEMPTS: u32 = 4;
const SEARCH_TTL: Duration = Duration::from_secs(120);
const SEARCH_CACHE_MAX: usize = 64;
/// Required-dependency recursion limit.
pub const MAX_DEP_DEPTH: u32 = 6;
const MAX_MANIFEST_BYTES: u64 = 16 * 1024 * 1024;
const MAX_EXTRACT_BYTES: u64 = 6 * 1024 * 1024 * 1024;
const MAX_EXTRACT_ENTRIES: u32 = 200_000;
const KEY_URL: &str = "https://console.curseforge.com/";
pub(crate) const DOWNLOAD_HOSTS: &[&str] = &["forgecdn.net", "curseforge.com", "cursecdn.com"];
const MRPACK_HOSTS: &[&str] = &["cdn.modrinth.com", "github.com", "raw.githubusercontent.com", "gitlab.com"];

// ---------------------------------------------------------------------------
// Public types (snake_case here; the Tauri bridge maps to camelCase)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CfKind {
    Mods,
    Modpacks,
    ResourcePacks,
    Shaders,
}

impl CfKind {
    fn class_id(self) -> u32 {
        match self {
            CfKind::Mods => CLASS_MODS,
            CfKind::Modpacks => CLASS_MODPACKS,
            CfKind::ResourcePacks => CLASS_RESOURCEPACKS,
            CfKind::Shaders => CLASS_SHADERS,
        }
    }

    /// Resource packs and shaders have no mod loader, so a loader filter would hide all of them.
    fn uses_loader(self) -> bool {
        matches!(self, CfKind::Mods | CfKind::Modpacks)
    }
}

impl std::str::FromStr for CfKind {
    type Err = Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.to_ascii_lowercase().as_str() {
            "mods" | "mod" => Ok(CfKind::Mods),
            "modpacks" | "modpack" | "packs" => Ok(CfKind::Modpacks),
            "resourcepacks" | "resourcepack" | "resources" => Ok(CfKind::ResourcePacks),
            "shaders" | "shader" | "shaderpacks" => Ok(CfKind::Shaders),
            o => Err(Error::Invalid(format!("unknown kind: {o} (use mods|modpacks|resourcepacks|shaders)"))),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CfSort {
    Featured,
    #[default]
    Popularity,
    Updated,
    Name,
    Downloads,
}

impl CfSort {
    fn field(self) -> u32 {
        match self {
            CfSort::Featured => 1,
            CfSort::Popularity => 2,
            CfSort::Updated => 3,
            CfSort::Name => 4,
            CfSort::Downloads => 6,
        }
    }
    fn order(self) -> &'static str {
        if self == CfSort::Name {
            "asc"
        } else {
            "desc"
        }
    }
}

impl std::str::FromStr for CfSort {
    type Err = Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.to_ascii_lowercase().as_str() {
            "featured" => Ok(CfSort::Featured),
            "popularity" | "popular" => Ok(CfSort::Popularity),
            "updated" | "lastupdated" => Ok(CfSort::Updated),
            "name" => Ok(CfSort::Name),
            "downloads" | "totaldownloads" => Ok(CfSort::Downloads),
            o => Err(Error::Invalid(format!("unknown sort: {o}"))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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
    /// CurseForge class (6 mods, 4471 modpacks, 12 resource packs, 6552 shaders...).
    pub class_id: Option<u32>,
    /// `Some(false)`: third-party launchers must not download this project's files.
    pub allow_mod_distribution: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CfSearchResult {
    pub projects: Vec<CfProject>,
    pub total: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReleaseType {
    Alpha,
    Beta,
    Release,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Relation {
    Embedded,
    Optional,
    Required,
    Tool,
    Incompatible,
    Include,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CfDependency {
    pub project_id: u32,
    pub relation: Relation,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CfFile {
    pub id: u32,
    pub project_id: u32,
    pub display_name: String,
    pub file_name: String,
    pub release_type: ReleaseType,
    /// Minecraft versions and loader tags ("1.20.1", "Forge", ...).
    pub game_versions: Vec<String>,
    pub download_url: Option<String>,
    /// ISO-8601 upload date.
    pub date: String,
    pub dependencies: Vec<CfDependency>,
    pub sha1: Option<String>,
    pub file_length: u64,
    pub is_server_pack: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct InstalledMod {
    pub project_id: u32,
    pub file_id: u32,
    pub file_name: String,
    pub project_name: String,
    /// Installed only because another mod requires it.
    #[serde(default)]
    pub auto_dependency: bool,
    /// Subfolder of the game dir: `mods`, `resourcepacks` or `shaderpacks`.
    #[serde(default = "default_folder")]
    pub folder: String,
    #[serde(default)]
    pub sha1: Option<String>,
}

fn default_folder() -> String {
    "mods".into()
}

/// A file the user must download by hand from CurseForge.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BlockedFile {
    pub project_id: u32,
    pub file_id: u32,
    /// Project name.
    pub name: String,
    pub file_name: String,
    pub website_url: String,
    #[serde(default)]
    pub sha1: Option<String>,
    #[serde(default = "default_folder")]
    pub folder: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FailedFile {
    pub project_id: u32,
    pub file_id: u32,
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModInstallResult {
    pub installed: Vec<InstalledMod>,
    pub blocked_files: Vec<BlockedFile>,
    pub failed_files: Vec<FailedFile>,
    /// Required dependencies with no compatible file (or beyond the depth limit).
    pub unresolved_dependencies: Vec<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModpackInstallResult {
    pub instance: Instance,
    pub pack_name: String,
    pub pack_version: String,
    /// Files placed on disk (mods + resource packs + shaders).
    pub installed: u32,
    /// Files the pack lists.
    pub total: u32,
    pub blocked_files: Vec<BlockedFile>,
    pub failed_files: Vec<FailedFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManualImportResult {
    pub imported: Vec<InstalledMod>,
    /// Still missing.
    pub remaining: Vec<BlockedFile>,
}

// ---------------------------------------------------------------------------
// Raw API shapes
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct RawPage<T> {
    data: T,
    pagination: Option<RawPagination>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPagination {
    #[serde(default)]
    total_count: u32,
}

#[derive(Deserialize)]
struct RawNamed {
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawLogo {
    #[serde(default)]
    url: String,
    #[serde(default)]
    thumbnail_url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawLinks {
    #[serde(default)]
    website_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMod {
    id: u32,
    #[serde(default)]
    name: String,
    #[serde(default)]
    slug: String,
    #[serde(default)]
    summary: String,
    logo: Option<RawLogo>,
    #[serde(default)]
    download_count: f64,
    #[serde(default)]
    authors: Vec<RawNamed>,
    links: Option<RawLinks>,
    #[serde(default)]
    categories: Vec<RawNamed>,
    #[serde(default)]
    class_id: Option<u32>,
    #[serde(default)]
    allow_mod_distribution: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawDep {
    mod_id: u32,
    #[serde(default)]
    relation_type: u8,
}

#[derive(Deserialize)]
struct RawHash {
    #[serde(default)]
    value: String,
    #[serde(default)]
    algo: u8,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawFile {
    id: u32,
    #[serde(default)]
    mod_id: u32,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    file_name: String,
    #[serde(default = "one")]
    release_type: u8,
    #[serde(default)]
    game_versions: Vec<String>,
    #[serde(default)]
    download_url: Option<String>,
    #[serde(default)]
    file_date: String,
    #[serde(default)]
    dependencies: Vec<RawDep>,
    #[serde(default)]
    hashes: Vec<RawHash>,
    #[serde(default)]
    file_length: u64,
    #[serde(default)]
    is_server_pack: Option<bool>,
}

fn one() -> u8 {
    1
}

impl From<RawMod> for CfProject {
    fn from(m: RawMod) -> Self {
        let website_url = m
            .links
            .and_then(|l| l.website_url)
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| format!("https://www.curseforge.com/projects/{}", m.id));
        CfProject {
            id: m.id,
            name: m.name,
            slug: m.slug,
            summary: m.summary,
            logo_url: m
                .logo
                .and_then(|l| [l.thumbnail_url, l.url].into_iter().find(|u| !u.is_empty())),
            download_count: m.download_count.max(0.0) as u64,
            author: m.authors.into_iter().next().map(|a| a.name).unwrap_or_default(),
            website_url,
            categories: m.categories.into_iter().map(|c| c.name).collect(),
            class_id: m.class_id,
            allow_mod_distribution: m.allow_mod_distribution,
        }
    }
}

impl From<RawFile> for CfFile {
    fn from(f: RawFile) -> Self {
        CfFile {
            id: f.id,
            project_id: f.mod_id,
            display_name: f.display_name,
            file_name: f.file_name,
            release_type: match f.release_type {
                2 => ReleaseType::Beta,
                3 => ReleaseType::Alpha,
                _ => ReleaseType::Release,
            },
            game_versions: f.game_versions,
            download_url: f.download_url.filter(|u| !u.is_empty()),
            date: f.file_date,
            dependencies: f
                .dependencies
                .into_iter()
                .map(|d| CfDependency {
                    project_id: d.mod_id,
                    relation: match d.relation_type {
                        1 => Relation::Embedded,
                        2 => Relation::Optional,
                        3 => Relation::Required,
                        4 => Relation::Tool,
                        5 => Relation::Incompatible,
                        6 => Relation::Include,
                        _ => Relation::Unknown,
                    },
                })
                .collect(),
            sha1: f
                .hashes
                .into_iter()
                .find(|h| h.algo == 1 && !h.value.is_empty())
                .map(|h| h.value.to_ascii_lowercase()),
            file_length: f.file_length,
            is_server_pack: f.is_server_pack.unwrap_or(false),
        }
    }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

struct CfInner {
    http: reqwest::Client,
    base: String,
    key: StdMutex<Option<String>>,
    /// Litoral server proxy (`base`, access token) used when there is no usable key of the player's own.
    proxy: StdMutex<Option<(String, String)>>,
    /// What `proxy` goes back to when an account signs out: the built-in Litoral catalog (None in tests).
    default_proxy: Option<(String, String)>,
    key_path: PathBuf,
    use_env: bool,
    retry_base: Duration,
    cache: StdMutex<HashMap<String, (Instant, CfSearchResult)>>,
    /// Test servers are plain `http://127.0.0.1`: skip the CDN host allow-list.
    allow_any_host: AtomicBool,
    /// Serialises read-modify-write of the per-instance json state.
    state_lock: tokio::sync::Mutex<()>,
}

/// Cheap to clone (shared state).
#[derive(Clone)]
pub struct CfClient {
    inner: Arc<CfInner>,
}

impl std::fmt::Debug for CfClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CfClient")
            .field("base", &self.inner.base)
            .field("has_key", &self.has_key())
            .finish()
    }
}

#[derive(Serialize, Deserialize)]
struct KeyFile {
    api_key: String,
}

fn key_missing() -> Error {
    Error::cf(
        "curseforge_key_missing",
        format!("set your CurseForge API key in Settings (free key at {KEY_URL})"),
    )
}

fn key_invalid() -> Error {
    Error::cf(
        "curseforge_key_invalid",
        format!("CurseForge rejected the API key; check it at {KEY_URL}"),
    )
}

fn valid_key_format(k: &str) -> bool {
    !k.is_empty() && k.len() <= 200 && k.chars().all(|c| c.is_ascii_graphic())
}

impl CfClient {
    /// Production client: official API, key from `<root>/curseforge.json` or the env var.
    pub fn new(data_root: &Path) -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent(format!("{}/{}", crate::launch::LAUNCHER_NAME, crate::launch::LAUNCHER_VERSION))
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()?;
        // Everyone gets the catalog through the Litoral server with no account and no key; a signed-in
        // account upgrades the token, and a key of the player's own is still tried first.
        let proxy = (DEFAULT_PROXY.to_string(), ANONYMOUS_TOKEN.to_string());
        Ok(Self::build(http, DEFAULT_BASE.into(), data_root, true, false, Duration::from_millis(600), Some(proxy)))
    }

    /// Client against another base URL (mock servers). Ignores the env var, relaxes the
    /// CDN host allow-list and uses short retry delays.
    pub fn with_base(base: &str, data_root: &Path, key: Option<&str>) -> Result<Self> {
        let http = reqwest::Client::builder().timeout(Duration::from_secs(10)).build()?;
        let c = Self::build(http, base.trim_end_matches('/').into(), data_root, false, true, Duration::from_millis(5), None);
        if let Some(k) = key {
            *c.inner.key.lock().unwrap_or_else(|e| e.into_inner()) = Some(k.to_string());
        }
        Ok(c)
    }

    fn build(
        http: reqwest::Client,
        base: String,
        root: &Path,
        use_env: bool,
        allow_any_host: bool,
        retry_base: Duration,
        default_proxy: Option<(String, String)>,
    ) -> Self {
        let key_path = root.join("curseforge.json");
        let stored = std::fs::read(&key_path)
            .ok()
            .and_then(|b| serde_json::from_slice::<KeyFile>(&b).ok())
            .map(|k| k.api_key)
            .filter(|k| valid_key_format(k));
        Self {
            inner: Arc::new(CfInner {
                http,
                base,
                key: StdMutex::new(stored),
                proxy: StdMutex::new(default_proxy.clone()),
                default_proxy,
                key_path,
                use_env,
                retry_base,
                cache: StdMutex::default(),
                allow_any_host: AtomicBool::new(allow_any_host),
                state_lock: tokio::sync::Mutex::new(()),
            }),
        }
    }

    fn env_key(&self) -> Option<String> {
        if !self.inner.use_env {
            return None;
        }
        std::env::var("CURSEFORGE_API_KEY")
            .ok()
            .map(|k| k.trim().to_string())
            .filter(|k| valid_key_format(k))
    }

    /// True when a key is available (stored or env). Never exposes the key.
    pub fn has_key(&self) -> bool {
        self.api_key().is_ok() || self.proxy().is_some()
    }

    fn proxy(&self) -> Option<(String, String)> {
        self.inner.proxy.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Route catalog calls through the Litoral server (`base` is its `/cf/v1` root) with the signed-in
    /// account's token, for players who have no CurseForge key. `None` turns it off. https only (loopback
    /// excepted) because the token travels with every call.
    pub fn set_proxy(&self, proxy: Option<(String, String)>) -> Result<()> {
        if let Some((base, token)) = &proxy {
            let local = base.starts_with("http://127.0.0.1") || base.starts_with("http://localhost") || base.starts_with("http://[::1]");
            if !(base.starts_with("https://") || local) || token.is_empty() || !valid_key_format(token) {
                return Err(Error::Invalid("the catalog proxy needs an https address and a token".into()));
            }
        }
        let next = proxy.map(|(b, t)| (b.trim_end_matches('/').to_string(), t)).or_else(|| self.inner.default_proxy.clone());
        *self.inner.proxy.lock().unwrap_or_else(|e| e.into_inner()) = next;
        self.inner.cache.lock().unwrap_or_else(|e| e.into_inner()).clear();
        Ok(())
    }

    fn api_key(&self) -> Result<String> {
        let stored = self.inner.key.lock().unwrap_or_else(|e| e.into_inner()).clone();
        stored.or_else(|| self.env_key()).ok_or_else(key_missing)
    }

    /// Validate against the API, then persist. A 401/403 is rejected (`curseforge_key_invalid`,
    /// nothing stored); network trouble does not block saving.
    pub async fn set_key(&self, key: &str) -> Result<()> {
        let key = key.trim();
        if !valid_key_format(key) {
            return Err(key_invalid());
        }
        match self.send(key, Method::GET, &format!("/games/{GAME_ID}"), &[], None).await {
            Err(e) if e.is_cf("curseforge_key_invalid") => return Err(e),
            Err(e) => tracing::warn!("could not verify CurseForge key now ({e}); saving anyway"),
            Ok(_) => {}
        }
        let bytes = serde_json::to_vec_pretty(&KeyFile { api_key: key.to_string() })?;
        write_atomic(&self.inner.key_path, &bytes).await?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.inner.key_path, std::fs::Permissions::from_mode(0o600));
        }
        *self.inner.key.lock().unwrap_or_else(|e| e.into_inner()) = Some(key.to_string());
        self.inner.cache.lock().unwrap_or_else(|e| e.into_inner()).clear();
        Ok(())
    }

    pub async fn clear_key(&self) -> Result<()> {
        *self.inner.key.lock().unwrap_or_else(|e| e.into_inner()) = None;
        match tokio::fs::remove_file(&self.inner.key_path).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        }
    }

    async fn call(&self, method: Method, path: &str, query: &[(&str, String)], body: Option<&Value>) -> Result<Value> {
        let own = self.api_key();
        let proxy = self.proxy();
        match (own, proxy) {
            (Ok(key), None) => self.send(&key, method, path, query, body).await,
            // The player's own key first; if CurseForge refuses it, the server catalog is the fallback.
            (Ok(key), Some((base, token))) => match self.send(&key, method.clone(), path, query, body).await {
                Err(e) if e.is_cf("curseforge_key_invalid") => self.send_to(&base, &token, method, path, query, body).await,
                other => other,
            },
            (Err(_), Some((base, token))) => self.send_to(&base, &token, method, path, query, body).await,
            (Err(e), None) => Err(e),
        }
    }

    /// One API call with retries (429 / 5xx / connect / timeout) and exponential backoff.
    async fn send(
        &self,
        key: &str,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<&Value>,
    ) -> Result<Value> {
        self.send_to(&self.inner.base, key, method, path, query, body).await
    }

    async fn send_to(
        &self,
        base: &str,
        key: &str,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Option<&Value>,
    ) -> Result<Value> {
        let url = format!("{}{}", base, path);
        let mut hv = HeaderValue::from_str(key).map_err(|_| key_invalid())?;
        hv.set_sensitive(true);
        let mut attempt = 0u32;
        loop {
            let mut req = self
                .inner
                .http
                .request(method.clone(), &url)
                .query(query)
                .header(ACCEPT, "application/json")
                .header("x-api-key", hv.clone());
            if let Some(b) = body {
                req = req.json(b);
            }
            let wait = self.inner.retry_base * 2u32.pow(attempt.min(5));
            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    if status.is_success() {
                        // A connection that drops mid-body is as transient as one that never opens.
                        match resp.bytes().await {
                            Ok(bytes) => return Ok(serde_json::from_slice(&bytes)?),
                            Err(e) if attempt + 1 < MAX_ATTEMPTS => {
                                tracing::warn!("curseforge answer cut short ({e}), retrying");
                                tokio::time::sleep(wait).await;
                                attempt += 1;
                                continue;
                            }
                            Err(e) => return Err(e.into()),
                        }
                    }
                    match status.as_u16() {
                        401 | 403 => return Err(key_invalid()),
                        404 => return Err(Error::NotFound(format!("curseforge {path}"))),
                        429 | 500..=599 if attempt + 1 < MAX_ATTEMPTS => {
                            let hinted = resp
                                .headers()
                                .get(RETRY_AFTER)
                                .and_then(|v| v.to_str().ok())
                                .and_then(|v| v.parse::<u64>().ok())
                                .map(|s| Duration::from_secs(s.min(10)));
                            tokio::time::sleep(hinted.map_or(wait, |h| h.max(wait))).await;
                            attempt += 1;
                        }
                        429 | 500..=599 => {
                            return Err(Error::cf("curseforge_unavailable", format!("HTTP {status}, try again later")))
                        }
                        other => return Err(Error::cf(&format!("curseforge_http_{other}"), "request rejected")),
                    }
                }
                Err(e) if (e.is_timeout() || e.is_connect() || e.is_request()) && attempt + 1 < MAX_ATTEMPTS => {
                    tracing::warn!("curseforge request failed ({e}), retrying");
                    tokio::time::sleep(wait).await;
                    attempt += 1;
                }
                Err(e) => return Err(e.into()),
            }
        }
    }

    // ----- catalog -----

    pub async fn search(
        &self,
        kind: CfKind,
        query: &str,
        mc_version: Option<&str>,
        loader: Option<Loader>,
        sort: CfSort,
        page: u32,
    ) -> Result<CfSearchResult> {
        if !self.has_key() {
            return Err(key_missing());
        }
        let query = query.trim();
        if query.chars().count() > 100 {
            return Err(Error::Invalid("search text too long".into()));
        }
        if let Some(v) = mc_version {
            crate::loader::validate_token(v)?;
        }
        let index = page.saturating_mul(PAGE_SIZE);
        if index + PAGE_SIZE > 10_000 {
            return Err(Error::Invalid("page out of range".into()));
        }
        let mut q: Vec<(&str, String)> = vec![
            ("gameId", GAME_ID.to_string()),
            ("classId", kind.class_id().to_string()),
            ("sortField", sort.field().to_string()),
            ("sortOrder", sort.order().to_string()),
            ("index", index.to_string()),
            ("pageSize", PAGE_SIZE.to_string()),
        ];
        if !query.is_empty() {
            q.push(("searchFilter", query.to_string()));
        }
        if let Some(v) = mc_version {
            q.push(("gameVersion", v.to_string()));
        }
        match loader.filter(|_| kind.uses_loader()) {
            // Quilt runs Fabric mods too, so both are searched.
            Some(Loader::Quilt) => q.push(("modLoaderTypes", "[Quilt,Fabric]".into())),
            other => {
                if let Some(t) = other.and_then(loader_type) {
                    q.push(("modLoaderType", t.to_string()));
                }
            }
        }
        let cache_key = format!("{q:?}");
        {
            let cache = self.inner.cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((at, hit)) = cache.get(&cache_key) {
                if at.elapsed() < SEARCH_TTL {
                    return Ok(hit.clone());
                }
            }
        }
        let v = self.call(Method::GET, "/mods/search", &q, None).await?;
        let page: RawPage<Vec<RawMod>> = serde_json::from_value(v)?;
        let n = page.data.len() as u32;
        let out = CfSearchResult {
            total: page.pagination.map_or(n, |p| p.total_count),
            projects: page.data.into_iter().map(CfProject::from).collect(),
        };
        let mut cache = self.inner.cache.lock().unwrap_or_else(|e| e.into_inner());
        if cache.len() >= SEARCH_CACHE_MAX {
            cache.retain(|_, (at, _)| at.elapsed() < SEARCH_TTL);
            if cache.len() >= SEARCH_CACHE_MAX {
                cache.clear();
            }
        }
        cache.insert(cache_key, (Instant::now(), out.clone()));
        Ok(out)
    }

    pub async fn get_project(&self, id: u32) -> Result<CfProject> {
        let v = self.call(Method::GET, &format!("/mods/{id}"), &[], None).await?;
        let r: RawPage<RawMod> = serde_json::from_value(v)?;
        Ok(r.data.into())
    }

    /// Batch lookup (`POST /mods`). Unknown ids are simply absent.
    pub async fn get_projects(&self, ids: &[u32]) -> Result<HashMap<u32, CfProject>> {
        let mut out = HashMap::new();
        for chunk in ids.chunks(BATCH) {
            let v = self
                .call(Method::POST, "/mods", &[], Some(&json!({ "modIds": chunk, "filterPcOnly": true })))
                .await?;
            let r: RawPage<Vec<RawMod>> = serde_json::from_value(v)?;
            for m in r.data {
                let p = CfProject::from(m);
                out.insert(p.id, p);
            }
        }
        Ok(out)
    }

    /// Project description as HTML.
    pub async fn get_description(&self, id: u32) -> Result<String> {
        let v = self.call(Method::GET, &format!("/mods/{id}/description"), &[], None).await?;
        Ok(v.get("data").and_then(Value::as_str).unwrap_or_default().to_string())
    }

    /// Files of a project, optionally filtered by Minecraft version and loader.
    pub async fn list_files(&self, project_id: u32, mc_version: Option<&str>, loader: Option<Loader>) -> Result<Vec<CfFile>> {
        if let Some(v) = mc_version {
            crate::loader::validate_token(v)?;
        }
        let mut out: Vec<CfFile> = Vec::new();
        let mut index = 0u32;
        for _ in 0..8 {
            let mut q: Vec<(&str, String)> =
                vec![("index", index.to_string()), ("pageSize", FILES_PAGE.to_string())];
            if let Some(v) = mc_version {
                q.push(("gameVersion", v.to_string()));
            }
            // The files endpoint takes one loader only; Quilt also wants Fabric files, filtered below.
            if let Some(t) = loader.filter(|l| *l != Loader::Quilt).and_then(loader_type) {
                q.push(("modLoaderType", t.to_string()));
            }
            let v = self.call(Method::GET, &format!("/mods/{project_id}/files"), &q, None).await?;
            let page: RawPage<Vec<RawFile>> = serde_json::from_value(v)?;
            let n = page.data.len() as u32;
            let total = page.pagination.map_or(0, |p| p.total_count);
            out.extend(page.data.into_iter().map(|f| {
                let mut f = CfFile::from(f);
                if f.project_id == 0 {
                    f.project_id = project_id;
                }
                f
            }));
            index += n;
            if n == 0 || n < FILES_PAGE || index >= total {
                break;
            }
        }
        if loader == Some(Loader::Quilt) {
            out.retain(|f| has_tag(f, "Quilt") || has_tag(f, "Fabric"));
        }
        Ok(out)
    }

    pub async fn get_file(&self, project_id: u32, file_id: u32) -> Result<CfFile> {
        let v = self.call(Method::GET, &format!("/mods/{project_id}/files/{file_id}"), &[], None).await?;
        let r: RawPage<RawFile> = serde_json::from_value(v)?;
        let mut f = CfFile::from(r.data);
        if f.project_id == 0 {
            f.project_id = project_id;
        }
        Ok(f)
    }

    /// Batch lookup (`POST /mods/files`). Removed files are simply absent.
    pub async fn get_files(&self, file_ids: &[u32]) -> Result<Vec<CfFile>> {
        let mut out = Vec::new();
        for chunk in file_ids.chunks(BATCH) {
            let v = self.call(Method::POST, "/mods/files", &[], Some(&json!({ "fileIds": chunk }))).await?;
            let r: RawPage<Vec<RawFile>> = serde_json::from_value(v)?;
            out.extend(r.data.into_iter().map(CfFile::from));
        }
        Ok(out)
    }

    /// The API's own download-url endpoint. Informational: install paths only trust the
    /// `downloadUrl` already present on the file and never use this to override a block.
    pub async fn get_download_url(&self, project_id: u32, file_id: u32) -> Result<Option<String>> {
        let v = self
            .call(Method::GET, &format!("/mods/{project_id}/files/{file_id}/download-url"), &[], None)
            .await?;
        Ok(v.get("data").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string))
    }

    /// Which CurseForge file each fingerprint belongs to: `(fingerprint, project id, file id)`.
    pub(crate) async fn fingerprint_matches(&self, prints: &[u32]) -> Result<Vec<(u32, u32, u32)>> {
        let mut out = Vec::new();
        for chunk in prints.chunks(BATCH) {
            let v = self.call(Method::POST, "/fingerprints", &[], Some(&json!({ "fingerprints": chunk }))).await?;
            for m in v["data"]["exactMatches"].as_array().into_iter().flatten() {
                let n = |x: &Value| x.as_u64().and_then(|n| u32::try_from(n).ok());
                if let (Some(print), Some(project), Some(file)) = (n(&m["file"]["fileFingerprint"]), n(&m["file"]["modId"]), n(&m["file"]["id"])) {
                    out.push((print, project, file));
                }
            }
        }
        Ok(out)
    }

    /// File id of the server pack the author published for this modpack file.
    pub(crate) async fn server_pack_id(&self, project_id: u32, file_id: u32) -> Result<Option<u32>> {
        let v = self.call(Method::GET, &format!("/mods/{project_id}/files/{file_id}"), &[], None).await?;
        Ok(v["data"]["serverPackFileId"].as_u64().and_then(|n| u32::try_from(n).ok()).filter(|n| *n > 0))
    }

    pub async fn compatible_file(&self, project_id: u32, mc: &str, loader: Loader) -> Result<Option<CfFile>> {
        let files = self.list_files(project_id, Some(mc), Some(loader)).await?;
        Ok(select_compatible(&files, mc, loader).cloned())
    }

    pub(crate) fn check_cdn(&self, url: &str, hosts: &[&str]) -> Result<()> {
        if self.inner.allow_any_host.load(Ordering::Relaxed) {
            return Ok(());
        }
        let rest = url
            .strip_prefix("https://")
            .ok_or_else(|| Error::Invalid(format!("download url must be https: {url}")))?;
        let host = rest.split(['/', '?', '#']).next().unwrap_or("").split('@').next_back().unwrap_or("");
        let host = host.split(':').next().unwrap_or("").to_ascii_lowercase();
        if hosts.iter().any(|h| host == *h || host.ends_with(&format!(".{h}"))) {
            Ok(())
        } else {
            Err(Error::Invalid(format!("untrusted download host: {host}")))
        }
    }
}

#[async_trait]
impl FileLookup for CfClient {
    async fn compatible(&self, project_id: u32, mc: &str, loader: Loader) -> Result<Option<CfFile>> {
        self.compatible_file(project_id, mc, loader).await
    }
}

fn loader_type(l: Loader) -> Option<u8> {
    match l {
        Loader::Forge => Some(1),
        Loader::Fabric => Some(4),
        Loader::NeoForge => Some(6),
        Loader::Quilt => Some(5),
        Loader::Vanilla => None,
    }
}

fn loader_tag(l: Loader) -> &'static str {
    match l {
        Loader::Forge => "Forge",
        Loader::Fabric => "Fabric",
        Loader::NeoForge => "NeoForge",
        Loader::Quilt => "Quilt",
        Loader::Vanilla => "",
    }
}

// ---------------------------------------------------------------------------
// Pure logic (unit tested)
// ---------------------------------------------------------------------------

fn release_rank(r: ReleaseType) -> u8 {
    match r {
        ReleaseType::Release => 3,
        ReleaseType::Beta => 2,
        ReleaseType::Alpha => 1,
    }
}

/// Best file for `mc` + `loader`: any release beats any beta beats any alpha, then the
/// newest upload wins.
pub fn select_compatible<'a>(files: &'a [CfFile], mc: &str, loader: Loader) -> Option<&'a CfFile> {
    // Quilt runs Fabric mods: they are the second choice when a project has no Quilt build.
    if loader == Loader::Quilt {
        return select_tagged(files, mc, loader_tag(loader)).or_else(|| select_tagged(files, mc, loader_tag(Loader::Fabric)));
    }
    select_tagged(files, mc, loader_tag(loader))
}

fn has_tag(f: &CfFile, tag: &str) -> bool {
    f.game_versions.iter().any(|v| v.eq_ignore_ascii_case(tag))
}

fn select_tagged<'a>(files: &'a [CfFile], mc: &str, tag: &str) -> Option<&'a CfFile> {
    files
        .iter()
        .filter(|f| !f.is_server_pack)
        .filter(|f| f.game_versions.iter().any(|v| v == mc))
        .filter(|f| tag.is_empty() || has_tag(f, tag))
        .max_by(|a, b| {
            (release_rank(a.release_type), &a.date, a.id).cmp(&(release_rank(b.release_type), &b.date, b.id))
        })
}

/// Latest non-server-pack file of a modpack project, any Minecraft version.
pub fn select_pack_file(files: &[CfFile]) -> Option<&CfFile> {
    files.iter().filter(|f| !f.is_server_pack).max_by(|a, b| {
        (release_rank(a.release_type), &a.date, a.id).cmp(&(release_rank(b.release_type), &b.date, b.id))
    })
}

/// `neoforge-21.1.77` / `forge-47.3.0` / `fabric-0.16.9` -> (loader, build).
pub fn parse_loader_id(id: &str) -> Result<(Loader, String)> {
    let (name, ver) = id
        .split_once('-')
        .ok_or_else(|| Error::Invalid(format!("bad modLoader id: {id}")))?;
    let loader = match name.parse::<Loader>() {
        Ok(l) if l != Loader::Vanilla => l,
        _ => return Err(Error::Unsupported(format!("mod loader '{}' is not supported", name.to_ascii_lowercase()))),
    };
    crate::loader::validate_token(ver)?;
    Ok((loader, ver.to_string()))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackLoader {
    pub id: String,
    #[serde(default)]
    pub primary: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackMinecraft {
    pub version: String,
    #[serde(default)]
    pub mod_loaders: Vec<PackLoader>,
    #[serde(default)]
    pub recommended_ram: Option<u32>,
}

#[derive(Debug, Deserialize)]
pub struct PackFile {
    #[serde(rename = "projectID")]
    pub project_id: u32,
    #[serde(rename = "fileID")]
    pub file_id: u32,
    #[serde(default = "yes")]
    pub required: bool,
}

fn yes() -> bool {
    true
}

fn overrides_default() -> String {
    "overrides".into()
}

/// CurseForge `manifest.json`.
#[derive(Debug, Deserialize)]
pub struct PackManifest {
    pub minecraft: PackMinecraft,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub files: Vec<PackFile>,
    #[serde(default = "overrides_default")]
    pub overrides: String,
}

pub fn parse_pack_manifest(bytes: &[u8]) -> Result<PackManifest> {
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(bytes);
    let m: PackManifest = serde_json::from_slice(bytes)?;
    crate::loader::validate_token(&m.minecraft.version)?;
    Ok(m)
}

/// Primary loader (else the first); none = vanilla.
pub fn pick_pack_loader(mc: &PackMinecraft) -> Result<(Loader, Option<String>)> {
    let chosen = mc.mod_loaders.iter().find(|l| l.primary).or_else(|| mc.mod_loaders.first());
    match chosen {
        None => Ok((Loader::Vanilla, None)),
        Some(l) => {
            let (loader, v) = parse_loader_id(&l.id)?;
            Ok((loader, Some(v)))
        }
    }
}

#[async_trait]
pub trait FileLookup: Send + Sync {
    async fn compatible(&self, project_id: u32, mc: &str, loader: Loader) -> Result<Option<CfFile>>;
}

#[derive(Debug, Clone)]
pub struct PlanItem {
    pub file: CfFile,
    pub auto_dependency: bool,
}

#[derive(Debug, Default)]
pub struct InstallPlan {
    pub items: Vec<PlanItem>,
    pub unresolved: Vec<u32>,
}

/// Breadth-first resolution of required dependencies. Each project is visited once
/// (cycles terminate) and recursion stops at `max_depth`. `installed` projects are skipped.
pub async fn plan_install(
    lookup: &dyn FileLookup,
    root: CfFile,
    mc: &str,
    loader: Loader,
    installed: &HashSet<u32>,
    max_depth: u32,
) -> Result<InstallPlan> {
    let mut visited: HashSet<u32> = installed.clone();
    visited.insert(root.project_id);
    let mut plan = InstallPlan::default();
    let mut queue: VecDeque<(CfFile, u32)> = VecDeque::new();
    plan.items.push(PlanItem { file: root.clone(), auto_dependency: false });
    queue.push_back((root, 0));
    while let Some((file, depth)) = queue.pop_front() {
        for dep in file.dependencies.iter().filter(|d| d.relation == Relation::Required) {
            if !visited.insert(dep.project_id) {
                continue;
            }
            if depth + 1 > max_depth {
                plan.unresolved.push(dep.project_id);
                continue;
            }
            match lookup.compatible(dep.project_id, mc, loader).await {
                Ok(Some(f)) => {
                    plan.items.push(PlanItem { file: f.clone(), auto_dependency: true });
                    queue.push_back((f, depth + 1));
                }
                Ok(None) | Err(Error::NotFound(_)) => plan.unresolved.push(dep.project_id),
                Err(e) => return Err(e),
            }
        }
    }
    Ok(plan)
}

fn folder_for_class(class_id: Option<u32>) -> &'static str {
    match class_id {
        Some(CLASS_RESOURCEPACKS) => "resourcepacks",
        Some(CLASS_SHADERS) => "shaderpacks",
        _ => "mods",
    }
}

fn valid_folder(f: &str) -> bool {
    matches!(f, "mods" | "resourcepacks" | "shaderpacks")
}

/// File names come from the network: a plain, short name only.
fn safe_file_name(name: &str) -> Result<()> {
    let ok = !name.is_empty()
        && name.len() <= 200
        && name != "."
        && name != ".."
        && !name.starts_with('.')
        && !name.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'));
    if ok {
        Ok(())
    } else {
        Err(Error::Invalid(format!("unsafe file name: {name}")))
    }
}

/// Relative archive path: no traversal, no absolute/drive paths, no `:` (NTFS streams).
fn safe_rel(rel: &str) -> Result<()> {
    Paths::join_safe(Path::new(""), rel)?;
    if rel.contains(':') {
        return Err(Error::Invalid(format!("unsafe path: {rel}")));
    }
    Ok(())
}

fn clamp_name(name: &str) -> String {
    let mut out = String::new();
    for c in name.trim().chars() {
        if out.len() + c.len_utf8() > 64 {
            break;
        }
        out.push(c);
    }
    out
}

fn file_page_url(p: Option<&CfProject>, project_id: u32, file_id: u32) -> String {
    match p {
        Some(p) if !p.website_url.is_empty() && !p.website_url.ends_with(&format!("/projects/{project_id}")) => {
            format!("{}/files/{file_id}", p.website_url.trim_end_matches('/'))
        }
        _ => format!("https://www.curseforge.com/projects/{project_id}"),
    }
}

// ----- zip helpers (blocking; call through spawn_blocking) -----

fn zip_read_entry(zip_path: &Path, name: &str) -> Result<Vec<u8>> {
    let mut z = zip::ZipArchive::new(std::fs::File::open(zip_path)?)?;
    let idx = (0..z.len())
        .find(|&i| z.by_index_raw(i).map(|e| e.name().is_ok_and(|n| n.replace('\\', "/") == name)).unwrap_or(false))
        .ok_or_else(|| Error::NotFound(format!("{name} in archive")))?;
    let e = z.by_index(idx)?;
    let mut buf = Vec::new();
    e.take(MAX_MANIFEST_BYTES + 1).read_to_end(&mut buf)?;
    if buf.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(Error::Invalid(format!("{name} is too large")));
    }
    Ok(buf)
}

/// Extract `<prefix>/...` into `dest`. Any entry that would escape `dest` aborts the whole
/// extraction (zip-slip); symlinks are skipped; total size and entry count are capped.
pub(crate) fn zip_extract_prefix(zip_path: &Path, prefix: &str, dest: &Path) -> Result<u32> {
    let prefix = prefix.trim_matches('/');
    if prefix.is_empty() {
        return Err(Error::Invalid("empty overrides folder".into()));
    }
    safe_rel(prefix)?;
    let want = format!("{prefix}/");
    let mut z = zip::ZipArchive::new(std::fs::File::open(zip_path)?)?;
    let mut budget = MAX_EXTRACT_BYTES;
    let mut files = 0u32;
    for i in 0..z.len() {
        let mut e = z.by_index(i)?;
        let name = e.name()?.replace('\\', "/");
        let Some(rel) = name.strip_prefix(&want) else { continue };
        if rel.is_empty() {
            continue;
        }
        safe_rel(rel)?;
        if e.unix_mode().is_some_and(|m| m & 0o170000 == 0o120000) {
            continue;
        }
        let out = Paths::join_safe(dest, rel)?;
        if e.is_dir() {
            std::fs::create_dir_all(&out)?;
            continue;
        }
        files += 1;
        if files > MAX_EXTRACT_ENTRIES {
            return Err(Error::Invalid("archive has too many files".into()));
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut f = std::fs::File::create(&out)?;
        let copied = std::io::copy(&mut (&mut e).take(budget + 1), &mut f)?;
        if copied > budget {
            return Err(Error::Invalid("archive expands beyond the size limit".into()));
        }
        budget -= copied;
    }
    Ok(files)
}

// ----- per-instance state -----

#[derive(Default, Serialize, Deserialize)]
struct ModsFile {
    #[serde(default)]
    mods: Vec<InstalledMod>,
}

#[derive(Default, Serialize, Deserialize)]
struct PendingFile {
    #[serde(default)]
    files: Vec<BlockedFile>,
}

async fn read_state<T: DeserializeOwned + Default>(path: &Path) -> T {
    match tokio::fs::read(path).await {
        Ok(b) => serde_json::from_slice(&b).unwrap_or_else(|e| {
            tracing::warn!("ignoring corrupt {}: {e}", path.display());
            T::default()
        }),
        Err(_) => T::default(),
    }
}

async fn write_state<T: Serialize>(path: &Path, v: &T) -> Result<()> {
    write_atomic(path, &serde_json::to_vec_pretty(v)?).await
}

fn mods_json(paths: &Paths, id: &str) -> Result<PathBuf> {
    Ok(paths.instance_dir(id)?.join("mods.json"))
}

fn pending_json(paths: &Paths, id: &str) -> Result<PathBuf> {
    Ok(paths.instance_dir(id)?.join("pending_manual.json"))
}

fn upsert(list: &mut Vec<InstalledMod>, m: InstalledMod) {
    list.retain(|x| !(x.project_id == m.project_id && x.folder == m.folder));
    list.push(m);
}

fn send_stage(tx: &Option<ProgressTx>, stage: &str, message: impl Into<String>) {
    if let Some(tx) = tx {
        let _ = tx.send(Progress { stage: stage.into(), message: Some(message.into()), ..Default::default() });
    }
}

// ---------------------------------------------------------------------------
// Installation (LauncherCore)
// ---------------------------------------------------------------------------

struct Item {
    file: CfFile,
    folder: &'static str,
    auto: bool,
}

#[derive(Default)]
struct Placed {
    installed: Vec<InstalledMod>,
    blocked: Vec<BlockedFile>,
    failed: Vec<FailedFile>,
}

impl LauncherCore {
    // ----- key / catalog -----

    pub async fn cf_set_key(&self, key: &str) -> Result<()> {
        self.cf.set_key(key).await
    }

    pub async fn cf_clear_key(&self) -> Result<()> {
        self.cf.clear_key().await
    }

    pub fn cf_has_key(&self) -> bool {
        self.cf.has_key()
    }

    /// Use the Litoral server's catalog proxy (`base` = its `/cf/v1` root) with the signed-in account's
    /// token; `None` stops using it. A key of the player's own is still tried first.
    pub fn cf_use_proxy(&self, proxy: Option<(String, String)>) -> Result<()> {
        self.cf.set_proxy(proxy)
    }

    pub async fn cf_search(
        &self,
        kind: CfKind,
        query: &str,
        mc_version: Option<&str>,
        loader: Option<Loader>,
        sort: CfSort,
        page: u32,
    ) -> Result<CfSearchResult> {
        self.cf.search(kind, query, mc_version, loader, sort, page).await
    }

    pub async fn cf_list_files(&self, project_id: u32, mc_version: Option<&str>, loader: Option<Loader>) -> Result<Vec<CfFile>> {
        self.cf.list_files(project_id, mc_version, loader).await
    }

    pub async fn cf_description(&self, project_id: u32) -> Result<String> {
        self.cf.get_description(project_id).await
    }

    // ----- installed mods -----

    pub async fn cf_list_installed_mods(&self, instance_id: &str) -> Result<Vec<InstalledMod>> {
        instance::get(&self.paths, instance_id).await?;
        let mut f: ModsFile = read_state(&mods_json(&self.paths, instance_id)?).await;
        f.mods.sort_by_key(|m| m.project_name.to_lowercase());
        Ok(f.mods)
    }

    pub async fn cf_remove_mod(&self, instance_id: &str, project_id: u32) -> Result<InstalledMod> {
        self.require_java_instance(instance_id, "mods").await?;
        instance::get(&self.paths, instance_id).await?;
        let _g = self.cf.inner.state_lock.lock().await;
        let path = mods_json(&self.paths, instance_id)?;
        let mut f: ModsFile = read_state(&path).await;
        let pos = f
            .mods
            .iter()
            .position(|m| m.project_id == project_id)
            .ok_or_else(|| Error::NotFound(format!("mod {project_id} in instance {instance_id}")))?;
        let m = f.mods.remove(pos);
        // Saved before anything is deleted, so a removal can be undone.
        let mut set = modbackup::BackupSet::new(&self.paths, instance_id, modbackup::REASON_REMOVE)?;
        set.add_cf(&m).await?;
        if valid_folder(&m.folder) && safe_file_name(&m.file_name).is_ok() {
            let jar = self.paths.game_dir(instance_id)?.join(&m.folder).join(&m.file_name);
            match tokio::fs::remove_file(jar).await {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e.into()),
            }
        }
        write_state(&path, &f).await?;
        self.commit_backup(instance_id, set).await;
        Ok(m)
    }

    // ----- install a single mod -----

    /// Installs the newest compatible file (or `file_id`) of a mod plus its required
    /// dependencies. Mods already tracked are not duplicated; the same project with a
    /// different file is replaced (update).
    pub async fn cf_install_mod(
        &self,
        instance_id: &str,
        project_id: u32,
        file_id: Option<u32>,
        tx: Option<ProgressTx>,
    ) -> Result<ModInstallResult> {
        self.require_java_instance(instance_id, "mods").await?;
        let mut set = modbackup::BackupSet::new(&self.paths, instance_id, modbackup::REASON_UPDATE)?;
        let out = self.cf_install_mod_into(instance_id, project_id, file_id, true, tx, &mut set).await;
        self.commit_backup(instance_id, set).await;
        out
    }

    /// Exactly this file and nothing else: the caller already has the whole list, dependencies included.
    pub(crate) async fn cf_install_exact(&self, instance_id: &str, project_id: u32, file_id: u32) -> Result<ModInstallResult> {
        let mut set = modbackup::BackupSet::new(&self.paths, instance_id, modbackup::REASON_UPDATE)?;
        let out = self.cf_install_mod_into(instance_id, project_id, Some(file_id), false, None, &mut set).await;
        self.commit_backup(instance_id, set).await;
        out
    }

    /// Like `cf_install_mod`, saving what it replaces into `set`.
    async fn cf_install_mod_into(
        &self,
        instance_id: &str,
        project_id: u32,
        file_id: Option<u32>,
        dependencies: bool,
        tx: Option<ProgressTx>,
        set: &mut modbackup::BackupSet,
    ) -> Result<ModInstallResult> {
        self.control.check()?;
        let inst = instance::get(&self.paths, instance_id).await?;
        // Resource packs and shaders work on any instance and have no loader; only mods need one.
        let class = self.cf.get_projects(&[project_id]).await?.get(&project_id).and_then(|p| p.class_id);
        let needs_loader = !matches!(class, Some(CLASS_RESOURCEPACKS) | Some(CLASS_SHADERS));
        let loader = if needs_loader { inst.loader } else { Loader::Vanilla };
        if needs_loader && inst.loader == Loader::Vanilla {
            return Err(Error::cf("curseforge_vanilla_instance", "this instance has no mod loader; change it first"));
        }
        let game_dir = self.paths.game_dir(instance_id)?;
        let existing: ModsFile = read_state(&mods_json(&self.paths, instance_id)?).await;
        let installed_ids: HashSet<u32> = existing.mods.iter().map(|m| m.project_id).collect();

        let root = match file_id {
            Some(fid) => self.cf.get_file(project_id, fid).await?,
            None => self.cf.compatible_file(project_id, &inst.mc_version, loader).await?.ok_or_else(|| {
                Error::cf(
                    "curseforge_no_compatible_file",
                    format!("no {} file for Minecraft {} (project {project_id})", if needs_loader { inst.loader.to_string() } else { "compatible".into() }, inst.mc_version),
                )
            })?,
        };
        let mut skip = installed_ids.clone();
        skip.remove(&project_id);
        let plan = plan_install(&self.cf, root, &inst.mc_version, loader, &skip, if dependencies { MAX_DEP_DEPTH } else { 0 }).await?;

        let ids: Vec<u32> = plan.items.iter().map(|i| i.file.project_id).collect();
        let projects = self.cf.get_projects(&ids).await?;
        let items: Vec<Item> = plan
            .items
            .into_iter()
            .map(|p| Item {
                folder: folder_for_class(projects.get(&p.file.project_id).and_then(|x| x.class_id)),
                file: p.file,
                auto: p.auto_dependency,
            })
            .collect();

        // Copy what is about to be replaced, and remember which files are new (to clean up a cancel).
        let mut replaced = Vec::new();
        let mut fresh = Vec::new();
        for it in &items {
            let old = existing.mods.iter().find(|m| m.project_id == it.file.project_id && m.folder == it.folder);
            if let Some(old) = old.filter(|m| m.file_id != it.file.id) {
                set.add_cf(old).await?;
                replaced.push(old.clone());
            }
            if safe_file_name(&it.file.file_name).is_ok() {
                let path = game_dir.join(it.folder).join(&it.file.file_name);
                if tokio::fs::metadata(&path).await.is_err() {
                    fresh.push(path);
                }
            }
        }

        let placed = match self.place_items(&game_dir, items, &projects, Tracker::new("mods", tx)).await {
            Ok(p) => p,
            Err(e) => {
                for path in fresh {
                    let _ = tokio::fs::remove_file(path).await;
                }
                for old in &replaced {
                    set.revert_cf(old).await;
                }
                return Err(e);
            }
        };
        for old in &replaced {
            if !placed.installed.iter().any(|m| m.project_id == old.project_id && m.folder == old.folder) {
                set.revert_cf(old).await;
            }
        }

        let _g = self.cf.inner.state_lock.lock().await;
        let mpath = mods_json(&self.paths, instance_id)?;
        let mut state: ModsFile = read_state(&mpath).await;
        for m in &placed.installed {
            // Replacing an older file of the same project: drop the stale jar.
            if let Some(old) = state
                .mods
                .iter()
                .find(|o| o.project_id == m.project_id && o.folder == m.folder && o.file_name != m.file_name)
            {
                if valid_folder(&old.folder) && safe_file_name(&old.file_name).is_ok() {
                    let _ = tokio::fs::remove_file(game_dir.join(&old.folder).join(&old.file_name)).await;
                }
            }
            upsert(&mut state.mods, m.clone());
        }
        write_state(&mpath, &state).await?;
        self.add_pending(instance_id, &placed.blocked).await?;
        Ok(ModInstallResult {
            installed: placed.installed,
            blocked_files: placed.blocked,
            failed_files: placed.failed,
            unresolved_dependencies: plan.unresolved,
        })
    }

    async fn add_pending(&self, instance_id: &str, blocked: &[BlockedFile]) -> Result<()> {
        if blocked.is_empty() {
            return Ok(());
        }
        let path = pending_json(&self.paths, instance_id)?;
        let mut p: PendingFile = read_state(&path).await;
        for b in blocked {
            p.files.retain(|x| x.file_id != b.file_id);
            p.files.push(b.clone());
        }
        write_state(&path, &p).await
    }

    /// Download what the terms allow; report the rest. Never builds CDN URLs by hand.
    async fn place_items(
        &self,
        game_dir: &Path,
        items: Vec<Item>,
        projects: &HashMap<u32, CfProject>,
        tracker: Arc<Tracker>,
    ) -> Result<Placed> {
        let mut out = Placed::default();
        let mut tasks = Vec::new();
        let mut accepted: Vec<(PathBuf, InstalledMod)> = Vec::new();
        for it in items {
            let f = it.file;
            let proj = projects.get(&f.project_id);
            let pname = proj.map(|p| p.name.clone()).filter(|n| !n.is_empty()).unwrap_or_else(|| f.display_name.clone());
            let denied = proj.is_some_and(|p| p.allow_mod_distribution == Some(false));
            let Some(url) = f.download_url.clone().filter(|_| !denied) else {
                out.blocked.push(BlockedFile {
                    project_id: f.project_id,
                    file_id: f.id,
                    name: pname,
                    file_name: f.file_name.clone(),
                    website_url: file_page_url(proj, f.project_id, f.id),
                    sha1: f.sha1.clone(),
                    folder: it.folder.to_string(),
                });
                continue;
            };
            let check = safe_file_name(&f.file_name).and_then(|()| self.cf.check_cdn(&url, DOWNLOAD_HOSTS));
            if let Err(e) = check {
                out.failed.push(FailedFile { project_id: f.project_id, file_id: f.id, name: pname, reason: e.to_string() });
                continue;
            }
            let path = game_dir.join(it.folder).join(&f.file_name);
            tasks.push(DownloadTask {
                url,
                path: path.clone(),
                sha1: f.sha1.clone(),
                size: (f.file_length > 0).then_some(f.file_length),
            });
            accepted.push((
                path,
                InstalledMod {
                    project_id: f.project_id,
                    file_id: f.id,
                    file_name: f.file_name,
                    project_name: pname,
                    auto_dependency: it.auto,
                    folder: it.folder.to_string(),
                    sha1: f.sha1,
                },
            ));
        }
        let mut failures = self.downloader.download_all_lenient(tasks, tracker.clone()).await;
        self.control.check()?;
        if !failures.is_empty() {
            // Throttled CDN or a flaky line: one calmer pass over what is left.
            let again = failures.into_iter().map(|(t, _)| t).collect();
            failures = self.downloader.gentle().download_all_lenient(again, tracker).await;
        }
        // Failed or author-blocked files that are also published on Modrinth come from there.
        let failures = self.mirror_failures(failures).await;
        self.mirror_blocked(game_dir, &mut out, &mut accepted).await;
        self.control.check()?;
        let failed_paths: HashMap<PathBuf, String> =
            failures.into_iter().map(|(t, e)| (t.path, e.to_string())).collect();
        for (path, m) in accepted {
            match failed_paths.get(&path) {
                Some(reason) => out.failed.push(FailedFile {
                    project_id: m.project_id,
                    file_id: m.file_id,
                    name: m.project_name,
                    reason: reason.clone(),
                }),
                None => out.installed.push(m),
            }
        }
        Ok(out)
    }

    // ----- manual files for blocked downloads -----

    /// Places files the user downloaded by hand (e.g. into their Downloads folder) that
    /// match a pending blocked file by SHA-1 (preferred) or by name (browsers add " (1)").
    pub async fn cf_import_manual_files(&self, instance_id: &str, dir: &Path) -> Result<ManualImportResult> {
        self.require_java_instance(instance_id, "mods").await?;
        instance::get(&self.paths, instance_id).await?;
        let game_dir = self.paths.game_dir(instance_id)?;
        let _g = self.cf.inner.state_lock.lock().await;
        let ppath = pending_json(&self.paths, instance_id)?;
        let mut pending: PendingFile = read_state(&ppath).await;
        if pending.files.is_empty() {
            return Ok(ManualImportResult { imported: vec![], remaining: vec![] });
        }

        // Candidates in the folder (top level only).
        let mut cands: Vec<(PathBuf, String)> = Vec::new();
        let mut rd = tokio::fs::read_dir(dir).await.map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => Error::NotFound(format!("folder {}", dir.display())),
            _ => e.into(),
        })?;
        while let Some(e) = rd.next_entry().await? {
            if cands.len() >= 2000 {
                break;
            }
            let p = e.path();
            let is_file = e.file_type().await.map(|t| t.is_file()).unwrap_or(false);
            let ext_ok = p
                .extension()
                .is_some_and(|x| x.eq_ignore_ascii_case("jar") || x.eq_ignore_ascii_case("zip"));
            if is_file && ext_ok {
                let name = e.file_name().to_string_lossy().to_string();
                cands.push((p, name));
            }
        }
        let wanted_names: HashSet<String> = pending.files.iter().map(|b| normalize_download_name(&b.file_name)).collect();
        let mut by_sha: HashMap<String, PathBuf> = HashMap::new();
        for (p, name) in &cands {
            // Hash only plausible candidates (name match) or everything when small.
            if wanted_names.contains(&normalize_download_name(name)) || cands.len() <= 200 {
                if let Ok(h) = sha1_file(p).await {
                    by_sha.insert(h, p.clone());
                }
            }
        }

        let mpath = mods_json(&self.paths, instance_id)?;
        let mut state: ModsFile = read_state(&mpath).await;
        let mut imported = Vec::new();
        let mut remaining = Vec::new();
        for b in pending.files.drain(..) {
            let by_hash = b.sha1.as_ref().and_then(|s| by_sha.get(&s.to_ascii_lowercase()).cloned());
            let by_name = || {
                cands
                    .iter()
                    .find(|(_, n)| normalize_download_name(n) == normalize_download_name(&b.file_name))
                    .map(|(p, _)| p.clone())
            };
            let src = by_hash.or_else(|| {
                // A name match is only trusted when no hash is known, or the hash agrees.
                by_name().filter(|p| b.sha1.is_none() || by_sha.get(b.sha1.as_deref().unwrap_or("")) == Some(p))
            });
            let ok_dest = valid_folder(&b.folder) && safe_file_name(&b.file_name).is_ok();
            match (src, ok_dest) {
                (Some(src), true) => {
                    let dest_dir = game_dir.join(&b.folder);
                    tokio::fs::create_dir_all(&dest_dir).await?;
                    tokio::fs::copy(&src, dest_dir.join(&b.file_name)).await?;
                    let m = InstalledMod {
                        project_id: b.project_id,
                        file_id: b.file_id,
                        file_name: b.file_name.clone(),
                        project_name: b.name.clone(),
                        auto_dependency: false,
                        folder: b.folder.clone(),
                        sha1: b.sha1.clone(),
                    };
                    upsert(&mut state.mods, m.clone());
                    imported.push(m);
                }
                _ => remaining.push(b),
            }
        }
        pending.files = remaining.clone();
        write_state(&mpath, &state).await?;
        write_state(&ppath, &pending).await?;
        Ok(ManualImportResult { imported, remaining })
    }

    /// Blocked files still waiting for a manual download.
    pub async fn cf_pending_manual_files(&self, instance_id: &str) -> Result<Vec<BlockedFile>> {
        instance::get(&self.paths, instance_id).await?;
        let p: PendingFile = read_state(&pending_json(&self.paths, instance_id)?).await;
        Ok(p.files)
    }

    // ----- modpacks -----

    /// Download + install a CurseForge modpack as a new instance. Progress stages:
    /// `pack`, `instance` (message = new instance id), `mods`, `overrides`.
    pub async fn cf_install_modpack(
        &self,
        project_id: u32,
        file_id: Option<u32>,
        name: Option<&str>,
        tx: Option<ProgressTx>,
    ) -> Result<ModpackInstallResult> {
        let pack_file = match file_id {
            Some(fid) => self.cf.get_file(project_id, fid).await?,
            None => {
                let files = self.cf.list_files(project_id, None, None).await?;
                select_pack_file(&files)
                    .cloned()
                    .ok_or_else(|| Error::cf("curseforge_no_files", format!("modpack {project_id} has no files")))?
            }
        };
        let url = pack_file.download_url.clone().ok_or_else(|| {
            Error::cf(
                "curseforge_pack_blocked",
                format!(
                    "the author does not allow third-party downloads of this pack; get it at https://www.curseforge.com/projects/{project_id}"
                ),
            )
        })?;
        safe_file_name(&pack_file.file_name)?;
        self.cf.check_cdn(&url, DOWNLOAD_HOSTS)?;
        let zip_path = self
            .paths
            .cache()
            .join("packs")
            .join(format!("{project_id}-{}.zip", pack_file.id));
        send_stage(&tx, "pack", format!("Downloading {}", pack_file.display_name));
        self.downloader
            .download_all(
                vec![DownloadTask {
                    url,
                    path: zip_path.clone(),
                    sha1: pack_file.sha1.clone(),
                    size: (pack_file.file_length > 0).then_some(pack_file.file_length),
                }],
                Tracker::new("pack", tx.clone()),
            )
            .await?;
        let res = self.install_pack_zip(&zip_path, project_id, &pack_file, name, tx).await;
        // Kept after a failure so that trying again does not download it again.
        if res.is_ok() {
            let _ = tokio::fs::remove_file(&zip_path).await;
        }
        res
    }

    async fn install_pack_zip(
        &self,
        zip_path: &Path,
        project_id: u32,
        pack_file: &CfFile,
        name: Option<&str>,
        tx: Option<ProgressTx>,
    ) -> Result<ModpackInstallResult> {
        let zp = zip_path.to_path_buf();
        let bytes = tokio::task::spawn_blocking(move || zip_read_entry(&zp, "manifest.json"))
            .await
            .map_err(|e| Error::Task(e.to_string()))??;
        let manifest = parse_pack_manifest(&bytes)?;
        let (loader, pin) = pick_pack_loader(&manifest.minecraft)?;
        let pack_name = name
            .map(clamp_name)
            .filter(|n| !n.is_empty())
            .or_else(|| Some(clamp_name(&manifest.name)).filter(|n| !n.is_empty()))
            .unwrap_or_else(|| clamp_name(&pack_file.display_name));
        let pack_name = if pack_name.is_empty() { "Modpack".to_string() } else { pack_name };
        let ram = manifest.minecraft.recommended_ram.map(|r| r.clamp(1024, 65_536));
        let inst = self
            .create_instance_with(&pack_name, &manifest.minecraft.version, loader, pin, ram)
            .await?;
        send_stage(&tx, "instance", inst.id.clone());

        let meta = json!({
            "source": "curseforge", "project_id": project_id, "file_id": pack_file.id,
            "name": manifest.name, "version": manifest.version,
        });
        let r = self.finish_cf_pack(&inst, zip_path, &manifest, meta, tx).await;
        match r {
            Ok((installed, blocked, failed)) => Ok(ModpackInstallResult {
                instance: instance::get(&self.paths, &inst.id).await?,
                pack_name: manifest.name,
                pack_version: manifest.version,
                installed,
                total: manifest.files.len() as u32,
                blocked_files: blocked,
                failed_files: failed,
            }),
            Err(e) => {
                self.discard_failed_install(&inst.id).await;
                Err(e)
            }
        }
    }

    async fn finish_cf_pack(
        &self,
        inst: &Instance,
        zip_path: &Path,
        manifest: &PackManifest,
        meta: Value,
        tx: Option<ProgressTx>,
    ) -> Result<(u32, Vec<BlockedFile>, Vec<FailedFile>)> {
        let game_dir = self.paths.game_dir(&inst.id)?;
        let mut seen = HashSet::new();
        let file_ids: Vec<u32> = manifest.files.iter().map(|f| f.file_id).filter(|i| seen.insert(*i)).collect();
        let mut seen_p = HashSet::new();
        let project_ids: Vec<u32> = manifest.files.iter().map(|f| f.project_id).filter(|i| seen_p.insert(*i)).collect();
        send_stage(&tx, "mods", "Resolving mod files");
        let files: HashMap<u32, CfFile> = self.cf.get_files(&file_ids).await?.into_iter().map(|f| (f.id, f)).collect();
        let projects = self.cf.get_projects(&project_ids).await?;

        let mut failed = Vec::new();
        let mut items = Vec::new();
        for pf in &manifest.files {
            match files.get(&pf.file_id) {
                Some(f) => {
                    let mut f = f.clone();
                    if f.project_id == 0 {
                        f.project_id = pf.project_id;
                    }
                    items.push(Item {
                        folder: folder_for_class(projects.get(&f.project_id).and_then(|p| p.class_id)),
                        file: f,
                        auto: false,
                    });
                }
                None => failed.push(FailedFile {
                    project_id: pf.project_id,
                    file_id: pf.file_id,
                    name: projects.get(&pf.project_id).map(|p| p.name.clone()).unwrap_or_default(),
                    reason: "file is no longer available on CurseForge".into(),
                }),
            }
        }
        let placed = self.place_items(&game_dir, items, &projects, Tracker::new("mods", tx.clone())).await?;
        failed.extend(placed.failed);

        send_stage(&tx, "overrides", "Applying pack files");
        let (zp, prefix, dest) = (zip_path.to_path_buf(), manifest.overrides.clone(), game_dir.clone());
        tokio::task::spawn_blocking(move || zip_extract_prefix(&zp, &prefix, &dest))
            .await
            .map_err(|e| Error::Task(e.to_string()))??;
        self.control.check()?;

        let _g = self.cf.inner.state_lock.lock().await;
        let mut state = ModsFile::default();
        for m in &placed.installed {
            upsert(&mut state.mods, m.clone());
        }
        write_state(&mods_json(&self.paths, &inst.id)?, &state).await?;
        write_state(&self.paths.instance_dir(&inst.id)?.join("modpack.json"), &meta).await?;
        self.record_pack_files(&inst.id).await?;
        self.add_pending(&inst.id, &placed.blocked).await?;
        Ok((placed.installed.len() as u32, placed.blocked, failed))
    }

    // ----- Modrinth .mrpack (same pipeline, no API key needed) -----

    pub async fn install_mrpack(&self, file: &Path, name: Option<&str>, tx: Option<ProgressTx>) -> Result<ModpackInstallResult> {
        let zp = file.to_path_buf();
        let bytes = tokio::task::spawn_blocking(move || zip_read_entry(&zp, "modrinth.index.json"))
            .await
            .map_err(|e| Error::Task(e.to_string()))??;
        let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).unwrap_or(&bytes);
        let index: MrIndex = serde_json::from_slice(bytes)?;
        let mc = index
            .dependencies
            .get("minecraft")
            .cloned()
            .ok_or_else(|| Error::Invalid("mrpack has no minecraft dependency".into()))?;
        let (loader, pin) = mr_loader(&index.dependencies)?;
        let pack_name = name
            .map(clamp_name)
            .filter(|n| !n.is_empty())
            .or_else(|| Some(clamp_name(&index.name)).filter(|n| !n.is_empty()))
            .unwrap_or_else(|| "Modpack".to_string());
        let inst = self.create_instance_with(&pack_name, &mc, loader, pin, None).await?;
        send_stage(&tx, "instance", inst.id.clone());
        match self.finish_mrpack(&inst, file, &index, tx).await {
            Ok((installed, failed)) => Ok(ModpackInstallResult {
                instance: instance::get(&self.paths, &inst.id).await?,
                pack_name: index.name,
                pack_version: index.version_id,
                installed,
                total: index.files.len() as u32,
                blocked_files: vec![],
                failed_files: failed,
            }),
            Err(e) => {
                self.discard_failed_install(&inst.id).await;
                Err(e)
            }
        }
    }

    async fn finish_mrpack(
        &self,
        inst: &Instance,
        file: &Path,
        index: &MrIndex,
        tx: Option<ProgressTx>,
    ) -> Result<(u32, Vec<FailedFile>)> {
        let game_dir = self.paths.game_dir(&inst.id)?;
        let mut tasks = Vec::new();
        let mut failed = Vec::new();
        let mut meta: Vec<(PathBuf, String)> = Vec::new();
        let mut spares: HashMap<PathBuf, Vec<String>> = HashMap::new();
        for f in &index.files {
            if f.env.as_ref().and_then(|e| e.client.as_deref()) == Some("unsupported") {
                continue;
            }
            let label = f.path.rsplit('/').next().unwrap_or(&f.path).to_string();
            let fail = |reason: String| FailedFile { project_id: 0, file_id: 0, name: label.clone(), reason };
            let target = safe_rel(&f.path).and_then(|()| Paths::join_safe(&game_dir, &f.path));
            let (target, url) = match (target, f.downloads.first()) {
                (Ok(t), Some(u)) => (t, u.clone()),
                (Err(e), _) => {
                    failed.push(fail(e.to_string()));
                    continue;
                }
                (_, None) => {
                    failed.push(fail("no download url".into()));
                    continue;
                }
            };
            if let Err(e) = self.cf.check_cdn(&url, MRPACK_HOSTS) {
                failed.push(fail(e.to_string()));
                continue;
            }
            meta.push((target.clone(), label));
            let rest: Vec<String> = f.downloads.iter().skip(1).filter(|u| self.cf.check_cdn(u, MRPACK_HOSTS).is_ok()).cloned().collect();
            spares.insert(target.clone(), rest);
            tasks.push(DownloadTask {
                url,
                path: target,
                sha1: f.hashes.get("sha1").cloned(),
                size: (f.file_size > 0).then_some(f.file_size),
            });
        }
        let total = tasks.len() as u32;
        let tracker = Tracker::new("mods", tx.clone());
        let mut failures = self.downloader.download_all_lenient(tasks, tracker.clone()).await;
        self.control.check()?;
        // Second pass: the next listed mirror, or the same address again more calmly.
        if !failures.is_empty() {
            let again = failures
                .into_iter()
                .map(|(mut t, _)| {
                    if let Some(u) = spares.get_mut(&t.path).filter(|v| !v.is_empty()).map(|v| v.remove(0)) {
                        t.url = u;
                    }
                    t
                })
                .collect();
            failures = self.downloader.gentle().download_all_lenient(again, tracker).await;
        }
        let failures = self.mirror_failures(failures).await;
        self.control.check()?;
        let mut bad = 0u32;
        for (t, e) in failures {
            bad += 1;
            let label = meta.iter().find(|(p, _)| *p == t.path).map(|(_, l)| l.clone()).unwrap_or_default();
            failed.push(FailedFile { project_id: 0, file_id: 0, name: label, reason: e.to_string() });
        }
        send_stage(&tx, "overrides", "Applying pack files");
        for prefix in ["overrides", "client-overrides"] {
            let (zp, dest) = (file.to_path_buf(), game_dir.clone());
            tokio::task::spawn_blocking(move || zip_extract_prefix(&zp, prefix, &dest))
                .await
                .map_err(|e| Error::Task(e.to_string()))??;
        }
        self.control.check()?;
        write_state(
            &self.paths.instance_dir(&inst.id)?.join("modpack.json"),
            &json!({ "source": "modrinth", "name": index.name, "version": index.version_id }),
        )
        .await?;
        self.record_pack_files(&inst.id).await?;
        Ok((total.saturating_sub(bad), failed))
    }
}

/// Browsers rename duplicates to `name (1).jar`: compare without that suffix.
fn normalize_download_name(n: &str) -> String {
    let lower = n.to_ascii_lowercase();
    let (stem, ext) = match lower.rsplit_once('.') {
        Some((s, e)) => (s.to_string(), format!(".{e}")),
        None => (lower.clone(), String::new()),
    };
    let stem = match stem.rfind(" (") {
        Some(i) if stem.ends_with(')') && stem[i + 2..stem.len() - 1].chars().all(|c| c.is_ascii_digit()) => {
            stem[..i].to_string()
        }
        _ => stem,
    };
    format!("{stem}{ext}")
}

#[derive(Deserialize)]
struct MrEnv {
    #[serde(default)]
    client: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MrFile {
    path: String,
    #[serde(default)]
    hashes: HashMap<String, String>,
    #[serde(default)]
    downloads: Vec<String>,
    #[serde(default)]
    file_size: u64,
    #[serde(default)]
    env: Option<MrEnv>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MrIndex {
    #[serde(default)]
    name: String,
    #[serde(default)]
    version_id: String,
    #[serde(default)]
    files: Vec<MrFile>,
    #[serde(default)]
    dependencies: HashMap<String, String>,
}

fn mr_loader(deps: &HashMap<String, String>) -> Result<(Loader, Option<String>)> {
    let pick = |k: &str| deps.get(k).cloned();
    if let Some(v) = pick("fabric-loader") {
        crate::loader::validate_token(&v)?;
        return Ok((Loader::Fabric, Some(v)));
    }
    if let Some(v) = pick("neoforge") {
        crate::loader::validate_token(&v)?;
        return Ok((Loader::NeoForge, Some(v)));
    }
    if let Some(v) = pick("forge") {
        crate::loader::validate_token(&v)?;
        return Ok((Loader::Forge, Some(v)));
    }
    if let Some(v) = pick("quilt-loader") {
        crate::loader::validate_token(&v)?;
        return Ok((Loader::Quilt, Some(v)));
    }
    Ok((Loader::Vanilla, None))
}

// ---------------------------------------------------------------------------
// Tests (no network: local mock server)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{self, Req, Resp};
    use sha1::{Digest, Sha1};
    use std::io::Write;

    fn sha1_hex(b: &[u8]) -> String {
        hex::encode(Sha1::digest(b))
    }

    fn file(id: u32, project: u32, rt: ReleaseType, date: &str, versions: &[&str]) -> CfFile {
        CfFile {
            id,
            project_id: project,
            display_name: format!("f{id}"),
            file_name: format!("f{id}.jar"),
            release_type: rt,
            game_versions: versions.iter().map(|s| s.to_string()).collect(),
            download_url: Some(format!("https://edge.forgecdn.net/f{id}.jar")),
            date: date.into(),
            dependencies: vec![],
            sha1: None,
            file_length: 0,
            is_server_pack: false,
        }
    }

    fn tmp(tag: &str) -> PathBuf {
        use std::sync::atomic::AtomicU32;
        static N: AtomicU32 = AtomicU32::new(0);
        std::env::temp_dir().join(format!(
            "ll-cf-{tag}-{}-{}-{}",
            std::process::id(),
            crate::util::now_ms(),
            N.fetch_add(1, Ordering::SeqCst)
        ))
    }

    // ----- pure -----

    #[test]
    fn manifest_parses() {
        let json = r#"{"minecraft":{"version":"1.21.1","modLoaders":[{"id":"neoforge-21.1.77","primary":true}],"recommendedRam":8192},
          "manifestType":"minecraftModpack","name":"ATM10","version":"1.2","author":"x",
          "files":[{"projectID":238222,"fileID":5000001,"required":true},{"projectID":1,"fileID":2}],"overrides":"overrides"}"#;
        let m = parse_pack_manifest(json.as_bytes()).expect("parse");
        assert_eq!(m.minecraft.version, "1.21.1");
        assert_eq!(m.minecraft.recommended_ram, Some(8192));
        assert_eq!(m.files.len(), 2);
        assert!(m.files[1].required, "required defaults to true");
        assert_eq!(m.overrides, "overrides");
        // BOM tolerated, overrides default applied
        let mut b = vec![0xEF, 0xBB, 0xBF];
        b.extend_from_slice(br#"{"minecraft":{"version":"1.20.1"}}"#);
        let m = parse_pack_manifest(&b).expect("bom");
        assert_eq!(m.overrides, "overrides");
        assert!(parse_pack_manifest(br#"{"minecraft":{"version":"../x"}}"#).is_err());
    }

    #[test]
    fn loader_ids_map() {
        assert_eq!(parse_loader_id("neoforge-21.1.77").unwrap(), (Loader::NeoForge, "21.1.77".into()));
        assert_eq!(parse_loader_id("forge-47.3.0").unwrap(), (Loader::Forge, "47.3.0".into()));
        assert_eq!(parse_loader_id("fabric-0.16.9").unwrap(), (Loader::Fabric, "0.16.9".into()));
        assert_eq!(parse_loader_id("quilt-0.26").unwrap(), (Loader::Quilt, "0.26".into()));
        assert!(matches!(parse_loader_id("liteloader-1"), Err(Error::Unsupported(_))));
        assert!(parse_loader_id("forge").is_err());
        assert!(parse_loader_id("forge-../x").is_err());
        let mc = PackMinecraft {
            version: "1.20.1".into(),
            mod_loaders: vec![
                PackLoader { id: "forge-1.0".into(), primary: false },
                PackLoader { id: "fabric-0.1".into(), primary: true },
            ],
            recommended_ram: None,
        };
        assert_eq!(pick_pack_loader(&mc).unwrap().0, Loader::Fabric);
        let none = PackMinecraft { version: "1.20.1".into(), mod_loaders: vec![], recommended_ram: None };
        assert_eq!(pick_pack_loader(&none).unwrap().0, Loader::Vanilla);
    }

    #[test]
    fn picks_compatible_file() {
        let files = vec![
            file(1, 9, ReleaseType::Release, "2024-01-01T00:00:00Z", &["1.20.1", "Forge"]),
            file(2, 9, ReleaseType::Release, "2024-03-01T00:00:00Z", &["1.20.1", "Forge"]),
            file(3, 9, ReleaseType::Beta, "2024-06-01T00:00:00Z", &["1.20.1", "Forge"]),
            file(4, 9, ReleaseType::Release, "2024-09-01T00:00:00Z", &["1.20.1", "Fabric"]),
            file(5, 9, ReleaseType::Release, "2024-09-01T00:00:00Z", &["1.21", "Forge"]),
        ];
        assert_eq!(select_compatible(&files, "1.20.1", Loader::Forge).unwrap().id, 2, "newest release, beta ignored");
        assert_eq!(select_compatible(&files, "1.20.1", Loader::Fabric).unwrap().id, 4);
        assert!(select_compatible(&files, "1.20.1", Loader::NeoForge).is_none());
        let only_beta = vec![
            file(7, 9, ReleaseType::Alpha, "2025-01-01T00:00:00Z", &["1.20.1", "Forge"]),
            file(8, 9, ReleaseType::Beta, "2024-01-01T00:00:00Z", &["1.20.1", "Forge"]),
        ];
        assert_eq!(select_compatible(&only_beta, "1.20.1", Loader::Forge).unwrap().id, 8, "beta over newer alpha");
    }

    #[test]
    fn rejects_unsafe_names_and_paths() {
        assert!(safe_file_name("jei-1.20.1.jar").is_ok());
        for bad in ["", "../a.jar", "a/b.jar", "a\\b.jar", "C:evil.jar", ".hidden", "a:b.jar"] {
            assert!(safe_file_name(bad).is_err(), "{bad}");
        }
        assert!(safe_rel("config/a.toml").is_ok());
        for bad in ["../x", "a/../../x", "/abs", "a/b:stream"] {
            assert!(safe_rel(bad).is_err(), "{bad}");
        }
        assert_eq!(normalize_download_name("Mod-1.0 (1).jar"), "mod-1.0.jar");
        assert_eq!(normalize_download_name("mod (beta).jar"), "mod (beta).jar");
    }

    struct FakeLookup(HashMap<u32, CfFile>);

    #[async_trait]
    impl FileLookup for FakeLookup {
        async fn compatible(&self, p: u32, _mc: &str, _l: Loader) -> Result<Option<CfFile>> {
            Ok(self.0.get(&p).cloned())
        }
    }

    fn dep(p: u32, r: Relation) -> CfDependency {
        CfDependency { project_id: p, relation: r }
    }

    #[tokio::test]
    async fn dependency_cycle_terminates_and_only_required() {
        let mut a = file(10, 1, ReleaseType::Release, "d", &[]);
        a.dependencies = vec![dep(2, Relation::Required), dep(3, Relation::Optional), dep(4, Relation::Embedded)];
        let mut b = file(20, 2, ReleaseType::Release, "d", &[]);
        b.dependencies = vec![dep(1, Relation::Required), dep(5, Relation::Required)]; // cycle back to root
        let c = file(30, 3, ReleaseType::Release, "d", &[]);
        let e = file(50, 5, ReleaseType::Release, "d", &[]);
        let lookup = FakeLookup([(1, a.clone()), (2, b), (3, c), (5, e)].into_iter().collect());
        let plan = plan_install(&lookup, a, "1.20.1", Loader::Forge, &HashSet::new(), MAX_DEP_DEPTH).await.unwrap();
        let ids: Vec<u32> = plan.items.iter().map(|i| i.file.project_id).collect();
        assert_eq!(ids, vec![1, 2, 5]);
        assert!(!plan.items[0].auto_dependency && plan.items[1].auto_dependency);
        assert!(plan.unresolved.is_empty());
    }

    #[tokio::test]
    async fn dependency_depth_cap_and_missing_and_installed() {
        // chain 1 -> 2 -> 3 -> 4 ; cap 2 leaves 4 unresolved
        let mut files = HashMap::new();
        for i in 1..=4u32 {
            let mut f = file(i * 10, i, ReleaseType::Release, "d", &[]);
            if i < 4 {
                f.dependencies = vec![dep(i + 1, Relation::Required)];
            }
            files.insert(i, f);
        }
        let root = files[&1].clone();
        let lookup = FakeLookup(files.clone());
        let plan = plan_install(&lookup, root.clone(), "1.20.1", Loader::Forge, &HashSet::new(), 2).await.unwrap();
        assert_eq!(plan.items.len(), 3);
        assert_eq!(plan.unresolved, vec![4]);
        // already installed deps are skipped, missing ones reported
        let lookup2 = FakeLookup([(3, files[&3].clone())].into_iter().collect());
        let installed: HashSet<u32> = [3].into_iter().collect();
        let plan = plan_install(&lookup2, root, "1.20.1", Loader::Forge, &installed, 6).await.unwrap();
        assert_eq!(plan.items.len(), 1);
        assert_eq!(plan.unresolved, vec![2]);
    }

    // ----- zip -----

    fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut buf);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                z.start_file(*name, opts).unwrap();
                z.write_all(data).unwrap();
            }
            z.finish().unwrap();
        }
        buf.into_inner()
    }

    #[test]
    fn zip_slip_is_rejected() {
        let dir = tmp("slip");
        std::fs::create_dir_all(&dir).unwrap();
        let dest = dir.join("game");
        std::fs::create_dir_all(&dest).unwrap();
        let evil = dir.join("evil.zip");
        std::fs::write(&evil, build_zip(&[("overrides/ok.txt", b"ok"), ("overrides/../../escaped.txt", b"x")])).unwrap();
        assert!(zip_extract_prefix(&evil, "overrides", &dest).is_err());
        assert!(!dir.join("escaped.txt").exists());
        assert!(!dest.join("../escaped.txt").exists());
        let back = dir.join("back.zip");
        std::fs::write(&back, build_zip(&[("overrides\\..\\..\\escaped2.txt", b"x")])).unwrap();
        assert!(zip_extract_prefix(&back, "overrides", &dest).is_err());
        let abs = dir.join("abs.zip");
        std::fs::write(&abs, build_zip(&[("overrides//etc/passwd", b"x")])).unwrap();
        assert!(zip_extract_prefix(&abs, "overrides", &dest).is_err());
        let good = dir.join("good.zip");
        std::fs::write(&good, build_zip(&[("overrides/config/a.toml", b"1"), ("other/skip.txt", b"2")])).unwrap();
        assert_eq!(zip_extract_prefix(&good, "overrides", &dest).unwrap(), 1);
        assert_eq!(std::fs::read(dest.join("config/a.toml")).unwrap(), b"1");
        assert!(!dest.join("skip.txt").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    // ----- mock API -----

    const KEY: &str = "test-key-123";

    #[allow(clippy::too_many_arguments)]
    fn raw_file(id: u32, project: u32, base: &str, name: &str, body: &[u8], deps: Value, rt: u8, with_url: bool) -> Value {
        json!({
            "id": id, "modId": project, "displayName": name, "fileName": name,
            "releaseType": rt, "gameVersions": ["1.20.1", "Forge"],
            "downloadUrl": if with_url { json!(format!("{base}/dl/{name}")) } else { Value::Null },
            "fileDate": "2024-05-01T00:00:00Z", "dependencies": deps,
            "hashes": [{"value": sha1_hex(body), "algo": 1}], "fileLength": body.len()
        })
    }

    fn raw_mod(id: u32, name: &str, class_id: u32, allow: bool) -> Value {
        json!({"id": id, "name": name, "slug": name.to_lowercase(), "summary": "s", "downloadCount": 12345.0,
               "authors": [{"name": "alice"}], "links": {"websiteUrl": format!("https://www.curseforge.com/minecraft/mc-mods/{}", name.to_lowercase())},
               "categories": [{"name": "Tech"}], "logo": {"url": "http://l/x.png", "thumbnailUrl": "http://l/t.png"},
               "classId": class_id, "allowModDistribution": allow})
    }

    async fn core_with(handler: impl Fn(&Req) -> Resp + Send + Sync + 'static, key: Option<&str>) -> (LauncherCore, mock::MockServer, PathBuf) {
        let srv = mock::start(handler).await;
        let dir = tmp("core");
        let cf = CfClient::with_base(&srv.base, &dir, key).unwrap();
        let core = LauncherCore::new(Some(dir.clone())).await.unwrap().with_curseforge(cf).with_modrinth_base(&srv.base);
        (core, srv, dir)
    }

    #[tokio::test]
    async fn key_missing_invalid_and_never_sent_without_key() {
        let (core, srv, dir) = core_with(|_| Resp::json(json!({"data": []})), None).await;
        let e = core.cf_search(CfKind::Mods, "jei", None, None, CfSort::default(), 0).await.unwrap_err();
        assert!(e.is_cf("curseforge_key_missing"), "{e}");
        assert!(e.to_string().contains("console.curseforge.com"));
        assert_eq!(srv.hit_count("/mods/search"), 0, "no request without key");
        assert!(!core.cf_has_key());
        let _ = std::fs::remove_dir_all(dir);

        let (core, _srv, dir) = core_with(|_| Resp::status(403), Some("bad")).await;
        let e = core.cf_search(CfKind::Mods, "jei", None, None, CfSort::default(), 0).await.unwrap_err();
        assert!(e.is_cf("curseforge_key_invalid"), "{e}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn server_proxy_serves_players_without_a_key_and_backs_up_a_bad_one() {
        let handler = |r: &Req| match r.header("x-api-key") {
            Some("litoral-token") => Resp::json(json!({"data": [raw_mod(7, "Jei", 6, true)], "pagination": {"totalCount": 1}})),
            _ => Resp::status(403),
        };
        // no key of its own: the proxy answers, and it receives the account token (not a CurseForge key)
        let (core, srv, dir) = core_with(handler, None).await;
        assert!(!core.cf_has_key());
        core.cf_use_proxy(Some((srv.base.clone(), "litoral-token".into()))).unwrap();
        assert!(core.cf_has_key());
        let r = core.cf_search(CfKind::Mods, "jei", None, None, CfSort::default(), 0).await.unwrap();
        assert_eq!(r.projects.len(), 1);
        assert_eq!(srv.hit_count("/mods/search"), 1);
        // signing out removes it again
        core.cf_use_proxy(None).unwrap();
        assert!(!core.cf_has_key());
        let _ = std::fs::remove_dir_all(dir);

        // a stored key that CurseForge refuses falls back to the proxy instead of breaking Mods
        let (core, srv, dir) = core_with(handler, Some("mangled")).await;
        core.cf_use_proxy(Some((srv.base.clone(), "litoral-token".into()))).unwrap();
        let r = core.cf_search(CfKind::Mods, "jei", None, None, CfSort::default(), 0).await.unwrap();
        assert_eq!(r.projects.len(), 1);
        assert_eq!(srv.hit_count("/mods/search"), 2, "own key tried first, then the proxy");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn proxy_refuses_plain_http_to_remote_hosts_and_empty_tokens() {
        let (core, _srv, dir) = core_with(|_| Resp::status(200), None).await;
        assert!(core.cf_use_proxy(Some(("http://example.com/cf/v1".into(), "t".into()))).is_err());
        assert!(core.cf_use_proxy(Some(("https://example.com/cf/v1".into(), String::new()))).is_err());
        assert!(core.cf_use_proxy(Some(("https://example.com/cf/v1".into(), "ok-token".into()))).is_ok());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn set_key_validates_persists_and_hides() {
        let (core, srv, dir) = core_with(
            |r| {
                if r.header("x-api-key") == Some("good-key") {
                    Resp::json(json!({"data": {"id": 432}}))
                } else {
                    Resp::status(401)
                }
            },
            None,
        )
        .await;
        assert!(core.cf_set_key("wrong").await.unwrap_err().is_cf("curseforge_key_invalid"));
        assert!(!core.cf_has_key());
        assert!(!dir.join("curseforge.json").exists(), "rejected key must not be stored");
        core.cf_set_key("good-key").await.unwrap();
        assert!(core.cf_has_key());
        assert_eq!(srv.hit_count("/games/432"), 2);
        // a fresh client on the same dir picks the stored key up
        let again = CfClient::with_base(&srv.base, &dir, None).unwrap();
        assert!(again.has_key());
        assert!(!format!("{again:?}").contains("good-key"), "Debug never shows the key");
        core.cf_clear_key().await.unwrap();
        assert!(!core.cf_has_key());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn search_maps_fields_sends_filters_and_caches() {
        let (core, srv, dir) = core_with(
            |r| {
                assert_eq!(r.header("x-api-key"), Some(KEY));
                Resp::json(json!({"data": [raw_mod(1, "JEI", 6, true)], "pagination": {"index": 0, "pageSize": 20, "resultCount": 1, "totalCount": 77}}))
            },
            Some(KEY),
        )
        .await;
        let r = core.cf_search(CfKind::Mods, "jei", Some("1.20.1"), Some(Loader::Forge), CfSort::Downloads, 2).await.unwrap();
        assert_eq!(r.total, 77);
        let p = &r.projects[0];
        assert_eq!((p.id, p.name.as_str(), p.author.as_str(), p.download_count), (1, "JEI", "alice", 12345));
        assert_eq!(p.logo_url.as_deref(), Some("http://l/t.png"));
        assert_eq!(p.categories, vec!["Tech"]);
        let hit = srv.hits.lock().unwrap()[0].clone();
        for needle in ["gameId=432", "classId=6", "gameVersion=1.20.1", "modLoaderType=1", "searchFilter=jei", "sortField=6", "sortOrder=desc", "index=40"] {
            assert!(hit.contains(needle), "{needle} missing in {hit}");
        }
        core.cf_search(CfKind::Mods, "jei", Some("1.20.1"), Some(Loader::Forge), CfSort::Downloads, 2).await.unwrap();
        assert_eq!(srv.hit_count("/mods/search"), 1, "second identical search served from cache");
        core.cf_search(CfKind::Modpacks, "jei", None, None, CfSort::Name, 0).await.unwrap();
        assert!(srv.hits.lock().unwrap()[1].contains("classId=4471"));
        assert!(srv.hits.lock().unwrap()[1].contains("sortOrder=asc"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn retries_5xx_and_429_then_succeeds() {
        use std::sync::atomic::AtomicU32;
        let n = Arc::new(AtomicU32::new(0));
        let n2 = n.clone();
        let (core, srv, dir) = core_with(
            move |_| match n2.fetch_add(1, Ordering::SeqCst) {
                0 => Resp::status(500),
                1 => Resp::status(429),
                _ => Resp::json(json!({"data": [], "pagination": {"totalCount": 0}})),
            },
            Some(KEY),
        )
        .await;
        let r = core.cf_search(CfKind::Mods, "x", None, None, CfSort::default(), 0).await.unwrap();
        assert_eq!(r.total, 0);
        assert_eq!(srv.hit_count("/mods/search"), 3);
        let _ = std::fs::remove_dir_all(dir);

        let (core, srv, dir) = core_with(|_| Resp::status(503), Some(KEY)).await;
        let e = core.cf_search(CfKind::Mods, "x", None, None, CfSort::default(), 0).await.unwrap_err();
        assert!(e.is_cf("curseforge_unavailable"), "{e}");
        assert_eq!(srv.hit_count("/mods/search"), MAX_ATTEMPTS as usize);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn list_files_maps_and_paginates() {
        let (core, srv, dir) = core_with(
            |r| {
                let all: Vec<Value> = (1..=60u32).map(|i| raw_file(i, 5, "http://x", &format!("m{i}.jar"), b"a", json!([{"modId": 99, "relationType": 3}]), 1, true)).collect();
                let idx: usize = r.path.split("index=").nth(1).and_then(|s| s.split('&').next()).and_then(|s| s.parse().ok()).unwrap_or(0);
                let page: Vec<Value> = all.into_iter().skip(idx).take(50).collect();
                Resp::json(json!({"data": page, "pagination": {"totalCount": 60}}))
            },
            Some(KEY),
        )
        .await;
        let files = core.cf_list_files(5, Some("1.20.1"), Some(Loader::Forge)).await.unwrap();
        assert_eq!(files.len(), 60);
        assert_eq!(files[0].dependencies, vec![CfDependency { project_id: 99, relation: Relation::Required }]);
        assert_eq!(files[0].sha1.as_deref(), Some(sha1_hex(b"a").as_str()));
        assert_eq!(srv.hit_count("/mods/5/files"), 2);
        let _ = std::fs::remove_dir_all(dir);
    }

    const JAR_A: &[u8] = b"jar-a-bytes";
    const JAR_B: &[u8] = b"jar-b-bytes";
    const JAR_LIB: &[u8] = b"jar-lib-bytes";

    /// Project 100 (A) requires 200 (Lib) and optionally 300; Lib requires A (cycle).
    fn mod_api(r: &Req) -> Resp {
        let base = format!("http://{}", r.header("host").unwrap_or(""));
        let path = r.path.split('?').next().unwrap_or("");
        match path {
            "/mods/100/files" => Resp::json(json!({"data": [raw_file(1000, 100, &base, "a.jar", JAR_A, json!([{"modId": 200, "relationType": 3}, {"modId": 300, "relationType": 2}]), 1, true)], "pagination": {"totalCount": 1}})),
            "/mods/200/files" => Resp::json(json!({"data": [raw_file(2000, 200, &base, "lib.jar", JAR_LIB, json!([{"modId": 100, "relationType": 3}]), 1, true)], "pagination": {"totalCount": 1}})),
            "/mods/100/files/1001" => Resp::json(json!({"data": raw_file(1001, 100, &base, "a2.jar", JAR_B, json!([]), 1, true)})),
            "/mods" => Resp::json(json!({"data": [raw_mod(100, "A", 6, true), raw_mod(200, "Lib", 6, true)]})),
            p if p.starts_with("/dl/") => match &p[4..] {
                "a.jar" => Resp::bytes(JAR_A.to_vec()),
                "a2.jar" => Resp::bytes(JAR_B.to_vec()),
                "lib.jar" => Resp::bytes(JAR_LIB.to_vec()),
                _ => Resp::status(404),
            },
            _ => Resp::status(404),
        }
    }

    fn dated(mut f: Value, date: &str) -> Value {
        f["fileDate"] = json!(date);
        f
    }

    fn update_api(r: &Req) -> Resp {
        let base = format!("http://{}", r.header("host").unwrap_or(""));
        let path = r.path.split('?').next().unwrap_or("");
        let old = dated(raw_file(1000, 100, &base, "a.jar", JAR_A, json!([]), 1, true), "2024-05-01T00:00:00Z");
        let new = dated(raw_file(1001, 100, &base, "a2.jar", JAR_B, json!([]), 1, true), "2024-06-01T00:00:00Z");
        match (r.method.as_str(), path) {
            ("GET", "/mods/100/files") => Resp::json(json!({"data": [old, new], "pagination": {"totalCount": 2}})),
            ("GET", "/mods/100/files/1000") => Resp::json(json!({"data": old})),
            ("GET", "/mods/100/files/1001") => Resp::json(json!({"data": new})),
            ("POST", "/mods/files") => Resp::json(json!({"data": [old]})),
            ("POST", "/mods") => Resp::json(json!({"data": [raw_mod(100, "A", 6, true)]})),
            (_, p) if p.starts_with("/dl/") => match &p[4..] {
                "a.jar" => Resp::bytes(JAR_A.to_vec()),
                "a2.jar" => Resp::bytes(JAR_B.to_vec()),
                _ => Resp::status(404),
            },
            _ => Resp::status(404),
        }
    }

    #[tokio::test]
    async fn update_mods_backs_up_and_restores() {
        let (core, _srv, dir) = core_with(update_api, Some(KEY)).await;
        let inst = core.create_instance_with("Test", "1.20.1", Loader::Forge, None, Some(2048)).await.unwrap();
        let mods = core.paths().game_dir(&inst.id).unwrap().join("mods");
        core.cf_install_mod(&inst.id, 100, Some(1000), None).await.unwrap();
        assert!(mods.join("a.jar").is_file());

        let ups = core.cf_check_mod_updates(&inst.id).await.unwrap();
        assert_eq!(ups.len(), 1);
        assert_eq!((ups[0].current_file_id, ups[0].new_file_id), (1000, 1001));
        assert_eq!(ups[0].new_file_name, "a2.jar");

        let r = core.cf_update_mods(&inst.id, None, None).await.unwrap();
        assert_eq!(r.outcomes.len(), 1);
        assert!(r.outcomes[0].updated, "{:?}", r.outcomes);
        let id = r.backup_id.clone().expect("backup made");
        assert_eq!(std::fs::read(mods.join("a2.jar")).unwrap(), JAR_B);
        assert!(!mods.join("a.jar").exists());
        assert_eq!(core.cf_list_mod_backups(&inst.id).await.unwrap().len(), 1);
        // Up to date now: nothing more to update.
        assert!(core.cf_update_mods(&inst.id, None, None).await.unwrap().backup_id.is_none());

        let back = core.cf_restore_mod_backup(&inst.id, &id).await.unwrap();
        assert_eq!(back, 1);
        assert_eq!(std::fs::read(mods.join("a.jar")).unwrap(), JAR_A);
        assert!(!mods.join("a2.jar").exists());
        assert_eq!(core.cf_list_installed_mods(&inst.id).await.unwrap()[0].file_id, 1000);
        assert!(core.cf_list_mod_backups(&inst.id).await.unwrap().is_empty());
        assert!(core.cf_restore_mod_backup(&inst.id, "../etc").await.is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn install_mod_with_deps_tracking_update_and_remove() {
        let (core, _srv, dir) = core_with(mod_api, Some(KEY)).await;
        let inst = core.create_instance_with("Test", "1.20.1", Loader::Forge, None, Some(2048)).await.unwrap();
        let mods = core.paths().game_dir(&inst.id).unwrap().join("mods");

        let r = core.cf_install_mod(&inst.id, 100, None, None).await.unwrap();
        let names: Vec<&str> = r.installed.iter().map(|m| m.file_name.as_str()).collect();
        assert_eq!(names, vec!["a.jar", "lib.jar"]);
        assert!(r.installed[1].auto_dependency && !r.installed[0].auto_dependency);
        assert!(r.blocked_files.is_empty() && r.failed_files.is_empty() && r.unresolved_dependencies.is_empty());
        assert_eq!(std::fs::read(mods.join("a.jar")).unwrap(), JAR_A);
        assert_eq!(std::fs::read(mods.join("lib.jar")).unwrap(), JAR_LIB);
        assert_eq!(core.get_instance(&inst.id).await.unwrap().mod_count, 2);

        let listed = core.cf_list_installed_mods(&inst.id).await.unwrap();
        assert_eq!(listed.len(), 2);
        assert!(core.paths().instance_dir(&inst.id).unwrap().join("mods.json").is_file());

        // reinstall: no duplicates in mods.json
        core.cf_install_mod(&inst.id, 100, None, None).await.unwrap();
        assert_eq!(core.cf_list_installed_mods(&inst.id).await.unwrap().len(), 2);

        // explicit other file of the same project replaces the old jar
        let r = core.cf_install_mod(&inst.id, 100, Some(1001), None).await.unwrap();
        assert_eq!(r.installed.len(), 1, "dependency already installed is skipped");
        assert!(mods.join("a2.jar").is_file());
        assert!(!mods.join("a.jar").exists(), "stale jar removed on update");
        assert_eq!(core.cf_list_installed_mods(&inst.id).await.unwrap().len(), 2);

        let removed = core.cf_remove_mod(&inst.id, 200).await.unwrap();
        assert_eq!(removed.file_name, "lib.jar");
        assert!(!mods.join("lib.jar").exists());
        assert!(core.cf_remove_mod(&inst.id, 200).await.is_err());
        assert_eq!(core.cf_list_installed_mods(&inst.id).await.unwrap().len(), 1);

        // vanilla instance rejected
        let van = core.create_instance("V", "1.20.1", Loader::Vanilla, None).await.unwrap();
        assert!(core.cf_install_mod(&van.id, 100, None, None).await.unwrap_err().is_cf("curseforge_vanilla_instance"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Resource packs (class 12) and shaders (class 6552) install into their own folders, even on vanilla.
    #[tokio::test]
    async fn resource_packs_and_shaders_install_to_their_folders_without_a_loader() {
        let pack = b"zip-pack-bytes".to_vec();
        let shader = b"zip-shader-bytes".to_vec();
        let (p2, s2) = (pack.clone(), shader.clone());
        let (core, srv, dir) = core_with(
            move |r: &Req| {
                let base = format!("http://{}", r.header("host").unwrap_or(""));
                let path = r.path.split('?').next().unwrap_or("");
                match path {
                    "/mods" => Resp::json(json!({"data": [raw_mod(500, "Faithful", 12, true), raw_mod(600, "Complementary", 6552, true)]})),
                    "/mods/500/files" => Resp::json(json!({"data": [raw_file(5000, 500, &base, "faithful.zip", &p2, json!([]), 1, true)], "pagination": {"totalCount": 1}})),
                    "/mods/600/files" => Resp::json(json!({"data": [raw_file(6000, 600, &base, "complementary.zip", &s2, json!([]), 1, true)], "pagination": {"totalCount": 1}})),
                    "/dl/faithful.zip" => Resp::bytes(p2.clone()),
                    "/dl/complementary.zip" => Resp::bytes(s2.clone()),
                    "/mods/search" => Resp::json(json!({"data": [], "pagination": {"totalCount": 0}})),
                    _ => Resp::status(404),
                }
            },
            Some(KEY),
        )
        .await;
        let van = core.create_instance("Vanilla", "1.20.1", Loader::Vanilla, None).await.unwrap();
        let game = core.paths().game_dir(&van.id).unwrap();
        core.cf_install_mod(&van.id, 500, None, None).await.unwrap();
        core.cf_install_mod(&van.id, 600, None, None).await.unwrap();
        assert_eq!(std::fs::read(game.join("resourcepacks/faithful.zip")).unwrap(), pack);
        assert_eq!(std::fs::read(game.join("shaderpacks/complementary.zip")).unwrap(), shader);
        assert!(!game.join("mods/faithful.zip").exists());
        let listed = core.cf_list_installed_mods(&van.id).await.unwrap();
        let mut folders: Vec<&str> = listed.iter().map(|m| m.folder.as_str()).collect();
        folders.sort();
        assert_eq!(folders, vec!["resourcepacks", "shaderpacks"]);

        // searching them asks for the right class and never sends a loader filter
        core.cf_search(CfKind::ResourcePacks, "faith", Some("1.20.1"), Some(Loader::Forge), CfSort::default(), 0).await.unwrap();
        core.cf_search(CfKind::Shaders, "comp", Some("1.20.1"), Some(Loader::Fabric), CfSort::default(), 0).await.unwrap();
        let hits = srv.hits.lock().unwrap().iter().filter(|h| h.contains("/mods/search")).cloned().collect::<Vec<_>>();
        assert!(hits[0].contains("classId=12") && !hits[0].contains("modLoaderType"), "{}", hits[0]);
        assert!(hits[1].contains("classId=6552") && !hits[1].contains("modLoaderType"), "{}", hits[1]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn install_mod_without_compatible_file_errors() {
        let (core, _srv, dir) = core_with(|_| Resp::json(json!({"data": [], "pagination": {"totalCount": 0}})), Some(KEY)).await;
        let inst = core.create_instance_with("T", "1.20.1", Loader::Fabric, None, Some(2048)).await.unwrap();
        let e = core.cf_install_mod(&inst.id, 5, None, None).await.unwrap_err();
        assert!(e.is_cf("curseforge_no_compatible_file"), "{e}");
        let _ = std::fs::remove_dir_all(dir);
    }

    // ----- modpack e2e with blocked files -----

    fn pack_zip() -> Vec<u8> {
        let manifest = json!({
            "minecraft": {"version": "1.21.1", "modLoaders": [{"id": "neoforge-21.1.77", "primary": true}], "recommendedRam": 6144},
            "manifestType": "minecraftModpack", "name": "Tiny Pack", "version": "2.0", "author": "me",
            "files": [
                {"projectID": 1, "fileID": 11, "required": true},
                {"projectID": 2, "fileID": 22, "required": true},
                {"projectID": 3, "fileID": 33, "required": true},
                {"projectID": 4, "fileID": 44, "required": true},
                {"projectID": 5, "fileID": 55, "required": true},
                {"projectID": 6, "fileID": 66, "required": true}
            ],
            "overrides": "overrides"
        });
        build_zip(&[
            ("manifest.json", manifest.to_string().as_bytes()),
            ("overrides/config/pack.toml", b"hello"),
            ("overrides/options.txt", b"fov:1"),
        ])
    }

    fn pack_api(r: &Req) -> Resp {
        let base = format!("http://{}", r.header("host").unwrap_or(""));
        let path = r.path.split('?').next().unwrap_or("");
        match (r.method.as_str(), path) {
            ("GET", "/mods/900/files") => {
                let zip = pack_zip();
                Resp::json(json!({"data": [raw_file(9001, 900, &base, "tiny.zip", &zip, json!([]), 1, true)], "pagination": {"totalCount": 1}}))
            }
            ("POST", "/mods/files") => {
                let ids: Vec<u64> = r.json()["fileIds"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
                let mut out = Vec::new();
                for id in ids {
                    match id {
                        11 => out.push(raw_file(11, 1, &base, "ok1.jar", b"one", json!([]), 1, true)),
                        22 => out.push(raw_file(22, 2, &base, "ok2.jar", b"two", json!([]), 1, true)),
                        33 => out.push(raw_file(33, 3, &base, "nourl.jar", b"three", json!([]), 1, false)), // downloadUrl null
                        44 => out.push(raw_file(44, 4, &base, "denied.jar", b"four", json!([]), 1, true)), // project forbids distribution
                        55 => out.push(raw_file(55, 5, &base, "pack.zip", b"res", json!([]), 1, true)), // resource pack
                        _ => {} // 66 removed from CurseForge
                    }
                }
                Resp::json(json!({"data": out}))
            }
            ("POST", "/mods") => Resp::json(json!({"data": [
                raw_mod(1, "One", 6, true), raw_mod(2, "Two", 6, true), raw_mod(3, "Three", 6, true),
                raw_mod(4, "Four", 6, false), raw_mod(5, "ResPack", 12, true), raw_mod(6, "Gone", 6, true)
            ]})),
            (_, p) if p.starts_with("/dl/") => match &p[4..] {
                "tiny.zip" => Resp::bytes(pack_zip()),
                "ok1.jar" => Resp::bytes(b"one".to_vec()),
                "ok2.jar" => Resp::bytes(b"two".to_vec()),
                "pack.zip" => Resp::bytes(b"res".to_vec()),
                // anything else (nourl / denied) must never be requested
                _ => Resp::status(404),
            },
            _ => Resp::status(404),
        }
    }

    #[tokio::test]
    async fn modpack_install_reports_blocked_and_never_downloads_them() {
        let (core, srv, dir) = core_with(pack_api, Some(KEY)).await;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let r = core.cf_install_modpack(900, None, None, Some(tx)).await.unwrap();

        assert_eq!(r.pack_name, "Tiny Pack");
        assert_eq!(r.pack_version, "2.0");
        assert_eq!(r.total, 6);
        assert_eq!(r.installed, 3, "two mods + one resource pack");
        let i = &r.instance;
        assert_eq!((i.mc_version.as_str(), i.loader, i.loader_version.as_deref(), i.ram_mb), ("1.21.1", Loader::NeoForge, Some("21.1.77"), 6144));

        let mut blocked: Vec<(u32, String)> = r.blocked_files.iter().map(|b| (b.project_id, b.file_name.clone())).collect();
        blocked.sort();
        assert_eq!(blocked, vec![(3, "nourl.jar".to_string()), (4, "denied.jar".to_string())]);
        assert!(r.blocked_files[0].website_url.starts_with("https://www.curseforge.com/minecraft/mc-mods/"));
        assert!(r.blocked_files.iter().all(|b| b.sha1.is_some()));
        assert_eq!(r.failed_files.len(), 1);
        assert_eq!(r.failed_files[0].file_id, 66);

        assert_eq!(srv.hit_count("/dl/nourl.jar"), 0);
        assert_eq!(srv.hit_count("/dl/denied.jar"), 0, "allowModDistribution=false is honoured even with a url");

        let game = core.paths().game_dir(&i.id).unwrap();
        assert_eq!(std::fs::read(game.join("mods/ok1.jar")).unwrap(), b"one");
        assert_eq!(std::fs::read(game.join("resourcepacks/pack.zip")).unwrap(), b"res");
        assert_eq!(std::fs::read(game.join("config/pack.toml")).unwrap(), b"hello");
        assert_eq!(std::fs::read(game.join("options.txt")).unwrap(), b"fov:1");
        assert!(!game.join("mods/nourl.jar").exists() && !game.join("mods/denied.jar").exists());
        assert!(core.paths().instance_dir(&i.id).unwrap().join("modpack.json").is_file());
        assert_eq!(core.cf_pending_manual_files(&i.id).await.unwrap().len(), 2);

        let mut stages = Vec::new();
        while let Ok(p) = rx.try_recv() {
            stages.push((p.stage.clone(), p.message.clone()));
        }
        assert!(stages.iter().any(|(s, m)| s == "instance" && m.as_deref() == Some(i.id.as_str())));
        assert!(stages.iter().any(|(s, _)| s == "mods"));
        assert!(stages.iter().any(|(s, _)| s == "overrides"));

        // user downloads the blocked files by hand (one renamed by the browser) -> import
        let dl = dir.join("Downloads");
        std::fs::create_dir_all(&dl).unwrap();
        std::fs::write(dl.join("nourl (1).jar"), b"three").unwrap();
        std::fs::write(dl.join("unrelated.jar"), b"nope").unwrap();
        let m = core.cf_import_manual_files(&i.id, &dl).await.unwrap();
        assert_eq!(m.imported.len(), 1);
        assert_eq!(m.imported[0].file_name, "nourl.jar");
        assert_eq!(std::fs::read(game.join("mods/nourl.jar")).unwrap(), b"three");
        assert_eq!(m.remaining.len(), 1);
        assert_eq!(m.remaining[0].file_name, "denied.jar");

        // a same-named file with the wrong content is NOT accepted
        std::fs::write(dl.join("denied.jar"), b"tampered").unwrap();
        let m = core.cf_import_manual_files(&i.id, &dl).await.unwrap();
        assert!(m.imported.is_empty(), "hash mismatch must not import");
        assert_eq!(m.remaining.len(), 1);
        std::fs::write(dl.join("whatever-name.jar"), b"four").unwrap();
        let m = core.cf_import_manual_files(&i.id, &dl).await.unwrap();
        assert_eq!(m.imported.len(), 1, "matched by sha1 despite a different name");
        assert!(core.cf_pending_manual_files(&i.id).await.unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn modpack_blocked_pack_and_bad_manifest_clean_up() {
        // pack itself without download url
        let (core, _srv, dir) = core_with(
            |r| {
                if r.path.starts_with("/mods/7/files") {
                    Resp::json(json!({"data": [raw_file(70, 7, "http://x", "p.zip", b"z", json!([]), 1, false)], "pagination": {"totalCount": 1}}))
                } else {
                    Resp::status(404)
                }
            },
            Some(KEY),
        )
        .await;
        let e = core.cf_install_modpack(7, None, None, None).await.unwrap_err();
        assert!(e.is_cf("curseforge_pack_blocked"), "{e}");
        assert!(core.list_instances().await.unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);

        // overrides with zip-slip: instance must be rolled back
        let evil = build_zip(&[
            ("manifest.json", br#"{"minecraft":{"version":"1.20.1","modLoaders":[{"id":"forge-47.3.0","primary":true}]},"name":"Evil","version":"1","files":[],"overrides":"overrides"}"#),
            ("overrides/../../pwn.txt", b"x"),
        ]);
        let evil2 = evil.clone();
        let (core, _srv, dir) = core_with(
            move |r| {
                let base = format!("http://{}", r.header("host").unwrap_or(""));
                match r.path.split('?').next().unwrap_or("") {
                    "/mods/8/files" => Resp::json(json!({"data": [raw_file(80, 8, &base, "e.zip", &evil2, json!([]), 1, true)], "pagination": {"totalCount": 1}})),
                    "/mods/files" => Resp::json(json!({"data": []})),
                    "/mods" => Resp::json(json!({"data": []})),
                    "/dl/e.zip" => Resp::bytes(evil2.clone()),
                    _ => Resp::status(404),
                }
            },
            Some(KEY),
        )
        .await;
        let e = core.cf_install_modpack(8, None, None, None).await.unwrap_err();
        assert!(matches!(e, Error::Invalid(_)), "{e}");
        assert!(core.list_instances().await.unwrap().is_empty(), "failed install leaves no instance");
        assert!(!dir.join("pwn.txt").exists() && !dir.join("instances").join("pwn.txt").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn mrpack_installs_files_and_overrides() {
        let (core, _srv, dir) = core_with(
            |r| match r.path.as_str() {
                "/dl/sodium.jar" => Resp::bytes(b"sodium".to_vec()),
                _ => Resp::status(404),
            },
            None,
        )
        .await;
        let probe = mock::start(|r| if r.path == "/dl/sodium.jar" { Resp::bytes(b"sodium".to_vec()) } else { Resp::status(404) }).await;
        let idx = json!({
            "formatVersion": 1, "game": "minecraft", "versionId": "1.0.0", "name": "Fabulous",
            "dependencies": {"minecraft": "1.20.1", "fabric-loader": "0.15.7"},
            "files": [
                {"path": "mods/sodium.jar", "hashes": {"sha1": sha1_hex(b"sodium")}, "downloads": [format!("{}/dl/sodium.jar", probe.base)], "fileSize": 6, "env": {"client": "required", "server": "required"}},
                {"path": "../escape.jar", "hashes": {}, "downloads": [format!("{}/dl/sodium.jar", probe.base)], "fileSize": 6},
                {"path": "mods/serveronly.jar", "hashes": {}, "downloads": [format!("{}/dl/none", probe.base)], "env": {"client": "unsupported"}}
            ]
        });
        let z = build_zip(&[("modrinth.index.json", idx.to_string().as_bytes()), ("overrides/config/x.toml", b"x"), ("client-overrides/shaders.txt", b"s")]);
        let file = dir.join("fab.mrpack");
        std::fs::write(&file, z).unwrap();
        let r = core.install_mrpack(&file, None, None).await.unwrap();
        assert_eq!(r.instance.loader, Loader::Fabric);
        assert_eq!(r.instance.loader_version.as_deref(), Some("0.15.7"));
        assert_eq!(r.installed, 1);
        assert_eq!(r.failed_files.len(), 1, "path traversal entry rejected");
        let game = core.paths().game_dir(&r.instance.id).unwrap();
        assert_eq!(std::fs::read(game.join("mods/sodium.jar")).unwrap(), b"sodium");
        assert!(game.join("config/x.toml").is_file() && game.join("shaders.txt").is_file());
        assert!(!game.join("mods/serveronly.jar").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn an_author_blocked_file_that_is_on_modrinth_comes_from_there() {
        let base: Arc<StdMutex<String>> = Arc::default();
        let b2 = base.clone();
        let sha = sha1_hex(b"jar-body");
        let s2 = sha.clone();
        let (core, srv, dir) = core_with(
            move |r: &Req| match r.path.as_str() {
                "/version_files" => Resp::json(json!({ s2.clone(): { "files": [{ "url": format!("{}/mr.jar", b2.lock().unwrap()), "hashes": { "sha1": s2.clone() } }] } })),
                "/mr.jar" => Resp::bytes(b"jar-body".to_vec()),
                _ => Resp::status(404),
            },
            Some("k"),
        )
        .await;
        *base.lock().unwrap() = srv.base.clone();
        let inst = core.create_instance("P", "1.21.1", Loader::Fabric, Some(1024)).await.unwrap();
        let game = core.paths().game_dir(&inst.id).unwrap();
        let blocked = |name: &str, sha1: String| BlockedFile {
            project_id: 1,
            file_id: 2,
            name: name.into(),
            file_name: format!("{name}.jar"),
            website_url: String::new(),
            sha1: Some(sha1),
            folder: "mods".into(),
        };
        let mut placed = Placed { blocked: vec![blocked("here", sha), blocked("nowhere", "0".repeat(40))], ..Default::default() };
        let mut accepted = Vec::new();

        core.mirror_blocked(&game, &mut placed, &mut accepted).await;

        assert_eq!(std::fs::read(game.join("mods/here.jar")).unwrap(), b"jar-body");
        assert_eq!(accepted.len(), 1);
        assert_eq!(placed.blocked.len(), 1, "what Modrinth does not have stays manual");
        assert_eq!(placed.blocked[0].name, "nowhere");
        let _ = std::fs::remove_dir_all(dir);
    }
}
