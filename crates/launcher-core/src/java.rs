use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

use crate::download::{DownloadTask, Downloader, ProgressTx, Tracker};
use crate::error::{Error, Result};
use crate::paths::Paths;
use crate::util::no_window;

const RUNTIME_INDEX_URL: &str =
    "https://launchermeta.mojang.com/v1/products/java-runtime/2ec0cc96c44e5a76b9c8b7c39df7210883d12871/all.json";
const COMPLETE_MARKER: &str = ".complete";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JavaInstall {
    pub path: PathBuf,
    pub major: u32,
}

fn exe_name() -> &'static str {
    if cfg!(windows) {
        "java.exe"
    } else {
        "java"
    }
}

/// `java` executable inside a JVM home directory, if present.
fn java_in_home(home: &Path) -> Option<PathBuf> {
    let direct = home.join("bin").join(exe_name());
    if direct.is_file() {
        return Some(direct);
    }
    let mac = home
        .join("jre.bundle")
        .join("Contents")
        .join("Home")
        .join("bin")
        .join(exe_name());
    mac.is_file().then_some(mac)
}

/// Parse the major version out of `java -version` output.
pub fn parse_major(output: &str) -> Option<u32> {
    let start = output.find("version \"")? + "version \"".len();
    let rest = &output[start..];
    let ver = &rest[..rest.find('"')?];
    let num = |s: &str| -> Option<u32> {
        let digits: String = s.chars().take_while(char::is_ascii_digit).collect();
        digits.parse().ok()
    };
    if let Some(stripped) = ver.strip_prefix("1.") {
        num(stripped)
    } else {
        num(ver)
    }
}

/// What asking one `java` answered. `Transient` (timeout, could not start: antivirus scanning, slow disk)
/// says nothing about the file, so it is never remembered.
#[derive(Debug, Clone)]
enum Probe {
    Found(JavaInstall),
    NotJava,
    Transient,
}

/// A slow machine (Atom, 2 GB, spinning disk) can take a while to start a JVM for the first time.
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);

async fn probe(path: PathBuf) -> Probe {
    let mut cmd = tokio::process::Command::new(&path);
    cmd.arg("-version")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    no_window(&mut cmd);
    let out = match tokio::time::timeout(PROBE_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) => out,
        Ok(Err(_)) | Err(_) => return Probe::Transient,
    };
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    match parse_major(&text) {
        Some(major) => Probe::Found(JavaInstall { path, major }),
        None => Probe::NotJava,
    }
}

/// How many `java -version` run at once while looking for installed Javas. Each JVM takes tens of MB
/// and a slow start: dozens in parallel freeze a 2 GB machine.
const PROBE_CONCURRENCY: usize = 2;

type ProbeKey = (SystemTime, u64);
type ProbeCache = Mutex<HashMap<String, (ProbeKey, Option<u32>)>>;

/// What each `java` found answered, for this run of the program: keyed by path and valid while its
/// modification time and size stay the same (a Java that was updated or replaced is asked again).
fn probe_cache() -> &'static ProbeCache {
    static CACHE: OnceLock<ProbeCache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn probe_key(path: &Path) -> Option<ProbeKey> {
    let m = std::fs::metadata(path).ok()?;
    Some((m.modified().ok()?, m.len()))
}

/// [`probe`] with the session cache: a path already answered (and unchanged) is not run again.
async fn probe_cached<F, Fut>(cache: &ProbeCache, path: PathBuf, prober: F) -> Option<JavaInstall>
where
    F: FnOnce(PathBuf) -> Fut,
    Fut: Future<Output = Probe>,
{
    let name = path.to_string_lossy().to_lowercase();
    let key = probe_key(&path);
    if let Some(key) = key {
        let hit = cache.lock().ok().and_then(|c| c.get(&name).filter(|(k, _)| *k == key).map(|(_, m)| *m));
        if let Some(major) = hit {
            return major.map(|major| JavaInstall { path, major });
        }
    }
    let found = prober(path).await;
    match found {
        Probe::Found(j) => {
            if let (Some(key), Ok(mut c)) = (key, cache.lock()) {
                c.insert(name, (key, Some(j.major)));
            }
            Some(j)
        }
        Probe::NotJava => {
            // A file that answered but is not a working JVM is not run again, until it changes.
            if let (Some(key), Ok(mut c)) = (key, cache.lock()) {
                c.insert(name, (key, None));
            }
            None
        }
        // Timeout or could not start: ask again next time.
        Probe::Transient => None,
    }
}

/// Asks one `java` (cached for the session) without looking for the others.
pub async fn probe_one(path: &Path) -> Option<JavaInstall> {
    probe_cached(probe_cache(), path.to_path_buf(), probe).await
}

/// Probes every candidate, at most `limit` at a time, keeping the order of the candidates.
async fn probe_all<F, Fut>(cache: &ProbeCache, candidates: Vec<PathBuf>, limit: usize, prober: F) -> Vec<JavaInstall>
where
    F: Fn(PathBuf) -> Fut + Copy,
    Fut: Future<Output = Probe>,
{
    use futures::StreamExt;
    futures::stream::iter(candidates)
        .map(|p| probe_cached(cache, p, prober))
        .buffered(limit.max(1))
        .filter_map(|j| async move { j })
        .collect()
        .await
}

/// Windows treats `\\host\share`, `//host/share`, `/\host`, `\/host` (any two separators) as network paths,
/// and `\\?\`, `\\.\`, `\??\` as device/raw namespaces. Touching one would contact that host, so this runs
/// BEFORE any disk access. `/` and `\` are treated alike on every platform.
pub fn is_network_or_device_path(text: &str) -> bool {
    let n: String = text.trim().chars().map(|c| if c == '/' { '\\' } else { c }).collect();
    n.starts_with("\\\\") || n.starts_with("\\??\\")
}

/// Looks at a Java path the player typed WITHOUT running anything: not a network path (UNC), a real
/// file, named `java`/`javaw` (with or without `.exe`, any case). Errors: `java_not_found`, `java_invalid`.
pub fn check_java_path(path: &Path) -> Result<()> {
    if is_network_or_device_path(&path.to_string_lossy()) {
        return Err(Error::rust("java_invalid", "not a working Java (network and device paths are not accepted)"));
    }
    if !path.is_file() {
        return Err(Error::rust("java_not_found", "Java executable not found"));
    }
    let name = path.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if !matches!(name.as_str(), "java" | "javaw" | "java.exe" | "javaw.exe") {
        return Err(Error::rust("java_invalid", "not a working Java (the file must be java or javaw)"));
    }
    Ok(())
}

/// Runs a Java the player chose (an explicit "Test" press): the path must pass [`check_java_path`],
/// then it must answer `-version` like a JVM within `limit`. No shell, no window, killed on timeout.
/// Returns the major version. Errors: `java_not_found: ...`, `java_invalid: ...`.
pub async fn probe_java(path: &Path, limit: Duration) -> Result<u32> {
    check_java_path(path)?;
    probe_exec(path, limit).await
}

async fn probe_exec(path: &Path, limit: Duration) -> Result<u32> {
    if !path.is_file() {
        return Err(Error::rust("java_not_found", "Java executable not found"));
    }
    let invalid = |why: &str| Error::rust("java_invalid", format!("not a working Java ({why})"));
    let mut cmd = tokio::process::Command::new(path);
    cmd.arg("-version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    no_window(&mut cmd);
    let child = cmd.spawn().map_err(|_| invalid("it does not start"))?;
    let out = tokio::time::timeout(limit, child.wait_with_output())
        .await
        .map_err(|_| invalid("it did not answer in time"))?
        .map_err(|_| invalid("it did not finish"))?;
    if !out.status.success() {
        return Err(invalid("it exited with an error"));
    }
    // A JVM prints the version on stderr; only the start of the output is looked at.
    let mut text = String::from_utf8_lossy(&out.stderr).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stdout));
    let head: String = text.chars().take(4096).collect();
    parse_major(&head).ok_or_else(|| invalid("no Java version in its output"))
}

/// The `java` executables in the folders of a PATH value. A relative entry (or an empty one) means "the
/// current folder": it is never run from there.
fn java_on_path(path_var: &std::ffi::OsStr) -> Vec<PathBuf> {
    std::env::split_paths(path_var).filter(|d| d.is_absolute()).map(|d| d.join(exe_name())).filter(|p| p.is_file()).collect()
}

fn candidate_paths(paths: &Paths) -> Vec<PathBuf> {
    let mut homes: Vec<PathBuf> = Vec::new();

    if let Ok(rd) = std::fs::read_dir(paths.runtimes()) {
        for e in rd.flatten() {
            if e.path().join(COMPLETE_MARKER).is_file() {
                homes.push(e.path());
            }
        }
    }
    if let Some(jh) = std::env::var_os("JAVA_HOME") {
        homes.push(PathBuf::from(jh));
    }

    let mut roots: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        for var in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(pf) = std::env::var_os(var) {
                let pf = PathBuf::from(pf);
                for sub in [
                    "Java",
                    "Microsoft",
                    "Eclipse Adoptium",
                    "Eclipse Foundation",
                    "Zulu",
                    "BellSoft",
                    "Amazon Corretto",
                    "Semeru",
                ] {
                    roots.push(pf.join(sub));
                }
            }
        }
    } else {
        for r in ["/usr/lib/jvm", "/usr/lib64/jvm", "/opt/java", "/opt/jdk"] {
            roots.push(PathBuf::from(r));
        }
        roots.push(PathBuf::from("/Library/Java/JavaVirtualMachines"));
        if let Some(home) = dirs::home_dir() {
            roots.push(home.join(".sdkman/candidates/java"));
            roots.push(home.join(".jdks"));
        }
    }
    for root in roots {
        if let Ok(rd) = std::fs::read_dir(&root) {
            for e in rd.flatten() {
                let p = e.path();
                homes.push(p.clone());
                homes.push(p.join("Contents").join("Home"));
            }
        }
    }

    let mut out: Vec<PathBuf> = homes.iter().filter_map(|h| java_in_home(h)).collect();
    if let Some(path_var) = std::env::var_os("PATH") {
        out.extend(java_on_path(&path_var));
    }
    let mut seen = HashSet::new();
    out.retain(|p| seen.insert(p.to_string_lossy().to_lowercase()));
    out
}

/// Every Java found on the machine (managed runtimes, JAVA_HOME, PATH, typical dirs).
pub async fn detect_installed(paths: &Paths) -> Vec<JavaInstall> {
    let candidates = candidate_paths(paths);
    let mut found = probe_all(probe_cache(), candidates, PROBE_CONCURRENCY, probe).await;
    let mut seen = HashSet::new();
    found.retain(|j| seen.insert((j.major, j.path.to_string_lossy().to_lowercase())));
    found.sort_by_key(|j| j.major);
    found
}

/// Java 8 needs an exact match (old Minecraft/Forge break on newer JVMs);
/// otherwise any install >= required works. Exact majors are preferred.
pub fn pick_suitable(installs: &[JavaInstall], required: u32) -> Option<JavaInstall> {
    installs
        .iter()
        .filter(|j| {
            if required <= 8 {
                j.major == 8
            } else {
                j.major >= required
            }
        })
        .min_by_key(|j| (j.major != required, j.major))
        .cloned()
}

/// Locate a suitable Java without downloading anything.
pub async fn find_java(paths: &Paths, required: u32) -> Option<JavaInstall> {
    pick_suitable(&detect_installed(paths).await, required)
}

/// Find a suitable Java or download Mojang's official runtime into `runtimes/`.
pub async fn ensure_java(
    dl: &Downloader,
    paths: &Paths,
    required: u32,
    component: Option<&str>,
    tx: Option<ProgressTx>,
) -> Result<JavaInstall> {
    if let Some(j) = find_java(paths, required).await {
        return Ok(j);
    }
    install_runtime(dl, paths, required, component, tx).await
}

fn platform_key() -> Result<&'static str> {
    if cfg!(all(windows, target_arch = "x86_64")) {
        Ok("windows-x64")
    } else if cfg!(all(windows, target_arch = "aarch64")) {
        Ok("windows-arm64")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Ok("linux")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Ok("mac-os-arm64")
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        Ok("mac-os")
    } else {
        Err(Error::Unsupported(
            "no official Mojang Java runtime for this platform; set a Java path manually".into(),
        ))
    }
}

fn default_component(major: u32) -> Result<&'static str> {
    match major {
        0..=8 => Ok("jre-legacy"),
        16 => Ok("java-runtime-alpha"),
        17 => Ok("java-runtime-gamma"),
        21 => Ok("java-runtime-delta"),
        25 => Ok("java-runtime-epsilon"),
        _ => Err(Error::Java(format!("no official runtime known for Java {major}"))),
    }
}

#[derive(Debug, Deserialize)]
struct RuntimeEntry {
    manifest: RuntimeManifestRef,
}

#[derive(Debug, Deserialize)]
struct RuntimeManifestRef {
    sha1: String,
    size: u64,
    url: String,
}

#[derive(Debug, Deserialize)]
struct RuntimeManifest {
    files: HashMap<String, RuntimeFile>,
}

#[derive(Debug, Deserialize)]
struct RuntimeFile {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    downloads: Option<RuntimeDownloads>,
    #[serde(default)]
    executable: bool,
    #[serde(default)]
    target: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RuntimeDownloads {
    raw: Option<RuntimeRaw>,
}

#[derive(Debug, Deserialize)]
struct RuntimeRaw {
    sha1: String,
    size: u64,
    url: String,
}

async fn install_runtime(
    dl: &Downloader,
    paths: &Paths,
    required: u32,
    component: Option<&str>,
    tx: Option<ProgressTx>,
) -> Result<JavaInstall> {
    let component = match component {
        Some(c) => c.to_string(),
        None => default_component(required)?.to_string(),
    };
    let platform = platform_key()?;
    let all: HashMap<String, HashMap<String, Vec<RuntimeEntry>>> =
        dl.fetch_json(RUNTIME_INDEX_URL).await?;
    let entry = all
        .get(platform)
        .and_then(|p| p.get(&component))
        .and_then(|v| v.first())
        .ok_or_else(|| Error::NotFound(format!("java runtime {component} for {platform}")))?;
    let manifest_path = paths.runtimes().join(format!("{component}.manifest.json"));
    dl.download_file(
        &entry.manifest.url,
        &manifest_path,
        Some(&entry.manifest.sha1),
        Some(entry.manifest.size),
    )
    .await?;
    let manifest: RuntimeManifest = serde_json::from_slice(&tokio::fs::read(&manifest_path).await?)?;

    let home = paths.runtimes().join(&component);
    let mut tasks = Vec::new();
    let mut exec_files = Vec::new();
    let mut links = Vec::new();
    for (rel, f) in &manifest.files {
        let target = Paths::join_safe(&home, rel)?;
        match f.kind.as_str() {
            "directory" => tokio::fs::create_dir_all(&target).await?,
            "file" => {
                let raw = f
                    .downloads
                    .as_ref()
                    .and_then(|d| d.raw.as_ref())
                    .ok_or_else(|| Error::Invalid(format!("runtime file without raw download: {rel}")))?;
                tasks.push(DownloadTask {
                    url: raw.url.clone(),
                    path: target.clone(),
                    sha1: Some(raw.sha1.clone()),
                    size: Some(raw.size),
                });
                if f.executable {
                    exec_files.push(target);
                }
            }
            "link" => {
                if let Some(t) = &f.target {
                    links.push((target, t.clone()));
                }
            }
            _ => {}
        }
    }
    dl.download_all(tasks, Tracker::new("java", tx)).await?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for f in &exec_files {
            let mut perm = tokio::fs::metadata(f).await?.permissions();
            perm.set_mode(perm.mode() | 0o755);
            tokio::fs::set_permissions(f, perm).await?;
        }
        for (link, target) in &links {
            if tokio::fs::symlink_metadata(link).await.is_err() {
                if let Some(parent) = link.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                tokio::fs::symlink(target, link).await?;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (&exec_files, &links);
    }

    tokio::fs::write(home.join(COMPLETE_MARKER), b"ok").await?;
    let java = java_in_home(&home)
        .ok_or_else(|| Error::Java(format!("java binary missing after installing {component}")))?;
    match probe(java.clone()).await {
        Probe::Found(j) => Ok(j),
        _ => Err(Error::Java(format!("installed runtime does not run: {}", java.display()))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_versions() {
        assert_eq!(parse_major("openjdk version \"17.0.21.1\" 2026-11-17 LTS"), Some(17));
        assert_eq!(parse_major("java version \"1.8.0_391\""), Some(8));
        assert_eq!(parse_major("openjdk version \"21\" 2023-09-19"), Some(21));
        assert_eq!(parse_major("garbage"), None);
    }

    fn counting_prober(running: &'static std::sync::atomic::AtomicUsize, peak: &'static std::sync::atomic::AtomicUsize, calls: &'static std::sync::atomic::AtomicUsize) -> impl Fn(PathBuf) -> std::pin::Pin<Box<dyn Future<Output = Probe> + Send>> + Copy {
        use std::sync::atomic::Ordering::SeqCst;
        move |path: PathBuf| {
            Box::pin(async move {
                calls.fetch_add(1, SeqCst);
                let now = running.fetch_add(1, SeqCst) + 1;
                peak.fetch_max(now, SeqCst);
                tokio::time::sleep(Duration::from_millis(30)).await;
                running.fetch_sub(1, SeqCst);
                Probe::Found(JavaInstall { path, major: 17 })
            })
        }
    }

    #[tokio::test]
    async fn javas_are_probed_two_at_a_time_and_only_once_while_unchanged() {
        use std::sync::atomic::AtomicUsize;
        static RUNNING: AtomicUsize = AtomicUsize::new(0);
        static PEAK: AtomicUsize = AtomicUsize::new(0);
        static CALLS: AtomicUsize = AtomicUsize::new(0);
        let dir = crate::util::scratch("probe-cache");
        std::fs::create_dir_all(&dir).unwrap();
        let files: Vec<PathBuf> = (0..8)
            .map(|i| {
                let p = dir.join(format!("java{i}.exe"));
                std::fs::write(&p, format!("jvm-{i}")).unwrap();
                p
            })
            .collect();
        let cache = ProbeCache::default();
        let prober = counting_prober(&RUNNING, &PEAK, &CALLS);

        let found = probe_all(&cache, files.clone(), PROBE_CONCURRENCY, prober).await;
        assert_eq!(found.len(), 8);
        assert_eq!(found.iter().map(|j| j.path.clone()).collect::<Vec<_>>(), files, "order of the candidates is kept");
        assert!(PEAK.load(std::sync::atomic::Ordering::SeqCst) <= 2, "never more than two JVMs at once");
        assert_eq!(CALLS.load(std::sync::atomic::Ordering::SeqCst), 8);

        // Second detection: everything unchanged, nothing is run.
        let again = probe_all(&cache, files.clone(), PROBE_CONCURRENCY, prober).await;
        assert_eq!(again.len(), 8);
        assert_eq!(CALLS.load(std::sync::atomic::Ordering::SeqCst), 8, "answers come from the cache");

        // A Java that changed (other size) is asked again; the rest stay cached.
        std::fs::write(&files[3], "jvm-3-updated-with-more-bytes").unwrap();
        probe_all(&cache, files.clone(), PROBE_CONCURRENCY, prober).await;
        assert_eq!(CALLS.load(std::sync::atomic::Ordering::SeqCst), 9);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn transient_failures_are_not_remembered_but_not_java_is() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
        static CALLS: AtomicUsize = AtomicUsize::new(0);
        let dir = crate::util::scratch("probe-transient");
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("java.exe");
        std::fs::write(&f, "x").unwrap();
        let cache = ProbeCache::default();
        let transient = |_p: PathBuf| async { CALLS.fetch_add(1, SeqCst); Probe::Transient };
        assert!(probe_cached(&cache, f.clone(), transient).await.is_none());
        assert!(probe_cached(&cache, f.clone(), transient).await.is_none());
        assert_eq!(CALLS.load(SeqCst), 2, "a timeout is asked again");
        let not_java = |_p: PathBuf| async { CALLS.fetch_add(1, SeqCst); Probe::NotJava };
        assert!(probe_cached(&cache, f.clone(), not_java).await.is_none());
        assert!(probe_cached(&cache, f.clone(), not_java).await.is_none());
        assert_eq!(CALLS.load(SeqCst), 3, "a definitive no is remembered");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn relative_path_entries_are_never_probed() {
        let dir = crate::util::scratch("rel-path");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(exe_name()), "x").unwrap();
        let sep = if cfg!(windows) { ";" } else { ":" };
        let var = format!("{sep}.{sep}bin{sep}{}", dir.display());
        let got = java_on_path(std::ffi::OsStr::new(&var));
        assert_eq!(got, vec![dir.join(exe_name())], "only the absolute folder counts");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A script that stands in for `java` (a `.cmd` on Windows, `sh` elsewhere).
    fn fake_java(tag: &str, body_win: &str, body_unix: &str) -> PathBuf {
        let dir = crate::util::scratch(tag);
        std::fs::create_dir_all(&dir).unwrap();
        let (name, body) = if cfg!(windows) { ("java.cmd", format!("@echo off\r\n{body_win}\r\n")) } else { ("java", format!("#!/bin/sh\n{body_unix}\n")) };
        let p = dir.join(name);
        std::fs::write(&p, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        p
    }

    const LIMIT: Duration = Duration::from_secs(5);

    #[tokio::test]
    async fn probe_rejects_a_missing_file_and_a_folder() {
        let dir = crate::util::scratch("probe-missing");
        std::fs::create_dir_all(&dir).unwrap();
        assert!(probe_exec(&dir.join("nope"), LIMIT).await.unwrap_err().is_rust("java_not_found"));
        assert!(probe_exec(&dir, LIMIT).await.unwrap_err().is_rust("java_not_found"));
    }

    #[test]
    fn check_rejects_unc_and_wrong_names_without_running_anything() {
        for p in ["\\\\host\\share\\bin\\java.exe", "//host/share/bin/java", "\\\\?\\UNC\\host\\s\\java.exe"] {
            assert!(check_java_path(Path::new(p)).unwrap_err().is_rust("java_invalid"), "{p}");
        }
        let dir = crate::util::scratch("check-name");
        std::fs::create_dir_all(&dir).unwrap();
        assert!(check_java_path(&dir.join("nope.exe")).unwrap_err().is_rust("java_not_found"));
        let marker = dir.join("ran.txt");
        let evil = dir.join("evil.exe");
        std::fs::write(&evil, "x").unwrap();
        assert!(check_java_path(&evil).unwrap_err().is_rust("java_invalid"));
        for ok in ["java", "JAVA.EXE", "javaw.exe", "Javaw"] {
            let f = dir.join(ok);
            std::fs::write(&f, "not run").unwrap();
            assert!(check_java_path(&f).is_ok(), "{ok}");
        }
        assert!(!marker.exists());
    }

    #[test]
    fn every_network_or_device_spelling_is_refused_before_touching_the_disk() {
        for p in [
            r"\\h\s\java.exe",
            "//h/s/java.exe",
            r"/\h\s\java.exe",
            r"\/h\s\java.exe",
            r"\\?\C:\jdk\bin\java.exe",
            r"\\.\C:\jdk\bin\java.exe",
            r"\??\C:\jdk\bin\java.exe",
            "  //h/s/java.exe",
        ] {
            assert!(is_network_or_device_path(p), "{p}");
            assert!(check_java_path(Path::new(p)).unwrap_err().is_rust("java_invalid"), "{p}");
        }
        assert!(!is_network_or_device_path(r"C:\jdk\bin\java.exe"));
        assert!(!is_network_or_device_path("/usr/lib/jvm/bin/java"));
    }

    #[tokio::test]
    async fn probe_java_refuses_network_paths_without_running() {
        assert!(probe_java(Path::new("//h/s/java.exe"), LIMIT).await.unwrap_err().is_rust("java_invalid"));
        assert!(probe_java(Path::new(r"\/h\s\javaw.exe"), LIMIT).await.unwrap_err().is_rust("java_invalid"));
    }

    #[tokio::test]
    async fn probe_java_checks_the_name_before_running() {
        let p = fake_java("probe-name", "echo openjdk version \"21\" 1>&2", "echo 'openjdk version \"21\"' >&2");
        // On Windows `java.cmd` is already not a Java name; on Unix the fake is called `java`, so rename it.
        #[cfg(unix)]
        let p = {
            let renamed = p.with_file_name("notjava");
            std::fs::rename(&p, &renamed).unwrap();
            renamed
        };
        assert!(probe_java(&p, LIMIT).await.unwrap_err().is_rust("java_invalid"));
    }

    #[tokio::test]
    async fn probe_rejects_a_file_that_is_not_an_executable() {
        let dir = crate::util::scratch("probe-text");
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("java.exe");
        std::fs::write(&p, "just text").unwrap();
        assert!(probe_exec(&p, LIMIT).await.unwrap_err().is_rust("java_invalid"));
    }

    #[tokio::test]
    async fn probe_accepts_a_jvm_answer() {
        let p = fake_java("probe-ok", "echo openjdk version \"21\" 2023-09-19 1>&2", "echo 'openjdk version \"21\" 2023-09-19' >&2");
        assert_eq!(probe_exec(&p, LIMIT).await.unwrap(), 21);
    }

    #[tokio::test]
    async fn probe_rejects_a_program_that_is_not_java() {
        let p = fake_java("probe-other", "echo hello", "echo hello");
        assert!(probe_exec(&p, LIMIT).await.unwrap_err().is_rust("java_invalid"));
    }

    #[tokio::test]
    async fn probe_rejects_a_failing_exit_code() {
        let p = fake_java("probe-exit", "echo openjdk version \"21\" 1>&2\r\nexit /b 1", "echo 'openjdk version \"21\"' >&2; exit 1");
        assert!(probe_exec(&p, LIMIT).await.unwrap_err().is_rust("java_invalid"));
    }

    #[tokio::test]
    async fn probe_gives_up_on_a_program_that_hangs() {
        let p = fake_java("probe-hang", "ping -n 30 127.0.0.1 >nul", "sleep 30");
        let started = std::time::Instant::now();
        let e = probe_exec(&p, Duration::from_millis(500)).await.unwrap_err();
        assert!(e.is_rust("java_invalid"));
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn picks_suitable() {
        let mk = |m| JavaInstall {
            path: PathBuf::from(format!("j{m}")),
            major: m,
        };
        let all = [mk(8), mk(17), mk(21)];
        assert_eq!(pick_suitable(&all, 8).map(|j| j.major), Some(8));
        assert_eq!(pick_suitable(&all, 17).map(|j| j.major), Some(17));
        assert_eq!(pick_suitable(&[mk(17)], 21).map(|j| j.major), None);
        assert_eq!(pick_suitable(&[mk(17)], 8).map(|j| j.major), None);
        assert_eq!(pick_suitable(&[mk(21)], 17).map(|j| j.major), Some(21));
    }
}
