use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::{StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;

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
}

impl Downloader {
    pub fn new(client: reqwest::Client) -> Self {
        Self {
            client,
            concurrency: DEFAULT_CONCURRENCY,
        }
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
                Err(e) if attempt < MAX_RETRIES => {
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

    async fn download_one(&self, t: &DownloadTask, tracker: &Tracker) -> Result<()> {
        let mut attempt = 0;
        loop {
            match self.try_once(t, tracker).await {
                Ok(()) => {
                    tracker.file_done();
                    return Ok(());
                }
                Err(e) if attempt < MAX_RETRIES => {
                    tracing::warn!("download {} failed ({e}), retry {attempt}", t.url);
                    backoff(attempt).await;
                    attempt += 1;
                }
                Err(e) => return Err(e),
            }
        }
    }

    async fn try_once(&self, t: &DownloadTask, tracker: &Tracker) -> Result<()> {
        if let Some(parent) = t.path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let mut tmp_name = t.path.as_os_str().to_owned();
        tmp_name.push(".part");
        let tmp = PathBuf::from(tmp_name);

        let mut added = 0u64;
        let res = self.stream_to(t, &tmp, tracker, &mut added).await;
        if let Err(e) = res {
            tracker.sub_bytes(added);
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(e);
        }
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
