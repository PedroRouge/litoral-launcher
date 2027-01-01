//! Mod loaders: Fabric and Quilt (meta API profile JSON) and Forge/NeoForge (official
//! installer run headless against the shared data dir, which already uses the
//! vanilla launcher layout: `libraries/` + `versions/<id>/<id>.json`).

use std::collections::VecDeque;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
use tokio::sync::mpsc;

use crate::download::{DownloadTask, Downloader, Progress, ProgressTx, Tracker};
use crate::error::{Error, Result};
use crate::instance::Loader;
use crate::manifest::RawVersion;
use crate::paths::Paths;
use crate::util::{no_window, write_atomic};

const FABRIC_META: &str = "https://meta.fabricmc.net/v2/versions/loader";
const FABRIC_GAME_META: &str = "https://meta.fabricmc.net/v2/versions/game";
const QUILT_GAME_META: &str = "https://meta.quiltmc.org/v3/versions/game";
const QUILT_META: &str = "https://meta.quiltmc.org/v3/versions/loader";
const QUILT_INSTALLERS: &str = "https://meta.quiltmc.org/v3/versions/installer";
const QUILT_MAVEN: &str = "https://maven.quiltmc.org/repository/release/org/quiltmc/quilt-installer";
const NEOFORGE_MAVEN: &str = "https://maven.neoforged.net/releases/net/neoforged";
const FORGE_MAVEN: &str = "https://maven.minecraftforge.net/net/minecraftforge/forge";
const LIST_TTL: Duration = Duration::from_secs(3600);
const INSTALLER_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const TAIL_LINES: usize = 25;

/// One selectable loader build. `stable` is false for beta/alpha tags.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoaderVersion {
    pub version: String,
    pub stable: bool,
}

/// What `ensure_loader` resolved and installed.
#[derive(Debug, Clone)]
pub struct Installed {
    pub version_id: String,
    pub loader_version: String,
}

/// Versions and mc ids end up in URLs and file names: allow a tight charset only.
pub fn validate_token(s: &str) -> Result<()> {
    let ok = !s.is_empty()
        && s.len() <= 64
        && s != "."
        && s != ".."
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '+'));
    if ok {
        Ok(())
    } else {
        Err(Error::Invalid(format!("bad version string: {s}")))
    }
}

// ---------- pure helpers (unit tested) ----------

/// NeoForge versions follow the MC version: 1.21.1 -> `21.1.`, 1.21 -> `21.0.`.
pub fn neoforge_prefix(mc: &str) -> Option<String> {
    let rest = mc.strip_prefix("1.")?;
    let mut parts = rest.split('.');
    let major = parts.next()?;
    let minor = parts.next().unwrap_or("0");
    let digits = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit());
    (digits(major) && digits(minor)).then(|| format!("{major}.{minor}."))
}

/// MC 1.20.1 predates the NeoForge rename: it ships as the legacy `forge` artifact.
pub fn neoforge_is_legacy(mc: &str) -> bool {
    mc == "1.20.1"
}

/// `<version>` entries of a maven-metadata.xml `<versions>` block, in file order.
pub fn parse_maven_versions(xml: &str) -> Vec<String> {
    let body = match (xml.find("<versions>"), xml.find("</versions>")) {
        (Some(a), Some(b)) if b > a => &xml[a + "<versions>".len()..b],
        _ => return Vec::new(),
    };
    let mut out = Vec::new();
    let mut rest = body;
    while let Some(i) = rest.find("<version>") {
        let after = &rest[i + "<version>".len()..];
        let Some(j) = after.find("</version>") else { break };
        let v = after[..j].trim();
        if !v.is_empty() {
            out.push(v.to_string());
        }
        rest = &after[j + "</version>".len()..];
    }
    out
}

fn numeric_key(v: &str) -> Vec<u64> {
    let head = v.split('-').next().unwrap_or(v);
    // forge style `1.20.1-47.3.0`: compare the whole numeric tail too
    let tail = v.split_once('-').map(|(_, t)| t).unwrap_or("");
    let nums = |s: &str| -> Vec<u64> {
        s.split(|c: char| !c.is_ascii_digit())
            .filter(|p| !p.is_empty())
            .filter_map(|p| p.parse().ok())
            .collect()
    };
    let mut k = nums(head);
    k.extend(nums(tail));
    k
}

fn sort_newest_first(list: &mut [LoaderVersion]) {
    list.sort_by(|a, b| {
        (numeric_key(&b.version), b.stable).cmp(&(numeric_key(&a.version), a.stable))
    });
}

fn to_versions(raw: Vec<String>, keep: impl Fn(&str) -> bool) -> Vec<LoaderVersion> {
    let mut out: Vec<LoaderVersion> = raw
        .into_iter()
        .filter(|v| keep(v))
        .map(|v| LoaderVersion {
            stable: !v.contains('-') || v.starts_with("1."),
            version: v,
        })
        .collect();
    sort_newest_first(&mut out);
    out
}

/// NeoForge builds for an MC version (newest first).
pub fn neoforge_versions(mc: &str, metadata_xml: &str) -> Vec<LoaderVersion> {
    let all = parse_maven_versions(metadata_xml);
    if neoforge_is_legacy(mc) {
        let prefix = format!("{mc}-");
        return to_versions(all, |v| v.starts_with(&prefix));
    }
    let Some(prefix) = neoforge_prefix(mc) else {
        return Vec::new();
    };
    let mut out: Vec<LoaderVersion> = all
        .into_iter()
        .filter(|v| v.starts_with(&prefix))
        .map(|v| LoaderVersion {
            stable: !v.contains('-'),
            version: v,
        })
        .collect();
    sort_newest_first(&mut out);
    out
}

/// Forge builds (`<mc>-<build>`) for an MC version (newest first).
pub fn forge_versions(mc: &str, metadata_xml: &str) -> Vec<LoaderVersion> {
    let prefix = format!("{mc}-");
    to_versions(parse_maven_versions(metadata_xml), |v| v.starts_with(&prefix))
}

#[derive(Deserialize)]
struct FabricEntry {
    loader: FabricLoader,
}

#[derive(Deserialize)]
struct FabricLoader {
    version: String,
    #[serde(default)]
    stable: bool,
}

pub fn parse_fabric_loaders(bytes: &[u8]) -> Result<Vec<LoaderVersion>> {
    let entries: Vec<FabricEntry> = serde_json::from_slice(bytes)?;
    Ok(entries
        .into_iter()
        .map(|e| LoaderVersion {
            version: e.loader.version,
            stable: e.loader.stable,
        })
        .collect())
}

/// Quilt's listing has no `stable` flag: its pre-releases carry a `-beta` / `-pre` suffix.
pub fn parse_quilt_loaders(bytes: &[u8]) -> Result<Vec<LoaderVersion>> {
    let mut out: Vec<LoaderVersion> = parse_fabric_loaders(bytes)?
        .into_iter()
        .map(|v| LoaderVersion { stable: !v.version.contains('-'), version: v.version })
        .collect();
    // The meta API does not order them.
    sort_newest_first(&mut out);
    Ok(out)
}

#[derive(Deserialize)]
struct GameEntry {
    version: String,
    #[serde(default)]
    stable: bool,
}

/// Release ids of a Fabric or Quilt `versions/game` listing.
pub fn parse_game_versions(bytes: &[u8]) -> Result<Vec<String>> {
    let entries: Vec<GameEntry> = serde_json::from_slice(bytes)?;
    Ok(entries.into_iter().filter(|e| e.stable).map(|e| e.version).collect())
}

/// Minecraft versions that have at least one Forge build (`<mc>-<build>`).
pub fn forge_game_versions(metadata_xml: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for v in parse_maven_versions(metadata_xml) {
        if let Some((mc, _)) = v.split_once('-') {
            if !out.iter().any(|x| x == mc) {
                out.push(mc.to_string());
            }
        }
    }
    out
}

/// Minecraft versions that have a NeoForge build: `21.1.172` -> `1.21.1`, `21.0.5` -> `1.21`.
pub fn neoforge_game_versions(metadata_xml: &str, legacy_xml: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |v: String| {
        if !out.contains(&v) {
            out.push(v);
        }
    };
    if parse_maven_versions(legacy_xml).iter().any(|v| v.starts_with("1.20.1-")) {
        push("1.20.1".to_string());
    }
    for v in parse_maven_versions(metadata_xml) {
        let mut parts = v.split('.');
        let (Some(major), Some(minor)) = (parts.next(), parts.next()) else { continue };
        if major.is_empty() || !major.chars().all(|c| c.is_ascii_digit()) || !minor.chars().all(|c| c.is_ascii_digit()) || minor.is_empty() {
            continue;
        }
        // Builds numbered like `0.25w14craftmine.3-beta` are not for a release.
        if major == "0" {
            continue;
        }
        push(if minor == "0" { format!("1.{major}") } else { format!("1.{major}.{minor}") });
    }
    out
}

/// Forge-style pins may omit the MC prefix (`47.3.0` -> `1.20.1-47.3.0`).
pub fn normalize_pin(loader: Loader, mc: &str, pin: &str) -> String {
    let needs_prefix = loader == Loader::Forge || (loader == Loader::NeoForge && neoforge_is_legacy(mc));
    if needs_prefix && !pin.starts_with(&format!("{mc}-")) {
        format!("{mc}-{pin}")
    } else {
        pin.to_string()
    }
}

/// (installer url, installer file name)
pub fn installer_spec(loader: Loader, mc: &str, lv: &str) -> Result<(String, String)> {
    match loader {
        Loader::NeoForge if neoforge_is_legacy(mc) => Ok((
            format!("{NEOFORGE_MAVEN}/forge/{lv}/forge-{lv}-installer.jar"),
            format!("neoforged-forge-{lv}-installer.jar"),
        )),
        Loader::NeoForge => Ok((
            format!("{NEOFORGE_MAVEN}/neoforge/{lv}/neoforge-{lv}-installer.jar"),
            format!("neoforge-{lv}-installer.jar"),
        )),
        Loader::Forge => Ok((
            format!("{FORGE_MAVEN}/{lv}/forge-{lv}-installer.jar"),
            format!("forge-{lv}-installer.jar"),
        )),
        _ => Err(Error::Invalid(format!("{loader} has no installer"))),
    }
}

// ---------- version lists (cached) ----------

/// Fresh cache hit (< TTL) -> disk; otherwise network, refreshing the cache;
/// network failure falls back to a stale cache.
async fn cached_fetch(dl: &Downloader, paths: &Paths, name: &str, url: &str) -> Result<Vec<u8>> {
    let file = paths.cache().join(name);
    if let Ok(meta) = tokio::fs::metadata(&file).await {
        let fresh = meta
            .modified()
            .ok()
            .and_then(|m| m.elapsed().ok())
            .is_some_and(|age| age < LIST_TTL);
        if fresh {
            if let Ok(b) = tokio::fs::read(&file).await {
                return Ok(b);
            }
        }
    }
    match dl.fetch_bytes(url).await {
        Ok(b) => {
            if let Err(e) = write_atomic(&file, &b).await {
                tracing::warn!("could not cache {name}: {e}");
            }
            Ok(b)
        }
        Err(net) => tokio::fs::read(&file).await.map_err(|_| net),
    }
}

/// Loader builds available for an MC version, newest first. Vanilla -> empty.
pub async fn list_versions(dl: &Downloader, paths: &Paths, loader: Loader, mc: &str) -> Result<Vec<LoaderVersion>> {
    validate_token(mc)?;
    match loader {
        Loader::Vanilla => Ok(Vec::new()),
        Loader::Fabric => {
            let b = cached_fetch(dl, paths, &format!("fabric-{mc}.json"), &format!("{FABRIC_META}/{mc}")).await?;
            parse_fabric_loaders(&b)
        }
        Loader::Quilt => {
            let b = cached_fetch(dl, paths, &format!("quilt-{mc}.json"), &format!("{QUILT_META}/{mc}")).await?;
            parse_quilt_loaders(&b)
        }
        Loader::NeoForge => {
            let (art, name) = if neoforge_is_legacy(mc) {
                ("forge", "neoforged-forge-metadata.xml")
            } else {
                ("neoforge", "neoforge-metadata.xml")
            };
            let b = cached_fetch(dl, paths, name, &format!("{NEOFORGE_MAVEN}/{art}/maven-metadata.xml")).await?;
            Ok(neoforge_versions(mc, &String::from_utf8_lossy(&b)))
        }
        Loader::Forge => {
            let b = cached_fetch(dl, paths, "forge-metadata.xml", &format!("{FORGE_MAVEN}/maven-metadata.xml")).await?;
            Ok(forge_versions(mc, &String::from_utf8_lossy(&b)))
        }
    }
}

/// Minecraft versions this loader can be installed on. `None` = no restriction (vanilla).
pub async fn game_versions(dl: &Downloader, paths: &Paths, loader: Loader) -> Result<Option<Vec<String>>> {
    Ok(Some(match loader {
        Loader::Vanilla => return Ok(None),
        Loader::Fabric => parse_game_versions(&cached_fetch(dl, paths, "fabric-game.json", FABRIC_GAME_META).await?)?,
        Loader::Quilt => parse_game_versions(&cached_fetch(dl, paths, "quilt-game.json", QUILT_GAME_META).await?)?,
        Loader::Forge => forge_game_versions(&String::from_utf8_lossy(&cached_fetch(dl, paths, "forge-metadata.xml", &format!("{FORGE_MAVEN}/maven-metadata.xml")).await?)),
        Loader::NeoForge => {
            let modern = cached_fetch(dl, paths, "neoforge-metadata.xml", &format!("{NEOFORGE_MAVEN}/neoforge/maven-metadata.xml")).await?;
            let legacy = cached_fetch(dl, paths, "neoforged-forge-metadata.xml", &format!("{NEOFORGE_MAVEN}/forge/maven-metadata.xml")).await?;
            neoforge_game_versions(&String::from_utf8_lossy(&modern), &String::from_utf8_lossy(&legacy))
        }
    }))
}

/// The pinned version, or the newest stable (falling back to newest of any kind).
pub(crate) async fn pick_version(
    dl: &Downloader,
    paths: &Paths,
    loader: Loader,
    mc: &str,
    pinned: Option<&str>,
) -> Result<String> {
    if let Some(p) = pinned {
        validate_token(p)?;
        return Ok(normalize_pin(loader, mc, p));
    }
    let list = list_versions(dl, paths, loader, mc).await?;
    list.iter()
        .find(|v| v.stable)
        .or_else(|| list.first())
        .map(|v| v.version.clone())
        .ok_or_else(|| Error::NotFound(format!("{loader} build for Minecraft {mc}")))
}

// ---------- install ----------

fn emit(tx: Option<&ProgressTx>, msg: impl Into<String>) {
    if let Some(tx) = tx {
        let _ = tx.send(Progress {
            stage: "loader".into(),
            message: Some(msg.into()),
            ..Progress::default()
        });
    }
}

#[derive(Serialize, Deserialize)]
struct Marker {
    version_id: String,
}

/// Version JSON exists and every installer-generated library (empty url) is on disk.
async fn installed_ok(paths: &Paths, version_id: &str) -> bool {
    let Ok(json) = paths.version_json(version_id) else { return false };
    let Ok(bytes) = tokio::fs::read(&json).await else { return false };
    let Ok(raw) = serde_json::from_slice::<RawVersion>(&bytes) else { return false };
    for lib in &raw.libraries {
        if let Some(f) = lib.artifact() {
            if f.url.is_empty() {
                match Paths::join_safe(&paths.libraries(), &f.path) {
                    Ok(p) if p.is_file() => {}
                    _ => return false,
                }
            }
        }
    }
    true
}

/// Make sure the loader profile for `mc` is installed and return its version id.
/// `java` runs the Forge/NeoForge installer (the instance's managed Java).
pub async fn ensure_loader(
    dl: &Downloader,
    paths: &Paths,
    loader: Loader,
    mc: &str,
    pinned: Option<&str>,
    java: &Path,
    tx: Option<&ProgressTx>,
) -> Result<Installed> {
    validate_token(mc)?;
    let lv = pick_version(dl, paths, loader, mc, pinned).await?;
    match loader {
        Loader::Vanilla => Err(Error::Invalid("vanilla has no loader".into())),
        Loader::Fabric => ensure_profile(dl, paths, loader, mc, lv, tx).await,
        Loader::Quilt => ensure_profile(dl, paths, loader, mc, lv, tx).await,
        Loader::Forge | Loader::NeoForge => ensure_installer(dl, paths, loader, mc, lv, java, tx).await,
    }
}

/// Fabric and Quilt publish a ready version JSON; installing is just saving it.
async fn ensure_profile(
    dl: &Downloader,
    paths: &Paths,
    loader: Loader,
    mc: &str,
    lv: String,
    tx: Option<&ProgressTx>,
) -> Result<Installed> {
    let (meta, name) = match loader {
        Loader::Quilt => (QUILT_META, "quilt"),
        _ => (FABRIC_META, "fabric"),
    };
    let version_id = format!("{name}-loader-{lv}-{mc}");
    let json = paths.version_json(&version_id)?;
    if !tokio::fs::try_exists(&json).await? {
        emit(tx, format!("Fetching {name} loader {lv} profile"));
        let bytes = dl
            .fetch_bytes(&format!("{meta}/{mc}/{lv}/profile/json"))
            .await?;
        let raw: RawVersion = serde_json::from_slice(&bytes)?;
        if raw.id != version_id {
            return Err(Error::Invalid(format!(
                "{name} profile id mismatch: expected {version_id}, got {}",
                raw.id
            )));
        }
        write_atomic(&json, &bytes).await?;
    }
    Ok(Installed { version_id, loader_version: lv })
}

async fn ensure_installer(
    dl: &Downloader,
    paths: &Paths,
    loader: Loader,
    mc: &str,
    lv: String,
    java: &Path,
    tx: Option<&ProgressTx>,
) -> Result<Installed> {
    let marker_path = paths.loaders().join(format!("{loader}-{lv}.json"));
    if let Ok(bytes) = tokio::fs::read(&marker_path).await {
        if let Ok(m) = serde_json::from_slice::<Marker>(&bytes) {
            if installed_ok(paths, &m.version_id).await {
                return Ok(Installed { version_id: m.version_id, loader_version: lv });
            }
        }
    }

    let jar = fetch_installer(dl, paths, loader, mc, &lv, tx).await?;

    let version_id = installer_version_id(&jar).await?;
    // Validates the id as a path component before anything is written under it.
    paths.version_json(&version_id)?;

    let root = paths.root();
    let profiles = root.join("launcher_profiles.json");
    if !tokio::fs::try_exists(&profiles).await? {
        write_atomic(&profiles, br#"{"profiles":{},"settings":{},"version":3}"#).await?;
    }

    emit(tx, format!("Installing {loader} {lv} (this can take a few minutes)"));
    run_installer(java, &jar, "--installClient", root, tx).await?;

    if !installed_ok(paths, &version_id).await {
        return Err(Error::Invalid(format!(
            "{loader} installer finished but {version_id} is incomplete on disk"
        )));
    }
    let marker = serde_json::to_vec(&Marker { version_id: version_id.clone() })?;
    write_atomic(&marker_path, &marker).await?;
    Ok(Installed { version_id, loader_version: lv })
}

/// First token of a Maven `.sha1` file, required to be 40 hex digits.
fn parse_sha1(raw: &[u8]) -> Result<String> {
    std::str::from_utf8(raw)
        .ok()
        .and_then(|t| t.split_whitespace().next())
        .filter(|h| h.len() == 40 && h.chars().all(|c| c.is_ascii_hexdigit()))
        .map(str::to_ascii_lowercase)
        .ok_or_else(|| Error::Invalid("the installer has no valid checksum".into()))
}

/// Checksum of an installer jar that is about to be executed: it must be downloadable and well formed,
/// otherwise the install stops (a missing check is never a skipped check).
async fn required_sha1(dl: &Downloader, url: &str, what: &str) -> Result<String> {
    let raw = dl
        .fetch_bytes(&format!("{url}.sha1"))
        .await
        .map_err(|e| Error::Invalid(format!("the {what} installer checksum could not be downloaded: {e}")))?;
    parse_sha1(&raw).map_err(|_| Error::Invalid(format!("the {what} installer has no valid checksum")))
}

/// Sets up a Quilt server in `dir` with the official Quilt installer (Quilt publishes no ready server jar).
pub(crate) async fn install_quilt_server(
    dl: &Downloader,
    paths: &Paths,
    java: &Path,
    mc: &str,
    lv: &str,
    dir: &Path,
    tx: Option<&ProgressTx>,
) -> Result<()> {
    validate_token(mc)?;
    validate_token(lv)?;
    let list: serde_json::Value = dl.fetch_json(QUILT_INSTALLERS).await?;
    let installer = list
        .as_array()
        .and_then(|a| a.iter().filter_map(|v| v["version"].as_str()).filter(|v| !v.contains('-')).max_by_key(|v| numeric_key(v)))
        .ok_or_else(|| Error::NotFound("a Quilt installer version".into()))?;
    validate_token(installer)?;
    let file = format!("quilt-installer-{installer}.jar");
    let url = format!("{QUILT_MAVEN}/{installer}/{file}");
    let jar = paths.loaders().join(&file);
    emit(tx, format!("Downloading Quilt installer {installer}"));
    // The jar is executed, so a missing or malformed checksum is an error, never a skipped check.
    let sha1 = required_sha1(dl, &url, "Quilt").await?;
    let task = DownloadTask { url, path: jar.clone(), sha1: Some(sha1), size: None };
    dl.download_all(vec![task], Tracker::new("loader", tx.cloned())).await?;
    // The installer joins its arguments with spaces, so a path with spaces would be split: it runs
    // inside `dir` and is told to install right there.
    let args = ["install", "server", mc, lv, "--download-server", "--install-dir=."].map(OsString::from);
    run_jar(java, &jar, &args, dir, tx).await
}

/// Downloads (or reuses) the official Forge/NeoForge installer jar.
pub(crate) async fn fetch_installer(
    dl: &Downloader,
    paths: &Paths,
    loader: Loader,
    mc: &str,
    lv: &str,
    tx: Option<&ProgressTx>,
) -> Result<PathBuf> {
    let (url, file) = installer_spec(loader, mc, lv)?;
    let jar = paths.loaders().join(&file);
    emit(tx, format!("Downloading {loader} installer {lv}"));
    // The jar is executed with `java -jar`: Maven publishes `<file>.sha1` and it is mandatory. With a
    // hash, a jar already in `loaders/` is re-hashed too, so a tampered cached copy is replaced.
    let sha1 = required_sha1(dl, &url, &loader.to_string()).await?;
    dl.download_all(
        vec![DownloadTask { url, path: jar.clone(), sha1: Some(sha1), size: None }],
        Tracker::new("loader", None),
    )
    .await?;
    Ok(jar)
}

/// `id` of the profile the installer will create (`version.json` inside the jar).
async fn installer_version_id(jar: &Path) -> Result<String> {
    let jar = jar.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<String> {
        let mut zip = zip::ZipArchive::new(std::fs::File::open(&jar)?)?;
        let entry = zip.by_name("version.json")?;
        let v: serde_json::Value = serde_json::from_reader(entry)?;
        v.get("id")
            .and_then(|i| i.as_str())
            .map(str::to_string)
            .ok_or_else(|| Error::Invalid(format!("{} has no version id", jar.display())))
    })
    .await
    .map_err(|e| Error::Task(e.to_string()))?
}

async fn lines<R: AsyncRead + Unpin>(r: R, tx: mpsc::UnboundedSender<String>) {
    let mut r = BufReader::new(r);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        match r.read_until(b'\n', &mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let l = String::from_utf8_lossy(&buf).trim_end_matches(['\r', '\n']).to_string();
                if !l.trim().is_empty() && tx.send(l).is_err() {
                    break;
                }
            }
        }
    }
}

/// Runs the installer headless; `mode` is `--installClient` or `--installServer`.
pub(crate) async fn run_installer(java: &Path, jar: &Path, mode: &str, root: &Path, tx: Option<&ProgressTx>) -> Result<()> {
    run_jar(java, jar, &[mode.into(), root.as_os_str().to_owned()], root, tx).await
}

/// Runs an installer jar with its output streamed to the progress channel.
async fn run_jar(java: &Path, jar: &Path, args: &[OsString], root: &Path, tx: Option<&ProgressTx>) -> Result<()> {
    let mut cmd = tokio::process::Command::new(java);
    cmd.arg("-jar")
        .arg(jar)
        .args(args)
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    no_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| Error::Java(format!("failed to run installer with {}: {e}", java.display())))?;

    let (ltx, mut lrx) = mpsc::unbounded_channel::<String>();
    if let Some(o) = child.stdout.take() {
        tokio::spawn(lines(o, ltx.clone()));
    }
    if let Some(e) = child.stderr.take() {
        tokio::spawn(lines(e, ltx.clone()));
    }
    drop(ltx);

    let mut tail: VecDeque<String> = VecDeque::with_capacity(TAIL_LINES);
    let outcome = {
        let run = async {
            while let Some(l) = lrx.recv().await {
                tracing::debug!(target: "loader-installer", "{l}");
                emit(tx, l.clone());
                if tail.len() == TAIL_LINES {
                    tail.pop_front();
                }
                tail.push_back(l);
            }
            child.wait().await
        };
        tokio::time::timeout(INSTALLER_TIMEOUT, run).await
    };
    let tail_text = || tail.iter().cloned().collect::<Vec<_>>().join("\n");
    match outcome {
        Err(_) => Err(Error::Invalid(format!(
            "loader installer timed out after {} min. Last output:\n{}",
            INSTALLER_TIMEOUT.as_secs() / 60,
            tail_text()
        ))),
        Ok(Err(e)) => Err(Error::Io(e)),
        Ok(Ok(status)) if status.success() => Ok(()),
        Ok(Ok(status)) => Err(Error::Invalid(format!(
            "loader installer failed ({status}). Last output:\n{}",
            tail_text()
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quilt_checksum_is_mandatory() {
        let h = "a".repeat(40);
        assert_eq!(parse_sha1(format!("{h}\n").as_bytes()).unwrap(), h);
        assert_eq!(parse_sha1(format!("{h}  file.jar").as_bytes()).unwrap(), h);
        assert!(parse_sha1(b"").is_err());
        assert!(parse_sha1(b"<html>404</html>").is_err());
        assert!(parse_sha1("z".repeat(40).as_bytes()).is_err());
        assert!(parse_sha1(&[0xff, 0xfe]).is_err());
    }

    #[tokio::test]
    async fn an_installer_without_a_verifiable_checksum_is_not_run() {
        use crate::mock::{self, Req, Resp};
        let good = "b".repeat(40);
        let g = good.clone();
        let srv = mock::start(move |r: &Req| match r.path.as_str() {
            "/ok.jar.sha1" => Resp::bytes(format!("{g}  ok.jar\n").into_bytes()),
            "/html.jar.sha1" => Resp::bytes(b"<html>nope</html>".to_vec()),
            _ => Resp::status(404),
        })
        .await;
        let dl = Downloader::new(reqwest::Client::new());
        assert_eq!(required_sha1(&dl, &format!("{}/ok.jar", srv.base), "Forge").await.unwrap(), good);
        assert!(required_sha1(&dl, &format!("{}/missing.jar", srv.base), "Forge").await.is_err(), "404");
        assert!(required_sha1(&dl, &format!("{}/html.jar", srv.base), "NeoForge").await.is_err(), "malformed");
    }

    const NEO_XML: &str = r#"<?xml version="1.0"?><metadata><groupId>net.neoforged</groupId>
      <artifactId>neoforge</artifactId><versioning><latest>21.4.5</latest><release>21.4.5</release>
      <versions><version>20.4.237</version><version>21.0.167</version><version>21.1.9</version>
      <version>21.1.172</version><version>21.1.173-beta</version><version>21.1.65</version>
      <version>21.4.5</version></versions></versioning></metadata>"#;

    #[test]
    fn maps_mc_to_neoforge_prefix() {
        assert_eq!(neoforge_prefix("1.21.1").as_deref(), Some("21.1."));
        assert_eq!(neoforge_prefix("1.21").as_deref(), Some("21.0."));
        assert_eq!(neoforge_prefix("1.20.4").as_deref(), Some("20.4."));
        assert_eq!(neoforge_prefix("24w14a"), None);
        assert!(neoforge_is_legacy("1.20.1"));
        assert!(!neoforge_is_legacy("1.21.1"));
    }

    #[test]
    fn parses_maven_metadata_and_picks_newest() {
        let all = parse_maven_versions(NEO_XML);
        assert_eq!(all.len(), 7);
        let v = neoforge_versions("1.21.1", NEO_XML);
        let names: Vec<&str> = v.iter().map(|x| x.version.as_str()).collect();
        assert_eq!(names, ["21.1.173-beta", "21.1.172", "21.1.65", "21.1.9"]);
        assert!(!v[0].stable);
        // newest stable is 21.1.172 even though a beta sorts first
        assert_eq!(v.iter().find(|x| x.stable).map(|x| x.version.as_str()), Some("21.1.172"));
        assert!(neoforge_versions("1.19", NEO_XML).is_empty());
        assert!(parse_maven_versions("<metadata/>").is_empty());
    }

    #[test]
    fn forge_and_legacy_neoforge_lists() {
        let xml = "<versions><version>1.20.1-47.2.0</version><version>1.20.1-47.10.1</version>\
                   <version>1.20.4-49.0.1</version></versions>";
        let f = forge_versions("1.20.1", xml);
        assert_eq!(f[0].version, "1.20.1-47.10.1");
        assert_eq!(f.len(), 2);
        assert!(f.iter().all(|v| v.stable));
        let n = neoforge_versions("1.20.1", xml);
        assert_eq!(n.len(), 2);
    }

    #[test]
    fn game_versions_come_from_each_loaders_own_listing() {
        let meta = br#"[{"version":"1.21.1","stable":true},{"version":"25w14a","stable":false},{"version":"1.16.5","stable":true}]"#;
        assert_eq!(parse_game_versions(meta).unwrap(), ["1.21.1", "1.16.5"]);
        let forge = "<versions><version>1.12.2-14.23.5.2860</version><version>1.12.2-14.23.5.2859</version><version>1.20.1-47.3.0</version></versions>";
        assert_eq!(forge_game_versions(forge), ["1.12.2", "1.20.1"]);
        let modern = "<versions><version>20.4.1</version><version>21.0.5-beta</version><version>21.1.172</version><version>21.1.173</version><version>0.25w14craftmine.3-beta</version></versions>";
        let legacy = "<versions><version>1.20.1-47.1.106</version><version>1.19.2-43.2.0</version></versions>";
        assert_eq!(neoforge_game_versions(modern, legacy), ["1.20.1", "1.20.4", "1.21", "1.21.1"]);
        assert!(neoforge_game_versions("", "").is_empty());
    }

    #[test]
    fn parses_quilt_listing_newest_first() {
        let j = br#"[{"loader":{"version":"0.20.0-beta.9"}},{"loader":{"version":"0.27.1"}},{"loader":{"version":"0.26.4"}}]"#;
        let v = parse_quilt_loaders(j).expect("parse");
        assert_eq!(v[0], LoaderVersion { version: "0.27.1".into(), stable: true });
        assert_eq!(v.iter().filter(|v| v.stable).count(), 2);
    }

    #[test]
    fn parses_fabric_listing() {
        let j = br#"[{"loader":{"version":"0.17.0-beta.1","stable":false}},{"loader":{"version":"0.16.10","stable":true}}]"#;
        let v = parse_fabric_loaders(j).expect("parse");
        assert_eq!(v[1], LoaderVersion { version: "0.16.10".into(), stable: true });
        assert!(!v[0].stable);
    }

    #[test]
    fn pins_and_installer_urls() {
        assert_eq!(normalize_pin(Loader::Forge, "1.20.1", "47.3.0"), "1.20.1-47.3.0");
        assert_eq!(normalize_pin(Loader::Forge, "1.20.1", "1.20.1-47.3.0"), "1.20.1-47.3.0");
        assert_eq!(normalize_pin(Loader::NeoForge, "1.21.1", "21.1.172"), "21.1.172");
        assert_eq!(normalize_pin(Loader::NeoForge, "1.20.1", "47.1.106"), "1.20.1-47.1.106");
        let (u, _) = installer_spec(Loader::NeoForge, "1.21.1", "21.1.172").expect("spec");
        assert_eq!(
            u,
            "https://maven.neoforged.net/releases/net/neoforged/neoforge/21.1.172/neoforge-21.1.172-installer.jar"
        );
        let (u, _) = installer_spec(Loader::Forge, "1.20.1", "1.20.1-47.3.0").expect("spec");
        assert!(u.ends_with("/forge/1.20.1-47.3.0/forge-1.20.1-47.3.0-installer.jar"));
        assert!(installer_spec(Loader::Fabric, "1.21.1", "x").is_err());
    }

    #[test]
    fn rejects_hostile_tokens() {
        assert!(validate_token("21.1.172").is_ok());
        assert!(validate_token("../x").is_err());
        assert!(validate_token("a/b").is_err());
        assert!(validate_token("").is_err());
    }
}
