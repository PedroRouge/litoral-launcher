use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::{StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use sha2::Sha256;
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;

use crate::control::Control;
use crate::error::{Error, Result};

pub const DEFAULT_CONCURRENCY: usize = 16;
const MAX_RETRIES: u32 = 4;
const EMIT_INTERVAL_MS: u64 = 100;

/// Snapshot of a download stage. Streamed to the UI.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Progress {
    pub stage: String,
    pub bytes_done: u64,
    pub bytes_total: u64,
    pub files_done: u64,
    pub files_total: u64,
    /// Free-form status line (loader installer output). Absent for byte progress.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

pub type ProgressTx = mpsc::UnboundedSender<Progress>;

/// Thread-safe progress accumulator with throttled emission.
pub struct Tracker {
    stage: String,
    tx: Option<ProgressTx>,
    bytes_done: AtomicU64,
    bytes_total: AtomicU64,
    files_done: AtomicU64,
    files_total: AtomicU64,
    last_emit_ms: AtomicU64,
    start: Instant,
}

impl Tracker {
    pub fn new(stage: &str, tx: Option<ProgressTx>) -> Arc<Self> {
        Arc::new(Self {
            stage: stage.to_string(),
            tx,
            bytes_done: AtomicU64::new(0),
            bytes_total: AtomicU64::new(0),
            files_done: AtomicU64::new(0),
            files_total: AtomicU64::new(0),
            last_emit_ms: AtomicU64::new(0),
            start: Instant::now(),
        })
    }

    pub fn snapshot(&self) -> Progress {
        Progress {
            stage: self.stage.clone(),
            bytes_done: self.bytes_done.load(Ordering::Relaxed),
            bytes_total: self.bytes_total.load(Ordering::Relaxed),
            files_done: self.files_done.load(Ordering::Relaxed),
            files_total: self.files_total.load(Ordering::Relaxed),
            message: None,
        }
    }

    fn set_totals(&self, files: u64, bytes: u64) {
        self.files_total.store(files, Ordering::Relaxed);
        self.bytes_total.store(bytes, Ordering::Relaxed);
        self.emit(true);
    }

    fn add_bytes(&self, n: u64) {
        self.bytes_done.fetch_add(n, Ordering::Relaxed);
        self.emit(false);
    }

    fn sub_bytes(&self, n: u64) {
        self.bytes_done.fetch_sub(n, Ordering::Relaxed);
    }

    fn file_done(&self) {
        self.files_done.fetch_add(1, Ordering::Relaxed);
        self.emit(false);
    }

    pub fn finish(&self) {
        self.emit(true);
    }

    fn emit(&self, force: bool) {
        let Some(tx) = &self.tx else { return };
        let now = self.start.elapsed().as_millis() as u64;
        let last = self.last_emit_ms.load(Ordering::Relaxed);
        if force || now.saturating_sub(last) >= EMIT_INTERVAL_MS {
            self.last_emit_ms.store(now, Ordering::Relaxed);
            // Receiver may be gone (UI closed): not an error.
            let _ = tx.send(self.snapshot());
        }
    }
}

#[derive(Debug, Clone)]
pub struct DownloadTask {
    pub url: String,
    pub path: PathBuf,
    pub sha1: Option<String>,
    pub size: Option<u64>,
}

#[derive(Clone)]
pub struct Downloader {
    client: reqwest::Client,
    concurrency: usize,
    /// Files saved from a failed install, named by SHA-1, reused instead of downloading again.
    resume_dir: Option<PathBuf>,
    control: Control,
}

impl Downloader {
    pub fn new(client: reqwest::Client) -> Self {
        Self {
            client,
            concurrency: DEFAULT_CONCURRENCY,
            resume_dir: None,
            control: Control::default(),
        }
    }

    pub fn with_resume_dir(mut self, dir: PathBuf) -> Self {
        self.resume_dir = Some(dir);
        self
    }

    /// Same downloader (control, resume folder) over another HTTP client, e.g. one with a stricter redirect policy.
    pub fn with_client(mut self, client: reqwest::Client) -> Self {
        self.client = client;
        self
    }

    pub fn with_control(mut self, control: Control) -> Self {
        self.control = control;
        self
    }

    pub fn resume_dir(&self) -> Option<&Path> {
        self.resume_dir.as_deref()
    }

    /// Same downloader with fewer parallel transfers (second pass over files that failed).
    pub fn gentle(&self) -> Self {
        Self { concurrency: 4, ..self.clone() }
    }

    /// Moves the saved copy of this file into place when its hash still matches.
    async fn restore(&self, t: &DownloadTask) -> bool {
        let (Some(dir), Some(sha)) = (&self.resume_dir, &t.sha1) else { return false };
        if sha.len() != 40 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
            return false;
        }
        let saved = dir.join(sha.to_ascii_lowercase());
        if !matches!(sha1_file(&saved).await, Ok(actual) if actual.eq_ignore_ascii_case(sha)) {
            return false;
        }
        if let Some(parent) = t.path.parent() {
            if tokio::fs::create_dir_all(parent).await.is_err() {
                return false;
            }
        }
        tokio::fs::rename(&saved, &t.path).await.is_ok()
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }

    pub async fn fetch_json<T: serde::de::DeserializeOwned>(&self, url: &str) -> Result<T> {
        let bytes = self.fetch_bytes(url).await?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub async fn fetch_bytes(&self, url: &str) -> Result<Vec<u8>> {
        let mut attempt = 0;
        loop {
            let res = async {
                let resp = self.client.get(url).send().await?.error_for_status()?;
                Ok::<_, Error>(resp.bytes().await?.to_vec())
            }
            .await;
            match res {
                Ok(b) => return Ok(b),
                Err(e) if attempt < MAX_RETRIES && retryable(&e) => {
                    tracing::warn!("fetch {url} failed ({e}), retry {attempt}");
                    backoff(attempt).await;
                    attempt += 1;
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// Download one file (cache-aware, verified).
    pub async fn download_file(
        &self,
        url: &str,
        path: &Path,
        sha1: Option<&str>,
        size: Option<u64>,
    ) -> Result<()> {
        let task = DownloadTask {
            url: url.to_string(),
            path: path.to_path_buf(),
            sha1: sha1.map(str::to_string),
            size,
        };
        self.download_all(vec![task], Tracker::new("file", None)).await
    }

    /// Concurrent download with cache skip, retries and SHA1 verification.
    ///
    /// Cache rule: a file is considered cached when it exists and its size
    /// matches the expected size; when no size is known, its SHA1 is compared;
    /// when neither is known, existence is enough. Every fresh download is
    /// always SHA1-verified before being moved into place.
    pub async fn download_all(&self, tasks: Vec<DownloadTask>, tracker: Arc<Tracker>) -> Result<()> {
        let mut seen = HashSet::new();
        let mut pending = Vec::new();
        for t in tasks {
            if !seen.insert(t.path.clone()) {
                continue;
            }
            if !is_cached(&t).await {
                pending.push(t);
            }
        }
        let bytes: u64 = pending.iter().filter_map(|t| t.size).sum();
        tracker.set_totals(pending.len() as u64, bytes);

        futures::stream::iter(pending.into_iter().map(|t| {
            let tracker = tracker.clone();
            async move { self.download_one(&t, &tracker).await }
        }))
        .buffer_unordered(self.concurrency)
        .try_collect::<Vec<()>>()
        .await?;
        tracker.finish();
        Ok(())
    }

    /// Like `download_all` but one failing file does not abort the rest: returns the
    /// tasks that failed (after retries) with their error.
    pub async fn download_all_lenient(
        &self,
        tasks: Vec<DownloadTask>,
        tracker: Arc<Tracker>,
    ) -> Vec<(DownloadTask, Error)> {
        let mut seen = HashSet::new();
        let mut pending = Vec::new();
        for t in tasks {
            if !seen.insert(t.path.clone()) {
                continue;
            }
            if !is_cached(&t).await {
                pending.push(t);
            }
        }
        let bytes: u64 = pending.iter().filter_map(|t| t.size).sum();
        tracker.set_totals(pending.len() as u64, bytes);

        let results: Vec<(DownloadTask, Result<()>)> = futures::stream::iter(pending.into_iter().map(|t| {
            let tracker = tracker.clone();
            async move {
                let r = self.download_one(&t, &tracker).await;
                (t, r)
            }
        }))
        .buffer_unordered(self.concurrency)
        .collect()
        .await;
        tracker.finish();
        results
            .into_iter()
            .filter_map(|(t, r)| r.err().map(|e| (t, e)))
            .collect()
    }

    /// One file verified by SHA-256 while it streams: nothing is placed at `path` unless the hash matches,
    /// and the transfer stops as soon as it goes past `max_bytes`. Obeys pause and cancel; a refused or
    /// altered file is never retried.
    pub async fn download_sha256(
        &self,
        url: &str,
        path: &Path,
        sha256: &str,
        expected_size: u64,
        max_bytes: u64,
        tracker: &Tracker,
    ) -> Result<()> {
        tracker.set_totals(1, expected_size);
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let tmp = part_path(path);
        let mut attempt = 0;
        loop {
            self.control.ready().await?;
            let mut added = 0u64;
            let done = tokio::select! {
                r = self.stream_sha256(url, &tmp, sha256, max_bytes, tracker, &mut added) => Some(r),
                _ = self.control.interrupted() => None,
            };
            let failed = match done {
                Some(Ok(())) => {
                    tokio::fs::rename(&tmp, path).await?;
                    tracker.file_done();
                    tracker.finish();
                    return Ok(());
                }
                Some(Err(e)) => Some(e),
                None => None,
            };
            tracker.sub_bytes(added);
            let _ = tokio::fs::remove_file(&tmp).await;
            match failed {
                Some(e) if attempt < MAX_RETRIES && retryable(&e) && !matches!(e, Error::HashMismatch { .. } | Error::Rust(_)) => {
                    tracing::warn!("download {url} failed ({e}), retry {attempt}");
                    backoff(attempt).await;
                    attempt += 1;
                }
                Some(e) => return Err(e),
                None => {}
            }
        }
    }

    async fn stream_sha256(
        &self,
        url: &str,
        tmp: &Path,
        sha256: &str,
        max_bytes: u64,
        tracker: &Tracker,
        added: &mut u64,
    ) -> Result<()> {
        let resp = self.client.get(url).send().await?.error_for_status()?;
        if resp.content_length().is_some_and(|n| n > max_bytes) {
            return Err(Error::rust("rust_download_too_large", "the file is larger than the catalog says"));
        }
        let mut file = tokio::fs::File::create(tmp).await?;
        let mut hasher = Sha256::new();
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            let n = chunk.len() as u64;
            if *added + n > max_bytes {
                return Err(Error::rust("rust_download_too_large", "the file is larger than the catalog says"));
            }
            hasher.update(&chunk);
            file.write_all(&chunk).await?;
            *added += n;
            tracker.add_bytes(n);
        }
        file.flush().await?;
        drop(file);
        let actual = hex::encode(hasher.finalize());
        if !actual.eq_ignore_ascii_case(sha256) {
            return Err(Error::HashMismatch { path: tmp.to_path_buf(), expected: sha256.to_string(), actual });
        }
        Ok(())
    }

    async fn download_one(&self, t: &DownloadTask, tracker: &Tracker) -> Result<()> {
        if self.restore(t).await {
            tracker.add_bytes(t.size.unwrap_or(0));
            tracker.file_done();
            return Ok(());
        }
        let mut attempt = 0;
        loop {
            // A paused install waits here; a cancelled one stops before the next transfer.
            self.control.ready().await?;
            let mut added = 0u64;
            let done = tokio::select! {
                r = self.try_once(t, tracker, &mut added) => Some(r),
                _ = self.control.interrupted() => None,
            };
            let failed = match done {
                Some(Ok(())) => {
                    tracker.file_done();
                    return Ok(());
                }
                Some(Err(e)) => Some(e),
                None => None,
            };
            // Whatever was half written is dropped; a paused file starts again when resumed.
            tracker.sub_bytes(added);
            let _ = tokio::fs::remove_file(part_path(&t.path)).await;
            match failed {
                Some(e) if attempt < MAX_RETRIES && retryable(&e) => {
                    tracing::warn!("download {} failed ({e}), retry {attempt}", t.url);
                    backoff(attempt).await;
                    attempt += 1;
                }
                Some(e) => return Err(e),
                None => {}
            }
        }
    }

    async fn try_once(&self, t: &DownloadTask, tracker: &Tracker, added: &mut u64) -> Result<()> {
        if let Some(parent) = t.path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let tmp = part_path(&t.path);
        self.stream_to(t, &tmp, tracker, added).await?;
        tokio::fs::rename(&tmp, &t.path).await?;
        Ok(())
    }

    async fn stream_to(
        &self,
        t: &DownloadTask,
        tmp: &Path,
        tracker: &Tracker,
        added: &mut u64,
    ) -> Result<()> {
        let resp = self.client.get(&t.url).send().await?.error_for_status()?;
        let mut file = tokio::fs::File::create(tmp).await?;
        let mut hasher = Sha1::new();
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            hasher.update(&chunk);
            file.write_all(&chunk).await?;
            let n = chunk.len() as u64;
            *added += n;
            tracker.add_bytes(n);
        }
        file.flush().await?;
        drop(file);
        if let Some(expected) = &t.sha1 {
            let actual = hex::encode(hasher.finalize());
            if !actual.eq_ignore_ascii_case(expected) {
                return Err(Error::HashMismatch {
                    path: t.path.clone(),
                    expected: expected.clone(),
                    actual,
                });
            }
        }
        Ok(())
    }
}

/// Where a file is written while it is being transferred.
fn part_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".part");
    PathBuf::from(name)
}

/// A missing or forbidden file stays that way; everything else (network, 429, 5xx,
/// truncated or corrupted body) is worth another try.
fn retryable(e: &Error) -> bool {
    match e {
        Error::Http(h) => h.status().is_none_or(|s| !s.is_client_error() || s.as_u16() == 408 || s.as_u16() == 429),
        _ => true,
    }
}

async fn backoff(attempt: u32) {
    tokio::time::sleep(Duration::from_millis(500u64 << attempt.min(5))).await;
}

async fn is_cached(t: &DownloadTask) -> bool {
    let Ok(meta) = tokio::fs::metadata(&t.path).await else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    if let Some(size) = t.size {
        return meta.len() == size;
    }
    if let Some(sha) = &t.sha1 {
        return match sha1_file(&t.path).await {
            Ok(actual) => actual.eq_ignore_ascii_case(sha),
            Err(_) => false,
        };
    }
    true
}

pub async fn sha1_file(path: &Path) -> Result<String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<String> {
        let mut f = std::fs::File::open(&path)?;
        let mut hasher = Sha1::new();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = f.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok(hex::encode(hasher.finalize()))
    })
    .await
    .map_err(|e| Error::Task(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{self, Req, Resp};
    use std::sync::atomic::AtomicU32;

    fn tmp(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!("litoral-dl-{tag}-{}", crate::util::now_ms()))
    }

    #[tokio::test]
    async fn a_missing_file_fails_at_once_and_a_busy_server_is_retried() {
        let calls = Arc::new(AtomicU32::new(0));
        let c = calls.clone();
        let srv = mock::start(move |r: &Req| match r.path.as_str() {
            "/flaky" if c.fetch_add(1, Ordering::SeqCst) == 0 => Resp::status(503),
            "/flaky" => Resp::bytes(b"ok".to_vec()),
            _ => Resp::status(404),
        })
        .await;
        let dir = tmp("retry");
        let dl = Downloader::new(reqwest::Client::new());
        assert!(dl.download_file(&format!("{}/gone", srv.base), &dir.join("gone"), None, None).await.is_err());
        assert_eq!(srv.hit_count("/gone"), 1, "a 404 is not retried");
        dl.download_file(&format!("{}/flaky", srv.base), &dir.join("flaky"), None, None).await.unwrap();
        assert_eq!(srv.hit_count("/flaky"), 2);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_cancelled_download_writes_nothing_and_a_paused_one_waits() {
        let srv = mock::start(|_: &Req| Resp::bytes(b"ok".to_vec())).await;
        let dir = tmp("control");
        let control = Control::default();
        let dl = Downloader::new(reqwest::Client::new()).with_control(control.clone());
        let url = format!("{}/a", srv.base);
        control.pause();
        let (dl2, url2, path) = (dl.clone(), url.clone(), dir.join("a"));
        let waiting = tokio::spawn(async move { dl2.download_file(&url2, &path, None, None).await });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(srv.hit_count("/a"), 0, "nothing is asked for while paused");
        control.resume();
        waiting.await.unwrap().unwrap();
        control.cancel();
        assert!(matches!(dl.download_file(&url, &dir.join("b"), None, None).await, Err(Error::Cancelled)));
        assert!(!dir.join("b").exists() && !dir.join("b.part").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn files_saved_from_a_failed_install_are_not_downloaded_again() {
        let srv = mock::start(|_: &Req| Resp::status(404)).await;
        let dir = tmp("resume");
        let resume = dir.join("resume");
        std::fs::create_dir_all(&resume).unwrap();
        let sha = hex::encode(Sha1::digest(b"mod"));
        std::fs::write(resume.join(&sha), b"mod").unwrap();
        let dl = Downloader::new(reqwest::Client::new()).with_resume_dir(resume.clone());
        let target = dir.join("mods").join("a.jar");
        dl.download_file(&format!("{}/a.jar", srv.base), &target, Some(&sha), Some(3)).await.unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"mod");
        assert_eq!(srv.hit_count("/a.jar"), 0);
        assert!(!resume.join(&sha).exists(), "the saved copy is consumed");
        let _ = std::fs::remove_dir_all(dir);
    }
}
