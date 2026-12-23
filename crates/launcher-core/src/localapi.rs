//! A tiny HTTP server that listens on this computer only. The Litoral Invites mod running inside the
//! game uses it to ask the launcher for friends, tunnels and invites, so the mod itself stays small and
//! the same for every loader and Minecraft version.
//!
//! Only the game the launcher started should be able to use it: every request needs the per-run secret
//! (passed to that game as a system property), the `Host` must be the loopback address (blocks DNS
//! rebinding) and requests that carry an `Origin` (anything coming from a web page) are refused.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio::task::JoinHandle;

use crate::error::{Error, Result};

const MAX_HEAD: usize = 8 * 1024;
const MAX_BODY: usize = 16 * 1024;
const MAX_CONNECTIONS: usize = 16;
const IO_TIMEOUT: Duration = Duration::from_secs(10);

pub struct ApiRequest {
    pub method: String,
    pub path: String,
    pub body: Value,
}

pub struct ApiResponse {
    pub status: u16,
    pub body: Value,
}

impl ApiResponse {
    pub fn ok(body: Value) -> Self {
        Self { status: 200, body }
    }
    pub fn error(status: u16, code: &str, message: &str) -> Self {
        Self { status, body: json!({ "error": code, "message": message }) }
    }
}

pub type Handler = Arc<dyn Fn(ApiRequest) -> Pin<Box<dyn Future<Output = ApiResponse> + Send>> + Send + Sync>;

pub struct LocalApi {
    pub port: u16,
    pub token: String,
    task: JoinHandle<()>,
}

impl LocalApi {
    /// The JVM arguments that let a game started by this launcher find the server.
    pub fn jvm_args(&self) -> Vec<String> {
        vec![format!("-Dlitoral.api=http://127.0.0.1:{}", self.port), format!("-Dlitoral.token={}", self.token)]
    }
}

impl Drop for LocalApi {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub async fn start(handler: Handler) -> Result<LocalApi> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let mut raw = [0u8; 16];
    getrandom::getrandom(&mut raw).map_err(|e| Error::Invalid(format!("no randomness: {e}")))?;
    let token = hex::encode(raw);
    let gate = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let t2 = token.clone();
    let task = tokio::spawn(async move {
        loop {
            let Ok((sock, _)) = listener.accept().await else { break };
            let Ok(permit) = gate.clone().try_acquire_owned() else { continue };
            let handler = handler.clone();
            let token = t2.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let _ = tokio::time::timeout(Duration::from_secs(150), serve(sock, port, &token, handler)).await;
            });
        }
    });
    Ok(LocalApi { port, token, task })
}

async fn write(sock: &mut TcpStream, status: u16, body: &Value) {
    let text = body.to_string();
    let head = format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n", text.len());
    let _ = sock.write_all(head.as_bytes()).await;
    let _ = sock.write_all(text.as_bytes()).await;
    let _ = sock.shutdown().await;
}

async fn serve(mut sock: TcpStream, port: u16, token: &str, handler: Handler) {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 2048];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if buf.len() > MAX_HEAD {
            return write(&mut sock, 431, &json!({ "error": "too_large" })).await;
        }
        match tokio::time::timeout(IO_TIMEOUT, sock.read(&mut tmp)).await {
            Ok(Ok(n)) if n > 0 => buf.extend_from_slice(&tmp[..n]),
            _ => return,
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.lines();
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let (method, path) = (first.next().unwrap_or("").to_string(), first.next().unwrap_or("").to_string());
    let header = |name: &str| -> Option<String> {
        head.lines().skip(1).filter_map(|l| l.split_once(':')).find(|(k, _)| k.trim().eq_ignore_ascii_case(name)).map(|(_, v)| v.trim().to_string())
    };
    if header("origin").is_some() || header("host").as_deref() != Some(format!("127.0.0.1:{port}").as_str()) {
        return write(&mut sock, 403, &json!({ "error": "forbidden" })).await;
    }
    if !header("x-litoral-token").is_some_and(|t| same(&t, token)) {
        return write(&mut sock, 401, &json!({ "error": "unauthorized" })).await;
    }
    let len: usize = header("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
    if len > MAX_BODY {
        return write(&mut sock, 413, &json!({ "error": "too_large" })).await;
    }
    let mut body = buf[head_end..].to_vec();
    while body.len() < len {
        match tokio::time::timeout(IO_TIMEOUT, sock.read(&mut tmp)).await {
            Ok(Ok(n)) if n > 0 => body.extend_from_slice(&tmp[..n]),
            _ => return,
        }
    }
    body.truncate(len);
    let parsed = if body.is_empty() { Value::Null } else { serde_json::from_slice(&body).unwrap_or(Value::Null) };
    let resp = handler(ApiRequest { method, path, body: parsed }).await;
    write(&mut sock, resp.status, &resp.body).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn raw(port: u16, request: &str) -> String {
        let mut s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out).await;
        out
    }

    #[tokio::test]
    async fn only_the_game_with_the_secret_gets_answers() {
        let handler: Handler = Arc::new(|r: ApiRequest| {
            Box::pin(async move {
                if r.path == "/v1/echo" {
                    ApiResponse::ok(json!({ "got": r.body, "method": r.method }))
                } else {
                    ApiResponse::error(404, "not_found", "no such route")
                }
            })
        });
        let api = start(handler).await.unwrap();
        let (p, t) = (api.port, api.token.clone());
        let host = format!("Host: 127.0.0.1:{p}\r\n");

        // no secret, wrong secret
        assert!(raw(p, &format!("GET /v1/echo HTTP/1.1\r\n{host}\r\n")).await.starts_with("HTTP/1.1 401"));
        assert!(raw(p, &format!("GET /v1/echo HTTP/1.1\r\n{host}x-litoral-token: nope\r\n\r\n")).await.starts_with("HTTP/1.1 401"));
        // a web page cannot use it, and neither can a rebound hostname
        assert!(raw(p, &format!("GET /v1/echo HTTP/1.1\r\n{host}Origin: https://evil.example\r\nx-litoral-token: {t}\r\n\r\n")).await.starts_with("HTTP/1.1 403"));
        assert!(raw(p, &format!("GET /v1/echo HTTP/1.1\r\nHost: evil.example:{p}\r\nx-litoral-token: {t}\r\n\r\n")).await.starts_with("HTTP/1.1 403"));
        // oversized bodies are refused before they are read
        assert!(raw(p, &format!("POST /v1/echo HTTP/1.1\r\n{host}x-litoral-token: {t}\r\nContent-Length: 999999\r\n\r\n")).await.starts_with("HTTP/1.1 413"));

        let body = r#"{"a":1}"#;
        let ok = raw(p, &format!("POST /v1/echo HTTP/1.1\r\n{host}x-litoral-token: {t}\r\nContent-Length: {}\r\n\r\n{body}", body.len())).await;
        assert!(ok.starts_with("HTTP/1.1 200") && ok.contains(r#""got":{"a":1}"#) && ok.contains(r#""method":"POST""#), "{ok}");
        assert!(raw(p, &format!("GET /v1/nope HTTP/1.1\r\n{host}x-litoral-token: {t}\r\n\r\n")).await.starts_with("HTTP/1.1 404"));
        assert_eq!(api.jvm_args()[0], format!("-Dlitoral.api=http://127.0.0.1:{p}"));
    }
}
