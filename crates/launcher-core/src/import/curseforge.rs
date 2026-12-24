//! The CurseForge app: one `minecraftinstance.json` per instance, game files next to it.

use std::path::Path;

use serde::Deserialize;

use super::{found, read_capped, Found, ImportSource, Raw};
use crate::instance::Loader;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    game_version: Option<String>,
    #[serde(default)]
    base_mod_loader: Option<ModLoader>,
    #[serde(default)]
    is_memory_override: bool,
    #[serde(default)]
    allocated_memory: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModLoader {
    #[serde(default)]
    name: String,
    #[serde(default)]
    minecraft_version: Option<String>,
}

/// `forge-47.2.0`, `neoforge-21.1.77`, `fabric-0.15.7-1.20.1` (the Minecraft version may follow).
fn loader_of(name: &str, mc: &str) -> (Option<Loader>, Option<String>) {
    let Some((kind, version)) = name.split_once('-') else { return (None, None) };
    let loader = match kind.to_ascii_lowercase().as_str() {
        "forge" => Loader::Forge,
        "neoforge" => Loader::NeoForge,
        "fabric" => Loader::Fabric,
        "quilt" => Loader::Quilt,
        _ => return (None, None),
    };
    let version = version.strip_suffix(&format!("-{mc}")).unwrap_or(version);
    (Some(loader), Some(version.to_string()))
}

pub(super) fn read(origin: &Path, dir: &Path) -> Option<Found> {
    let bytes = read_capped(&dir.join("minecraftinstance.json"))?;
    let mut raw = Raw::default();
    match serde_json::from_slice::<Meta>(&bytes) {
        Ok(meta) => {
            let loader_mc = meta.base_mod_loader.as_ref().and_then(|l| l.minecraft_version.clone());
            raw.name = meta.name.unwrap_or_default();
            raw.mc_version = meta.game_version.filter(|v| !v.is_empty()).or(loader_mc).unwrap_or_default();
            (raw.loader, raw.loader_version) = match meta.base_mod_loader.filter(|l| !l.name.is_empty()) {
                Some(l) => loader_of(&l.name, &raw.mc_version),
                None => (Some(Loader::Vanilla), None),
            };
            raw.ram_mb = meta.allocated_memory.filter(|_| meta.is_memory_override);
        }
        Err(_) => raw.broken = true,
    }
    Some(found(ImportSource::Curseforge, origin, dir, dir.to_path_buf(), raw))
}
