//! Bundles the in-game "Litoral Invites" mod into the launcher. The jar is built from `/mod` by the release
//! script; when it has not been built (a plain `cargo check`, CI without Java) the launcher is built without it
//! and simply skips the in-game invite feature.
use std::path::PathBuf;

fn main() {
    let out = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR")).join("invites-mod.jar");
    let libs = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("manifest dir")).join("../../mod/build/libs");
    println!("cargo:rerun-if-changed={}", libs.display());
    let jar = std::fs::read_dir(&libs).ok().and_then(|d| {
        d.filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                let n = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                n.starts_with("litoral-invites-fabric-") && n.ends_with(".jar") && !n.ends_with("-sources.jar") && !n.ends_with("-dev.jar")
            })
            .max()
    });
    match jar {
        Some(p) => {
            println!("cargo:rerun-if-changed={}", p.display());
            std::fs::copy(&p, &out).expect("copy mod jar");
        }
        None => std::fs::write(&out, b"").expect("write empty placeholder"),
    }
}
