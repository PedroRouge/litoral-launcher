use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::error::Result;

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Write to a temporary file next to `path` and rename it over, so readers never see a partial file.
/// The temporary name is unique per call: two writers of the same file (the game exiting while the UI
/// saves) never share a `.tmp`, so neither truncates the other's. A rename that an antivirus or indexer
/// holds up for a moment is retried briefly (Windows).
pub async fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".{}-{}.tmp", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
    let tmp = std::path::PathBuf::from(tmp);
    sweep_orphans(path).await;
    // `sync_all` before the rename: after a power cut the new name must not point at an empty file.
    let written = async {
        use tokio::io::AsyncWriteExt;
        let mut f = tokio::fs::File::create(&tmp).await?;
        f.write_all(bytes).await?;
        f.sync_all().await
    }
    .await;
    if let Err(e) = written {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e.into());
    }
    let mut attempt = 0u32;
    loop {
        match tokio::fs::rename(&tmp, path).await {
            Ok(()) => return Ok(()),
            Err(e) if attempt < 4 && cfg!(windows) => {
                attempt += 1;
                tracing::debug!("rename of {} retried: {e}", path.display());
                tokio::time::sleep(std::time::Duration::from_millis(40 * u64::from(attempt))).await;
            }
            Err(e) => {
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(e.into());
            }
        }
    }
}

/// Temporaries of `write_atomic` older than this belong to a process that died between write and rename.
const ORPHAN_AGE: std::time::Duration = std::time::Duration::from_secs(3600);

/// Removes the leftover `<name>.<pid>-<n>.tmp` files next to `path`. Once per folder and run, so a write
/// never pays for a directory scan twice.
async fn sweep_orphans(path: &Path) {
    use std::collections::HashSet;
    use std::sync::{Mutex, OnceLock};
    static SWEPT: OnceLock<Mutex<HashSet<std::path::PathBuf>>> = OnceLock::new();
    let (Some(dir), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str())) else { return };
    let first = SWEPT.get_or_init(Default::default).lock().map(|mut s| s.insert(dir.to_path_buf())).unwrap_or(false);
    if !first {
        return;
    }
    let prefix = format!("{name}.");
    let Ok(mut rd) = tokio::fs::read_dir(dir).await else { return };
    while let Ok(Some(e)) = rd.next_entry().await {
        let n = e.file_name();
        let Some(n) = n.to_str() else { continue };
        if !(n.starts_with(&prefix) && n.ends_with(".tmp")) {
            continue;
        }
        let old = e.metadata().await.ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).is_some_and(|age| age > ORPHAN_AGE);
        if old {
            let _ = tokio::fs::remove_file(e.path()).await;
        }
    }
}

/// Tokio `Command` tweak: no console window flash on Windows.
pub fn no_window(cmd: &mut tokio::process::Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// A folder name no other test uses, even one started in the same millisecond.
#[cfg(test)]
pub fn scratch(tag: &str) -> std::path::PathBuf {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    std::env::temp_dir().join(format!("ll-{tag}-{}-{}", now_ms(), N.fetch_add(1, Ordering::Relaxed)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn old_orphan_temporaries_are_swept_once() {
        let dir = scratch("orphans");
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("a.json");
        let orphan = dir.join("a.json.1-0.tmp");
        std::fs::write(&orphan, "x").unwrap();
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(7200);
        std::fs::File::options().write(true).open(&orphan).unwrap().set_modified(old).unwrap();
        let fresh = dir.join("a.json.2-0.tmp");
        std::fs::write(&fresh, "x").unwrap();
        write_atomic(&target, b"{}").await.unwrap();
        assert!(!orphan.exists(), "old orphan removed");
        assert!(fresh.exists(), "a recent temporary may belong to a live writer");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn concurrent_writers_of_one_file_never_mix_or_leave_temporaries() {
        let dir = scratch("atomic");
        let target = dir.join("instance.json");
        let writers: Vec<_> = (0..24u8)
            .map(|i| {
                let t = target.clone();
                tokio::spawn(async move { write_atomic(&t, &vec![b'a' + (i % 26); 4096]).await })
            })
            .collect();
        for w in writers {
            w.await.unwrap().unwrap();
        }
        let data = std::fs::read(&target).unwrap();
        assert_eq!(data.len(), 4096);
        assert!(data.iter().all(|b| *b == data[0]), "one writer's bytes, never a mix");
        let names: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(names.len(), 1, "no .tmp left behind: {names:?}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
