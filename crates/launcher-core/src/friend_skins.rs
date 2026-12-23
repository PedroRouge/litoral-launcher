//! Friends' skins for the UI: the server sends `/textures/<hash>`, the webview gets a `data:` URL
//! (it never loads remote images). Textures are content-addressed, so each one is downloaded once.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use base64::Engine;
use futures::StreamExt;
use reqwest::Client;

const MAX_BYTES: usize = 32 * 1024;
const MAX_CACHED: usize = 512;
const PARALLEL: usize = 8;
const TIMEOUT: Duration = Duration::from_secs(5);

/// Keyed by full address, so one server can never answer for another.
static CACHE: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

fn cache() -> MutexGuard<'static, HashMap<String, String>> {
    CACHE.lock().unwrap_or_else(|e| e.into_inner())
}

fn valid_path(path: &str) -> bool {
    path.strip_prefix("/textures/").is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// `None` on any failure: a missing picture must never break the friends list.
async fn download(http: &Client, url: &str) -> Option<String> {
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
    Some(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

/// Replaces each server path in `skins` with its `data:` URL, or `None` when it is unusable.
pub(crate) async fn resolve(http: &Client, base: &str, skins: Vec<&mut Option<String>>) {
    let url_of = |path: &Option<String>| path.as_deref().filter(|p| valid_path(p)).map(|p| format!("{base}{p}"));
    let mut wanted: Vec<String> = {
        let cached = cache();
        skins.iter().filter_map(|s| url_of(s)).filter(|u| !cached.contains_key(u)).collect()
    };
    wanted.sort_unstable();
    wanted.dedup();
    let fetched: Vec<(String, String)> = futures::stream::iter(wanted)
        .map(|url| async move { download(http, &url).await.map(|data| (url, data)) })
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
