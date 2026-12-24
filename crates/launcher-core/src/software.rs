//! Plugin servers: Paper and Purpur jars from their free public APIs (checked against the hash the
//! API publishes), updating them, and the server's `plugins/` folder.
//!
//! The jar is saved as `server.jar`, so starting, sharing and authlib-injector work as for vanilla.

use std::io::Read;
use std::path::{Path, PathBuf};

use md5::Md5;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::backups::Store;
use crate::download::{DownloadTask, ProgressTx, Tracker};
use crate::error::{Error, Result};
use crate::hosting::{self, HostedServer};
use crate::util::now_ms;
use crate::LauncherCore;

const PAPER_API: &str = "https://fill.papermc.io/v3";
const PAPER_FILES: &str = "https://fill-data.papermc.io/";
const PURPUR_API: &str = "https://api.purpurmc.org/v2/purpur";
const MAX_PLUGIN_BYTES: u64 = 200 * 1024 * 1024;
const PLUGINS: &str = "plugins";
/// Where removed plugins go: nothing is ever deleted.
const REMOVED: &str = "plugins-removed";
const DISABLED: &str = ".disabled";

/// What the server jar is.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Software {
    /// Mojang's jar, or a mod loader on top of it.
    #[default]
    Vanilla,
    Paper,
    Purpur,
}

impl Software {
    pub fn is_vanilla(&self) -> bool {
        *self == Software::Vanilla
    }

    pub fn name(self) -> &'static str {
        match self {
            Software::Vanilla => "vanilla",
            Software::Paper => "paper",
            Software::Purpur => "purpur",
        }
    }
}

/// API roots; tests point them at a local server.
#[derive(Debug, Clone)]
pub struct SoftwareApis {
    pub paper: String,
    /// Paper downloads are only taken from addresses under this one.
    pub paper_files: String,
    pub purpur: String,
}

impl Default for SoftwareApis {
    fn default() -> Self {
        Self { paper: PAPER_API.into(), paper_files: PAPER_FILES.into(), purpur: PURPUR_API.into() }
    }
}

/// One published build of Paper or Purpur.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareBuild {
    pub software: Software,
    pub mc_version: String,
    pub build: u32,
    /// `stable`, `recommended`, `beta`, `alpha` or `experimental`, as the project says it.
    pub channel: String,
    pub stable: bool,
}

enum Checksum {
    Sha256(String),
    Md5(String),
}

struct Jar {
    info: SoftwareBuild,
    url: String,
    checksum: Checksum,
    size: Option<u64>,
}

/// What an update did.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareUpdate {
    /// `false` when the server already had the newest build.
    pub updated: bool,
    pub from_version: String,
    pub from_build: Option<u32>,
    pub to_version: String,
    pub to_build: u32,
    pub channel: String,
    /// Worlds copied before the jar changed.
    pub backups: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plugin {
    /// File name inside `plugins/`; disabled ones end in `.jar.disabled`.
    pub file: String,
    pub name: String,
    pub version: Option<String>,
    pub enabled: bool,
    pub size: u64,
}

/// A release number as comparable parts; `None` for pre-releases and snapshots.
pub(crate) fn release(version: &str) -> Option<Vec<u32>> {
    version.split('.').map(|p| p.parse().ok()).collect()
}

fn check_version(version: &str) -> Result<()> {
    if release(version).is_none() || version.len() > 16 {
        return Err(Error::Invalid(format!("\"{version}\" is not a Minecraft release")));
    }
    Ok(())
}

fn hex_of<D: Digest>(path: &Path) -> std::io::Result<String> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = D::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            return Ok(hex::encode(hasher.finalize()));
        }
        hasher.update(&buf[..n]);
    }
}

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

impl LauncherCore {
    /// Replaces the Paper and Purpur API roots (tests).
    pub fn with_software_apis(mut self, apis: SoftwareApis) -> Self {
        self.software_apis = apis;
        self
    }

    /// Minecraft releases this software publishes, newest first.
    pub async fn software_versions(&self, software: Software) -> Result<Vec<String>> {
        let api = &self.software_apis;
        let found: Vec<String> = match software {
            Software::Vanilla => return Err(Error::Invalid("vanilla versions come from the Minecraft version list".into())),
            Software::Paper => {
                let v: Value = self.downloader.fetch_json(&format!("{}/projects/paper", api.paper)).await?;
                v["versions"].as_object().into_iter().flat_map(|m| m.values()).filter_map(Value::as_array).flatten().filter_map(Value::as_str).map(str::to_string).collect()
            }
            Software::Purpur => {
                let v: Value = self.downloader.fetch_json(&api.purpur).await?;
                v["versions"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
            }
        };
        let mut found: Vec<(Vec<u32>, String)> = found.into_iter().filter_map(|v| Some((release(&v)?, v))).collect();
        found.sort_by(|a, b| b.0.cmp(&a.0));
        Ok(found.into_iter().map(|v| v.1).collect())
    }

    /// The build `software_create` would install for this version: the newest stable one, or the
    /// newest of any kind when there is no stable one yet.
    pub async fn software_latest(&self, software: Software, mc_version: &str) -> Result<SoftwareBuild> {
        Ok(self.jar(software, mc_version, None).await?.info)
    }

    async fn jar(&self, software: Software, mc: &str, build: Option<u32>) -> Result<Jar> {
        check_version(mc)?;
        let api = &self.software_apis;
        let none = || Error::NotFound(format!("a {} build for Minecraft {mc}", software.name()));
        let not_published = |e: Error| match &e {
            Error::Http(h) if h.status().is_some_and(|s| s.as_u16() == 404) => none(),
            _ => e,
        };
        match software {
            Software::Vanilla => Err(none()),
            Software::Paper => {
                let list: Vec<Value> = self.downloader.fetch_json(&format!("{}/projects/paper/versions/{mc}/builds", api.paper)).await.map_err(not_published)?;
                let stable = |v: &Value| matches!(v["channel"].as_str(), Some("STABLE" | "RECOMMENDED"));
                // The API lists the newest first.
                let v = match build {
                    Some(n) => list.iter().find(|v| v["id"].as_u64() == Some(u64::from(n))),
                    None => list.iter().find(|v| stable(v)).or_else(|| list.first()),
                }
                .ok_or_else(none)?;
                let file = &v["downloads"]["server:default"];
                let url = file["url"].as_str().filter(|u| u.starts_with(&api.paper_files)).ok_or_else(|| Error::Invalid("Paper gave an unexpected download address".into()))?;
                let sha = file["checksums"]["sha256"].as_str().filter(|s| is_hex(s, 64)).ok_or_else(|| Error::Invalid("Paper gave no checksum for this build".into()))?;
                Ok(Jar {
                    info: SoftwareBuild {
                        software,
                        mc_version: mc.into(),
                        build: v["id"].as_u64().and_then(|n| u32::try_from(n).ok()).ok_or_else(none)?,
                        channel: v["channel"].as_str().unwrap_or("unknown").to_ascii_lowercase(),
                        stable: stable(v),
                    },
                    url: url.into(),
                    checksum: Checksum::Sha256(sha.into()),
                    size: file["size"].as_u64().filter(|s| *s > 0),
                })
            }
            Software::Purpur => {
                let wanted = build.map_or_else(|| "latest".to_string(), |b| b.to_string());
                let v: Value = self.downloader.fetch_json(&format!("{}/{mc}/{wanted}", api.purpur)).await.map_err(not_published)?;
                if v["result"].as_str() != Some("SUCCESS") {
                    return Err(none());
                }
                let number: u32 = v["build"].as_str().and_then(|b| b.parse().ok()).ok_or_else(none)?;
                let md5 = v["md5"].as_str().filter(|s| is_hex(s, 32)).ok_or_else(|| Error::Invalid("Purpur gave no checksum for this build".into()))?;
                let experimental = v["metadata"]["type"].as_str() == Some("experimental");
                Ok(Jar {
                    info: SoftwareBuild { software, mc_version: mc.into(), build: number, channel: if experimental { "experimental" } else { "stable" }.into(), stable: !experimental },
                    url: format!("{}/{mc}/{number}/download", api.purpur),
                    checksum: Checksum::Md5(md5.into()),
                    size: None,
                })
            }
        }
    }

    /// Downloads a jar to `dest` and keeps it only when its hash is the published one.
    async fn fetch_jar(&self, jar: &Jar, dest: &Path, progress: Option<ProgressTx>) -> Result<()> {
        // Never reuse what is there: a file of the right size is not a verified one.
        match tokio::fs::remove_file(dest).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
        let task = DownloadTask { url: jar.url.clone(), path: dest.to_path_buf(), sha1: None, size: jar.size };
        self.downloader.download_all(vec![task], Tracker::new("server", progress)).await?;
        let path = dest.to_path_buf();
        let (expected, sha256) = match &jar.checksum {
            Checksum::Sha256(s) => (s.clone(), true),
            Checksum::Md5(s) => (s.clone(), false),
        };
        let actual = tokio::task::spawn_blocking(move || if sha256 { hex_of::<Sha256>(&path) } else { hex_of::<Md5>(&path) })
            .await
            .map_err(|e| Error::Task(e.to_string()))??;
        if !actual.eq_ignore_ascii_case(&expected) {
            let _ = tokio::fs::remove_file(dest).await;
            return Err(Error::HashMismatch { path: dest.to_path_buf(), expected, actual });
        }
        Ok(())
    }

    /// Creates a Paper or Purpur server.
    pub(crate) async fn plugin_server_create(&self, req: hosting::NewServer, progress: Option<ProgressTx>) -> Result<HostedServer> {
        if req.instance_id.is_some() {
            return Err(Error::Invalid("Paper and Purpur run plugins, not the mods of an instance".into()));
        }
        let jar = self.jar(req.software, &req.mc_version, None).await?;
        if !jar.info.stable && !req.allow_experimental {
            let detail = format!("{} for Minecraft {} only has {} builds", req.software.name(), req.mc_version, jar.info.channel);
            return Err(Error::auth("experimental_build", detail));
        }
        let build = jar.info.build;
        hosting::create_with(&self.paths, req, move |dir, server| async move {
            self.fetch_jar(&jar, &hosting::jar_path(&dir), progress).await?;
            tokio::fs::create_dir_all(dir.join(PLUGINS)).await?;
            Ok(HostedServer { software_build: Some(build), ..server })
        })
        .await
    }

    /// Downloads again the recorded build of a plugin server whose jar is gone.
    pub(crate) async fn restore_server_jar(&self, server: &HostedServer, progress: Option<ProgressTx>) -> Result<()> {
        let path = hosting::jar_path(&hosting::server_dir(&self.paths, &server.id)?);
        if server.software.is_vanilla() || path.exists() {
            return Ok(());
        }
        let jar = self.jar(server.software, &server.mc_version, server.software_build).await?;
        self.fetch_jar(&jar, &path, progress).await
    }

    /// Moves a stopped plugin server to the newest build, of the same or a later Minecraft version.
    /// The worlds are copied first and the previous jar is kept as `server.jar.previous`.
    pub async fn software_update(&self, id: &str, mc_version: Option<&str>, allow_experimental: bool, progress: Option<ProgressTx>) -> Result<SoftwareUpdate> {
        let server = hosting::get(&self.paths, id).await?;
        if server.software.is_vanilla() {
            return Err(Error::Invalid("only Paper and Purpur servers are updated from here".into()));
        }
        let target = mc_version.unwrap_or(&server.mc_version).to_string();
        check_version(&target)?;
        // An older Minecraft cannot read a newer world.
        if release(&target) < release(&server.mc_version) {
            return Err(Error::auth("downgrade_not_allowed", format!("the world was made with Minecraft {}, it cannot go back to {target}", server.mc_version)));
        }
        let jar = self.jar(server.software, &target, None).await?;
        let dir = hosting::server_dir(&self.paths, id)?;
        let current = hosting::jar_path(&dir);
        let mut out = SoftwareUpdate {
            updated: false,
            from_version: server.mc_version.clone(),
            from_build: server.software_build,
            to_version: target.clone(),
            to_build: jar.info.build,
            channel: jar.info.channel.clone(),
            backups: 0,
        };
        let same_version = target == server.mc_version;
        if same_version && current.is_file() && server.software_build.is_some_and(|b| b >= jar.info.build) {
            out.to_build = server.software_build.unwrap_or(out.to_build);
            return Ok(out);
        }
        if !jar.info.stable && !allow_experimental {
            return Err(Error::auth("experimental_build", format!("the newest build for Minecraft {target} is {}", jar.info.channel)));
        }
        let fresh = dir.join("server.jar.new");
        self.fetch_jar(&jar, &fresh, progress).await?;
        let (paths, sid) = (self.paths.clone(), id.to_string());
        out.backups = tokio::task::spawn_blocking(move || -> Result<u32> {
            let store = Store::server(&paths, &sid)?;
            let worlds = store.list_worlds()?;
            for world in &worlds {
                store.backup_world(world, "before-update")?;
            }
            Ok(u32::try_from(worlds.len()).unwrap_or(u32::MAX))
        })
        .await
        .map_err(|e| Error::Task(e.to_string()))??;

        let previous = dir.join("server.jar.previous");
        let had_jar = current.is_file();
        if had_jar {
            tokio::fs::rename(&current, &previous).await?;
        }
        let saved = async {
            tokio::fs::rename(&fresh, &current).await?;
            let next = HostedServer { mc_version: target, software_build: Some(jar.info.build), ..server };
            hosting::save(&dir, &next).await
        }
        .await;
        if let Err(e) = saved {
            if had_jar {
                let _ = tokio::fs::rename(&previous, &current).await;
            }
            return Err(e);
        }
        out.updated = true;
        Ok(out)
    }
}

/// The `plugins/` folder of a Paper or Purpur server, created if missing.
pub async fn plugins_dir(paths: &crate::Paths, id: &str) -> Result<PathBuf> {
    if hosting::get(paths, id).await?.software.is_vanilla() {
        return Err(Error::Invalid("only Paper and Purpur servers run plugins".into()));
    }
    let dir = hosting::server_dir(paths, id)?.join(PLUGINS);
    tokio::fs::create_dir_all(&dir).await?;
    Ok(dir)
}

fn plugin_file(file: &str) -> Result<()> {
    let jar = file.strip_suffix(DISABLED).unwrap_or(file);
    let ok = jar.len() > 4
        && file.len() <= 200
        && jar.to_ascii_lowercase().ends_with(".jar")
        && !file.starts_with('.')
        && !file.contains(['/', '\\', ':'])
        && !file.chars().any(char::is_control);
    if ok {
        Ok(())
    } else {
        Err(Error::Invalid("that is not a plugin file name".into()))
    }
}

/// `name` and `version` of `plugin.yml`; `None` when the jar is not a plugin.
fn plugin_meta(path: &Path) -> Option<(Option<String>, Option<String>)> {
    let mut zip = zip::ZipArchive::new(std::fs::File::open(path).ok()?).ok()?;
    let mut text = String::new();
    for name in ["paper-plugin.yml", "plugin.yml"] {
        if let Ok(entry) = zip.by_name(name) {
            entry.take(256 * 1024).read_to_string(&mut text).ok()?;
            let value = |key: &str| {
                text.lines().find_map(|l| {
                    let v = l.strip_prefix(key)?.strip_prefix(':')?.trim().trim_matches(['"', '\'']);
                    (!v.is_empty()).then(|| v.chars().take(80).collect::<String>())
                })
            };
            return Some((value("name"), value("version")));
        }
    }
    None
}

fn describe(path: &Path, file: &str) -> Plugin {
    let (name, version) = plugin_meta(path).unwrap_or_default();
    Plugin {
        file: file.to_string(),
        name: name.unwrap_or_else(|| file.trim_end_matches(DISABLED).trim_end_matches(".jar").to_string()),
        version,
        enabled: !file.ends_with(DISABLED),
        size: std::fs::metadata(path).map(|m| m.len()).unwrap_or(0),
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| Error::Task(e.to_string()))?
}

pub async fn plugins(paths: &crate::Paths, id: &str) -> Result<Vec<Plugin>> {
    let dir = plugins_dir(paths, id).await?;
    blocking(move || {
        let mut out = Vec::new();
        for entry in std::fs::read_dir(&dir)?.flatten() {
            let file = entry.file_name().to_string_lossy().into_owned();
            if plugin_file(&file).is_ok() && entry.path().is_file() {
                out.push(describe(&entry.path(), &file));
            }
        }
        out.sort_by_key(|p| p.name.to_ascii_lowercase());
        Ok(out)
    })
    .await
}

/// Keeps a file the player no longer wants in `plugins-removed/`.
fn put_aside(plugins: &Path, file: &str) -> std::io::Result<()> {
    let removed = plugins.with_file_name(REMOVED);
    std::fs::create_dir_all(&removed)?;
    std::fs::rename(plugins.join(file), removed.join(format!("{}-{file}", now_ms())))
}

/// Copies a plugin jar the player chose into the server. One with the same file name is put aside.
pub async fn add_plugin(paths: &crate::Paths, id: &str, source: PathBuf) -> Result<Plugin> {
    let dir = plugins_dir(paths, id).await?;
    blocking(move || {
        let file = source.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        plugin_file(&file)?;
        let meta = std::fs::metadata(&source)?;
        if !meta.is_file() || meta.len() > MAX_PLUGIN_BYTES || file.ends_with(DISABLED) || plugin_meta(&source).is_none() {
            return Err(Error::auth("not_a_plugin", "choose a Paper, Spigot or Bukkit plugin (.jar)"));
        }
        let part = dir.join(format!("{file}.part"));
        std::fs::copy(&source, &part)?;
        for old in [file.clone(), format!("{file}{DISABLED}")] {
            if dir.join(&old).is_file() {
                put_aside(&dir, &old)?;
            }
        }
        std::fs::rename(&part, dir.join(&file))?;
        Ok(describe(&dir.join(&file), &file))
    })
    .await
}

pub async fn set_plugin_enabled(paths: &crate::Paths, id: &str, file: &str, enabled: bool) -> Result<Plugin> {
    plugin_file(file)?;
    let dir = plugins_dir(paths, id).await?;
    let file = file.to_string();
    blocking(move || {
        if !dir.join(&file).is_file() {
            return Err(Error::NotFound(format!("plugin {file}")));
        }
        let jar = file.trim_end_matches(DISABLED);
        let next = if enabled { jar.to_string() } else { format!("{jar}{DISABLED}") };
        if next != file {
            if dir.join(&next).exists() {
                return Err(Error::Invalid(format!("{next} already exists in the plugins folder")));
            }
            std::fs::rename(dir.join(&file), dir.join(&next))?;
        }
        Ok(describe(&dir.join(&next), &next))
    })
    .await
}

/// Takes a plugin out of the server. The jar goes to `plugins-removed/`; its data folder stays.
pub async fn remove_plugin(paths: &crate::Paths, id: &str, file: &str) -> Result<()> {
    plugin_file(file)?;
    let dir = plugins_dir(paths, id).await?;
    let file = file.to_string();
    blocking(move || {
        if !dir.join(&file).is_file() {
            return Err(Error::NotFound(format!("plugin {file}")));
        }
        Ok(put_aside(&dir, &file)?)
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc;

    use super::*;
    use crate::hosting::NewServer;
    use crate::mock::{self, Req, Resp};

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("litoral-sw-{tag}-{}", now_ms()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn req(software: Software, version: &str) -> NewServer {
        NewServer { name: "Plugins".into(), mc_version: version.into(), ram_mb: 2048, litoral_only: true, accept_eula: true, instance_id: None, software, allow_experimental: false }
    }

    /// A Paper and Purpur API whose newest stable build number can be raised.
    async fn api(latest: Arc<AtomicU32>) -> (mock::MockServer, SoftwareApis) {
        let base = Arc::new(std::sync::Mutex::new(String::new()));
        let b = base.clone();
        let srv = mock::start(move |r: &Req| {
            let base = b.lock().unwrap().clone();
            let n = latest.load(Ordering::SeqCst);
            let jar = |n: u32| format!("paper-build-{n}").into_bytes();
            let entry = |id: u32, channel: &str, sha: String| {
                serde_json::json!({ "id": id, "channel": channel, "downloads": { "server:default": {
                    "checksums": { "sha256": sha }, "size": jar(id).len(), "url": format!("{base}/files/{id}") } } })
            };
            let sha = |n: u32| hex::encode(Sha256::digest(jar(n)));
            match r.path.as_str() {
                "/projects/paper" => Resp::json(serde_json::json!({ "versions": { "1.21": ["1.21.4", "1.21.1", "1.21.4-rc1"], "26.1": ["26.1"] } })),
                "/projects/paper/versions/1.21.1/builds" => Resp::json(serde_json::json!([entry(n + 1, "ALPHA", sha(n + 1)), entry(n, "STABLE", sha(n))])),
                "/projects/paper/versions/1.21.4/builds" => Resp::json(serde_json::json!([entry(7, "BETA", sha(7))])),
                "/projects/paper/versions/1.20.1/builds" => Resp::json(serde_json::json!([entry(3, "STABLE", "0".repeat(64))])),
                "/purpur/1.21.1/latest" => Resp::json(serde_json::json!({ "build": "9", "result": "SUCCESS", "md5": hex::encode(Md5::digest(b"purpur")), "metadata": {} })),
                "/purpur/1.21.1/9/download" => Resp::bytes(b"purpur".to_vec()),
                p => match p.strip_prefix("/files/").and_then(|n| n.parse().ok()) {
                    Some(n) => Resp::bytes(jar(n)),
                    None => Resp::status(404),
                },
            }
        })
        .await;
        *base.lock().unwrap() = srv.base.clone();
        let apis = SoftwareApis { paper: srv.base.clone(), paper_files: format!("{}/files/", srv.base), purpur: format!("{}/purpur", srv.base) };
        (srv, apis)
    }

    #[tokio::test]
    async fn paper_and_purpur_are_installed_verified_and_updated_forward_only() {
        let dir = tmp("create");
        let latest = Arc::new(AtomicU32::new(10));
        let (_srv, apis) = api(latest.clone()).await;
        let core = LauncherCore::new(Some(dir.clone())).await.unwrap().with_software_apis(apis);

        assert_eq!(core.software_versions(Software::Paper).await.unwrap(), ["26.1", "1.21.4", "1.21.1"]);
        let found = core.software_latest(Software::Paper, "1.21.1").await.unwrap();
        assert_eq!((found.build, found.stable), (10, true), "the stable build wins over a newer alpha");
        assert!(core.software_latest(Software::Paper, "9.9").await.unwrap_err().to_string().contains("not found"));
        assert!(core.software_latest(Software::Paper, "../x").await.is_err());

        let s = core.server_create(req(Software::Paper, "1.21.1"), None).await.unwrap();
        let home = hosting::server_dir(core.paths(), &s.id).unwrap();
        assert_eq!((s.software, s.software_build), (Software::Paper, Some(10)));
        assert_eq!(std::fs::read(home.join("server.jar")).unwrap(), b"paper-build-10");
        assert!(home.join("plugins").is_dir());

        let p = core.server_create(req(Software::Purpur, "1.21.1"), None).await.unwrap();
        assert_eq!(p.software_build, Some(9));

        // Only a beta: asked for on purpose. A wrong hash leaves nothing behind.
        assert!(core.server_create(req(Software::Paper, "1.21.4"), None).await.unwrap_err().to_string().contains("experimental_build"));
        let mut beta = req(Software::Paper, "1.21.4");
        beta.allow_experimental = true;
        core.server_create(beta, None).await.unwrap();
        let before = hosting::list(core.paths()).await.unwrap().len();
        assert!(matches!(core.server_create(req(Software::Paper, "1.20.1"), None).await, Err(Error::HashMismatch { .. })));
        assert_eq!(hosting::list(core.paths()).await.unwrap().len(), before);

        assert!(!core.software_update(&s.id, None, false, None).await.unwrap().updated);
        std::fs::create_dir_all(home.join("world")).unwrap();
        std::fs::write(home.join("world/level.dat"), b"w").unwrap();
        latest.store(12, Ordering::SeqCst);
        let done = core.software_update(&s.id, None, false, None).await.unwrap();
        assert_eq!((done.updated, done.from_build, done.to_build, done.backups), (true, Some(10), 12, 1));
        assert_eq!(std::fs::read(home.join("server.jar")).unwrap(), b"paper-build-12");
        assert_eq!(std::fs::read(home.join("server.jar.previous")).unwrap(), b"paper-build-10");
        let err = core.software_update(&s.id, Some("1.20.1"), true, None).await.unwrap_err().to_string();
        assert!(err.contains("downgrade_not_allowed"), "{err}");

        // a jar deleted by hand comes back as the recorded build
        std::fs::remove_file(home.join("server.jar")).unwrap();
        core.restore_server_jar(&hosting::get(core.paths(), &s.id).await.unwrap(), None).await.unwrap();
        assert_eq!(std::fs::read(home.join("server.jar")).unwrap(), b"paper-build-12");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn plugins_are_added_disabled_and_removed_without_deleting_anything() {
        let dir = tmp("plugins");
        let (_srv, apis) = api(Arc::new(AtomicU32::new(1))).await;
        let core = LauncherCore::new(Some(dir.join("data"))).await.unwrap().with_software_apis(apis);
        let id = core.server_create(req(Software::Paper, "1.21.1"), None).await.unwrap().id;
        let jar = dir.join("Essentials-2.0.jar");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&jar).unwrap());
        zip.start_file("plugin.yml", zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(b"name: Essentials\nversion: '2.0'\ncommands:\n  name: x\n").unwrap();
        zip.finish().unwrap();
        std::fs::write(dir.join("junk.jar"), b"no").unwrap();
        assert!(add_plugin(core.paths(), &id, dir.join("junk.jar")).await.unwrap_err().to_string().contains("not_a_plugin"));

        let added = add_plugin(core.paths(), &id, jar).await.unwrap();
        assert_eq!((added.name.as_str(), added.version.as_deref(), added.enabled), ("Essentials", Some("2.0"), true));
        let off = set_plugin_enabled(core.paths(), &id, &added.file, false).await.unwrap();
        assert_eq!((off.file.as_str(), off.enabled), ("Essentials-2.0.jar.disabled", false));
        assert!(remove_plugin(core.paths(), &id, "../server.jar").await.is_err());
        remove_plugin(core.paths(), &id, &off.file).await.unwrap();
        assert!(plugins(core.paths(), &id).await.unwrap().is_empty());
        let home = hosting::server_dir(core.paths(), &id).unwrap();
        assert_eq!(std::fs::read_dir(home.join(REMOVED)).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
