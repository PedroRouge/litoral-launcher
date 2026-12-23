//! Wire protocol: one JSON object per line. After an `accept` line (and its answer) the connection carries raw bytes.
//!
//! Control connection (host -> relay): `hello`, then the relay answers `ready` and sends `ping` / `visitor`.
//! Visitor connection (host -> relay): `accept` with the id of a `visitor` message, then raw bytes both ways.

use std::io;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt};

pub const MAX_LINE: usize = 2048;
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientMsg {
    Hello { ticket: String, want_port: Option<u16> },
    Accept { id: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServerMsg {
    Ready { port: u16, host: String },
    Ping,
    Visitor { id: String },
    Error { code: String, message: String },
}

pub fn to_line<T: Serialize>(m: &T) -> Vec<u8> {
    let mut v = serde_json::to_vec(m).unwrap_or_default();
    v.push(b'\n');
    v
}

/// Reads one line without buffering past it, so raw proxied bytes that follow are never swallowed.
pub async fn read_line<R: AsyncRead + Unpin>(r: &mut R) -> io::Result<String> {
    let mut out = Vec::with_capacity(128);
    loop {
        let b = r.read_u8().await?;
        if b == b'\n' {
            break;
        }
        if out.len() >= MAX_LINE {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "line too long"));
        }
        out.push(b);
    }
    String::from_utf8(out).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "not utf-8"))
}

pub async fn read_msg<T: for<'de> Deserialize<'de>, R: AsyncRead + Unpin>(r: &mut R) -> io::Result<T> {
    let line = tokio::time::timeout(HANDSHAKE_TIMEOUT, read_line(r))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "handshake timed out"))??;
    serde_json::from_str(&line).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))
}

pub fn random_id() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::getrandom(&mut b);
    hex::encode(b)
}

pub fn random_u32() -> u32 {
    let mut b = [0u8; 4];
    let _ = getrandom::getrandom(&mut b);
    u32::from_le_bytes(b)
}
