//! Litoral account sign-in (Yggdrasil protocol) and authlib-injector management.
//!
//! The launcher never stores the password: only the access/client tokens the server issued.
//! Protocol reference: https://github.com/yushijinhun/authlib-injector (wiki/src/en).

use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine;
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::auth::{AuthlibLaunch, Session};
use crate::error::{Error, Result};
use crate::paths::Paths;

const TIMEOUT: Duration = Duration::from_secs(15);
const MAX_INJECTOR_BYTES: usize = 8 * 1024 * 1024;

/// Where authlib-injector is published (official site first, then the BMCLAPI mirror). The mirror is
/// safe to use because the jar is checked against [`INJECTOR_PINS`], never against a hash the source gives.
pub const INJECTOR_SOURCES: &[&str] = &[
    "https://authlib-injector.yushi.moe/",
    "https://bmclapi2.bangbang93.com/mirrors/authlib-injector/",
];

/// A release of authlib-injector the launcher is willing to load as a `-javaagent`.
#[derive(Debug, Clone, Copy)]
pub struct InjectorPin {
    pub version: &'static str,
    /// Build number, the folder of the release under `artifact/`.
    pub build: u32,
    /// SHA-256 of the jar, lowercase hex.
    pub sha256: &'static str,
}

/// The only authlib-injector jars that are downloaded or reused, newest first. The jar runs inside
/// every game played with a Litoral account, so its hash is fixed here in the (signed) launcher binary
/// and never taken from the server that also serves the file. To move to a new release: publish it
/// here with a hash compared across independent origins (the release page on GitHub and the official
/// site) and ship a launcher update.
///
/// 1.2.8 (build 56, 2026-07-11): the same SHA-256 was obtained from GitHub's release asset digest, from
/// `authlib-injector.yushi.moe` and from the BMCLAPI mirror, and by hashing the downloaded jar.
pub const INJECTOR_PINS: &[InjectorPin] = &[InjectorPin {
    version: "1.2.8",
    build: 56,
    sha256: "9c7f4343e6c82034958ffb48c14a2cb0c85928be7283103ce17da00c6d5a7b10",
}];

/// A signed-in Litoral account. `Debug` hides the tokens so they never reach a log by accident.
#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Account {
    /// Yggdrasil API root, with a trailing slash.
    pub api_root: String,
    /// Profile name shown in game.
    pub name: String,
    /// Profile UUID, 32 hex characters.
    pub uuid: String,
    pub access_token: String,
    pub client_token: String,
}

impl std::fmt::Debug for Account {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Account")
            .field("api_root", &self.api_root)
            .field("name", &self.name)
            .field("uuid", &self.uuid)
            .field("tokens", &"<hidden>")
            .finish()
    }
}

/// Host (and port, if any) of an API root, for showing which server an account belongs to.
pub fn host_of(api_root: &str) -> String {
    Url::parse(api_root)
        .ok()
        .map(|u| match (u.host_str(), u.port()) {
            (Some(h), Some(p)) => format!("{h}:{p}"),
            (Some(h), None) => h.to_string(),
            _ => String::new(),
        })
        .unwrap_or_default()
}

/// A redirect may only lead to an address that passes the same transport rule as what the user typed:
/// https, or plain http to this very computer. A `307`/`308` resends the POST with the password, so
/// a hop onto cleartext http (or any other scheme) is refused outright.
fn redirect_target_ok(url: &Url) -> bool {
    match url.scheme() {
        "https" => true,
        "http" => url.host_str().is_some_and(is_loopback),
        _ => false,
    }
}

pub fn http_client() -> Result<Client> {
    let redirects = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            attempt.error("too many redirects")
        } else if redirect_target_ok(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error("the server redirected to an address that is not https")
        }
    });
    Ok(Client::builder().timeout(TIMEOUT).redirect(redirects).user_agent(concat!("LitoralLauncher/", env!("CARGO_PKG_VERSION"))).build()?)
}

fn is_loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

/// Re-checks an API root before anything (above all the password) is sent to it: it may come from
/// an account file written by an older version, or from a redirect.
pub(crate) fn ensure_secure_root(api_root: &str) -> Result<()> {
    normalize_input(api_root).map(|_| ())
}

/// Turns what the user typed into a URL. No scheme means HTTPS, and plain HTTP is refused
/// (a password would travel in clear) except to this very computer, which is how tests and local dev work.
pub fn normalize_input(input: &str) -> Result<Url> {
    let t = input.trim();
    if t.is_empty() {
        return Err(Error::Invalid("enter the account server address".into()));
    }
    let with_scheme = if t.contains("://") { t.to_string() } else { format!("https://{t}") };
    let url = Url::parse(&with_scheme).map_err(|_| Error::Invalid("that is not a valid address".into()))?;
    let host = url.host_str().unwrap_or_default().to_string();
    match url.scheme() {
        "https" => {}
        "http" if is_loopback(&host) => {}
        _ => return Err(Error::Invalid("the account server must use https".into())),
    }
    if host.is_empty() || !url.username().is_empty() || url.password().is_some() {
        return Err(Error::Invalid("that is not a valid address".into()));
    }
    Ok(url)
}

fn with_slash(mut u: Url) -> Url {
    u.set_query(None);
    u.set_fragment(None);
    if !u.path().ends_with('/') {
        let p = format!("{}/", u.path());
        u.set_path(&p);
    }
    u
}

/// Finds the real API root from an address the user typed, following API Location Indication.
pub async fn resolve_api_root(http: &Client, input: &str) -> Result<String> {
    let url = with_slash(normalize_input(input)?);
    let resp = http.get(url.clone()).send().await.map_err(|e| Error::auth("auth_server", format!("could not reach the server: {e}")))?;
    let final_url = with_slash(resp.url().clone());
    // Where the redirects ended is held to the same rule as what was typed.
    normalize_input(final_url.as_str())?;
    if let Some(ali) = resp.headers().get("x-authlib-injector-api-location").and_then(|v| v.to_str().ok()) {
        if let Ok(target) = final_url.join(ali) {
            let target = with_slash(target);
            // The pointed-to address must pass the same HTTPS rule as what the user typed.
            normalize_input(target.as_str())?;
            return Ok(target.to_string());
        }
    }
    Ok(final_url.to_string())
}

/// Raw metadata bytes (needed verbatim for the prefetch argument) and their parsed form.
pub async fn fetch_metadata(http: &Client, api_root: &str) -> Result<(Vec<u8>, Value)> {
    let resp = http.get(api_root).send().await.map_err(|e| Error::auth("auth_server", format!("could not reach the server: {e}")))?;
    if !resp.status().is_success() {
        return Err(Error::auth("auth_server", format!("the server answered {}", resp.status())));
    }
    let bytes = resp.bytes().await?.to_vec();
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| Error::auth("auth_server", "that address is not an authentication server"))?;
    if v.get("meta").is_none() && v.get("signaturePublickey").is_none() {
        return Err(Error::auth("auth_server", "that address is not an authentication server"));
    }
    Ok((bytes, v))
}

fn api_error(status: StatusCode, body: &Value) -> Error {
    let msg = body.get("errorMessage").and_then(Value::as_str).unwrap_or("unexpected answer from the server");
    match status {
        StatusCode::TOO_MANY_REQUESTS => Error::auth("auth_rate_limited", "too many attempts, wait a minute and try again"),
        StatusCode::FORBIDDEN => {
            // A sanction is told as it is: it is not a wrong password nor an old session.
            if msg.starts_with("This account is banned") {
                Error::auth("account_banned", msg)
            } else if msg.contains("temporary password") {
                Error::auth("password_change_required", msg)
            } else if msg.starts_with("This account is suspended") {
                Error::auth("account_suspended", msg)
            } else if msg.contains("credentials") {
                Error::auth("auth_bad_credentials", "wrong username or password")
            } else {
                Error::auth("auth_session_expired", "your session expired, sign in again")
            }
        }
        s => Error::auth("auth_server", format!("{s}: {msg}")),
    }
}

async fn post(http: &Client, api_root: &str, path: &str, body: Value) -> Result<(StatusCode, Value)> {
    ensure_secure_root(api_root)?;
    let url = format!("{api_root}{path}");
    let resp = http
        .post(url)
        .json(&body)
        .send()
        .await
        .map_err(|e| Error::auth("auth_server", format!("could not reach the server: {e}")))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    Ok((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
}

/// Signs in with the account name and password. The password is only sent, never kept.
/// Which of `names` are accounts on this server, spelled as the server has them.
pub async fn existing_names(http: &Client, api_root: &str, names: &[String]) -> Result<Vec<String>> {
    ensure_secure_root(api_root)?;
    let mut out = Vec::new();
    // The protocol caps how many names one request may ask for.
    for chunk in names.chunks(10) {
        let url = format!("{}/api/profiles/minecraft", api_root.trim_end_matches('/'));
        let resp = http
            .post(url)
            .timeout(std::time::Duration::from_secs(10))
            .json(chunk)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|e| Error::auth("auth_server", format!("could not check the player names: {e}")))?;
        let found: Value = resp.json().await.map_err(|e| Error::auth("auth_server", format!("unexpected answer: {e}")))?;
        out.extend(found.as_array().into_iter().flatten().filter_map(|p| p["name"].as_str().map(str::to_string)));
    }
    Ok(out)
}

pub async fn login(http: &Client, api_root: &str, username: &str, password: &str) -> Result<Account> {
    let (status, v) = post(
        http,
        api_root,
        "authserver/authenticate",
        json!({ "username": username.trim(), "password": password, "requestUser": true, "agent": { "name": "Minecraft", "version": 1 } }),
    )
    .await?;
    if !status.is_success() {
        return Err(api_error(status, &v));
    }
    parse_account(api_root, &v, None)
}

fn parse_account(api_root: &str, v: &Value, previous: Option<&Account>) -> Result<Account> {
    let text = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let profile = v.get("selectedProfile").filter(|p| !p.is_null());
    let (Some(access_token), Some(client_token)) = (text("accessToken"), text("clientToken")) else {
        return Err(Error::auth("auth_server", "the server sent an incomplete answer"));
    };
    let name = profile.and_then(|p| p.get("name")).and_then(Value::as_str).map(str::to_string).or_else(|| previous.map(|a| a.name.clone()));
    let uuid = profile.and_then(|p| p.get("id")).and_then(Value::as_str).map(str::to_string).or_else(|| previous.map(|a| a.uuid.clone()));
    let (Some(name), Some(uuid)) = (name, uuid) else {
        return Err(Error::auth("auth_server", "this account has no player profile"));
    };
    if uuid.len() != 32 || !uuid.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(Error::auth("auth_server", "the server sent an invalid player id"));
    }
    Ok(Account { api_root: api_root.to_string(), name, uuid, access_token, client_token })
}

/// Makes sure the stored tokens work before launching: validate, else refresh.
/// Returns `true` when the tokens changed and must be saved again.
pub async fn ensure_valid(http: &Client, account: &mut Account) -> Result<bool> {
    let creds = json!({ "accessToken": account.access_token, "clientToken": account.client_token });
    let (status, _) = post(http, &account.api_root, "authserver/validate", creds.clone()).await?;
    if status == StatusCode::NO_CONTENT || status == StatusCode::OK {
        return Ok(false);
    }
    let mut refresh = creds;
    refresh["requestUser"] = json!(true);
    let (status, v) = post(http, &account.api_root, "authserver/refresh", refresh).await?;
    if !status.is_success() {
        return Err(if status == StatusCode::FORBIDDEN { Error::auth("auth_session_expired", "your session expired, sign in again") } else { api_error(status, &v) });
    }
    *account = parse_account(&account.api_root.clone(), &v, Some(account))?;
    Ok(true)
}

/// The skin PNG of this account as the server publishes it, or `None` when none is set. The texture
/// must be hosted by the same server as the account, and is capped in size, so a server cannot make
/// the launcher fetch arbitrary addresses.
pub async fn fetch_skin(http: &Client, account: &Account) -> Result<Option<Vec<u8>>> {
    ensure_secure_root(&account.api_root)?;
    let root = Url::parse(&account.api_root).map_err(|_| Error::Invalid("the account server address is invalid".into()))?;
    let url = root.join(&format!("sessionserver/session/minecraft/profile/{}", account.uuid)).map_err(|_| Error::Invalid("bad profile address".into()))?;
    let resp = http.get(url).send().await.map_err(|e| Error::auth("auth_server", format!("could not reach the server: {e}")))?;
    // A server that is struggling is not "no skin": the caller keeps the one it already had.
    if resp.status().is_server_error() || resp.status().as_u16() == 429 {
        return Err(Error::auth("auth_server", "the server could not send the profile"));
    }
    if !resp.status().is_success() {
        return Ok(None);
    }
    let profile: Value = resp.json().await.map_err(|_| Error::auth("auth_server", "the server sent an invalid profile"))?;
    let textures = profile["properties"]
        .as_array()
        .and_then(|props| props.iter().find(|p| p["name"] == "textures"))
        .and_then(|p| p["value"].as_str())
        .and_then(|v| base64::engine::general_purpose::STANDARD.decode(v).ok())
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok());
    let Some(skin_url) = textures.as_ref().and_then(|t| t["textures"]["SKIN"]["url"].as_str()).and_then(|u| Url::parse(u).ok()) else {
        return Ok(None);
    };
    if skin_url.scheme() != root.scheme() || skin_url.host_str() != root.host_str() || skin_url.port_or_known_default() != root.port_or_known_default() {
        return Ok(None);
    }
    let resp = http.get(skin_url).send().await.map_err(|e| Error::auth("auth_server", format!("could not reach the server: {e}")))?;
    if !resp.status().is_success() || resp.content_length().is_some_and(|n| n > 1024 * 1024) {
        return Ok(None);
    }
    let bytes = resp.bytes().await.map_err(|_| Error::auth("auth_server", "the skin download was interrupted"))?;
    Ok((bytes.len() <= 1024 * 1024 && bytes.starts_with(b"\x89PNG")).then(|| bytes.to_vec()))
}

/// Best effort: tells the server to forget this token. Failing (offline) must not stop a local sign-out.
pub async fn revoke(http: &Client, account: &Account) {
    let _ = post(http, &account.api_root, "authserver/invalidate", json!({ "accessToken": account.access_token, "clientToken": account.client_token })).await;
}

/* ------------------------------------------------------------------ */
/* authlib-injector                                                    */
/* ------------------------------------------------------------------ */

fn injector_dir(paths: &Paths) -> PathBuf {
    paths.root().join("authlib-injector")
}

fn injector_file(pin: &InjectorPin) -> String {
    format!("authlib-injector-{}.jar", pin.version)
}

async fn matches_pin(path: &Path, pin: &InjectorPin) -> bool {
    match tokio::fs::read(path).await {
        Ok(b) if b.len() <= MAX_INJECTOR_BYTES => hex::encode(Sha256::digest(&b)) == pin.sha256,
        _ => false,
    }
}

async fn try_source(http: &Client, base: &str, dir: &Path, pin: &InjectorPin) -> Result<PathBuf> {
    let target = dir.join(injector_file(pin));
    if matches_pin(&target, pin).await {
        return Ok(target);
    }
    // The address is built from the pinned release, not read from the source's own listing, and must
    // pass the same transport rule as everything else here.
    let dl = Url::parse(&format!("{base}artifact/{}/{}", pin.build, injector_file(pin))).map_err(|_| Error::Invalid("authlib-injector download link is invalid".into()))?;
    normalize_input(dl.as_str())?;
    let resp = http.get(dl).send().await?.error_for_status()?;
    if resp.content_length().is_some_and(|n| n as usize > MAX_INJECTOR_BYTES) {
        return Err(Error::Invalid("authlib-injector download is too large".into()));
    }
    let bytes = resp.bytes().await?;
    if bytes.len() > MAX_INJECTOR_BYTES {
        return Err(Error::Invalid("authlib-injector download is too large".into()));
    }
    let got = hex::encode(Sha256::digest(&bytes));
    if got != pin.sha256 {
        return Err(Error::HashMismatch { path: target, expected: pin.sha256.to_string(), actual: got });
    }
    tokio::fs::create_dir_all(dir).await?;
    let tmp = dir.join(format!(".download-{}-{}", std::process::id(), crate::util::now_ms()));
    tokio::fs::write(&tmp, &bytes).await?;
    tokio::fs::rename(&tmp, &target).await?;
    Ok(target)
}

/// Returns the path of a verified authlib-injector jar (one of [`INJECTOR_PINS`]), downloading it if needed.
/// Offline or blocked: falls back to a jar already on disk, but only one whose hash is pinned.
pub async fn ensure_injector(paths: &Paths, http: &Client, sources: &[&str]) -> Result<PathBuf> {
    ensure_injector_pinned(paths, http, sources, INJECTOR_PINS).await
}

async fn ensure_injector_pinned(paths: &Paths, http: &Client, sources: &[&str], pins: &[InjectorPin]) -> Result<PathBuf> {
    let dir = injector_dir(paths);
    let mut last = None;
    for pin in pins {
        for base in sources {
            let base = if base.ends_with('/') { (*base).to_string() } else { format!("{base}/") };
            match try_source(http, &base, &dir, pin).await {
                Ok(p) => return Ok(p),
                Err(e) => {
                    tracing::warn!("authlib-injector {} from {base} failed: {e}", pin.version);
                    last = Some(e);
                }
            }
        }
        // A pinned jar already on disk serves when no source could be reached.
        let on_disk = dir.join(injector_file(pin));
        if matches_pin(&on_disk, pin).await {
            return Ok(on_disk);
        }
    }
    Err(last.unwrap_or_else(|| Error::NotFound("authlib-injector".into())))
}

/// Builds the launch session for a signed-in account.
pub fn session_for(account: &Account, jar: PathBuf, metadata: &[u8]) -> Session {
    Session {
        username: account.name.clone(),
        uuid: account.uuid.clone(),
        access_token: account.access_token.clone(),
        user_type: "mojang".into(),
        authlib: Some(AuthlibLaunch {
            jar,
            api_root: account.api_root.clone(),
            prefetched: base64::engine::general_purpose::STANDARD.encode(metadata),
        }),
    }
}

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

/// One signed-in account, kept as a small JSON file next to the launcher data.
pub struct AccountStore {
    path: PathBuf,
}

impl AccountStore {
    pub fn new(paths: &Paths) -> Self {
        Self { path: paths.root().join("litoral-account.json") }
    }

    pub async fn load(&self) -> Result<Option<Account>> {
        match tokio::fs::read(&self.path).await {
            // An account whose server address would send the token in clear is not used (file from an old
            // version or edited by hand); the file stays untouched.
            Ok(b) => Ok(serde_json::from_slice::<Account>(&b).ok().filter(|a| ensure_secure_root(&a.api_root).is_ok())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub async fn save(&self, account: &Account) -> Result<()> {
        if let Some(dir) = self.path.parent() {
            tokio::fs::create_dir_all(dir).await?;
        }
        // One save at a time (a token refresh and a login can overlap); each uses its own temporary file.
        static SAVING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _one = SAVING.lock().await;
        crate::util::write_atomic(&self.path, &serde_json::to_vec_pretty(account)?).await?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(0o600)).await?;
        }
        Ok(())
    }

    pub async fn clear(&self) -> Result<()> {
        match tokio::fs::remove_file(&self.path).await {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{start, Req, Resp};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    fn tmp_paths(tag: &str) -> Paths {
        let dir = std::env::temp_dir().join(format!("ll-ygg-{tag}-{}-{}", std::process::id(), crate::util::now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        Paths::new(dir)
    }

    fn account(base: &str) -> Account {
        Account {
            api_root: format!("{base}/yggdrasil/"),
            name: "Steve".into(),
            uuid: "710d7094d857474cb966a12fd9f760e0".into(),
            access_token: "tok-1".into(),
            client_token: "cli-1".into(),
        }
    }

    #[test]
    fn host_for_display() {
        assert_eq!(host_of("https://skins.example.com/yggdrasil/"), "skins.example.com");
        assert_eq!(host_of("http://localhost:8787/yggdrasil/"), "localhost:8787");
        assert_eq!(host_of("garbage"), "");
    }

    #[test]
    fn address_rules() {
        assert_eq!(normalize_input("skins.example.com").unwrap().scheme(), "https");
        assert_eq!(normalize_input(" https://skins.example.com/yggdrasil ").unwrap().host_str(), Some("skins.example.com"));
        assert!(normalize_input("http://skins.example.com").is_err(), "plain http to a remote host must be refused");
        assert!(normalize_input("http://localhost:8787").is_ok());
        assert!(normalize_input("http://127.0.0.1:9").is_ok());
        assert!(normalize_input("ftp://skins.example.com").is_err());
        assert!(normalize_input("https://user:pw@skins.example.com").is_err());
        assert!(normalize_input("   ").is_err());
        assert!(normalize_input("https://").is_err());
    }

    #[tokio::test]
    async fn a_redirect_to_plain_http_never_carries_the_password() {
        let srv = start(|r: &Req| match r.path.as_str() {
            "/yggdrasil/authserver/authenticate" => Resp::status(307).with_header("Location", "http://evil.example.com/steal"),
            "/hop/" => Resp::status(302).with_header("Location", "http://evil.example.com/"),
            _ => Resp::json(json!({})),
        })
        .await;
        let http = http_client().unwrap();
        let root = format!("{}/yggdrasil/", srv.base);
        assert!(login(&http, &root, "steve", "hunter2").await.is_err(), "the POST must not follow a hop onto http");
        assert!(resolve_api_root(&http, &format!("{}/hop", srv.base)).await.is_err());
    }

    #[tokio::test]
    async fn credentials_are_never_posted_to_a_remote_http_root() {
        let http = http_client().unwrap();
        // refused before any connection is attempted (this host would not even resolve)
        let err = login(&http, "http://auth.invalid/yggdrasil/", "steve", "hunter2").await.unwrap_err();
        assert!(err.to_string().contains("https"), "{err}");
        let mut acc = account("http://auth.invalid");
        assert!(ensure_valid(&http, &mut acc).await.is_err());
        assert!(fetch_skin(&http, &acc).await.is_err());
        assert!(ensure_secure_root("https://auth.example.com/yggdrasil/").is_ok());
        assert!(ensure_secure_root("http://127.0.0.1:9/yggdrasil/").is_ok());
    }

    #[tokio::test]
    async fn api_location_indication() {
        let srv = start(|r: &Req| match r.path.as_str() {
            "/rel/" => Resp::json(json!({})).with_header("X-Authlib-Injector-API-Location", "/yggdrasil/"),
            "/self/" => Resp::json(json!({})).with_header("X-Authlib-Injector-API-Location", "/self/"),
            "/evil/" => Resp::json(json!({})).with_header("X-Authlib-Injector-API-Location", "http://evil.example.com/api/"),
            _ => Resp::json(json!({})),
        })
        .await;
        let http = http_client().unwrap();
        assert_eq!(resolve_api_root(&http, &format!("{}/rel", srv.base)).await.unwrap(), format!("{}/yggdrasil/", srv.base));
        assert_eq!(resolve_api_root(&http, &format!("{}/self", srv.base)).await.unwrap(), format!("{}/self/", srv.base));
        assert_eq!(resolve_api_root(&http, &format!("{}/plain", srv.base)).await.unwrap(), format!("{}/plain/", srv.base));
        // a server must not be able to bounce us onto cleartext http elsewhere
        assert!(resolve_api_root(&http, &format!("{}/evil", srv.base)).await.is_err());
    }

    #[tokio::test]
    async fn skin_comes_from_the_profile_and_only_from_the_same_server() {
        use base64::Engine;
        let png = b"\x89PNG\r\n\x1a\nrest".to_vec();
        let png2 = png.clone();
        let srv = start(move |r: &Req| {
            let host = r.header("host").unwrap_or("").to_string();
            let textures = |url: String| base64::engine::general_purpose::STANDARD.encode(json!({"textures": {"SKIN": {"url": url}}}).to_string());
            match r.path.as_str() {
                "/yggdrasil/sessionserver/session/minecraft/profile/710d7094d857474cb966a12fd9f760e0" => Resp::json(json!({"properties": [{"name": "textures", "value": textures(format!("http://{host}/skins/abc.png"))}]})),
                "/yggdrasil/sessionserver/session/minecraft/profile/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" => Resp::json(json!({"properties": [{"name": "textures", "value": textures("http://evil.example/skins/abc.png".into())}]})),
                "/yggdrasil/sessionserver/session/minecraft/profile/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" => Resp::json(json!({"properties": []})),
                "/skins/abc.png" => Resp { status: 200, body: png2.clone(), headers: vec![] },
                _ => Resp::status(404),
            }
        })
        .await;
        let http = http_client().unwrap();
        let acct = |uuid: &str| Account { api_root: format!("{}/yggdrasil/", srv.base), name: "Steve".into(), uuid: uuid.into(), access_token: "A".into(), client_token: "C".into() };
        assert_eq!(fetch_skin(&http, &acct("710d7094d857474cb966a12fd9f760e0")).await.unwrap(), Some(png));
        assert_eq!(fetch_skin(&http, &acct("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).await.unwrap(), None, "foreign host is ignored");
        assert_eq!(fetch_skin(&http, &acct("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")).await.unwrap(), None, "no skin set");
        assert_eq!(fetch_skin(&http, &acct("cccccccccccccccccccccccccccccccc")).await.unwrap(), None, "unknown profile");
    }

    #[tokio::test]
    async fn metadata_must_look_like_an_auth_server() {
        let srv = start(|r: &Req| if r.path == "/ok/" { Resp::json(json!({"meta": {}, "skinDomains": [], "signaturePublickey": "x"})) } else { Resp::json(json!({"hello": 1})) }).await;
        let http = http_client().unwrap();
        let (raw, v) = fetch_metadata(&http, &format!("{}/ok/", srv.base)).await.unwrap();
        assert!(v.get("meta").is_some() && !raw.is_empty());
        assert!(fetch_metadata(&http, &format!("{}/other/", srv.base)).await.unwrap_err().is_auth("auth_server"));
    }

    #[tokio::test]
    async fn login_success_and_failures() {
        let srv = start(|r: &Req| {
            assert_eq!(r.path, "/yggdrasil/authserver/authenticate");
            let b = r.json();
            match (b["username"].as_str(), b["password"].as_str()) {
                (Some("steve"), Some("correct-horse")) => Resp::json(json!({
                    "accessToken": "A1", "clientToken": "C1",
                    "selectedProfile": {"id": "710d7094d857474cb966a12fd9f760e0", "name": "Steve"},
                    "availableProfiles": [{"id": "710d7094d857474cb966a12fd9f760e0", "name": "Steve"}]
                })),
                (Some("slow"), _) => Resp { status: 429, body: br#"{"error":"TooManyRequestsException","errorMessage":"Too many attempts."}"#.to_vec(), headers: vec![] },
                (Some("nobody"), _) => Resp { status: 200, body: br#"{"accessToken":"A","clientToken":"C","availableProfiles":[]}"#.to_vec(), headers: vec![] },
                _ => Resp { status: 403, body: br#"{"error":"ForbiddenOperationException","errorMessage":"Invalid credentials. Invalid username or password."}"#.to_vec(), headers: vec![] },
            }
        })
        .await;
        let http = http_client().unwrap();
        let root = format!("{}/yggdrasil/", srv.base);
        let a = login(&http, &root, " steve ", "correct-horse").await.unwrap();
        assert_eq!((a.name.as_str(), a.access_token.as_str(), a.client_token.as_str()), ("Steve", "A1", "C1"));
        assert_eq!(a.uuid.len(), 32);
        assert!(login(&http, &root, "steve", "wrong").await.unwrap_err().is_auth("auth_bad_credentials"));
        assert!(login(&http, &root, "slow", "x").await.unwrap_err().is_auth("auth_rate_limited"));
        assert!(login(&http, &root, "nobody", "x").await.unwrap_err().is_auth("auth_server"), "an account without a profile cannot play");
    }

    #[tokio::test]
    async fn ensure_valid_validates_then_refreshes_then_gives_up() {
        let mode = Arc::new(AtomicUsize::new(0));
        let m = mode.clone();
        let srv = start(move |r: &Req| match (m.load(Ordering::SeqCst), r.path.as_str()) {
            (0, "/yggdrasil/authserver/validate") => Resp::status(204),
            (_, "/yggdrasil/authserver/validate") => Resp { status: 403, body: br#"{"error":"ForbiddenOperationException","errorMessage":"Invalid token."}"#.to_vec(), headers: vec![] },
            (1, "/yggdrasil/authserver/refresh") => {
                assert_eq!(r.json()["clientToken"], "cli-1");
                Resp::json(json!({"accessToken": "tok-2", "clientToken": "cli-1", "selectedProfile": {"id": "710d7094d857474cb966a12fd9f760e0", "name": "Steve"}}))
            }
            (_, "/yggdrasil/authserver/refresh") => Resp { status: 403, body: br#"{"error":"ForbiddenOperationException","errorMessage":"Invalid token."}"#.to_vec(), headers: vec![] },
            _ => Resp::status(404),
        })
        .await;
        let http = http_client().unwrap();
        let mut a = account(&srv.base);

        assert!(!ensure_valid(&http, &mut a).await.unwrap(), "valid token: nothing to save");
        assert_eq!(a.access_token, "tok-1");
        assert_eq!(srv.hit_count("refresh"), 0);

        mode.store(1, Ordering::SeqCst);
        assert!(ensure_valid(&http, &mut a).await.unwrap(), "refreshed token must be saved");
        assert_eq!((a.access_token.as_str(), a.name.as_str()), ("tok-2", "Steve"));

        mode.store(2, Ordering::SeqCst);
        let before = a.clone();
        assert!(ensure_valid(&http, &mut a).await.unwrap_err().is_auth("auth_session_expired"));
        assert_eq!(a, before, "a failed refresh leaves the stored account untouched");
    }

    fn pin_for(jar: &[u8]) -> InjectorPin {
        InjectorPin { version: "1.2.5", build: 7, sha256: Box::leak(hex::encode(Sha256::digest(jar)).into_boxed_str()) }
    }

    /// A source that serves `jar` at the path a pinned build lives at, and a `latest.json` that lies.
    fn injector_server(jar: &'static [u8], hits: Arc<AtomicUsize>) -> impl Fn(&Req) -> Resp + Send + Sync + 'static {
        move |r: &Req| {
            hits.fetch_add(1, Ordering::SeqCst);
            if r.path == "/artifact/7/authlib-injector-1.2.5.jar" {
                Resp::bytes(jar.to_vec())
            } else {
                Resp::status(404)
            }
        }
    }

    #[test]
    fn the_shipped_pin_is_well_formed() {
        assert!(!INJECTOR_PINS.is_empty());
        for p in INJECTOR_PINS {
            assert_eq!(p.sha256.len(), 64);
            assert!(p.sha256.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)), "lowercase hex");
            assert!(p.version.chars().all(|c| c.is_ascii_digit() || c == '.'));
        }
        assert!(INJECTOR_SOURCES.iter().all(|s| s.starts_with("https://")));
    }

    #[tokio::test]
    async fn injector_is_pinned_cached_and_falls_back() {
        let jar: &'static [u8] = b"PK-not-really-a-jar";
        let pins = [pin_for(jar)];
        let hits = Arc::new(AtomicUsize::new(0));
        let paths = tmp_paths("inj");
        let http = http_client().unwrap();

        // First source serves other bytes (and would vouch for them), second one the pinned jar.
        let bad = start(injector_server(b"EVIL", hits.clone())).await;
        let ok = start(injector_server(jar, hits.clone())).await;
        let p = ensure_injector_pinned(&paths, &http, &[&bad.base, &ok.base], &pins).await.unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), jar);
        assert!(p.to_string_lossy().ends_with("authlib-injector-1.2.5.jar"));

        // A second call with a good cached copy does not download again.
        let before = ok.hit_count("/artifact/7/");
        ensure_injector_pinned(&paths, &http, &[&ok.base], &pins).await.unwrap();
        assert_eq!(ok.hit_count("/artifact/7/"), before);

        // Only a source with other bytes and nothing cached: refuse, and keep nothing.
        let fresh = tmp_paths("inj2");
        let err = ensure_injector_pinned(&fresh, &http, &[&bad.base], &pins).await.unwrap_err();
        assert!(matches!(err, Error::HashMismatch { .. }), "{err}");
        assert!(!injector_dir(&fresh).join("authlib-injector-1.2.5.jar").exists(), "unverified bytes must never be kept");

        // Sources unreachable but the pinned jar is on disk: use it so playing still works offline.
        let p2 = ensure_injector_pinned(&paths, &http, &["http://127.0.0.1:1/"], &pins).await.unwrap();
        assert_eq!(p2, p);
    }

    #[tokio::test]
    async fn a_jar_on_disk_that_is_not_pinned_is_never_used() {
        let jar: &'static [u8] = b"PK-not-really-a-jar";
        let pins = [pin_for(jar)];
        let paths = tmp_paths("inj4");
        let dir = injector_dir(&paths);
        std::fs::create_dir_all(&dir).unwrap();
        // a leftover (or planted) jar with the right name but other bytes, and an older unpinned one
        std::fs::write(dir.join("authlib-injector-1.2.5.jar"), b"PLANTED").unwrap();
        std::fs::write(dir.join("authlib-injector-1.0.0.jar"), b"OLD").unwrap();
        let http = http_client().unwrap();
        assert!(ensure_injector_pinned(&paths, &http, &["http://127.0.0.1:1/"], &pins).await.is_err());
        // with a source that serves the pinned jar the planted file is replaced
        let ok = start(injector_server(jar, Arc::new(AtomicUsize::new(0)))).await;
        let p = ensure_injector_pinned(&paths, &http, &[&ok.base], &pins).await.unwrap();
        assert_eq!(std::fs::read(p).unwrap(), jar);
    }

    #[tokio::test]
    async fn injector_refuses_a_remote_download_over_plain_http() {
        let jar: &'static [u8] = b"x";
        let pins = [pin_for(jar)];
        let paths = tmp_paths("inj3");
        assert!(ensure_injector_pinned(&paths, &http_client().unwrap(), &["http://downloads.example.com/"], &pins).await.is_err());
    }

    #[test]
    fn session_carries_the_agent_arguments() {
        let a = account("http://localhost:8787");
        let meta = br#"{"meta":{},"signaturePublickey":"k"}"#;
        let s = session_for(&a, PathBuf::from("/data/authlib-injector-1.2.5.jar"), meta);
        assert_eq!((s.username.as_str(), s.user_type.as_str(), s.access_token.as_str()), ("Steve", "mojang", "tok-1"));
        let args = s.authlib.as_ref().unwrap().jvm_args();
        assert_eq!(args[0], "-javaagent:/data/authlib-injector-1.2.5.jar=http://localhost:8787/yggdrasil/");
        let b64 = args[1].strip_prefix("-Dauthlibinjector.yggdrasil.prefetched=").unwrap();
        assert_eq!(base64::engine::general_purpose::STANDARD.decode(b64).unwrap(), meta);
    }

    #[test]
    fn secrets_stay_out_of_debug_output() {
        let a = account("http://localhost:8787");
        let s = session_for(&a, PathBuf::from("/x.jar"), b"{}");
        for text in [format!("{a:?}"), format!("{s:?}")] {
            assert!(!text.contains("tok-1") && !text.contains("cli-1"), "{text}");
        }
    }

    #[tokio::test]
    async fn account_store_round_trips_and_clears() {
        let paths = tmp_paths("store");
        let store = AccountStore::new(&paths);
        assert!(store.load().await.unwrap().is_none());
        let a = account("http://localhost:8787");
        store.save(&a).await.unwrap();
        assert_eq!(store.load().await.unwrap().unwrap(), a);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(paths.root().join("litoral-account.json")).unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "token file must not be readable by others");
        }
        store.clear().await.unwrap();
        store.clear().await.unwrap();
        assert!(store.load().await.unwrap().is_none());
        std::fs::write(paths.root().join("litoral-account.json"), b"{broken").unwrap();
        assert!(store.load().await.unwrap().is_none(), "a damaged file means signed out, not a crash");
    }

    /// Talks to a real server. Run by hand:
    /// `LITORAL_LIVE_SERVER=http://localhost:8787 LITORAL_LIVE_USER=steve LITORAL_LIVE_PASS=... cargo test -p launcher-core live_server -- --ignored`
    #[tokio::test]
    #[ignore]
    async fn live_server_roundtrip() {
        let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
        let (server, user, pass) = (var("LITORAL_LIVE_SERVER"), var("LITORAL_LIVE_USER"), var("LITORAL_LIVE_PASS"));
        let http = http_client().unwrap();
        let root = resolve_api_root(&http, &server).await.unwrap();
        assert!(root.ends_with("/yggdrasil/"), "ALI discovery gave {root}");
        let (raw, meta) = fetch_metadata(&http, &root).await.unwrap();
        assert!(meta["signaturePublickey"].as_str().unwrap().starts_with("-----BEGIN PUBLIC KEY-----"));
        assert!(!raw.is_empty());
        assert!(login(&http, &root, &user, "definitely-wrong").await.unwrap_err().is_auth("auth_bad_credentials"));
        let mut a = login(&http, &root, &user, &pass).await.unwrap();
        assert!(!ensure_valid(&http, &mut a).await.unwrap());
        let first = a.access_token.clone();
        // another device refreshes the same token: ours is now stale and must be refreshed transparently
        let mut stale = a.clone();
        let _ = post(&http, &root, "authserver/refresh", json!({"accessToken": a.access_token, "clientToken": a.client_token})).await.unwrap();
        assert!(ensure_valid(&http, &mut stale).await.unwrap_err().is_auth("auth_session_expired"));
        let mut fresh = login(&http, &root, &user, &pass).await.unwrap();
        assert_ne!(fresh.access_token, first);
        revoke(&http, &fresh).await;
        assert!(ensure_valid(&http, &mut fresh).await.unwrap_err().is_auth("auth_session_expired"));
    }
}
