//! "Fix it": safe actions for the causes the diagnosis recognizes. Nothing here deletes anything
//! the player has: files that get in the way are renamed. An action is only run when a fresh
//! diagnosis still proposes it.

use std::collections::BTreeMap;
use std::io::Read;
use std::net::TcpListener;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::diagnosis::{Cause, Finding};
use crate::error::{Error, Result};
use crate::help::{RamAdvice, TargetKind};
use crate::modmeta::{jar_files, jar_info, mod_ids};
use crate::instance::{Instance, Loader};
use crate::curseforge::ReleaseType;
use crate::serversync::exclude_mods;
use crate::util::now_ms;
use crate::{hosting, instance, CfKind, LauncherCore};

const DISABLED: &str = ".disabled";
const JAVA_MAJORS: std::ops::RangeInclusive<u32> = 8..=25;
const MAX_DEPENDENCIES: usize = 3;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum FixAction {
    /// Give more or less memory.
    SetMemory { ram_mb: u32, current_mb: u32 },
    /// Drop the Java picked by hand for an instance.
    UseAutomaticJava,
    /// Run with this Java (downloaded from Mojang if needed).
    UseJava { major: u32 },
    /// Remove the extra Java options of an instance.
    ResetJvmArgs { previous: String },
    /// Download a missing mod from Modrinth (with what it requires).
    InstallDependency { mod_id: String, project_id: String, title: String, version_id: String, version: String },
    /// The missing mod is already there, turned off.
    EnableMod { file: String },
    /// Turn mods off by renaming them to `.jar.disabled`.
    DisableMods { files: Vec<String> },
    /// Set an empty or zeroed config file aside so the mod writes a new one.
    ResetConfig { file: String },
    ChangePort { from: u16, to: u16 },
    /// Write `eula.txt` again (the host accepted the EULA when creating the server).
    RestoreEula,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fix {
    /// Stable for the same problem: what `apply_fix` receives back.
    pub id: String,
    pub cause: Cause,
    pub action: FixAction,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FixResult {
    pub fix: Fix,
    /// Files that were added or renamed.
    pub changed: Vec<String>,
}

fn fix(cause: Cause, key: impl std::fmt::Display, action: FixAction) -> Fix {
    let cause_name = serde_json::to_value(cause).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
    Fix { id: format!("{cause_name}:{key}"), cause, action }
}

fn name_of(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The new amount for a server or game that ran out of memory, if there is room for more.
fn more_memory(a: &RamAdvice) -> Option<u32> {
    let grown = (a.current_mb.saturating_add(a.current_mb / 2) / 256 * 256).max(a.recommended_mb);
    let new = grown.min(a.budget_mb);
    (new >= a.current_mb.saturating_add(256)).then_some(new)
}

/// The new amount when Java could not even reserve what was asked.
fn less_memory(a: &RamAdvice) -> Option<u32> {
    let new = (a.current_mb / 4 * 3 / 256 * 256).min(a.recommended_mb).max(1024);
    (new < a.current_mb).then_some(new)
}

/// Running out of memory is never fixed by giving less: a figure that does not go up is refused.
fn memory_fix_is_safe(cause: Cause, ram_mb: u32, current_mb: u32) -> bool {
    cause != Cause::OutOfMemory || ram_mb > current_mb
}

/// Where Modrinth is likely to have the mod that goes by this id.
fn slugs(mod_id: &str) -> Vec<String> {
    let alias = match mod_id {
        "fabric" | "fabric-api-base" => Some("fabric-api"),
        "architectury" => Some("architectury-api"),
        "cloth_config" | "cloth-config2" => Some("cloth-config"),
        "yet_another_config_lib_v3" | "yet_another_config_lib" => Some("yacl"),
        "kotlinforforge" => Some("kotlin-for-forge"),
        "puzzleslib" => Some("puzzles-lib"),
        "bookshelf" => Some("bookshelf-lib"),
        "forgeconfigapiport" => Some("forge-config-api-port"),
        // The modules of Fabric API are declared one by one.
        m if m.starts_with("fabric-") && m.rsplit_once("-v").is_some_and(|(_, v)| v.parse::<u32>().is_ok()) => Some("fabric-api"),
        _ => None,
    };
    if let Some(a) = alias {
        return vec![a.to_string()];
    }
    let mut out = vec![mod_id.to_string()];
    if mod_id.contains('_') {
        out.push(mod_id.replace('_', "-"));
    }
    out
}

fn disabled_jars(mods: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(mods) else { return Vec::new() };
    let mut out: Vec<PathBuf> =
        rd.flatten().map(|e| e.path()).filter(|p| name_of(p).to_ascii_lowercase().ends_with(".jar.disabled")).collect();
    out.sort();
    out
}

/// Numbers of a version string, to tell which of two copies of a mod is newer.
fn version_key(info: Option<String>) -> Vec<u64> {
    let version = info.and_then(|i| i.split_once(' ').map(|(_, v)| v.to_string())).unwrap_or_default();
    version.split(|c: char| !c.is_ascii_digit()).filter_map(|n| n.parse().ok()).collect()
}

/// Jars to turn off so each mod is there once: all but the newest of each id.
fn extra_copies(dir: &Path) -> Vec<String> {
    let mut by_id: BTreeMap<String, Vec<PathBuf>> = BTreeMap::new();
    for jar in jar_files(dir) {
        if let Some(id) = mod_ids(&jar).into_iter().next() {
            by_id.entry(id).or_default().push(jar);
        }
    }
    let mut out = Vec::new();
    for mut copies in by_id.into_values().filter(|c| c.len() > 1) {
        copies.sort_by_cached_key(|p| (version_key(jar_info(p)), std::fs::metadata(p).and_then(|m| m.modified()).ok()));
        copies.pop();
        out.extend(copies.iter().map(|p| name_of(p)));
    }
    out
}

/// Jars named by the log, by file name or by the mod id they declare.
fn named_jars(dir: &Path, named: &[String]) -> Vec<String> {
    jar_files(dir)
        .into_iter()
        .filter(|jar| named.iter().any(|n| n.eq_ignore_ascii_case(&name_of(jar))) || mod_ids(jar).iter().any(|i| named.contains(i)))
        .map(|p| name_of(&p))
        .collect()
}

fn broken_jars(dir: &Path) -> Vec<String> {
    jar_files(dir)
        .into_iter()
        .filter(|p| std::fs::File::open(p).is_ok_and(|f| zip::ZipArchive::new(f).is_err()))
        .map(|p| name_of(&p))
        .collect()
}

/// Config files the log names that are certainly damaged: empty or full of zero bytes.
fn blank_configs(dir: &Path, named: &[String]) -> Vec<String> {
    let blank = |p: &Path| {
        let mut data = Vec::new();
        std::fs::File::open(p).and_then(|f| f.take(1024 * 1024).read_to_end(&mut data)).is_ok() && data.iter().all(|b| *b == 0)
    };
    named
        .iter()
        .filter(|n| !n.to_ascii_lowercase().ends_with(".jar") && !n.contains(['/', '\\', ':']) && !n.starts_with('.'))
        .filter(|n| {
            let path = dir.join("config").join(n);
            path.is_file() && blank(&path)
        })
        .map(|n| format!("config/{n}"))
        .collect()
}

/// Renames `dir/rel` to `rel + suffix`, never over another file. Returns the new name.
fn set_aside(dir: &Path, rel: &str, suffix: &str) -> std::io::Result<String> {
    let mut next = format!("{rel}{suffix}");
    if dir.join(&next).exists() {
        next = format!("{rel}.{}{suffix}", now_ms());
    }
    std::fs::rename(dir.join(rel), dir.join(&next))?;
    Ok(next)
}

fn free_port(taken: &[u16]) -> Option<u16> {
    (hosting::DEFAULT_PORT..hosting::DEFAULT_PORT + 200).find(|p| !taken.contains(p) && TcpListener::bind(("0.0.0.0", *p)).is_ok())
}

/// What a fix works on.
struct Target {
    /// Folder holding `mods/` and `config/`.
    dir: PathBuf,
    server: Option<hosting::HostedServer>,
    /// The instance itself, or the one the server follows.
    instance: Option<Instance>,
}

impl LauncherCore {
    async fn fix_target(&self, kind: TargetKind, id: &str) -> Result<Target> {
        match kind {
            TargetKind::Instance => {
                let inst = instance::get(self.paths(), id).await?;
                Ok(Target { dir: self.paths().game_dir(id)?, server: None, instance: Some(inst) })
            }
            TargetKind::Server => {
                let server = hosting::get(self.paths(), id).await?;
                let instance = match &server.source_instance_id {
                    Some(i) => instance::get(self.paths(), i).await.ok(),
                    None => None,
                };
                Ok(Target { dir: hosting::server_dir(self.paths(), id)?, server: Some(server), instance })
            }
        }
    }

    /// What can be fixed for the problems the diagnosis finds now.
    pub async fn fix_plan(&self, kind: TargetKind, id: &str, console: Vec<String>) -> Result<Vec<Fix>> {
        let report = self.diagnose(kind, id, console).await?;
        let target = self.fix_target(kind, id).await?;
        let mut out: Vec<Fix> = Vec::new();
        for finding in &report.analysis.findings {
            for f in self.fixes_for(kind, id, &target, finding).await? {
                if !out.iter().any(|o| o.id == f.id) {
                    out.push(f);
                }
            }
        }
        Ok(out)
    }

    async fn fixes_for(&self, kind: TargetKind, id: &str, t: &Target, finding: &Finding) -> Result<Vec<Fix>> {
        let cause = finding.cause;
        let mut out = Vec::new();
        match cause {
            Cause::OutOfMemory | Cause::MemoryTooHigh => {
                let advice = self.ram_advice(kind, id).await?;
                let new = if cause == Cause::OutOfMemory { more_memory(&advice) } else { less_memory(&advice) };
                out.extend(new.map(|ram_mb| fix(cause, "memory", FixAction::SetMemory { ram_mb, current_mb: advice.current_mb })));
            }
            Cause::WrongJava => {
                let needed = finding.java_needed.filter(|m| JAVA_MAJORS.contains(m));
                match (&t.server, &t.instance) {
                    (Some(server), _) => {
                        if let Some(major) = needed.filter(|m| server.java_major != Some(*m)) {
                            out.push(fix(cause, "java", FixAction::UseJava { major }));
                        }
                    }
                    (None, Some(inst)) => {
                        let unknown_option = finding.evidence.iter().any(|l| l.contains("Unrecognized VM option"));
                        if let Some(args) = inst.jvm_args.as_deref().filter(|a| unknown_option && !a.trim().is_empty()) {
                            out.push(fix(cause, "jvm-args", FixAction::ResetJvmArgs { previous: args.to_string() }));
                        } else if inst.java_path.is_some() {
                            out.push(fix(cause, "auto-java", FixAction::UseAutomaticJava));
                        } else if let Some(major) = needed {
                            out.push(fix(cause, "java", FixAction::UseJava { major }));
                        }
                    }
                    (None, None) => {}
                }
            }
            Cause::MissingDependency => {
                let Some(inst) = t.instance.as_ref().filter(|i| i.loader != Loader::Vanilla) else { return Ok(out) };
                let game_mods = self.paths().game_dir(&inst.id)?.join("mods");
                let off = disabled_jars(&game_mods);
                for mod_id in finding.mods.iter().take(MAX_DEPENDENCIES) {
                    if let Some(jar) = off.iter().find(|j| mod_ids(j).contains(mod_id)) {
                        out.push(fix(cause, mod_id, FixAction::EnableMod { file: name_of(jar) }));
                    } else if let Some(action) = self.find_dependency(mod_id, inst).await {
                        out.push(fix(cause, mod_id, action));
                    }
                }
            }
            Cause::DuplicateMods => {
                let files = extra_copies(&t.dir);
                if !files.is_empty() {
                    out.push(fix(cause, "duplicates", FixAction::DisableMods { files }));
                }
            }
            Cause::ClientOnlyOnServer => {
                let files = named_jars(&t.dir, &finding.mods);
                if t.server.is_some() && !files.is_empty() {
                    out.push(fix(cause, "client-only", FixAction::DisableMods { files }));
                }
            }
            Cause::CorruptFile => {
                let files = broken_jars(&t.dir);
                if !files.is_empty() {
                    out.push(fix(cause, "broken-jars", FixAction::DisableMods { files }));
                }
                for file in blank_configs(&t.dir, &finding.mods) {
                    out.push(fix(cause, file.clone(), FixAction::ResetConfig { file }));
                }
            }
            Cause::PortInUse => {
                if let Some(server) = &t.server {
                    let taken: Vec<u16> = hosting::list(self.paths()).await?.iter().map(|s| s.port).collect();
                    if let Some(to) = free_port(&taken) {
                        out.push(fix(cause, "port", FixAction::ChangePort { from: server.port, to }));
                    }
                }
            }
            Cause::Eula => {
                let accepted = std::fs::read_to_string(t.dir.join("eula.txt")).is_ok_and(|e| e.lines().any(|l| l.trim() == "eula=true"));
                if t.server.is_some() && !accepted {
                    out.push(fix(cause, "eula", FixAction::RestoreEula));
                }
            }
            Cause::IncompatibleMods | Cause::MissingChannel | Cause::GraphicsDriver => {}
        }
        Ok(out)
    }

    /// The missing mod on Modrinth, only when it has a build for this loader and version.
    /// Being offline or not finding it just means there is no button.
    async fn find_dependency(&self, mod_id: &str, inst: &Instance) -> Option<FixAction> {
        for slug in slugs(mod_id) {
            if !slug.chars().all(|c| c.is_ascii_alphanumeric() || "-_".contains(c)) {
                continue;
            }
            let Ok(project) = self.mr_get(&format!("/project/{slug}")).await else { continue };
            if project["project_type"].as_str() != Some("mod") {
                continue;
            }
            let project_id = project["id"].as_str()?.to_string();
            let versions = self.mr_list_versions(&project_id, Some(&inst.mc_version), Some(inst.loader)).await.ok()?;
            let chosen = versions.iter().find(|v| v.release_type == ReleaseType::Release).or_else(|| versions.first())?;
            return Some(FixAction::InstallDependency {
                mod_id: mod_id.to_string(),
                title: project["title"].as_str().unwrap_or(&slug).to_string(),
                project_id,
                version_id: chosen.id.clone(),
                version: chosen.version_number.clone(),
            });
        }
        None
    }

    /// Runs the fix `fix_id` if the diagnosis still proposes it. The game or server must be stopped.
    pub async fn apply_fix(&self, kind: TargetKind, id: &str, fix_id: &str, console: Vec<String>) -> Result<FixResult> {
        let chosen = self
            .fix_plan(kind, id, console)
            .await?
            .into_iter()
            .find(|f| f.id == fix_id)
            .ok_or_else(|| Error::auth("fix_outdated", "this problem changed, look at the diagnosis again"))?;
        let t = self.fix_target(kind, id).await?;
        let mut changed = Vec::new();
        match &chosen.action {
            FixAction::SetMemory { ram_mb, current_mb } => {
                if !memory_fix_is_safe(chosen.cause, *ram_mb, *current_mb) {
                    return Err(Error::auth("fix_outdated", "this problem changed, look at the diagnosis again"));
                }
                match &t.server {
                    Some(_) => hosting::set_ram(self.paths(), id, *ram_mb).await?,
                    None => {
                        let mut inst = instance::get(self.paths(), id).await?;
                        inst.ram_mb = *ram_mb;
                        // A profile would be shown as still in force.
                        inst.perf_profile = None;
                        self.update_instance(inst).await?;
                    }
                }
            }
            FixAction::UseAutomaticJava => {
                let mut inst = instance::get(self.paths(), id).await?;
                inst.java_path = None;
                self.update_instance(inst).await?;
            }
            FixAction::UseJava { major } => {
                let java = self.ensure_java_major(*major, None).await?;
                match &t.server {
                    Some(_) => hosting::set_java_major(self.paths(), id, Some(*major)).await?,
                    None => {
                        let mut inst = instance::get(self.paths(), id).await?;
                        inst.java_path = Some(java.path);
                        self.update_instance(inst).await?;
                    }
                }
            }
            FixAction::ResetJvmArgs { .. } => {
                let mut inst = instance::get(self.paths(), id).await?;
                inst.jvm_args = None;
                self.update_instance(inst).await?;
            }
            FixAction::InstallDependency { project_id, version_id, .. } => {
                let source = t.instance.as_ref().ok_or_else(|| Error::Invalid("there is no instance to add the mod to".into()))?;
                let done = self.mr_install(&source.id, project_id, Some(version_id), CfKind::Mods, None).await?;
                if let Some(failed) = done.failed_files.first() {
                    return Err(Error::auth("dependency_failed", format!("{}: {}", failed.name, failed.reason)));
                }
                changed.extend(done.installed.into_iter().map(|m| format!("mods/{}", m.file_name)));
                if t.server.is_some() {
                    let report = self.server_sync_mods(id, None).await?;
                    changed.extend(report.added.into_iter().chain(report.updated).map(|n| format!("mods/{n}")));
                }
            }
            FixAction::EnableMod { file } => {
                // The disabled jar lives in the instance; a server receives it through the sync.
                let source = t.instance.as_ref().ok_or_else(|| Error::Invalid("there is no instance holding the mod".into()))?;
                let mods = self.paths().game_dir(&source.id)?.join("mods");
                let on = file.strip_suffix(DISABLED).unwrap_or(file);
                if mods.join(on).exists() {
                    return Err(Error::Invalid(format!("{on} is already there")));
                }
                std::fs::rename(mods.join(file), mods.join(on))?;
                changed.push(format!("mods/{on}"));
                if t.server.is_some() {
                    self.server_sync_mods(id, None).await?;
                }
            }
            FixAction::DisableMods { files } => {
                for file in files {
                    changed.push(format!("mods/{}", set_aside(&t.dir.join("mods"), file, DISABLED)?));
                }
                if t.server.is_some() {
                    // Jars with a broken copy on the server come back from the instance.
                    let keep_out = chosen.cause != Cause::CorruptFile;
                    exclude_mods(&t.dir, files, keep_out).await?;
                }
            }
            FixAction::ResetConfig { file } => changed.push(set_aside(&t.dir, file, &format!(".broken-{}", now_ms()))?),
            FixAction::ChangePort { to, .. } => hosting::set_port(self.paths(), id, *to).await?,
            FixAction::RestoreEula => {
                hosting::write_eula(&t.dir).await?;
                changed.push("eula.txt".into());
            }
        }
        Ok(FixResult { fix: chosen, changed })
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use sha1::{Digest, Sha1};

    use super::*;
    use crate::mock::{self, Req, Resp};

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("litoral-fix-{tag}-{}", now_ms()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn jar(id: &str, version: &str) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        w.start_file("fabric.mod.json", zip::write::SimpleFileOptions::default()).unwrap();
        w.write_all(format!(r#"{{"id":"{id}","version":"{version}"}}"#).as_bytes()).unwrap();
        w.finish().unwrap().into_inner()
    }

    fn log(game: &Path, text: &str) {
        std::fs::create_dir_all(game.join("logs")).unwrap();
        std::fs::write(game.join("logs/latest.log"), text).unwrap();
    }

    #[test]
    fn memory_goes_up_within_the_budget_and_down_when_it_did_not_fit() {
        let advice = |current_mb, recommended_mb, budget_mb| RamAdvice {
            total_mb: 0, mod_count: 0, current_mb, recommended_mb, together_mb: 0, budget_mb, partner_id: None, partner_name: None, partner_mb: None, over: false,
        };
        assert_eq!(more_memory(&advice(2048, 6144, 12288)), Some(6144));
        assert_eq!(more_memory(&advice(8192, 6144, 12288)), Some(12288));
        assert_eq!(more_memory(&advice(12288, 6144, 12288)), None, "nothing left to give");
        assert_eq!(less_memory(&advice(16384, 6144, 12288)), Some(6144));
        assert_eq!(less_memory(&advice(1024, 6144, 12288)), None);
    }

    /// A 12 GB game that ran out of memory on a PC with a 12 GB budget has nothing to gain: no fix, never a cut.
    #[test]
    fn running_out_of_memory_never_lowers_what_the_target_already_has() {
        let advice = |current_mb, recommended_mb, budget_mb| RamAdvice {
            total_mb: 0, mod_count: 0, current_mb, recommended_mb, together_mb: 0, budget_mb, partner_id: None, partner_name: None, partner_mb: None, over: false,
        };
        // More than the recommendation and the budget allows: nothing is offered.
        assert_eq!(more_memory(&advice(12288, 10752, 12288)), None);
        assert_eq!(more_memory(&advice(16384, 10752, 12288)), None, "already over the budget");
        // More than recommended but with room left: it only goes up.
        for current in [4096u32, 6144, 8192, 10240] {
            let new = more_memory(&advice(current, 4096, 12288)).expect("room to grow");
            assert!(new > current, "{current} -> {new}");
        }
        assert!(memory_fix_is_safe(Cause::OutOfMemory, 8192, 6144));
        assert!(!memory_fix_is_safe(Cause::OutOfMemory, 6144, 12288), "never a cut for OutOfMemory");
        assert!(!memory_fix_is_safe(Cause::OutOfMemory, 6144, 6144));
        assert!(memory_fix_is_safe(Cause::MemoryTooHigh, 6144, 16384), "lowering is the point of MemoryTooHigh");
    }

    #[tokio::test]
    async fn a_missing_dependency_is_found_installed_and_nothing_else_changes() {
        let dir = tmp("dep");
        let body = jar("curios", "9.0");
        let sha = hex::encode(Sha1::digest(&body));
        let base = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let b = base.clone();
        let srv = mock::start(move |r: &Req| {
            let path = r.path.split('?').next().unwrap_or("");
            let version = serde_json::json!({ "id": "VER1", "version_number": "9.0", "version_type": "release", "name": "Curios 9",
                "date_published": "", "game_versions": ["1.21.1"], "loaders": ["fabric"], "dependencies": [],
                "files": [{ "primary": true, "filename": "curios-9.0.jar", "url": format!("{}/curios.jar", b.lock().unwrap()), "size": body.len(), "hashes": { "sha1": sha } }] });
            match path {
                "/project/curios" | "/project/PROJ" => Resp::json(serde_json::json!({ "id": "PROJ", "title": "Curios", "project_type": "mod" })),
                "/project/PROJ/version" => Resp::json(serde_json::json!([version])),
                "/version/VER1" => Resp::json(version),
                "/curios.jar" => Resp::bytes(body.clone()),
                _ => Resp::status(404),
            }
        })
        .await;
        *base.lock().unwrap() = srv.base.clone();
        let cf = crate::CfClient::with_base(&srv.base, &dir.join("data"), Some("k")).unwrap();
        let core = LauncherCore::new(Some(dir.join("data"))).await.unwrap().with_curseforge(cf).with_modrinth_base(&srv.base);
        let inst = core.create_instance("Pack", "1.21.1", Loader::Fabric, Some(2048)).await.unwrap();
        let game = core.paths().game_dir(&inst.id).unwrap();
        std::fs::create_dir_all(game.join("mods")).unwrap();
        std::fs::write(game.join("mods/artifacts.jar"), jar("artifacts", "1")).unwrap();
        log(&game, "Incompatible mods found!\n - Mod 'Artifacts' (artifacts) 1 requires any version of 'Curios' (curios), which is missing!");

        let plan = core.fix_plan(TargetKind::Instance, &inst.id, Vec::new()).await.unwrap();
        assert_eq!(plan.len(), 1, "{plan:?}");
        assert!(matches!(&plan[0].action, FixAction::InstallDependency { mod_id, .. } if mod_id == "curios"));
        let done = core.apply_fix(TargetKind::Instance, &inst.id, &plan[0].id, Vec::new()).await.unwrap();
        assert_eq!(done.changed, ["mods/curios-9.0.jar"]);
        assert!(game.join("mods/artifacts.jar").is_file() && game.join("mods/curios-9.0.jar").is_file());
        let stale = core.apply_fix(TargetKind::Instance, &inst.id, "out_of_memory:memory", Vec::new()).await;
        assert!(stale.unwrap_err().to_string().contains("fix_outdated"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn duplicates_and_blank_configs_are_renamed_never_deleted() {
        let dir = tmp("dup");
        let core = LauncherCore::new(Some(dir.clone())).await.unwrap();
        let inst = core.create_instance("Pack", "1.21.1", Loader::Fabric, Some(2048)).await.unwrap();
        let game = core.paths().game_dir(&inst.id).unwrap();
        std::fs::create_dir_all(game.join("mods")).unwrap();
        std::fs::create_dir_all(game.join("config")).unwrap();
        std::fs::write(game.join("mods/jei-2.jar"), jar("jei", "1.10.0")).unwrap();
        std::fs::write(game.join("mods/jei-old.jar"), jar("jei", "1.9.0")).unwrap();
        std::fs::write(game.join("config/create.toml"), [0u8; 64]).unwrap();
        std::fs::write(game.join("config/keep.toml"), b"a=1").unwrap();
        log(&game, "Found duplicate mods:\n\tMod ID: 'jei' from mod files: jei-old.jar, jei-2.jar\ncom.electronwill.nightconfig.core.io.ParsingException: create.toml keep.toml");

        let plan = core.fix_plan(TargetKind::Instance, &inst.id, Vec::new()).await.unwrap();
        for f in &plan {
            core.apply_fix(TargetKind::Instance, &inst.id, &f.id, Vec::new()).await.unwrap();
        }
        assert!(game.join("mods/jei-2.jar").is_file());
        assert!(game.join("mods/jei-old.jar.disabled").is_file(), "{plan:?}");
        assert!(!game.join("config/create.toml").exists() && game.join("config/keep.toml").is_file());
        assert_eq!(std::fs::read_dir(game.join("config")).unwrap().count(), 2, "the blank file is kept under another name");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// What another player types must never become a download.
    #[test]
    fn chat_cannot_propose_a_dependency() {
        let forged = "Mod 'A' (a) 1 requires any version of 'B' (evilmod), which is missing!";
        for prefix in ["[1:00] [Render thread/INFO]: [System] [CHAT] <Bob> ", "[1:00] [Server thread/INFO]: <Bob> ", "[1:00] [Server thread/INFO]: * Bob ", "[12:00:00 INFO]: [Not Secure] <Bob> "] {
            let found = crate::diagnosis::analyze(crate::diagnosis::Side::Game, "", &format!("{prefix}{forged}"), "");
            assert!(found.findings.is_empty(), "{prefix}");
        }
    }

    #[test]
    fn dependency_ids_map_to_their_modrinth_slugs() {
        assert_eq!(slugs("fabric-resource-loader-v0"), ["fabric-api"]);
        assert_eq!(slugs("cloth_config"), ["cloth-config"]);
        assert_eq!(slugs("some_lib"), ["some_lib", "some-lib"]);
    }
}
