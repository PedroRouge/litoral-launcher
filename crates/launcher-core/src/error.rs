use std::path::PathBuf;

use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("http: {0}")]
    Http(#[from] reqwest::Error),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("zip: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("hash mismatch for {path}: expected {expected}, got {actual}")]
    HashMismatch {
        path: PathBuf,
        expected: String,
        actual: String,
    },
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid: {0}")]
    Invalid(String),
    #[error("java: {0}")]
    Java(String),
    /// A folder that something still holds open. Starts with `folder_in_use: `.
    #[error("{0}")]
    Busy(String),
    /// The player cancelled the install.
    #[error("cancelled: the download was cancelled")]
    Cancelled,
    #[error("unsupported: {0}")]
    Unsupported(String),
    #[error("task: {0}")]
    Task(String),
    /// Failures bringing an instance from another launcher: stable code (`import_no_space`, ...) then `: detail`.
    #[error("{0}")]
    Import(String),
    /// CurseForge failures. The text starts with a stable machine code
    /// (`curseforge_key_missing`, `curseforge_key_invalid`, ...) followed by `: detail`.
    #[error("{0}")]
    Cf(String),
    /// Litoral account failures. Starts with a stable code (`auth_bad_credentials`,
    /// `auth_session_expired`, `auth_rate_limited`, `auth_server`) followed by `: detail`.
    #[error("{0}")]
    Auth(String),
    /// Tunnel (playit.gg) failures: stable code (`tunnel_not_linked`, `tunnel_timeout`, ...) then `: detail`.
    #[error("{0}")]
    Tunnel(String),
    /// Rust client failures: stable code (`rust_hash_mismatch`, `rust_unsupported_platform`, ...) then `: detail`.
    #[error("{0}")]
    Rust(String),
}

impl Error {
    pub fn cf(code: &str, detail: impl std::fmt::Display) -> Self {
        Error::Cf(format!("{code}: {detail}"))
    }

    pub fn import(code: &str, detail: impl std::fmt::Display) -> Self {
        Error::Import(format!("{code}: {detail}"))
    }

    pub fn auth(code: &str, detail: impl std::fmt::Display) -> Self {
        Error::Auth(format!("{code}: {detail}"))
    }

    pub fn tunnel(code: &str, detail: impl std::fmt::Display) -> Self {
        Error::Tunnel(format!("{code}: {detail}"))
    }

    pub fn rust(code: &str, detail: impl std::fmt::Display) -> Self {
        Error::Rust(format!("{code}: {detail}"))
    }

    /// True for a `Rust` error with the given machine code.
    pub fn is_rust(&self, code: &str) -> bool {
        matches!(self, Error::Rust(s) if s.split(':').next() == Some(code))
    }

    /// True for a `Tunnel` error with the given machine code.
    pub fn is_tunnel(&self, code: &str) -> bool {
        matches!(self, Error::Tunnel(s) if s.split(':').next() == Some(code))
    }

    /// True for an `Auth` error with the given machine code.
    pub fn is_auth(&self, code: &str) -> bool {
        matches!(self, Error::Auth(s) if s.split(':').next() == Some(code))
    }

    /// True for a `Cf` error with the given machine code.
    pub fn is_cf(&self, code: &str) -> bool {
        matches!(self, Error::Cf(s) if s.split(':').next() == Some(code))
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// Errors cross the IPC boundary (Tauri) as plain strings.
impl Serialize for Error {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}
