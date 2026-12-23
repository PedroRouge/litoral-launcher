//! Bundles the in-game "Litoral Invites" mods into the launcher. The jars are built from `/mod` by the release
//! script (one per loader and Minecraft version family); when none were built (a plain `cargo check`, CI without
//! Java) the launcher is built without them and the in-game button is simply not offered.
use std::fmt::Write;
use std::path::PathBuf;

fn main() {
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let mod_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("manifest dir")).join("../../mod");
    println!("cargo:rerun-if-changed={}", mod_dir.display());
    // Only bundled when asked for (LITORAL_BUNDLE_INVITES_MOD=1); the mod is switched off in the product for now.
    let bundle = std::env::var("LITORAL_BUNDLE_INVITES_MOD").is_ok_and(|v| v == "1");
    println!("cargo:rerun-if-env-changed=LITORAL_BUNDLE_INVITES_MOD");
    let mut table = String::from("pub static MODS: &[(&str, &[&str], &[u8])] = &[\n");
    let mut found = Vec::new();
    if let Some(targets) = bundle.then(|| std::fs::read_dir(&mod_dir).ok()).flatten() {
        for t in targets.filter_map(|e| e.ok()) {
            let libs = t.path().join("build/libs");
            println!("cargo:rerun-if-changed={}", libs.display());
            let Ok(files) = std::fs::read_dir(&libs) else { continue };
            for f in files.filter_map(|e| e.ok()) {
                let name = f.file_name().to_string_lossy().to_string();
                // litoral-invites-<loader>-<mc>_<mc>-<modversion>.jar
                let Some(rest) = name.strip_prefix("litoral-invites-").and_then(|r| r.strip_suffix(".jar")) else { continue };
                if rest.ends_with("-sources") || rest.ends_with("-dev") {
                    continue;
                }
                let mut parts = rest.splitn(3, '-');
                let (Some(loader), Some(versions)) = (parts.next(), parts.next()) else { continue };
                found.push((loader.to_string(), versions.to_string(), f.path()));
            }
        }
    }
    found.sort();
    for (i, (loader, versions, path)) in found.iter().enumerate() {
        let dest = out_dir.join(format!("invites-{i}.jar"));
        std::fs::copy(path, &dest).expect("copy mod jar");
        let list: Vec<String> = versions.split('_').map(|v| format!("{v:?}")).collect();
        writeln!(table, "    ({loader:?}, &[{}], include_bytes!({:?})),", list.join(", "), dest.to_string_lossy()).unwrap();
    }
    table.push_str("];\n");
    std::fs::write(out_dir.join("invites_table.rs"), table).expect("write table");
}
