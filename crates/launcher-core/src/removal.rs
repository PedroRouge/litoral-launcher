//! Deleting an instance or server folder on Windows, where any open handle (a Java
//! process, an antivirus scan, the indexer) makes a plain recursive delete fail with
//! "os error 32" half way through.

use std::ffi::OsStr;
use std::path::Path;
use std::time::Duration;

use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

use crate::error::{Error, Result};
use crate::keeper::ProcessId;
use crate::paths::Paths;
use crate::util::now_ms;

const ATTEMPTS: u32 = 12;
const PAUSE: Duration = Duration::from_millis(400);

/// Moves the folder out of the way first: the move either happens completely or not at
/// all, so a folder that is in use is left intact instead of half deleted.
pub async fn remove_dir(paths: &Paths, dir: &Path) -> Result<()> {
    let trash = paths.root().join("trash");
    tokio::fs::create_dir_all(&trash).await?;
    let name = dir.file_name().and_then(OsStr::to_str).unwrap_or("folder");
    let dest = trash.join(format!("{name}-{}", now_ms()));
    let mut attempt = 0;
    while let Err(e) = tokio::fs::rename(dir, &dest).await {
        if e.kind() == std::io::ErrorKind::NotFound {
            return Ok(());
        }
        attempt += 1;
        if attempt >= ATTEMPTS {
            return Err(Error::Busy(format!(
                "folder_in_use: Some files of \"{name}\" are still open in another program. Close Minecraft, the server and any window showing that folder, then try again. Nothing was deleted. ({e})"
            )));
        }
        tokio::time::sleep(PAUSE).await;
    }
    purge(&trash).await;
    Ok(())
}

/// Empties the trash folder. What cannot be removed now goes on a later delete.
async fn purge(trash: &Path) {
    let Ok(mut rd) = tokio::fs::read_dir(trash).await else { return };
    while let Ok(Some(entry)) = rd.next_entry().await {
        if let Err(e) = tokio::fs::remove_dir_all(entry.path()).await {
            tracing::warn!("could not empty {}: {e}", entry.path().display());
        }
    }
}

/// Java processes that run inside `dir` or carry `marker`. Blocking.
fn scan(sys: &mut System, dir: &Path, marker: &str) -> Vec<Pid> {
    let what = ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always).with_cwd(UpdateKind::Always);
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, what);
    let wanted = dir.canonicalize().ok();
    sys.processes()
        .iter()
        .filter(|(_, p)| p.name().to_string_lossy().to_ascii_lowercase().starts_with("java"))
        .filter(|(_, p)| {
            let marked = p.cmd().iter().any(|a| a.to_str() == Some(marker));
            marked || (wanted.is_some() && p.cwd().and_then(|c| c.canonicalize().ok()) == wanted)
        })
        .map(|(pid, _)| *pid)
        .collect()
}

/// The Java processes of a server, identified so they can be followed. Blocking.
pub fn find_java(dir: &Path, marker: &str) -> Vec<ProcessId> {
    let mut sys = System::new();
    scan(&mut sys, dir, marker)
        .into_iter()
        .filter_map(|pid| sys.process(pid).map(|p| ProcessId { pid: pid.as_u32(), started: p.start_time() }))
        .collect()
}

/// Kills the Java processes of a server and waits for them to exit. Returns how many there were. Blocking.
pub fn kill_java(dir: &Path, marker: &str) -> usize {
    let mut sys = System::new();
    let mut found = 0;
    for pid in scan(&mut sys, dir, marker) {
        if let Some(p) = sys.process(pid) {
            if p.kill() {
                found += 1;
                p.wait();
            }
        }
    }
    found
}

#[cfg(all(test, windows))]
mod tests {
    use std::os::windows::fs::OpenOptionsExt;

    use super::*;

    fn folder(tag: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let root = std::env::temp_dir().join(format!("litoral-rm-{tag}-{}", now_ms()));
        let dir = root.join("servers").join("s1");
        std::fs::create_dir_all(dir.join("world")).unwrap();
        std::fs::write(dir.join("server.json"), b"{}").unwrap();
        std::fs::write(dir.join("world").join("session.lock"), b"x").unwrap();
        (root, dir)
    }

    /// Reproduces "os error 32": a file opened the way Java does (no FILE_SHARE_DELETE).
    #[tokio::test]
    async fn a_folder_with_an_open_file_is_left_whole_and_deleted_once_it_closes() {
        let (root, dir) = folder("open");
        let lock = dir.join("world").join("session.lock");
        let held = std::fs::OpenOptions::new().read(true).share_mode(3).open(&lock).unwrap();
        assert_eq!(std::fs::remove_file(&lock).unwrap_err().raw_os_error(), Some(32));
        let paths = Paths::new(root.clone());

        let err = remove_dir(&paths, &dir).await.unwrap_err().to_string();
        assert!(err.starts_with("folder_in_use: "), "{err}");
        assert!(dir.join("server.json").is_file(), "nothing was deleted");

        // Closing it while the delete is retrying lets the delete finish.
        let release = tokio::spawn(async move {
            tokio::time::sleep(PAUSE * 2).await;
            drop(held);
        });
        remove_dir(&paths, &dir).await.unwrap();
        assert!(!dir.exists());
        release.await.unwrap();
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_leftover_java_process_of_the_server_is_found_and_closed() {
        let (root, dir) = folder("proc");
        let fake = root.join("java.exe");
        std::fs::copy(r"C:\Windows\System32\PING.EXE", &fake).unwrap();
        let mut child = std::process::Command::new(&fake)
            .args(["-n", "60", "127.0.0.1"])
            .current_dir(&dir)
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(500));

        assert_eq!(kill_java(&dir, "-Dlitoral.server=s1"), 1);
        assert!(child.try_wait().unwrap().is_some(), "it was gone when kill_java returned");
        let _ = std::fs::remove_dir_all(root);
    }
}
