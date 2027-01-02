//! World backups: each world is zipped into `instances/<id>/world_backups/<ms>.zip` (+ a small `<ms>.json`).

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::paths::Paths;

pub(crate) const KEEP_AUTO: usize = 5;
/// Copies made before the server software was updated.
const KEEP_BEFORE_UPDATE: usize = 3;
/// Copies made before a shared server was replaced with a friend's version.
const KEEP_BEFORE_SYNC: usize = 3;
/// Room that must stay free after a copy, counted against the uncompressed world.
const SPARE_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorldBackup {
    /// Milliseconds since the epoch, digits only: doubles as the file name.
    pub id: String,
    pub world: String,
    /// `manual`, `auto` or `before-restore`.
    pub reason: String,
    pub created: u64,
    pub size: u64,
    /// Some files could not be read while copying (open in the game): the copy is incomplete.
    #[serde(default)]
    pub partial: bool,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// How many automatic copies a server keeps and for how long.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Retention {
    pub keep_auto: usize,
    /// Automatic copies older than this are removed, the newest one excepted; 0 = no limit.
    pub max_age_ms: u64,
}

impl Default for Retention {
    fn default() -> Self {
        Self { keep_auto: KEEP_AUTO, max_age_ms: 0 }
    }
}

/// Where one instance or server keeps its worlds and their backups.
pub struct Store {
    dir: PathBuf,
    saves: PathBuf,
    /// A file that cannot be read fails the copy instead of being left out.
    strict: bool,
    keep_auto: usize,
    /// Automatic copies older than this are removed, the newest one excepted; 0 = no limit.
    max_age_ms: u64,
}

impl Store {
    pub fn instance(paths: &Paths, id: &str) -> Result<Self> {
        Ok(Self { dir: paths.instance_dir(id)?.join("world_backups"), saves: paths.game_dir(id)?.join("saves"), strict: false, keep_auto: KEEP_AUTO, max_age_ms: 0 })
    }

    /// A server keeps its world folders (`world`, plus the nether and end of some loaders) at its root.
    /// The caller decides the retention (`server_schedule::store` reads it from the server's schedule).
    pub fn server(paths: &Paths, id: &str, retention: Retention) -> Result<Self> {
        let root = crate::hosting::server_dir(paths, id)?;
        Ok(Self { dir: root.join("world_backups"), saves: root, strict: true, keep_auto: retention.keep_auto, max_age_ms: retention.max_age_ms })
    }

    /// A world is a folder in `saves/` that has a `level.dat`.
    fn world_dir(&self, world: &str) -> Result<PathBuf> {
        if world.is_empty() || world.contains(['/', '\\', ':']) || world == "." || world == ".." {
            return Err(Error::Invalid(format!("bad world name: {world}")));
        }
        let d = self.saves.join(world);
        if !d.join("level.dat").is_file() {
            return Err(Error::Invalid(format!("world not found: {world}")));
        }
        Ok(d)
    }

    pub fn list_worlds(&self) -> Result<Vec<String>> {
        let mut out = Vec::new();
        if let Ok(rd) = fs::read_dir(&self.saves) {
            for e in rd.flatten() {
                if e.path().join("level.dat").is_file() {
                    if let Some(n) = e.file_name().to_str().filter(|n| !n.starts_with('.')) {
                        out.push(n.to_string());
                    }
                }
            }
        }
        out.sort();
        Ok(out)
    }

    pub fn backup_world(&self, world: &str, reason: &str) -> Result<WorldBackup> {
        let src = self.world_dir(world)?;
        let d = &self.dir;
        fs::create_dir_all(d)?;
        check_space(crate::system::free_disk_bytes(d), dir_size(&src))?;
        let mut id = now_ms();
        while d.join(format!("{id}.json")).exists() {
            id += 1;
        }
        let zip_path = d.join(format!("{id}.zip"));
        let skipped = match zip_world(&src, world, &zip_path, self.strict) {
            Ok(n) => n,
            Err(e) => {
                let _ = fs::remove_file(zip_path.with_extension("part"));
                return Err(e);
            }
        };
        let b = WorldBackup { id: id.to_string(), world: world.to_string(), reason: reason.to_string(), created: id / 1000, size: fs::metadata(&zip_path)?.len(), partial: skipped > 0 };
        fs::write(d.join(format!("{id}.json")), serde_json::to_vec(&b).unwrap_or_default())?;
        self.prune(world);
        Ok(b)
    }

    /// Removes the automatic copies beyond what is kept. Manual ones are never touched.
    fn prune(&self, world: &str) {
        let Ok(all) = self.list_backups() else { return };
        let mine: Vec<&WorldBackup> = all.iter().filter(|b| b.world == world).collect();
        let too_old = now_ms().saturating_sub(self.max_age_ms) / 1000;
        for (kind, keep) in [("auto", self.keep_auto), ("before-restore", KEEP_AUTO), ("before-sync", KEEP_BEFORE_SYNC), ("before-update", KEEP_BEFORE_UPDATE)] {
            let of_kind: Vec<&&WorldBackup> = mine.iter().filter(|b| b.reason == kind).collect();
            // The newest complete copy is never removed: incomplete ones must not displace it.
            let last_complete = of_kind.iter().position(|b| !b.partial);
            for (i, b) in of_kind.iter().enumerate() {
                let expired = kind == "auto" && self.max_age_ms > 0 && i > 0 && b.created < too_old;
                if (i >= keep || expired) && Some(i) != last_complete {
                    let _ = self.delete_backup(&b.id);
                }
            }
        }
    }

    pub fn list_backups(&self) -> Result<Vec<WorldBackup>> {
        let mut out: Vec<WorldBackup> = Vec::new();
        if let Ok(rd) = fs::read_dir(&self.dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.extension().is_some_and(|x| x == "json") {
                    if let Some(b) = fs::read(&p).ok().and_then(|v| serde_json::from_slice::<WorldBackup>(&v).ok()) {
                        if p.with_extension("zip").is_file() {
                            out.push(b);
                        }
                    }
                }
            }
        }
        out.sort_by(|a, b| b.id.len().cmp(&a.id.len()).then(b.id.cmp(&a.id)));
        Ok(out)
    }

    pub fn delete_backup(&self, id: &str) -> Result<()> {
        valid_id(id)?;
        let _ = fs::remove_file(self.dir.join(format!("{id}.zip")));
        let _ = fs::remove_file(self.dir.join(format!("{id}.json")));
        Ok(())
    }

    /// Puts a backup back. The current world is zipped first (`before-restore`) so a restore can be undone.
    pub fn restore_backup(&self, id: &str) -> Result<WorldBackup> {
        valid_id(id)?;
        let d = &self.dir;
        let meta: WorldBackup = serde_json::from_slice(&fs::read(d.join(format!("{id}.json")))?).map_err(|e| Error::Invalid(e.to_string()))?;
        let zip_path = d.join(format!("{id}.zip"));
        let target = self.saves.join(&meta.world);
        if self.world_dir(&meta.world).is_ok() {
            self.backup_world(&meta.world, "before-restore")?;
        }
        // Extract next to the target, then swap, so a failure leaves the current world untouched.
        let tmp = self.saves.join(format!(".restore-{id}"));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp)?;
        let res = extract_world(&zip_path, &meta.world, &tmp);
        if let Err(e) = res {
            let _ = fs::remove_dir_all(&tmp);
            return Err(e);
        }
        // An incomplete copy left out files that were open in the game: keep the current ones.
        if meta.partial && target.is_dir() {
            if let Err(e) = merge_missing(&target, &tmp) {
                let _ = fs::remove_dir_all(&tmp);
                return Err(e);
            }
        }
        let old = self.saves.join(format!(".old-{id}"));
        let _ = fs::remove_dir_all(&old);
        if target.exists() {
            fs::rename(&target, &old)?;
        }
        if let Err(e) = fs::rename(&tmp, &target) {
            let _ = fs::rename(&old, &target);
            return Err(e.into());
        }
        let _ = fs::remove_dir_all(&old);
        Ok(meta)
    }
}

/// Copies into `dest` the plain files of `from` that `dest` does not have (links and locks are skipped).
fn merge_missing(from: &Path, dest: &Path) -> Result<()> {
    let mut stack = vec![(from.to_path_buf(), dest.to_path_buf())];
    while let Some((f, d)) = stack.pop() {
        for e in fs::read_dir(&f)?.flatten() {
            let name = e.file_name();
            if name == "session.lock" {
                continue;
            }
            let p = e.path();
            let meta = fs::symlink_metadata(&p)?;
            let target = d.join(&name);
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                fs::create_dir_all(&target)?;
                stack.push((p, target));
            } else if !target.exists() {
                fs::copy(&p, &target)?;
            }
        }
    }
    Ok(())
}

fn extract_world(zip_path: &Path, world: &str, tmp: &Path) -> Result<()> {
    let mut z = zip::ZipArchive::new(fs::File::open(zip_path)?).map_err(|e| Error::Invalid(e.to_string()))?;
    for i in 0..z.len() {
        let mut f = z.by_index(i).map_err(|e| Error::Invalid(e.to_string()))?;
        if f.is_dir() {
            continue;
        }
        let name = f.name().map_err(|e| Error::Invalid(e.to_string()))?.to_string();
        let rel = name.strip_prefix(&format!("{world}/")).ok_or_else(|| Error::Invalid(format!("unexpected entry: {name}")))?;
        if rel.contains(':') {
            return Err(Error::Invalid(format!("unsafe path: {name}")));
        }
        // A world only holds plain files: a link (or device, pipe, socket) could point outside the
        // folder once unpacked, so it is refused. Bits are read as stored (zip >= 9 masks some of them).
        let attrs = f.external_attributes() >> 16;
        let mode = if f.system() == zip::System::Unix && attrs != 0 { Some(attrs) } else { f.unix_mode() };
        if mode.is_some_and(|m| !matches!(m & 0o170000, 0 | 0o100000)) {
            return Err(Error::Invalid(format!("unsafe entry type: {name}")));
        }
        let out = Paths::join_safe(tmp, rel)?;
        if let Some(p) = out.parent() {
            fs::create_dir_all(p)?;
        }
        let mut o = fs::File::create(&out)?;
        std::io::copy(&mut f, &mut o)?;
    }
    if !tmp.join("level.dat").is_file() {
        return Err(Error::Invalid("backup has no level.dat".into()));
    }
    Ok(())
}

pub fn list_worlds(paths: &Paths, instance: &str) -> Result<Vec<String>> {
    Store::instance(paths, instance)?.list_worlds()
}

pub fn backup_world(paths: &Paths, instance: &str, world: &str, reason: &str) -> Result<WorldBackup> {
    Store::instance(paths, instance)?.backup_world(world, reason)
}

pub fn list_backups(paths: &Paths, instance: &str) -> Result<Vec<WorldBackup>> {
    Store::instance(paths, instance)?.list_backups()
}

pub fn delete_backup(paths: &Paths, instance: &str, id: &str) -> Result<()> {
    Store::instance(paths, instance)?.delete_backup(id)
}

pub fn restore_backup(paths: &Paths, instance: &str, id: &str) -> Result<WorldBackup> {
    Store::instance(paths, instance)?.restore_backup(id)
}

/// Refuses a copy that could fill the disk. An unknown free space does not block it.
fn check_space(free: Option<u64>, world: u64) -> Result<()> {
    match free {
        Some(free) if free < world.saturating_add(SPARE_BYTES) => Err(Error::Invalid(format!(
            "disk_full: not enough free disk space for the copy ({} MB free, {} MB needed)",
            free / 1_048_576,
            world.saturating_add(SPARE_BYTES) / 1_048_576
        ))),
        _ => Ok(()),
    }
}

fn dir_size(root: &Path) -> u64 {
    let mut total = 0;
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        for e in fs::read_dir(&d).into_iter().flatten().flatten() {
            match e.metadata() {
                Ok(m) if m.is_dir() => stack.push(e.path()),
                Ok(m) if m.is_file() => total += m.len(),
                _ => {}
            }
        }
    }
    total
}

/// Zips a world. Returns how many files could not be read and were left out (only when not `strict`):
/// a file is read BEFORE its entry is started, so an unreadable one never leaves an empty entry that a
/// restore would write over the real file.
fn zip_world(src: &Path, world: &str, dest: &Path, strict: bool) -> Result<usize> {
    let part = dest.with_extension("part");
    let f = fs::File::create(&part)?;
    let mut z = zip::ZipWriter::new(f);
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut stack = vec![(src.to_path_buf(), world.to_string())];
    let mut buf = Vec::new();
    let mut skipped = 0usize;
    while let Some((d, rel)) = stack.pop() {
        for e in fs::read_dir(&d)?.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let p = e.path();
            let meta = fs::symlink_metadata(&p)?;
            if meta.file_type().is_symlink() || name == "session.lock" {
                continue;
            }
            let r = format!("{rel}/{name}");
            if meta.is_dir() {
                stack.push((p, r));
            } else {
                buf.clear();
                // A world open in the game can change while we read; a failed read leaves that file out.
                match fs::File::open(&p).and_then(|mut f| f.read_to_end(&mut buf)) {
                    Ok(_) => {
                        z.start_file(&r, opts).map_err(|e| Error::Invalid(e.to_string()))?;
                        z.write_all(&buf)?;
                    }
                    Err(e) if strict => return Err(e.into()),
                    Err(_) if name == "level.dat" => return Err(Error::Invalid("the world's level.dat could not be read".into())),
                    Err(_) => skipped += 1,
                }
            }
        }
    }
    z.finish().map_err(|e| Error::Invalid(e.to_string()))?;
    fs::rename(&part, dest)?;
    Ok(skipped)
}

fn valid_id(id: &str) -> Result<()> {
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(Error::Invalid("bad backup id".into()));
    }
    Ok(())
}

/// Backs up the worlds changed since their last backup (for after the game closes).
pub fn backup_changed_worlds(paths: &Paths, instance: &str) -> Result<Vec<WorldBackup>> {
    let existing = list_backups(paths, instance)?;
    let mut made = Vec::new();
    for w in list_worlds(paths, instance)? {
        let modified = fs::metadata(Store::instance(paths, instance)?.saves.join(&w).join("level.dat")).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
        let last = existing.iter().filter(|b| b.world == w).map(|b| b.created).max().unwrap_or(0);
        if modified > last {
            made.push(backup_world(paths, instance, &w, "auto")?);
        }
    }
    Ok(made)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(paths: &Paths, instance: &str) -> Result<PathBuf> {
        Ok(Store::instance(paths, instance)?.dir)
    }

    fn setup() -> (PathBuf, Paths) {
        static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let root = std::env::temp_dir().join(format!("ll-bk-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)));
        let _ = fs::remove_dir_all(&root);
        let paths = Paths::new(root.clone());
        let w = paths.game_dir("inst1").unwrap().join("saves").join("Mi mundo");
        fs::create_dir_all(w.join("region")).unwrap();
        fs::write(w.join("level.dat"), b"LEVEL1").unwrap();
        fs::write(w.join("region/r.0.0.mca"), vec![7u8; 5000]).unwrap();
        fs::write(w.join("session.lock"), b"x").unwrap();
        (root, paths)
    }

    #[test]
    fn backs_up_restores_and_can_undo_a_restore() {
        let (root, paths) = setup();
        assert_eq!(list_worlds(&paths, "inst1").unwrap(), vec!["Mi mundo".to_string()]);
        let b = backup_world(&paths, "inst1", "Mi mundo", "manual").unwrap();
        assert!(b.size > 0 && b.size < 5000, "compressed: {}", b.size);
        let w = paths.game_dir("inst1").unwrap().join("saves/Mi mundo");
        // the world changes, then we go back
        fs::write(w.join("level.dat"), b"LEVEL2").unwrap();
        fs::write(w.join("extra.txt"), b"new").unwrap();
        restore_backup(&paths, "inst1", &b.id).unwrap();
        assert_eq!(fs::read(w.join("level.dat")).unwrap(), b"LEVEL1");
        assert!(!w.join("extra.txt").exists());
        assert!(!w.join("session.lock").exists(), "lock files are not saved");
        // the state before the restore was kept
        let list = list_backups(&paths, "inst1").unwrap();
        let pre = list.iter().find(|x| x.reason == "before-restore").expect("pre-restore copy");
        restore_backup(&paths, "inst1", &pre.id).unwrap();
        assert_eq!(fs::read(w.join("level.dat")).unwrap(), b"LEVEL2");
        assert!(w.join("extra.txt").exists());
        delete_backup(&paths, "inst1", &b.id).unwrap();
        assert!(list_backups(&paths, "inst1").unwrap().iter().all(|x| x.id != b.id));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rejects_bad_names_and_prunes_old_auto_backups() {
        let (root, paths) = setup();
        for bad in ["../x", "a/b", "", "..", "C:"] {
            assert!(backup_world(&paths, "inst1", bad, "manual").is_err(), "{bad}");
        }
        assert!(restore_backup(&paths, "inst1", "../1").is_err());
        assert!(backup_world(&paths, "inst1", "NoExiste", "manual").is_err());
        for _ in 0..8 {
            backup_world(&paths, "inst1", "Mi mundo", "auto").unwrap();
        }
        assert_eq!(list_backups(&paths, "inst1").unwrap().iter().filter(|b| b.reason == "auto").count(), KEEP_AUTO);
        // unchanged world: nothing new to back up
        let before = list_backups(&paths, "inst1").unwrap().len();
        assert!(backup_changed_worlds(&paths, "inst1").unwrap().is_empty());
        assert_eq!(list_backups(&paths, "inst1").unwrap().len(), before);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn rotation_never_removes_manual_copies() {
        let (root, paths) = setup();
        for _ in 0..25 {
            backup_world(&paths, "inst1", "Mi mundo", "manual").unwrap();
        }
        for _ in 0..7 {
            backup_world(&paths, "inst1", "Mi mundo", "auto").unwrap();
        }
        let list = list_backups(&paths, "inst1").unwrap();
        assert_eq!(list.iter().filter(|b| b.reason == "manual").count(), 25);
        assert_eq!(list.iter().filter(|b| b.reason == "auto").count(), KEEP_AUTO);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_server_keeps_as_many_automatic_copies_as_its_schedule_says() {
        let (root, paths) = setup();
        let home = crate::hosting::server_dir(&paths, "srv1").unwrap();
        fs::create_dir_all(home.join("world")).unwrap();
        fs::write(home.join("world/level.dat"), b"w").unwrap();
        fs::write(home.join("litoral-schedule.json"), br#"{"keepAuto":2,"maxAgeDays":1}"#).unwrap();
        // An automatic copy from long ago.
        let old = home.join("world_backups");
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("1000.zip"), b"z").unwrap();
        fs::write(old.join("1000.json"), br#"{"id":"1000","world":"world","reason":"auto","created":1,"size":1}"#).unwrap();
        let store = crate::server_schedule::store(&paths, "srv1").unwrap();
        store.backup_world("world", "auto").unwrap();
        assert!(!old.join("1000.zip").exists(), "expired");
        for _ in 0..3 {
            store.backup_world("world", "auto").unwrap();
        }
        store.backup_world("world", "manual").unwrap();
        let list = store.list_backups().unwrap();
        assert_eq!(list.iter().filter(|b| b.reason == "auto").count(), 2);
        assert_eq!(list.len(), 3);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_copy_needs_the_world_plus_spare_room() {
        assert!(check_space(Some(SPARE_BYTES + 10), 10).is_ok());
        assert!(check_space(Some(SPARE_BYTES + 9), 10).unwrap_err().to_string().contains("disk_full"));
        assert!(check_space(None, u64::MAX).is_ok());
    }

    #[test]
    fn a_corrupt_backup_leaves_the_current_world_alone() {
        let (root, paths) = setup();
        let b = backup_world(&paths, "inst1", "Mi mundo", "manual").unwrap();
        let zp = dir(&paths, "inst1").unwrap().join(format!("{}.zip", b.id));
        fs::write(&zp, b"not a zip").unwrap();
        assert!(restore_backup(&paths, "inst1", &b.id).is_err());
        let w = paths.game_dir("inst1").unwrap().join("saves/Mi mundo");
        assert_eq!(fs::read(w.join("level.dat")).unwrap(), b"LEVEL1");
        assert!(!paths.game_dir("inst1").unwrap().join("saves").join(format!(".restore-{}", b.id)).exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_backup_with_a_link_inside_is_refused_and_the_world_stays() {
        let (root, paths) = setup();
        let b = backup_world(&paths, "inst1", "Mi mundo", "manual").unwrap();
        let zp = dir(&paths, "inst1").unwrap().join(format!("{}.zip", b.id));
        // Rebuild the zip with one entry marked as a symlink (Unix mode 0o120777).
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let o = zip::write::SimpleFileOptions::default();
        w.start_file("Mi mundo/level.dat", o).unwrap();
        w.write_all(b"LEVELX").unwrap();
        w.start_file("Mi mundo/evil", o).unwrap();
        w.write_all(b"../../outside").unwrap();
        let mut bytes = w.finish().unwrap().into_inner();
        let mut at = 0;
        let mut index = 0;
        while let Some(pos) = bytes[at..].windows(4).position(|x| x == [0x50, 0x4b, 0x01, 0x02]) {
            let h = at + pos;
            bytes[h + 5] = 3; // made by: Unix
            let mode: u32 = if index == 1 { 0o120777 } else { 0o100644 };
            bytes[h + 38..h + 42].copy_from_slice(&(mode << 16).to_le_bytes());
            let name_len = u16::from_le_bytes([bytes[h + 28], bytes[h + 29]]) as usize;
            let extra_len = u16::from_le_bytes([bytes[h + 30], bytes[h + 31]]) as usize;
            let comment_len = u16::from_le_bytes([bytes[h + 32], bytes[h + 33]]) as usize;
            at = h + 46 + name_len + extra_len + comment_len;
            index += 1;
        }
        assert_eq!(index, 2);
        fs::write(&zp, bytes).unwrap();
        assert!(restore_backup(&paths, "inst1", &b.id).unwrap_err().to_string().contains("unsafe entry type"));
        let w = paths.game_dir("inst1").unwrap().join("saves/Mi mundo");
        assert_eq!(fs::read(w.join("level.dat")).unwrap(), b"LEVEL1");
        let _ = fs::remove_dir_all(root);
    }

    /// Holds `path` so that reading it fails (exclusive share on Windows, no permissions elsewhere).
    fn lock_file(path: &Path) -> Option<fs::File> {
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new().read(true).share_mode(0).open(path).ok()
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0)).ok()?;
            // Running as root reads it anyway: then there is nothing to test.
            if fs::read(path).is_ok() {
                return None;
            }
            fs::File::open("/dev/null").ok()
        }
    }

    #[test]
    fn an_unreadable_file_is_left_out_and_the_copy_is_marked_partial() {
        let (root, paths) = setup();
        let w = paths.game_dir("inst1").unwrap().join("saves").join("Mi mundo");
        let full = backup_world(&paths, "inst1", "Mi mundo", "manual").unwrap();
        assert!(!full.partial);
        let held = match lock_file(&w.join("region/r.0.0.mca")) {
            Some(h) => h,
            None => {
                let _ = fs::remove_dir_all(root);
                return;
            }
        };
        let b = backup_world(&paths, "inst1", "Mi mundo", "auto").unwrap();
        assert!(b.partial, "a file was left out");
        assert!(list_backups(&paths, "inst1").unwrap().iter().any(|x| x.id == b.id && x.partial));
        let mut z = zip::ZipArchive::new(fs::File::open(Store::instance(&paths, "inst1").unwrap().dir.join(format!("{}.zip", b.id))).unwrap()).unwrap();
        assert!(z.by_name("Mi mundo/level.dat").is_ok());
        assert!(z.by_name("Mi mundo/region/r.0.0.mca").is_err(), "no empty entry for the unreadable file");
        drop(held);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn restoring_a_partial_copy_keeps_the_files_it_lacks() {
        let (root, paths) = setup();
        let b = backup_world(&paths, "inst1", "Mi mundo", "manual").unwrap();
        let store = Store::instance(&paths, "inst1").unwrap();
        // mark it partial and drop one file from the zip's world: simulate with a hand-made meta
        let w = paths.game_dir("inst1").unwrap().join("saves/Mi mundo");
        fs::write(w.join("region/r.1.1.mca"), b"open-in-game").unwrap();
        let mut meta = list_backups(&paths, "inst1").unwrap().remove(0);
        meta.partial = true;
        fs::write(dir(&paths, "inst1").unwrap().join(format!("{}.json", b.id)), serde_json::to_vec(&meta).unwrap()).unwrap();
        store.restore_backup(&b.id).unwrap();
        assert_eq!(fs::read(w.join("region/r.1.1.mca")).unwrap(), b"open-in-game", "absent file merged back");
        assert_eq!(fs::read(w.join("level.dat")).unwrap(), b"LEVEL1");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn prune_keeps_the_last_complete_copy() {
        let (root, paths) = setup();
        let store = Store::instance(&paths, "inst1").unwrap();
        let d = dir(&paths, "inst1").unwrap();
        let made: Vec<WorldBackup> = (0..8).map(|_| backup_world(&paths, "inst1", "Mi mundo", "auto").unwrap()).collect();
        let oldest_kept = list_backups(&paths, "inst1").unwrap().last().unwrap().id.clone();
        // every copy but the oldest survivor becomes partial, then the rotation runs again
        for b in list_backups(&paths, "inst1").unwrap().into_iter().filter(|b| b.id != oldest_kept) {
            let m = WorldBackup { partial: true, ..b };
            fs::write(d.join(format!("{}.json", m.id)), serde_json::to_vec(&m).unwrap()).unwrap();
        }
        store.prune("Mi mundo");
        let list = list_backups(&paths, "inst1").unwrap();
        assert!(list.iter().any(|b| b.id == oldest_kept && !b.partial), "complete copy survives partial ones");
        assert!(made.len() == 8);
        let _ = fs::remove_dir_all(root);
    }
}
