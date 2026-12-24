use std::fs;
use std::path::{Path, PathBuf};

use super::*;
use crate::Control;

fn temp(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ll-import-{tag}-{}-{}", std::process::id(), crate::util::now_ms()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn put(path: PathBuf, body: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
}

/// A game folder with one of everything, plus things that must stay behind.
fn game_files(game: &Path) {
    for (rel, body) in [
        ("saves/World/level.dat", "level"),
        ("saves/World/region/r.0.0.mca", "region"),
        ("saves/World/session.lock", "lock"),
        ("mods/sodium.jar", "jar"),
        ("mods/old.jar.disabled", "off"),
        ("config/a.toml", "a=1"),
        ("resourcepacks/p.zip", "p"),
        ("shaderpacks/s.zip", "s"),
        ("screenshots/x.png", "png"),
        ("options.txt", "fov:1"),
        ("libraries/lib.jar", "no"),
        ("logs/latest.log", "no"),
    ] {
        put(game.join(rel), body.as_bytes());
    }
}

async fn core(dir: &Path) -> LauncherCore {
    LauncherCore::new(Some(dir.to_path_buf())).await.unwrap()
}

fn snapshot(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut out = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(d).unwrap().flatten() {
            if e.path().is_dir() {
                stack.push(e.path());
            } else {
                out.push((e.path(), fs::read(e.path()).unwrap()));
            }
        }
    }
    out.sort();
    out
}

async fn scan(core: &LauncherCore, folder: &Path) -> ImportScan {
    core.import_scan(Some(folder)).await.unwrap()
}

#[tokio::test]
async fn prism_instances_are_found_and_copied_without_touching_the_source() {
    let base = temp("prism");
    let (app, data) = (base.join("PrismLauncher"), base.join("litoral"));
    put(app.join("prismlauncher.cfg"), b"[General]\nInstanceDir=instances\n");
    let inst = app.join("instances/pack");
    put(inst.join("instance.cfg"), b"[General]\nInstanceType=OneSix\nname=\"Mi pack; uno\"\nOverrideMemory=true\nMaxMemAlloc=3072\n");
    put(
        inst.join("mmc-pack.json"),
        br#"{"formatVersion":1,"components":[{"uid":"org.lwjgl3","version":"3.3"},{"uid":"net.minecraft","version":"1.21.1"},
            {"uid":"net.fabricmc.intermediary","version":"1.21.1"},{"uid":"org.quiltmc.quilt-loader","version":"0.27.1"}]}"#,
    );
    game_files(&inst.join(".minecraft"));
    let before = snapshot(&app);

    let core = core(&data).await;
    let found = scan(&core, &app).await.candidates;
    assert_eq!(found.len(), 1, "{found:?}");
    let c = &found[0];
    assert_eq!((c.source, c.name.as_str(), c.mc_version.as_str()), (ImportSource::Prism, "Mi pack; uno", "1.21.1"));
    assert_eq!((c.loader, c.loader_version.as_deref(), c.ram_mb, c.problem), (Loader::Quilt, Some("0.27.1"), Some(3072), None));

    let preview = core.import_preview(&c.origin, &c.path).await.unwrap();
    assert_eq!((preview.files, preview.worlds, preview.mods), (9, 1, 1), "{preview:?}");

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let done = core.import_foreign(&c.origin, &c.path, None, Some(tx)).await.unwrap();
    assert_eq!((done.instance.loader, done.files, done.instance.mod_count), (Loader::Quilt, 9, 1));
    let game = core.paths().game_dir(&done.instance.id).unwrap();
    assert_eq!(fs::read(game.join("saves/World/region/r.0.0.mca")).unwrap(), b"region");
    assert!(game.join("mods/old.jar.disabled").is_file() && game.join("options.txt").is_file());
    assert!(!game.join("saves/World/session.lock").exists() && !game.join("logs").exists() && !game.join("libraries").exists());
    let mut last = None;
    while let Ok(p) = rx.try_recv() {
        last = Some(p);
    }
    let last = last.unwrap();
    assert_eq!((last.stage.as_str(), last.files_done, last.files_total), ("import", 9, 9));
    assert_eq!(core.list_instances().await.unwrap().len(), 1);
    assert_eq!(snapshot(&app), before, "the source must stay as it was");
    let _ = fs::remove_dir_all(base);
}

#[tokio::test]
async fn curseforge_instances_cover_every_loader_name() {
    let base = temp("cf");
    let root = base.join("curseforge/minecraft/Instances");
    for (folder, loader) in [
        ("Fabric", r#"{"name":"fabric-0.15.7-1.20.1"}"#),
        ("Forge", r#"{"name":"forge-47.2.0"}"#),
        ("Neo", r#"{"name":"neoforge-47.1.3"}"#),
        ("Old", r#"{"name":"liteloader-1.0"}"#),
        ("Plain", "null"),
    ] {
        put(
            root.join(folder).join("minecraftinstance.json"),
            format!(r#"{{"name":"{folder}","gameVersion":"1.20.1","baseModLoader":{loader},"isMemoryOverride":true,"allocatedMemory":4096,"installedAddons":[]}}"#).as_bytes(),
        );
    }
    put(root.join("Broken/minecraftinstance.json"), b"{nope");
    put(root.join("Forge/mods/a.jar"), b"jar");

    let core = core(&base.join("litoral")).await;
    // Picking the CurseForge folder itself works as well as picking `Instances`.
    let found = scan(&core, &base.join("curseforge")).await.candidates;
    let get = |n: &str| found.iter().find(|c| c.name == n).unwrap_or_else(|| panic!("{n} in {found:?}"));
    assert_eq!((get("Fabric").loader, get("Fabric").loader_version.as_deref()), (Loader::Fabric, Some("0.15.7")));
    assert_eq!((get("Forge").loader, get("Forge").loader_version.as_deref(), get("Forge").ram_mb), (Loader::Forge, Some("47.2.0"), Some(4096)));
    assert_eq!(get("Neo").loader, Loader::NeoForge);
    assert_eq!(get("Plain").loader, Loader::Vanilla);
    assert_eq!(get("Old").problem, Some(ImportProblem::UnsupportedLoader));
    assert_eq!(get("Broken").problem, Some(ImportProblem::InvalidMetadata));

    let old = get("Old");
    let err = core.import_foreign(&old.origin, &old.path, None, None).await.unwrap_err();
    assert!(err.to_string().starts_with("import_unsupported: "), "{err}");
    let forge = get("Forge");
    let done = core.import_foreign(&forge.origin, &forge.path, Some("Renombrada"), None).await.unwrap();
    assert_eq!((done.instance.name.as_str(), done.files), ("Renombrada", 1));
    let _ = fs::remove_dir_all(base);
}

fn modrinth_db(app: &Path, sql: &str) {
    fs::create_dir_all(app).unwrap();
    rusqlite::Connection::open(app.join("app.db")).unwrap().execute_batch(sql).unwrap();
}

#[tokio::test]
async fn modrinth_current_database_with_a_custom_directory() {
    let base = temp("mr");
    let (app, custom) = (base.join("ModrinthApp"), base.join("elsewhere"));
    let dir = custom.to_string_lossy().replace('\'', "''");
    modrinth_db(
        &app,
        &format!(
            "CREATE TABLE settings (custom_dir TEXT);
             INSERT INTO settings VALUES ('{dir}');
             CREATE TABLE instances (id TEXT, path TEXT, applied_content_set_id TEXT, name TEXT);
             CREATE TABLE instance_content_sets (id TEXT, game_version TEXT, loader TEXT, loader_version TEXT);
             CREATE TABLE instance_launch_overrides (instance_id TEXT, overrides JSONB);
             INSERT INTO instances VALUES ('i1', 'Neo', 's1', 'Neo pack'), ('i2', '../escape', 's1', 'Bad'), ('i3', 'gone', 's1', 'Gone');
             INSERT INTO instance_content_sets VALUES ('s1', '1.21.1', 'neoforge', '21.1.77');
             INSERT INTO instance_launch_overrides VALUES ('i1', jsonb('{{\"memory\":{{\"maximum\":6144}}}}'));"
        ),
    );
    game_files(&custom.join("profiles/Neo"));
    fs::create_dir_all(custom.join("escape")).unwrap();
    let before = snapshot(&app);

    let core = core(&base.join("litoral")).await;
    let scanned = scan(&core, &app).await;
    assert!(scanned.warnings.is_empty(), "{:?}", scanned.warnings);
    assert_eq!(scanned.candidates.len(), 1, "{scanned:?}");
    let c = &scanned.candidates[0];
    assert_eq!((c.name.as_str(), c.mc_version.as_str(), c.loader), ("Neo pack", "1.21.1", Loader::NeoForge));
    assert_eq!((c.loader_version.as_deref(), c.ram_mb), (Some("21.1.77"), Some(6144)));
    let done = core.import_foreign(&c.origin, &c.path, None, None).await.unwrap();
    assert_eq!(done.files, 9);
    assert_eq!(snapshot(&app), before, "no -wal or -shm may appear next to their database");
    let _ = fs::remove_dir_all(base);
}

#[tokio::test]
async fn modrinth_old_database_and_profile_json() {
    let base = temp("mr-old");
    let app = base.join("com.modrinth.theseus");
    modrinth_db(
        &app,
        "CREATE TABLE profiles (path TEXT, name TEXT, game_version TEXT, mod_loader TEXT, mod_loader_version TEXT, override_mc_memory_max INTEGER);
         INSERT INTO profiles VALUES ('db', 'From db', '1.20.1', 'forge', '47.2.0', 2048);",
    );
    fs::create_dir_all(app.join("profiles/db")).unwrap();
    put(
        app.join("profiles/json/profile.json"),
        br#"{"path":"json","metadata":{"name":"From json","game_version":"1.19.2","loader":"quilt","loader_version":{"id":"0.19.2","url":"u","stable":true}},"memory":{"maximum":1024}}"#,
    );
    let core = core(&base.join("litoral")).await;
    for folder in [app.clone(), app.join("profiles")] {
        let found = scan(&core, &folder).await.candidates;
        let names: Vec<&str> = found.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["From db", "From json"], "{folder:?}");
        assert_eq!((found[0].loader, found[0].ram_mb), (Loader::Forge, Some(2048)));
        assert_eq!((found[1].loader, found[1].loader_version.as_deref()), (Loader::Quilt, Some("0.19.2")));
    }
    put(app.join("app.db"), b"not a database");
    let scanned = scan(&core, &app).await;
    assert_eq!((scanned.warnings.len(), scanned.candidates.len()), (1, 1), "{scanned:?}");
    let _ = fs::remove_dir_all(base);
}

fn one_instance(base: &Path) -> PathBuf {
    let dir = base.join("one");
    put(dir.join("minecraftinstance.json"), br#"{"name":"One","gameVersion":"1.21.1"}"#);
    dir
}

#[tokio::test]
async fn cancel_leaves_nothing_and_abandoned_copies_are_removed() {
    let base = temp("cancel");
    let source = one_instance(&base);
    put(source.join("mods/a.jar"), b"jar");
    let core = core(&base.join("litoral")).await;
    let c = scan(&core, &source).await.candidates.remove(0);
    let control = Control::default();
    control.cancel();
    let err = core.with_control(control).import_foreign(&c.origin, &c.path, None, None).await.unwrap_err();
    assert!(matches!(err, Error::Cancelled), "{err}");
    assert!(core.list_instances().await.unwrap().is_empty());
    assert_eq!(fs::read_dir(core.paths().instances()).unwrap().count(), 0);

    let left = core.create_instance("Half", "1.21.1", Loader::Vanilla, Some(1024)).await.unwrap();
    instance::mark_importing(core.paths(), &left.id).await.unwrap();
    assert!(core.list_instances().await.unwrap().is_empty());
    core.import_foreign(&c.origin, &c.path, None, None).await.unwrap();
    assert!(!core.paths().instance_dir(&left.id).unwrap().exists());
    let _ = fs::remove_dir_all(base);
}

#[tokio::test]
async fn only_what_a_scan_finds_can_be_imported_and_never_our_own_folder() {
    let base = temp("guard");
    let source = one_instance(&base);
    let data = base.join("litoral");
    let core = core(&data).await;
    let c = scan(&core, &source).await.candidates.remove(0);
    for (origin, path) in [(c.origin.as_str(), "C:/Windows"), ("relative", c.path.as_str())] {
        let err = core.import_preview(origin, path).await.unwrap_err();
        assert!(err.to_string().starts_with("import_not_found: "), "{err}");
    }
    let own = data.join("instances/x");
    put(own.join("minecraftinstance.json"), br#"{"name":"Own","gameVersion":"1.21.1"}"#);
    let c = scan(&core, &own).await.candidates.remove(0);
    let err = core.import_preview(&c.origin, &c.path).await.unwrap_err();
    assert!(err.to_string().starts_with("import_unsafe: "), "{err}");
    let _ = fs::remove_dir_all(base);
}

#[cfg(windows)]
fn link_dir(target: &Path, link: &Path) -> bool {
    // A junction needs no special rights, unlike a symlink.
    std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).output().is_ok_and(|o| o.status.success())
}

#[cfg(unix)]
fn link_dir(target: &Path, link: &Path) -> bool {
    std::os::unix::fs::symlink(target, link).is_ok()
}

#[tokio::test]
async fn links_are_never_followed() {
    let base = temp("links");
    let source = one_instance(&base);
    put(base.join("private/secret.txt"), b"secret");
    put(source.join("config/ok.toml"), b"ok");
    assert!(link_dir(&base.join("private"), &source.join("config").join("outside")));
    assert!(link_dir(&base.join("private"), &source.join("saves")));
    let core = core(&base.join("litoral")).await;
    let c = scan(&core, &source).await.candidates.remove(0);
    let done = core.import_foreign(&c.origin, &c.path, None, None).await.unwrap();
    assert_eq!(done.files, 1);
    assert_eq!(done.skipped, ["saves", "config/outside"]);
    let game = core.paths().game_dir(&done.instance.id).unwrap();
    assert!(!game.join("saves").exists() && !game.join("config/outside").exists());
    let _ = fs::remove_dir_all(base);
}

#[test]
fn space_names_and_default_folders() {
    assert!(has_room(None, u64::MAX));
    assert!(!has_room(Some(SPARE_BYTES), 1));
    assert!(has_room(Some(SPARE_BYTES + 1), 1));
    assert_eq!(fit_name("  "), "Imported");
    assert!(fit_name(&"ñ".repeat(60)).len() <= 64);
    let found = default_origins(Some(Path::new("/d")), Some(Path::new("/h")), Some(Path::new("/h/Documents")));
    for want in ["/d/PrismLauncher", "/d/ModrinthApp", "/h/curseforge/minecraft/Instances", "/h/Documents/curseforge/minecraft/Instances"] {
        assert!(found.iter().any(|p| p == Path::new(want)), "{want} in {found:?}");
    }
}
