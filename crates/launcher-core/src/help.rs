//! "Why did it close?", the diagnostic zip and the memory advice of an instance or a hosted server.

use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::Serialize;

use crate::diagnosis::{analyze, Analysis, Side};
use crate::error::{Error, Result};
use crate::instance::Loader;
use crate::profiles::{recommend, PerfProfile};
use crate::redact::Redactor;
use crate::{hosting, instance, yggdrasil, LauncherCore};

const MAX_READ: u64 = 2 * 1024 * 1024;
/// A crash report this much older than the last log belongs to an earlier session.
const STALE: Duration = Duration::from_secs(300);
const MAX_CRASHES: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TargetKind {
    Instance,
    Server,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    #[serde(flatten)]
    pub analysis: Analysis,
    /// Names of the files that were read.
    pub sources: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RamAdvice {
    pub total_mb: u64,
    pub mod_count: u32,
    pub current_mb: u32,
    /// What this one needs when it runs alone.
    pub recommended_mb: u32,
    /// What to give it while its partner (client or server) also runs.
    pub together_mb: u32,
    /// Memory left for Minecraft once the system has its share.
    pub budget_mb: u32,
    pub partner_id: Option<String>,
    pub partner_name: Option<String>,
    pub partner_mb: Option<u32>,
    /// Both at once, as configured now, do not fit.
    pub over: bool,
}

pub fn advise(total_mb: u64, mod_count: u32, current_mb: u32, partner: Option<(String, u32)>) -> RamAdvice {
    let total = total_mb.min(u64::from(u32::MAX)) as u32;
    let reserve = if total >= 15 * 1024 { 4096 } else { 3072 };
    let budget = total.saturating_sub(reserve).max(2048) / 256 * 256;
    let recommended = recommend(PerfProfile::Balanced, total_mb, mod_count, 21).ram_mb.min(budget);
    let partner_mb = partner.as_ref().map(|p| p.1);
    let together = match partner_mb {
        // The partner keeps what it has, unless that is more than half.
        Some(other) => (recommended.min(budget.saturating_sub(other).max(budget / 2)) / 256 * 256).max(2048),
        None => recommended,
    };
    RamAdvice {
        total_mb,
        mod_count,
        current_mb,
        recommended_mb: recommended,
        together_mb: together,
        budget_mb: budget,
        partner_id: None,
        partner_name: partner.map(|p| p.0),
        partner_mb,
        over: partner_mb.is_some_and(|p| current_mb.saturating_add(p) > budget),
    }
}

/// The folder of the game or the server.
fn folder(core: &LauncherCore, kind: TargetKind, id: &str) -> Result<PathBuf> {
    match kind {
        TargetKind::Instance => core.paths().game_dir(id),
        TargetKind::Server => hosting::server_dir(core.paths(), id),
    }
}

/// The last `MAX_READ` bytes of a file; empty when it cannot be read.
fn tail(path: &Path) -> String {
    let read = || -> std::io::Result<Vec<u8>> {
        let mut f = fs::File::open(path)?;
        let len = f.metadata()?.len();
        f.seek(SeekFrom::Start(len.saturating_sub(MAX_READ)))?;
        let mut out = Vec::new();
        f.take(MAX_READ).read_to_end(&mut out)?;
        Ok(out)
    };
    String::from_utf8_lossy(&read().unwrap_or_default()).into_owned()
}

fn modified(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|m| m.modified()).ok()
}

/// Crash reports and Java's own `hs_err` files, newest first.
fn crash_files(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<(SystemTime, PathBuf)> = Vec::new();
    for (sub, prefix, ext) in [("crash-reports", "", "txt"), ("", "hs_err_pid", "log")] {
        let Ok(rd) = fs::read_dir(dir.join(sub)) else { continue };
        for path in rd.flatten().map(|e| e.path()) {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            if name.starts_with(prefix) && path.extension().is_some_and(|e| e == ext) {
                out.extend(modified(&path).map(|t| (t, path.clone())));
            }
        }
    }
    out.sort_by_key(|f| std::cmp::Reverse(f.0));
    out.into_iter().map(|o| o.1).take(MAX_CRASHES).collect()
}

/// `hs_err` files list the environment variables: that part is not needed.
fn crash_text(path: &Path) -> String {
    let text = tail(path);
    match text.find("Environment Variables:") {
        Some(at) => text[..at].to_string(),
        None => text,
    }
}

fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn diagnose_dir(dir: &Path, side: Side, console: &str) -> Report {
    let log_path = dir.join("logs").join("latest.log");
    let log_time = modified(&log_path);
    let crash = crash_files(dir).into_iter().next().filter(|c| match (modified(c), log_time) {
        (Some(c), Some(l)) => c + STALE >= l,
        _ => true,
    });
    let log = tail(&log_path);
    let mut sources = Vec::new();
    if let Some(c) = &crash {
        sources.push(file_name(c));
    }
    if !log.is_empty() {
        sources.push("latest.log".to_string());
    }
    let crash = crash.map(|c| crash_text(&c)).unwrap_or_default();
    Report { analysis: analyze(side, &crash, &log, console), sources }
}

/// `modid version` of a jar, from the metadata of its loader.
pub(crate) fn jar_info(path: &Path) -> Option<String> {
    let mut zip = zip::ZipArchive::new(fs::File::open(path).ok()?).ok()?;
    let mut entry = |name: &str| -> Option<String> {
        let mut text = String::new();
        zip.by_name(name).ok()?.take(256 * 1024).read_to_string(&mut text).ok()?;
        Some(text)
    };
    if let Some(json) = entry("quilt.mod.json") {
        let v: serde_json::Value = serde_json::from_str(&json).ok()?;
        let q = &v["quilt_loader"];
        return Some(format!("{} {}", q["id"].as_str()?, q["version"].as_str().unwrap_or("?")));
    }
    if let Some(json) = entry("fabric.mod.json") {
        let v: serde_json::Value = serde_json::from_str(&json).ok()?;
        return Some(format!("{} {}", v["id"].as_str()?, v["version"].as_str().unwrap_or("?")));
    }
    let toml = entry("META-INF/neoforge.mods.toml").or_else(|| entry("META-INF/mods.toml"))?;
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
        version = entry("META-INF/MANIFEST.MF")
            .and_then(|m| m.lines().find_map(|l| l.strip_prefix("Implementation-Version:").map(|v| v.trim().to_string())))
            .unwrap_or_else(|| "?".into());
    }
    Some(format!("{id} {version}"))
}

pub(crate) fn jar_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(rd) = fs::read_dir(dir.join("mods")) else { return Vec::new() };
    let mut out: Vec<PathBuf> =
        rd.flatten().map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("jar"))).collect();
    out.sort();
    out
}

fn mod_list(dir: &Path) -> String {
    let lines: Vec<String> = jar_files(dir)
        .iter()
        .map(|p| format!("{} | {}", file_name(p), jar_info(p).unwrap_or_else(|| "unknown".into())))
        .collect();
    format!("{} mods\n{}\n", lines.len(), lines.join("\n"))
}

fn specs() -> String {
    use sysinfo::System;
    let mut sys = System::new();
    sys.refresh_cpu_all();
    let cpu = sys.cpus().first().map(|c| c.brand().trim().to_string()).unwrap_or_default();
    format!(
        "OS: {}\nArchitecture: {}\nCPU: {cpu} ({} threads)\nRAM: {} MB\nLauncher: {}\n",
        System::long_os_version().unwrap_or_else(|| std::env::consts::OS.to_string()),
        std::env::consts::ARCH,
        sys.cpus().len(),
        crate::total_ram_mb(),
        crate::launch::LAUNCHER_VERSION,
    )
}

/// Writes the zip. Everything in it goes through the redactor.
fn write_zip(dir: &Path, side: Side, about: &str, console: &str, mut redactor: Redactor, dest: &Path) -> Result<u32> {
    let report = diagnose_dir(dir, side, console);
    let log = tail(&dir.join("logs").join("latest.log"));
    let crashes: Vec<(String, String)> =
        crash_files(dir).iter().map(|p| (file_name(p), crash_text(p))).collect();
    // Names found in any file are removed from all of them.
    for text in [log.as_str(), console].into_iter().chain(crashes.iter().map(|c| c.1.as_str())) {
        redactor.learn(text);
    }
    let causes = serde_json::to_string_pretty(&report.analysis)?;
    let mut entries = vec![
        ("report.txt".to_string(), redactor.text(&format!("{about}\n{}\nDiagnosis:\n{causes}\n", specs()))),
        ("mods.txt".to_string(), redactor.names_only(&mod_list(dir))),
    ];
    if !log.is_empty() {
        entries.push(("latest.log".into(), redactor.text(&log)));
    }
    if !console.trim().is_empty() {
        entries.push(("console.log".into(), redactor.text(console)));
    }
    for (name, text) in crashes {
        entries.push((format!("crash/{}", redactor.names_only(&name)), redactor.text(&text)));
    }
    let bad = |e: zip::result::ZipError| Error::Invalid(format!("could not write the zip: {e}"));
    let mut out = zip::ZipWriter::new(fs::File::create(dest)?);
    let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (name, text) in &entries {
        out.start_file(name.as_str(), options).map_err(bad)?;
        out.write_all(text.as_bytes())?;
    }
    out.finish().map_err(bad)?;
    Ok(entries.len() as u32)
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| Error::Invalid(format!("the task stopped: {e}")))
}

fn side(kind: TargetKind) -> Side {
    match kind {
        TargetKind::Instance => Side::Game,
        TargetKind::Server => Side::Server,
    }
}

impl LauncherCore {
    pub async fn diagnose(&self, kind: TargetKind, id: &str, console: Vec<String>) -> Result<Report> {
        let dir = folder(self, kind, id)?;
        blocking(move || {
            let mut report = diagnose_dir(&dir, side(kind), &console.join("\n"));
            // The lines may be copied to a chat: clean them here too.
            let redactor = Redactor::from_env([]);
            let a = &mut report.analysis;
            for line in a.key_lines.iter_mut().chain(a.findings.iter_mut().flat_map(|f| f.evidence.iter_mut())) {
                *line = redactor.text(line);
            }
            report
        })
        .await
    }

    /// Zips logs, crash reports, mod list and PC specs into `dest`, redacted. `names` are account names to remove.
    pub async fn diag_export(&self, kind: TargetKind, id: &str, console: Vec<String>, mut names: Vec<String>, dest: PathBuf) -> Result<u32> {
        let dir = folder(self, kind, id)?;
        let about = match kind {
            TargetKind::Instance => {
                let i = instance::get(self.paths(), id).await?;
                format!("Instance on Minecraft {} {} {}\nMemory: {} MB", i.mc_version, i.loader, i.loader_version.unwrap_or_default(), i.ram_mb)
            }
            TargetKind::Server => {
                let s = hosting::get(self.paths(), id).await?;
                let access = hosting::access_get(self.paths(), id).await?;
                names.extend(access.whitelist.into_iter().chain(access.ops));
                format!("Server on Minecraft {} {} {}\nMemory: {} MB", s.mc_version, s.loader, s.loader_version.unwrap_or_default(), s.ram_mb)
            }
        };
        if let Some(account) = yggdrasil::AccountStore::new(self.paths()).load().await.ok().flatten() {
            names.push(account.name);
        }
        let redactor = Redactor::from_env(names);
        blocking(move || write_zip(&dir, side(kind), &about, &console.join("\n"), redactor, &dest)).await?
    }

    pub async fn ram_advice(&self, kind: TargetKind, id: &str) -> Result<RamAdvice> {
        let paths = self.paths();
        let total = self.total_ram_mb();
        match kind {
            TargetKind::Instance => {
                let inst = instance::get(paths, id).await?;
                // The biggest server made from this instance.
                let partner = hosting::list(paths)
                    .await?
                    .into_iter()
                    .filter(|s| s.source_instance_id.as_deref() == Some(id))
                    .max_by_key(|s| s.ram_mb);
                let partner_id = partner.as_ref().map(|s| s.id.clone());
                let advice = advise(total, inst.mod_count, inst.ram_mb, partner.map(|s| (s.name, s.ram_mb)));
                Ok(RamAdvice { partner_id, ..advice })
            }
            TargetKind::Server => {
                let server = hosting::get(paths, id).await?;
                let partner = match &server.source_instance_id {
                    Some(i) => instance::get(paths, i).await.ok(),
                    None => None,
                };
                let mods = match server.loader {
                    Loader::Vanilla => 0,
                    _ => jar_files(&hosting::server_dir(paths, id)?).len() as u32,
                };
                let partner_id = partner.as_ref().map(|i| i.id.clone());
                let advice = advise(total, mods, server.ram_mb, partner.map(|i| (i.name, i.ram_mb)));
                Ok(RamAdvice { partner_id, ..advice })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnosis::Cause;

    #[test]
    fn atm10_on_32_gb_gets_12_plus_12() {
        let alone = advise(32 * 1024, 450, 4096, None);
        assert_eq!(alone.recommended_mb, 12288);
        let both = advise(32 * 1024, 450, 12288, Some(("srv".into(), 12288)));
        assert_eq!((both.together_mb, both.over), (12288, false));
        let too_much = advise(32 * 1024, 450, 20480, Some(("srv".into(), 12288)));
        assert!(too_much.over);
        assert_eq!(too_much.together_mb, 12288);
        // A small PC splits what is left.
        let small = advise(16 * 1024, 450, 8192, Some(("srv".into(), 8192)));
        assert!(small.over && small.together_mb * 2 <= small.budget_mb, "{small:?}");
    }

    #[test]
    fn the_zip_carries_the_evidence_and_nothing_private() {
        let tmp = std::env::temp_dir().join(format!("litoral-diag-{}", std::process::id()));
        let game = tmp.join("game");
        fs::create_dir_all(game.join("logs")).unwrap();
        fs::create_dir_all(game.join("mods")).unwrap();
        fs::create_dir_all(game.join("crash-reports")).unwrap();
        fs::write(game.join("logs/latest.log"), "Setting user: SecretSteve\n--accessToken tok123456\nat C:\\Users\\winperson\\x from 10.1.2.3\n").unwrap();
        // The crash report is written last: it is the newest file.
        fs::write(game.join("hs_err_pid1.log"), "boom\nEnvironment Variables:\nPATH=hidden-path\n").unwrap();
        fs::write(game.join("crash-reports/crash-1.txt"), "java.lang.OutOfMemoryError: Java heap space\nSecretSteve\n").unwrap();
        let mut jar = zip::ZipWriter::new(fs::File::create(game.join("mods/a-1.0.jar")).unwrap());
        jar.start_file("fabric.mod.json", zip::write::SimpleFileOptions::default()).unwrap();
        jar.write_all(br#"{"id":"amod","version":"1.0"}"#).unwrap();
        jar.finish().unwrap();
        let dest = tmp.join("out.zip");
        let files = write_zip(&game, Side::Game, "about", "token=abcdef99", Redactor::new([]), &dest).unwrap();
        assert_eq!(files, 6);
        let mut zip = zip::ZipArchive::new(fs::File::open(&dest).unwrap()).unwrap();
        let mut all = String::new();
        for i in 0..zip.len() {
            zip.by_index(i).unwrap().read_to_string(&mut all).unwrap();
        }
        for gone in ["SecretSteve", "tok123456", "winperson", "10.1.2.3", "abcdef99", "hidden-path"] {
            assert!(!all.contains(gone), "{gone} leaked:\n{all}");
        }
        assert!(all.contains("a-1.0.jar | amod 1.0") && all.contains("out_of_memory"), "{all}");
        assert_eq!(diagnose_dir(&game, Side::Game, "").analysis.findings[0].cause, Cause::OutOfMemory);
        fs::remove_dir_all(&tmp).unwrap();
    }
}
