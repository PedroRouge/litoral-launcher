//! Voice call signalling on the Litoral account server (`/v1/calls`). The audio never passes through here:
//! it goes directly between the players over WebRTC, which lives in the window.

use std::time::Duration;

use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{Error, Result};
use crate::friends::{call, name_ok};
use crate::yggdrasil::Account;

/// The server refuses a longer session description.
pub const MAX_SDP: usize = 12_000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallMember {
    pub username: String,
    /// `ringing` or `joined`.
    pub state: String,
    /// Changes when someone leaves and comes back, so their old connection is rebuilt.
    pub joined_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Call {
    pub id: i64,
    /// `ringing` (incoming) or `joined`.
    pub state: String,
    pub from: String,
    pub members: Vec<CallMember>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CallSignal {
    pub id: i64,
    pub from: String,
    /// `offer` or `answer`.
    pub kind: String,
    pub sdp: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CallPoll {
    pub call: Option<Call>,
    #[serde(default)]
    pub signals: Vec<CallSignal>,
}

/// My call, if any, and the signals sent to me after `after`. Not retried: the next poll is the retry.
pub async fn poll(http: &Client, account: &Account, after: i64) -> Result<CallPoll> {
    let v = call(http, account, Method::GET, &format!("/v1/calls?after={}", after.max(0)), None).await?;
    serde_json::from_value(v).map_err(|_| Error::auth("auth_server", "the server sent an invalid call state"))
}

/// Accept, leave and signal have the same end state when repeated, so a network failure is retried.
async fn post(http: &Client, account: &Account, path: &str, body: Value) -> Result<Value> {
    let mut wait = Duration::from_millis(500);
    for _ in 0..2 {
        match call(http, account, Method::POST, path, Some(body.clone())).await {
            Err(e) if e.is_auth("auth_server") => tokio::time::sleep(wait).await,
            other => return other,
        }
        wait *= 2;
    }
    call(http, account, Method::POST, path, Some(body)).await
}

/// Calls a friend, or adds them to the current call. Returns the call's id.
pub async fn start(http: &Client, account: &Account, username: &str) -> Result<i64> {
    let body = json!({ "username": name_ok(username)? });
    let v = call(http, account, Method::POST, "/v1/calls", Some(body)).await?;
    v["id"].as_i64().ok_or_else(|| Error::auth("auth_server", "the server sent no call"))
}

pub async fn accept(http: &Client, account: &Account, id: i64) -> Result<()> {
    post(http, account, "/v1/calls/accept", json!({ "id": id })).await.map(|_| ())
}

pub async fn leave(http: &Client, account: &Account, id: i64) -> Result<()> {
    post(http, account, "/v1/calls/leave", json!({ "id": id })).await.map(|_| ())
}

pub async fn signal(http: &Client, account: &Account, id: i64, to: &str, kind: &str, sdp: &str) -> Result<()> {
    if !matches!(kind, "offer" | "answer") || sdp.len() > MAX_SDP {
        return Err(Error::auth("bad_signal", "that is not a valid call signal"));
    }
    post(http, account, "/v1/calls/signal", json!({ "id": id, "to": name_ok(to)?, "kind": kind, "sdp": sdp })).await.map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{start as serve, Req, Resp};

    fn acct(base: &str) -> Account {
        Account { api_root: format!("{base}/yggdrasil/"), name: "Steve".into(), uuid: "710d7094d857474cb966a12fd9f760e0".into(), access_token: "TOKEN".into(), client_token: "C".into() }
    }

    #[tokio::test]
    async fn calls_are_signalled_with_the_game_token() {
        let srv = serve(|r: &Req| {
            assert_eq!(r.header("authorization"), Some("Bearer TOKEN"));
            match (r.method.as_str(), r.path.as_str()) {
                ("GET", "/v1/calls?after=0") => Resp::json(json!({"call": null, "signals": []})),
                ("GET", "/v1/calls?after=3") => Resp::json(json!({
                    "call": {"id": 7, "state": "ringing", "from": "alex", "members": [{"username": "alex", "state": "joined", "joinedAt": 5}]},
                    "signals": [{"id": 4, "from": "alex", "kind": "offer", "sdp": "v=0"}]})),
                ("POST", "/v1/calls") => Resp { status: 201, body: br#"{"id":7}"#.to_vec(), headers: vec![] },
                ("POST", "/v1/calls/accept") | ("POST", "/v1/calls/leave") => Resp::json(json!({"ok": true})),
                ("POST", "/v1/calls/signal") => {
                    assert_eq!((r.json()["id"].as_i64(), r.json()["kind"].as_str().map(str::to_string)), (Some(7), Some("answer".into())));
                    Resp { status: 404, body: br#"{"error":{"code":"call_ended","message":"over"}}"#.to_vec(), headers: vec![] }
                }
                other => panic!("unexpected {other:?}"),
            }
        })
        .await;
        let http = crate::yggdrasil::http_client().unwrap();
        let a = acct(&srv.base);
        assert!(poll(&http, &a, 0).await.unwrap().call.is_none());
        let got = poll(&http, &a, 3).await.unwrap();
        assert_eq!(got.call.unwrap().members[0].joined_at, 5);
        assert_eq!(got.signals[0].kind, "offer");
        assert_eq!(start(&http, &a, "alex").await.unwrap(), 7);
        accept(&http, &a, 7).await.unwrap();
        leave(&http, &a, 7).await.unwrap();
        assert!(signal(&http, &a, 7, "alex", "answer", "v=0").await.unwrap_err().is_auth("call_ended"));
        assert!(signal(&http, &a, 7, "alex", "candidate", "v=0").await.unwrap_err().is_auth("bad_signal"));
        assert!(start(&http, &a, "../x").await.is_err());
    }
}
