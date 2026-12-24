//! Prism Launcher and MultiMC: `instance.cfg` (INI) plus `mmc-pack.json` (the component list).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use super::{found, read_capped, Found, ImportSource, Raw};
use crate::instance::Loader;

#[derive(Deserialize)]
struct Pack {
    #[serde(default)]
    components: Vec<Component>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Component {
    uid: String,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    cached_version: Option<String>,
}

/// `key=value` lines; section headers are ignored because these files use a single one.
pub(super) fn parse_ini(bytes: &[u8]) -> HashMap<String, String> {
    String::from_utf8_lossy(bytes)
        .lines()
        .filter_map(|line| line.trim().split_once('='))
        .map(|(k, v)| (k.trim().to_string(), unescape(v.trim())))
        .collect()
}

/// Qt quotes values that hold `,`, `;` or `=` and escapes with a backslash.
fn unescape(value: &str) -> String {
    let value = value.strip_prefix('"').and_then(|v| v.strip_suffix('"')).unwrap_or(value);
    let mut out = String::new();
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some(other) => out.push(other),
            None => out.push('\\'),
        }
    }
    out
}

/// The instances folder of a Prism / MultiMC data folder (`InstanceDir` may point anywhere).
pub(super) fn instances_dir(root: &Path) -> Option<PathBuf> {
    let cfg = ["prismlauncher.cfg", "multimc.cfg"].iter().find_map(|n| read_capped(&root.join(n)))?;
    let set = parse_ini(&cfg).remove("InstanceDir").filter(|d| !d.is_empty());
    // `join` keeps an absolute setting as it is.
    Some(root.join(set.as_deref().unwrap_or("instances")))
}

fn source_of(dir: &Path) -> ImportSource {
    let multimc = dir.ancestors().skip(1).take(2).any(|a| a.join("multimc.cfg").is_file());
    if multimc {
        ImportSource::Multimc
    } else {
        ImportSource::Prism
    }
}

pub(super) fn read(origin: &Path, dir: &Path) -> Option<Found> {
    let cfg = parse_ini(&read_capped(&dir.join("instance.cfg"))?);
    // The same rule the launchers use: `minecraft` wins only when `.minecraft` is not there.
    let dot = dir.join(".minecraft");
    let plain = dir.join("minecraft");
    let game_dir = if plain.is_dir() && !dot.is_dir() { plain } else { dot };
    let mut raw = Raw { name: cfg.get("name").cloned().unwrap_or_default(), ..Raw::default() };
    if cfg.get("OverrideMemory").is_some_and(|v| v == "true") {
        raw.ram_mb = cfg.get("MaxMemAlloc").and_then(|v| v.parse().ok());
    }
    match read_capped(&dir.join("mmc-pack.json")).map(|b| serde_json::from_slice::<Pack>(&b)) {
        Some(Ok(pack)) => {
            raw.loader = Some(Loader::Vanilla);
            for c in pack.components {
                let version = c.version.or(c.cached_version);
                let loader = match c.uid.as_str() {
                    "net.minecraft" => {
                        raw.mc_version = version.unwrap_or_default();
                        continue;
                    }
                    "net.fabricmc.fabric-loader" => Loader::Fabric,
                    "org.quiltmc.quilt-loader" => Loader::Quilt,
                    "net.minecraftforge" => Loader::Forge,
                    "net.neoforged" => Loader::NeoForge,
                    "com.mumfrey.liteloader" => {
                        raw.loader = None;
                        break;
                    }
                    // Mappings, LWJGL and other parts that come with the loader.
                    _ => continue,
                };
                raw.loader = Some(loader);
                raw.loader_version = version;
            }
        }
        Some(Err(_)) => raw.broken = true,
        // Very old instances keep the version in instance.cfg.
        None => {
            raw.loader = Some(Loader::Vanilla);
            raw.mc_version = cfg.get("IntendedVersion").cloned().unwrap_or_default();
        }
    }
    Some(found(source_of(dir), origin, dir, game_dir, raw))
}
