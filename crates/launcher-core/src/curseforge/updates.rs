//! Mod updates: detect newer compatible files of tracked CurseForge projects, update them with a
//! backup of what is replaced, and roll a whole update back.

use super::*;
use futures::stream::{self, StreamExt};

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
        self.require_java_instance(instance_id, "mods").await?;
        let mut updates = self.cf_check_mod_updates(instance_id).await?;
        if let Some(want) = &project_ids {
            updates.retain(|u| want.contains(&u.project_id));
        }
        if updates.is_empty() {
            return Ok(ModUpdateResult { outcomes: vec![], backup_id: None, blocked_files: vec![] });
        }
        let before: ModsFile = read_state(&mods_json(&self.paths, instance_id)?).await;
        let mut set = modbackup::BackupSet::new(&self.paths, instance_id, modbackup::REASON_UPDATE)?;

        let mut outcomes = Vec::new();
        let mut blocked_all: Vec<BlockedFile> = Vec::new();
        let total = updates.len();
        for (i, u) in updates.iter().enumerate() {
            // Cancelling keeps the mods already updated (and their backup) and skips the rest.
            if self.control.ready().await.is_err() {
                break;
            }
            send_stage(&tx, "update", format!("{}/{} {}", i + 1, total, u.project_name));
            let outcome = |updated, reason| ModUpdateOutcome { project_id: u.project_id, project_name: u.project_name.clone(), updated, reason };
            if !before.mods.iter().any(|m| m.project_id == u.project_id && m.folder == u.folder) {
                outcomes.push(outcome(false, Some("not tracked".into())));
                continue;
            }
            match self.cf_install_mod_into(instance_id, u.project_id, Some(u.new_file_id), true, tx.clone(), &mut set).await {
                Ok(r) => {
                    let ok = r.installed.iter().any(|m| m.project_id == u.project_id && m.file_id == u.new_file_id);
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
                    outcomes.push(outcome(ok, reason));
                }
                Err(Error::Cancelled) => break,
                Err(e) => outcomes.push(outcome(false, Some(e.to_string()))),
            }
        }
        let backup_id = self.commit_backup(instance_id, set).await;
        // Reported as cancelled (after keeping the backup) so nothing else is chained onto it.
        self.control.check()?;
        Ok(ModUpdateResult { outcomes, backup_id, blocked_files: blocked_all })
    }
}
