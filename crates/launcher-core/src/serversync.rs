//! Keeps the mods of a hosted server in step with the instance it was made from.
//!
//! `litoral-mods.json` in the server folder remembers which jars the launcher put there. Only those
//! are ever replaced or removed: jars added or changed by hand, worlds and configs are never touched.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::download::sha1_file;
use crate::error::{Error, Result};
use crate::hosting::{self, HostedServer};
use crate::instance::{self, Loader};
use crate::util::write_atomic;
use crate::LauncherCore;

const MANIFEST: &str = "litoral-mods.json";
/// One sync at a time: the button and a server start may ask together.
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    /// Jars the launcher put in the server: file name to SHA-1.
    #[serde(default)]
    managed: BTreeMap<String, String>,
    /// Jars of the instance that do not belong on a server.
    #[serde(default)]
    excluded: BTreeSet<String>,
}

/// What a sync changed, by file name.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub added: Vec<String>,
    pub updated: Vec<String>,
    pub removed: Vec<String>,
    /// Not added: the server already has the same mod in a file the launcher did not put there.
    pub conflicts: Vec<String>,
}

impl SyncReport {
    pub fn summary(&self) -> String {
        format!("Mods synced: {} added, {} updated, {} removed", self.added.len(), self.updated.len(), self.removed.len())
    }
}

/// The `.jar` files of a folder by name; empty when the folder does not exist.
async fn jars(dir: &Path) -> Result<BTreeMap<String, PathBuf>> {
    let mut out = BTreeMap::new();
    let mut rd = match tokio::fs::read_dir(dir).await {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e.into()),
    };
    while let Some(entry) = rd.next_entry().await? {
        let path = entry.path();
        if entry.file_type().await?.is_file() && path.extension().is_some_and(|x| x.eq_ignore_ascii_case("jar")) {
            out.insert(entry.file_name().to_string_lossy().into_owned(), path);
        }
    }
    Ok(out)
}

fn toml_mod_ids(text: &str) -> Vec<String> {
    let mut in_mods = false;
    let mut ids = Vec::new();
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            in_mods = line.starts_with("[[mods]]");
        } else if in_mods {
            if let Some((key, value)) = line.split_once('=') {
                if key.trim() == "modId" {
                    ids.extend(value.split(['"', '\'']).nth(1).map(str::to_string));
                }
            }
        }
    }
    ids
}

/// The mod ids a jar declares (empty when it cannot be read).
pub(crate) fn mod_ids(path: &Path) -> Vec<String> {
    let Ok(file) = std::fs::File::open(path) else { return Vec::new() };
    let Ok(mut zip) = zip::ZipArchive::new(file) else { return Vec::new() };
    let mut read = |name: &str| {
        let mut text = String::new();
        zip.by_name(name).ok()?.take(1024 * 1024).read_to_string(&mut text).ok()?;
        Some(text)
    };
    if let Some(text) = read("quilt.mod.json") {
        return serde_json::from_str::<Value>(&text).ok().and_then(|v| v["quilt_loader"]["id"].as_str().map(str::to_string)).into_iter().collect();
    }
    if let Some(text) = read("fabric.mod.json") {
        return serde_json::from_str::<Value>(&text).ok().and_then(|v| v["id"].as_str().map(str::to_string)).into_iter().collect();
    }
    read("META-INF/neoforge.mods.toml").or_else(|| read("META-INF/mods.toml")).map(|t| toml_mod_ids(&t)).unwrap_or_default()
}

async fn save(dir: &Path, m: &Manifest) -> Result<()> {
    write_atomic(&dir.join(MANIFEST), &serde_json::to_vec_pretty(m)?).await
}

/// Records jars the launcher took out of a server. With `keep_out` a later sync does not bring
/// them back; without it they are copied again from the instance.
pub(crate) async fn exclude_mods(dir: &Path, names: &[String], keep_out: bool) -> Result<()> {
    let _guard = LOCK.lock().await;
    let mut m = match tokio::fs::read(dir.join(MANIFEST)).await {
        Ok(bytes) => serde_json::from_slice::<Manifest>(&bytes).map_err(|e| Error::Invalid(format!("{MANIFEST} is damaged: {e}")))?,
        // A server that does not follow an instance has nothing to bring them back.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    for name in names {
        m.managed.remove(name);
        if keep_out {
            m.excluded.insert(name.clone());
        }
    }
    save(dir, &m).await
}

impl LauncherCore {
    /// Writes down what creating a server from an instance just put in it. `skipped` are jars
    /// left out on purpose; with a server pack, so is everything of the instance it did not bring.
    pub(crate) async fn record_server_mods(&self, dir: &Path, instance_id: &str, skipped: &[String], from_pack: bool) -> Result<()> {
        let instance_mods = jars(&self.paths().game_dir(instance_id)?.join("mods")).await?;
        let server_mods = jars(&dir.join("mods")).await?;
        let mut m = Manifest { excluded: skipped.iter().cloned().collect(), ..Manifest::default() };
        for name in instance_mods.keys() {
            match server_mods.get(name) {
                Some(path) => {
                    m.managed.insert(name.clone(), sha1_file(path).await?);
                }
                None if from_pack => {
                    m.excluded.insert(name.clone());
                }
                None => {}
            }
        }
        save(dir, &m).await
    }

    /// Brings the mods of a server in line with its instance. `instance_id` links (or re-links) the
    /// server to an instance; `None` uses the one it already has. The server must be stopped.
    pub async fn server_sync_mods(&self, id: &str, instance_id: Option<&str>) -> Result<SyncReport> {
        let _guard = LOCK.lock().await;
        let mut server: HostedServer = hosting::get(self.paths(), id).await?;
        let source = instance_id
            .map(str::to_string)
            .or_else(|| server.source_instance_id.clone())
            .ok_or_else(|| Error::Invalid("this server is not linked to an instance".into()))?;
        let inst = instance::get(self.paths(), &source).await?;
        if server.loader == Loader::Vanilla || inst.loader != server.loader || inst.mc_version != server.mc_version {
            return Err(Error::Invalid(format!("\"{}\" does not use the same loader and Minecraft version as this server", inst.name)));
        }
        let dir = hosting::server_dir(self.paths(), id)?;
        let wanted = jars(&self.paths().game_dir(&source)?.join("mods")).await?;
        let mut report = SyncReport::default();
        // An instance with no mods at all is more likely broken than emptied: change nothing.
        if wanted.is_empty() {
            return Ok(report);
        }
        let present = jars(&dir.join("mods")).await?;
        let mut present_sha = BTreeMap::new();
        for (name, path) in &present {
            present_sha.insert(name.clone(), sha1_file(path).await?);
        }
        let mut wanted_sha = BTreeMap::new();
        for (name, path) in &wanted {
            wanted_sha.insert(name.clone(), sha1_file(path).await?);
        }
        let mut manifest = match tokio::fs::read(dir.join(MANIFEST)).await {
            // A damaged list must not be guessed again: that could claim hand-added jars.
            Ok(bytes) => serde_json::from_slice::<Manifest>(&bytes).map_err(|e| Error::Invalid(format!("{MANIFEST} is damaged: {e}")))?,
            // Servers from before this list: jars identical to the instance's came from the copy.
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Manifest {
                managed: wanted_sha.iter().filter(|&(n, sha)| present_sha.get(n) == Some(sha)).map(|(n, s)| (n.clone(), s.clone())).collect(),
                excluded: server.skipped_mods.iter().cloned().collect(),
            },
            Err(e) => return Err(e.into()),
        };

        let candidates: Vec<&String> = wanted
            .keys()
            .filter(|&name| match present_sha.get(name) {
                // Replaced only when it is still the file the launcher put there.
                Some(sha) => Some(sha) != wanted_sha.get(name) && manifest.managed.get(name) == Some(sha),
                // A jar of ours that was deleted by hand stays deleted.
                None => !manifest.excluded.contains(name) && manifest.managed.get(name) != wanted_sha.get(name),
            })
            .collect();
        let client = self.client_only_among(candidates.iter().filter_map(|&n| wanted.get(n).cloned()).collect()).await?;

        let stale: Vec<String> = manifest
            .managed
            .iter()
            .filter(|&(n, sha)| !wanted.contains_key(n) && present_sha.get(n) == Some(sha))
            .map(|(n, _)| n.clone())
            .collect();
        let kept_ids: HashSet<String> = present.iter().filter(|(n, _)| !stale.contains(n)).flat_map(|(_, p)| mod_ids(p)).collect();

        let mods = dir.join("mods");
        tokio::fs::create_dir_all(&mods).await?;
        for name in &stale {
            tokio::fs::remove_file(mods.join(name)).await?;
            report.removed.push(name.clone());
        }
        manifest.managed.retain(|n, _| wanted.contains_key(n));
        for name in candidates {
            let (Some(from), Some(sha)) = (wanted.get(name), wanted_sha.get(name)) else { continue };
            let replaces = present.contains_key(name);
            if client.contains(from) {
                if !replaces {
                    manifest.excluded.insert(name.clone());
                    server.skipped_mods.push(name.clone());
                }
                continue;
            }
            if !replaces && mod_ids(from).iter().any(|i| kept_ids.contains(i)) {
                report.conflicts.push(name.clone());
                continue;
            }
            let part = mods.join(format!("{name}.part"));
            tokio::fs::copy(from, &part).await?;
            tokio::fs::rename(&part, mods.join(name)).await?;
            manifest.managed.insert(name.clone(), sha.clone());
            // Saved as we go, so an interrupted sync does not forget what it added.
            save(&dir, &manifest).await?;
            if replaces { &mut report.updated } else { &mut report.added }.push(name.clone());
        }
        save(&dir, &manifest).await?;
        server.skipped_mods.retain(|n| wanted.contains_key(n));
        server.skipped_mods.sort();
        server.skipped_mods.dedup();
        server.source_instance_id = Some(source);
        hosting::save(&dir, &server).await?;
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;
    use crate::mock::{self, Req, Resp};

    fn jar(id: &str, version: &str) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        w.start_file("META-INF/neoforge.mods.toml", zip::write::SimpleFileOptions::default()).unwrap();
        w.write_all(format!("version=\"{version}\"\n[[mods]]\nmodId = \"{id}\" # main\n[[dependencies.{id}]]\nmodId=\"neoforge\"\n").as_bytes()).unwrap();
        w.finish().unwrap().into_inner()
    }

    fn put(path: &Path, body: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
    }

    struct World {
        root: PathBuf,
        core: LauncherCore,
        inst: String,
        game: PathBuf,
        server: PathBuf,
    }

    async fn world(tag: &str) -> World {
        let root = std::env::temp_dir().join(format!("litoral-sync-{tag}-{}", crate::util::now_ms()));
        let srv = mock::start(|_: &Req| Resp::json(serde_json::json!({}))).await;
        let core = LauncherCore::new(Some(root.join("data"))).await.unwrap().with_modrinth_base(&srv.base);
        let inst = core.create_instance("Pack", "1.21.1", Loader::NeoForge, Some(4096)).await.unwrap().id;
        let game = core.paths().game_dir(&inst).unwrap();
        let server = hosting::server_dir(core.paths(), "s").unwrap();
        let json = serde_json::json!({ "id": "s", "name": "S", "mcVersion": "1.21.1", "ramMb": 4096, "port": 25565,
            "litoralOnly": false, "maxPlayers": 20, "createdMs": 0, "loader": "neoforge" });
        put(&server.join("server.json"), json.to_string().as_bytes());
        World { root, core, inst, game, server }
    }

    #[tokio::test]
    async fn an_old_server_gets_what_is_missing_and_keeps_hand_made_changes() {
        let w = world("old").await;
        put(&w.game.join("mods/create.jar"), &jar("create", "1"));
        put(&w.game.join("mods/tombstone-2.jar"), &jar("tombstone", "2"));
        put(&w.game.join("mods/moreoverlays-1.jar"), &jar("moreoverlays", "1"));
        put(&w.game.join("mods/jei-2.jar"), &jar("jei", "2"));
        put(&w.game.join("config/create.toml"), b"instance");
        put(&w.server.join("mods/create.jar"), &jar("create", "1"));
        put(&w.server.join("mods/jei-1.jar"), &jar("jei", "1"));
        put(&w.server.join("mods/admin.jar"), b"by hand");
        put(&w.server.join("config/create.toml"), b"server");

        assert!(w.core.server_sync_mods("s", None).await.is_err(), "not linked yet");
        let r = w.core.server_sync_mods("s", Some(&w.inst)).await.unwrap();
        assert_eq!(r.added, ["tombstone-2.jar"]);
        assert_eq!(r.conflicts, ["jei-2.jar"]);
        assert!(r.updated.is_empty() && r.removed.is_empty());
        assert!(w.server.join("mods/admin.jar").is_file() && w.server.join("mods/jei-1.jar").is_file());
        assert!(!w.server.join("mods/moreoverlays-1.jar").exists());
        assert_eq!(std::fs::read(w.server.join("config/create.toml")).unwrap(), b"server");
        let s = hosting::get(w.core.paths(), "s").await.unwrap();
        assert_eq!(s.source_instance_id.as_deref(), Some(w.inst.as_str()));
        assert_eq!(s.skipped_mods, ["moreoverlays-1.jar"]);
        let _ = std::fs::remove_dir_all(w.root);
    }

    #[tokio::test]
    async fn later_syncs_only_replace_and_remove_what_the_launcher_put() {
        let w = world("later").await;
        put(&w.game.join("mods/a.jar"), &jar("a", "1"));
        put(&w.game.join("mods/b-1.jar"), &jar("b", "1"));
        put(&w.game.join("mods/c.jar"), &jar("c", "1"));
        put(&w.game.join("mods/d.jar"), &jar("d", "1"));
        let first = w.core.server_sync_mods("s", Some(&w.inst)).await.unwrap();
        assert_eq!(first.added.len(), 4);

        std::fs::remove_file(w.game.join("mods/b-1.jar")).unwrap();
        put(&w.game.join("mods/b-2.jar"), &jar("b", "2"));
        put(&w.game.join("mods/a.jar"), &jar("a", "2"));
        put(&w.game.join("mods/c.jar"), &jar("c", "2"));
        put(&w.server.join("mods/c.jar"), b"patched by hand");
        std::fs::remove_file(w.server.join("mods/d.jar")).unwrap();
        put(&w.server.join("mods/admin.jar"), b"by hand");

        let r = w.core.server_sync_mods("s", None).await.unwrap();
        assert_eq!((r.added, r.updated, r.removed), (vec!["b-2.jar".to_string()], vec!["a.jar".to_string()], vec!["b-1.jar".to_string()]));
        assert_eq!(std::fs::read(w.server.join("mods/c.jar")).unwrap(), b"patched by hand");
        assert!(w.server.join("mods/admin.jar").is_file() && !w.server.join("mods/d.jar").exists());
        assert_eq!(w.core.server_sync_mods("s", None).await.unwrap(), SyncReport::default());

        std::fs::remove_dir_all(w.game.join("mods")).unwrap();
        assert_eq!(w.core.server_sync_mods("s", None).await.unwrap(), SyncReport::default(), "nothing is removed");
        assert!(w.server.join("mods/a.jar").is_file());
        let _ = std::fs::remove_dir_all(w.root);
    }
}
