//! Mod updates: detect newer compatible files of tracked CurseForge projects, update them with a
//! backup of what is replaced, and roll a whole update back.

use super::*;
use futures::stream::{self, StreamExt};

const MAX_BACKUPS: usize = 10;

/// A newer compatible file for an installed mod / resource pack / shader.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModUpdate {
    pub project_id: u32,
    pub project_name: String,
    pub folder: String,
    pub current_file_id: u32,
    pub current_file_name: String,
    pub new_file_id: u32,
    pub new_file_name: String,
    pub new_display_name: String,
    pub new_release_type: ReleaseType,
    /// ISO-8601 upload date of the new file.
    pub new_date: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModUpdateOutcome {
    pub project_id: u32,
    pub project_name: String,
    pub updated: bool,
    /// Why it was not updated (blocked download, failed download, ...).
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModUpdateResult {
    pub outcomes: Vec<ModUpdateOutcome>,
    /// Backup set to pass to [`LauncherCore::cf_restore_mod_backup`]; absent when nothing changed.
    pub backup_id: Option<String>,
    pub blocked_files: Vec<BlockedFile>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModBackupInfo {
    pub id: String,
    /// Unix milliseconds.
    pub created_ms: u64,
    pub mods: Vec<InstalledMod>,
}

#[derive(Default, Serialize, Deserialize)]
struct BackupManifest {
    created_ms: u64,
    #[serde(default)]
    mods: Vec<InstalledMod>,
    /// What replaced them, so a restore can remove the new jar.
    #[serde(default)]
    replaced_by: Vec<InstalledMod>,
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

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl LauncherCore {
    /// Looks up, for every tracked file, the best compatible file today and reports those that are
    /// newer than the installed one. Network only; nothing is modified.
    pub async fn cf_check_mod_updates(&self, instance_id: &str) -> Result<Vec<ModUpdate>> {
        let inst = instance::get(&self.paths, instance_id).await?;
        let tracked: ModsFile = read_state(&mods_json(&self.paths, instance_id)?).await;
        if tracked.mods.is_empty() {
            return Ok(vec![]);
        }
        let ids: Vec<u32> = tracked.mods.iter().map(|m| m.file_id).collect();
        let current: HashMap<u32, CfFile> = self.cf.get_files(&ids).await?.into_iter().map(|f| (f.id, f)).collect();

        let cf = &self.cf;
        let mc = inst.mc_version.as_str();
        let mut found: Vec<Option<ModUpdate>> = stream::iter(tracked.mods.iter().cloned())
            .map(|m| {
                let cur = current.get(&m.file_id).cloned();
                async move {
                    let loader = if m.folder == "mods" { inst.loader } else { Loader::Vanilla };
                    if m.folder == "mods" && loader == Loader::Vanilla {
                        return Ok(None);
                    }
                    let Some(best) = cf.compatible_file(m.project_id, mc, loader).await? else {
                        return Ok::<_, Error>(None);
                    };
                    if best.id == m.file_id || best.file_name.is_empty() || safe_file_name(&best.file_name).is_err() {
                        return Ok(None);
                    }
                    // Only genuinely newer uploads; a removed current file counts as outdated.
                    let newer = cur.as_ref().is_none_or(|c| best.date > c.date);
                    if !newer {
                        return Ok(None);
                    }
                    Ok(Some(ModUpdate {
                        project_id: m.project_id,
                        project_name: m.project_name.clone(),
                        folder: m.folder.clone(),
                        current_file_id: m.file_id,
                        current_file_name: m.file_name.clone(),
                        new_file_id: best.id,
                        new_file_name: best.file_name.clone(),
                        new_display_name: best.display_name.clone(),
                        new_release_type: best.release_type,
                        new_date: best.date.clone(),
                    }))
                }
            })
            .buffer_unordered(4)
            .map(|r: Result<Option<ModUpdate>>| match r {
                Ok(v) => v,
                Err(e) => {
                    tracing::warn!("update check failed for one project: {e}");
                    None
                }
            })
            .collect()
            .await;
        let mut out: Vec<ModUpdate> = found.drain(..).flatten().collect();
        out.sort_by_key(|u| u.project_name.to_lowercase());
        Ok(out)
    }

    /// Updates `project_ids` (all outdated ones when `None`). Every replaced file is copied to a backup
    /// set first. Progress stages: `update` (message "i/n name") plus the usual download stages.
    pub async fn cf_update_mods(
        &self,
        instance_id: &str,
        project_ids: Option<Vec<u32>>,
        tx: Option<ProgressTx>,
    ) -> Result<ModUpdateResult> {
        let mut updates = self.cf_check_mod_updates(instance_id).await?;
        if let Some(want) = &project_ids {
            updates.retain(|u| want.contains(&u.project_id));
        }
        if updates.is_empty() {
            return Ok(ModUpdateResult { outcomes: vec![], backup_id: None, blocked_files: vec![] });
        }
        let game_dir = self.paths.game_dir(instance_id)?;
        let backup_id = now_ms().to_string();
        let bdir = backup_dir(&self.paths, instance_id, &backup_id)?;
        let before: ModsFile = read_state(&mods_json(&self.paths, instance_id)?).await;

        let mut outcomes = Vec::new();
        let mut blocked_all: Vec<BlockedFile> = Vec::new();
        let mut saved: Vec<InstalledMod> = Vec::new();
        let total = updates.len();
        for (i, u) in updates.iter().enumerate() {
            send_stage(&tx, "update", format!("{}/{} {}", i + 1, total, u.project_name));
            let old = before.mods.iter().find(|m| m.project_id == u.project_id && m.folder == u.folder).cloned();
            let Some(old) = old.filter(|o| valid_folder(&o.folder) && safe_file_name(&o.file_name).is_ok()) else {
                outcomes.push(ModUpdateOutcome { project_id: u.project_id, project_name: u.project_name.clone(), updated: false, reason: Some("not tracked".into()) });
                continue;
            };
            // Copy the old file aside before anything can replace it.
            let src = game_dir.join(&old.folder).join(&old.file_name);
            let dst_dir = bdir.join(&old.folder);
            let had_file = tokio::fs::metadata(&src).await.is_ok();
            if had_file {
                tokio::fs::create_dir_all(&dst_dir).await?;
                tokio::fs::copy(&src, dst_dir.join(&old.file_name)).await?;
            }
            match self.cf_install_mod(instance_id, u.project_id, Some(u.new_file_id), tx.clone()).await {
                Ok(r) => {
                    let ok = r.installed.iter().any(|m| m.project_id == u.project_id && m.file_id == u.new_file_id);
                    if ok {
                        saved.push(old);
                    } else if had_file {
                        let _ = tokio::fs::remove_file(dst_dir.join(&old.file_name)).await;
                    }
                    let reason = if ok {
                        None
                    } else if let Some(f) = r.failed_files.iter().find(|f| f.project_id == u.project_id) {
                        Some(f.reason.clone())
                    } else if !r.blocked_files.is_empty() {
                        Some("download blocked by the author: get it manually from CurseForge".into())
                    } else {
                        Some("not installed".into())
                    };
                    blocked_all.extend(r.blocked_files);
                    outcomes.push(ModUpdateOutcome { project_id: u.project_id, project_name: u.project_name.clone(), updated: ok, reason });
                }
                Err(e) => {
                    if had_file {
                        let _ = tokio::fs::remove_file(dst_dir.join(&old.file_name)).await;
                    }
                    outcomes.push(ModUpdateOutcome { project_id: u.project_id, project_name: u.project_name.clone(), updated: false, reason: Some(e.to_string()) });
                }
            }
        }

        let backup_id = if saved.is_empty() {
            let _ = tokio::fs::remove_dir_all(&bdir).await;
            None
        } else {
            let after: ModsFile = read_state(&mods_json(&self.paths, instance_id)?).await;
            let replaced_by: Vec<InstalledMod> = saved
                .iter()
                .filter_map(|o| after.mods.iter().find(|m| m.project_id == o.project_id && m.folder == o.folder).cloned())
                .collect();
            tokio::fs::create_dir_all(&bdir).await?;
            write_state(&bdir.join("backup.json"), &BackupManifest { created_ms: now_ms(), mods: saved, replaced_by }).await?;
            self.prune_backups(instance_id).await;
            Some(backup_id)
        };
        Ok(ModUpdateResult { outcomes, backup_id, blocked_files: blocked_all })
    }

    async fn prune_backups(&self, instance_id: &str) {
        let Ok(list) = self.cf_list_mod_backups(instance_id).await else { return };
        for b in list.into_iter().skip(MAX_BACKUPS) {
            if let Ok(d) = backup_dir(&self.paths, instance_id, &b.id) {
                let _ = tokio::fs::remove_dir_all(d).await;
            }
        }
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
            let m: BackupManifest = read_state(&e.path().join("backup.json")).await;
            if m.mods.is_empty() {
                continue;
            }
            out.push(ModBackupInfo { id, created_ms: m.created_ms, mods: m.mods });
        }
        out.sort_by(|a, b| b.created_ms.cmp(&a.created_ms));
        Ok(out)
    }

    /// Puts the files of a backup set back and makes them the tracked versions again.
    pub async fn cf_restore_mod_backup(&self, instance_id: &str, backup_id: &str) -> Result<Vec<InstalledMod>> {
        instance::get(&self.paths, instance_id).await?;
        let bdir = backup_dir(&self.paths, instance_id, backup_id)?;
        let manifest: BackupManifest = read_state(&bdir.join("backup.json")).await;
        if manifest.mods.is_empty() {
            return Err(Error::NotFound(format!("backup {backup_id}")));
        }
        let game_dir = self.paths.game_dir(instance_id)?;
        let _g = self.cf.inner.state_lock.lock().await;
        let mpath = mods_json(&self.paths, instance_id)?;
        let mut state: ModsFile = read_state(&mpath).await;
        let mut restored = Vec::new();
        for old in manifest.mods {
            if !valid_folder(&old.folder) || safe_file_name(&old.file_name).is_err() {
                continue;
            }
            let src = bdir.join(&old.folder).join(&old.file_name);
            if tokio::fs::metadata(&src).await.is_err() {
                continue;
            }
            // The jar that replaced it goes away (unless it has the same name and is overwritten below).
            if let Some(cur) = state.mods.iter().find(|m| m.project_id == old.project_id && m.folder == old.folder) {
                if cur.file_name != old.file_name && safe_file_name(&cur.file_name).is_ok() {
                    let _ = tokio::fs::remove_file(game_dir.join(&cur.folder).join(&cur.file_name)).await;
                }
            }
            let dest_dir = game_dir.join(&old.folder);
            tokio::fs::create_dir_all(&dest_dir).await?;
            tokio::fs::copy(&src, dest_dir.join(&old.file_name)).await?;
            upsert(&mut state.mods, old.clone());
            restored.push(old);
        }
        write_state(&mpath, &state).await?;
        let _ = tokio::fs::remove_dir_all(&bdir).await;
        Ok(restored)
    }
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
}
