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
    if let Err(e) = tokio::fs::write(&tmp, bytes).await {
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
