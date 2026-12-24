//! Updating an installed modpack in place. The new version is installed into a hidden staging
//! instance first; only when that worked completely is it merged into the player's instance.
//! Worlds and player settings are never overwritten, and files the player changed are kept.

use std::collections::BTreeMap;

use super::*;
use super::modbackup::{BackupSet, REASON_UPDATE};
use super::modrinth::{state_path, MrState};

const RECORD: &str = "pack_files.json";
const CONTENT: [&str; 3] = ["mods", "resourcepacks", "shaderpacks"];
/// Settings that belong to the player once they exist.
const PLAYER_FILES: [&str; 5] = ["options.txt", "optionsof.txt", "optionsshaders.txt", "servers.dat", "hotbar.nbt"];

/// What the pack itself put in the game folder: relative path -> SHA-1.
#[derive(Default, Serialize, Deserialize)]
struct PackRecord {
    files: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackVersion {
    pub version_id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackStatus {
    pub name: String,
    pub version: String,
    /// False for packs imported from a file, or installed before updates were supported.
    pub updatable: bool,
    pub available: Option<PackVersion>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackUpdateResult {
    pub version: String,
    pub added: u32,
    pub updated: u32,
    pub removed: u32,
    /// Files left as they were because the player changed them.
    pub kept: Vec<String>,
    pub blocked_files: Vec<BlockedFile>,
    pub backup_id: Option<String>,
    pub world_backups: u32,
}

/// Files under `root`, as `/`-separated relative paths. Links and partial downloads are skipped.
fn walk(root: &Path) -> std::io::Result<Vec<String>> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        for e in std::fs::read_dir(dir)? {
            let e = e?;
            let name = e.file_name().to_string_lossy().to_string();
            let meta = std::fs::symlink_metadata(e.path())?;
            let child = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if meta.is_dir() {
                stack.push((e.path(), child));
            } else if meta.is_file() && !name.ends_with(".part") {
                out.push(child);
            }
        }
    }
    out.sort();
    Ok(out)
}

async fn walk_async(root: PathBuf) -> Result<Vec<String>> {
    Ok(tokio::task::spawn_blocking(move || walk(&root)).await.map_err(|e| Error::Task(e.to_string()))??)
}

fn top(rel: &str) -> &str {
    rel.split('/').next().unwrap_or(rel)
}

fn is_content(rel: &str) -> bool {
    CONTENT.contains(&top(rel)) && rel.matches('/').count() == 1
}

impl LauncherCore {
    /// Remembers what a freshly installed pack put on disk.
    pub(super) async fn record_pack_files(&self, instance_id: &str) -> Result<()> {
        let game = self.paths.game_dir(instance_id)?;
        let mut record = PackRecord::default();
        for rel in walk_async(game.clone()).await? {
            if top(&rel) != "saves" {
                let sha = sha1_file(&Paths::join_safe(&game, &rel)?).await?;
                record.files.insert(rel, sha);
            }
        }
        write_state(&self.paths.instance_dir(instance_id)?.join(RECORD), &record).await
    }

    async fn pack_meta(&self, instance_id: &str) -> Result<Value> {
        instance::get(&self.paths, instance_id).await?;
        Ok(read_state(&self.paths.instance_dir(instance_id)?.join("modpack.json")).await)
    }

    /// `None` when the instance is not a modpack.
    pub async fn pack_status(&self, instance_id: &str) -> Result<Option<PackStatus>> {
        let meta = self.pack_meta(instance_id).await?;
        let Some(source) = meta["source"].as_str() else { return Ok(None) };
        let mut status = PackStatus {
            name: meta["name"].as_str().unwrap_or("Modpack").to_string(),
            version: meta["version"].as_str().unwrap_or("").to_string(),
            updatable: false,
            available: None,
        };
        if source == "curseforge" {
            if let (Some(project), Some(file)) = (meta["project_id"].as_u64(), meta["file_id"].as_u64()) {
                let (project, file) = (project as u32, file as u32);
                status.updatable = true;
                let current = self.cf.get_file(project, file).await?;
                let files = self.cf.list_files(project, None, None).await?;
                status.available = select_pack_file(&files)
                    .filter(|f| f.id != file && f.date > current.date)
                    .map(|f| PackVersion { version_id: f.id.to_string(), name: f.display_name.clone() });
            }
        } else if let (Some(project), Some(version)) = (meta["project_id"].as_str(), meta["version_id"].as_str()) {
            status.updatable = true;
            let list = self.mr_list_versions(project, None, None).await?;
            let current = list.iter().find(|v| v.id == version).map(|v| v.date.clone()).unwrap_or_default();
            status.available = list
                .iter()
                .find(|v| v.release_type == ReleaseType::Release)
                .filter(|v| v.id != version && v.date > current)
                .map(|v| PackVersion { version_id: v.id.clone(), name: v.name.clone() });
        }
        Ok(Some(status))
    }

    /// Copies the jars already on disk into the download cache, so only changed files are fetched.
    async fn seed_downloads(&self, game: &Path) {
        let Some(resume) = self.downloader.resume_dir() else { return };
        if tokio::fs::create_dir_all(resume).await.is_err() {
            return;
        }
        for folder in CONTENT {
            let Ok(mut rd) = tokio::fs::read_dir(game.join(folder)).await else { continue };
            while let Ok(Some(e)) = rd.next_entry().await {
                if let Ok(sha) = sha1_file(&e.path()).await {
                    let _ = tokio::fs::copy(e.path(), resume.join(sha)).await;
                }
            }
        }
    }

    pub async fn pack_update(&self, instance_id: &str, version_id: &str, tx: Option<ProgressTx>) -> Result<PackUpdateResult> {
        self.require_java_instance(instance_id, "mods").await?;
        let meta = self.pack_meta(instance_id).await?;
        let inst = instance::get(&self.paths, instance_id).await?;
        // Left over from an update that was interrupted by closing the launcher.
        for id in instance::staging_ids(&self.paths).await {
            if let Err(e) = instance::delete(&self.paths, &id).await {
                tracing::warn!("could not remove the old staging instance {id}: {e}");
            }
        }
        self.seed_downloads(&self.paths.game_dir(instance_id)?).await;

        // The staging instance stays out of sight: its id is not reported as a new instance.
        let quiet = tx.clone().map(|out| {
            let (inner, mut rx) = tokio::sync::mpsc::unbounded_channel::<Progress>();
            tokio::spawn(async move {
                while let Some(p) = rx.recv().await {
                    if p.stage != "instance" {
                        let _ = out.send(p);
                    }
                }
            });
            inner
        });
        let mut staging = self.clone();
        staging.staging = true;
        let not_updatable = || Error::Invalid("this modpack cannot be updated; install the new version as a new instance".into());
        let installed = if meta["source"].as_str() == Some("curseforge") {
            let project = meta["project_id"].as_u64().ok_or_else(not_updatable)? as u32;
            let file = version_id.parse::<u32>().map_err(|_| Error::Invalid("bad modpack version".into()))?;
            staging.cf_install_modpack(project, Some(file), Some(&inst.name), quiet).await?
        } else {
            let project = meta["project_id"].as_str().ok_or_else(not_updatable)?;
            staging.mr_install_modpack(project, Some(version_id), Some(&inst.name), quiet).await?
        };
        let staged = installed.instance.id.clone();

        let ready = async {
            if !installed.failed_files.is_empty() {
                let names: Vec<&str> = installed.failed_files.iter().take(3).map(|f| f.name.as_str()).collect();
                return Err(Error::Invalid(format!(
                    "could not download {} files of the new version ({}), so nothing was changed",
                    installed.failed_files.len(),
                    names.join(", ")
                )));
            }
            self.control.check()?;
            send_stage(&tx, "update", "Backing up your worlds");
            let (paths, id) = (self.paths.clone(), instance_id.to_string());
            tokio::task::spawn_blocking(move || -> Result<u32> {
                let worlds = crate::backups::list_worlds(&paths, &id)?;
                for w in &worlds {
                    crate::backups::backup_world(&paths, &id, w, "auto")?;
                }
                Ok(worlds.len() as u32)
            })
            .await
            .map_err(|e| Error::Task(e.to_string()))?
        }
        .await;
        let world_backups = match ready {
            Ok(n) => n,
            Err(e) => {
                self.discard_failed_install(&staged).await;
                return Err(e);
            }
        };

        send_stage(&tx, "update", "Applying the new version");
        let mut set = BackupSet::new(&self.paths, instance_id, REASON_UPDATE)?;
        let merged = self.merge_pack(instance_id, &staged, &installed.blocked_files, &mut set).await;
        let backup_id = self.commit_backup(instance_id, set).await;
        if let Err(e) = instance::delete(&self.paths, &staged).await {
            tracing::warn!("could not remove the staging instance {staged}: {e}");
        }
        let mut out = merged?;
        out.version = installed.pack_version;
        out.blocked_files = installed.blocked_files;
        out.backup_id = backup_id;
        out.world_backups = world_backups;
        Ok(out)
    }

    async fn merge_pack(&self, target: &str, staged: &str, blocked: &[BlockedFile], set: &mut BackupSet) -> Result<PackUpdateResult> {
        let (dst, src) = (self.paths.game_dir(target)?, self.paths.game_dir(staged)?);
        let (tdir, sdir) = (self.paths.instance_dir(target)?, self.paths.instance_dir(staged)?);
        let old: PackRecord = read_state(&tdir.join(RECORD)).await;
        let new: PackRecord = read_state(&sdir.join(RECORD)).await;
        let new_cf: ModsFile = read_state(&mods_json(&self.paths, staged)?).await;
        let new_mr: MrState = read_state(&state_path(&self.paths, staged)?).await;
        let mut cur_cf: ModsFile = read_state(&mods_json(&self.paths, target)?).await;
        let mut cur_mr: MrState = read_state(&state_path(&self.paths, target)?).await;
        let mut out = PackUpdateResult::default();

        // A mod the new version also ships is replaced by the pack's file, whatever its name.
        let waiting: Vec<u32> = blocked.iter().map(|b| b.project_id).collect();
        let mut keep_cf = Vec::new();
        for m in std::mem::take(&mut cur_cf.mods) {
            let next = new_cf.mods.iter().find(|n| n.project_id == m.project_id && n.folder == m.folder);
            match next {
                Some(n) if n.file_name != m.file_name && !waiting.contains(&m.project_id) => {
                    set.add_cf(&m).await?;
                    if remove_content(&dst, &m.folder, &m.file_name).await? {
                        out.updated += 1;
                    }
                }
                Some(_) => {}
                None => keep_cf.push(m),
            }
        }
        let mut keep_mr = Vec::new();
        for m in std::mem::take(&mut cur_mr.mods) {
            match new_mr.mods.iter().find(|n| n.project_id == m.project_id && n.folder == m.folder) {
                Some(n) if n.file_name != m.file_name => {
                    set.add_mr(&m).await?;
                    remove_content(&dst, &m.folder, &m.file_name).await?;
                }
                Some(_) => {}
                None => keep_mr.push(m),
            }
        }

        let existing_worlds: Vec<String> = crate::backups::list_worlds(&self.paths, target)?;
        for rel in walk_async(src.clone()).await? {
            let world = rel.strip_prefix("saves/").and_then(|r| r.split('/').next());
            if world.is_some_and(|w| existing_worlds.iter().any(|e| e == w)) {
                continue;
            }
            let (from, to) = (Paths::join_safe(&src, &rel)?, Paths::join_safe(&dst, &rel)?);
            if tokio::fs::metadata(&to).await.is_ok() {
                let current = sha1_file(&to).await?;
                if current == sha1_file(&from).await? {
                    continue;
                }
                let untouched = old.files.get(&rel) == Some(&current);
                if PLAYER_FILES.contains(&rel.as_str()) || !(is_content(&rel) || untouched) {
                    out.kept.push(rel);
                    continue;
                }
                out.updated += 1;
            } else {
                out.added += 1;
            }
            if let Some(parent) = to.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            tokio::fs::copy(&from, &to).await?;
        }

        // Files the pack no longer ships go away, unless the player changed them.
        for (rel, sha) in &old.files {
            if new.files.contains_key(rel) || PLAYER_FILES.contains(&rel.as_str()) || top(rel) == "saves" {
                continue;
            }
            let path = Paths::join_safe(&dst, rel)?;
            if tokio::fs::metadata(&path).await.is_err() {
                continue;
            }
            if &sha1_file(&path).await? != sha {
                out.kept.push(rel.clone());
                continue;
            }
            if let Some((folder, name)) = rel.split_once('/').filter(|_| is_content(rel)) {
                if waiting.iter().any(|p| keep_cf.iter().any(|m: &InstalledMod| m.project_id == *p && m.file_name == name)) {
                    continue;
                }
                if let Some(i) = keep_cf.iter().position(|m| m.folder == folder && m.file_name == name) {
                    set.add_cf(&keep_cf.remove(i)).await?;
                }
                if let Some(i) = keep_mr.iter().position(|m| m.folder == folder && m.file_name == name) {
                    set.add_mr(&keep_mr.remove(i)).await?;
                }
            }
            tokio::fs::remove_file(&path).await?;
            out.removed += 1;
        }

        {
            let _g = self.cf.inner.state_lock.lock().await;
            cur_cf.mods = keep_cf;
            for m in new_cf.mods {
                upsert(&mut cur_cf.mods, m);
            }
            cur_mr.mods = keep_mr;
            cur_mr.mods.extend(new_mr.mods);
            write_state(&mods_json(&self.paths, target)?, &cur_cf).await?;
            write_state(&state_path(&self.paths, target)?, &cur_mr).await?;
            write_state(&tdir.join(RECORD), &new).await?;
            let meta: Value = read_state(&sdir.join("modpack.json")).await;
            write_state(&tdir.join("modpack.json"), &meta).await?;
        }
        self.add_pending(target, blocked).await?;

        let fresh = instance::get(&self.paths, staged).await?;
        let mut inst = instance::get(&self.paths, target).await?;
        inst.mc_version = fresh.mc_version;
        inst.loader = fresh.loader;
        inst.loader_version = fresh.loader_version;
        inst.loader_version_id = fresh.loader_version_id;
        instance::save(&self.paths, &inst).await?;
        Ok(out)
    }
}

/// Deletes one tracked content file; false when there was nothing to delete.
async fn remove_content(game: &Path, folder: &str, file_name: &str) -> Result<bool> {
    if !valid_folder(folder) || safe_file_name(file_name).is_err() {
        return Ok(false);
    }
    match tokio::fs::remove_file(game.join(folder).join(file_name)).await {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(dir: &Path, rel: &str, body: &str) {
        let p = dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }

    fn entry(file: u32, name: &str, project: u32) -> String {
        format!(r#"{{"project_id":{project},"file_id":{file},"file_name":"{name}","project_name":"p{project}","auto_dependency":false,"folder":"mods"}}"#)
    }

    #[tokio::test]
    async fn an_update_keeps_worlds_settings_and_the_players_own_mods() {
        let root = std::env::temp_dir().join(format!("ll-packup-{}", crate::util::now_ms()));
        let core = LauncherCore::new(Some(root.clone())).await.unwrap();
        let old = core.create_instance("Pack", "1.20.1", Loader::Forge, Some(4096)).await.unwrap();
        let game = core.paths().game_dir(&old.id).unwrap();
        let idir = core.paths().instance_dir(&old.id).unwrap();
        for (rel, body) in [("mods/a-1.jar", "a1"), ("mods/gone.jar", "g"), ("config/same.toml", "v1"), ("config/edited.toml", "v1"), ("options.txt", "pack")] {
            put(&game, rel, body);
        }
        std::fs::write(idir.join("mods.json"), format!(r#"{{"mods":[{},{}]}}"#, entry(1, "a-1.jar", 1), entry(1, "gone.jar", 2))).unwrap();
        core.record_pack_files(&old.id).await.unwrap();
        // The player plays, tweaks a config and adds a mod of their own.
        put(&game, "config/edited.toml", "mine");
        put(&game, "options.txt", "mine");
        put(&game, "mods/own.jar", "own");
        put(&game, "saves/World/level.dat", "my world");

        let new = core.create_instance("Pack", "1.21.1", Loader::NeoForge, Some(4096)).await.unwrap();
        let ngame = core.paths().game_dir(&new.id).unwrap();
        for (rel, body) in [("mods/a-2.jar", "a2"), ("config/same.toml", "v2"), ("config/edited.toml", "v2"), ("config/new.toml", "n"), ("options.txt", "pack2"), ("saves/World/level.dat", "pack world")] {
            put(&ngame, rel, body);
        }
        std::fs::write(core.paths().instance_dir(&new.id).unwrap().join("mods.json"), format!(r#"{{"mods":[{}]}}"#, entry(2, "a-2.jar", 1))).unwrap();
        core.record_pack_files(&new.id).await.unwrap();

        let mut set = BackupSet::new(core.paths(), &old.id, REASON_UPDATE).unwrap();
        let out = core.merge_pack(&old.id, &new.id, &[], &mut set).await.unwrap();
        assert!(core.commit_backup(&old.id, set).await.is_some(), "replaced mods are saved");
        let read = |rel: &str| std::fs::read_to_string(game.join(rel)).unwrap();
        assert!(!game.join("mods/a-1.jar").exists() && !game.join("mods/gone.jar").exists());
        assert_eq!(read("mods/a-2.jar"), "a2");
        assert_eq!(read("mods/own.jar"), "own");
        assert_eq!(read("config/same.toml"), "v2");
        assert_eq!(read("config/edited.toml"), "mine");
        assert_eq!(read("config/new.toml"), "n");
        assert_eq!(read("options.txt"), "mine");
        assert_eq!(read("saves/World/level.dat"), "my world");
        assert!(out.kept.contains(&"config/edited.toml".to_string()));
        assert_eq!(core.cf_list_installed_mods(&old.id).await.unwrap().iter().map(|m| m.file_id).collect::<Vec<_>>(), vec![2]);
        assert_eq!(core.get_instance(&old.id).await.unwrap().mc_version, "1.21.1");
        let _ = std::fs::remove_dir_all(root);
    }
}
