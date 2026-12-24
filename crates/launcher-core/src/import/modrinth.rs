//! The Modrinth App: its SQLite database `app.db` (tables `instances` + `instance_content_sets` today,
//! `profiles` before mid 2026) and the `profile.json` of the versions before the database. Game files
//! live in `profiles/<folder>`, under the app folder or under the directory set in its settings.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;

use super::{found, read_capped, subdirs, Found, ImportSource, Raw};
use crate::instance::Loader;

const MAX_DB: u64 = 2 * 1024 * 1024 * 1024;

struct Row {
    folder: String,
    name: String,
    mc_version: String,
    loader: String,
    loader_version: Option<String>,
    ram_mb: Option<u32>,
}

fn loader_of(name: &str) -> Option<Loader> {
    name.to_ascii_lowercase().replace('_', "").parse().ok()
}

fn raw_of(name: String, mc: String, loader: &str, loader_version: Option<String>, ram_mb: Option<u32>) -> Raw {
    Raw { name, mc_version: mc, loader: loader_of(loader), loader_version, ram_mb, broken: false }
}

/// The folder column must name one folder: nothing that climbs out of `profiles`.
fn plain_name(name: &str) -> bool {
    let mut parts = Path::new(name).components();
    matches!((parts.next(), parts.next()), (Some(Component::Normal(_)), None))
}

/// The database is opened on a private copy: opening it in place would create or change
/// the `-wal` / `-shm` files of the other app.
fn copy_db(app: &Path, scratch: &Path) -> std::io::Result<PathBuf> {
    let dir = scratch.join(format!("modrinth-{}-{}", std::process::id(), crate::util::now_ms()));
    std::fs::create_dir_all(&dir)?;
    for name in ["app.db", "app.db-wal"] {
        let from = app.join(name);
        match std::fs::metadata(&from) {
            Ok(m) if m.len() <= MAX_DB => {
                std::fs::copy(&from, dir.join(name))?;
            }
            Ok(_) => return Err(std::io::Error::other("the database is implausibly big")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && name != "app.db" => {}
            Err(e) => return Err(e),
        }
    }
    Ok(dir)
}

fn has_table(db: &Connection, name: &str) -> rusqlite::Result<bool> {
    let found = db.query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1", [name], |_| Ok(()));
    Ok(found.optional()?.is_some())
}

fn ram_of(overrides: Option<String>) -> Option<u32> {
    let v: serde_json::Value = serde_json::from_str(&overrides?).ok()?;
    u32::try_from(v["memory"]["maximum"].as_u64()?).ok()
}

/// (custom directory of the app, instances)
fn query(db_file: &Path) -> rusqlite::Result<(Option<String>, Vec<Row>)> {
    let db = Connection::open(db_file)?;
    // Absent in some versions: then the app folder itself holds the profiles.
    let custom = db
        .query_row("SELECT custom_dir FROM settings LIMIT 1", [], |r| r.get::<_, Option<String>>(0))
        .ok()
        .flatten()
        .filter(|d| !d.is_empty());
    let current = has_table(&db, "instances")?;
    let sql = if current {
        "SELECT i.path, i.name, c.game_version, c.loader, c.loader_version,
                (SELECT json(o.overrides) FROM instance_launch_overrides o WHERE o.instance_id = i.id)
         FROM instances i JOIN instance_content_sets c ON c.id = i.applied_content_set_id"
    } else {
        "SELECT path, name, game_version, mod_loader, mod_loader_version, override_mc_memory_max FROM profiles"
    };
    let mut statement = db.prepare(sql)?;
    let rows = statement
        .query_map([], |r| {
            Ok(Row {
                folder: r.get(0)?,
                name: r.get(1)?,
                mc_version: r.get(2)?,
                loader: r.get(3)?,
                loader_version: r.get(4)?,
                ram_mb: if current { ram_of(r.get(5)?) } else { r.get::<_, Option<u32>>(5)? },
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok((custom, rows))
}

fn read_db(app: &Path, scratch: &Path) -> Result<(Option<String>, Vec<Row>), String> {
    let copy = copy_db(app, scratch).map_err(|e| e.to_string())?;
    let out = query(&copy.join("app.db")).map_err(|e| e.to_string());
    let _ = std::fs::remove_dir_all(&copy);
    out
}

pub(super) fn scan(origin: &Path, app: &Path, scratch: &Path, warnings: &mut Vec<String>) -> Vec<Found> {
    let mut base = app.to_path_buf();
    let mut rows = Vec::new();
    match read_db(app, scratch) {
        Ok((custom, found_rows)) => {
            if let Some(custom) = custom.map(PathBuf::from).filter(|p| p.is_absolute()) {
                base = custom;
            }
            rows = found_rows;
        }
        Err(e) => warnings.push(format!("{}: {e}", app.join("app.db").display())),
    }
    let profiles = base.join("profiles");
    let mut out = Vec::new();
    let mut listed = HashSet::new();
    for row in rows.into_iter().filter(|r| plain_name(&r.folder)) {
        let dir = profiles.join(&row.folder);
        if dir.is_dir() {
            listed.insert(dir.clone());
            let raw = raw_of(row.name, row.mc_version, &row.loader, row.loader_version, row.ram_mb);
            out.push(found(ImportSource::Modrinth, origin, &dir, dir.clone(), raw));
        }
    }
    // Profiles from before the database that it never took over.
    out.extend(subdirs(&profiles).iter().filter(|d| !listed.contains(*d)).filter_map(|d| read_profile_json(origin, d)));
    out
}

#[derive(Deserialize)]
struct Profile {
    metadata: Metadata,
    #[serde(default)]
    memory: Option<Memory>,
}

#[derive(Deserialize)]
struct Metadata {
    #[serde(default)]
    name: String,
    game_version: String,
    #[serde(default)]
    loader: Option<String>,
    #[serde(default)]
    loader_version: Option<Version>,
}

#[derive(Deserialize)]
struct Version {
    id: String,
}

#[derive(Deserialize)]
struct Memory {
    #[serde(default)]
    maximum: Option<u32>,
}

pub(super) fn read_profile_json(origin: &Path, dir: &Path) -> Option<Found> {
    let bytes = read_capped(&dir.join("profile.json"))?;
    let raw = match serde_json::from_slice::<Profile>(&bytes) {
        Ok(p) => {
            let m = p.metadata;
            raw_of(m.name, m.game_version, m.loader.as_deref().unwrap_or("vanilla"), m.loader_version.map(|v| v.id), p.memory.and_then(|m| m.maximum))
        }
        Err(_) => Raw { broken: true, ..Raw::default() },
    };
    Some(found(ImportSource::Modrinth, origin, dir, dir.to_path_buf(), raw))
}
