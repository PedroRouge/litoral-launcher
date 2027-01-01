//! Bringing instances over from other launchers: Prism / MultiMC, the CurseForge app and the Modrinth App.
//! The other launcher's folder is only ever read: files are copied into a new Litoral instance.
//!
//! A candidate is identified by the folder that was scanned (`origin`) and its instance folder (`path`).
//! Importing scans `origin` again, so nothing the window sends is trusted beyond those two strings.

mod curseforge;
mod modrinth;
mod prism;
#[cfg(test)]
mod tests;

use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::download::{Progress, ProgressTx};
use crate::error::{Error, Result};
use crate::instance::{self, Instance, Loader};
use crate::LauncherCore;

/// What is brought over. Everything else (the game itself, libraries, logs, caches) is left behind.
const FOLDERS: &[&str] = &[
    "saves", "mods", "coremods", "config", "defaultconfigs", "kubejs", "scripts", "resourcepacks", "texturepacks",
    "shaderpacks", "screenshots", "schematics", "journeymap", "XaeroWaypoints", "XaeroWorldMap",
];
const FILES: &[&str] = &["options.txt", "optionsof.txt", "optionsshaders.txt", "servers.dat", "hotbar.nbt"];
const MAX_DEPTH: usize = 32;
const MAX_ENTRIES: usize = 300_000;
/// CurseForge's metadata lists every installed file and runs to megabytes on big packs.
const MAX_METADATA: u64 = 64 * 1024 * 1024;
const MAX_SKIPPED: usize = 50;
/// Room that must stay free after the copy.
const SPARE_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportSource {
    Prism,
    Multimc,
    Curseforge,
    Modrinth,
}

/// Why a found instance cannot be imported.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImportProblem {
    NoVersion,
    UnsupportedLoader,
    InvalidMetadata,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportCandidate {
    pub source: ImportSource,
    pub name: String,
    /// Empty when `problem` is set and the version is unknown.
    pub mc_version: String,
    pub loader: Loader,
    pub loader_version: Option<String>,
    /// The instance folder over there.
    pub path: String,
    /// The folder that was scanned to find it.
    pub origin: String,
    pub ram_mb: Option<u32>,
    pub problem: Option<ImportProblem>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportScan {
    pub candidates: Vec<ImportCandidate>,
    /// Folders that hold a launcher's data but could not be read.
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportPreview {
    pub files: u32,
    pub bytes: u64,
    /// Free space on the disk of the launcher, when it can be told.
    pub free_bytes: Option<u64>,
    pub enough_space: bool,
    pub worlds: u32,
    pub mods: u32,
    /// Links (and folders nested too deeply) that will not be copied, relative to the game folder.
    pub skipped: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ImportDone {
    pub instance: Instance,
    pub files: u32,
    pub bytes: u64,
    pub skipped: Vec<String>,
}

/// An instance as read from its launcher's files.
struct Found {
    candidate: ImportCandidate,
    game_dir: PathBuf,
}

/// The pieces every reader fills in; `found` turns them into a validated candidate.
#[derive(Default)]
struct Raw {
    name: String,
    mc_version: String,
    /// `None` = a loader this launcher does not have.
    loader: Option<Loader>,
    loader_version: Option<String>,
    ram_mb: Option<u32>,
    broken: bool,
}

fn found(source: ImportSource, origin: &Path, path: &Path, game_dir: PathBuf, raw: Raw) -> Found {
    let token = |s: &str| crate::loader::validate_token(s).is_ok();
    let problem = if raw.broken {
        Some(ImportProblem::InvalidMetadata)
    } else if !token(&raw.mc_version) {
        Some(ImportProblem::NoVersion)
    } else if raw.loader.is_none() {
        Some(ImportProblem::UnsupportedLoader)
    } else {
        None
    };
    let folder_name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let name = raw.name.trim();
    let loader = raw.loader.unwrap_or(Loader::Vanilla);
    Found {
        candidate: ImportCandidate {
            source,
            name: if name.is_empty() { folder_name } else { name.to_string() },
            mc_version: if token(&raw.mc_version) { raw.mc_version } else { String::new() },
            loader,
            loader_version: raw.loader_version.filter(|v| loader != Loader::Vanilla && token(v)),
            path: path.to_string_lossy().into_owned(),
            origin: origin.to_string_lossy().into_owned(),
            ram_mb: raw.ram_mb.filter(|m| *m > 0).map(|m| m.clamp(512, 65_536)),
            problem,
        },
        game_dir,
    }
}

/// A small text file of another launcher; `None` when absent, not a regular file or implausibly big.
fn read_capped(path: &Path) -> Option<Vec<u8>> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_METADATA {
        return None;
    }
    let mut out = Vec::new();
    std::fs::File::open(path).ok()?.take(MAX_METADATA).read_to_end(&mut out).ok()?;
    Some(out)
}

fn subdirs(dir: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && !p.file_name().is_some_and(|n| n.to_string_lossy().starts_with(['.', '_'])))
        .collect();
    out.sort();
    out
}

/// The single instance in `dir`, whatever launcher made it.
fn single(origin: &Path, dir: &Path) -> Option<Found> {
    if dir.join("instance.cfg").is_file() {
        return prism::read(origin, dir);
    }
    if dir.join("minecraftinstance.json").is_file() {
        return curseforge::read(origin, dir);
    }
    if dir.join("profile.json").is_file() {
        return modrinth::read_profile_json(origin, dir);
    }
    None
}

/// Everything found in `origin`: a single instance, a launcher's data folder or a folder of instances.
/// `scratch` is where a copy of the Modrinth database is opened.
fn scan_folder(origin: &Path, scratch: &Path, warnings: &mut Vec<String>) -> Vec<Found> {
    if let Some(one) = single(origin, origin) {
        return vec![one];
    }
    let parent_db = origin
        .parent()
        .filter(|p| origin.file_name().is_some_and(|n| n == "profiles") && p.join("app.db").is_file());
    if let Some(app) = parent_db.or_else(|| origin.join("app.db").is_file().then_some(origin)) {
        return modrinth::scan(origin, app, scratch, warnings);
    }
    if let Some(instances) = prism::instances_dir(origin) {
        return subdirs(&instances).iter().filter_map(|d| single(origin, d)).collect();
    }
    let found: Vec<Found> = subdirs(origin).iter().filter_map(|d| single(origin, d)).collect();
    if !found.is_empty() {
        return found;
    }
    ["instances", "Instances", "profiles", "minecraft/Instances"]
        .iter()
        .map(|s| origin.join(s))
        .filter(|d| d.is_dir())
        .map(|d| subdirs(&d).iter().filter_map(|d| single(origin, d)).collect::<Vec<_>>())
        .find(|v| !v.is_empty())
        .unwrap_or_default()
}

/// Where each launcher keeps its data by default on this system.
pub fn default_origins(data: Option<&Path>, home: Option<&Path>, documents: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(data) = data {
        for name in ["PrismLauncher", "multimc", "MultiMC", "ModrinthApp", "com.modrinth.theseus"] {
            out.push(data.join(name));
        }
    }
    if let Some(home) = home {
        out.push(home.join("curseforge/minecraft/Instances"));
        if cfg!(not(windows)) {
            out.push(home.join(".var/app/org.prismlauncher.PrismLauncher/data/PrismLauncher"));
            out.push(home.join(".var/app/com.modrinth.ModrinthApp/data/ModrinthApp"));
        }
    }
    if let Some(documents) = documents {
        out.push(documents.join("curseforge/minecraft/Instances"));
    }
    out
}

// ---------- copying ----------

/// Imports running in this process.
static ACTIVE: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

struct Active(PathBuf);

impl Active {
    fn new(dir: PathBuf) -> Self {
        ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).push(dir.clone());
        Self(dir)
    }

    fn holds(dir: &Path) -> bool {
        ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|d| d == dir)
    }
}

impl Drop for Active {
    fn drop(&mut self) {
        ACTIVE.lock().unwrap_or_else(|e| e.into_inner()).retain(|d| d != &self.0);
    }
}

struct Plan {
    /// (source, path relative to the game folder, size)
    files: Vec<(PathBuf, PathBuf, u64)>,
    bytes: u64,
    skipped: Vec<String>,
}

fn skip(plan: &mut Plan, rel: &Path) {
    if plan.skipped.len() < MAX_SKIPPED {
        plan.skipped.push(rel.to_string_lossy().replace('\\', "/"));
    }
}

/// Adds `src` (a file or a folder) to the plan. Symlinks and junctions are never followed: a pack
/// could otherwise make the copy walk into any folder of the player.
fn walk(src: &Path, rel: &Path, depth: usize, plan: &mut Plan) -> Result<()> {
    let meta = match std::fs::symlink_metadata(src) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(unreadable(rel, e)),
    };
    let kind = meta.file_type();
    if kind.is_symlink() || depth > MAX_DEPTH {
        skip(plan, rel);
    } else if kind.is_dir() {
        for entry in std::fs::read_dir(src).map_err(|e| unreadable(rel, e))? {
            let entry = entry.map_err(|e| unreadable(rel, e))?;
            walk(&entry.path(), &rel.join(entry.file_name()), depth + 1, plan)?;
        }
    } else if kind.is_file() && !rel.ends_with("session.lock") {
        // The game holds `session.lock` open and writes it again itself.
        if plan.files.len() >= MAX_ENTRIES {
            return Err(Error::import("import_too_big", "the instance has too many files"));
        }
        plan.bytes += meta.len();
        plan.files.push((src.to_path_buf(), rel.to_path_buf(), meta.len()));
    }
    Ok(())
}

fn unreadable(rel: &Path, e: std::io::Error) -> Error {
    Error::import("import_unreadable", format!("could not read {} (close the other launcher and the game): {e}", rel.display()))
}

fn plan(game_dir: &Path) -> Result<Plan> {
    let mut plan = Plan { files: Vec::new(), bytes: 0, skipped: Vec::new() };
    for name in FOLDERS.iter().chain(FILES) {
        walk(&game_dir.join(name), Path::new(name), 0, &mut plan)?;
    }
    Ok(plan)
}

/// The launcher's own folder must neither be copied from nor contain the source.
fn check_apart(source: &Path, own: &Path) -> Result<()> {
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let (source, own) = (real(source), real(own));
    if source.starts_with(&own) || own.starts_with(&source) {
        return Err(Error::import("import_unsafe", "that folder belongs to this launcher"));
    }
    Ok(())
}

fn has_room(free: Option<u64>, bytes: u64) -> bool {
    free.is_none_or(|free| free >= bytes.saturating_add(SPARE_BYTES))
}

/// Instance names are limited to 64 bytes.
fn fit_name(name: &str) -> String {
    let mut out = String::new();
    for c in name.trim().chars().filter(|c| !c.is_control()) {
        if out.len() + c.len_utf8() > 64 {
            break;
        }
        out.push(c);
    }
    if out.trim().is_empty() {
        "Imported".into()
    } else {
        out
    }
}

impl LauncherCore {
    /// Instances found in the other launchers' default folders, or in `folder` when the player picks one.
    pub async fn import_scan(&self, folder: Option<&Path>) -> Result<ImportScan> {
        let origins = match folder {
            Some(f) => {
                if !f.is_absolute() || !f.is_dir() {
                    return Err(Error::import("import_not_found", "that folder does not exist"));
                }
                vec![f.to_path_buf()]
            }
            None => default_origins(dirs::data_dir().as_deref(), dirs::home_dir().as_deref(), dirs::document_dir().as_deref()),
        };
        self.import_scan_origins(origins).await
    }

    async fn import_scan_origins(&self, origins: Vec<PathBuf>) -> Result<ImportScan> {
        let scratch = self.paths.cache();
        tokio::task::spawn_blocking(move || {
            let mut scan = ImportScan::default();
            let mut seen = HashSet::new();
            for origin in origins.iter().filter(|o| o.is_dir()) {
                for f in scan_folder(origin, &scratch, &mut scan.warnings) {
                    // Two default paths can be the same folder on a case-insensitive disk.
                    let key = std::fs::canonicalize(&f.candidate.path).unwrap_or_else(|_| PathBuf::from(&f.candidate.path));
                    if seen.insert(key) {
                        scan.candidates.push(f.candidate);
                    }
                }
            }
            scan.candidates.sort_by_key(|c| c.name.to_lowercase());
            scan
        })
        .await
        .map_err(|e| Error::Task(e.to_string()))
    }

    async fn import_find(&self, origin: &str, path: &str) -> Result<Found> {
        let (origin, path) = (PathBuf::from(origin), path.to_string());
        if !origin.is_absolute() {
            return Err(Error::import("import_not_found", "that instance is no longer there"));
        }
        let scratch = self.paths.cache();
        tokio::task::spawn_blocking(move || scan_folder(&origin, &scratch, &mut Vec::new()).into_iter().find(|f| f.candidate.path == path))
            .await
            .map_err(|e| Error::Task(e.to_string()))?
            .ok_or_else(|| Error::import("import_not_found", "that instance is no longer there"))
    }

    async fn import_plan(&self, game_dir: &Path) -> Result<(Plan, Option<u64>)> {
        check_apart(game_dir, self.paths.root())?;
        let (game_dir, root) = (game_dir.to_path_buf(), self.paths.root().to_path_buf());
        tokio::task::spawn_blocking(move || Ok((plan(&game_dir)?, crate::system::free_disk_bytes(&root))))
            .await
            .map_err(|e| Error::Task(e.to_string()))?
    }

    /// How much would be copied and whether it fits.
    pub async fn import_preview(&self, origin: &str, path: &str) -> Result<ImportPreview> {
        let found = self.import_find(origin, path).await?;
        let (plan, free) = self.import_plan(&found.game_dir).await?;
        let count = |first: &str, leaf: &dyn Fn(&Path) -> bool| {
            plan.files.iter().filter(|(_, rel, _)| rel.starts_with(first) && leaf(rel)).count() as u32
        };
        Ok(ImportPreview {
            files: plan.files.len() as u32,
            bytes: plan.bytes,
            free_bytes: free,
            enough_space: has_room(free, plan.bytes),
            worlds: count("saves", &|r| r.components().count() == 3 && r.ends_with("level.dat")),
            mods: count("mods", &|r| r.extension().is_some_and(|x| x.eq_ignore_ascii_case("jar"))),
            skipped: plan.skipped,
        })
    }

    /// Creates a new instance with a copy of the other one's worlds, mods, settings and packs.
    /// Progress stage `import`. A failure or a cancel removes the unfinished instance.
    pub async fn import_foreign(&self, origin: &str, path: &str, name: Option<&str>, tx: Option<ProgressTx>) -> Result<ImportDone> {
        let found = self.import_find(origin, path).await?;
        let c = found.candidate;
        if c.problem.is_some() {
            return Err(Error::import("import_unsupported", format!("\"{}\" uses a version or mod loader this launcher does not support", c.name)));
        }
        let (plan, free) = self.import_plan(&found.game_dir).await?;
        if !has_room(free, plan.bytes) {
            return Err(Error::import("import_no_space", format!("not enough disk space: {} MB are needed", (plan.bytes + SPARE_BYTES) / 1_048_576)));
        }
        let name = fit_name(name.filter(|n| !n.trim().is_empty()).unwrap_or(&c.name));
        let ram = c.ram_mb.map(|m| m.min(self.total_ram_mb().clamp(1024, u64::from(u32::MAX)) as u32));
        self.remove_abandoned_imports().await;
        let inst = self.create_instance_with(&name, &c.mc_version, c.loader, c.loader_version.clone(), ram).await?;
        let _active = Active::new(self.paths.instance_dir(&inst.id)?);
        match self.import_copy(&inst.id, &plan, tx).await {
            Ok(()) => Ok(ImportDone {
                instance: self.get_instance(&inst.id).await?,
                files: plan.files.len() as u32,
                bytes: plan.bytes,
                skipped: plan.skipped,
            }),
            Err(e) => {
                if let Err(clean) = instance::delete(&self.paths, &inst.id).await {
                    tracing::warn!("could not remove the unfinished import {}: {clean}", inst.id);
                }
                Err(e)
            }
        }
    }

    /// Half copies left by a launcher that was closed in the middle of an import.
    async fn remove_abandoned_imports(&self) {
        for id in instance::importing_ids(&self.paths).await {
            let running = self.paths.instance_dir(&id).is_ok_and(|d| Active::holds(&d));
            if !running {
                if let Err(e) = instance::delete(&self.paths, &id).await {
                    tracing::warn!("could not remove the unfinished import {id}: {e}");
                }
            }
        }
    }

    async fn import_copy(&self, id: &str, plan: &Plan, tx: Option<ProgressTx>) -> Result<()> {
        // Hidden until it is complete, so a crash never leaves a half copy in the list.
        instance::mark_importing(&self.paths, id).await?;
        let game = self.paths.game_dir(id)?;
        let total = plan.files.len() as u64;
        let mut bytes_done = 0u64;
        for (i, (from, rel, size)) in plan.files.iter().enumerate() {
            self.control.ready().await?;
            let to = game.join(rel);
            if let Some(parent) = to.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            tokio::fs::copy(from, &to).await.map_err(|e| unreadable(rel, e))?;
            bytes_done += size;
            let done = i as u64 + 1;
            // Thousands of small files must not flood the window.
            if done.is_multiple_of(20) || done == total || *size > 8 * 1_048_576 {
                if let Some(tx) = &tx {
                    let _ = tx.send(Progress {
                        stage: "import".into(),
                        files_done: done,
                        files_total: total,
                        bytes_done,
                        bytes_total: plan.bytes,
                        ..Progress::default()
                    });
                }
            }
        }
        instance::unmark_importing(&self.paths, id).await
    }
}
