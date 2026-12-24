//! Which files of a server folder travel, how they are cut into chunks and how chunks are checked.
//! Allow-list only: logs, keys, addresses and caches are never read.

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{Error, Result};
use crate::redact::holds_secret;

pub(super) const CHUNK: usize = 1024 * 1024;
/// Compressed size of a whole server; the account server enforces the same number.
pub(super) const WORLD_MAX: u64 = 300 * 1024 * 1024;

pub(super) const WORLD_DIRS: [&str; 3] = ["world", "world_nether", "world_the_end"];
const CONFIG_DIRS: [&str; 5] = ["config", "defaultconfigs", "serverconfig", "kubejs", "scripts"];
const ROOT_FILES: [&str; 5] = ["server.properties", "whitelist.json", "ops.json", "banned-players.json", "server-icon.png"];
pub(super) const PROPERTIES: &str = "server.properties";
/// Leftovers of editors and mods: old copies of a config can still hold its key.
const BACKUPS: [&str; 6] = ["bak", "old", "orig", "tmp", "swp", "save"];
/// Settings of this PC or secrets of it.
const LOCAL_KEYS: [&str; 9] = ["server-ip", "server-port", "query.port", "enable-query", "enable-rcon", "rcon.", "management-server", "resource-pack-id", "level-name"];

/// One chunk: hash and size of its compressed bytes.
pub(super) type Chunk = (String, u64);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Entry {
    pub p: String,
    pub s: u64,
    pub c: Vec<Chunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct Cached {
    size: u64,
    mtime: u64,
    c: Vec<Chunk>,
}

/// The same rule the account server applies.
pub(super) fn safe_path(p: &str) -> bool {
    let reserved = |s: &str| {
        let stem = s.split('.').next().unwrap_or("").to_ascii_lowercase();
        matches!(stem.as_str(), "con" | "prn" | "aux" | "nul") || (stem.len() == 4 && (stem.starts_with("com") || stem.starts_with("lpt")) && stem.ends_with(|c: char| c.is_ascii_digit()))
    };
    let parts: Vec<&str> = p.split('/').collect();
    let clean = !p.is_empty()
        && p.len() <= 240
        && parts.iter().all(|s| {
            !s.is_empty() && *s != "." && *s != ".." && !s.contains(['\\', ':', '*', '?', '"', '<', '>', '|']) && !s.chars().any(char::is_control) && !s.ends_with(['.', ' ']) && !reserved(s)
        });
    clean
        && if parts.len() == 1 {
            ROOT_FILES.contains(&p)
        } else {
            WORLD_DIRS.contains(&parts[0]) || CONFIG_DIRS.contains(&parts[0]) || parts[0] == "mods"
        }
}

/// Where a listed path lands inside `dir`; refuses traversal and links leading elsewhere.
pub(super) fn target(dir: &Path, p: &str) -> Result<PathBuf> {
    let bad = || Error::Invalid(format!("unsafe path: {p}"));
    if !safe_path(p) {
        return Err(bad());
    }
    let mut out = dir.to_path_buf();
    for part in p.split('/') {
        out.push(part);
        if fs::symlink_metadata(&out).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(bad());
        }
    }
    Ok(out)
}

/// The settings that travel, in a fixed order so both PCs see the same bytes.
pub(super) fn shared_properties(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = text
        .lines()
        .filter(|l| !l.trim_start().starts_with('#'))
        .filter_map(|l| l.split_once('='))
        .map(|(k, v)| (k.trim().to_string(), v.to_string()))
        // Java also reads `\r` as a line end, `\uXXXX` in a key and a trailing backslash as "goes on":
        // any of them would let a friend write settings that are filtered out here.
        .filter(|(k, _)| !k.is_empty() && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-'))
        .filter(|(_, v)| !v.chars().any(char::is_control) && v.chars().rev().take_while(|&c| c == '\\').count() % 2 == 0)
        .filter(|(k, v)| !LOCAL_KEYS.iter().any(|x| k.starts_with(x)) && !holds_secret(&format!("{k}={v}")))
        .collect();
    out.sort();
    out
}

pub(super) fn pack(raw: &[u8]) -> Result<Vec<u8>> {
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    z.write_all(raw)?;
    Ok(z.finish()?)
}

/// Checks the hash before decompressing and never produces more than one chunk.
pub(super) fn unpack(bytes: &[u8], hash: &str) -> Result<Vec<u8>> {
    if digest(bytes) != hash {
        return Err(Error::Invalid("a downloaded piece arrived damaged".into()));
    }
    let mut out = Vec::new();
    flate2::read::ZlibDecoder::new(bytes).take(CHUNK as u64 + 1).read_to_end(&mut out)?;
    if out.len() > CHUNK {
        return Err(Error::Invalid("a downloaded piece is too large".into()));
    }
    Ok(out)
}

pub(super) fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[derive(Debug, Default)]
pub(super) struct Scan {
    pub entries: Vec<Entry>,
    pub jars: Vec<(String, PathBuf)>,
    /// Config files left out because they look like they carry keys or addresses.
    pub withheld: Vec<String>,
}

/// The bytes a path contributes: the file itself, or the shared settings of `server.properties`.
fn content(path: &Path, rel: &str) -> Result<Option<Vec<u8>>> {
    if rel == PROPERTIES {
        let text = fs::read_to_string(path)?;
        let lines: String = shared_properties(&text).iter().map(|(k, v)| format!("{k}={v}\n")).collect();
        return Ok(Some(lines.into_bytes()));
    }
    Ok(None)
}

fn chunks_of(mut from: impl Read) -> Result<(u64, Vec<Chunk>)> {
    let (mut total, mut out) = (0u64, Vec::new());
    let mut buf = vec![0u8; CHUNK];
    loop {
        let mut filled = 0;
        while filled < CHUNK {
            let n = from.read(&mut buf[filled..])?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            return Ok((total, out));
        }
        let packed = pack(&buf[..filled])?;
        out.push((digest(&packed), packed.len() as u64));
        total += filled as u64;
    }
}

/// The compressed bytes of chunk `index` of a path, read again when it is time to send it.
pub(super) fn read_chunk(dir: &Path, rel: &str, index: usize) -> Result<Vec<u8>> {
    let path = target(dir, rel)?;
    let raw = match content(&path, rel)? {
        Some(bytes) => bytes.chunks(CHUNK).nth(index).unwrap_or_default().to_vec(),
        None => {
            let mut f = fs::File::open(&path)?;
            f.seek(SeekFrom::Start((index * CHUNK) as u64))?;
            let mut raw = Vec::new();
            f.take(CHUNK as u64).read_to_end(&mut raw)?;
            raw
        }
    };
    pack(&raw)
}

fn stamp(meta: &fs::Metadata) -> u64 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos() as u64)
}

pub(super) fn remember(dir: &Path, cache: &mut BTreeMap<String, Cached>, e: &Entry) {
    if let Ok(meta) = target(dir, &e.p).and_then(|p| Ok(fs::metadata(p)?)) {
        cache.insert(e.p.clone(), Cached { size: meta.len(), mtime: stamp(&meta), c: e.c.clone() });
    }
}

/// The chunk list of one file, reusing what was computed if it did not change.
pub(super) fn entry(dir: &Path, rel: &str, cache: &mut BTreeMap<String, Cached>) -> Result<Entry> {
    let path = target(dir, rel)?;
    if let Some(bytes) = content(&path, rel)? {
        let (s, c) = chunks_of(bytes.as_slice())?;
        return Ok(Entry { p: rel.to_string(), s, c });
    }
    let meta = fs::metadata(&path)?;
    if let Some(k) = cache.get(rel).filter(|k| k.size == meta.len() && k.mtime == stamp(&meta)) {
        return Ok(Entry { p: rel.to_string(), s: k.size, c: k.c.clone() });
    }
    let (s, c) = chunks_of(fs::File::open(&path)?)?;
    cache.insert(rel.to_string(), Cached { size: s, mtime: stamp(&meta), c: c.clone() });
    Ok(Entry { p: rel.to_string(), s, c })
}

fn walk(dir: &Path, rel: &str, out: &mut Vec<String>) -> Result<()> {
    let at = dir.join(rel);
    let Ok(rd) = fs::read_dir(&at) else { return Ok(()) };
    for e in rd {
        let e = e?;
        let child = format!("{rel}/{}", e.file_name().to_string_lossy());
        let kind = e.file_type()?;
        if kind.is_dir() {
            walk(dir, &child, out)?;
        } else if kind.is_file() && safe_path(&child) && !child.ends_with("/session.lock") && !child.ends_with(".log") && !child.ends_with(".litoral-part") {
            out.push(child);
        }
    }
    Ok(())
}

/// Key files anywhere; in settings folders (also `world/serverconfig`) also old copies and any
/// text that looks like it carries a key.
fn secret_file(path: &Path, rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
    let ext = name.rsplit_once('.').map_or("", |x| x.1);
    if name.split('.').skip(1).any(|part| part == "env") || matches!(ext, "key" | "pem" | "p12" | "pfx" | "jks") {
        return true;
    }
    let mut folders = rel.split('/');
    let top = folders.next().unwrap_or("");
    if !(CONFIG_DIRS.contains(&top) || folders.any(|f| f.eq_ignore_ascii_case("serverconfig"))) {
        return false;
    }
    BACKUPS.contains(&ext)
        || name.ends_with('~')
        || fs::metadata(path).is_ok_and(|m| m.len() <= 2 * CHUNK as u64)
            && fs::read(path).is_ok_and(|b| !b.contains(&0) && holds_secret(&String::from_utf8_lossy(&b)))
}

/// Every listed file of a stopped server, hashed. Jars of `mods/` are returned apart.
pub(super) fn scan(dir: &Path, cache: &mut BTreeMap<String, Cached>) -> Result<Scan> {
    let mut paths = Vec::new();
    for folder in WORLD_DIRS.iter().chain(CONFIG_DIRS.iter()) {
        walk(dir, folder, &mut paths)?;
    }
    paths.extend(ROOT_FILES.iter().filter(|f| dir.join(f).is_file()).map(|f| f.to_string()));
    let mut out = Scan::default();
    for rel in paths {
        if secret_file(&dir.join(&rel), &rel) {
            // Forgotten, so a sync never treats it as a file it may delete.
            cache.remove(&rel);
            out.withheld.push(rel);
            continue;
        }
        out.entries.push(entry(dir, &rel, cache)?);
    }
    if let Ok(rd) = fs::read_dir(dir.join("mods")) {
        for e in rd {
            let e = e?;
            let name = e.file_name().to_string_lossy().into_owned();
            let rel = format!("mods/{name}");
            if e.file_type()?.is_file() && name.to_ascii_lowercase().ends_with(".jar") && safe_path(&rel) {
                out.jars.push((rel, e.path()));
            }
        }
    }
    out.jars.sort();
    cache.retain(|p, _| dir.join(p).is_file());
    Ok(out)
}
