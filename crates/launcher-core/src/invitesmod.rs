//! The in-game "Litoral Invites" mod: which instances can run it and how it gets there.
//!
//! There is one small jar per loader and Minecraft version family. Fabric instances load it from the launcher's
//! own folder (it never appears in the instance's `mods` folder or in the mods list); plain vanilla instances are
//! started through Fabric Loader behind the scenes (they still show as vanilla). Where no jar exists the
//! launcher's own "Share my world" works for every version and loader.

use std::path::Path;

use crate::error::Result;
use crate::instance::{Instance, Loader};
use crate::paths::Paths;

include!(concat!(env!("OUT_DIR"), "/invites_table.rs"));

pub const FILE_NAME: &str = "litoral-invites.jar";

/// The in-game mod is switched off for now: sharing a world is done from the launcher (Friends tab), which works
/// on every version and loader. The code and the mod project stay so it can be turned back on in one place.
const ENABLED: bool = false;

fn loader_key(l: Loader) -> &'static str {
    match l {
        Loader::Vanilla => "vanilla",
        Loader::Fabric => "fabric",
        Loader::Forge => "forge",
        Loader::NeoForge => "neoforge",
        Loader::Quilt => "quilt",
    }
}

fn jar_for(loader: Loader, mc_version: &str) -> Option<&'static [u8]> {
    if !ENABLED {
        return None;
    }
    MODS.iter().find(|(l, versions, _)| *l == loader_key(loader) && versions.contains(&mc_version)).map(|(_, _, jar)| *jar)
}

/// True when this build of the launcher carries any mod at all.
pub fn bundled() -> bool {
    ENABLED && !MODS.is_empty()
}

/// The loader the game really starts with: vanilla becomes Fabric when a Fabric build exists for its version.
pub fn effective_loader(inst: &Instance, wanted: bool) -> Loader {
    if wanted && inst.loader == Loader::Vanilla && jar_for(Loader::Fabric, &inst.mc_version).is_some() {
        Loader::Fabric
    } else {
        inst.loader
    }
}

/// Whether the in-game button exists for this instance (as it will really start).
pub fn applies(inst: &Instance, wanted: bool) -> bool {
    wanted && jar_for(effective_loader(inst, wanted), &inst.mc_version).is_some()
}

/// Puts the mod where the game will find it and returns the extra JVM arguments it needs. Fabric reads it from
/// the launcher's folder (`-Dfabric.addMods`); Forge-family loaders need it in `mods`. When it does not apply, any
/// copy we left in `mods` earlier is removed, so signing out never leaves a mod that cannot reach the launcher.
pub async fn install(paths: &Paths, game_dir: &Path, inst: &Instance, wanted: bool) -> Result<Vec<String>> {
    let in_mods = game_dir.join("mods").join(FILE_NAME);
    let loader = effective_loader(inst, wanted);
    let jar = if wanted { jar_for(loader, &inst.mc_version) } else { None };
    let mut args = Vec::new();
    match (jar, loader) {
        (Some(jar), Loader::Fabric) => {
            let dir = paths.root().join("invites");
            tokio::fs::create_dir_all(&dir).await?;
            let target = dir.join(format!("{}-{}", loader_key(loader), FILE_NAME));
            write_if_changed(&target, jar).await?;
            args.push(format!("-Dfabric.addMods={}", target.display()));
            let _ = tokio::fs::remove_file(&in_mods).await; // an older launcher put it here
        }
        (Some(jar), _) => {
            tokio::fs::create_dir_all(in_mods.parent().unwrap_or(game_dir)).await?;
            write_if_changed(&in_mods, jar).await?;
        }
        (None, _) => {
            let _ = tokio::fs::remove_file(&in_mods).await;
        }
    }
    Ok(args)
}

async fn write_if_changed(target: &Path, bytes: &[u8]) -> Result<()> {
    if tokio::fs::read(target).await.map(|b| b == bytes).unwrap_or(false) {
        return Ok(());
    }
    let tmp = target.with_extension("jar.tmp");
    tokio::fs::write(&tmp, bytes).await?;
    tokio::fs::rename(&tmp, target).await?;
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
    fn vanilla_goes_through_fabric_only_where_a_build_exists() {
        if !bundled() {
            assert_eq!(effective_loader(&inst(Loader::Vanilla, "1.21.1"), true), Loader::Vanilla);
            assert!(!applies(&inst(Loader::Fabric, "1.21.1"), true));
        }
        // never for a version nobody built, never when switched off, never for a loader we have no build of
        assert!(!applies(&inst(Loader::Fabric, "1.7.10"), true));
        assert_eq!(effective_loader(&inst(Loader::Vanilla, "1.21.1"), false), Loader::Vanilla);
        assert!(!applies(&inst(Loader::Forge, "9.9.9"), true));
    }
}
