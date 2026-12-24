//! Copies of mods taken right before they are replaced or removed, so either can be undone.
//! One set covers one action (an update run, a removal) and holds CurseForge and Modrinth files.

use super::*;

const MAX_BACKUPS: usize = 30;

/// Why a set exists.
pub(super) const REASON_UPDATE: &str = "update";
pub(super) const REASON_REMOVE: &str = "remove";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModBackupInfo {
    pub id: String,
    /// Unix milliseconds.
    pub created_ms: u64,
    /// `update` or `remove`.
    pub reason: String,
    /// Display names of the saved mods.
    pub names: Vec<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Manifest {
    created_ms: u64,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    mods: Vec<InstalledMod>,
    #[serde(default)]
    modrinth: Vec<MrInstalled>,
}

fn backups_dir(paths: &Paths, instance_id: &str) -> Result<PathBuf> {
    Ok(paths.instance_dir(instance_id)?.join("mod_backups"))
}

/// Backup ids are the decimal creation time; anything else is not ours.
fn backup_dir(paths: &Paths, instance_id: &str, backup_id: &str) -> Result<PathBuf> {
    if backup_id.is_empty() || backup_id.len() > 20 || !backup_id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Error::Invalid(format!("bad backup id: {backup_id}")));
    }
    Ok(backups_dir(paths, instance_id)?.join(backup_id))
}

/// A set being built. The manifest is rewritten after every file, so a crash mid-way still
/// leaves a set that can be restored.
pub(super) struct BackupSet {
    id: String,
    dir: PathBuf,
    game: PathBuf,
    manifest: Manifest,
}

impl BackupSet {
    pub(super) fn new(paths: &Paths, instance_id: &str, reason: &str) -> Result<Self> {
        let mut ms = crate::util::now_ms();
        while backup_dir(paths, instance_id, &ms.to_string())?.exists() {
            ms += 1;
        }
        Ok(Self {
            id: ms.to_string(),
            dir: backup_dir(paths, instance_id, &ms.to_string())?,
            game: paths.game_dir(instance_id)?,
            manifest: Manifest { created_ms: ms, reason: reason.into(), ..Default::default() },
        })
    }

    async fn copy_in(&self, folder: &str, file_name: &str) -> Result<bool> {
        if !valid_folder(folder) || safe_file_name(file_name).is_err() {
            return Ok(false);
        }
        let src = self.game.join(folder).join(file_name);
        if tokio::fs::metadata(&src).await.is_err() {
            return Ok(false);
        }
        let dir = self.dir.join(folder);
        tokio::fs::create_dir_all(&dir).await?;
        tokio::fs::copy(&src, dir.join(file_name)).await?;
        Ok(true)
    }

    /// Puts a saved copy back where it was (used when the replacement did not happen).
    async fn copy_out(&self, folder: &str, file_name: &str) {
        let src = self.dir.join(folder).join(file_name);
        if let Err(e) = tokio::fs::copy(&src, self.game.join(folder).join(file_name)).await {
            tracing::warn!("could not put {file_name} back: {e}");
        }
        let _ = tokio::fs::remove_file(src).await;
    }

    async fn save(&self) -> Result<()> {
        write_state(&self.dir.join("backup.json"), &self.manifest).await
    }

    pub(super) async fn add_cf(&mut self, m: &InstalledMod) -> Result<()> {
        if self.copy_in(&m.folder, &m.file_name).await? {
            self.manifest.mods.push(m.clone());
            self.save().await?;
        }
        Ok(())
    }

    pub(super) async fn add_mr(&mut self, m: &MrInstalled) -> Result<()> {
        if self.copy_in(&m.folder, &m.file_name).await? {
            self.manifest.modrinth.push(m.clone());
            self.save().await?;
        }
        Ok(())
    }

    pub(super) async fn revert_cf(&mut self, m: &InstalledMod) {
        if let Some(i) = self.manifest.mods.iter().position(|x| x.project_id == m.project_id && x.folder == m.folder) {
            let old = self.manifest.mods.remove(i);
            self.copy_out(&old.folder, &old.file_name).await;
        }
    }

    pub(super) async fn revert_mr(&mut self, m: &MrInstalled) {
        if let Some(i) = self.manifest.modrinth.iter().position(|x| x.project_id == m.project_id && x.folder == m.folder) {
            let old = self.manifest.modrinth.remove(i);
            self.copy_out(&old.folder, &old.file_name).await;
        }
    }
}

impl LauncherCore {
    /// Keeps the set if it holds anything and returns its id.
    pub(super) async fn commit_backup(&self, instance_id: &str, set: BackupSet) -> Option<String> {
        if set.manifest.mods.is_empty() && set.manifest.modrinth.is_empty() {
            let _ = tokio::fs::remove_dir_all(&set.dir).await;
            return None;
        }
        if let Err(e) = set.save().await {
            tracing::warn!("could not record the mod backup: {e}");
            return None;
        }
        if let Ok(list) = self.cf_list_mod_backups(instance_id).await {
            for b in list.into_iter().skip(MAX_BACKUPS) {
                if let Ok(d) = backup_dir(&self.paths, instance_id, &b.id) {
                    let _ = tokio::fs::remove_dir_all(d).await;
                }
            }
        }
        Some(set.id)
    }

    /// Backup sets, newest first.
    pub async fn cf_list_mod_backups(&self, instance_id: &str) -> Result<Vec<ModBackupInfo>> {
        instance::get(&self.paths, instance_id).await?;
        let dir = backups_dir(&self.paths, instance_id)?;
        let mut out = Vec::new();
        let Ok(mut rd) = tokio::fs::read_dir(&dir).await else { return Ok(out) };
        while let Some(e) = rd.next_entry().await? {
            let id = e.file_name().to_string_lossy().to_string();
            if backup_dir(&self.paths, instance_id, &id).is_err() {
                continue;
            }
            let m: Manifest = read_state(&e.path().join("backup.json")).await;
            let names: Vec<String> = m.mods.iter().map(|x| x.project_name.clone()).chain(m.modrinth.iter().map(|x| x.name.clone())).collect();
            if names.is_empty() {
                continue;
            }
            let reason = if m.reason.is_empty() { REASON_UPDATE.to_string() } else { m.reason };
            out.push(ModBackupInfo { id, created_ms: m.created_ms, reason, names });
        }
        out.sort_by(|a, b| b.created_ms.cmp(&a.created_ms).then(b.id.cmp(&a.id)));
        Ok(out)
    }

    /// Puts the files of a backup set back and makes them the tracked versions again.
    /// Returns how many files came back.
    pub async fn cf_restore_mod_backup(&self, instance_id: &str, backup_id: &str) -> Result<u32> {
        self.require_java_instance(instance_id, "mods").await?;
        instance::get(&self.paths, instance_id).await?;
        let bdir = backup_dir(&self.paths, instance_id, backup_id)?;
        let manifest: Manifest = read_state(&bdir.join("backup.json")).await;
        if manifest.mods.is_empty() && manifest.modrinth.is_empty() {
            return Err(Error::NotFound(format!("backup {backup_id}")));
        }
        let game = self.paths.game_dir(instance_id)?;
        let _g = self.cf.inner.state_lock.lock().await;
        let mut restored = 0;
        let cf_path = mods_json(&self.paths, instance_id)?;
        let mut cf: ModsFile = read_state(&cf_path).await;
        for old in manifest.mods {
            let current = cf.mods.iter().find(|m| m.project_id == old.project_id && m.folder == old.folder);
            if put_back(&bdir, &game, &old.folder, &old.file_name, current.map(|m| m.file_name.as_str())).await? {
                upsert(&mut cf.mods, old);
                restored += 1;
            }
        }
        write_state(&cf_path, &cf).await?;
        let mr_path = modrinth::state_path(&self.paths, instance_id)?;
        let mut mr: modrinth::MrState = read_state(&mr_path).await;
        for old in manifest.modrinth {
            let current = mr.mods.iter().find(|m| m.project_id == old.project_id && m.folder == old.folder);
            if put_back(&bdir, &game, &old.folder, &old.file_name, current.map(|m| m.file_name.as_str())).await? {
                mr.mods.retain(|m| !(m.project_id == old.project_id && m.folder == old.folder));
                mr.mods.push(old);
                restored += 1;
            }
        }
        write_state(&mr_path, &mr).await?;
        let _ = tokio::fs::remove_dir_all(&bdir).await;
        Ok(restored)
    }
}

/// Copies one saved file back. The file that replaced it goes away, unless it has the same name
/// and is simply overwritten.
async fn put_back(bdir: &Path, game: &Path, folder: &str, file_name: &str, current: Option<&str>) -> Result<bool> {
    if !valid_folder(folder) || safe_file_name(file_name).is_err() {
        return Ok(false);
    }
    let src = bdir.join(folder).join(file_name);
    if tokio::fs::metadata(&src).await.is_err() {
        return Ok(false);
    }
    if let Some(cur) = current.filter(|c| *c != file_name && safe_file_name(c).is_ok()) {
        let _ = tokio::fs::remove_file(game.join(folder).join(cur)).await;
    }
    let dest = game.join(folder);
    tokio::fs::create_dir_all(&dest).await?;
    tokio::fs::copy(&src, dest.join(file_name)).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_ids_must_be_digits() {
        let p = Paths::new(std::env::temp_dir().join("litoral-upd-test"));
        assert!(backup_dir(&p, "abc", "1700000000000").is_ok());
        assert!(backup_dir(&p, "abc", "../x").is_err());
        assert!(backup_dir(&p, "abc", "").is_err());
        assert!(backup_dir(&p, "abc", "12a").is_err());
    }

    #[tokio::test]
    async fn removing_a_mod_from_either_catalog_can_be_undone() {
        let dir = std::env::temp_dir().join(format!("ll-modbk-{}", crate::util::now_ms()));
        let core = LauncherCore::new(Some(dir.clone())).await.unwrap();
        let inst = core.create_instance("t", "1.21.1", Loader::Fabric, Some(4096)).await.unwrap();
        let idir = core.paths().instance_dir(&inst.id).unwrap();
        let mods = core.paths().game_dir(&inst.id).unwrap().join("mods");
        std::fs::create_dir_all(&mods).unwrap();
        std::fs::write(mods.join("a.jar"), b"A").unwrap();
        std::fs::write(mods.join("b.jar"), b"B").unwrap();
        std::fs::write(idir.join("mods.json"), br#"{"mods":[{"project_id":7,"file_id":1,"file_name":"a.jar","project_name":"Alpha","auto_dependency":false,"folder":"mods"}]}"#).unwrap();
        std::fs::write(idir.join("modrinth.json"), br#"{"mods":[{"project_id":"BBBB","version_id":"v","name":"Beta","file_name":"b.jar","folder":"mods"}]}"#).unwrap();
        core.cf_remove_mod(&inst.id, 7).await.unwrap();
        core.mr_remove(&inst.id, "BBBB").await.unwrap();
        assert!(!mods.join("a.jar").exists() && !mods.join("b.jar").exists());
        let list = core.cf_list_mod_backups(&inst.id).await.unwrap();
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|b| b.reason == REASON_REMOVE));
        for b in list {
            assert_eq!(core.cf_restore_mod_backup(&inst.id, &b.id).await.unwrap(), 1);
        }
        assert_eq!(std::fs::read(mods.join("a.jar")).unwrap(), b"A");
        assert_eq!(std::fs::read(mods.join("b.jar")).unwrap(), b"B");
        assert_eq!(core.cf_list_installed_mods(&inst.id).await.unwrap().len(), 1);
        assert_eq!(core.mr_list_installed(&inst.id).await.unwrap().len(), 1);
        assert!(core.cf_list_mod_backups(&inst.id).await.unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }
}
