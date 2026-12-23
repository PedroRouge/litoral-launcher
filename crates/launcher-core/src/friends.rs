//! Friends and presence on the Litoral account server (`/v1/friends`, `/v1/presence`).
//! The launcher signs in through the game's login, and the server accepts that same access token here.

use reqwest::{Client, Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{Error, Result};
use crate::friend_skins;
use crate::join::JoinInfo;
use crate::yggdrasil::Account;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Friend {
    pub username: String,
    pub online: bool,
    /// `online`, `away` or `offline`.
    pub status: String,
    pub activity: Option<String>,
    /// They are hosting something you can join. Older servers do not say.
    #[serde(default)]
    pub joinable: bool,
    pub last_seen: Option<i64>,
    /// The server sends a `/textures/<hash>` path; [`list`] turns it into a `data:` URL for the UI.
    #[serde(default, rename(serialize = "skin", deserialize = "skinUrl"))]
    pub skin: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendRequest {
    pub id: i64,
    pub username: String,
    pub created_at: i64,
    /// Same as [`Friend::skin`].
    #[serde(default, rename(serialize = "skin", deserialize = "skinUrl"))]
    pub skin: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct FriendsState {
    pub friends: Vec<Friend>,
    pub incoming: Vec<FriendRequest>,
    pub outgoing: Vec<FriendRequest>,
}

/// `https://host` of a Litoral server, taken from the account's Yggdrasil root. Other servers have no friends.
fn site(account: &Account) -> Result<String> {
    account
        .api_root
        .trim_end_matches('/')
        .strip_suffix("/yggdrasil")
        .map(str::to_string)
        .ok_or_else(|| Error::auth("friends_unsupported", "this account server has no friends list"))
}

async fn call(http: &Client, account: &Account, method: Method, path: &str, body: Option<Value>) -> Result<Value> {
    let url = format!("{}{}", site(account)?, path);
    let mut req = http.request(method, url).bearer_auth(&account.access_token);
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.map_err(|e| Error::auth("auth_server", format!("could not reach the server: {e}")))?;
    let status = resp.status();
    let v: Value = resp.json().await.unwrap_or(Value::Null);
    if status.is_success() {
        return Ok(v);
    }
    let code = v["error"]["code"].as_str().unwrap_or("");
    let msg = v["error"]["message"].as_str().unwrap_or("unexpected answer from the server");
    Err(match status {
        StatusCode::UNAUTHORIZED => Error::auth("auth_session_expired", "your session expired, sign in again"),
        StatusCode::TOO_MANY_REQUESTS => Error::auth("auth_rate_limited", "too many attempts, wait a minute and try again"),
        _ if !code.is_empty() => Error::auth(code, msg),
        s => Error::auth("auth_server", format!("{s}: {msg}")),
    })
}

/// A short-lived ticket for the Litoral relay plus the relay's `host:port`. Fails with `relay_unavailable` when the
/// account server has no relay configured.
pub async fn relay_ticket(http: &Client, account: &Account) -> Result<(String, String)> {
    let v = call(http, account, Method::POST, "/v1/relay/ticket", None).await?;
    match (v["ticket"].as_str(), v["relay"].as_str()) {
        (Some(t), Some(r)) if !t.is_empty() && !r.is_empty() => Ok((t.to_string(), r.to_string())),
        _ => Err(Error::auth("relay_unavailable", "the server sent no relay ticket")),
    }
}

pub async fn list(http: &Client, account: &Account) -> Result<FriendsState> {
    let v = call(http, account, Method::GET, "/v1/friends", None).await?;
    let mut state: FriendsState = serde_json::from_value(v).map_err(|_| Error::auth("auth_server", "the server sent an invalid friends list"))?;
    let base = site(account)?;
    let skins = state.friends.iter_mut().map(|f| &mut f.skin);
    let skins = skins.chain(state.incoming.iter_mut().chain(state.outgoing.iter_mut()).map(|r| &mut r.skin));
    friend_skins::resolve(http, &base, skins.collect()).await;
    Ok(state)
}

/// Returns `pending`, or `accepted` when they had already asked you.
pub async fn request(http: &Client, account: &Account, username: &str) -> Result<String> {
    let v = call(http, account, Method::POST, "/v1/friends/requests", Some(json!({ "username": username.trim() }))).await?;
    Ok(v["status"].as_str().unwrap_or("pending").to_string())
}

pub async fn respond(http: &Client, account: &Account, id: i64, accept: bool) -> Result<()> {
    let action = if accept { "accept" } else { "decline" };
    call(http, account, Method::POST, &format!("/v1/friends/requests/{id}/{action}"), None).await.map(|_| ())
}

/// Removes a friend or cancels a request you sent.
pub async fn remove(http: &Client, account: &Account, username: &str) -> Result<()> {
    let name = username.trim();
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err(Error::Invalid("that is not a valid username".into()));
    }
    call(http, account, Method::DELETE, &format!("/v1/friends/{name}"), None).await.map(|_| ())
}

/// `status` is `online`, `away` or `invisible`; `activity` is short text such as "Playing ATM10".
/// `join` is sent while hosting; leaving it out withdraws the offer.
pub async fn set_presence(http: &Client, account: &Account, status: &str, activity: Option<&str>, join: Option<&JoinInfo>) -> Result<()> {
    let mut body = json!({ "status": status, "activity": activity });
    if let Some(j) = join {
        body["join"] = serde_json::to_value(j)?;
    }
    let sent = call(http, account, Method::PUT, "/v1/presence", Some(body)).await;
    match sent {
        // A server that refuses the offer (or predates it) must still learn that the player is here.
        Err(e) if join.is_some() && (e.is_auth("bad_join") || e.is_auth("too_large")) => {
            tracing::warn!("the server did not take the join offer: {e}");
            call(http, account, Method::PUT, "/v1/presence", Some(json!({ "status": status, "activity": activity }))).await.map(|_| ())
        }
        other => other.map(|_| ()),
    }
}

/// How to join a friend who is hosting. Fails with `not_hosting` once they stop.
pub async fn join_info(http: &Client, account: &Account, username: &str) -> Result<JoinInfo> {
    let v = call(http, account, Method::GET, &format!("/v1/friends/{}/join", name_ok(username)?), None).await?;
    let info: JoinInfo = serde_json::from_value(v).map_err(|_| Error::auth("join_incompatible", "the host sent something this launcher cannot read"))?;
    if !crate::join::address_ok(&info.address) {
        return Err(Error::auth("join_incompatible", "the host sent an address that is not valid"));
    }
    Ok(info)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameInvite {
    pub id: i64,
    pub from: String,
    pub address: String,
    #[serde(default)]
    pub world: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
}

/// Invitations to join a friend's open world that are waiting for you.
pub async fn game_invites(http: &Client, account: &Account) -> Result<Vec<GameInvite>> {
    let v = call(http, account, Method::GET, "/v1/game-invites", None).await?;
    serde_json::from_value(v["invites"].clone()).map_err(|_| Error::auth("auth_server", "the server sent invalid invitations"))
}

/// Tells `username` (a friend) that your world is open at `address`.
pub async fn send_game_invite(http: &Client, account: &Account, username: &str, address: &str, world: Option<&str>, version: Option<&str>) -> Result<()> {
    let body = json!({ "username": username.trim(), "address": address, "world": world, "version": version });
    call(http, account, Method::POST, "/v1/game-invites", Some(body)).await.map(|_| ())
}

/// Dismisses an invitation (you joined, or declined it) or takes back one you sent.
pub async fn dismiss_game_invite(http: &Client, account: &Account, id: i64) -> Result<()> {
    call(http, account, Method::DELETE, &format!("/v1/game-invites/{id}"), None).await.map(|_| ())
}

// ----- chat -----

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessage {
    pub id: i64,
    pub mine: bool,
    /// `text` or `instance`.
    pub kind: String,
    pub created_at: i64,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub instance: Option<crate::share::SharedInstance>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Unread {
    pub username: String,
    pub count: i64,
    pub last_id: i64,
}

fn name_ok(name: &str) -> Result<&str> {
    let n = name.trim();
    if n.is_empty() || n.len() > 16 || !n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err(Error::Invalid("that is not a valid username".into()));
    }
    Ok(n)
}

pub async fn send_text(http: &Client, account: &Account, to: &str, text: &str) -> Result<()> {
    call(http, account, Method::POST, "/v1/messages", Some(json!({ "username": name_ok(to)?, "text": text }))).await.map(|_| ())
}

pub async fn send_instance(http: &Client, account: &Account, to: &str, recipe: &crate::share::SharedInstance) -> Result<()> {
    call(http, account, Method::POST, "/v1/messages", Some(json!({ "username": name_ok(to)?, "instance": recipe }))).await.map(|_| ())
}

/// Messages with a friend newer than `after` (0 = from the start), oldest first. Reading marks them read.
pub async fn conversation(http: &Client, account: &Account, with: &str, after: i64) -> Result<Vec<ChatMessage>> {
    let v = call(http, account, Method::GET, &format!("/v1/messages?with={}&after={}", name_ok(with)?, after.max(0)), None).await?;
    serde_json::from_value(v["messages"].clone()).map_err(|_| Error::auth("auth_server", "the server sent invalid messages"))
}

pub async fn unread(http: &Client, account: &Account) -> Result<Vec<Unread>> {
    let v = call(http, account, Method::GET, "/v1/messages/unread", None).await?;
    serde_json::from_value(v["unread"].clone()).map_err(|_| Error::auth("auth_server", "the server sent an invalid unread list"))
}

// ----- skin -----

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkinInfo {
    /// `classic` or `slim`.
    pub model: String,
    /// The PNG as a `data:` URL, so the launcher never loads remote images.
    pub data_url: String,
}

const SKIN_MAX: usize = 16 * 1024;

pub async fn skin_get(http: &Client, account: &Account) -> Result<Option<SkinInfo>> {
    use base64::Engine;
    let v = call(http, account, Method::GET, "/v1/skin", None).await?;
    let Some(skin) = v.get("skin").filter(|s| !s.is_null()) else { return Ok(None) };
    let (Some(path), Some(model)) = (skin["url"].as_str(), skin["model"].as_str()) else { return Ok(None) };
    if !path.starts_with("/textures/") {
        return Err(Error::auth("auth_server", "the server sent an unexpected skin address"));
    }
    let bytes = http.get(format!("{}{}", site(account)?, path)).send().await.and_then(|r| r.error_for_status()).map_err(|e| Error::auth("auth_server", format!("could not load the skin: {e}")))?.bytes().await.map_err(|e| Error::auth("auth_server", e.to_string()))?;
    if bytes.len() > SKIN_MAX * 2 {
        return Err(Error::auth("auth_server", "the skin file is too large"));
    }
    Ok(Some(SkinInfo { model: model.to_string(), data_url: format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)) }))
}

/// Uploads a 64x64 (or 64x32) PNG of up to 16 KB. The server checks the image again.
pub async fn skin_put(http: &Client, account: &Account, png: &[u8], model: &str) -> Result<()> {
    if !matches!(model, "classic" | "slim") {
        return Err(Error::Invalid("model must be classic or slim".into()));
    }
    if png.len() > SKIN_MAX || !png.starts_with(&[0x89, b'P', b'N', b'G']) {
        return Err(Error::Invalid("the skin must be a PNG of up to 16 KB".into()));
    }
    let resp = http.put(format!("{}/v1/skin?model={model}", site(account)?)).bearer_auth(&account.access_token).header("content-type", "image/png").body(png.to_vec()).send().await.map_err(|e| Error::auth("auth_server", format!("could not reach the server: {e}")))?;
    let status = resp.status();
    if status.is_success() {
        return Ok(());
    }
    let v: Value = resp.json().await.unwrap_or(Value::Null);
    let msg = v["error"]["message"].as_str().unwrap_or("the server rejected the skin");
    Err(match status {
        StatusCode::UNAUTHORIZED => Error::auth("auth_session_expired", "your session expired, sign in again"),
        _ => Error::auth(v["error"]["code"].as_str().unwrap_or("skin_rejected"), msg),
    })
}

pub async fn skin_remove(http: &Client, account: &Account) -> Result<()> {
    call(http, account, Method::DELETE, "/v1/skin", None).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{start, Req, Resp};

    fn acct(base: &str) -> Account {
        Account { api_root: format!("{base}/yggdrasil/"), name: "Steve".into(), uuid: "710d7094d857474cb966a12fd9f760e0".into(), access_token: "TOKEN".into(), client_token: "C".into() }
    }

    #[tokio::test]
    async fn talks_to_the_friends_api_with_the_game_token() {
        let srv = start(|r: &Req| {
            // textures are public; everything else carries the game token
            if !r.path.starts_with("/textures/") {
                assert_eq!(r.header("authorization"), Some("Bearer TOKEN"));
            }
            match (r.method.as_str(), r.path.as_str()) {
                ("GET", "/v1/friends") => Resp::json(json!({
                    "friends": [{"username": "alex", "online": true, "status": "online", "activity": "Playing ATM10", "lastSeen": null, "skinUrl": format!("/textures/{}", "a".repeat(64))},
                                {"username": "bo", "online": false, "status": "offline", "activity": null, "lastSeen": null, "skinUrl": "https://evil.example/x.png"},
                                {"username": "cy", "online": false, "status": "offline", "activity": null, "lastSeen": null, "skinUrl": format!("/textures/{}", "b".repeat(64))}],
                    "incoming": [{"id": 7, "username": "sam", "createdAt": 100}],
                    "outgoing": []
                })),
                ("POST", "/v1/friends/requests") => {
                    assert_eq!(r.json()["username"], "zoe");
                    Resp { status: 201, body: br#"{"status":"pending","username":"Zoe"}"#.to_vec(), headers: vec![] }
                }
                ("POST", "/v1/friends/requests/7/accept") => Resp::json(json!({"ok": true})),
                ("PUT", "/v1/presence") => {
                    assert_eq!(r.json()["activity"], "Playing ATM10");
                    Resp::json(json!({"ok": true}))
                }
                ("DELETE", "/v1/friends/alex") => Resp::json(json!({"ok": true})),
                ("POST", "/v1/messages") => {
                    let b = r.json();
                    assert_eq!(b["username"], "alex");
                    if b.get("instance").is_some() { assert_eq!(b["instance"]["mcVersion"], "1.21.1"); } else { assert_eq!(b["text"], "hola"); }
                    Resp { status: 201, body: br#"{"ok":true,"id":1}"#.to_vec(), headers: vec![] }
                }
                ("GET", "/v1/messages?with=alex&after=0") => Resp::json(json!({"messages": [
                    {"id": 1, "mine": false, "kind": "text", "createdAt": 5, "text": "hola"},
                    {"id": 2, "mine": true, "kind": "instance", "createdAt": 6, "instance": {"name": "P", "mcVersion": "1.21.1", "loader": "fabric", "loaderVersion": null, "mods": [{"source": "modrinth", "kind": "mods", "id": "A", "file": "B", "name": "Sodium"}]}}
                ]})),
                ("GET", "/v1/messages/unread") => Resp::json(json!({"unread": [{"username": "alex", "count": 2, "lastId": 9}]})),
                ("GET", "/v1/skin") => Resp::json(json!({"skin": {"hash": "h", "model": "slim", "url": "/textures/h"}})),
                ("GET", "/textures/h") => Resp::bytes(vec![0x89, b'P', b'N', b'G', 1, 2, 3]),
                ("GET", p) if p == format!("/textures/{}", "a".repeat(64)) => Resp::bytes(vec![0x89, b'P', b'N', b'G', 4]),
                ("PUT", "/v1/skin?model=slim") => {
                    assert_eq!(r.header("content-type"), Some("image/png"));
                    assert!(r.body.starts_with(&[0x89, b'P']));
                    Resp::json(json!({"ok": true, "model": "slim"}))
                }
                ("DELETE", "/v1/skin") => Resp::json(json!({"ok": true})),
                ("POST", "/v1/relay/ticket") => Resp::json(json!({"ticket": "v1.1.2.ab", "relay": "relay.example:7835", "expiresAt": 2})),
                ("GET", "/v1/game-invites") => Resp::json(json!({"invites": [{"id": 3, "from": "alex", "address": "edu-mold.tun.ply.gg", "world": "Mi mundo", "version": "1.21.1", "createdAt": 1, "expiresAt": 2}]})),
                ("POST", "/v1/game-invites") => {
                    let b = r.json();
                    assert_eq!((b["username"].as_str(), b["address"].as_str(), b["world"].as_str()), (Some("alex"), Some("edu-mold.tun.ply.gg"), Some("Mi mundo")));
                    Resp { status: 201, body: br#"{"ok":true}"#.to_vec(), headers: vec![] }
                }
                ("DELETE", "/v1/game-invites/3") => Resp::json(json!({"ok": true})),
                _ => Resp::status(404),
            }
        })
        .await;
        let http = crate::yggdrasil::http_client().unwrap();
        let a = acct(&srv.base);
        let s = list(&http, &a).await.unwrap();
        assert_eq!(s.friends[0].activity.as_deref(), Some("Playing ATM10"));
        assert_eq!(s.incoming[0].id, 7);
        // a good path becomes a data URL; no skin, a foreign address or a missing file leave the generic head
        assert!(s.friends[0].skin.as_deref().unwrap().starts_with("data:image/png;base64,"));
        assert_eq!((&s.friends[1].skin, &s.friends[2].skin, &s.incoming[0].skin), (&None, &None, &None));
        assert!(serde_json::to_value(&s).unwrap()["friends"][0]["skin"].is_string());
        assert_eq!(request(&http, &a, " zoe ").await.unwrap(), "pending");
        respond(&http, &a, 7, true).await.unwrap();
        set_presence(&http, &a, "online", Some("Playing ATM10"), None).await.unwrap();
        remove(&http, &a, "alex").await.unwrap();

        // invitations travel the same way
        let invs = game_invites(&http, &a).await.unwrap();
        assert_eq!(invs.len(), 1);
        assert_eq!((invs[0].id, invs[0].from.as_str(), invs[0].address.as_str()), (3, "alex", "edu-mold.tun.ply.gg"));
        send_game_invite(&http, &a, " alex ", "edu-mold.tun.ply.gg", Some("Mi mundo"), Some("1.21.1")).await.unwrap();
        dismiss_game_invite(&http, &a, 3).await.unwrap();
        assert_eq!(relay_ticket(&http, &a).await.unwrap(), ("v1.1.2.ab".to_string(), "relay.example:7835".to_string()));

        // chat and skin
        send_text(&http, &a, "alex", "hola").await.unwrap();
        let recipe = crate::share::SharedInstance { name: "P".into(), mc_version: "1.21.1".into(), loader: "fabric".into(), loader_version: None, mods: vec![] };
        send_instance(&http, &a, "alex", &recipe).await.unwrap();
        let msgs = conversation(&http, &a, "alex", 0).await.unwrap();
        assert_eq!((msgs[0].text.as_deref(), msgs[0].mine), (Some("hola"), false));
        assert_eq!(msgs[1].instance.as_ref().unwrap().mods[0].name, "Sodium");
        assert_eq!(unread(&http, &a).await.unwrap()[0].count, 2);
        assert!(send_text(&http, &a, "../x", "no").await.is_err());
        let skin = skin_get(&http, &a).await.unwrap().unwrap();
        assert_eq!(skin.model, "slim");
        assert!(skin.data_url.starts_with("data:image/png;base64,"));
        skin_put(&http, &a, &[0x89, b'P', b'N', b'G', 9], "slim").await.unwrap();
        assert!(skin_put(&http, &a, b"GIF89a", "slim").await.is_err());
        assert!(skin_put(&http, &a, &[0x89, b'P', b'N', b'G'], "huge").await.is_err());
        skin_remove(&http, &a).await.unwrap();
        assert!(remove(&http, &a, "../x").await.is_err());
    }

    #[tokio::test]
    async fn a_rejected_offer_still_reports_presence_and_reading_one_checks_the_address() {
        let srv = start(|r: &Req| match (r.method.as_str(), r.path.as_str()) {
            ("PUT", "/v1/presence") if r.json().get("join").is_some() => Resp { status: 400, body: br#"{"error":{"code":"bad_join","message":"no"}}"#.to_vec(), headers: vec![] },
            ("PUT", "/v1/presence") => Resp::json(json!({"ok": true})),
            ("GET", "/v1/friends/alex/join") => Resp::json(json!({"address": "edu-mold.tun.ply.gg", "manifest": {"name": "P", "mcVersion": "1.21.1", "loader": "fabric", "mods": []}, "updatedAt": 1})),
            ("GET", "/v1/friends/evil/join") => Resp::json(json!({"address": "--demo", "manifest": {"name": "P", "mcVersion": "1.21.1", "loader": "fabric"}})),
            _ => Resp { status: 404, body: br#"{"error":{"code":"not_hosting","message":"no"}}"#.to_vec(), headers: vec![] },
        })
        .await;
        let http = crate::yggdrasil::http_client().unwrap();
        let a = acct(&srv.base);
        let info = join_info(&http, &a, "alex").await.unwrap();
        set_presence(&http, &a, "online", None, Some(&info)).await.unwrap();
        assert!(join_info(&http, &a, "evil").await.unwrap_err().is_auth("join_incompatible"));
        assert!(join_info(&http, &a, "bo_").await.unwrap_err().is_auth("not_hosting"));
    }

    #[tokio::test]
    async fn server_errors_keep_their_code_and_expired_tokens_say_so() {
        let srv = start(|r: &Req| match r.path.as_str() {
            "/v1/friends/requests" => Resp { status: 404, body: br#"{"error":{"code":"user_not_found","message":"No user with that name."}}"#.to_vec(), headers: vec![] },
            _ => Resp { status: 401, body: br#"{"error":{"code":"unauthorized","message":"Session expired."}}"#.to_vec(), headers: vec![] },
        })
        .await;
        let http = crate::yggdrasil::http_client().unwrap();
        let a = acct(&srv.base);
        assert!(request(&http, &a, "nobody").await.unwrap_err().is_auth("user_not_found"));
        assert!(list(&http, &a).await.unwrap_err().is_auth("auth_session_expired"));
        // servers that are not Litoral's have no friends list
        let other = Account { api_root: "https://example.com/api/".into(), ..a };
        assert!(list(&http, &other).await.unwrap_err().is_auth("friends_unsupported"));
    }
}
