//! Installs a Rust client from a local catalog, the way a development build does with
//! `LITORAL_RUST_CATALOG`.
//!
//! * `installs_a_catalog_built_on_the_fly` always runs: it builds a small zip and its catalog.
//! * `installs_the_real_zip_from_the_fork` runs only when `litoral-rust-client/dist/catalog-dev.json`
//!   exists next to this repository (the fork's own build output); otherwise it says so and passes.

use std::io::Write;
use std::path::{Path, PathBuf};

use launcher_core::download::Downloader;
use launcher_core::rust_client::catalog::{self, Policy};
use launcher_core::rust_client::install::{self, Env};
use launcher_core::rust_client::InstallStatus;
use launcher_core::{Control, Paths};
use sha2::{Digest, Sha256};

fn scratch(tag: &str) -> PathBuf {
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis();
    let dir = std::env::temp_dir().join(format!("ll-it-{tag}-{ms}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn host() -> (&'static str, &'static str) {
    install::host()
}

async fn install_and_check(catalog_bytes: &[u8], paths: &Paths) {
    let policy = Policy::for_build(true, true);
    let (cat, issues) = catalog::parse(catalog_bytes, &policy).expect("the catalog is valid");
    assert!(issues.is_empty(), "{issues:?}");
    let client = cat.clients.first().expect("a client");
    let downloader = Downloader::new(reqwest::Client::new());
    let control = Control::default();
    let env = Env { paths, downloader: &downloader, control: &control, policy: &policy };
    install::install(&env, client, None).await.expect("installs");
    let (os, arch) = host();
    let build = install::pick_build(client, os, arch).expect("a build for this system");
    let exe = install::exe_path(paths, client, build).expect("a path");
    assert!(exe.is_file(), "the program is there: {}", exe.display());
    assert!(matches!(install::status(paths, client).await, InstallStatus::Installed { .. }));
    // A second install is a no-op and does not fail.
    install::install(&env, client, None).await.expect("installs again");
}

#[tokio::test]
async fn installs_a_catalog_built_on_the_fly() {
    let dir = scratch("fly");
    let (os, arch) = host();
    let exe = if cfg!(windows) { "litoral-rust-client.exe" } else { "litoral-rust-client" };
    let zip_path = dir.join("client.zip");
    {
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&zip_path).unwrap());
        let opts = zip::write::SimpleFileOptions::default();
        zip.start_file(exe, opts).unwrap();
        zip.write_all(b"not a real program").unwrap();
        zip.start_file("lib/readme.txt", opts).unwrap();
        zip.write_all(b"hello").unwrap();
        zip.finish().unwrap();
    }
    let bytes = std::fs::read(&zip_path).unwrap();
    let sha = hex::encode(Sha256::digest(&bytes));
    let url = reqwest::Url::from_file_path(&zip_path).unwrap().to_string();
    let catalog = serde_json::json!({
        "schema": 1, "updated": "2026-12-24",
        "clients": [{
            "id": "litoral-rust-client", "name": "Test", "license": "GPL-3.0-or-later",
            "homepage": "https://example.com", "tag": "v0-test", "stability": "experimental",
            "builds": [{ "os": os, "arch": arch, "url": url, "sha256": sha, "size": bytes.len(), "exe": exe }],
            "versions": [{ "mc": "26.3", "support": "native" }]
        }]
    });
    let paths = Paths::new(dir.join("root"));
    install_and_check(catalog.to_string().as_bytes(), &paths).await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// The catalog the fork writes next to its zip (`dist/catalog-dev.json`) says the same as ours in other
/// words (`builds` at the top, `os: "windows-x64"`, `minecraft: [{version, mode, status}]`); this is the
/// translation a release catalog would not need.
fn from_fork(raw: &serde_json::Value) -> serde_json::Value {
    let b = &raw["builds"][0];
    let (os, arch) = match b["os"].as_str().unwrap_or("") {
        "windows-x64" => ("windows", "x86_64"),
        "linux-x64" => ("linux", "x86_64"),
        other => panic!("unknown os {other}"),
    };
    let versions: Vec<_> = b["minecraft"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| {
            let support = if v["status"] == "untested" { "untested" } else { v["mode"].as_str().unwrap() };
            serde_json::json!({ "mc": v["version"], "support": support })
        })
        .collect();
    serde_json::json!({
        "schema": 1, "updated": raw["generated"],
        "clients": [{
            "id": b["id"], "name": "Litoral Rust Client", "license": "GPL-3.0-or-later",
            "homepage": "https://github.com/Mates-Labs/litoral-rust-client", "tag": b["tag"].as_str().unwrap(),
            "stability": "experimental",
            "builds": [{ "os": os, "arch": arch, "url": b["url"], "sha256": b["sha256"], "size": b["size"],
                         // The fork's zip keeps everything inside one folder; the catalog's `exe` says where.
                         "exe": if os == "windows" { "litoral-rust-client/litoral-rust-client.exe" } else { "litoral-rust-client/litoral-rust-client" } }],
            "versions": versions
        }]
    })
}

#[tokio::test]
async fn installs_the_real_zip_from_the_fork() {
    let dist: PathBuf = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../litoral-rust-client/dist");
    let catalog = dist.join("catalog-dev.json");
    if !catalog.is_file() {
        eprintln!("skipped: {} does not exist (the fork has not built a dev catalog yet)", catalog.display());
        return;
    }
    let raw: serde_json::Value = serde_json::from_slice(&std::fs::read(&catalog).unwrap()).unwrap();
    let ours = if raw.get("clients").is_some() { raw } else { from_fork(&raw) };
    let bytes = ours.to_string().into_bytes();
    let dir = scratch("real");
    let paths = Paths::new(dir.join("root"));
    install_and_check(&bytes, &paths).await;

    // The installed program is the real one: it starts (no window: `--help` prints and leaves) and knows
    // every flag this launcher passes it.
    let policy = Policy::for_build(true, true);
    let (cat, _) = catalog::parse(&bytes, &policy).unwrap();
    let client = &cat.clients[0];
    let (os, arch) = host();
    let build = install::pick_build(client, os, arch).unwrap();
    let exe = install::exe_path(&paths, client, build).unwrap();
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        tokio::process::Command::new(&exe).arg("--help").stdin(std::process::Stdio::null()).kill_on_drop(true).output(),
    )
    .await
    .expect("--help ends")
    .expect("the program starts");
    assert!(out.status.success(), "{:?}", out.status);
    let help = String::from_utf8_lossy(&out.stdout).to_string() + &String::from_utf8_lossy(&out.stderr);
    for flag in [
        "--version", "--game-dir", "--assets-dir", "--versions-dir", "--no-update", "--auth-server", "--username", "--uuid",
        "--quick-access-multiplayer", "--install-only",
    ] {
        assert!(help.contains(flag), "the client does not list {flag}:\n{help}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}
