//! The catalog of Rust clients: what exists, which Minecraft versions each plays, and the exact
//! files (pinned by SHA-256) that may be downloaded and run. Curated by us, never taken from a
//! "latest" release.
//!
//! Where it comes from, in order: a copy no older than six hours, a fresh download, an older copy
//! that is still on disk, and last the catalog built into the launcher, so the list is never empty.
//!
//! Everything that is not built in must be signed: the download needs `catalog.json.minisig` next to it, and the
//! saved copy keeps the signature and is verified again on every read ([`super::catalog_sig`]). A catalog that is
//! unsigned, badly signed or older than the built-in one, or than the highest one already seen (kept in the saved copy), is not used, not saved, and the next source is tried.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use crate::error::{Error, Result};
use crate::paths::Paths;
use super::catalog_sig;
use crate::util::{now_secs, write_atomic};

/// The only schema this launcher reads. A newer catalog is ignored, not guessed at.
pub const SCHEMA: u32 = 1;
/// Variable that points the launcher at another catalog: a file path, `file:///...` or an https address.
/// Setting it is the way to try a build that is not published yet; it also lets `file:///` artifacts in.
/// It is a development switch and its catalog is NOT checked for a signature (whoever sets environment variables
/// on this machine can already run anything as the user).
pub const ENV_CATALOG: &str = "LITORAL_RUST_CATALOG";
/// The repository that hosts the client zip (as an asset of a pre-release of its own) and the catalog. Edit
/// here, in `rust-client/package.ps1` and in `scripts/rust-client-release.mjs` to move it.
pub const RELEASES_REPO: &str = "PedroRouge/litoral-launcher";
/// Tag of a client release: `rust-client-` + the catalog tag (`rust-client-v0.2.16-litoral.1`). It has nothing
/// to do with the launcher's own `vX.Y.Z` tags, and it is always a pre-release so it never becomes `latest`.
pub const RELEASE_TAG_PREFIX: &str = "rust-client-v";
/// Where the published catalog is read from (best effort: offline or missing, the built-in one is used).
pub const DEFAULT_REMOTE: &str =
    "https://raw.githubusercontent.com/PedroRouge/litoral-launcher/rust-catalog/catalog.json";
/// Its signature (the file `tauri signer sign` writes, renamed), published in the same commit.
pub const DEFAULT_REMOTE_SIG: &str =
    "https://raw.githubusercontent.com/PedroRouge/litoral-launcher/rust-catalog/catalog.json.minisig";

/// Files may only come from a client release of the launcher's own repository: fixed host, fixed repository,
/// a tag that starts with `rust-client-v`, and exactly `<tag>/<file>` after that. One entry per allowed place.
const ARTIFACT_PREFIXES: &[&str] = &["https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v"];

/// Where GitHub may send a download of an asset (the redirect of `releases/download/...`). Anything else, or
/// plain http, stops the transfer. The hash in the catalog still has the last word on what was received.
const REDIRECT_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "github-releases.githubusercontent.com",
];
const MAX_REDIRECTS: usize = 5;

const EMBEDDED: &str = include_str!("catalog.json");
/// Not `rust-catalog.json`: older launchers share the cache folder and save catalogs there that nobody verified.
const CACHE_FILE: &str = "rust-catalog.v2.json";
const CACHE_TTL_SECS: u64 = 6 * 3600;
const REMOTE_TIMEOUT: Duration = Duration::from_secs(5);
/// After a failed download the next attempt waits this long (the catalog is asked for once per screen).
const REMOTE_BACKOFF_SECS: u64 = 600;
const MAX_CATALOG_BYTES: usize = 512 * 1024;
/// A build bigger than this is not a game client.
pub const MAX_ARTIFACT_BYTES: u64 = 700 * 1024 * 1024;
const MAX_VERSIONS: usize = 300;

/// A text in both languages of the launcher.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Text {
    #[serde(default)]
    pub es: String,
    #[serde(default)]
    pub en: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Stability {
    Experimental,
    Beta,
}

/// How well the client plays a Minecraft version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Support {
    /// The protocol the client was written for.
    Native,
    /// Played through a translation of the protocol: works, with rough edges.
    Translated,
    /// Listed by the client but nobody tested it yet.
    Untested,
}

/// One downloadable file of one platform.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Build {
    /// `windows` or `linux`.
    pub os: String,
    /// `x86_64`.
    pub arch: String,
    /// `https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v<tag>/<file>.zip`; `file:///...` only in development.
    pub url: String,
    /// 64 hex characters.
    pub sha256: String,
    /// Bytes. The download stops if it goes past this.
    pub size: u64,
    /// The program inside the zip, relative to its root.
    pub exe: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub mc: String,
    pub support: Support,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caveat: Option<Text>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Client {
    /// `[a-z0-9-]`, also the folder name.
    pub id: String,
    pub name: String,
    pub license: String,
    pub homepage: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub based_on: Option<String>,
    /// Pinned release tag: part of the install folder.
    pub tag: String,
    pub stability: Stability,
    /// True: it signs in only with a Litoral account and joins only Litoral servers and LAN worlds.
    #[serde(default = "yes")]
    pub needs_litoral_account: bool,
    /// Empty = nothing published yet.
    #[serde(default)]
    pub builds: Vec<Build>,
    pub versions: Vec<Version>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<Text>,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub schema: u32,
    /// ISO date.
    pub updated: String,
    pub clients: Vec<Client>,
}

/// Where the catalog that is shown came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Embedded,
    Cache,
    Remote,
    Local,
}

#[derive(Debug, Clone)]
pub struct CatalogView {
    pub catalog: Catalog,
    pub source: Source,
    /// A copy older than its validity time because there was no way to refresh it.
    pub stale: bool,
    /// What was left out of the catalog because it did not pass the checks (for the log).
    pub issues: Vec<String>,
}

/// What the catalog may point at.
#[derive(Debug, Clone)]
pub struct Policy {
    /// Prefixes an https file may start with.
    pub artifact_prefixes: Vec<String>,
    /// `file:///` files: development only.
    pub allow_file: bool,
}

impl Policy {
    /// Development builds and runs that set [`ENV_CATALOG`] may use local files; a release without it never.
    pub fn standard() -> Self {
        Self::for_build(cfg!(debug_assertions), std::env::var_os(ENV_CATALOG).is_some())
    }

    pub fn for_build(debug: bool, env_set: bool) -> Self {
        Self {
            artifact_prefixes: ARTIFACT_PREFIXES.iter().map(|s| s.to_string()).collect(),
            allow_file: debug || env_set,
        }
    }

    /// The URL of a file the catalog wants downloaded is acceptable.
    pub fn url_allowed(&self, url: &str) -> bool {
        let Ok(parsed) = reqwest::Url::parse(url) else { return false };
        match parsed.scheme() {
            "file" => self.allow_file && parsed.host_str().is_none_or(str::is_empty),
            "https" => {
                let clean = parsed.username().is_empty()
                    && parsed.password().is_none()
                    && parsed.port().is_none()
                    && parsed.query().is_none()
                    && parsed.fragment().is_none();
                clean
                    && self.artifact_prefixes.iter().any(|p| {
                        // After the prefix only `<rest of the tag>/<file>`: no deeper path, no escapes.
                        parsed.as_str().strip_prefix(p.as_str()).is_some_and(|rest| {
                            let mut parts = rest.split('/');
                            let (tag, file, more) = (parts.next(), parts.next(), parts.next());
                            tag.is_some_and(|x| !x.is_empty()) && file.is_some_and(|f| !f.is_empty()) && more.is_none() && !rest.contains(['%', '\\'])
                        })
                    })
            }
            _ => false,
        }
    }
}

/// A redirect during an artifact download may only go to GitHub's own hosts, over https.
pub fn redirect_allowed(url: &reqwest::Url, hosts: &[&str], https_only: bool) -> bool {
    (url.scheme() == "https" || (!https_only && url.scheme() == "http"))
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some_and(|h| hosts.iter().any(|a| h.eq_ignore_ascii_case(a)))
}

/// The HTTP client for downloading the client zip: same timeouts as the launcher's, but redirects are followed
/// only to [`REDIRECT_HOSTS`] (at most [`MAX_REDIRECTS`] hops), never to another host or to plain http.
pub fn artifact_client() -> Result<reqwest::Client> {
    artifact_client_for(REDIRECT_HOSTS, true)
}

pub(crate) fn artifact_client_for(hosts: &'static [&'static str], https_only: bool) -> Result<reqwest::Client> {
    let policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            attempt.error("too many redirects")
        } else if redirect_allowed(attempt.url(), hosts, https_only) {
            attempt.follow()
        } else {
            attempt.error("redirect to a host that is not allowed")
        }
    });
    Ok(reqwest::Client::builder()
        .user_agent(format!("{}/{}", crate::launch::LAUNCHER_NAME, crate::launch::LAUNCHER_VERSION))
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60))
        .redirect(policy)
        .build()?)
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 40
        && !id.starts_with('-')
        && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn valid_hash(h: &str) -> bool {
    h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit())
}

/// A relative path without `..`, drive letters or a leading slash.
pub fn safe_relative(p: &str) -> bool {
    !p.is_empty()
        && p.len() <= 200
        && !p.contains(['\\', ':', '\0'])
        && Paths::join_safe(Path::new("/x"), p).is_ok()
}

fn https_url(u: &str) -> bool {
    reqwest::Url::parse(u).is_ok_and(|u| u.scheme() == "https" && u.host_str().is_some())
}

pub(crate) fn check_build(b: &mut Build, policy: &Policy) -> std::result::Result<(), String> {
    if !matches!(b.os.as_str(), "windows" | "linux") {
        return Err(format!("unknown os {:?}", b.os));
    }
    if b.arch != "x86_64" {
        return Err(format!("unknown arch {:?}", b.arch));
    }
    if !valid_hash(&b.sha256) {
        return Err("sha256 missing or malformed".into());
    }
    b.sha256.make_ascii_lowercase();
    if b.size == 0 || b.size > MAX_ARTIFACT_BYTES {
        return Err(format!("size {} out of range", b.size));
    }
    if !safe_relative(&b.exe) {
        return Err(format!("unsafe program path {:?}", b.exe));
    }
    if !policy.url_allowed(&b.url) {
        return Err(format!("address not allowed: {}", b.url));
    }
    Ok(())
}

fn check_client(c: &mut Client, policy: &Policy, issues: &mut Vec<String>) -> std::result::Result<(), String> {
    if !valid_id(&c.id) {
        return Err(format!("bad client id {:?}", c.id));
    }
    crate::loader::validate_token(&c.tag).map_err(|_| format!("bad tag {:?}", c.tag))?;
    if c.name.trim().is_empty() || c.name.len() > 80 || c.license.trim().is_empty() {
        return Err("name or license missing".into());
    }
    if !https_url(&c.homepage) {
        return Err("homepage must be an https address".into());
    }
    if c.source_url.as_deref().is_some_and(|u| !https_url(u)) {
        c.source_url = None;
    }
    if c.versions.len() > MAX_VERSIONS {
        return Err("too many versions".into());
    }
    let mut seen = std::collections::HashSet::new();
    let id = c.id.clone();
    c.versions.retain(|v| {
        let ok = crate::loader::validate_token(&v.mc).is_ok() && seen.insert(v.mc.clone());
        if !ok {
            issues.push(format!("{id}: dropped version {:?}", v.mc));
        }
        ok
    });
    let mut kept = Vec::new();
    for mut b in std::mem::take(&mut c.builds) {
        match check_build(&mut b, policy) {
            Ok(()) => {
                // One file per platform: the first valid one wins.
                if !kept.iter().any(|k: &Build| k.os == b.os && k.arch == b.arch) {
                    kept.push(b);
                }
            }
            Err(why) => issues.push(format!("{}: dropped a {} build: {why}", c.id, b.os)),
        }
    }
    c.builds = kept;
    Ok(())
}

/// Checks a catalog and keeps only what is safe to use: a client or a build that fails a check is
/// dropped (and named in `issues`); a catalog of another schema is refused whole.
pub fn validate(mut cat: Catalog, policy: &Policy) -> Result<(Catalog, Vec<String>)> {
    if cat.schema != SCHEMA {
        return Err(Error::rust("rust_catalog_invalid", format!("unsupported catalog schema {}", cat.schema)));
    }
    let mut issues = Vec::new();
    let mut ids = std::collections::HashSet::new();
    let mut clients = Vec::new();
    for mut c in std::mem::take(&mut cat.clients) {
        match check_client(&mut c, policy, &mut issues) {
            Ok(()) if ids.insert(c.id.clone()) => clients.push(c),
            Ok(()) => issues.push(format!("{}: duplicated client dropped", c.id)),
            Err(why) => issues.push(format!("dropped a client: {why}")),
        }
    }
    cat.clients = clients;
    Ok((cat, issues))
}

pub fn parse(bytes: &[u8], policy: &Policy) -> Result<(Catalog, Vec<String>)> {
    if bytes.len() > MAX_CATALOG_BYTES {
        return Err(Error::rust("rust_catalog_invalid", "the catalog is too big"));
    }
    let cat: Catalog = serde_json::from_slice(bytes)
        .map_err(|e| Error::rust("rust_catalog_invalid", format!("the catalog is not valid: {e}")))?;
    validate(cat, policy)
}

/// The catalog that ships inside the launcher.
pub fn embedded(policy: &Policy) -> Result<CatalogView> {
    let (catalog, issues) = parse(EMBEDDED.as_bytes(), policy)?;
    Ok(CatalogView { catalog, source: Source::Embedded, stale: false, issues })
}

/// What is saved: the exact signed bytes and their signature, so the copy can be verified again.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheFile {
    fetched_at: u64,
    /// The text of `catalog.json` as downloaded.
    catalog: String,
    /// The content of `catalog.json.minisig`.
    sig: String,
    /// The highest tag ever seen in a verified catalog, per client id: a signed catalog below it is a rollback.
    /// Optional so that copies written before it existed still read.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    highest: BTreeMap<String, String>,
}

/// A catalog that passed every check, with what is needed to save it.
struct Verified {
    catalog: Catalog,
    issues: Vec<String>,
    raw: String,
    sig: String,
}

/// The numbers of a tag (`v0.2.16-litoral.3` -> `[0, 2, 16, 3]`), to tell which one is newer.
fn tag_numbers(tag: &str) -> Vec<u64> {
    tag.split(|c: char| !c.is_ascii_digit()).filter_map(|n| n.parse().ok()).collect()
}

/// Numbers of a release tag, or `None` when it is not one the high-water mark can use.
///
/// Expected format: `v<major>.<minor>.<patch>[-litoral.<n>]` (`v0.2.16-litoral.3`). Any other suffix
/// (`-rc1`, `-beta.2`, ...) makes it a pre-release, and a tag with no digits is not comparable: both give
/// `None`, so they never raise the mark (a `-rc1` must not put it above the final) and are never refused by it.
fn release_numbers(tag: &str) -> Option<Vec<u64>> {
    let mut parts = tag.trim().trim_start_matches(['v', 'V']).split('-');
    let core = parts.next()?;
    if core.is_empty() || !core.split('.').all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) {
        return None;
    }
    let mut nums: Vec<u64> = core.split('.').map(|n| n.parse().ok()).collect::<Option<_>>()?;
    for extra in parts {
        let rest = extra.strip_prefix("litoral.")?;
        nums.push(rest.parse().ok()?);
    }
    Some(nums)
}

/// A signed catalog can still be an old one served again: a client older than the one built into this launcher,
/// or older than the highest one this launcher has already verified (`seen`, per client id), is refused.
fn not_older_than_embedded(cat: &Catalog, policy: &Policy, seen: &BTreeMap<String, String>) -> Result<()> {
    let built_in = embedded(policy)?;
    for mine in &built_in.catalog.clients {
        if let Some(theirs) = cat.clients.iter().find(|c| c.id == mine.id) {
            if tag_numbers(&theirs.tag) < tag_numbers(&mine.tag) {
                return Err(Error::rust(
                    "rust_catalog_stale",
                    format!("{} {} is older than the built-in {}", mine.id, theirs.tag, mine.tag),
                ));
            }
        }
    }
    for theirs in &cat.clients {
        if let (Some(top), Some(mine)) = (seen.get(&theirs.id).and_then(|t| release_numbers(t)), release_numbers(&theirs.tag)) {
            if mine < top {
                return Err(Error::rust(
                    "rust_catalog_stale",
                    format!("{} {} is older than the highest seen before", theirs.id, theirs.tag),
                ));
            }
        }
    }
    Ok(())
}

/// `seen` raised to the tags of `cat`: only ever goes up, compared by the numbers of the tag, never by string.
fn raise_seen(seen: &BTreeMap<String, String>, cat: &Catalog) -> BTreeMap<String, String> {
    let mut out = seen.clone();
    for c in &cat.clients {
        let Some(mine) = release_numbers(&c.tag) else { continue };
        let higher = out.get(&c.id).and_then(|top| release_numbers(top)).map_or(true, |top| mine > top);
        if higher {
            out.insert(c.id.clone(), c.tag.clone());
        }
    }
    out
}

/// Signature, then structure, then freshness. The signature is checked on the raw bytes before they are parsed.
fn check_signed(raw: &[u8], sig: &str, key: &str, policy: &Policy, seen: &BTreeMap<String, String>) -> Result<Verified> {
    catalog_sig::verify_with(key, raw, sig)?;
    let (catalog, issues) = parse(raw, policy)?;
    not_older_than_embedded(&catalog, policy, seen)?;
    let raw = String::from_utf8(raw.to_vec()).map_err(|_| Error::rust("rust_catalog_invalid", "the catalog is not text"))?;
    Ok(Verified { catalog, issues, raw, sig: sig.trim().to_string() })
}

/// The saved copy (when it can be read and passes every check) and the highest tags seen so far, which are kept
/// even when the copy itself is not used.
async fn read_cache(paths: &Paths, policy: &Policy, key: &str) -> (Option<(u64, Verified)>, BTreeMap<String, String>) {
    let Some(file) = tokio::fs::read(paths.cache().join(CACHE_FILE)).await.ok().and_then(|b| serde_json::from_slice::<CacheFile>(&b).ok()) else {
        return (None, BTreeMap::new());
    };
    // The cache is only a place a catalog rests in: it passes the same checks as one fresh from the net,
    // signature included, so editing the file on disk gets nowhere.
    match check_signed(file.catalog.as_bytes(), &file.sig, key, policy, &file.highest) {
        Ok(v) => {
            let highest = raise_seen(&file.highest, &v.catalog);
            (Some((file.fetched_at, v)), highest)
        }
        Err(e) => {
            tracing::warn!("the saved rust catalog is not used: {e}");
            (None, file.highest)
        }
    }
}

static LAST_REMOTE_FAIL: AtomicU64 = AtomicU64::new(0);

/// A file of at most `max` bytes. A 404 is `missing`, any other failure `rust_catalog_unreachable`.
async fn download(http: &reqwest::Client, url: &str, max: usize, missing: Option<Error>) -> Result<Vec<u8>> {
    let resp = http.get(url).timeout(REMOTE_TIMEOUT).send().await.map_err(|e| Error::rust("rust_catalog_unreachable", e))?;
    if let Some(e) = missing {
        if resp.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(e);
        }
    }
    let resp = resp.error_for_status().map_err(|e| Error::rust("rust_catalog_unreachable", e))?;
    if resp.content_length().is_some_and(|n| n as usize > max) {
        return Err(Error::rust("rust_catalog_invalid", "the file is too big"));
    }
    let bytes = resp.bytes().await.map_err(|e| Error::rust("rust_catalog_unreachable", e))?;
    if bytes.len() > max {
        return Err(Error::rust("rust_catalog_invalid", "the file is too big"));
    }
    Ok(bytes.to_vec())
}

/// `url` and its signature `sig_url`, downloaded together and verified before anything is parsed.
async fn fetch(http: &reqwest::Client, url: &str, sig_url: &str, key: &str, policy: &Policy, seen: &BTreeMap<String, String>) -> Result<Verified> {
    let unsigned = Error::rust("rust_catalog_unsigned", "the catalog has no signature (404)");
    let (raw, sig) = futures::join!(
        download(http, url, MAX_CATALOG_BYTES, None),
        download(http, sig_url, catalog_sig::MAX_SIG_BYTES, Some(unsigned))
    );
    let raw = raw?;
    let sig = String::from_utf8(sig?).map_err(|_| Error::rust("rust_catalog_bad_signature", "the signature is not text"))?;
    check_signed(&raw, &sig, key, policy, seen)
}

/// The catalog named by [`ENV_CATALOG`], if set: a development way in. A failure is reported, not hidden.
async fn from_override(http: &reqwest::Client, value: &str, policy: &Policy) -> Result<CatalogView> {
    let value = value.trim();
    let (catalog, issues, source) = if value.starts_with("https://") {
        // Development only: no signature (see ENV_CATALOG).
        let bytes = download(http, value, MAX_CATALOG_BYTES, None).await?;
        let (c, i) = parse(&bytes, policy)?;
        (c, i, Source::Remote)
    } else {
        let path = match value.strip_prefix("file:///") {
            Some(rest) => {
                reqwest::Url::parse(&format!("file:///{rest}"))
                    .ok()
                    .and_then(|u| u.to_file_path().ok())
                    .ok_or_else(|| Error::rust("rust_catalog_invalid", format!("not a file address: {value}")))?
            }
            None => std::path::PathBuf::from(value),
        };
        let bytes = tokio::fs::read(&path)
            .await
            .map_err(|e| Error::rust("rust_catalog_invalid", format!("cannot read {}: {e}", path.display())))?;
        let (c, i) = parse(&bytes, policy)?;
        (c, i, Source::Local)
    };
    Ok(CatalogView { catalog, source, stale: false, issues })
}

/// See the module docs for the order. `refresh` ignores the validity time of the saved copy.
pub async fn load(paths: &Paths, http: &reqwest::Client, policy: &Policy, refresh: bool) -> Result<CatalogView> {
    if let Some(value) = std::env::var(ENV_CATALOG).ok().filter(|v| !v.trim().is_empty()) {
        return from_override(http, &value, policy).await;
    }
    load_from(paths, http, policy, (DEFAULT_REMOTE, DEFAULT_REMOTE_SIG), catalog_sig::CATALOG_PUBKEY_B64, refresh, now_secs()).await
}

pub(crate) async fn load_from(
    paths: &Paths,
    http: &reqwest::Client,
    policy: &Policy,
    (remote, remote_sig): (&str, &str),
    key: &str,
    refresh: bool,
    now: u64,
) -> Result<CatalogView> {
    let (cached, highest) = read_cache(paths, policy, key).await;
    if let Some((fetched_at, v)) = &cached {
        let fresh = now.saturating_sub(*fetched_at) < CACHE_TTL_SECS;
        if fresh && !refresh {
            return Ok(CatalogView { catalog: v.catalog.clone(), source: Source::Cache, stale: false, issues: v.issues.clone() });
        }
    }
    // Why the download was not used, when it was refused (not when it was just unreachable): shown with the issues.
    let mut refused = None;
    let backing_off = !refresh && now.saturating_sub(LAST_REMOTE_FAIL.load(Ordering::Relaxed)) < REMOTE_BACKOFF_SECS;
    if !backing_off {
        match fetch(http, remote, remote_sig, key, policy, &highest).await {
            Ok(v) => {
                let body = CacheFile { fetched_at: now, catalog: v.raw.clone(), sig: v.sig.clone(), highest: raise_seen(&highest, &v.catalog) };
                match serde_json::to_vec(&body) {
                    Ok(bytes) => {
                        if let Err(e) = write_atomic(&paths.cache().join(CACHE_FILE), &bytes).await {
                            tracing::debug!("could not save the rust catalog: {e}");
                        }
                    }
                    Err(e) => tracing::debug!("could not encode the rust catalog: {e}"),
                }
                return Ok(CatalogView { catalog: v.catalog, source: Source::Remote, stale: false, issues: v.issues });
            }
            Err(e) => {
                if e.is_rust("rust_catalog_unreachable") {
                    tracing::debug!("rust catalog not refreshed: {e}");
                } else {
                    tracing::warn!("the published rust catalog was refused: {e}");
                    refused = Some(format!("published catalog refused: {e}"));
                }
                LAST_REMOTE_FAIL.store(now, Ordering::Relaxed);
            }
        }
    }
    if let Some((_, v)) = cached {
        let mut issues = v.issues;
        issues.extend(refused);
        return Ok(CatalogView { catalog: v.catalog, source: Source::Cache, stale: true, issues });
    }
    let mut view = embedded(policy)?;
    view.issues.extend(refused);
    // Offline with nothing saved is the normal first run: the list is there, it just was not refreshed.
    view.stale = refresh;
    Ok(view)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{self, Req, Resp};

    const HASH: &str = "7a33e8127cec15b41c4f1a3e881bf1e1e83b4c2fcff1a8f14325c7ba0efb1776";
    const GOOD_URL: &str = "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1/litoral-rust-client-windows-x64.zip";

    fn catalog_json(url: &str, hash: &str, tag: &str) -> serde_json::Value {
        serde_json::json!({
            "schema": 1, "updated": "2026-12-24",
            "clients": [{
                "id": "litoral-rust-client", "name": "Litoral Rust Client", "license": "GPL-3.0-or-later",
                "homepage": "https://github.com/PedroRouge/litoral-launcher", "tag": tag, "stability": "experimental",
                "builds": [{ "os": "windows", "arch": "x86_64", "url": url, "sha256": hash, "size": 1000, "exe": "litoral-rust-client.exe" }],
                "versions": [{ "mc": "26.3", "support": "native" }, { "mc": "1.21.1", "support": "untested" }]
            }]
        })
    }

    fn release() -> Policy {
        Policy::for_build(false, false)
    }

    fn builds_of(v: serde_json::Value, policy: &Policy) -> (usize, Vec<String>) {
        let (c, issues) = parse(v.to_string().as_bytes(), policy).expect("parses");
        (c.clients[0].builds.len(), issues)
    }

    #[test]
    fn a_valid_catalog_passes_and_the_embedded_one_is_valid() {
        let (n, issues) = builds_of(catalog_json(GOOD_URL, HASH, "v1"), &release());
        assert_eq!((n, issues.len()), (1, 0));
        let e = embedded(&release()).expect("embedded");
        assert_eq!(e.source, Source::Embedded);
        assert!(e.issues.is_empty(), "{:?}", e.issues);
        assert!(!e.catalog.clients[0].versions.is_empty());
    }

    #[test]
    fn a_hash_that_is_missing_or_malformed_drops_the_build() {
        for bad in ["", "abc", &"g".repeat(64), &"a".repeat(63)] {
            let (n, issues) = builds_of(catalog_json(GOOD_URL, bad, "v1"), &release());
            assert_eq!(n, 0, "hash {bad:?}");
            assert!(issues[0].contains("sha256"), "{issues:?}");
        }
        let mut v = catalog_json(GOOD_URL, HASH, "v1");
        v["clients"][0]["builds"][0].as_object_mut().unwrap().remove("sha256");
        assert!(parse(v.to_string().as_bytes(), &release()).is_err(), "no hash field at all is not a catalog");
    }

    #[test]
    fn addresses_outside_the_allowlist_are_dropped() {
        let ok = "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1";
        for url in [
            // the old repository and other owners / repositories
            "https://github.com/Mates-Labs/litoral-rust-client/releases/download/v1/a.zip",
            "https://github.com/Mates-Labs/litoral-launcher/releases/download/rust-client-v1/a.zip",
            "https://github.com/PedroRouge/other-repo/releases/download/rust-client-v1/a.zip",
            "https://github.com/PommeMC/Client/releases/download/rust-client-v1/a.zip",
            // other hosts that look like GitHub
            "https://evil.example/PedroRouge/litoral-launcher/releases/download/rust-client-v1/a.zip",
            "https://github.com.evil.example/PedroRouge/litoral-launcher/releases/download/rust-client-v1/a.zip",
            "https://github.com@evil.example/PedroRouge/litoral-launcher/releases/download/rust-client-v1/a.zip",
            "https://objects.githubusercontent.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1/a.zip",
            // a tag of another family: the launcher's own releases, or any other tag
            "https://github.com/PedroRouge/litoral-launcher/releases/download/v0.1.38/a.zip",
            "https://github.com/PedroRouge/litoral-launcher/releases/download/v1/a.zip",
            "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client/a.zip",
            "https://github.com/PedroRouge/litoral-launcher/releases/download/Rust-Client-v1/a.zip",
            "https://github.com/PedroRouge/litoral-launcher/releases/latest/download/a.zip",
            // shape of the rest of the path
            &format!("{ok}/sub/a.zip"),
            &format!("{ok}/"),
            &format!("{ok}"),
            &format!("{ok}/a%2Fb.zip"),
            &format!("{ok}%2F..%2Fv1/a.zip"),
            "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1/../../../../evil/a.zip",
            "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v/../v0.1.38/a.zip",
            // scheme, port, query, fragment
            "http://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1/a.zip",
            "ftp://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1/a.zip",
            "https://github.com:444/PedroRouge/litoral-launcher/releases/download/rust-client-v1/a.zip",
            "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1/a.zip?x=1",
            "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1/a.zip#x",
            "not a url",
        ] {
            let (n, issues) = builds_of(catalog_json(url, HASH, "v1"), &release());
            assert_eq!(n, 0, "{url}");
            assert!(issues[0].contains("not allowed"), "{issues:?}");
        }
    }

    #[test]
    fn the_client_release_address_is_accepted() {
        for url in [
            GOOD_URL,
            "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v0.2.16-litoral.1/litoral-rust-client-0.2.16-litoral.1-windows-x64.zip",
            "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v0.2.16-litoral.12/c.zip",
        ] {
            let (n, issues) = builds_of(catalog_json(url, HASH, "v1"), &release());
            assert_eq!((n, issues.len()), (1, 0), "{url}: {issues:?}");
        }
    }

    const LINUX_URL: &str = "https://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1/litoral-rust-client-linux-x86_64.zip";
    const LINUX_HASH: &str = "11aa33e8127cec15b41c4f1a3e881bf1e1e83b4c2fcff1a8f14325c7ba0efb17";

    fn both_platforms() -> serde_json::Value {
        let mut v = catalog_json(GOOD_URL, HASH, "v1");
        v["clients"][0]["builds"] = serde_json::json!([
            { "os": "windows", "arch": "x86_64", "url": GOOD_URL, "sha256": HASH, "size": 1000, "exe": "litoral-rust-client/litoral-rust-client.exe" },
            { "os": "linux", "arch": "x86_64", "url": LINUX_URL, "sha256": LINUX_HASH, "size": 2000, "exe": "litoral-rust-client/litoral-rust-client" }
        ]);
        v
    }

    #[test]
    fn a_release_with_a_build_for_each_system_keeps_both_and_each_system_takes_its_own() {
        let (c, issues) = parse(both_platforms().to_string().as_bytes(), &release()).unwrap();
        assert!(issues.is_empty(), "{issues:?}");
        let client = &c.clients[0];
        assert_eq!(client.builds.len(), 2);
        let win = super::super::install::pick_build(client, "windows", "x86_64").unwrap();
        let lin = super::super::install::pick_build(client, "linux", "x86_64").unwrap();
        assert_eq!((win.sha256.as_str(), win.exe.as_str()), (HASH, "litoral-rust-client/litoral-rust-client.exe"));
        assert_eq!((lin.sha256.as_str(), lin.exe.as_str(), lin.size), (LINUX_HASH, "litoral-rust-client/litoral-rust-client", 2000));
        for (os, arch) in [("linux", "aarch64"), ("macos", "aarch64"), ("windows", "aarch64")] {
            assert!(super::super::install::pick_build(client, os, arch).is_none(), "{os} {arch}");
        }
    }

    #[test]
    fn a_linux_build_is_checked_like_the_windows_one() {
        let bad = |field: &str, value: serde_json::Value| {
            let mut v = both_platforms();
            v["clients"][0]["builds"][1][field] = value;
            let (c, issues) = parse(v.to_string().as_bytes(), &release()).unwrap();
            (c.clients[0].builds.len(), issues)
        };
        for (field, value) in [
            ("sha256", serde_json::json!("nothex")),
            ("exe", serde_json::json!("../litoral-rust-client")),
            ("exe", serde_json::json!("/usr/bin/litoral-rust-client")),
            ("url", serde_json::json!("https://evil.example/litoral-rust-client-linux.zip")),
            ("url", serde_json::json!("http://github.com/PedroRouge/litoral-launcher/releases/download/rust-client-v1/c.zip")),
            ("size", serde_json::json!(0)),
            ("arch", serde_json::json!("aarch64")),
        ] {
            let (n, issues) = bad(field, value.clone());
            assert_eq!(n, 1, "{field}={value}: only the Windows build is left");
            assert!(issues.iter().any(|i| i.contains("linux")), "{field}={value}: {issues:?}");
        }
        // Two Linux files: the first one wins.
        let mut v = both_platforms();
        let dup = v["clients"][0]["builds"][1].clone();
        v["clients"][0]["builds"].as_array_mut().unwrap().push(dup);
        assert_eq!(parse(v.to_string().as_bytes(), &release()).unwrap().0.clients[0].builds.len(), 2);
    }

    #[test]
    fn the_embedded_catalog_is_valid_and_its_address_matches_its_tag() {
        let e = embedded(&release()).expect("embedded");
        assert!(e.issues.is_empty(), "{:?}", e.issues);
        let client = &e.catalog.clients[0];
        // `builds: []` is allowed while nothing is published; once there is one, it must be the real one.
        for b in &client.builds {
            assert!(release().url_allowed(&b.url), "{}", b.url);
            assert!(b.url.starts_with(&format!(
                "https://github.com/{RELEASES_REPO}/releases/download/rust-client-{}/",
                client.tag
            )), "tag {} vs {}", client.tag, b.url);
            assert!(b.url.starts_with(&format!("https://github.com/{RELEASES_REPO}/releases/download/{RELEASE_TAG_PREFIX}")));
            assert_eq!(b.sha256.len(), 64);
            assert!(b.size > 1_000_000 && b.size < MAX_ARTIFACT_BYTES, "size {}", b.size);
            let want = if b.os == "linux" { "litoral-rust-client/litoral-rust-client" } else { "litoral-rust-client/litoral-rust-client.exe" };
            assert_eq!(b.exe, want, "{} build", b.os);
        }
        assert!(!client.builds.is_empty(), "the beta ships with its Windows build");
    }

    #[test]
    fn the_embedded_versions_are_split_by_what_was_actually_tested() {
        let e = embedded(&release()).expect("embedded");
        let vs = &e.catalog.clients[0].versions;
        let of = |s: Support| -> Vec<&str> { vs.iter().filter(|v| v.support == s).map(|v| v.mc.as_str()).collect() };
        assert_eq!(of(Support::Native), ["26.3"]);
        let mut translated = of(Support::Translated);
        translated.sort();
        let mut want = vec!["1.21.11", "1.21.10", "1.21.8", "1.21.6", "1.21.5", "1.21.4", "1.21.3", "1.21.1", "1.20.6", "1.20.4", "1.20.2", "1.20.1"];
        want.sort();
        assert_eq!(translated, want);
        for mc in ["26.4", "26.2", "26.1.2", "1.21.9", "1.21.7", "1.21.2", "1.21", "1.20.5", "1.20.3", "1.20"] {
            assert!(of(Support::Untested).contains(&mc), "{mc} stays untested");
        }
        // An untested version always says why, in both languages; the one flaky verified version says so too.
        for v in vs.iter().filter(|v| v.support == Support::Untested || v.mc == "1.21.10") {
            let c = v.caveat.as_ref().unwrap_or_else(|| panic!("{} needs a caveat", v.mc));
            assert!(!c.es.is_empty() && !c.en.is_empty(), "{}", v.mc);
        }
        let mut seen = std::collections::HashSet::new();
        assert!(vs.iter().all(|v| seen.insert(v.mc.as_str())), "no duplicated version");
    }

    #[test]
    fn redirects_only_go_to_github_hosts_over_https() {
        let u = |s: &str| reqwest::Url::parse(s).unwrap();
        for ok in [
            "https://github.com/x",
            "https://objects.githubusercontent.com/github-production-release-asset/1?X-Amz=1",
            "https://release-assets.githubusercontent.com/github-production-release-asset/1?sp=r",
            "https://GitHub.com/x",
        ] {
            assert!(redirect_allowed(&u(ok), REDIRECT_HOSTS, true), "{ok}");
        }
        for bad in [
            "http://github.com/x",
            "https://evil.example/x",
            "https://github.com.evil.example/x",
            "https://evilgithubusercontent.com/x",
            "https://x.objects.githubusercontent.com/x",
            "https://user@github.com/x",
            "https://raw.githubusercontent.com/x",
            "file:///C:/x.zip",
            "ftp://github.com/x",
        ] {
            assert!(!redirect_allowed(&u(bad), REDIRECT_HOSTS, true), "{bad}");
        }
    }

    static TEST_HOSTS: &[&str] = &["127.0.0.1"];

    #[tokio::test]
    async fn the_download_follows_an_allowed_redirect_and_refuses_another_host() {
        use crate::download::{Downloader, Tracker};
        let bytes = b"zip bytes".to_vec();
        let body = bytes.clone();
        let server = mock::start(move |r: &Req| match r.path.as_str() {
            "/asset" => Resp::status(302).with_header("Location", "/stored/file.zip"),
            "/stored/file.zip" => Resp::bytes(body.clone()),
            "/evil" => {
                let host = r.header("host").unwrap_or("127.0.0.1:1").replace("127.0.0.1", "localhost");
                Resp::status(302).with_header("Location", &format!("http://{host}/stored/file.zip"))
            }
            "/loop" => Resp::status(302).with_header("Location", "/loop"),
            _ => Resp::status(404),
        })
        .await;
        let dir = std::env::temp_dir().join(format!("ll-redirect-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let sha = {
            use sha2::{Digest, Sha256};
            hex::encode(Sha256::digest(&bytes))
        };
        let strict = Downloader::new(reqwest::Client::new()).with_client(artifact_client_for(TEST_HOSTS, false).unwrap());
        let t = Tracker::new("download", None);
        let dest = dir.join("ok.zip");
        strict.download_sha256(&format!("{}/asset", server.base), &dest, &sha, bytes.len() as u64, 1 << 20, &t).await.expect("allowed redirect");
        assert_eq!(std::fs::read(&dest).unwrap(), bytes);
        for bad in ["/evil", "/loop"] {
            let dest = dir.join(format!("bad{}.zip", bad.len()));
            let t = Tracker::new("download", None);
            let r = strict.download_sha256(&format!("{}{bad}", server.base), &dest, &sha, bytes.len() as u64, 1 << 20, &t).await;
            assert!(r.is_err(), "{bad} must not be followed");
            assert!(!dest.exists());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_files_only_in_development_or_with_the_variable() {
        let file = "file:///C:/dev/litoral-rust-client/dist/client.zip";
        // a release build without the variable
        assert_eq!(builds_of(catalog_json(file, HASH, "v1"), &Policy::for_build(false, false)).0, 0);
        // a release build run with the variable
        assert_eq!(builds_of(catalog_json(file, HASH, "v1"), &Policy::for_build(false, true)).0, 1);
        // a debug build
        assert_eq!(builds_of(catalog_json(file, HASH, "v1"), &Policy::for_build(true, false)).0, 1);
        // a file address that names another machine is never a local file
        let unc = "file://evil-host/share/client.zip";
        assert_eq!(builds_of(catalog_json(unc, HASH, "v1"), &Policy::for_build(true, true)).0, 0);
    }

    #[test]
    fn unsafe_programs_sizes_and_platforms_are_dropped() {
        for (field, value) in [
            ("exe", serde_json::json!("../x.exe")),
            ("exe", serde_json::json!("C:\\x.exe")),
            ("exe", serde_json::json!("/etc/passwd")),
            ("exe", serde_json::json!("")),
            ("size", serde_json::json!(0)),
            ("size", serde_json::json!(MAX_ARTIFACT_BYTES + 1)),
            ("os", serde_json::json!("macos")),
            ("arch", serde_json::json!("arm64")),
        ] {
            let mut v = catalog_json(GOOD_URL, HASH, "v1");
            v["clients"][0]["builds"][0][field] = value.clone();
            assert_eq!(builds_of(v, &release()).0, 0, "{field}={value}");
        }
    }

    #[test]
    fn schemas_and_clients_that_are_not_ours_are_refused() {
        let mut v = catalog_json(GOOD_URL, HASH, "v1");
        v["schema"] = serde_json::json!(2);
        let e = parse(v.to_string().as_bytes(), &release()).unwrap_err();
        assert!(e.is_rust("rust_catalog_invalid"), "{e}");
        assert!(parse(b"{ not json", &release()).is_err());
        assert!(parse(&vec![b' '; MAX_CATALOG_BYTES + 1], &release()).is_err());

        let mut v = catalog_json(GOOD_URL, HASH, "v1");
        v["clients"][0]["id"] = serde_json::json!("../evil");
        let (c, issues) = parse(v.to_string().as_bytes(), &release()).unwrap();
        assert!(c.clients.is_empty() && !issues.is_empty());

        let mut v = catalog_json(GOOD_URL, HASH, "v1");
        let dup = v["clients"][0].clone();
        v["clients"].as_array_mut().unwrap().push(dup);
        assert_eq!(parse(v.to_string().as_bytes(), &release()).unwrap().0.clients.len(), 1);
    }

    #[test]
    fn versions_are_deduplicated_and_unknown_fields_are_ignored() {
        let mut v = catalog_json(GOOD_URL, HASH, "v1");
        v["clients"][0]["versions"] = serde_json::json!([
            { "mc": "26.3", "support": "native", "future": 1 },
            { "mc": "26.3", "support": "translated" },
            { "mc": "../x", "support": "native" }
        ]);
        v["somethingNew"] = serde_json::json!(true);
        let (c, issues) = parse(v.to_string().as_bytes(), &release()).unwrap();
        assert_eq!(c.clients[0].versions.len(), 1);
        assert_eq!(issues.len(), 2);
    }

    #[test]
    fn the_hash_is_kept_lowercase() {
        let (c, _) = parse(catalog_json(GOOD_URL, &HASH.to_uppercase(), "v1").to_string().as_bytes(), &release()).unwrap();
        assert_eq!(c.clients[0].builds[0].sha256, HASH);
    }

    fn tmp(tag: &str) -> std::path::PathBuf {
        crate::util::scratch(tag)
    }

    // --- signed catalog: fixtures signed with a throwaway key (see tests/fixtures/catalog-sig/README.md) ---
    const KEY: &str = include_str!("../../tests/fixtures/catalog-sig/test.pub");
    const SIGNED: &[u8] = include_bytes!("../../tests/fixtures/catalog-sig/catalog.json");
    const SIGNED_SIG: &[u8] = include_bytes!("../../tests/fixtures/catalog-sig/catalog.json.minisig");
    const OLD: &[u8] = include_bytes!("../../tests/fixtures/catalog-sig/catalog-old.json");
    const OLD_SIG: &[u8] = include_bytes!("../../tests/fixtures/catalog-sig/catalog-old.json.minisig");
    const OTHER_KEY_SIG: &[u8] = include_bytes!("../../tests/fixtures/catalog-sig/catalog.other-key.minisig");
    const WRONG_FILE_SIG: &[u8] = include_bytes!("../../tests/fixtures/catalog-sig/catalog.wrong-file.minisig");
    const SIGNED_TAG: &str = "v9.0.0-litoral.1";

    /// A server with `catalog.json` and, unless `sig` is None, `catalog.json.minisig`.
    async fn serve(catalog: &[u8], sig: Option<&[u8]>) -> mock::MockServer {
        let (catalog, sig) = (catalog.to_vec(), sig.map(<[u8]>::to_vec));
        mock::start(move |r: &Req| match (r.path.as_str(), &sig) {
            ("/catalog.json", _) => Resp::bytes(catalog.clone()),
            ("/catalog.json.minisig", Some(s)) => Resp::bytes(s.clone()),
            _ => Resp::status(404),
        })
        .await
    }

    async fn load(srv: &mock::MockServer, paths: &Paths, refresh: bool, now: u64) -> CatalogView {
        let (url, sig) = (format!("{}/catalog.json", srv.base), format!("{}/catalog.json.minisig", srv.base));
        load_from(paths, &reqwest::Client::new(), &release(), (&url, &sig), KEY.trim(), refresh, now).await.unwrap()
    }

    fn tag_of(v: &CatalogView) -> &str {
        &v.catalog.clients[0].tag
    }

    #[tokio::test]
    async fn the_catalog_comes_fresh_then_from_cache_then_from_the_built_in_copy() {
        let srv = serve(SIGNED, Some(SIGNED_SIG)).await;
        let dir = tmp("flow");
        let paths = Paths::new(dir.clone());
        // 1. nothing saved: downloaded, verified and saved
        let v = load(&srv, &paths, false, 1_000_000).await;
        assert_eq!((v.source, v.stale, tag_of(&v)), (Source::Remote, false, SIGNED_TAG));
        assert!(paths.cache().join(CACHE_FILE).exists());
        assert_eq!(srv.hit_count("/catalog.json"), 2, "the catalog and its signature");
        // 2. inside the validity time: no request
        let v = load(&srv, &paths, false, 1_000_000 + 3600).await;
        assert_eq!((v.source, v.stale), (Source::Cache, false));
        assert_eq!(srv.hit_count("/catalog.json"), 2);
        // 3. a refresh asks again even inside the validity time
        let v = load(&srv, &paths, true, 1_000_000 + 3601).await;
        assert_eq!(v.source, Source::Remote);
        assert_eq!(srv.hit_count("/catalog.json"), 4);
        // 4. past the validity time and offline: the old copy (verified again), marked stale
        let offline = ("http://127.0.0.1:9/catalog.json", "http://127.0.0.1:9/catalog.json.minisig");
        let http = reqwest::Client::new();
        let v = load_from(&paths, &http, &release(), offline, KEY.trim(), false, 1_003_601 + CACHE_TTL_SECS + 5).await.unwrap();
        assert_eq!((v.source, v.stale, tag_of(&v)), (Source::Cache, true, SIGNED_TAG));
        // 5. nothing saved and offline: the catalog inside the launcher
        let other = Paths::new(tmp("empty"));
        let v = load_from(&other, &http, &release(), offline, KEY.trim(), true, 5).await.unwrap();
        assert_eq!(v.source, Source::Embedded);
        assert!(!v.catalog.clients.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The remote is refused: the built-in catalog is shown, nothing is saved, and the reason is in `issues`.
    async fn assert_refused(catalog: &[u8], sig: Option<&[u8]>, code: &str, tag: &str) {
        let srv = serve(catalog, sig).await;
        let dir = tmp(tag);
        let paths = Paths::new(dir.clone());
        let v = load(&srv, &paths, true, 10).await;
        assert_eq!(v.source, Source::Embedded, "{tag}");
        assert!(v.issues.iter().any(|i| i.contains(code)), "{tag}: {:?}", v.issues);
        assert!(!paths.cache().join(CACHE_FILE).exists(), "{tag}: a refused catalog is never saved");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_catalog_without_a_valid_signature_is_not_used_nor_saved() {
        assert_refused(SIGNED, None, "rust_catalog_unsigned", "nosig").await;
        let mut changed = SIGNED.to_vec();
        changed[20] ^= 1;
        assert_refused(&changed, Some(SIGNED_SIG), "rust_catalog_bad_signature", "changed").await;
        assert_refused(SIGNED, Some(OTHER_KEY_SIG), "rust_catalog_bad_signature", "otherkey").await;
        assert_refused(SIGNED, Some(WRONG_FILE_SIG), "rust_catalog_bad_signature", "wrongfile").await;
        assert_refused(SIGNED, Some(b"garbage"), "rust_catalog_bad_signature", "garbage").await;
        // a valid signature of an old catalog: refused as a rollback
        assert_refused(OLD, Some(OLD_SIG), "rust_catalog_stale", "old").await;
    }

    #[tokio::test]
    async fn a_remote_catalog_that_does_not_pass_is_not_used_nor_saved() {
        // signed, but of a schema this launcher does not read
        let srv = mock::start(|_: &Req| Resp::json(serde_json::json!({ "schema": 99, "updated": "x", "clients": [] }))).await;
        let dir = tmp("bad");
        let paths = Paths::new(dir.clone());
        let (url, sig) = (format!("{}/c.json", srv.base), format!("{}/c.json.minisig", srv.base));
        let v = load_from(&paths, &reqwest::Client::new(), &release(), (&url, &sig), KEY.trim(), true, 10).await.unwrap();
        assert_eq!(v.source, Source::Embedded);
        assert!(!paths.cache().join(CACHE_FILE).exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    async fn offline_load(paths: &Paths, now: u64) -> CatalogView {
        let offline = ("http://127.0.0.1:9/catalog.json", "http://127.0.0.1:9/catalog.json.minisig");
        load_from(paths, &reqwest::Client::new(), &release(), offline, KEY.trim(), false, now).await.unwrap()
    }

    fn write_cache(paths: &Paths, name: &str, body: serde_json::Value) {
        std::fs::create_dir_all(paths.cache()).unwrap();
        std::fs::write(paths.cache().join(name), body.to_string()).unwrap();
    }

    #[tokio::test]
    async fn a_cached_catalog_is_verified_again_on_read() {
        let text = std::str::from_utf8(SIGNED).unwrap();
        let sig = std::str::from_utf8(SIGNED_SIG).unwrap();
        // untouched: used
        let dir = tmp("cache-ok");
        let paths = Paths::new(dir.clone());
        write_cache(&paths, CACHE_FILE, serde_json::json!({ "fetchedAt": 1_000_000, "catalog": text, "sig": sig }));
        let v = offline_load(&paths, 1_000_001).await;
        assert_eq!((v.source, tag_of(&v)), (Source::Cache, SIGNED_TAG));
        let _ = std::fs::remove_dir_all(dir);
        // someone edited the saved catalog (here: another host for the zip) and kept the old signature
        let evil = text.replace("github.com/PedroRouge", "evil.example/PedroRouge");
        // the edited copy is not used; neither is a copy with no signature, or the signature of an old catalog
        let old = std::str::from_utf8(OLD_SIG).unwrap();
        for (what, catalog, sig) in [("edited", evil.as_str(), sig), ("unsigned", text, ""), ("old signature", text, old)] {
            let dir = tmp("cache-bad");
            let paths = Paths::new(dir.clone());
            write_cache(&paths, CACHE_FILE, serde_json::json!({ "fetchedAt": 1_000_000, "catalog": catalog, "sig": sig }));
            let v = offline_load(&paths, 1_000_001).await;
            assert_eq!(v.source, Source::Embedded, "{what}");
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[tokio::test]
    async fn the_saved_copy_of_older_launchers_is_ignored() {
        // `rust-catalog.json` is what 0.1.38 / 0.1.39 write, without any verification
        let dir = tmp("v1");
        let paths = Paths::new(dir.clone());
        write_cache(&paths, "rust-catalog.json", serde_json::json!({
            "fetchedAt": 1_000_000,
            "catalog": catalog_json(GOOD_URL, HASH, "v99")
        }));
        let v = offline_load(&paths, 1_000_001).await;
        assert_eq!(v.source, Source::Embedded);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn client_id() -> String {
        embedded(&release()).unwrap().catalog.clients[0].id.clone()
    }

    fn seen(tag: &str) -> BTreeMap<String, String> {
        BTreeMap::from([(client_id(), tag.to_string())])
    }

    #[test]
    fn a_catalog_below_the_highest_seen_is_refused_equal_or_higher_passes() {
        let (cat, _) = parse(SIGNED, &release()).unwrap();
        let tag = cat.clients[0].tag.clone();
        // below what was seen: rollback (numbers, not strings: v10 > v9)
        let e = not_older_than_embedded(&cat, &release(), &seen("v10.0.0-litoral.1")).unwrap_err();
        assert!(e.to_string().contains("rust_catalog_stale") || format!("{e:?}").contains("rust_catalog_stale"), "{e}");
        assert!(not_older_than_embedded(&cat, &release(), &seen("v9.0.0-litoral.2")).is_err());
        // equal, higher, or nothing seen: fine
        assert!(not_older_than_embedded(&cat, &release(), &seen(&tag)).is_ok());
        assert!(not_older_than_embedded(&cat, &release(), &seen("v8.9.9-litoral.9")).is_ok());
        assert!(not_older_than_embedded(&cat, &release(), &BTreeMap::new()).is_ok());
    }

    #[test]
    fn the_highest_seen_only_goes_up() {
        let (cat, _) = parse(SIGNED, &release()).unwrap();
        let id = client_id();
        let up = raise_seen(&seen("v0.0.1-litoral.1"), &cat);
        assert_eq!(up[&id], SIGNED_TAG);
        // a lower tag never lowers it, and v10 beats v9 although "v9" > "v10" as text
        let kept = raise_seen(&seen("v10.0.0-litoral.1"), &cat);
        assert_eq!(kept[&id], "v10.0.0-litoral.1");
    }

    #[tokio::test]
    async fn the_highest_seen_is_saved_and_a_rollback_is_refused_after_it() {
        let srv = serve(SIGNED, Some(SIGNED_SIG)).await;
        let dir = tmp("highest");
        let paths = Paths::new(dir.clone());
        let v = load(&srv, &paths, true, 1_000_000).await;
        assert_eq!(v.source, Source::Remote);
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(paths.cache().join(CACHE_FILE)).unwrap()).unwrap();
        assert_eq!(saved["highest"][client_id()], SIGNED_TAG);
        // the saved mark moves above what the server now offers: the same signed catalog is a rollback
        let mut tampered = saved.clone();
        tampered["highest"][client_id()] = serde_json::json!("v99.0.0-litoral.1");
        write_cache(&paths, CACHE_FILE, tampered);
        let v = load(&srv, &paths, true, 1_000_100).await;
        assert_eq!(v.source, Source::Embedded, "neither the download nor the saved copy is below the mark");
        assert!(v.issues.iter().any(|i| i.contains("rust_catalog_stale")), "{:?}", v.issues);
        // the mark survives the refusal
        let after: serde_json::Value = serde_json::from_slice(&std::fs::read(paths.cache().join(CACHE_FILE)).unwrap()).unwrap();
        assert_eq!(after["highest"][client_id()], "v99.0.0-litoral.1");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_saved_copy_without_the_new_field_still_reads() {
        // written by 0.1.41 and before: no `highest`
        let text = std::str::from_utf8(SIGNED).unwrap();
        let sig = std::str::from_utf8(SIGNED_SIG).unwrap();
        let dir = tmp("nofield");
        let paths = Paths::new(dir.clone());
        write_cache(&paths, CACHE_FILE, serde_json::json!({ "fetchedAt": 1_000_000, "catalog": text, "sig": sig }));
        let v = offline_load(&paths, 1_000_001).await;
        assert_eq!((v.source, tag_of(&v)), (Source::Cache, SIGNED_TAG));
        // a fresh download then writes the mark
        let srv = serve(SIGNED, Some(SIGNED_SIG)).await;
        let v = load(&srv, &paths, true, 1_000_002).await;
        assert_eq!(v.source, Source::Remote);
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(paths.cache().join(CACHE_FILE)).unwrap()).unwrap();
        assert_eq!(saved["highest"][client_id()], SIGNED_TAG);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn cat_with(tag: &str) -> Catalog {
        let (mut cat, _) = parse(SIGNED, &release()).unwrap();
        cat.clients[0].tag = tag.to_string();
        cat
    }

    #[test]
    fn a_prerelease_never_raises_the_mark_above_the_final() {
        let id = client_id();
        let m = raise_seen(&BTreeMap::new(), &cat_with("v0.2.16-litoral.3"));
        assert_eq!(m[&id], "v0.2.16-litoral.3");
        // rc / beta of the same or a later version: ignored
        for pre in ["v0.2.16-litoral.3-rc1", "v0.2.17-rc1", "v0.2.16-beta.2"] {
            assert_eq!(raise_seen(&m, &cat_with(pre))[&id], "v0.2.16-litoral.3", "{pre}");
            assert!(raise_seen(&BTreeMap::new(), &cat_with(pre)).is_empty(), "{pre}");
        }
        // a final after the rc was seen is accepted
        assert!(not_older_than_embedded(&cat_with("v0.2.16-litoral.3"), &release(), &raise_seen(&BTreeMap::new(), &cat_with("v0.2.16-litoral.3-rc1"))).is_ok());
        // and a later final raises it
        assert_eq!(raise_seen(&m, &cat_with("v0.2.16-litoral.4"))[&id], "v0.2.16-litoral.4");
    }

    #[test]
    fn a_tag_without_digits_does_not_block_a_valid_catalog() {
        let seen = BTreeMap::from([(client_id(), "v9.0.0-litoral.1".to_string())]);
        // the stored mark is not comparable (garbage): no block
        let bad_mark = BTreeMap::from([(client_id(), "latest".to_string())]);
        assert!(not_older_than_embedded(&cat_with("v9.0.0-litoral.1"), &release(), &bad_mark).is_ok());
        // an incoming tag that is not comparable is not refused by the mark (the built-in floor still applies), and does not raise it
        let c = cat_with("v1.0.0-rc1");
        assert!(not_older_than_embedded(&c, &release(), &seen).is_ok());
        assert_eq!(raise_seen(&seen, &c), seen);
        assert_eq!(raise_seen(&seen, &cat_with("nightly")), seen);
    }

    #[test]
    fn tags_are_compared_by_their_numbers() {
        assert!(tag_numbers("v0.2.16-litoral.3") < tag_numbers("v0.2.16-litoral.10"));
        assert!(tag_numbers("v0.2.16-litoral.3") < tag_numbers("v0.3.0-litoral.1"));
        assert!(tag_numbers("v0.2.16-litoral.3") == tag_numbers("0.2.16-litoral.3"));
    }
}
