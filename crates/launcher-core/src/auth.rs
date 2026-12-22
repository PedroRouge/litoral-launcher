use async_trait::async_trait;
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

#[derive(Clone, Serialize, Deserialize)]
pub struct Session {
    pub username: String,
    pub uuid: String,
    pub access_token: String,
    pub user_type: String,
    /// Set for Litoral accounts: the game is started with authlib-injector so it signs in
    /// against our Yggdrasil server (and shows skins). `None` for offline accounts.
    pub authlib: Option<AuthlibLaunch>,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Session").field("username", &self.username).field("uuid", &self.uuid).field("access_token", &"<hidden>").field("user_type", &self.user_type).field("authlib", &self.authlib.as_ref().map(|a| &a.api_root)).finish()
    }
}

/// Everything `launch_game` needs to attach authlib-injector.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthlibLaunch {
    pub jar: std::path::PathBuf,
    /// Yggdrasil API root, with a trailing slash.
    pub api_root: String,
    /// Base64 of the server metadata, so the game does not have to fetch it while starting.
    pub prefetched: String,
}

impl AuthlibLaunch {
    /// JVM arguments that attach the agent. Must come before the main class.
    pub fn jvm_args(&self) -> Vec<String> {
        vec![
            format!("-javaagent:{}={}", self.jar.display(), self.api_root),
            format!("-Dauthlibinjector.yggdrasil.prefetched={}", self.prefetched),
        ]
    }
}

/// Design note (future): Microsoft (OAuth device code -> XBL -> XSTS -> Minecraft services)
/// and Ely.by (Yggdrasil-style) plug in as further `AuthProvider` implementations
/// that return a `Session` with a real `access_token`; the launch pipeline only
/// consumes `Session`, so no other module changes.
#[async_trait]
pub trait AuthProvider: Send + Sync {
    async fn authenticate(&self) -> Result<Session>;
}

/// Offline accounts: deterministic UUID v3 of `OfflinePlayer:<name>`, as vanilla servers do.
#[derive(Debug, Clone)]
pub struct OfflineAuth {
    username: String,
}

impl OfflineAuth {
    pub fn new(username: impl Into<String>) -> Result<Self> {
        let username = username.into();
        let ok = (1..=16).contains(&username.len())
            && username.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if !ok {
            return Err(Error::Invalid(
                "username must be 1-16 chars of A-Z a-z 0-9 _".into(),
            ));
        }
        Ok(Self { username })
    }
}

#[async_trait]
impl AuthProvider for OfflineAuth {
    async fn authenticate(&self) -> Result<Session> {
        Ok(Session {
            uuid: offline_uuid(&self.username),
            username: self.username.clone(),
            access_token: "0".into(),
            user_type: "legacy".into(),
            authlib: None,
        })
    }
}

pub fn offline_uuid(name: &str) -> String {
    let mut hash: [u8; 16] = Md5::digest(format!("OfflinePlayer:{name}").as_bytes()).into();
    hash[6] = (hash[6] & 0x0f) | 0x30; // version 3
    hash[8] = (hash[8] & 0x3f) | 0x80; // IETF variant
    let h = hex::encode(hash);
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_offline_uuid() {
        assert_eq!(offline_uuid("Notch"), "b50ad385-829d-3141-a216-7e7d7539ba7f");
    }

    #[test]
    fn validates_names() {
        assert!(OfflineAuth::new("Pedvisuals__").is_ok());
        assert!(OfflineAuth::new("").is_err());
        assert!(OfflineAuth::new("has space").is_err());
        assert!(OfflineAuth::new("waytoolongusername1").is_err());
    }
}
