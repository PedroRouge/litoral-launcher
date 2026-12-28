//! Putting a client of the catalog on disk: download with a SHA-256 check while it streams, safe
//! extraction, and one atomic swap into `runtimes/rust/<client>/<tag>/`. Nothing of a download is
//! ever run, or even unpacked, before its hash matches the catalog's.

use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::catalog::{self, Build, Client, Policy, MAX_ARTIFACT_BYTES};
use crate::control::Control;
use crate::download::{Downloader, Progress, ProgressTx, Tracker};
use crate::error::{Error, Result};
use crate::instance::Instance;
use crate::paths::Paths;
use crate::util::now_ms;

/// File inside the install folder that says "this was verified"; it holds the hash of the zip.
const VERIFIED: &str = ".verified";
/// More than this many files in the zip is not a game client.
const MAX_FILES: usize = 600;
/// Total size of what a zip may unpack to.
const MAX_UNPACKED: u64 = 1536 * 1024 * 1024;

/// What the UI can say about a client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum InstallStatus {
    NotInstalled,
    Installed { tag: String },
    /// There is no build for this computer's system.
    Unsupported,
    /// The catalog lists the client but nothing is published yet.
    Unavailable,
}

/// Stage names of the progress an install reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Download,
    Verify,
    Extract,
    Done,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Phase::Download => "download",
            Phase::Verify => "verify",
            Phase::Extract => "extract",
            Phase::Done => "done",
        }
    }
}

/// This computer, in the words of the catalog.
pub fn host() -> (&'static str, &'static str) {
    (std::env::consts::OS, std::env::consts::ARCH)
}

pub fn pick_build<'a>(client: &'a Client, os: &str, arch: &str) -> Option<&'a Build> {
    client.builds.iter().find(|b| b.os == os && b.arch == arch)
}

pub fn install_dir(paths: &Paths, client: &Client) -> PathBuf {
    paths.rust_runtimes().join(&client.id).join(&client.tag)
}

/// The program of an installed build.
pub fn exe_path(paths: &Paths, client: &Client, build: &Build) -> Result<PathBuf> {
    Paths::join_safe(&install_dir(paths, client), &build.exe)
}

fn status_for(paths: &Paths, client: &Client, os: &str, arch: &str) -> InstallStatus {
    if client.builds.is_empty() {
        return InstallStatus::Unavailable;
    }
    if super::platform::Platform::of(os, arch) == super::platform::Platform::Unsupported {
        return InstallStatus::Unsupported;
    }
    let Some(build) = pick_build(client, os, arch) else { return InstallStatus::Unsupported };
    let (Ok(exe), mark) = (exe_path(paths, client, build), install_dir(paths, client).join(VERIFIED)) else {
        return InstallStatus::NotInstalled;
    };
    let verified = std::fs::read_to_string(mark).is_ok_and(|h| h.trim().eq_ignore_ascii_case(&build.sha256));
    if verified && exe.is_file() {
        InstallStatus::Installed { tag: client.tag.clone() }
    } else {
        InstallStatus::NotInstalled
    }
}

pub async fn status(paths: &Paths, client: &Client) -> InstallStatus {
    let (os, arch) = host();
    let (paths, client) = (paths.clone(), client.clone());
    tokio::task::spawn_blocking(move || status_for(&paths, &client, os, arch))
        .await
        .unwrap_or(InstallStatus::NotInstalled)
}

fn send(tx: &Option<ProgressTx>, phase: Phase, done: u64, total: u64) {
    if let Some(tx) = tx {
        let _ = tx.send(Progress {
            stage: phase.as_str().into(),
            bytes_done: done,
            bytes_total: total,
            files_done: 0,
            files_total: 0,
            message: None,
        });
    }
}

/// What an install works with.
pub struct Env<'a> {
    pub paths: &'a Paths,
    pub downloader: &'a Downloader,
    pub control: &'a Control,
    pub policy: &'a Policy,
}

/// Installs the client for this computer. See the module docs.
pub async fn install(env: &Env<'_>, client: &Client, tx: Option<ProgressTx>) -> Result<()> {
    let (os, arch) = host();
    install_for(env, client, (os, arch), tx).await
}

pub(crate) async fn install_for(env: &Env<'_>, client: &Client, host: (&str, &str), tx: Option<ProgressTx>) -> Result<()> {
    install_inner(env, client, host, tx, false).await
}

/// Installs again even if the folder says it is installed (it may be damaged): the new copy is
/// downloaded, verified and unpacked beside the old one and only then swapped in, so a failure at any
/// point leaves what was there untouched. Refuses when `running` is an instance that uses this client.
pub async fn reinstall(env: &Env<'_>, client: &Client, running: Option<&Instance>, tx: Option<ProgressTx>) -> Result<()> {
    let (os, arch) = host();
    reinstall_for(env, client, (os, arch), running, tx).await
}

pub(crate) async fn reinstall_for(
    env: &Env<'_>,
    client: &Client,
    host: (&str, &str),
    running: Option<&Instance>,
    tx: Option<ProgressTx>,
) -> Result<()> {
    if running.is_some_and(|i| i.rust_client.as_deref() == Some(client.id.as_str())) {
        return Err(Error::rust("rust_client_in_use", "a game is running with this client; close it first"));
    }
    if !catalog::valid_id(&client.id) || crate::loader::validate_token(&client.tag).is_err() {
        return Err(Error::rust("rust_catalog_invalid", "bad client id or tag"));
    }
    ensure_inside_root(env.paths, client)?;
    install_inner(env, client, host, tx, true).await
}

/// The folder that gets replaced must be the one under `runtimes/rust/<client>/<tag>` of this launcher:
/// no link on the way (it could point anywhere) and, once resolved, still under the launcher's root.
fn ensure_inside_root(paths: &Paths, client: &Client) -> Result<()> {
    let unsafe_path = |why: &str| Error::rust("rust_unsafe_path", format!("refusing to touch the client folder: {why}"));
    let dir = install_dir(paths, client);
    let mut cur = paths.root().to_path_buf();
    let rel = dir.strip_prefix(paths.root()).map_err(|_| unsafe_path("outside the launcher folder"))?;
    for part in rel.components() {
        cur.push(part);
        match std::fs::symlink_metadata(&cur) {
            Ok(m) if m.file_type().is_symlink() => return Err(unsafe_path("a link on the way")),
            #[cfg(windows)]
            Ok(m) if std::os::windows::fs::MetadataExt::file_attributes(&m) & 0x400 != 0 => {
                return Err(unsafe_path("a link on the way"))
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(e.into()),
        }
    }
    if dir.exists() {
        let real = dir.canonicalize()?;
        let root = paths.root().canonicalize()?;
        if !real.starts_with(&root) {
            return Err(unsafe_path("it resolves outside the launcher folder"));
        }
    }
    Ok(())
}

async fn install_inner(env: &Env<'_>, client: &Client, (os, arch): (&str, &str), tx: Option<ProgressTx>, force: bool) -> Result<()> {
    let Env { paths, downloader, control, policy } = *env;
    if client.builds.is_empty() {
        return Err(Error::rust("rust_not_published", format!("{} has no build published yet", client.name)));
    }
    let build = pick_build(client, os, arch)
        .ok_or_else(|| Error::rust("rust_unsupported_platform", format!("{} has no build for {os} {arch}", client.name)))?;
    // The catalog was checked when it was loaded; what is about to be run is checked again.
    let mut build = build.clone();
    catalog::check_build(&mut build, policy).map_err(|why| Error::rust("rust_catalog_invalid", why))?;
    if !catalog::valid_id(&client.id) || crate::loader::validate_token(&client.tag).is_err() {
        return Err(Error::rust("rust_catalog_invalid", "bad client id or tag"));
    }
    if !force && status_for(paths, client, os, arch) == (InstallStatus::Installed { tag: client.tag.clone() }) {
        send(&tx, Phase::Done, 1, 1);
        return Ok(());
    }
    control.check()?;

    let work = paths.rust_runtimes().join(&client.id).join(".work");
    let zip = work.join(format!("{}-{}.zip", client.tag, &build.sha256[..12]));
    let run = async {
        tokio::fs::create_dir_all(&work).await?;
        fetch(downloader, &build, &zip, &tx).await?;
        control.check()?;
        send(&tx, Phase::Verify, 1, 1);
        let final_dir = install_dir(paths, client);
        let staging = final_dir.with_file_name(format!(".{}.partial-{}", client.tag, now_ms()));
        let result = unpack_and_swap(&zip, &staging, &final_dir, &build, &tx).await;
        if result.is_err() {
            let _ = tokio::fs::remove_dir_all(&staging).await;
        }
        result
    };
    let out = run.await;
    let _ = tokio::fs::remove_file(&zip).await;
    out?;
    send(&tx, Phase::Done, 1, 1);
    Ok(())
}

/// Brings the zip to `dest`, checked against the catalog's hash.
async fn fetch(downloader: &Downloader, build: &Build, dest: &Path, tx: &Option<ProgressTx>) -> Result<()> {
    let parsed = reqwest::Url::parse(&build.url).map_err(|e| Error::rust("rust_catalog_invalid", e))?;
    let max = MAX_ARTIFACT_BYTES.min(build.size.saturating_mul(3));
    let hashed = if parsed.scheme() == "file" {
        let src = parsed.to_file_path().map_err(|_| Error::rust("rust_catalog_invalid", "bad file address"))?;
        copy_local(&src, dest, &build.sha256, max, tx).await
    } else {
        let tracker = Tracker::new(Phase::Download.as_str(), tx.clone());
        // The zip may only be redirected inside GitHub (release asset storage), over https.
        let strict = downloader.clone().with_client(super::catalog::artifact_client()?);
        strict.download_sha256(&build.url, dest, &build.sha256, build.size, max, &tracker).await
    };
    hashed.map_err(|e| match e {
        Error::HashMismatch { expected, actual, .. } => Error::rust(
            "rust_hash_mismatch",
            format!("the downloaded file is not the one the catalog pins (expected {}, got {})", &expected[..12.min(expected.len())], &actual[..12.min(actual.len())]),
        ),
        other => other,
    })
}

/// A development build file: copied and hashed the same way a download is.
async fn copy_local(src: &Path, dest: &Path, sha256: &str, max: u64, tx: &Option<ProgressTx>) -> Result<()> {
    let (src, dest, sha256, tx) = (src.to_path_buf(), dest.to_path_buf(), sha256.to_string(), tx.clone());
    tokio::task::spawn_blocking(move || -> Result<()> {
        let mut input = std::fs::File::open(&src)?;
        let total = input.metadata()?.len();
        if total > max {
            return Err(Error::rust("rust_download_too_large", "the file is larger than the catalog says"));
        }
        let tmp = dest.with_extension("zip.part");
        let mut out = std::fs::File::create(&tmp)?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 256 * 1024];
        let mut done = 0u64;
        loop {
            let n = input.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            out.write_all(&buf[..n])?;
            done += n as u64;
            send(&tx, Phase::Download, done, total);
        }
        out.flush()?;
        drop(out);
        let actual = hex::encode(hasher.finalize());
        if !actual.eq_ignore_ascii_case(&sha256) {
            let _ = std::fs::remove_file(&tmp);
            return Err(Error::HashMismatch { path: dest, expected: sha256, actual });
        }
        std::fs::rename(&tmp, &dest)?;
        Ok(())
    })
    .await
    .map_err(|e| Error::Task(e.to_string()))?
}

async fn unpack_and_swap(zip: &Path, staging: &Path, final_dir: &Path, build: &Build, tx: &Option<ProgressTx>) -> Result<()> {
    let (zip, staging, final_dir, build, tx) = (zip.to_path_buf(), staging.to_path_buf(), final_dir.to_path_buf(), build.clone(), tx.clone());
    tokio::task::spawn_blocking(move || -> Result<()> {
        send(&tx, Phase::Extract, 0, 1);
        extract_zip(&zip, &staging)?;
        let exe = Paths::join_safe(&staging, &build.exe)?;
        if !exe.is_file() {
            return Err(Error::rust("rust_catalog_invalid", format!("{} is not inside the downloaded file", build.exe)));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755))?;
        }
        std::fs::write(staging.join(VERIFIED), &build.sha256)?;
        send(&tx, Phase::Extract, 1, 1);
        // Swap: the old folder steps aside first so a failure here leaves the old install whole.
        let aside = final_dir.with_file_name(format!(".old-{}", now_ms()));
        let had_old = final_dir.exists();
        if had_old {
            std::fs::rename(&final_dir, &aside)?;
        }
        if let Err(e) = std::fs::rename(&staging, &final_dir) {
            if had_old {
                let _ = std::fs::rename(&aside, &final_dir);
            }
            return Err(e.into());
        }
        if had_old {
            let _ = std::fs::remove_dir_all(&aside);
        }
        Ok(())
    })
    .await
    .map_err(|e| Error::Task(e.to_string()))?
}

fn unsafe_zip(why: impl std::fmt::Display) -> Error {
    Error::rust("rust_zip_unsafe", why)
}

/// Unpacks `zip` into the new folder `dest`. Refuses names that leave it (zip-slip), links, repeated
/// names, drive or stream names, and anything that unpacks to more than it says.
pub(crate) fn extract_zip(zip: &Path, dest: &Path) -> Result<()> {
    let mut archive = zip::ZipArchive::new(std::fs::File::open(zip)?)?;
    if archive.len() > MAX_FILES {
        return Err(unsafe_zip("too many files"));
    }
    std::fs::create_dir_all(dest)?;
    let mut seen = HashSet::new();
    let mut budget = MAX_UNPACKED;
    for i in 0..archive.len() {
        let entry = archive.by_index(i)?;
        let raw = entry.name()?.to_string();
        let rel = entry.enclosed_name().ok_or_else(|| unsafe_zip(format!("path leaves the folder: {raw}")))?;
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        // zip >= 9 `enclosed_name` drops a leading root or drive prefix instead of refusing it, so the
        // raw name is checked too: an absolute path or a drive letter is never a legitimate entry.
        if raw.contains('\\') || raw.starts_with('/') || raw.contains(':') || rel_str.contains(':') || rel_str.starts_with('/') {
            return Err(unsafe_zip(format!("odd path: {raw}")));
        }
        // zip >= 9 `unix_mode()` clears setuid/setgid/sticky; read the bits as stored so they are still refused.
        let attrs = entry.external_attributes() >> 16;
        let mode = if entry.system() == zip::System::Unix && attrs != 0 { Some(attrs) } else { entry.unix_mode() };
        if mode.is_some_and(|m| m & 0o170000 == 0o120000) {
            return Err(unsafe_zip(format!("link inside the file: {raw}")));
        }
        // Only plain files and folders: no device, pipe or socket, and nothing that would run as
        // somebody else (setuid, setgid) or stick around (sticky).
        if mode.is_some_and(|m| !matches!(m & 0o170000, 0 | 0o100000 | 0o040000)) {
            return Err(unsafe_zip(format!("special file inside the file: {raw}")));
        }
        if mode.is_some_and(|m| m & 0o7000 != 0) {
            return Err(unsafe_zip(format!("file with special permissions inside the file: {raw}")));
        }
        if !seen.insert(rel_str.to_ascii_lowercase()) {
            return Err(unsafe_zip(format!("repeated path: {raw}")));
        }
        let target = Paths::join_safe(dest, &rel_str).map_err(|_| unsafe_zip(format!("path leaves the folder: {raw}")))?;
        if entry.is_dir() {
            std::fs::create_dir_all(&target)?;
            #[cfg(unix)]
            set_unix_mode(&target, 0o755)?;
            continue;
        }
        if entry.size() > budget {
            return Err(unsafe_zip("it unpacks to more than allowed"));
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut out = std::fs::OpenOptions::new().write(true).create_new(true).open(&target)?;
        // The size in the header is a claim: only what really comes out counts.
        let written = std::io::copy(&mut entry.take(budget + 1), &mut out)?;
        if written > budget {
            return Err(unsafe_zip("it unpacks to more than allowed"));
        }
        budget -= written;
        drop(out);
        // The execute bit of the zip is kept (the client and its libraries need it), nothing else of the
        // permissions it carries is: readable by all, writable by the owner.
        #[cfg(unix)]
        set_unix_mode(&target, if mode.is_some_and(|m| m & 0o111 != 0) { 0o755 } else { 0o644 })?;
    }
    Ok(())
}

#[cfg(unix)]
fn set_unix_mode(path: &Path, mode: u32) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{self, Req, Resp};
    use zip::write::SimpleFileOptions;

    fn tmp(tag: &str) -> PathBuf {
        crate::util::scratch(tag)
    }

    fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, data) in files {
            w.start_file(*name, SimpleFileOptions::default().unix_permissions(0o755)).unwrap();
            w.write_all(data).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    fn sha(b: &[u8]) -> String {
        hex::encode(Sha256::digest(b))
    }

    fn client_with(url: &str, bytes: &[u8], tag: &str) -> Client {
        serde_json::from_value(serde_json::json!({
            "id": "litoral-rust-client", "name": "Litoral Rust Client", "license": "GPL-3.0-or-later",
            "homepage": "https://github.com/PedroRouge/litoral-launcher", "tag": tag, "stability": "experimental",
            "builds": [{ "os": "windows", "arch": "x86_64", "url": url, "sha256": sha(bytes), "size": bytes.len(), "exe": "client.exe" }],
            "versions": [{ "mc": "26.3", "support": "native" }]
        }))
        .unwrap()
    }

    fn dev() -> Policy {
        Policy::for_build(true, false)
    }

    fn release() -> Policy {
        Policy::for_build(false, false)
    }

    async fn run(paths: &Paths, client: &Client, policy: &Policy, control: &Control, platform: (&str, &str), tx: Option<ProgressTx>) -> Result<()> {
        let dl = Downloader::new(reqwest::Client::new());
        install_for(&Env { paths, downloader: &dl, control, policy }, client, platform, tx).await
    }

    async fn install_from_http(dir: &Path, bytes: Vec<u8>, claimed: &[u8]) -> (Result<()>, Client, Paths) {
        let body = bytes.clone();
        let srv = mock::start(move |_: &Req| Resp::bytes(body.clone())).await;
        let url = format!("{}/client.zip", srv.base);
        let client = client_with(&url, claimed, "v1");
        let paths = Paths::new(dir.to_path_buf());
        let dl = Downloader::new(reqwest::Client::new());
        // The catalog only allows https from our own repository, so a local http server is reached
        // through `fetch` itself, the step that does the download and the hash check.
        let build = client.builds[0].clone();
        let work = paths.rust_runtimes().join(&client.id).join(".work");
        tokio::fs::create_dir_all(&work).await.unwrap();
        let zip = work.join("c.zip");
        let r = fetch(&dl, &build, &zip, &None).await;
        let out = match r {
            Ok(()) => {
                let final_dir = install_dir(&paths, &client);
                let staging = final_dir.with_file_name(".stage");
                unpack_and_swap(&zip, &staging, &final_dir, &build, &None).await
            }
            Err(e) => Err(e),
        };
        drop(srv);
        (out, client, paths)
    }

    #[tokio::test]
    async fn a_good_download_is_installed_and_marked_verified() {
        let dir = tmp("ok");
        let bytes = zip_of(&[("client.exe", b"MZ fake"), ("openal.dll", b"dll")]);
        let (out, client, paths) = install_from_http(&dir, bytes.clone(), &bytes).await;
        out.expect("installs");
        assert_eq!(status_for(&paths, &client, "windows", "x86_64"), InstallStatus::Installed { tag: "v1".into() });
        assert_eq!(status_for(&paths, &client, "linux", "x86_64"), InstallStatus::Unsupported);
        let exe = exe_path(&paths, &client, &client.builds[0]).unwrap();
        assert_eq!(std::fs::read(exe).unwrap(), b"MZ fake");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_file_that_is_not_the_pinned_one_is_refused_and_nothing_is_unpacked() {
        let dir = tmp("hash");
        let served = zip_of(&[("client.exe", b"evil")]);
        let pinned = zip_of(&[("client.exe", b"good")]);
        let (out, client, paths) = install_from_http(&dir, served, &pinned).await;
        let err = out.unwrap_err();
        assert!(err.is_rust("rust_hash_mismatch"), "{err}");
        assert!(!install_dir(&paths, &client).exists());
        let work = paths.rust_runtimes().join(&client.id).join(".work");
        let leftovers: Vec<_> = std::fs::read_dir(&work).map(|d| d.flatten().map(|e| e.file_name()).collect()).unwrap_or_default();
        assert!(leftovers.is_empty(), "no partial file stays: {leftovers:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_download_bigger_than_the_catalog_says_is_cut_off() {
        let dir = tmp("big");
        let real = vec![7u8; 50_000];
        // the catalog claims a tiny file: the cap is three times that
        let claimed_small = vec![1u8; 100];
        let body = real.clone();
        let srv = mock::start(move |_: &Req| Resp::bytes(body.clone())).await;
        let client = client_with(&format!("{}/c.zip", srv.base), &claimed_small, "v1");
        let paths = Paths::new(dir.clone());
        let dl = Downloader::new(reqwest::Client::new());
        let zip = dir.join("c.zip");
        let e = fetch(&dl, &client.builds[0], &zip, &None).await.unwrap_err();
        assert!(e.is_rust("rust_download_too_large"), "{e}");
        assert!(!zip.exists() && !dir.join("c.zip.part").exists());
        drop(paths);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn the_whole_install_runs_from_a_local_file_in_development() {
        let dir = tmp("local");
        let bytes = zip_of(&[("client.exe", b"MZ local")]);
        let file = dir.join("dist").join("client.zip");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, &bytes).unwrap();
        let url = reqwest::Url::from_file_path(&file).unwrap().to_string();
        let client = client_with(&url, &bytes, "v7");
        let paths = Paths::new(dir.join("data"));
        let win = ("windows", "x86_64");
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();

        // a release build refuses the file address outright
        let e = run(&paths, &client, &release(), &Control::default(), win, None).await.unwrap_err();
        assert!(e.is_rust("rust_catalog_invalid"), "{e}");
        assert!(!install_dir(&paths, &client).exists());

        run(&paths, &client, &dev(), &Control::default(), win, Some(tx)).await.unwrap();
        assert_eq!(status_for(&paths, &client, "windows", "x86_64"), InstallStatus::Installed { tag: "v7".into() });
        let mut stages = Vec::new();
        while let Ok(p) = rx.try_recv() {
            if stages.last() != Some(&p.stage) {
                stages.push(p.stage);
            }
        }
        assert_eq!(stages, ["download", "verify", "extract", "done"]);

        // a second run finds it installed and does nothing
        run(&paths, &client, &dev(), &Control::default(), win, None).await.unwrap();

        // the catalog now pins another hash for the same tag: what is on disk no longer counts
        let mut changed = client.clone();
        changed.builds[0].sha256 = sha(b"something else");
        assert_eq!(status_for(&paths, &changed, "windows", "x86_64"), InstallStatus::NotInstalled);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_cancelled_install_leaves_nothing_behind() {
        let dir = tmp("cancel");
        let bytes = zip_of(&[("client.exe", b"x")]);
        let file = dir.join("c.zip");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&file, &bytes).unwrap();
        let client = client_with(reqwest::Url::from_file_path(&file).unwrap().as_str(), &bytes, "v1");
        let paths = Paths::new(dir.join("data"));
        let control = Control::default();
        control.cancel();
        let e = run(&paths, &client, &dev(), &control, ("windows", "x86_64"), None).await.unwrap_err();
        assert!(matches!(e, Error::Cancelled), "{e}");
        assert!(!install_dir(&paths, &client).exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn nothing_published_and_no_build_for_this_system_have_their_own_errors() {
        let dir = tmp("none");
        let paths = Paths::new(dir.clone());
        let mut client = client_with("https://x.example/a.zip", b"x", "v1");
        let e = run(&paths, &client, &release(), &Control::default(), ("linux", "x86_64"), None).await.unwrap_err();
        assert!(e.is_rust("rust_unsupported_platform"), "{e}");
        assert_eq!(status_for(&paths, &client, "linux", "x86_64"), InstallStatus::Unsupported);
        client.builds.clear();
        let e = run(&paths, &client, &release(), &Control::default(), ("windows", "x86_64"), None).await.unwrap_err();
        assert!(e.is_rust("rust_not_published"), "{e}");
        assert_eq!(status_for(&paths, &client, "windows", "x86_64"), InstallStatus::Unavailable);
        let _ = std::fs::remove_dir_all(dir);
    }

    fn extract(files: &[(&str, &[u8])]) -> (Result<()>, PathBuf) {
        let dir = tmp("zip");
        std::fs::create_dir_all(&dir).unwrap();
        let zip = dir.join("a.zip");
        std::fs::write(&zip, zip_of(files)).unwrap();
        let dest = dir.join("out");
        (extract_zip(&zip, &dest), dir)
    }

    #[test]
    fn zip_slip_is_refused() {
        for name in ["../evil.txt", "a/../../evil.txt", "/abs/evil.txt", "..\\evil.txt", "C:/evil.txt", "a/b:stream"] {
            let (r, dir) = extract(&[("client.exe", b"ok"), (name, b"x")]);
            let e = r.unwrap_err();
            assert!(e.is_rust("rust_zip_unsafe"), "{name}: {e}");
            assert!(!dir.join("evil.txt").exists(), "{name}");
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn repeated_names_and_links_and_bombs_are_refused() {
        let (r, dir) = extract(&[("client.exe", b"a"), ("CLIENT.EXE", b"b")]);
        assert!(r.unwrap_err().is_rust("rust_zip_unsafe"));
        let _ = std::fs::remove_dir_all(dir);

        let dir = tmp("link");
        std::fs::create_dir_all(&dir).unwrap();
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        w.add_symlink("lib", "/etc", SimpleFileOptions::default()).unwrap();
        std::fs::write(dir.join("l.zip"), w.finish().unwrap().into_inner()).unwrap();
        assert!(extract_zip(&dir.join("l.zip"), &dir.join("out")).unwrap_err().is_rust("rust_zip_unsafe"));
        let _ = std::fs::remove_dir_all(dir);

        let many: Vec<(String, Vec<u8>)> = (0..=MAX_FILES).map(|i| (format!("f{i}"), vec![0u8])).collect();
        let refs: Vec<(&str, &[u8])> = many.iter().map(|(n, d)| (n.as_str(), d.as_slice())).collect();
        let (r, dir) = extract(&refs);
        assert!(r.unwrap_err().is_rust("rust_zip_unsafe"));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A zip whose entries carry the given unix modes (the writer cannot make a setuid or a device).
    fn zip_with_modes(files: &[(&str, u32)]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, _) in files {
            w.start_file(*name, SimpleFileOptions::default()).unwrap();
            w.write_all(b"x").unwrap();
        }
        let mut bytes = w.finish().unwrap().into_inner();
        let mut at = 0;
        let mut index = 0;
        while let Some(pos) = bytes[at..].windows(4).position(|w| w == [0x50, 0x4b, 0x01, 0x02]) {
            let h = at + pos;
            bytes[h + 5] = 3; // made by: Unix
            bytes[h + 38..h + 42].copy_from_slice(&(files[index].1 << 16).to_le_bytes());
            let name_len = u16::from_le_bytes([bytes[h + 28], bytes[h + 29]]) as usize;
            let extra_len = u16::from_le_bytes([bytes[h + 30], bytes[h + 31]]) as usize;
            let comment_len = u16::from_le_bytes([bytes[h + 32], bytes[h + 33]]) as usize;
            at = h + 46 + name_len + extra_len + comment_len;
            index += 1;
            if index == files.len() {
                break;
            }
        }
        assert_eq!(index, files.len());
        bytes
    }

    fn extract_modes(files: &[(&str, u32)]) -> (Result<()>, PathBuf) {
        let dir = tmp("modes");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("m.zip"), zip_with_modes(files)).unwrap();
        (extract_zip(&dir.join("m.zip"), &dir.join("out")), dir)
    }

    #[test]
    fn special_files_and_special_permissions_are_refused() {
        for (what, mode) in [
            ("setuid", 0o104755),
            ("setgid", 0o102755),
            ("sticky", 0o101755),
            ("device", 0o020644),
            ("block device", 0o060644),
            ("pipe", 0o010644),
            ("socket", 0o140644),
            ("link", 0o120777),
        ] {
            let (r, dir) = extract_modes(&[("litoral-rust-client", 0o100755), ("evil", mode)]);
            assert!(r.unwrap_err().is_rust("rust_zip_unsafe"), "{what}");
            let _ = std::fs::remove_dir_all(dir);
        }
        // The usual modes of a Linux package are fine.
        let (r, dir) = extract_modes(&[("litoral-rust-client", 0o100755), ("libopenal.so", 0o100755), ("LICENSE", 0o100644), ("licenses/MIT.txt", 0o100644)]);
        r.expect("plain files and folders");
        assert!(dir.join("out/libopenal.so").is_file());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn the_execute_bit_survives_and_nothing_else_does() {
        use std::os::unix::fs::PermissionsExt;
        let (r, dir) = extract_modes(&[
            ("litoral-rust-client", 0o100755),
            ("libopenal.so", 0o100755),
            ("LICENSE", 0o100664),
            ("secret.txt", 0o100600),
            ("licenses/x.txt", 0o100666),
        ]);
        r.unwrap();
        let mode = |p: &str| std::fs::metadata(dir.join("out").join(p)).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode("litoral-rust-client"), 0o755);
        assert_eq!(mode("libopenal.so"), 0o755);
        assert_eq!(mode("LICENSE"), 0o644);
        assert_eq!(mode("secret.txt"), 0o644);
        assert_eq!(mode("licenses/x.txt"), 0o644);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_normal_zip_with_folders_unpacks() {
        let (r, dir) = extract(&[("client.exe", b"a"), ("lib/openal.dll", b"b"), ("lib/deep/x.bin", b"c")]);
        r.unwrap();
        assert_eq!(std::fs::read(dir.join("out/lib/deep/x.bin")).unwrap(), b"c");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn reinstalling_replaces_a_damaged_install() {
        let dir = tmp("reinstall");
        let bytes = zip_of(&[("client.exe", b"MZ good"), ("openal.dll", b"dll")]);
        let (out, client, paths) = install_from_http(&dir, bytes.clone(), &bytes).await;
        out.expect("installs");
        let exe = exe_path(&paths, &client, &client.builds[0]).unwrap();
        std::fs::write(&exe, b"corrupt").unwrap();
        std::fs::remove_file(install_dir(&paths, &client).join("openal.dll")).unwrap();
        // A plain install says "already installed" and leaves the damage.
        let file = dir.join("c.zip");
        std::fs::write(&file, &bytes).unwrap();
        let client = client_with(reqwest::Url::from_file_path(&file).unwrap().as_str(), &bytes, "v1");
        let dl = Downloader::new(reqwest::Client::new());
        let policy = dev();
        let control = Control::default();
        let env = Env { paths: &paths, downloader: &dl, control: &control, policy: &policy };
        install_for(&env, &client, ("windows", "x86_64"), None).await.unwrap();
        assert_eq!(std::fs::read(&exe).unwrap(), b"corrupt");
        // What is not the client must survive: worlds and game caches of an instance, shared resources.
        let world = paths.game_dir("inst").unwrap().join("saves").join("w").join("level.dat");
        let cache = paths.game_dir("inst").unwrap().join(".litoral-cache").join("26.3").join("atlas.bin");
        let shared = paths.rust_shared(&client.id).join("assets").join("indexes.json");
        for f in [&world, &cache, &shared] {
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, b"keep me").unwrap();
        }
        reinstall_for(&env, &client, ("windows", "x86_64"), None, None).await.expect("reinstalls");
        for f in [&world, &cache, &shared] {
            assert_eq!(std::fs::read(f).unwrap(), b"keep me", "{}", f.display());
        }
        assert_eq!(std::fs::read(&exe).unwrap(), b"MZ good");
        assert!(install_dir(&paths, &client).join("openal.dll").is_file());
        let leftovers: Vec<_> = std::fs::read_dir(install_dir(&paths, &client).parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()))
            .filter(|n| n.starts_with('.') && n != ".work")
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_failed_reinstall_leaves_the_old_install_whole() {
        let dir = tmp("reinstall-fail");
        let bytes = zip_of(&[("client.exe", b"MZ old")]);
        let (out, client, paths) = install_from_http(&dir, bytes.clone(), &bytes).await;
        out.expect("installs");
        // The catalog now pins a hash the file does not have.
        let file = dir.join("c.zip");
        std::fs::write(&file, &bytes).unwrap();
        let mut bad = client_with(reqwest::Url::from_file_path(&file).unwrap().as_str(), &bytes, "v1");
        bad.builds[0].sha256 = "ab".repeat(32);
        let dl = Downloader::new(reqwest::Client::new());
        let policy = dev();
        let control = Control::default();
        let env = Env { paths: &paths, downloader: &dl, control: &control, policy: &policy };
        let e = reinstall_for(&env, &bad, ("windows", "x86_64"), None, None).await.unwrap_err();
        assert!(e.is_rust("rust_hash_mismatch"), "{e}");
        assert_eq!(std::fs::read(exe_path(&paths, &client, &client.builds[0]).unwrap()).unwrap(), b"MZ old");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn reinstalling_is_refused_while_a_game_uses_the_client() {
        let dir = tmp("reinstall-busy");
        let bytes = zip_of(&[("client.exe", b"MZ")]);
        let (out, client, paths) = install_from_http(&dir, bytes.clone(), &bytes).await;
        out.expect("installs");
        let dl = Downloader::new(reqwest::Client::new());
        let policy = dev();
        let control = Control::default();
        let env = Env { paths: &paths, downloader: &dl, control: &control, policy: &policy };
        let mut inst: Instance = serde_json::from_value(serde_json::json!({
            "id": "a", "name": "a", "mc_version": "26.3", "loader": "vanilla", "ram_mb": 1024, "created": 0
        }))
        .unwrap_or_else(|_| panic!("instance"));
        inst.rust_client = Some(client.id.clone());
        let e = reinstall_for(&env, &client, ("windows", "x86_64"), Some(&inst), None).await.unwrap_err();
        assert!(e.is_rust("rust_client_in_use"), "{e}");
        // Another client running is no obstacle.
        inst.rust_client = Some("other".into());
        let file = dir.join("c.zip");
        std::fs::write(&file, &bytes).unwrap();
        let local = client_with(reqwest::Url::from_file_path(&file).unwrap().as_str(), &bytes, "v1");
        reinstall_for(&env, &local, ("windows", "x86_64"), Some(&inst), None).await.expect("fine");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn reinstalling_never_touches_anything_outside_the_root() {
        let dir = tmp("reinstall-root");
        let bytes = zip_of(&[("client.exe", b"MZ")]);
        let outside = dir.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("precious.txt"), b"keep").unwrap();
        let file = dir.join("c.zip");
        std::fs::write(&file, &bytes).unwrap();
        let client = client_with(reqwest::Url::from_file_path(&file).unwrap().as_str(), &bytes, "v1");
        let paths = Paths::new(dir.join("data"));
        // `runtimes/rust/<client>` is a link to a folder outside the launcher's.
        std::fs::create_dir_all(paths.rust_runtimes()).unwrap();
        let link = paths.rust_runtimes().join(&client.id);
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(&outside, &link).is_ok();
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_dir(&outside, &link).is_ok()
            // No privilege for symlinks: a junction needs none and is just as much a way out.
            || std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&link)
                .arg(&outside)
                .output()
                .is_ok_and(|o| o.status.success());
        let dl = Downloader::new(reqwest::Client::new());
        let policy = dev();
        let control = Control::default();
        let env = Env { paths: &paths, downloader: &dl, control: &control, policy: &policy };
        if made {
            let e = reinstall_for(&env, &client, ("windows", "x86_64"), None, None).await.unwrap_err();
            assert!(e.is_rust("rust_unsafe_path"), "{e}");
            assert_eq!(std::fs::read(outside.join("precious.txt")).unwrap(), b"keep");
            assert!(std::fs::read_dir(&outside).unwrap().count() == 1, "nothing was created outside");
        } else {
            eprintln!("link not allowed on this machine: link case skipped");
        }
        // A tag that climbs out is refused before any path is built.
        let mut evil = client.clone();
        evil.tag = "../../outside".into();
        let e = reinstall_for(&env, &evil, ("windows", "x86_64"), None, None).await.unwrap_err();
        assert!(e.is_rust("rust_catalog_invalid"), "{e}");
        assert!(outside.join("precious.txt").is_file());
        let _ = std::fs::remove_dir_all(dir);
    }
}
