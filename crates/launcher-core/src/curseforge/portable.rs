//! Single-file export / import of an instance (`.litoralpack`, a zip with a manifest).
//!
//! Layout: `litoral-instance.json` (manifest with a SHA-1 and size for every file) and `files/<path>`.
//! Worlds and personal data are left out unless asked for. Import accepts only paths listed in the
//! manifest, rejects anything that could escape the instance folder and verifies every hash.

use super::*;
use crate::jvm_flags::JvmPreset;
use sha1::{Digest, Sha1};
use std::io::Write;

pub const MANIFEST: &str = "litoral-instance.json";
const FORMAT: &str = "litoral-instance";
const FORMAT_VERSION: u32 = 1;
const MAX_FILES: usize = 100_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportOptions {
    /// Include `saves/` (worlds).
    #[serde(default)]
    pub include_worlds: bool,
    /// Include settings and personal data (options, servers list, screenshots, map data).
    #[serde(default)]
    pub include_personal: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ExportSummary {
    pub path: PathBuf,
    pub files: u32,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImportSummary {
    pub instance: Instance,
    pub files: u32,
    pub includes_worlds: bool,
    pub includes_personal: bool,
    /// JVM arguments of the pack that were NOT applied (they could run code): shown so the user knows.
    pub dropped_jvm_args: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PFile {
    path: String,
    size: u64,
    sha1: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PManifest {
    format: String,
    version: u32,
    name: String,
    mc_version: String,
    loader: Loader,
    #[serde(default)]
    loader_version: Option<String>,
    ram_mb: u32,
    #[serde(default)]
    jvm_args: Option<String>,
    #[serde(default)]
    jvm_preset: JvmPreset,
    #[serde(default)]
    exported_with: String,
    #[serde(default)]
    includes_worlds: bool,
    #[serde(default)]
    includes_personal: bool,
    files: Vec<PFile>,
    #[serde(default)]
    mods: Vec<InstalledMod>,
}

/// Never exported: logs, caches, locks.
fn always_excluded(top: &str, name: &str) -> bool {
    let top = top.to_ascii_lowercase();
    let name = name.to_ascii_lowercase();
    matches!(top.as_str(), "logs" | "crash-reports" | ".cache" | "debug" | ".mixin.out" | ".fabric")
        || name.starts_with("hs_err")
        || matches!(name.as_str(), "usercache.json" | "usernamecache.json" | "session.lock" | ".ds_store" | "thumbs.db")
        || name.ends_with(".lock")
        || name.ends_with(".tmp")
}

fn personal(top: &str) -> bool {
    let t = top.to_ascii_lowercase();
    matches!(
        t.as_str(),
        "screenshots"
            | "options.txt"
            | "optionsof.txt"
            | "optionsshaders.txt"
            | "servers.dat"
            | "servers.dat_old"
            | "journeymap"
            | "replay_recordings"
            | "command_history.txt"
    ) || t.starts_with("xaero")
}

fn skip_rel(rel: &[String], opts: ExportOptions) -> bool {
    let top = rel[0].as_str();
    let name = rel.last().map(String::as_str).unwrap_or("");
    always_excluded(top, name)
        || (!opts.include_worlds && top.eq_ignore_ascii_case("saves"))
        || (!opts.include_personal && personal(top))
}

fn walk(dir: &Path, rel: &mut Vec<String>, opts: ExportOptions, out: &mut Vec<(PathBuf, String, u64)>) -> Result<()> {
    let mut entries: Vec<_> = std::fs::read_dir(dir)?.collect::<std::io::Result<_>>()?;
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name().to_string_lossy().to_string();
        rel.push(name);
        let meta = std::fs::symlink_metadata(e.path())?;
        if !skip_rel(rel, opts) && !meta.file_type().is_symlink() {
            if meta.is_dir() {
                walk(&e.path(), rel, opts, out)?;
            } else if meta.is_file() {
                if out.len() >= MAX_FILES {
                    return Err(Error::Invalid("instance has too many files to export".into()));
                }
                out.push((e.path(), rel.join("/"), meta.len()));
            }
        }
        rel.pop();
    }
    Ok(())
}

fn clamp_ram(ram: u32) -> u32 {
    ram.clamp(512, 65_536)
}

impl LauncherCore {
    /// Writes the instance to a single `.litoralpack` file at `dest`.
    pub async fn export_instance(
        &self,
        instance_id: &str,
        dest: &Path,
        opts: ExportOptions,
        tx: Option<ProgressTx>,
    ) -> Result<ExportSummary> {
        self.require_java_instance(instance_id, "exporting").await?;
        let inst = instance::get(&self.paths, instance_id).await?;
        let game_dir = self.paths.game_dir(instance_id)?;
        let tracked: ModsFile = read_state(&mods_json(&self.paths, instance_id)?).await;
        let dest = dest.to_path_buf();
        let version = env!("CARGO_PKG_VERSION").to_string();
        tokio::task::spawn_blocking(move || -> Result<ExportSummary> {
            let mut list = Vec::new();
            if game_dir.is_dir() {
                walk(&game_dir, &mut Vec::new(), opts, &mut list)?;
            }
            let total = list.len() as u64;
            if let Some(parent) = dest.parent().filter(|p| !p.as_os_str().is_empty()) {
                std::fs::create_dir_all(parent)?;
            }
            let mut tmp = dest.as_os_str().to_owned();
            tmp.push(".part");
            let tmp = PathBuf::from(tmp);
            let result = (|| -> Result<ExportSummary> {
                let mut zw = zip::ZipWriter::new(std::fs::File::create(&tmp)?);
                let fopts = zip::write::SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Deflated)
                    .large_file(true);
                let mut files = Vec::with_capacity(list.len());
                let mut bytes = 0u64;
                let mut buf = vec![0u8; 64 * 1024];
                for (i, (path, rel, _)) in list.iter().enumerate() {
                    zw.start_file(format!("files/{rel}"), fopts)?;
                    let mut f = std::fs::File::open(path)?;
                    let mut h = Sha1::new();
                    let mut size = 0u64;
                    loop {
                        let n = f.read(&mut buf)?;
                        if n == 0 {
                            break;
                        }
                        h.update(&buf[..n]);
                        zw.write_all(&buf[..n])?;
                        size += n as u64;
                    }
                    bytes += size;
                    files.push(PFile { path: rel.clone(), size, sha1: hex::encode(h.finalize()) });
                    if let Some(tx) = &tx {
                        let _ = tx.send(Progress {
                            stage: "export".into(),
                            files_done: i as u64 + 1,
                            files_total: total,
                            message: Some(rel.clone()),
                            ..Default::default()
                        });
                    }
                }
                let present: HashSet<&str> = files.iter().map(|f| f.path.as_str()).collect();
                let mods: Vec<InstalledMod> = tracked
                    .mods
                    .iter()
                    .filter(|m| present.contains(format!("{}/{}", m.folder, m.file_name).as_str()))
                    .cloned()
                    .collect();
                let manifest = PManifest {
                    format: FORMAT.into(),
                    version: FORMAT_VERSION,
                    name: inst.name.clone(),
                    mc_version: inst.mc_version.clone(),
                    loader: inst.loader,
                    loader_version: inst.loader_version.clone(),
                    ram_mb: inst.ram_mb,
                    jvm_args: inst.jvm_args.clone(),
                    jvm_preset: inst.jvm_preset,
                    exported_with: version,
                    includes_worlds: opts.include_worlds,
                    includes_personal: opts.include_personal,
                    files,
                    mods,
                };
                zw.start_file(MANIFEST, fopts)?;
                zw.write_all(&serde_json::to_vec_pretty(&manifest)?)?;
                zw.finish()?;
                Ok(ExportSummary { path: dest.clone(), files: manifest.files.len() as u32, bytes })
            })();
            match result {
                Ok(s) => {
                    std::fs::rename(&tmp, &dest)?;
                    Ok(s)
                }
                Err(e) => {
                    let _ = std::fs::remove_file(&tmp);
                    Err(e)
                }
            }
        })
        .await
        .map_err(|e| Error::Task(e.to_string()))?
    }

    /// True when `file` is a `.litoralpack` (has the manifest); false for other zips such as `.mrpack`.
    pub async fn is_litoral_pack(&self, file: &Path) -> bool {
        let f = file.to_path_buf();
        tokio::task::spawn_blocking(move || zip_read_entry(&f, MANIFEST).is_ok()).await.unwrap_or(false)
    }

    /// Creates a new instance from a `.litoralpack`. Nothing is left behind if verification fails.
    pub async fn import_instance(&self, file: &Path, name: Option<&str>, tx: Option<ProgressTx>) -> Result<ImportSummary> {
        let zp = file.to_path_buf();
        let bytes = tokio::task::spawn_blocking({
            let zp = zp.clone();
            move || zip_read_entry(&zp, MANIFEST)
        })
        .await
        .map_err(|e| Error::Task(e.to_string()))??;
        let m: PManifest = serde_json::from_slice(&bytes)?;
        if m.format != FORMAT || m.version != FORMAT_VERSION {
            return Err(Error::Unsupported("this file is not a Litoral instance (or comes from a newer launcher)".into()));
        }
        crate::loader::validate_token(&m.mc_version)?;
        if let Some(v) = &m.loader_version {
            crate::loader::validate_token(v)?;
        }
        if m.files.len() > MAX_FILES {
            return Err(Error::Invalid("archive has too many files".into()));
        }
        let mut wanted: HashMap<String, PFile> = HashMap::new();
        let mut declared = 0u64;
        for f in &m.files {
            safe_rel(&f.path)?;
            if f.path.is_empty() || f.path.starts_with('/') || f.path.contains('\\') || f.sha1.len() != 40 || !f.sha1.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(Error::Invalid(format!("bad manifest entry: {}", f.path)));
            }
            declared = declared.saturating_add(f.size);
            if wanted.insert(f.path.clone(), f.clone()).is_some() {
                return Err(Error::Invalid(format!("duplicate manifest entry: {}", f.path)));
            }
        }
        if declared > MAX_EXTRACT_BYTES {
            return Err(Error::Invalid("archive is larger than the size limit".into()));
        }
        let pack_name = name
            .map(clamp_name)
            .filter(|n| !n.is_empty())
            .or_else(|| Some(clamp_name(&m.name)).filter(|n| !n.is_empty()))
            .unwrap_or_else(|| "Imported instance".to_string());
        let inst = self
            .create_instance_with(&pack_name, &m.mc_version, m.loader, m.loader_version.clone(), Some(clamp_ram(m.ram_mb)))
            .await?;
        let finish = async {
            let game_dir = self.paths.game_dir(&inst.id)?;
            tokio::fs::create_dir_all(&game_dir).await?;
            let (dest, wanted2, control) = (game_dir.clone(), wanted.clone(), self.control.clone());
            let files = tokio::task::spawn_blocking(move || extract_verified(&zp, &wanted2, &dest, tx.as_ref(), &control))
                .await
                .map_err(|e| Error::Task(e.to_string()))??;
            let mods: Vec<InstalledMod> = m
                .mods
                .iter()
                .filter(|x| valid_folder(&x.folder) && safe_file_name(&x.file_name).is_ok())
                .filter(|x| wanted.contains_key(&format!("{}/{}", x.folder, x.file_name)))
                .cloned()
                .collect();
            if !mods.is_empty() {
                write_state(&mods_json(&self.paths, &inst.id)?, &ModsFile { mods }).await?;
            }
            let mut cur = instance::get(&self.paths, &inst.id).await?;
            // A pack may come from anyone: only plain tuning flags are applied (see `sanitize_imported`).
            let (jvm_args, dropped_jvm_args) = match m.jvm_args.as_deref().filter(|a| a.len() <= 4096) {
                Some(a) => crate::jvm_flags::sanitize_imported_for_ram(a, crate::system::total_ram_mb()),
                None => (None, m.jvm_args.iter().map(|_| "(too long)".to_string()).collect()),
            };
            cur.jvm_args = jvm_args;
            cur.jvm_preset = m.jvm_preset;
            let cur = instance::update(&self.paths, cur).await?;
            Ok::<_, Error>(ImportSummary { instance: cur, files, includes_worlds: m.includes_worlds, includes_personal: m.includes_personal, dropped_jvm_args })
        };
        match finish.await {
            Ok(s) => Ok(s),
            Err(e) => {
                let _ = instance::delete(&self.paths, &inst.id).await;
                Err(e)
            }
        }
    }
}

/// Extracts only manifest-listed files, checking size and SHA-1 of each.
fn extract_verified(zip_path: &Path, wanted: &HashMap<String, PFile>, dest: &Path, tx: Option<&ProgressTx>, control: &crate::control::Control) -> Result<u32> {
    let mut z = zip::ZipArchive::new(std::fs::File::open(zip_path)?)?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut budget = MAX_EXTRACT_BYTES;
    let total = wanted.len() as u64;
    let mut buf = vec![0u8; 64 * 1024];
    for i in 0..z.len() {
        control.check()?;
        let mut e = z.by_index(i)?;
        let name = e.name()?.replace('\\', "/");
        let Some(rel) = name.strip_prefix("files/") else { continue };
        if e.is_dir() || e.unix_mode().is_some_and(|m| m & 0o170000 == 0o120000) {
            continue;
        }
        let Some(pf) = wanted.get(rel) else { continue };
        if !seen.insert(rel.to_string()) {
            return Err(Error::Invalid(format!("duplicate entry in archive: {rel}")));
        }
        let out = Paths::join_safe(dest, rel)?;
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut f = std::fs::File::create(&out)?;
        let mut h = Sha1::new();
        let mut size = 0u64;
        loop {
            let n = e.read(&mut buf)?;
            if n == 0 {
                break;
            }
            size += n as u64;
            if size > pf.size || size > budget {
                return Err(Error::Invalid(format!("{rel} is larger than declared")));
            }
            h.update(&buf[..n]);
            f.write_all(&buf[..n])?;
        }
        budget -= size;
        let got = hex::encode(h.finalize());
        if size != pf.size || !got.eq_ignore_ascii_case(&pf.sha1) {
            return Err(Error::HashMismatch { path: out, expected: pf.sha1.clone(), actual: got });
        }
        if let Some(tx) = tx {
            let _ = tx.send(Progress {
                stage: "import".into(),
                files_done: seen.len() as u64,
                files_total: total,
                message: Some(rel.to_string()),
                ..Default::default()
            });
        }
    }
    if let Some(missing) = wanted.keys().find(|k| !seen.contains(*k)) {
        return Err(Error::Invalid(format!("archive is missing {missing}")));
    }
    Ok(seen.len() as u32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;

    fn tmp(tag: &str) -> PathBuf {
        static N: AtomicU32 = AtomicU32::new(0);
        std::env::temp_dir().join(format!("ll-pk-{tag}-{}-{}-{}", std::process::id(), crate::util::now_ms(), N.fetch_add(1, Ordering::SeqCst)))
    }

    fn put(dir: &Path, rel: &str, body: &[u8]) {
        let p = dir.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }

    async fn setup() -> (LauncherCore, Instance, PathBuf) {
        let dir = tmp("core");
        let core = LauncherCore::new(Some(dir.clone())).await.unwrap();
        let inst = core.create_instance_with("Mi mundo", "1.20.1", Loader::Forge, Some("47.3.0".into()), Some(3072)).await.unwrap();
        let g = core.paths().game_dir(&inst.id).unwrap();
        put(&g, "mods/a.jar", b"jar-a");
        put(&g, "config/x.toml", b"x=1");
        put(&g, "saves/W1/level.dat", b"world");
        put(&g, "options.txt", b"fov:90");
        put(&g, "logs/latest.log", b"log");
        put(&g, "screenshots/s.png", b"png");
        let m = InstalledMod { project_id: 1, file_id: 2, file_name: "a.jar".into(), project_name: "A".into(), auto_dependency: false, folder: "mods".into(), sha1: None };
        write_state(&mods_json(core.paths(), &inst.id).unwrap(), &ModsFile { mods: vec![m] }).await.unwrap();
        (core, inst, dir)
    }

    #[tokio::test]
    async fn export_excludes_worlds_and_personal_by_default_and_roundtrips() {
        let (core, inst, dir) = setup().await;
        let pack = dir.join("out").join("p.litoralpack");
        let s = core.export_instance(&inst.id, &pack, ExportOptions::default(), None).await.unwrap();
        assert_eq!(s.files, 2, "only mods/a.jar and config/x.toml");
        assert!(core.is_litoral_pack(&pack).await);

        let imp = core.import_instance(&pack, None, None).await.unwrap();
        assert_eq!(imp.instance.name, "Mi mundo");
        assert_eq!(imp.instance.ram_mb, 3072);
        assert_eq!(imp.instance.loader_version.as_deref(), Some("47.3.0"));
        let g = core.paths().game_dir(&imp.instance.id).unwrap();
        assert_eq!(std::fs::read(g.join("mods/a.jar")).unwrap(), b"jar-a");
        assert!(!g.join("saves").exists() && !g.join("options.txt").exists() && !g.join("logs").exists());
        assert_eq!(core.cf_list_installed_mods(&imp.instance.id).await.unwrap().len(), 1);

        let full = dir.join("full.litoralpack");
        let s2 = core.export_instance(&inst.id, &full, ExportOptions { include_worlds: true, include_personal: true }, None).await.unwrap();
        assert_eq!(s2.files, 5, "mods, config, world, options, screenshot (never logs)");
        let imp2 = core.import_instance(&full, Some("Copia"), None).await.unwrap();
        let g2 = core.paths().game_dir(&imp2.instance.id).unwrap();
        assert_eq!(imp2.instance.name, "Copia");
        assert_eq!(std::fs::read(g2.join("saves/W1/level.dat")).unwrap(), b"world");
        assert!(imp2.includes_worlds && imp2.includes_personal);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_pack_cannot_bring_jvm_flags_that_run_code() {
        let (core, inst, dir) = setup().await;
        let mut cur = instance::get(core.paths(), &inst.id).await.unwrap();
        cur.jvm_args = Some("-Xmx3G -XX:+UseG1GC -javaagent:mods/a.jar -XX:OnOutOfMemoryError=calc.exe".into());
        instance::update(core.paths(), cur).await.unwrap();
        let pack = dir.join("out").join("j.litoralpack");
        core.export_instance(&inst.id, &pack, ExportOptions::default(), None).await.unwrap();
        let imp = core.import_instance(&pack, Some("Importada"), None).await.unwrap();
        assert_eq!(imp.instance.jvm_args.as_deref(), Some("-Xmx3G -XX:+UseG1GC"));
        assert_eq!(imp.dropped_jvm_args, ["-javaagent:mods/a.jar", "-XX:OnOutOfMemoryError=calc.exe"]);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn forge(dir: &Path, files: &[(&str, &[u8], &str)], extra: &[(&str, &[u8])]) -> PathBuf {
        let path = dir.join(format!("forged-{}.litoralpack", crate::util::now_ms()));
        let mut zw = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let o = zip::write::SimpleFileOptions::default();
        let mut pf = Vec::new();
        for (rel, body, sha) in files {
            pf.push(PFile { path: rel.to_string(), size: body.len() as u64, sha1: sha.to_string() });
            zw.start_file(format!("files/{rel}"), o).unwrap();
            zw.write_all(body).unwrap();
        }
        for (n, b) in extra {
            zw.start_file(*n, o).unwrap();
            zw.write_all(b).unwrap();
        }
        let m = PManifest { format: FORMAT.into(), version: 1, name: "F".into(), mc_version: "1.20.1".into(), loader: Loader::Vanilla, loader_version: None, ram_mb: 2048, jvm_args: None, jvm_preset: JvmPreset::default(), exported_with: String::new(), includes_worlds: false, includes_personal: false, files: pf, mods: vec![] };
        zw.start_file(MANIFEST, o).unwrap();
        zw.write_all(&serde_json::to_vec(&m).unwrap()).unwrap();
        zw.finish().unwrap();
        path
    }

    #[tokio::test]
    async fn import_rejects_bad_hash_unsafe_paths_and_leaves_nothing_behind() {
        let (core, _inst, dir) = setup().await;
        let before = core.list_instances().await.unwrap().len();
        let good = hex::encode(Sha1::digest(b"hello"));

        let bad_hash = forge(&dir, &[("mods/a.jar", b"hello", &"0".repeat(40))], &[]);
        assert!(matches!(core.import_instance(&bad_hash, None, None).await, Err(Error::HashMismatch { .. })));

        let slip = forge(&dir, &[("../evil.txt", b"hello", &good)], &[]);
        assert!(core.import_instance(&slip, None, None).await.is_err());
        let abs = forge(&dir, &[("C:/evil.txt", b"hello", &good)], &[]);
        assert!(core.import_instance(&abs, None, None).await.is_err());

        // Entries not in the manifest are ignored, never written.
        let extra = forge(&dir, &[("mods/a.jar", b"hello", &good)], &[("files/mods/b.jar", b"zzz")]);
        let ok = core.import_instance(&extra, None, None).await.unwrap();
        let g = core.paths().game_dir(&ok.instance.id).unwrap();
        assert!(g.join("mods/a.jar").is_file() && !g.join("mods/b.jar").exists());

        // A listed file that is absent from the archive fails the import.
        let missing = {
            let p = forge(&dir, &[("mods/a.jar", b"hello", &good)], &[]);
            // Re-write the manifest to list one more file than the archive holds.
            let mut m: PManifest = serde_json::from_slice(&zip_read_entry(&p, MANIFEST).unwrap()).unwrap();
            m.files.push(PFile { path: "mods/ghost.jar".into(), size: 1, sha1: good.clone() });
            let out = dir.join("missing.litoralpack");
            let mut zw = zip::ZipWriter::new(std::fs::File::create(&out).unwrap());
            let o = zip::write::SimpleFileOptions::default();
            zw.start_file("files/mods/a.jar", o).unwrap();
            zw.write_all(b"hello").unwrap();
            zw.start_file(MANIFEST, o).unwrap();
            zw.write_all(&serde_json::to_vec(&m).unwrap()).unwrap();
            zw.finish().unwrap();
            out
        };
        assert!(core.import_instance(&missing, None, None).await.is_err());

        // Only the successful import added an instance.
        assert_eq!(core.list_instances().await.unwrap().len(), before + 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
