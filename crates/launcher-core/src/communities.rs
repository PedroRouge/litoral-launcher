//! Communities on the Litoral account server (`/v1/communities`, `/v1/channels`): groups of players with
//! text channels. The server decides who may do what; this only asks.

use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::chat::{ChatMessage, Reaction, Unread};
use crate::error::{Error, Result};
use crate::friend_skins;
use crate::friends::{call, name_ok, site};
use crate::yggdrasil::Account;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub id: i64,
    pub name: String,
    pub owner: bool,
    pub muted: bool,
    pub unread: i64,
    pub last_id: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Invite {
    pub id: i64,
    pub name: String,
    pub from: String,
}

/// Everything new, in one request. A server that predates communities only sends `unread`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Inbox {
    #[serde(default)]
    pub unread: Vec<Unread>,
    #[serde(default)]
    pub communities: Vec<Summary>,
    #[serde(default)]
    pub invites: Vec<Invite>,
    /// Server status (features, notice, minimum version), passed on to the UI as it comes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server: Option<Value>,
    /// When an administrator last reset my password; the owner is always told.
    #[serde(default, rename = "passwordResetAt", skip_serializing_if = "Option::is_none")]
    pub password_reset_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Channel {
    pub id: i64,
    pub name: String,
    pub unread: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Member {
    pub username: String,
    pub owner: bool,
    pub me: bool,
    pub invited: bool,
    pub online: bool,
    /// The server sends a `/textures/<hash>` path; [`detail`] turns it into a `data:` URL for the UI.
    #[serde(default, rename(serialize = "skin", deserialize = "skinUrl"))]
    pub skin: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceMember {
    pub username: String,
    /// How long they have been connected.
    pub seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VoiceChannel {
    pub id: i64,
    pub name: String,
    /// How long the channel has been in use; `None` while empty.
    #[serde(default)]
    pub seconds: Option<i64>,
    pub members: Vec<VoiceMember>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Detail {
    pub id: i64,
    pub name: String,
    pub owner: bool,
    pub muted: bool,
    pub channels: Vec<Channel>,
    /// Empty from a server that predates voice channels.
    #[serde(default)]
    pub voice: Vec<VoiceChannel>,
    pub members: Vec<Member>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChannelMessage {
    pub from: String,
    #[serde(flatten)]
    pub message: ChatMessage,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChannelPage {
    pub messages: Vec<ChannelMessage>,
    pub reactions: Vec<Reaction>,
    /// Who is typing.
    pub typing: Vec<String>,
    pub files: bool,
}

/// Something the player does. A closed list: the page cannot ask for any other path.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Action {
    Create { name: String },
    Rename { id: i64, name: String },
    Delete { id: i64 },
    Invite { id: i64, username: String },
    Respond { id: i64, accept: bool },
    Leave { id: i64 },
    Kick { id: i64, username: String },
    Mute { id: i64, on: bool },
    CreateChannel { id: i64, name: String },
    RenameChannel { channel_id: i64, name: String },
    DeleteChannel { channel_id: i64 },
    Send {
        channel_id: i64,
        text: String,
        reply_to: Option<i64>,
        #[serde(default)]
        client_id: Option<String>,
        #[serde(default)]
        retry: bool,
    },
    React { channel_id: i64, message_id: i64, emoji: String, on: bool },
    Typing { channel_id: i64 },
    CreateVoice { id: i64, name: String },
    RenameVoice { channel_id: i64, name: String },
    DeleteVoice { channel_id: i64 },
}

impl Action {
    fn request(self) -> Result<(Method, String, Option<Value>)> {
        use Action::*;
        let community = |id: i64, tail: &str| format!("/v1/communities/{id}{tail}");
        let channel = |id: i64, tail: &str| format!("/v1/channels/{id}{tail}");
        Ok(match self {
            Create { name } => (Method::POST, "/v1/communities".into(), Some(json!({ "name": name }))),
            Rename { id, name } => (Method::PATCH, community(id, ""), Some(json!({ "name": name }))),
            Delete { id } => (Method::DELETE, community(id, ""), None),
            Invite { id, username } => (Method::POST, community(id, "/invites"), Some(json!({ "username": name_ok(&username)? }))),
            Respond { id, accept } => (Method::POST, community(id, if accept { "/accept" } else { "/decline" }), None),
            Leave { id } => (Method::POST, community(id, "/leave"), None),
            Kick { id, username } => (Method::DELETE, community(id, &format!("/members/{}", name_ok(&username)?)), None),
            Mute { id, on } => (Method::PUT, community(id, "/mute"), Some(json!({ "on": on }))),
            CreateChannel { id, name } => (Method::POST, community(id, "/channels"), Some(json!({ "name": name }))),
            RenameChannel { channel_id, name } => (Method::PATCH, channel(channel_id, ""), Some(json!({ "name": name }))),
            DeleteChannel { channel_id } => (Method::DELETE, channel(channel_id, ""), None),
            Send { channel_id, text, reply_to, client_id, retry } => {
                (Method::POST, channel(channel_id, "/messages"), Some(json!({ "text": text, "replyTo": reply_to, "clientId": client_id, "retry": retry })))
            }
            React { channel_id, message_id, emoji, on } => (Method::POST, channel(channel_id, "/reactions"), Some(json!({ "id": message_id, "emoji": emoji, "on": on }))),
            Typing { channel_id } => (Method::POST, channel(channel_id, "/typing"), Some(json!({}))),
            CreateVoice { id, name } => (Method::POST, community(id, "/voice"), Some(json!({ "name": name }))),
            RenameVoice { channel_id, name } => (Method::PATCH, format!("/v1/voice/{channel_id}"), Some(json!({ "name": name }))),
            DeleteVoice { channel_id } => (Method::DELETE, format!("/v1/voice/{channel_id}"), None),
        })
    }
}

fn invalid() -> Error {
    Error::auth("auth_server", "the server sent an invalid answer")
}

/// Does it. The answer carries the new `id` (and `channelId`) when something was created.
pub async fn act(http: &Client, account: &Account, action: Action) -> Result<Value> {
    let (method, path, body) = action.request()?;
    call(http, account, method, &path, body).await
}

pub async fn inbox(http: &Client, account: &Account) -> Result<Inbox> {
    let v = call(http, account, Method::GET, "/v1/messages/unread", None).await?;
    serde_json::from_value(v).map_err(|_| invalid())
}

pub async fn detail(http: &Client, account: &Account, id: i64) -> Result<Detail> {
    let v = call(http, account, Method::GET, &format!("/v1/communities/{id}"), None).await?;
    let mut detail: Detail = serde_json::from_value(v).map_err(|_| invalid())?;
    let base = site(account)?;
    friend_skins::resolve(http, &base, detail.members.iter_mut().map(|m| &mut m.skin).collect()).await;
    Ok(detail)
}

/// The newest messages when `after` is 0, then only what follows. Reading marks the channel read.
pub async fn page(http: &Client, account: &Account, channel_id: i64, after: i64) -> Result<ChannelPage> {
    let v = call(http, account, Method::GET, &format!("/v1/channels/{channel_id}/messages?after={}", after.max(0)), None).await?;
    serde_json::from_value(v).map_err(|_| invalid())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{start, Req, Resp};

    #[test]
    fn actions_only_reach_their_own_paths() {
        let path = |json: &str| serde_json::from_str::<Action>(json).unwrap().request().unwrap().1;
        assert_eq!(path(r#"{"kind":"respond","id":3,"accept":false}"#), "/v1/communities/3/decline");
        assert_eq!(path(r#"{"kind":"react","channelId":7,"messageId":1,"emoji":"x","on":true}"#), "/v1/channels/7/reactions");
        assert_eq!(path(r#"{"kind":"kick","id":3,"username":"alex"}"#), "/v1/communities/3/members/alex");
        assert!(serde_json::from_str::<Action>(r#"{"kind":"kick","id":3,"username":"../me"}"#).unwrap().request().is_err());
    }

    #[tokio::test]
    async fn reads_the_inbox_of_old_and_new_servers_and_a_channel_page() {
        let srv = start(|r: &Req| match (r.method.as_str(), r.path.as_str()) {
            ("GET", "/v1/messages/unread") => Resp::json(json!({"unread": []})),
            ("GET", "/v1/channels/5/messages?after=0") => Resp::json(json!({"files": true, "typing": ["bo_"], "reactions": [], "messages": [
                {"id": 1, "from": "alex", "mine": false, "kind": "text", "createdAt": 5, "text": "hola"}
            ]})),
            _ => Resp { status: 404, body: br#"{"error":{"code":"channel_gone","message":"gone"}}"#.to_vec(), headers: vec![] },
        })
        .await;
        let http = crate::yggdrasil::http_client().unwrap();
        let a = Account { api_root: format!("{}/yggdrasil/", srv.base), name: "Steve".into(), uuid: "710d7094d857474cb966a12fd9f760e0".into(), access_token: "TOKEN".into(), client_token: "C".into() };
        assert_eq!(inbox(&http, &a).await.unwrap(), Inbox::default());
        let p = page(&http, &a, 5, -3).await.unwrap();
        assert_eq!((p.messages[0].from.as_str(), p.messages[0].message.text.as_deref(), p.typing.len()), ("alex", Some("hola"), 1));
        assert!(act(&http, &a, Action::Leave { id: 9 }).await.unwrap_err().is_auth("channel_gone"));
    }
}
