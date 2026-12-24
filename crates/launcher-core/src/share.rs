//! Sharing an instance with a friend as a recipe: Minecraft version, loader and the exact files from
//! CurseForge / Modrinth. The friend's launcher downloads everything from those sources, so what travels
//! through the chat is a few KB, never a modpack.

use serde::{Deserialize, Serialize};

use crate::curseforge::CfKind;
use crate::error::{Error, Result};
use crate::download::ProgressTx;
use crate::{Loader, LauncherCore};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedMod {
    /// `curseforge` or `modrinth`.
    pub source: String,
    /// `mods`, `resourcepacks` or `shaders`.
    pub kind: String,
    pub id: String,
    pub file: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedInstance {
    pub name: String,
    pub mc_version: String,
    pub loader: String,
    #[serde(default)]
    pub loader_version: Option<String>,
    #[serde(default)]
    pub mods: Vec<SharedMod>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecipeBuild {
    pub recipe: SharedInstance,
    /// `.jar` files in `mods/` that did not come from a catalog (they cannot be shared this way).
    pub untracked: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecipeInstall {
    pub instance_id: String,
    pub installed: u32,
    pub failed: Vec<String>,
}

fn kind_of_folder(folder: &str) -> &'static str {
    match folder {
        "resourcepacks" => "resourcepacks",
        "shaderpacks" => "shaders",
        _ => "mods",
    }
}

fn parse_loader(s: &str) -> Result<Loader> {
    match s {
        "vanilla" => Ok(Loader::Vanilla),
        "fabric" => Ok(Loader::Fabric),
        "forge" => Ok(Loader::Forge),
        "neoforge" => Ok(Loader::NeoForge),
        "quilt" => Ok(Loader::Quilt),
        o => Err(Error::Invalid(format!("unknown loader: {o}"))),
    }
}

impl LauncherCore {
    pub async fn share_build(&self, instance_id: &str) -> Result<RecipeBuild> {
        let inst = self.get_instance(instance_id).await?;
        let cf = self.cf_list_installed_mods(instance_id).await?;
        let mr = self.mr_list_installed(instance_id).await?;
        let mut mods: Vec<SharedMod> = cf
            .iter()
            .map(|m| SharedMod { source: "curseforge".into(), kind: kind_of_folder(&m.folder).into(), id: m.project_id.to_string(), file: m.file_id.to_string(), name: m.project_name.clone() })
            .chain(mr.iter().map(|m| SharedMod { source: "modrinth".into(), kind: kind_of_folder(&m.folder).into(), id: m.project_id.clone(), file: m.version_id.clone(), name: m.name.clone() }))
            .collect();
        mods.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
        let tracked_jars = cf.iter().chain(std::iter::empty()).filter(|m| m.folder == "mods").count() + mr.iter().filter(|m| m.folder == "mods").count();
        let untracked = (inst.mod_count as usize).saturating_sub(tracked_jars) as u32;
        Ok(RecipeBuild {
            recipe: SharedInstance { name: inst.name.clone(), mc_version: inst.mc_version.clone(), loader: inst.loader.to_string().to_ascii_lowercase(), loader_version: inst.loader_version.clone(), mods },
            untracked,
        })
    }

    /// Creates a new instance from a friend's recipe. Files that fail to download are listed, not fatal.
    pub async fn share_install(&self, recipe: &SharedInstance, tx: Option<ProgressTx>) -> Result<RecipeInstall> {
        let loader = parse_loader(&recipe.loader)?;
        let inst = self.create_instance_with(&recipe.name, &recipe.mc_version, loader, recipe.loader_version.clone().filter(|v| !v.is_empty()), None).await?;
        let total = recipe.mods.len();
        let (mut ok, mut failed) = (0u32, Vec::new());
        for (i, m) in recipe.mods.iter().enumerate() {
            if let Err(e) = self.control.ready().await {
                self.discard_failed_install(&inst.id).await;
                return Err(e);
            }
            if let Some(tx) = &tx {
                let _ = tx.send(crate::download::Progress { stage: "share".into(), message: Some(format!("{}/{} {}", i + 1, total, m.name)), ..Default::default() });
            }
            let kind: CfKind = m.kind.parse().unwrap_or(CfKind::Mods);
            let res = match m.source.as_str() {
                "curseforge" => match (m.id.parse::<u32>(), m.file.parse::<u32>()) {
                    (Ok(p), Ok(f)) => self.cf_install_mod(&inst.id, p, Some(f), None).await.map(|r| r.failed_files.is_empty() && r.blocked_files.is_empty()),
                    _ => Err(Error::Invalid("bad CurseForge ids".into())),
                },
                "modrinth" => self.mr_install(&inst.id, &m.id, Some(&m.file), kind, None).await.map(|r| r.failed_files.is_empty() && !r.installed.is_empty()),
                _ => Err(Error::Invalid("unknown source".into())),
            };
            match res {
                Ok(true) => ok += 1,
                Ok(false) => failed.push(format!("{} (blocked or failed download)", m.name)),
                Err(e) => failed.push(format!("{}: {e}", m.name)),
            }
        }
        if let Err(e) = self.control.check() {
            self.discard_failed_install(&inst.id).await;
            return Err(e);
        }
        Ok(RecipeInstall { instance_id: inst.id, installed: ok, failed })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn builds_a_recipe_from_tracked_files_and_counts_the_rest() {
        let dir = std::env::temp_dir().join(format!("ll-share-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let core = LauncherCore::new(Some(dir.clone())).await.unwrap();
        let inst = core.create_instance("Mi pack", "1.21.1", Loader::Fabric, Some(4096)).await.unwrap();
        let idir = core.paths().instance_dir(&inst.id).unwrap();
        let mods = core.paths().game_dir(&inst.id).unwrap().join("mods");
        std::fs::create_dir_all(&mods).unwrap();
        for j in ["a.jar", "b.jar", "mine.jar"] {
            std::fs::write(mods.join(j), b"x").unwrap();
        }
        std::fs::write(idir.join("mods.json"), br#"{"mods":[{"project_id":306612,"file_id":500,"file_name":"a.jar","project_name":"Fabric API","folder":"mods"}]}"#).unwrap();
        std::fs::write(idir.join("modrinth.json"), br#"{"mods":[{"project_id":"AANobbMI","version_id":"tFw0","name":"Sodium","file_name":"b.jar","folder":"mods"}]}"#).unwrap();
        let b = core.share_build(&inst.id).await.unwrap();
        assert_eq!(b.recipe.loader, "fabric");
        assert_eq!(b.untracked, 1, "mine.jar is in no catalog");
        assert_eq!(b.recipe.mods.len(), 2);
        assert_eq!((b.recipe.mods[0].source.as_str(), b.recipe.mods[0].id.as_str()), ("curseforge", "306612"));
        // wire format round-trips, with camelCase keys
        let j = serde_json::to_value(&b.recipe).unwrap();
        assert_eq!(j["mcVersion"], "1.21.1");
        assert_eq!(serde_json::from_value::<SharedInstance>(j).unwrap(), b.recipe);
        // a recipe with a loader we do not know is refused before anything is created
        let bad = SharedInstance { loader: "evil".into(), ..b.recipe.clone() };
        assert!(core.share_install(&bad, None).await.is_err());
        assert_eq!(core.list_instances().await.unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
