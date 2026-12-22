use std::collections::HashMap;
use std::path::Path;

use serde::Deserialize;

use crate::download::{DownloadTask, Downloader, ProgressTx, Tracker};
use crate::error::{Error, Result};
use crate::manifest::AssetIndexRef;
use crate::paths::Paths;

const RESOURCES_URL: &str = "https://resources.download.minecraft.net";

#[derive(Debug, Deserialize)]
struct AssetIndex {
    objects: HashMap<String, AssetObject>,
    #[serde(default)]
    map_to_resources: bool,
    #[serde(default, rename = "virtual")]
    is_virtual: bool,
}

#[derive(Debug, Deserialize)]
struct AssetObject {
    hash: String,
    size: u64,
}

/// Download the asset index and every object (deduplicated by hash).
/// Legacy indexes (`virtual` / `map_to_resources`) are also materialised by name.
pub async fn ensure_assets(
    dl: &Downloader,
    paths: &Paths,
    index_ref: &AssetIndexRef,
    game_dir: &Path,
    tx: Option<ProgressTx>,
) -> Result<()> {
    let index_path = Paths::join_safe(&paths.assets_indexes(), &format!("{}.json", index_ref.id))?;
    dl.download_file(&index_ref.url, &index_path, Some(&index_ref.sha1), Some(index_ref.size))
        .await?;
    let bytes = tokio::fs::read(&index_path).await?;
    let index: AssetIndex = serde_json::from_slice(&bytes)?;

    let objects = paths.assets_objects();
    let mut seen = std::collections::HashSet::new();
    let mut tasks = Vec::new();
    for obj in index.objects.values() {
        if obj.hash.len() < 2 || !obj.hash.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err(Error::Invalid(format!("bad asset hash: {}", obj.hash)));
        }
        if !seen.insert(obj.hash.clone()) {
            continue;
        }
        let prefix = &obj.hash[..2];
        tasks.push(DownloadTask {
            url: format!("{RESOURCES_URL}/{prefix}/{}", obj.hash),
            path: objects.join(prefix).join(&obj.hash),
            sha1: Some(obj.hash.clone()),
            size: Some(obj.size),
        });
    }
    dl.download_all(tasks, Tracker::new("assets", tx)).await?;

    if index.is_virtual || index.map_to_resources {
        let dest = if index.map_to_resources {
            game_dir.join("resources")
        } else {
            paths.assets_virtual(&index_ref.id)
        };
        let entries: Vec<(String, String)> = index
            .objects
            .iter()
            .map(|(name, o)| (name.clone(), o.hash.clone()))
            .collect();
        let objects = objects.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            for (name, hash) in entries {
                let target = Paths::join_safe(&dest, &name)?;
                if target.exists() {
                    continue;
                }
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                std::fs::copy(objects.join(&hash[..2]).join(&hash), &target)?;
            }
            Ok(())
        })
        .await
        .map_err(|e| Error::Task(e.to_string()))??;
    }
    Ok(())
}
