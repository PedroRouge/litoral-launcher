//! What a mod jar says about itself (Quilt, Fabric, Forge and NeoForge metadata). A leaf module shared by
//! the server sync, the diagnosis and the fixes.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::Value;

/// Metadata files are small; anything bigger is cut.
const MAX_ENTRY: u64 = 1024 * 1024;

fn open(path: &Path) -> Option<zip::ZipArchive<fs::File>> {
    zip::ZipArchive::new(fs::File::open(path).ok()?).ok()
}

fn entry(zip: &mut zip::ZipArchive<fs::File>, name: &str) -> Option<String> {
    let mut text = String::new();
    zip.by_name(name).ok()?.take(MAX_ENTRY).read_to_string(&mut text).ok()?;
    Some(text)
}

fn toml_mod_ids(text: &str) -> Vec<String> {
    let mut in_mods = false;
    let mut ids = Vec::new();
    for line in text.lines().map(str::trim) {
        if line.starts_with('[') {
            in_mods = line.starts_with("[[mods]]");
        } else if in_mods {
            if let Some((key, value)) = line.split_once('=') {
                if key.trim() == "modId" {
                    ids.extend(value.split(['"', '\'']).nth(1).map(str::to_string));
                }
            }
        }
    }
    ids
}

/// The mod ids a jar declares (empty when it cannot be read).
pub(crate) fn mod_ids(path: &Path) -> Vec<String> {
    let Some(mut zip) = open(path) else { return Vec::new() };
    if let Some(text) = entry(&mut zip, "quilt.mod.json") {
        return serde_json::from_str::<Value>(&text).ok().and_then(|v| v["quilt_loader"]["id"].as_str().map(str::to_string)).into_iter().collect();
    }
    if let Some(text) = entry(&mut zip, "fabric.mod.json") {
        return serde_json::from_str::<Value>(&text).ok().and_then(|v| v["id"].as_str().map(str::to_string)).into_iter().collect();
    }
    entry(&mut zip, "META-INF/neoforge.mods.toml")
        .or_else(|| entry(&mut zip, "META-INF/mods.toml"))
        .map(|t| toml_mod_ids(&t))
        .unwrap_or_default()
}

/// `modid version` of a jar, from the metadata of its loader.
pub(crate) fn jar_info(path: &Path) -> Option<String> {
    let mut zip = open(path)?;
    if let Some(json) = entry(&mut zip, "quilt.mod.json") {
        let v: Value = serde_json::from_str(&json).ok()?;
        let q = &v["quilt_loader"];
        return Some(format!("{} {}", q["id"].as_str()?, q["version"].as_str().unwrap_or("?")));
    }
    if let Some(json) = entry(&mut zip, "fabric.mod.json") {
        let v: Value = serde_json::from_str(&json).ok()?;
        return Some(format!("{} {}", v["id"].as_str()?, v["version"].as_str().unwrap_or("?")));
    }
    let toml = entry(&mut zip, "META-INF/neoforge.mods.toml").or_else(|| entry(&mut zip, "META-INF/mods.toml"))?;
    let mods = &toml[toml.find("[[mods]]")?..];
    let value = |key: &str| {
        mods.lines().find_map(|l| {
            let rest = l.trim().strip_prefix(key)?.trim_start().strip_prefix('=')?.trim();
            rest.strip_prefix('"')?.split('"').next().map(str::to_string)
        })
    };
    let id = value("modId")?;
    let mut version = value("version").unwrap_or_else(|| "?".into());
    if version.starts_with("${") {
        version = entry(&mut zip, "META-INF/MANIFEST.MF")
            .and_then(|m| m.lines().find_map(|l| l.strip_prefix("Implementation-Version:").map(|v| v.trim().to_string())))
            .unwrap_or_else(|| "?".into());
    }
    Some(format!("{id} {version}"))
}

/// The jars in `<dir>/mods`, sorted.
pub(crate) fn jar_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(dir.join("mods")) else { return Vec::new() };
    let mut out: Vec<PathBuf> =
        rd.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("jar"))).collect();
    out.sort();
    out
}
