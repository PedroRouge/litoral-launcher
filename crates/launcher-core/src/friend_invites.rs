//! "Invite with a link" (`/v1/friend-invites`): single-use codes that make two players friends.
//! Whatever arrives from a `litoral://` link or a paste box is untrusted: only the code is kept, and
//! it is only ever sent to the account server the player is signed in to.

use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{Error, Result};
use crate::friend_skins;
use crate::friends::{call, site};
use crate::yggdrasil::Account;

const CODE_LEN: usize = 16;
/// Longest text worth looking at: a full web link with a dashed code is well under this.
const MAX_INPUT: usize = 256;
const SCHEME: &str = "litoral://invite/";

/// The 16 symbols of a code, in upper case and without dashes or spaces.
fn clean_code(raw: &str) -> Option<String> {
    let code: String = raw.chars().filter(|c| *c != '-' && !c.is_whitespace()).map(|c| c.to_ascii_uppercase()).collect();
    let valid = code.len() == CODE_LEN && code.chars().all(|c| matches!(c, 'A'..='H' | 'J'..='N' | 'P'..='Z' | '2'..='9'));
    valid.then_some(code)
}

/// `litoral://invite/<code>`, the only thing the registered protocol accepts.
pub fn code_from_link(arg: &str) -> Option<String> {
    if arg.len() > MAX_INPUT || !arg.get(..SCHEME.len())?.eq_ignore_ascii_case(SCHEME) {
        return None;
    }
    clean_code(arg[SCHEME.len()..].strip_suffix('/').unwrap_or(&arg[SCHEME.len()..]))
}

/// What a player pastes: the code, an `…/i/<code>` web link or a `litoral://` link.
/// The host of a pasted link is ignored.
pub fn code_from_text(text: &str) -> Option<String> {
    let text = text.trim();
    if text.len() > MAX_INPUT {
        return None;
    }
    if let Some(code) = code_from_link(text) {
        return Some(code);
    }
    let lower = text.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") {
        let path = text.split(['?', '#']).next()?;
        let path = path.strip_suffix('/').unwrap_or(path);
        let (before, code) = path.rsplit_once('/')?;
        return before.ends_with("/i").then(|| clean_code(code)).flatten();
    }
    clean_code(text)
}

fn need_code(text: &str) -> Result<String> {
    code_from_text(text).ok_or_else(|| Error::auth("invite_invalid", "that is not an invitation code"))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewInvite {
    pub id: i64,
    pub code: String,
    pub url: String,
    pub link: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SentInvite {
    pub id: i64,
    pub created_at: i64,
    pub expires_at: i64,
    #[serde(default)]
    pub used_at: Option<i64>,
    #[serde(default)]
    pub used_by: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Inviter {
    pub username: String,
    /// The server sends a `/textures/<hash>` path; [`lookup`] turns it into a `data:` URL for the UI.
    #[serde(default, rename(serialize = "skin", deserialize = "skinUrl"))]
    pub skin: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InviteInfo {
    pub inviter: Inviter,
    pub hosting: bool,
    /// `anonymous`, `self`, `friends` or `none`.
    pub relation: String,
    pub used: bool,
    pub expires_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Redeemed {
    pub status: String,
    pub username: String,
    #[serde(default)]
    pub already: bool,
}

fn parse<T: serde::de::DeserializeOwned>(v: Value) -> Result<T> {
    serde_json::from_value(v).map_err(|_| Error::auth("auth_server", "the server sent an invalid invitation"))
}

pub async fn create(http: &Client, account: &Account, days: Option<u32>) -> Result<NewInvite> {
    let body = match days {
        Some(days) => json!({ "days": days }),
        None => json!({}),
    };
    parse(call(http, account, Method::POST, "/v1/friend-invites", Some(body)).await?)
}

pub async fn list(http: &Client, account: &Account) -> Result<Vec<SentInvite>> {
    let mut v = call(http, account, Method::GET, "/v1/friend-invites", None).await?;
    parse(v["invites"].take())
}

pub async fn revoke(http: &Client, account: &Account, id: i64) -> Result<()> {
    call(http, account, Method::DELETE, &format!("/v1/friend-invites/{id}"), None).await.map(|_| ())
}

pub async fn lookup(http: &Client, account: &Account, text: &str) -> Result<InviteInfo> {
    let code = need_code(text)?;
    let mut info: InviteInfo = parse(call(http, account, Method::POST, "/v1/friend-invites/lookup", Some(json!({ "code": code }))).await?)?;
    let base = site(account)?;
    friend_skins::resolve(http, &base, vec![&mut info.inviter.skin]).await;
    Ok(info)
}

pub async fn redeem(http: &Client, account: &Account, text: &str) -> Result<Redeemed> {
    let code = need_code(text)?;
    parse(call(http, account, Method::POST, "/v1/friend-invites/redeem", Some(json!({ "code": code }))).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CODE: &str = "ABCDEFGH23456789";

    #[test]
    fn reads_codes_and_links() {
        for text in [
            "ABCDEFGH23456789",
            " abcd-efgh-2345-6789 ",
            "ABCD EFGH 2345 6789",
            "litoral://invite/ABCD-EFGH-2345-6789",
            "LITORAL://INVITE/abcdefgh23456789/",
            "https://example.org/i/ABCD-EFGH-2345-6789",
            "http://evil.test/i/abcdefgh23456789?x=1#y",
        ] {
            assert_eq!(code_from_text(text).as_deref(), Some(CODE), "{text}");
        }
    }

    #[test]
    fn refuses_everything_else() {
        for text in [
            "",
            "ABCD",
            "ABCDEFGH2345678O",
            "ABCDEFGH23456781",
            "litoral://join/ABCDEFGH23456789",
            "litoral://invite/ABCDEFGH23456789/../x",
            "https://example.org/ABCDEFGH23456789",
            "file:///i/ABCDEFGH23456789",
            "ñandú://invite/ABCDEFGH23456789",
        ] {
            assert_eq!(code_from_text(text), None, "{text}");
        }
        assert_eq!(code_from_link("ABCDEFGH23456789"), None);
        assert_eq!(code_from_link("https://example.org/i/ABCDEFGH23456789"), None);
        assert_eq!(code_from_link(&format!("litoral://invite/{}", "A".repeat(400))), None);
    }
}
