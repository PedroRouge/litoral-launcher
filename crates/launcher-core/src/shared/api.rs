//! `/v1/shared` on the Litoral account server.

use std::time::Duration;

use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{Error, Result};
use crate::friends::{api_error, call, name_ok, site};
use crate::yggdrasil::Account;

/// How often the lock of a running server is renewed; it expires after three minutes of silence.
pub const LOCK_BEAT: Duration = Duration::from_secs(45);
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(120);
const ATTEMPTS: u32 = 3;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedMember {
    pub username: String,
    #[serde(default)]
    pub me: bool,
    /// `current`, `waiting` (can download it) or `expired` (has to be sent again).
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedServer {
    pub id: String,
    pub name: String,
    pub owner: String,
    pub mine: bool,
    pub mc_version: String,
    pub loader: String,
    #[serde(default)]
    pub loader_version: Option<String>,
    pub version: u64,
    pub size: u64,
    #[serde(default)]
    pub running_by: Option<String>,
    pub members: Vec<SharedMember>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedUsage {
    pub stored: u64,
    pub downloaded: u64,
    pub download_limit: u64,
    pub world_limit: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SharedList {
    pub items: Vec<SharedServer>,
    pub usage: SharedUsage,
}

/// Ids go into URLs: only what the server makes.
fn id_ok(id: &str) -> Result<&str> {
    if id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        Ok(id)
    } else {
        Err(Error::Invalid("bad shared server id".into()))
    }
}

pub(super) async fn request(http: &Client, account: &Account, method: Method, id: &str, tail: &str, body: Option<Value>) -> Result<Value> {
    call(http, account, method, &format!("/v1/shared/{}{tail}", id_ok(id)?), body).await
}

pub async fn list(http: &Client, account: &Account) -> Result<SharedList> {
    Ok(serde_json::from_value(call(http, account, Method::GET, "/v1/shared", None).await?)?)
}

pub(super) async fn create(http: &Client, account: &Account, body: Value) -> Result<String> {
    let v = call(http, account, Method::POST, "/v1/shared", Some(body)).await?;
    Ok(id_ok(v["id"].as_str().unwrap_or(""))?.to_string())
}

/// `card` also posts the invitation in the chat.
pub async fn add_member(http: &Client, account: &Account, id: &str, username: &str, card: bool) -> Result<()> {
    name_ok(username)?;
    request(http, account, Method::POST, id, "/members", Some(json!({ "username": username, "card": card }))).await.map(drop)
}

pub async fn remove_member(http: &Client, account: &Account, id: &str, username: &str) -> Result<()> {
    name_ok(username)?;
    request(http, account, Method::DELETE, id, &format!("/members/{username}"), None).await.map(drop)
}

pub async fn destroy(http: &Client, account: &Account, id: &str) -> Result<()> {
    request(http, account, Method::DELETE, id, "", None).await.map(drop)
}

/// Returns `(token, current version)`.
pub(super) async fn lock(http: &Client, account: &Account, id: &str) -> Result<(String, u64)> {
    let v = request(http, account, Method::POST, id, "/lock", None).await?;
    let token = v["token"].as_str().ok_or_else(|| Error::auth("auth_server", "no lock token"))?.to_string();
    Ok((token, v["version"].as_u64().unwrap_or(0)))
}

pub async fn beat(http: &Client, account: &Account, id: &str, token: &str) -> Result<()> {
    request(http, account, Method::PUT, id, "/lock", Some(json!({ "token": token }))).await.map(drop)
}

/// Renews the lock every `every` until `report` answers `false`. It is one future: aborting the task
/// that runs it stops the beats.
pub async fn keep_beating(http: &Client, account: &Account, id: &str, token: &str, every: Duration, mut report: impl FnMut(Result<()>) -> bool + Send) {
    loop {
        tokio::time::sleep(every).await;
        if !report(beat(http, account, id, token).await) {
            return;
        }
    }
}

pub async fn release(http: &Client, account: &Account, id: &str, token: &str) -> Result<()> {
    request(http, account, Method::DELETE, id, "/lock", Some(json!({ "token": token }))).await.map(drop)
}

/// A chunk up or down. Network errors and server errors are tried again with a growing pause.
async fn transfer(build: impl Fn() -> reqwest::RequestBuilder) -> Result<Vec<u8>> {
    let mut attempt = 0;
    loop {
        let failed = match build().timeout(TRANSFER_TIMEOUT).send().await {
            Ok(res) => {
                let status = res.status();
                if status.is_success() {
                    match res.bytes().await {
                        Ok(b) => return Ok(b.to_vec()),
                        Err(e) => Error::auth("auth_server", format!("the connection dropped: {e}")),
                    }
                } else {
                    let body: Value = res.json().await.unwrap_or(Value::Null);
                    let error = api_error(status, &body);
                    // A full space or a used-up month will not change by asking again.
                    if !matches!(status.as_u16(), 500 | 502 | 503 | 504) {
                        return Err(error);
                    }
                    error
                }
            }
            Err(e) => Error::auth("auth_server", format!("could not reach the server: {e}")),
        };
        attempt += 1;
        if attempt >= ATTEMPTS {
            return Err(failed);
        }
        tokio::time::sleep(Duration::from_millis(700 << attempt)).await;
    }
}

pub(super) async fn put_chunk(http: &Client, account: &Account, id: &str, token: &str, hash: &str, bytes: Vec<u8>) -> Result<()> {
    let url = format!("{}/v1/shared/{}/chunks/{hash}", site(account)?, id_ok(id)?);
    transfer(|| http.put(&url).bearer_auth(&account.access_token).header("x-lock-token", token).body(bytes.clone())).await.map(drop)
}

pub(super) async fn get_chunk(http: &Client, account: &Account, id: &str, hash: &str) -> Result<Vec<u8>> {
    let url = format!("{}/v1/shared/{}/chunks/{hash}", site(account)?, id_ok(id)?);
    transfer(|| http.get(&url).bearer_auth(&account.access_token)).await
}
