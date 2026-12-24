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

#[tokio::test]
async fn installs_the_real_zip_from_the_fork() {
    let dist: PathBuf = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../litoral-rust-client/dist");
    let catalog = dist.join("catalog-dev.json");
    if !catalog.is_file() {
        eprintln!("skipped: {} does not exist (the fork has not built a dev catalog yet)", catalog.display());
        return;
    }
    let dir = scratch("real");
    let paths = Paths::new(dir.join("root"));
    install_and_check(&std::fs::read(&catalog).unwrap(), &paths).await;
    let _ = std::fs::remove_dir_all(&dir);
}
