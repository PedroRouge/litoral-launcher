//! Turns a hosted vanilla server into a modded one that matches an instance: installs the
//! server side of the loader and puts the server's mods and configs in place.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::curseforge::{zip_extract_prefix, DOWNLOAD_HOSTS};
use crate::download::{sha1_file, DownloadTask, Progress, ProgressTx, Tracker};
use crate::error::{Error, Result};
use crate::hosting::{self, HostedServer};
use crate::instance::{Instance, Loader};
use crate::loader;
use crate::manifest::VersionJson;
use crate::util::write_atomic;
use crate::{java, LauncherCore};

const FABRIC_META: &str = "https://meta.fabricmc.net/v2/versions";
const FABRIC_JAR: &str = "fabric-server.jar";
const QUILT_JAR: &str = "quilt-server-launch.jar";
/// Instance folders a server needs.
const CONTENT: &[&str] = &["mods", "config", "defaultconfigs", "kubejs", "scripts", "serverconfig"];
/// Well-known client-only mods that are not (only) on Modrinth, by file name start.
const CLIENT_ONLY: &[&str] = &[
    "oculus", "iris-", "iris_", "sodium", "embeddium", "rubidium", "optifine", "entityculling", "legendarytooltips",
    "notenoughanimations", "3dskinlayers", "skinlayers3d", "moreoverlays",
];

/// What goes after the JVM flags to start this server; `None` when the loader is not installed.
pub fn launch_target(dir: &Path, s: &HostedServer) -> Option<Vec<String>> {
    let jar = |name: &str| Some(vec!["-jar".to_string(), name.to_string()]);
    match s.loader {
        Loader::Vanilla => jar("server.jar"),
        Loader::Fabric => dir.join(FABRIC_JAR).is_file().then(|| jar(FABRIC_JAR)).flatten(),
        Loader::Quilt => dir.join(QUILT_JAR).is_file().then(|| jar(QUILT_JAR)).flatten(),
        Loader::Forge | Loader::NeoForge => {
            let v = s.loader_version.as_deref()?;
            let args = if cfg!(windows) { "win_args.txt" } else { "unix_args.txt" };
            // NeoForge for 1.20.1 is published under the old `forge` artifact name.
            let bases: &[&str] = match s.loader {
                Loader::Forge => &["libraries/net/minecraftforge/forge"],
                _ => &["libraries/net/neoforged/neoforge", "libraries/net/neoforged/forge"],
            };
            for base in bases {
                let rel = format!("{base}/{v}/{args}");
                if dir.join(&rel).is_file() {
                    return Some(vec![format!("@{rel}")]);
                }
            }
            // Forge before 1.17 starts from a jar in the server folder.
            [format!("forge-{v}.jar"), format!("forge-{v}-universal.jar")]
                .iter()
                .find(|n| dir.join(n).is_file())
                .and_then(|n| jar(n))
        }
    }
}

/// Client-only according to the mod's own metadata.
fn fabric_client_only(path: &Path) -> bool {
    let Ok(file) = std::fs::File::open(path) else { return false };
    let Ok(mut zip) = zip::ZipArchive::new(file) else { return false };
    let mut read = |name: &str| {
        let mut text = Vec::new();
        zip.by_name(name).ok()?.take(1024 * 1024).read_to_end(&mut text).ok()?;
        serde_json::from_slice::<Value>(&text).ok()
    };
    if let Some(v) = read("quilt.mod.json") {
        return v["minecraft"]["environment"] == "client";
    }
    read("fabric.mod.json").is_some_and(|v| v["environment"] == "client")
}

fn known_client_only(file_name: &str) -> bool {
    let n = file_name.to_ascii_lowercase();
    CLIENT_ONLY.iter().any(|p| n.starts_with(p))
}

/// How many files `copy_tree` will copy.
fn count_files(from: &Path, skip: &HashSet<PathBuf>) -> std::io::Result<u64> {
    let mut n = 0;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if skip.contains(&entry.path()) || kind.is_symlink() {
            continue;
        }
        n += if kind.is_dir() { count_files(&entry.path(), skip)? } else { 1 };
    }
    Ok(n)
}

fn copy_tree(from: &Path, to: &Path, skip: &HashSet<PathBuf>, copied: &mut dyn FnMut()) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let (path, dest) = (entry.path(), to.join(entry.file_name()));
        if skip.contains(&path) || kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            copy_tree(&path, &dest, skip, copied)?;
        } else {
            std::fs::copy(&path, &dest)?;
            copied();
        }
    }
    Ok(())
}

/// The folder of a server pack zip that holds `mods/` ("" when it is the root).
fn pack_root(zip_path: &Path) -> Result<String> {
    let mut zip = zip::ZipArchive::new(std::fs::File::open(zip_path)?)?;
    let mut best: Option<String> = None;
    for i in 0..zip.len() {
        let name = zip.by_index_raw(i)?.name()?.replace('\\', "/");
        let root = match name.strip_prefix("mods/") {
            Some(_) => Some(String::new()),
            None => name.find("/mods/").map(|at| name[..=at].to_string()),
        };
        if let Some(r) = root.filter(|_| name.ends_with(".jar")) {
            if best.as_ref().is_none_or(|b| r.len() < b.len()) {
                best = Some(r);
            }
        }
    }
    best.ok_or_else(|| Error::Invalid("the server pack has no mods folder".into()))
}

fn extract_server_pack(zip_path: &Path, dest: &Path) -> Result<()> {
    let root = pack_root(zip_path)?;
    for folder in CONTENT {
        zip_extract_prefix(zip_path, &format!("{root}{folder}"), &dest.join(folder))?;
    }
    Ok(())
}

impl LauncherCore {
    pub(crate) async fn make_modded_server(&self, mut server: HostedServer, inst: &Instance, version: &VersionJson, progress: Option<ProgressTx>) -> Result<HostedServer> {
        let dir = hosting::server_dir(self.paths(), &server.id)?;
        server.loader = inst.loader;
        server.loader_version = Some(
            loader::pick_version(&self.downloader, self.paths(), inst.loader, &inst.mc_version, inst.loader_version.as_deref()).await?,
        );
        let java = java::ensure_java(&self.downloader, self.paths(), version.required_java_major(), version.java_component(), progress.clone()).await?;
        self.ensure_server_loader(&server, &java.path, progress.clone()).await?;

        // The author's own server pack is complete and already free of client-only mods.
        let from_pack = match self.apply_server_pack(&inst.id, &dir, progress.clone()).await {
            Ok(done) => done,
            Err(e) => {
                tracing::warn!("server pack not used, copying the instance instead: {e}");
                let _ = tokio::fs::remove_dir_all(dir.join("mods")).await;
                false
            }
        };
        if !from_pack {
            server.skipped_mods = self.copy_instance_content(&inst.id, &dir, progress).await?;
        }
        self.record_server_mods(&dir, &inst.id, &server.skipped_mods, from_pack).await?;
        server.source_instance_id = Some(inst.id.clone());
        // Modded movement (jetpacks, elytra mods) gets players kicked unless flight is allowed.
        let props = tokio::fs::read_to_string(dir.join("server.properties")).await.unwrap_or_default();
        write_atomic(&dir.join("server.properties"), hosting::merge_properties(&props, &[("allow-flight", "true".into())]).as_bytes()).await?;
        hosting::save(&dir, &server).await?;
        Ok(server)
    }

    /// Installs the server side of the loader unless it is already there.
    pub(crate) async fn ensure_server_loader(&self, server: &HostedServer, java_path: &Path, progress: Option<ProgressTx>) -> Result<()> {
        let dir = hosting::server_dir(self.paths(), &server.id)?;
        if launch_target(&dir, server).is_some() {
            return Ok(());
        }
        let lv = server
            .loader_version
            .as_deref()
            .ok_or_else(|| Error::Invalid(format!("server {} has no loader version", server.name)))?;
        loader::validate_token(lv)?;
        match server.loader {
            Loader::Vanilla => return Ok(()),
            Loader::Fabric => {
                let list: Value = self.downloader.fetch_json(&format!("{FABRIC_META}/installer")).await?;
                let installer = list
                    .as_array()
                    .and_then(|a| a.iter().find(|v| v["stable"] == true).or_else(|| a.first()))
                    .and_then(|v| v["version"].as_str())
                    .ok_or_else(|| Error::NotFound("a Fabric installer version".into()))?;
                loader::validate_token(installer)?;
                let url = format!("{FABRIC_META}/loader/{}/{lv}/{installer}/server/jar", server.mc_version);
                let task = DownloadTask { url, path: dir.join(FABRIC_JAR), sha1: None, size: None };
                self.downloader.download_all(vec![task], Tracker::new("loader", progress)).await?;
            }
            Loader::Quilt => {
                loader::install_quilt_server(&self.downloader, self.paths(), java_path, &server.mc_version, lv, &dir, progress.as_ref()).await?;
            }
            Loader::Forge | Loader::NeoForge => {
                let jar = loader::fetch_installer(&self.downloader, self.paths(), server.loader, &server.mc_version, lv, progress.as_ref()).await?;
                loader::run_installer(java_path, &jar, "--installServer", &dir, progress.as_ref()).await?;
            }
        }
        if launch_target(&dir, server).is_none() {
            return Err(Error::Invalid(format!("the {} {lv} server install left no way to start it", server.loader)));
        }
        Ok(())
    }

    /// Uses the server pack of the CurseForge modpack the instance came from, when the
    /// author published one that launchers may download. `Ok(false)` = there is none.
    async fn apply_server_pack(&self, instance_id: &str, dir: &Path, progress: Option<ProgressTx>) -> Result<bool> {
        let meta = self.paths().instance_dir(instance_id)?.join("modpack.json");
        let Ok(bytes) = tokio::fs::read(meta).await else { return Ok(false) };
        let meta: Value = serde_json::from_slice(&bytes)?;
        let id = |key: &str| meta[key].as_u64().and_then(|n| u32::try_from(n).ok());
        let (Some("curseforge"), Some(project), Some(file)) = (meta["source"].as_str(), id("project_id"), id("file_id")) else {
            return Ok(false);
        };
        let Some(pack_id) = self.curseforge().server_pack_id(project, file).await? else { return Ok(false) };
        let pack = self.curseforge().get_file(project, pack_id).await?;
        // No download address means the author does not allow it: respect that.
        let Some(url) = pack.download_url.clone() else { return Ok(false) };
        self.curseforge().check_cdn(&url, DOWNLOAD_HOSTS)?;
        let zip_path = self.paths().cache().join("packs").join(format!("{project}-{pack_id}-server.zip"));
        let size = (pack.file_length > 0).then_some(pack.file_length);
        let task = DownloadTask { url, path: zip_path.clone(), sha1: pack.sha1.clone(), size };
        self.downloader.download_all(vec![task], Tracker::new("mods", progress)).await?;
        let (zp, dest) = (zip_path.clone(), dir.to_path_buf());
        tokio::task::spawn_blocking(move || extract_server_pack(&zp, &dest))
            .await
            .map_err(|e| Error::Task(e.to_string()))??;
        let _ = tokio::fs::remove_file(zip_path).await;
        Ok(true)
    }

    /// Copies mods and configs of the instance, leaving out client-only mods (they crash a
    /// server). Returns the file names left out.
    async fn copy_instance_content(&self, instance_id: &str, dir: &Path, progress: Option<ProgressTx>) -> Result<Vec<String>> {
        let game = self.paths().game_dir(instance_id)?;
        let skip = self.client_only_mods(&game.join("mods")).await?;
        let mut names: Vec<String> = skip.iter().filter_map(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned()).collect();
        names.sort();
        let dest = dir.to_path_buf();
        tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            // Mods first, then everything else, each with its own "copied of total" counter.
            let (mods, configs): (Vec<&str>, Vec<&str>) = CONTENT.iter().copied().partition(|&f| f == "mods");
            for (stage, folders) in [("mods", mods), ("configs", configs)] {
                let folders: Vec<&str> = folders.into_iter().filter(|f| game.join(f).is_dir()).collect();
                let mut total = 0;
                for folder in &folders {
                    total += count_files(&game.join(folder), &skip)?;
                }
                let mut done = 0;
                let mut copied = || {
                    done += 1;
                    // Big packs have thousands of small files: do not flood the UI.
                    if done % 10 == 0 || done == total {
                        if let Some(tx) = &progress {
                            let _ = tx.send(Progress { stage: stage.into(), files_done: done, files_total: total, ..Progress::default() });
                        }
                    }
                };
                for folder in folders {
                    copy_tree(&game.join(folder), &dest.join(folder), &skip, &mut copied)?;
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| Error::Task(e.to_string()))??;
        Ok(names)
    }

    async fn client_only_mods(&self, mods: &Path) -> Result<HashSet<PathBuf>> {
        let mut jars = Vec::new();
        let mut rd = match tokio::fs::read_dir(mods).await {
            Ok(rd) => rd,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashSet::new()),
            Err(e) => return Err(e.into()),
        };
        while let Some(entry) = rd.next_entry().await? {
            let path = entry.path();
            if path.extension().is_some_and(|x| x.eq_ignore_ascii_case("jar")) {
                jars.push(path);
            }
        }
        self.client_only_among(jars).await
    }

    /// Which of these jars only work on the client.
    pub(crate) async fn client_only_among(&self, jars: Vec<PathBuf>) -> Result<HashSet<PathBuf>> {
        let mut skip = HashSet::new();
        let mut hashed: HashMap<String, PathBuf> = HashMap::new();
        for path in jars {
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if known_client_only(&name) || fabric_client_only(&path) {
                skip.insert(path);
            } else {
                hashed.insert(sha1_file(&path).await?, path);
            }
        }
        // Modrinth records for each project whether it runs on a server (best effort).
        let found = self.mr_versions_by_sha1(&hashed.keys().cloned().collect::<Vec<_>>()).await;
        let by_project: HashMap<&str, &String> = found
            .iter()
            .filter_map(|(sha, v)| Some((v["project_id"].as_str()?, sha)))
            .filter(|(id, _)| id.chars().all(|c| c.is_ascii_alphanumeric()))
            .collect();
        let ids: Vec<&str> = by_project.keys().copied().collect();
        for chunk in ids.chunks(100) {
            let list = chunk.iter().map(|i| format!("%22{i}%22")).collect::<Vec<_>>().join(",");
            let projects = match self.mr_get(&format!("/projects?ids=%5B{list}%5D")).await {
                Ok(p) => p,
                Err(e) => {
                    tracing::warn!("could not check which mods are client-only: {e}");
                    continue;
                }
            };
            for p in projects.as_array().into_iter().flatten() {
                if p["server_side"] != "unsupported" {
                    continue;
                }
                if let Some(path) = p["id"].as_str().and_then(|id| by_project.get(id)).and_then(|sha| hashed.get(*sha)) {
                    skip.insert(path.clone());
                }
            }
        }
        Ok(skip)
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use sha1::{Digest, Sha1};

    use super::*;
    use crate::mock::{self, Req, Resp};

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("litoral-sf-{tag}-{}", crate::util::now_ms()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn zip_bytes(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, body) in entries {
            w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            w.write_all(body).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    fn put(path: &Path, body: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
    }

    #[test]
    fn each_loader_starts_from_the_files_its_installer_leaves() {
        let dir = tmp("target");
        let mut s: HostedServer = serde_json::from_value(serde_json::json!({
            "id": "s", "name": "S", "mcVersion": "1.21.1", "ramMb": 4096, "port": 25565,
            "litoralOnly": false, "maxPlayers": 20, "createdMs": 0
        }))
        .unwrap();
        assert_eq!(s.loader, Loader::Vanilla, "servers from older versions stay vanilla");
        assert_eq!(launch_target(&dir, &s).unwrap(), ["-jar", "server.jar"]);
        s.loader = Loader::NeoForge;
        s.loader_version = Some("21.1.268".into());
        assert!(launch_target(&dir, &s).is_none(), "not installed yet");
        let args = if cfg!(windows) { "win_args.txt" } else { "unix_args.txt" };
        let rel = format!("libraries/net/neoforged/neoforge/21.1.268/{args}");
        put(&dir.join(&rel), b"");
        assert_eq!(launch_target(&dir, &s).unwrap(), [format!("@{rel}")]);
        s.loader = Loader::Forge;
        s.loader_version = Some("1.12.2-14.23.5.2860".into());
        put(&dir.join("forge-1.12.2-14.23.5.2860.jar"), b"");
        assert_eq!(launch_target(&dir, &s).unwrap()[1], "forge-1.12.2-14.23.5.2860.jar");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_server_pack_in_a_subfolder_gives_only_server_content() {
        let dir = tmp("pack");
        let zip_path = dir.join("p.zip");
        std::fs::write(&zip_path, zip_bytes(&[("ServerFiles/mods/a.jar", b"a"), ("ServerFiles/config/x.toml", b"x"), ("ServerFiles/start.bat", b"bad")])).unwrap();
        let out = dir.join("server");
        extract_server_pack(&zip_path, &out).unwrap();
        assert!(out.join("mods/a.jar").is_file() && out.join("config/x.toml").is_file());
        assert!(!out.join("start.bat").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn copying_an_instance_leaves_client_only_mods_out() {
        let dir = tmp("copy");
        let client_jar = b"minimap".to_vec();
        let sha = hex::encode(Sha1::digest(&client_jar));
        let s2 = sha.clone();
        let srv = mock::start(move |r: &Req| {
            if r.path == "/version_files" {
                Resp::json(serde_json::json!({ s2.clone(): { "project_id": "AbC123" } }))
            } else {
                Resp::json(serde_json::json!([{ "id": "AbC123", "server_side": "unsupported" }]))
            }
        })
        .await;
        let core = LauncherCore::new(Some(dir.join("data"))).await.unwrap().with_modrinth_base(&srv.base);
        let inst = core.create_instance("Pack", "1.21.1", Loader::NeoForge, Some(4096)).await.unwrap();
        let game = core.paths().game_dir(&inst.id).unwrap();
        put(&game.join("mods/create.jar"), b"create");
        put(&game.join("mods/map.jar"), &client_jar);
        put(&game.join("mods/sodium-neoforge.jar"), b"sodium");
        put(&game.join("mods/hud.jar"), &zip_bytes(&[("fabric.mod.json", br#"{"environment":"client"}"#)]));
        put(&game.join("config/create.toml"), b"c");
        put(&game.join("saves/world/level.dat"), b"w");
        let server = dir.join("server");
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();

        let skipped = core.copy_instance_content(&inst.id, &server, Some(tx)).await.unwrap();
        // one counter for mods and another for configs, both ending complete
        let seen: Vec<(String, u64, u64)> = std::iter::from_fn(|| rx.try_recv().ok()).map(|p| (p.stage, p.files_done, p.files_total)).collect();
        assert_eq!(seen, [("mods".to_string(), 1, 1), ("configs".to_string(), 1, 1)]);

        assert_eq!(skipped, ["hud.jar", "map.jar", "sodium-neoforge.jar"]);
        assert!(server.join("mods/create.jar").is_file() && server.join("config/create.toml").is_file());
        assert!(!server.join("mods/map.jar").exists() && !server.join("saves").exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}
