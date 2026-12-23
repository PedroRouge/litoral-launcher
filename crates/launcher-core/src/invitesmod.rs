//! The in-game "Litoral Invites" mod: which instances can run it and how it gets there.
//!
//! The mod is a Fabric mod. Fabric instances get it directly; plain vanilla instances are started through
//! Fabric Loader behind the scenes (the instance still shows as vanilla), so "vanilla" players get the button too.

use std::path::Path;

use crate::error::Result;
use crate::instance::{Instance, Loader};

const JAR: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/invites-mod.jar"));
pub const FILE_NAME: &str = "litoral-invites.jar";

/// True when this build of the launcher carries the mod at all.
pub fn bundled() -> bool {
    !JAR.is_empty()
}

/// Minecraft versions the bundled mod was built for.
pub fn supports_version(mc_version: &str) -> bool {
    matches!(mc_version, "1.21" | "1.21.1")
}

/// The loader the game really starts with: vanilla becomes Fabric when the mod is wanted and supported.
pub fn effective_loader(inst: &Instance, wanted: bool) -> Loader {
    if wanted && bundled() && inst.loader == Loader::Vanilla && supports_version(&inst.mc_version) {
        Loader::Fabric
    } else {
        inst.loader
    }
}

pub fn applies(inst: &Instance, wanted: bool) -> bool {
    wanted && bundled() && supports_version(&inst.mc_version) && effective_loader(inst, wanted) == Loader::Fabric
}

/// Puts the mod in the instance's `mods` folder (rewriting it only when it differs) and removes it when it
/// no longer applies, so signing out never leaves a mod that cannot reach the launcher.
pub async fn sync(game_dir: &Path, inst: &Instance, wanted: bool) -> Result<()> {
    let target = game_dir.join("mods").join(FILE_NAME);
    if applies(inst, wanted) {
        if tokio::fs::read(&target).await.map(|b| b == JAR).unwrap_or(false) {
            return Ok(());
        }
        tokio::fs::create_dir_all(target.parent().unwrap_or(game_dir)).await?;
        let tmp = target.with_extension("jar.tmp");
        tokio::fs::write(&tmp, JAR).await?;
        tokio::fs::rename(&tmp, &target).await?;
    } else if tokio::fs::try_exists(&target).await.unwrap_or(false) {
        let _ = tokio::fs::remove_file(&target).await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn inst(loader: Loader, mc: &str) -> Instance {
        serde_json::from_value(serde_json::json!({
            "id": "a", "name": "A", "mc_version": mc, "loader": loader, "ram_mb": 2048, "created": 0
        }))
        .unwrap()
    }

    #[test]
    fn only_supported_versions_and_fabric_like_instances() {
        assert!(supports_version("1.21.1") && !supports_version("1.20.1"));
        // not bundled in a plain build, so nothing applies and vanilla stays vanilla
        if !bundled() {
            assert_eq!(effective_loader(&inst(Loader::Vanilla, "1.21.1"), true), Loader::Vanilla);
            assert!(!applies(&inst(Loader::Fabric, "1.21.1"), true));
        }
        assert!(!applies(&inst(Loader::Forge, "1.21.1"), true));
        assert_eq!(effective_loader(&inst(Loader::Vanilla, "1.21.1"), false), Loader::Vanilla);
    }
}
