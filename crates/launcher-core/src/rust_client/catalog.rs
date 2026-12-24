//! The catalog of Rust clients: what exists, which Minecraft versions each plays, and the exact
//! files (pinned by SHA-256) that may be downloaded and run. Curated by us, never taken from a
//! "latest" release.
//!
//! Where it comes from, in order: a copy no older than six hours, a fresh download, an older copy
//! that is still on disk, and last the catalog built into the launcher, so the list is never empty.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::paths::Paths;
use crate::util::{now_secs, write_atomic};

/// The only schema this launcher reads. A newer catalog is ignored, not guessed at.
pub const SCHEMA: u32 = 1;
/// Variable that points the launcher at another catalog: a file path, `file:///...` or an https address.
/// Setting it is the way to try a build that is not published yet; it also lets `file:///` artifacts in.
pub const ENV_CATALOG: &str = "LITORAL_RUST_CATALOG";
/// Where the published catalog is read from (best effort: offline or missing, the built-in one is used).
pub const DEFAULT_REMOTE: &str = "https://github.com/Mates-Labs/litoral-rust-client/releases/latest/download/catalog.json";

/// Files may only come from a release of our own fork. One entry per allowed place; edit here to move it.
const ARTIFACT_PREFIXES: &[&str] = &["https://github.com/Mates-Labs/litoral-rust-client/releases/download/"];

const EMBEDDED: &str = include_str!("catalog.json");
const CACHE_FILE: &str = "rust-catalog.json";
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
    /// `https://github.com/Mates-Labs/litoral-rust-client/releases/download/...`; `file:///...` only in development.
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
                clean && self.artifact_prefixes.iter().any(|p| parsed.as_str().starts_with(p.as_str()))
            }
            _ => false,
        }
    }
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

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CacheFile {
    fetched_at: u64,
    catalog: Catalog,
}

async fn read_cache(paths: &Paths, policy: &Policy) -> Option<(CacheFile, Vec<String>)> {
    let bytes = tokio::fs::read(paths.cache().join(CACHE_FILE)).await.ok()?;
    let file: CacheFile = serde_json::from_slice(&bytes).ok()?;
    // The cache is only a place a catalog rests in: it passes the same checks as one fresh from the net.
    let (catalog, issues) = validate(file.catalog.clone(), policy).ok()?;
    Some((CacheFile { fetched_at: file.fetched_at, catalog }, issues))
}

static LAST_REMOTE_FAIL: AtomicU64 = AtomicU64::new(0);

async fn fetch(http: &reqwest::Client, url: &str, policy: &Policy) -> Result<(Catalog, Vec<String>)> {
    let resp = http
        .get(url)
        .timeout(REMOTE_TIMEOUT)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| Error::rust("rust_catalog_unreachable", e))?;
    if resp.content_length().is_some_and(|n| n as usize > MAX_CATALOG_BYTES) {
        return Err(Error::rust("rust_catalog_invalid", "the catalog is too big"));
    }
    let bytes = resp.bytes().await.map_err(|e| Error::rust("rust_catalog_unreachable", e))?;
    parse(&bytes, policy)
}

/// The catalog named by [`ENV_CATALOG`], if set: a development way in. A failure is reported, not hidden.
async fn from_override(http: &reqwest::Client, value: &str, policy: &Policy) -> Result<CatalogView> {
    let value = value.trim();
    let (catalog, issues, source) = if value.starts_with("https://") {
        let (c, i) = fetch(http, value, policy).await?;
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
    load_from(paths, http, policy, DEFAULT_REMOTE, refresh, now_secs()).await
}

pub(crate) async fn load_from(
    paths: &Paths,
    http: &reqwest::Client,
    policy: &Policy,
    remote: &str,
    refresh: bool,
    now: u64,
) -> Result<CatalogView> {
    let cached = read_cache(paths, policy).await;
    if let Some((file, issues)) = &cached {
        let fresh = now.saturating_sub(file.fetched_at) < CACHE_TTL_SECS;
        if fresh && !refresh {
            return Ok(CatalogView { catalog: file.catalog.clone(), source: Source::Cache, stale: false, issues: issues.clone() });
        }
    }
    let backing_off = !refresh && now.saturating_sub(LAST_REMOTE_FAIL.load(Ordering::Relaxed)) < REMOTE_BACKOFF_SECS;
    if !backing_off {
        match fetch(http, remote, policy).await {
            Ok((catalog, issues)) => {
                let body = CacheFile { fetched_at: now, catalog: catalog.clone() };
                match serde_json::to_vec(&body) {
                    Ok(bytes) => {
                        if let Err(e) = write_atomic(&paths.cache().join(CACHE_FILE), &bytes).await {
                            tracing::debug!("could not save the rust catalog: {e}");
                        }
                    }
                    Err(e) => tracing::debug!("could not encode the rust catalog: {e}"),
                }
                return Ok(CatalogView { catalog, source: Source::Remote, stale: false, issues });
            }
            Err(e) => {
                tracing::debug!("rust catalog not refreshed: {e}");
                LAST_REMOTE_FAIL.store(now, Ordering::Relaxed);
            }
        }
    }
    if let Some((file, issues)) = cached {
        return Ok(CatalogView { catalog: file.catalog, source: Source::Cache, stale: true, issues });
    }
    let mut view = embedded(policy)?;
    // Offline with nothing saved is the normal first run: the list is there, it just was not refreshed.
    view.stale = refresh;
    Ok(view)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{self, Req, Resp};

    const HASH: &str = "7a33e8127cec15b41c4f1a3e881bf1e1e83b4c2fcff1a8f14325c7ba0efb1776";
    const GOOD_URL: &str = "https://github.com/Mates-Labs/litoral-rust-client/releases/download/v1/litoral-rust-client-windows-x64.zip";

    fn catalog_json(url: &str, hash: &str, tag: &str) -> serde_json::Value {
        serde_json::json!({
            "schema": 1, "updated": "2026-12-24",
            "clients": [{
                "id": "litoral-rust-client", "name": "Litoral Rust Client", "license": "GPL-3.0-or-later",
                "homepage": "https://github.com/Mates-Labs/litoral-rust-client", "tag": tag, "stability": "experimental",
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
        for url in [
            "https://evil.example/Mates-Labs/litoral-rust-client/releases/download/v1/a.zip",
            "https://github.com/PommeMC/Client/releases/download/v1/a.zip",
            "https://github.com.evil.example/Mates-Labs/litoral-rust-client/releases/download/v1/a.zip",
            "http://github.com/Mates-Labs/litoral-rust-client/releases/download/v1/a.zip",
            "https://github.com@evil.example/Mates-Labs/litoral-rust-client/releases/download/v1/a.zip",
            "https://github.com/Mates-Labs/litoral-rust-client/releases/download/../../../../evil/a.zip",
            "https://github.com/Mates-Labs/litoral-rust-client/releases/download/v1/a.zip?x=1",
            "ftp://github.com/Mates-Labs/litoral-rust-client/releases/download/v1/a.zip",
            "not a url",
        ] {
            let (n, issues) = builds_of(catalog_json(url, HASH, "v1"), &release());
            assert_eq!(n, 0, "{url}");
            assert!(issues[0].contains("not allowed"), "{issues:?}");
        }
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

    #[tokio::test]
    async fn the_catalog_comes_fresh_then_from_cache_then_from_the_built_in_copy() {
        let srv = mock::start(|r: &Req| match r.path.as_str() {
            "/catalog.json" => Resp::json(catalog_json(GOOD_URL, HASH, "v9")),
            _ => Resp::status(404),
        })
        .await;
        let dir = tmp("flow");
        let paths = Paths::new(dir.clone());
        let http = reqwest::Client::new();
        let url = format!("{}/catalog.json", srv.base);
        let policy = release();

        // 1. nothing saved: downloaded and saved
        let v = load_from(&paths, &http, &policy, &url, false, 1_000_000).await.unwrap();
        assert_eq!((v.source, v.stale, v.catalog.clients[0].tag.as_str()), (Source::Remote, false, "v9"));
        assert_eq!(srv.hit_count("/catalog.json"), 1);
        // 2. inside the validity time: no request
        let v = load_from(&paths, &http, &policy, &url, false, 1_000_000 + 3600).await.unwrap();
        assert_eq!((v.source, v.stale), (Source::Cache, false));
        assert_eq!(srv.hit_count("/catalog.json"), 1);
        // 3. a refresh asks again even inside the validity time
        let v = load_from(&paths, &http, &policy, &url, true, 1_000_000 + 3601).await.unwrap();
        assert_eq!(v.source, Source::Remote);
        assert_eq!(srv.hit_count("/catalog.json"), 2);
        // 4. past the validity time and offline: the old copy, marked stale
        let offline = "http://127.0.0.1:9/catalog.json";
        let v = load_from(&paths, &http, &policy, offline, false, 1_003_601 + CACHE_TTL_SECS + 5).await.unwrap();
        assert_eq!((v.source, v.stale, v.catalog.clients[0].tag.as_str()), (Source::Cache, true, "v9"));
        // 5. nothing saved and offline: the catalog inside the launcher
        let other = Paths::new(tmp("empty"));
        let v = load_from(&other, &http, &policy, offline, true, 5).await.unwrap();
        assert_eq!(v.source, Source::Embedded);
        assert!(!v.catalog.clients.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_remote_catalog_that_does_not_pass_is_not_used_nor_saved() {
        let srv = mock::start(|_: &Req| Resp::json(serde_json::json!({ "schema": 99, "updated": "x", "clients": [] }))).await;
        let dir = tmp("bad");
        let paths = Paths::new(dir.clone());
        let v = load_from(&paths, &reqwest::Client::new(), &release(), &format!("{}/c.json", srv.base), true, 10).await.unwrap();
        assert_eq!(v.source, Source::Embedded);
        assert!(!paths.cache().join(CACHE_FILE).exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_cached_catalog_is_checked_again_on_read() {
        let dir = tmp("poison");
        let paths = Paths::new(dir.clone());
        // someone edited the saved copy to point at another host
        let evil = serde_json::json!({
            "fetchedAt": 1_000_000,
            "catalog": catalog_json("https://evil.example/a.zip", HASH, "v1")
        });
        std::fs::create_dir_all(paths.cache()).unwrap();
        std::fs::write(paths.cache().join(CACHE_FILE), evil.to_string()).unwrap();
        let v = load_from(&paths, &reqwest::Client::new(), &release(), "http://127.0.0.1:9/x", false, 1_000_001).await.unwrap();
        assert_eq!(v.source, Source::Cache);
        assert!(v.catalog.clients[0].builds.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
