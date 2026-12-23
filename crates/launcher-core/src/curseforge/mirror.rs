//! The same file, published by its author on Modrinth, found by its SHA-1.
//!
//! This is how a file CurseForge will not hand to third-party launchers (or one whose
//! CDN keeps failing) can still be installed: it comes from Modrinth's own API, never
//! from a CurseForge address built by hand.

use std::collections::HashMap;
use std::path::PathBuf;

use serde_json::{json, Value};

use super::{safe_file_name, valid_folder, InstalledMod, Placed, MRPACK_HOSTS};
use crate::download::{DownloadTask, Tracker};
use crate::error::Error;
use crate::LauncherCore;

const BATCH: usize = 200;
const ATTEMPTS: u32 = 3;

impl LauncherCore {
    /// Version of each known hash. Best effort: no answer means "not on Modrinth".
    pub(crate) async fn mr_versions_by_sha1(&self, hashes: &[String]) -> HashMap<String, Value> {
        let url = format!("{}/version_files", self.modrinth_base);
        let mut out = HashMap::new();
        for chunk in hashes.chunks(BATCH) {
            for attempt in 0..ATTEMPTS {
                let sent = self
                    .downloader
                    .client()
                    .post(&url)
                    .json(&json!({ "hashes": chunk, "algorithm": "sha1" }))
                    .send()
                    .await
                    .and_then(|r| r.error_for_status());
                let answer = match sent {
                    Ok(r) => r.json::<HashMap<String, Value>>().await,
                    Err(e) => Err(e),
                };
                match answer {
                    Ok(found) => {
                        out.extend(found);
                        break;
                    }
                    Err(e) => {
                        tracing::warn!("Modrinth hash lookup failed ({e}), attempt {attempt}");
                        if e.status().is_some_and(|s| s.is_client_error() && s.as_u16() != 429) {
                            break;
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(500 << attempt)).await;
                    }
                }
            }
        }
        out
    }

    /// Download address on Modrinth of the file with this hash.
    fn mirror_url(&self, found: &HashMap<String, Value>, sha1: &str) -> Option<String> {
        let files = found.get(sha1)?["files"].as_array()?;
        let file = files.iter().find(|f| f["hashes"]["sha1"].as_str() == Some(sha1))?;
        let url = file["url"].as_str()?;
        self.cf.check_cdn(url, MRPACK_HOSTS).ok()?;
        Some(url.to_string())
    }

    /// Retries failed downloads from Modrinth; returns what still failed.
    pub(super) async fn mirror_failures(&self, failures: Vec<(DownloadTask, Error)>) -> Vec<(DownloadTask, Error)> {
        let hashes: Vec<String> = failures.iter().filter_map(|(t, _)| t.sha1.clone()).collect();
        if hashes.is_empty() {
            return failures;
        }
        let found = self.mr_versions_by_sha1(&hashes).await;
        let mut left = Vec::new();
        let mut retry = Vec::new();
        for (t, e) in failures {
            match t.sha1.as_deref().and_then(|s| self.mirror_url(&found, s)) {
                Some(url) if url != t.url => retry.push(DownloadTask { url, ..t }),
                _ => left.push((t, e)),
            }
        }
        if !retry.is_empty() {
            left.extend(self.downloader.download_all_lenient(retry, Tracker::new("mods", None)).await);
        }
        left
    }

    /// Installs the author-blocked files that Modrinth also has. The rest stay blocked
    /// and are downloaded by hand.
    pub(super) async fn mirror_blocked(&self, game_dir: &std::path::Path, out: &mut Placed, accepted: &mut Vec<(PathBuf, InstalledMod)>) {
        let hashes: Vec<String> = out.blocked.iter().filter_map(|b| b.sha1.clone()).collect();
        if hashes.is_empty() {
            return;
        }
        let found = self.mr_versions_by_sha1(&hashes).await;
        for b in std::mem::take(&mut out.blocked) {
            let usable = valid_folder(&b.folder) && safe_file_name(&b.file_name).is_ok();
            let url = b.sha1.as_deref().and_then(|s| self.mirror_url(&found, s)).filter(|_| usable);
            let Some(url) = url else {
                out.blocked.push(b);
                continue;
            };
            let path = game_dir.join(&b.folder).join(&b.file_name);
            if let Err(e) = self.downloader.download_file(&url, &path, b.sha1.as_deref(), None).await {
                tracing::warn!("Modrinth copy of {} failed: {e}", b.file_name);
                out.blocked.push(b);
                continue;
            }
            accepted.push((
                path,
                InstalledMod {
                    project_id: b.project_id,
                    file_id: b.file_id,
                    file_name: b.file_name,
                    project_name: b.name,
                    auto_dependency: false,
                    folder: b.folder,
                    sha1: b.sha1,
                },
            ));
        }
    }

    /// A failed pack install removes its half-built instance but keeps the files that
    /// downloaded well, so the next attempt only fetches what is missing.
    pub(crate) async fn discard_failed_install(&self, instance_id: &str) {
        if let (Some(resume), Ok(game)) = (self.downloader.resume_dir(), self.paths.game_dir(instance_id)) {
            if tokio::fs::create_dir_all(resume).await.is_ok() {
                for folder in ["mods", "resourcepacks", "shaderpacks"] {
                    let Ok(mut rd) = tokio::fs::read_dir(game.join(folder)).await else { continue };
                    while let Ok(Some(entry)) = rd.next_entry().await {
                        let path = entry.path();
                        if path.extension().is_some_and(|x| x == "part") {
                            continue;
                        }
                        if let Ok(sha) = crate::download::sha1_file(&path).await {
                            let _ = tokio::fs::rename(&path, resume.join(sha)).await;
                        }
                    }
                }
            }
        }
        if let Err(e) = crate::instance::delete(&self.paths, instance_id).await {
            tracing::warn!("could not remove the unfinished instance {instance_id}: {e}");
        }
    }
}
