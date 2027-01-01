#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Litoral Launcher setup. It fetches the newest release, checks its signature against the updater key that
//! is built into the launcher, runs the regular installer silently and opens the launcher. The window is ours;
//! the heavy lifting is still the signed installer, so uninstall and auto-update behave exactly as before.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

const LATEST_JSON: &str = "https://github.com/PedroRouge/litoral-launcher/releases/latest/download/latest.json";
const ASSET_PREFIX: &str = "https://github.com/PedroRouge/litoral-launcher/releases/download/";
const PLATFORM: &str = "windows-x86_64";
const PRODUCT: &str = "Litoral Launcher";
const EXE: &str = "litoral-launcher.exe";
/// Same public key as the launcher's updater (src-tauri/tauri.conf.json); a test keeps them equal.
const UPDATER_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDc0RUQxQ0UxMEM4MTZBNTIKUldSU2FvRU00Unp0ZE9SYmZDU3crOGQ2MEZPM3ZjV3kveUNyaFBMcC92Z1dzc2JxMndxSG8rMksK";
const MAX_SETUP_BYTES: u64 = 200 * 1024 * 1024;

#[derive(Deserialize)]
struct Latest {
    version: String,
    platforms: HashMap<String, Platform>,
}

#[derive(Deserialize)]
struct Platform {
    url: String,
    signature: String,
}

#[derive(Serialize, Clone)]
struct Info {
    default_dir: String,
    installed: Option<String>,
}

#[derive(Serialize, Clone)]
struct Step<'a> {
    id: &'a str,
    version: Option<&'a str>,
}

#[derive(Serialize, Clone)]
struct Progress {
    received: u64,
    total: u64,
}

fn default_dir() -> PathBuf {
    dirs::data_local_dir().unwrap_or_else(|| PathBuf::from(".")).join(PRODUCT)
}

fn exe_in(dir: &Path) -> PathBuf {
    dir.join(EXE)
}

/// A release asset is only trusted when it lives in this project's release downloads.
fn trusted_url(url: &str) -> bool {
    url.starts_with(ASSET_PREFIX) && url.ends_with(".exe") && !url.contains("..")
}

/// `major.minor.patch` as numbers (a pre-release suffix is ignored); `None` for anything else.
fn parse_version(v: &str) -> Option<(u64, u64, u64)> {
    let core = v.trim().trim_start_matches('v').split(['-', '+']).next()?;
    let mut it = core.split('.');
    let mut n = || it.next()?.parse::<u64>().ok();
    let out = (n()?, n()?, n()?);
    it.next().is_none().then_some(out)
}

/// A release is only taken when it is not older than this setup (a tampered or stale `latest.json` must not
/// roll the player back to an old, signed installer with known holes) and its file is named for that version.
fn acceptable_release(version: &str, url: &str) -> bool {
    let (Some(latest), Some(own)) = (parse_version(version), parse_version(env!("CARGO_PKG_VERSION"))) else {
        return false;
    };
    let file = url.rsplit('/').next().unwrap_or_default();
    latest >= own && file.contains(&format!("_{}_", version.trim().trim_start_matches('v')))
}

/// A folder the player picked for the install, as it goes onto the installer's command line after `/D=`.
/// It must be an absolute local path with no quotes, control characters, `..` or switch-like text, so that
/// nothing but a folder reaches NSIS (`/D=` is parsed as "the rest of the line").
fn valid_install_dir(raw: &str) -> Option<PathBuf> {
    let d = raw.trim();
    if d.is_empty() || d.len() > 240 || d.contains(['"', '|', '<', '>', '*', '?']) || d.chars().any(char::is_control) {
        return None;
    }
    let lower = d.to_ascii_lowercase();
    if lower.contains(" /") || d.starts_with("\\\\") || d.starts_with("//") {
        return None;
    }
    let p = Path::new(d);
    if !p.is_absolute() || p.components().any(|c| matches!(c, Component::ParentDir | Component::CurDir)) {
        return None;
    }
    Some(p.to_path_buf())
}

/// Where the launcher was installed by this run: the only file `launch` will ever start.
#[derive(Default)]
struct Installed(Mutex<Option<PathBuf>>);

fn verify(data: &[u8], signature_b64: &str) -> Result<(), String> {
    let text = |b64: &str| -> Result<String, String> {
        let raw = base64::engine::general_purpose::STANDARD.decode(b64.trim()).map_err(|_| "signature".to_string())?;
        String::from_utf8(raw).map_err(|_| "signature".to_string())
    };
    let pk = minisign_verify::PublicKey::decode(&text(UPDATER_PUBKEY)?).map_err(|_| "signature".to_string())?;
    let sig = minisign_verify::Signature::decode(&text(signature_b64)?).map_err(|_| "signature".to_string())?;
    pk.verify(data, &sig, true).map_err(|_| "signature".to_string())
}

#[tauri::command]
fn info() -> Info {
    let dir = default_dir();
    Info {
        default_dir: dir.to_string_lossy().into_owned(),
        installed: exe_in(&dir).is_file().then(|| exe_in(&dir).to_string_lossy().into_owned()),
    }
}

fn emit_step(app: &AppHandle, id: &str, version: Option<&str>) {
    let _ = app.emit("step", Step { id, version });
}

/// Returns the path of the installed launcher. Errors are short codes the window turns into sentences.
#[tauri::command]
async fn install(app: AppHandle, dir: Option<String>) -> Result<String, String> {
    let http = reqwest::Client::builder()
        .user_agent("LitoralLauncherSetup")
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|_| "network")?;

    emit_step(&app, "fetch", None);
    let latest: Latest = http
        .get(LATEST_JSON)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|_| "network")?
        .json()
        .await
        .map_err(|_| "network")?;
    let platform = latest.platforms.get(PLATFORM).ok_or("network")?;
    if !trusted_url(&platform.url) || !acceptable_release(&latest.version, &platform.url) {
        return Err("signature".into());
    }
    // Checked before anything is downloaded: a bad folder never reaches the installer's command line.
    let custom = match dir.as_deref().map(str::trim).filter(|d| !d.is_empty() && Path::new(d) != default_dir()) {
        Some(d) => Some(valid_install_dir(d).ok_or("install")?),
        None => None,
    };

    emit_step(&app, "download", Some(&latest.version));
    let res = http.get(&platform.url).send().await.and_then(|r| r.error_for_status()).map_err(|_| "network")?;
    let total = res.content_length().unwrap_or(0);
    if total > MAX_SETUP_BYTES {
        return Err("network".into());
    }
    let mut data: Vec<u8> = Vec::with_capacity(total as usize);
    let mut stream = res.bytes_stream();
    let mut last = 0u64;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| "network")?;
        data.extend_from_slice(&chunk);
        if data.len() as u64 > MAX_SETUP_BYTES {
            return Err("network".into());
        }
        let got = data.len() as u64;
        if got - last > 64 * 1024 || got == total {
            last = got;
            let _ = app.emit("progress", Progress { received: got, total });
        }
    }
    let _ = app.emit("progress", Progress { received: data.len() as u64, total: data.len() as u64 });

    emit_step(&app, "verify", None);
    verify(&data, &platform.signature)?;

    emit_step(&app, "install", None);
    // A folder nobody can guess, created fresh (it fails if it already exists), and the file is written
    // without replacing anything. The signature is checked again on what is on disk right before it runs.
    let work = std::env::temp_dir().join(format!("litoral-setup-{}-{:016x}", std::process::id(), random_u64()));
    std::fs::create_dir(&work).map_err(|_| "install")?;
    let setup = work.join("setup.exe");
    if write_new(&setup, &data).is_err() {
        let _ = std::fs::remove_dir_all(&work);
        return Err("install".into());
    }
    let signature = platform.signature.clone();
    drop(data);
    let on_disk_ok = std::fs::read(&setup).is_ok_and(|bytes| verify(&bytes, &signature).is_ok());
    if !on_disk_ok {
        let _ = std::fs::remove_dir_all(&work);
        return Err("signature".into());
    }
    let target = custom.clone().unwrap_or_else(default_dir);
    let args_dir = custom.map(|p| p.to_string_lossy().into_owned());
    let status = tokio::task::spawn_blocking(move || run_installer(&setup, args_dir.as_deref())).await.map_err(|_| "install")?;
    let _ = std::fs::remove_dir_all(&work);
    if !status.map_err(|_| "install")? {
        return Err("install".into());
    }
    let exe = exe_in(&target);
    if !exe.is_file() {
        return Err("install".into());
    }
    *app.state::<Installed>().0.lock().unwrap_or_else(|p| p.into_inner()) = Some(exe.clone());
    Ok(exe.to_string_lossy().into_owned())
}

/// 64 random bits without a new dependency: each `RandomState` is seeded by the operating system.
fn random_u64() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    h.finish()
}

/// Creates `path` (it must not exist) and writes all of `data`.
fn write_new(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(path)?;
    f.write_all(data)?;
    f.sync_all()
}

#[cfg(windows)]
fn run_installer(setup: &Path, dir: Option<&str>) -> std::io::Result<bool> {
    use std::os::windows::process::CommandExt;
    let mut cmd = std::process::Command::new(setup);
    cmd.arg("/S");
    // NSIS wants /D= last and without quotes, even when the path has spaces.
    if let Some(d) = dir {
        cmd.raw_arg(format!("/D={}", d.trim()));
    }
    Ok(cmd.status()?.success())
}

#[cfg(not(windows))]
fn run_installer(_setup: &Path, _dir: Option<&str>) -> std::io::Result<bool> {
    Err(std::io::Error::other("the installer only runs on Windows"))
}

/// Starts the launcher this setup installed (or the one already in the default folder). The window cannot
/// name another program: whatever path it sends is ignored.
#[tauri::command]
fn launch(app: AppHandle) -> Result<(), String> {
    let installed = app.state::<Installed>().0.lock().unwrap_or_else(|p| p.into_inner()).clone();
    let p = installed.unwrap_or_else(|| exe_in(&default_dir()));
    if p.file_name().and_then(|n| n.to_str()) != Some(EXE) || !p.is_file() {
        return Err("install".into());
    }
    std::process::Command::new(&p).current_dir(p.parent().unwrap_or(Path::new("."))).spawn().map_err(|_| "install")?;
    app.exit(0);
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(Installed::default())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![info, install, launch])
        .run(tauri::generate_context!())
        .expect("error while running the setup");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pubkey_matches_the_launchers_updater_key() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../../src-tauri/tauri.conf.json")).unwrap();
        assert_eq!(conf["plugins"]["updater"]["pubkey"].as_str().unwrap(), UPDATER_PUBKEY);
    }

    #[test]
    fn only_this_projects_release_installers_are_trusted() {
        assert!(trusted_url("https://github.com/PedroRouge/litoral-launcher/releases/download/v0.1.5/Litoral-Launcher_0.1.5_x64-setup.exe"));
        assert!(!trusted_url("https://evil.example/Litoral-Launcher_0.1.5_x64-setup.exe"));
        assert!(!trusted_url("https://github.com/PedroRouge/litoral-launcher/releases/download/../../x.exe"));
        assert!(!trusted_url("https://github.com/PedroRouge/litoral-launcher/releases/download/v1/readme.txt"));
        assert!(!trusted_url("http://github.com/PedroRouge/litoral-launcher/releases/download/v1/a.exe"));
    }

    #[test]
    fn an_older_release_or_a_mismatched_file_is_refused() {
        let own = env!("CARGO_PKG_VERSION");
        let url = |v: &str| format!("https://github.com/PedroRouge/litoral-launcher/releases/download/v{v}/Litoral-Launcher_{v}_x64-setup.exe");
        assert!(acceptable_release(own, &url(own)), "the same version is fine");
        assert!(acceptable_release("999.0.0", &url("999.0.0")));
        assert!(!acceptable_release("0.0.1", &url("0.0.1")), "rollback to an old signed installer");
        assert!(!acceptable_release("999.0.0", &url("0.0.1")), "the file is not the announced version");
        assert!(!acceptable_release("nonsense", &url(own)));
        assert_eq!(parse_version("v1.2.3-beta.1"), Some((1, 2, 3)));
        assert_eq!(parse_version("1.2"), None);
        assert_eq!(parse_version("1.2.3.4"), None);
    }

    #[test]
    fn the_install_folder_is_a_plain_absolute_local_path() {
        let ok = if cfg!(windows) { r"C:\Games\Litoral Launcher" } else { "/opt/litoral launcher" };
        assert_eq!(valid_install_dir(&format!("  {ok}  ")), Some(PathBuf::from(ok)));
        if cfg!(windows) {
            for fine in [r"C:\Users\O'Brien\Litoral", r"C:\Program Files (x86)\Litoral - Launcher", r"D:\Tom & Jerry"] {
                assert!(valid_install_dir(fine).is_some(), "{fine}");
            }
        }
        for bad in [
            "", "   ", "relative\\dir", "C:\\x\\..\\y", "C:\\x /S", "C:\\x\"y", "C:\\x\ny", "C:\\x\0y", "\\\\host\\share\\x", "//host/share/x",
            "C:\\x|y", "C:\\x*", &"C:\\".repeat(100),
        ] {
            assert!(valid_install_dir(bad).is_none(), "{bad:?}");
        }
    }

    #[test]
    fn the_setup_file_is_created_fresh_and_never_over_something() {
        let dir = std::env::temp_dir().join(format!("ll-setup-test-{}-{:x}", std::process::id(), random_u64()));
        std::fs::create_dir(&dir).unwrap();
        assert!(std::fs::create_dir(&dir).is_err(), "an existing folder is not reused");
        let f = dir.join("setup.exe");
        write_new(&f, b"one").unwrap();
        assert!(write_new(&f, b"two").is_err(), "a planted file is not overwritten");
        assert_eq!(std::fs::read(&f).unwrap(), b"one");
        assert_ne!(random_u64(), random_u64());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn garbage_signatures_are_rejected() {
        assert_eq!(verify(b"data", "not base64!!").unwrap_err(), "signature");
        assert_eq!(verify(b"data", "aGVsbG8=").unwrap_err(), "signature");
    }

    /// Downloads the newest real release and checks its signature. Run with: cargo test -p litoral-installer -- --ignored
    #[tokio::test]
    #[ignore]
    async fn real_release_verifies_and_a_tampered_one_does_not() {
        let http = reqwest::Client::new();
        let latest: Latest = http.get(LATEST_JSON).send().await.unwrap().json().await.unwrap();
        let p = &latest.platforms[PLATFORM];
        assert!(trusted_url(&p.url));
        let mut data = http.get(&p.url).send().await.unwrap().bytes().await.unwrap().to_vec();
        verify(&data, &p.signature).expect("real release must verify");
        data[1000] ^= 1;
        assert_eq!(verify(&data, &p.signature).unwrap_err(), "signature");
    }
}
