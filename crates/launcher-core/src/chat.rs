//! Chat with friends on the Litoral account server (`/v1/messages`, `/v1/files`).
//! Files travel through that server only; the launcher never talks to the storage behind it.

use std::time::Duration;

use reqwest::{Client, Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{Error, Result};
use crate::friends::{api_error, call, name_ok, site};
use crate::share::SharedInstance;
use crate::yggdrasil::Account;

/// The server refuses anything bigger.
pub const MAX_FILE_BYTES: usize = 10 * 1024 * 1024;
/// Long enough for 10 MB on a slow connection.
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(180);
const CHUNK: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attachment {
    pub id: i64,
    pub name: String,
    pub mime: String,
    pub size: u64,
    #[serde(default)]
    pub duration_ms: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: i64,
    pub mine: bool,
    /// `text`, `instance` or `file`.
    pub kind: String,
    pub created_at: i64,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub instance: Option<SharedInstance>,
    /// Invitation to a shared server, passed to the UI as the account server wrote it.
    #[serde(default)]
    pub server: Option<Value>,
    #[serde(default)]
    pub reply_to: Option<i64>,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub attachment: Option<Attachment>,
    /// The sender's own id, echoed only to them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reaction {
    pub message_id: i64,
    pub emoji: String,
    pub mine: bool,
}

/// One poll. A server that predates files answers only with `messages`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatPage {
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub reactions: Vec<Reaction>,
    #[serde(default)]
    pub typing: bool,
    /// Whether files can be sent.
    #[serde(default)]
    pub files: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Unread {
    pub username: String,
    pub count: i64,
    pub last_id: i64,
}

/// Remembers the last message seen per friend, so each new one is announced once.
#[derive(Debug, Default)]
pub struct Seen(std::collections::HashMap<String, i64>, bool);

impl Seen {
    /// Friends with something newer than last time. The first call only takes note.
    pub fn news(&mut self, unread: &[Unread]) -> Vec<String> {
        let mut out = Vec::new();
        for u in unread {
            let last = self.0.entry(u.username.clone()).or_insert(0);
            if u.last_id > *last {
                *last = u.last_id;
                if self.1 {
                    out.push(u.username.clone());
                }
            }
        }
        self.1 = true;
        out
    }

    /// Whether the first look already happened.
    pub fn ready(&self) -> bool {
        self.1
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Upload {
    pub to: String,
    pub name: String,
    pub mime: String,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub reply_to: Option<i64>,
    #[serde(default)]
    pub duration_ms: Option<u32>,
    /// A community channel instead of a friend; `to` is then ignored.
    #[serde(default)]
    pub channel: Option<i64>,
    #[serde(default)]
    pub client_id: Option<String>,
    /// A second attempt: the server answers with the first one if it did arrive.
    #[serde(default)]
    pub retry: bool,
}

/// The new message's id, 0 when the server does not say.
pub async fn send_text(http: &Client, account: &Account, to: &str, text: &str, reply_to: Option<i64>, client_id: Option<&str>, retry: bool) -> Result<i64> {
    let body = json!({ "username": name_ok(to)?, "text": text, "replyTo": reply_to, "clientId": client_id, "retry": retry });
    let v = call(http, account, Method::POST, "/v1/messages", Some(body)).await?;
    Ok(v["id"].as_i64().unwrap_or(0))
}

pub async fn send_instance(http: &Client, account: &Account, to: &str, recipe: &SharedInstance) -> Result<()> {
    call(http, account, Method::POST, "/v1/messages", Some(json!({ "username": name_ok(to)?, "instance": recipe }))).await.map(|_| ())
}

/// Messages with a friend newer than `after` (0 = from the start), oldest first. Reading marks them read.
pub async fn conversation(http: &Client, account: &Account, with: &str, after: i64) -> Result<ChatPage> {
    let v = call(http, account, Method::GET, &format!("/v1/messages?with={}&after={}&v=2", name_ok(with)?, after.max(0)), None).await?;
    serde_json::from_value(v).map_err(|_| Error::auth("auth_server", "the server sent invalid messages"))
}

pub async fn unread(http: &Client, account: &Account) -> Result<Vec<Unread>> {
    let v = call(http, account, Method::GET, "/v1/messages/unread", None).await?;
    serde_json::from_value(v["unread"].clone()).map_err(|_| Error::auth("auth_server", "the server sent an invalid unread list"))
}

pub async fn react(http: &Client, account: &Account, with: &str, id: i64, emoji: &str, on: bool) -> Result<()> {
    let body = json!({ "username": name_ok(with)?, "id": id, "emoji": emoji, "on": on });
    call(http, account, Method::POST, "/v1/messages/reactions", Some(body)).await.map(|_| ())
}

pub async fn typing(http: &Client, account: &Account, with: &str) -> Result<()> {
    call(http, account, Method::POST, "/v1/messages/typing", Some(json!({ "username": name_ok(with)? }))).await.map(|_| ())
}

/// HTTP headers are ASCII: everything else is percent-encoded and decoded by the server.
fn header_text(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-._".contains(&b) { char::from(b).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// Sends one file and answers the message id. `progress` gets `(bytes handed to the connection, total)`.
/// Never retried on its own: only the player asks again, with `retry` set.
pub async fn upload(http: &Client, account: &Account, file: &Upload, bytes: Vec<u8>, progress: impl Fn(u64, u64) + Send + Sync + 'static) -> Result<i64> {
    let target = match file.channel {
        Some(id) => format!("/v1/channels/{id}/files?"),
        None => format!("/v1/messages/files?with={}&", name_ok(&file.to)?),
    };
    if bytes.is_empty() {
        return Err(Error::auth("empty_file", "that file is empty"));
    }
    if bytes.len() > MAX_FILE_BYTES {
        return Err(Error::auth("too_large", "files can be up to 10 MB"));
    }
    let mut url = format!("{}{target}", site(account)?);
    if let Some(id) = file.reply_to {
        url.push_str(&format!("replyTo={id}&"));
    }
    if let Some(ms) = file.duration_ms {
        url.push_str(&format!("durationMs={ms}&"));
    }
    if let Some(id) = file.client_id.as_deref() {
        url.push_str(&format!("clientId={}&", header_text(id)));
    }
    if file.retry {
        url.push_str("retry=1&");
    }
    url.truncate(url.len() - 1);
    let total = bytes.len() as u64;
    let chunks: Vec<Vec<u8>> = bytes.chunks(CHUNK).map(<[u8]>::to_vec).collect();
    let mut sent = 0u64;
    let stream = futures::stream::iter(chunks.into_iter().map(move |c| {
        sent += c.len() as u64;
        progress(sent, total);
        Ok::<_, std::io::Error>(c)
    }));
    let resp = http
        .post(url)
        .timeout(TRANSFER_TIMEOUT)
        .bearer_auth(&account.access_token)
        .header("content-type", &file.mime)
        .header("content-length", total)
        .header("x-file-name", header_text(&file.name))
        .header("x-caption", header_text(file.caption.as_deref().unwrap_or("")))
        .body(reqwest::Body::wrap_stream(stream))
        .send()
        .await
        .map_err(|e| Error::auth("auth_server", format!("could not reach the server: {e}")))?;
    let status = resp.status();
    let v: Value = resp.json().await.unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(v["id"].as_i64().unwrap_or(0));
    }
    Err(api_error(status, &v))
}

/// The bytes of a file of one of your conversations. Retries once when the network or the server fails.
pub async fn download(http: &Client, account: &Account, id: i64) -> Result<Vec<u8>> {
    let url = format!("{}/v1/files/{id}", site(account)?);
    let mut attempt = 0;
    loop {
        match fetch(http, account, &url).await {
            Ok(bytes) => return Ok(bytes),
            Err(e) if attempt == 0 && (e.is_auth("auth_server") || e.is_auth("storage_failed")) => {
                attempt += 1;
                tokio::time::sleep(Duration::from_millis(600)).await;
            }
            Err(e) => return Err(e),
        }
    }
}

async fn fetch(http: &Client, account: &Account, url: &str) -> Result<Vec<u8>> {
    let offline = |e: reqwest::Error| Error::auth("auth_server", format!("could not download the file: {e}"));
    let mut resp = http.get(url).timeout(TRANSFER_TIMEOUT).bearer_auth(&account.access_token).send().await.map_err(offline)?;
    let status = resp.status();
    if status != StatusCode::OK {
        let v: Value = resp.json().await.unwrap_or(Value::Null);
        return Err(api_error(status, &v));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(offline)? {
        if bytes.len() + chunk.len() > MAX_FILE_BYTES {
            return Err(Error::auth("too_large", "the server sent a file that is too large"));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    use super::*;
    use crate::mock::{start, Req, Resp};

    fn acct(base: &str) -> Account {
        Account { api_root: format!("{base}/yggdrasil/"), name: "Steve".into(), uuid: "710d7094d857474cb966a12fd9f760e0".into(), access_token: "TOKEN".into(), client_token: "C".into() }
    }

    #[test]
    fn each_new_message_is_announced_once_and_the_backlog_never() {
        let u = |name: &str, last_id| Unread { username: name.into(), count: 1, last_id };
        let mut seen = Seen::default();
        assert!(!seen.ready());
        assert!(seen.news(&[u("alex", 4)]).is_empty());
        assert!(seen.news(&[u("alex", 4)]).is_empty());
        assert_eq!(seen.news(&[u("alex", 5), u("bo_", 2)]), ["alex", "bo_"]);
        assert!(seen.news(&[]).is_empty());
    }

    #[tokio::test]
    async fn messages_reactions_and_files_use_the_game_token() {
        let srv = start(|r: &Req| {
            assert_eq!(r.header("authorization"), Some("Bearer TOKEN"));
            match (r.method.as_str(), r.path.as_str()) {
                ("POST", "/v1/messages") => {
                    let b = r.json();
                    assert_eq!(b["username"], "alex");
                    if b.get("instance").is_some() { assert_eq!(b["instance"]["mcVersion"], "1.21.1"); } else { assert_eq!((b["text"].as_str(), b["replyTo"].as_i64()), (Some("hola"), Some(1))); }
                    Resp { status: 201, body: br#"{"ok":true,"id":1}"#.to_vec(), headers: vec![] }
                }
                ("GET", "/v1/messages?with=alex&after=0&v=2") => Resp::json(json!({"files": true, "typing": true, "reactions": [{"messageId": 1, "emoji": "x", "mine": true}], "messages": [
                    {"id": 1, "mine": false, "kind": "text", "createdAt": 5, "text": "hola"},
                    {"id": 2, "mine": true, "kind": "instance", "createdAt": 6, "instance": {"name": "P", "mcVersion": "1.21.1", "loader": "fabric", "loaderVersion": null, "mods": [{"source": "modrinth", "kind": "mods", "id": "A", "file": "B", "name": "Sodium"}]}},
                    {"id": 3, "mine": false, "kind": "file", "createdAt": 7, "replyTo": 1, "text": "[Archivo: a.png]", "attachment": {"id": 9, "name": "a.png", "mime": "image/png", "size": 3, "durationMs": null}}
                ]})),
                // an older server
                ("GET", "/v1/messages?with=old&after=0&v=2") => Resp::json(json!({"messages": []})),
                ("GET", "/v1/messages/unread") => Resp::json(json!({"unread": [{"username": "alex", "count": 2, "lastId": 9}]})),
                ("POST", "/v1/messages/reactions") => Resp::json(json!({"ok": true})),
                ("POST", "/v1/messages/typing") => Resp::json(json!({"ok": true})),
                ("POST", "/v1/messages/files?with=alex&replyTo=1&durationMs=1500") => {
                    assert_eq!(r.header("content-type"), Some("audio/webm"));
                    assert_eq!(r.header("x-file-name"), Some("nota%20%C3%B1.webm"));
                    assert_eq!(r.header("content-length"), Some("150000"));
                    assert_eq!(r.body.len(), 150_000);
                    Resp { status: 201, body: br#"{"ok":true}"#.to_vec(), headers: vec![] }
                }
                ("POST", "/v1/messages/files?with=alex&clientId=abcdefgh-1&retry=1") => Resp { status: 201, body: br#"{"ok":true,"id":7}"#.to_vec(), headers: vec![] },
                ("POST", "/v1/messages/files?with=alex") => Resp { status: 503, body: br#"{"error":{"code":"files_unavailable","message":"no"}}"#.to_vec(), headers: vec![] },
                ("GET", "/v1/files/9") => Resp::bytes(vec![1, 2, 3]),
                _ => Resp { status: 404, body: br#"{"error":{"code":"file_gone","message":"gone"}}"#.to_vec(), headers: vec![] },
            }
        })
        .await;
        let http = crate::yggdrasil::http_client().unwrap();
        let a = acct(&srv.base);
        assert_eq!(send_text(&http, &a, "alex", "hola", Some(1), Some("abcdefgh-1"), false).await.unwrap(), 1);
        assert!(send_text(&http, &a, "../x", "no", None, None, false).await.is_err());
        let recipe = SharedInstance { name: "P".into(), mc_version: "1.21.1".into(), loader: "fabric".into(), loader_version: None, mods: vec![] };
        send_instance(&http, &a, "alex", &recipe).await.unwrap();

        let page = conversation(&http, &a, "alex", 0).await.unwrap();
        assert!(page.files && page.typing);
        assert_eq!((page.messages[0].text.as_deref(), page.reactions[0].message_id), (Some("hola"), 1));
        assert_eq!(page.messages[1].instance.as_ref().unwrap().mods[0].name, "Sodium");
        assert_eq!(page.messages[2].attachment.as_ref().unwrap().id, 9);
        let old = conversation(&http, &a, "old", 0).await.unwrap();
        assert!(!old.files && !old.typing && old.reactions.is_empty());

        assert_eq!(unread(&http, &a).await.unwrap()[0].count, 2);
        react(&http, &a, "alex", 1, "x", true).await.unwrap();
        typing(&http, &a, "alex").await.unwrap();

        let seen = Arc::new(AtomicU64::new(0));
        let s = seen.clone();
        let file = Upload { to: "alex".into(), name: "nota ñ.webm".into(), mime: "audio/webm".into(), caption: None, reply_to: Some(1), duration_ms: Some(1500), channel: None, client_id: None, retry: false };
        upload(&http, &a, &file, vec![7; 150_000], move |sent, _| s.store(sent, Ordering::SeqCst)).await.unwrap();
        assert_eq!(seen.load(Ordering::SeqCst), 150_000);
        let plain = Upload { reply_to: None, duration_ms: None, ..file };
        assert!(upload(&http, &a, &plain, vec![1], |_, _| {}).await.unwrap_err().is_auth("files_unavailable"));
        assert!(upload(&http, &a, &plain, vec![0; MAX_FILE_BYTES + 1], |_, _| {}).await.unwrap_err().is_auth("too_large"));

        let again = Upload { client_id: Some("abcdefgh-1".into()), retry: true, ..plain.clone() };
        assert_eq!(upload(&http, &a, &again, vec![1], |_, _| {}).await.unwrap(), 7);

        let channel = Upload { channel: Some(4), ..plain };
        assert!(upload(&http, &a, &channel, vec![1], |_, _| {}).await.unwrap_err().is_auth("file_gone"));

        assert_eq!(download(&http, &a, 9).await.unwrap(), vec![1, 2, 3]);
        assert!(download(&http, &a, 10).await.unwrap_err().is_auth("file_gone"));
    }
}
