//! Friends' skins for the UI: the server sends `/textures/<hash>`, the webview gets a `data:` URL
//! (it never loads remote images). Textures are content-addressed, so each one is downloaded once:
//! kept in memory and, after [`persist_in`], on disk for the next start.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use base64::Engine;
use futures::StreamExt;
use reqwest::Client;
use sha2::{Digest, Sha256};

const MAX_BYTES: usize = 32 * 1024;
const MAX_CACHED: usize = 512;
const PARALLEL: usize = 8;
const TIMEOUT: Duration = Duration::from_secs(5);

/// Keyed by full address, so one server can never answer for another.
static CACHE: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

static DISK: OnceLock<PathBuf> = OnceLock::new();

/// Where downloaded textures are kept between starts. Only the first call counts.
pub fn persist_in(dir: PathBuf) {
    let _ = DISK.set(dir);
}

fn cache() -> MutexGuard<'static, HashMap<String, String>> {
    CACHE.lock().unwrap_or_else(|e| e.into_inner())
}

fn valid_path(path: &str) -> bool {
    path.strip_prefix("/textures/").is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn data_url(bytes: &[u8]) -> String {
    format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// The address of a texture is the SHA-256 of its bytes: only what matches is stored or believed.
fn file_of(dir: &Path, url: &str) -> Option<(PathBuf, String)> {
    let hash = url.rsplit_once('/')?.1.to_ascii_lowercase();
    Some((dir.join(format!("{hash}.png")), hash))
}

fn matches(bytes: &[u8], hash: &str) -> bool {
    bytes.len() <= MAX_BYTES && bytes.starts_with(&[0x89, b'P', b'N', b'G']) && format!("{:x}", Sha256::digest(bytes)) == hash
}

async fn stored(dir: &Path, url: &str) -> Option<String> {
    let (file, hash) = file_of(dir, url)?;
    let bytes = tokio::fs::read(file).await.ok()?;
    matches(&bytes, &hash).then(|| data_url(&bytes))
}

/// Best effort: a disk that cannot be written only means downloading again next time.
async fn store(dir: &Path, url: &str, bytes: &[u8]) {
    let Some((file, hash)) = file_of(dir, url) else { return };
    if !matches(bytes, &hash) || tokio::fs::create_dir_all(dir).await.is_err() {
        return;
    }
    let part = file.with_extension("part");
    if tokio::fs::write(&part, bytes).await.is_err() || tokio::fs::rename(&part, &file).await.is_err() {
        let _ = tokio::fs::remove_file(part).await;
    }
}

/// `None` on any failure: a missing picture must never break the friends list.
async fn download(http: &Client, url: &str, dir: Option<&Path>) -> Option<String> {
    if let Some(dir) = dir {
        if let Some(found) = stored(dir, url).await {
            return Some(found);
        }
    }
    let mut resp = http.get(url).timeout(TIMEOUT).send().await.ok()?.error_for_status().ok()?;
    let mut bytes = Vec::new();
    while let Some(part) = resp.chunk().await.ok()? {
        if bytes.len() + part.len() > MAX_BYTES {
            return None;
        }
        bytes.extend_from_slice(&part);
    }
    if !bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        return None;
    }
    if let Some(dir) = dir {
        store(dir, url, &bytes).await;
    }
    Some(data_url(&bytes))
}

/// Replaces each server path in `skins` with its `data:` URL, or `None` when it is unusable.
pub(crate) async fn resolve(http: &Client, base: &str, skins: Vec<&mut Option<String>>) {
    resolve_with(http, base, skins, DISK.get().map(PathBuf::as_path)).await
}

async fn resolve_with(http: &Client, base: &str, skins: Vec<&mut Option<String>>, dir: Option<&Path>) {
    let url_of = |path: &Option<String>| path.as_deref().filter(|p| valid_path(p)).map(|p| format!("{base}{p}"));
    let mut wanted: Vec<String> = {
        let cached = cache();
        skins.iter().filter_map(|s| url_of(s)).filter(|u| !cached.contains_key(u)).collect()
    };
    wanted.sort_unstable();
    wanted.dedup();
    let fetched: Vec<(String, String)> = futures::stream::iter(wanted)
        .map(|url| async move { download(http, &url, dir).await.map(|data| (url, data)) })
        .buffer_unordered(PARALLEL)
        .filter_map(futures::future::ready)
        .collect()
        .await;
    let mut cached = cache();
    if cached.len() + fetched.len() > MAX_CACHED {
        cached.clear();
    }
    cached.extend(fetched);
    for skin in skins {
        let data = url_of(skin).and_then(|u| cached.get(&u).cloned());
        *skin = data;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_texture_survives_the_restart_and_a_tampered_one_is_not_believed() {
        let png = [&[0x89u8, b'P', b'N', b'G'][..], b"skin"].concat();
        let hash = format!("{:x}", Sha256::digest(&png));
        let dir = std::env::temp_dir().join(format!("litoral-skins-{}", std::process::id()));
        let url = format!("http://127.0.0.1:9/textures/{hash}");
        store(&dir, &url, &png).await;
        // Nobody listens there: what comes back can only come from the disk.
        let http = Client::new();
        let mut skin = Some(format!("/textures/{hash}"));
        cache().remove(&url);
        resolve_with(&http, "http://127.0.0.1:9", vec![&mut skin], Some(&dir)).await;
        assert_eq!(skin, Some(data_url(&png)));

        std::fs::write(&dir.join(format!("{hash}.png")), [&png[..], b"changed"].concat()).unwrap();
        assert_eq!(stored(&dir, &url).await, None);

        // Bytes that are not what the address says are never stored.
        let other = format!("http://127.0.0.1:9/textures/{}", "c".repeat(64));
        store(&dir, &other, &png).await;
        assert!(!&dir.join(format!("{}.png", "c".repeat(64))).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
