//! "Send log": a report of a failure that the player reads, approves and sends by hand.
//!
//! 1. [`LauncherCore::report_preview`] builds a draft in memory (10 minutes) with the data of the
//!    computer and the logs, all of it through the [`Redactor`], and returns the exact text.
//! 2. [`LauncherCore::report_send`] sends exactly that draft (the logs are not read again), and only
//!    with consent. If anything that looks like a secret is left, nothing is sent.
//! 3. The receipt (`code` + the key to erase it) is kept in `reports.json`; the key never reaches the
//!    interface.
//!
//! Nothing is ever sent by itself. The Worker contract is `POST <server>/v1/reports`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::instance;
use crate::redact::{holds_secret, Redactor};
use crate::rust_client::platform::{self, Session};
use crate::util::{now_ms, write_atomic};
use crate::{launch, LauncherCore};

/// The report server unless `LITORAL_REPORT_URL` says otherwise (https, or http on this computer).
pub const DEFAULT_SERVER: &str = "https://litoral-launcher-api.pedrorouge2022.workers.dev";
/// What the whole text of a report may weigh.
pub const MAX_BYTES: usize = 64 * 1024;
pub const MAX_COMMENT: usize = 500;
const DRAFT_TTL_MS: u64 = 10 * 60 * 1000;
const MAX_DRAFTS: usize = 8;
const LOG_LINES: usize = 400;
const CRASH_LINES: usize = 200;
const MAX_RECEIPTS: usize = 50;
const DEFAULT_RETENTION_DAYS: u32 = 30;

/// Error codes (`Error::Rust`, so they travel as `code: detail`).
fn err(code: &str, detail: impl std::fmt::Display) -> Error {
    Error::rust(code, detail)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ReportScope {
    Instance { id: String },
    Launcher,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewArgs {
    pub reason: Option<String>,
    pub exit_code: Option<i32>,
    /// "es" or "en" (the language of the player); anything else is "es".
    pub lang: Option<String>,
    /// Lines of the console of the launcher and the game, as the window shows them.
    #[serde(default)]
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportSystem {
    pub launcher_version: String,
    pub os: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_version: Option<String>,
    pub arch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub distro: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<Session>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pkg: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu: Option<String>,
    pub lang: String,
    /// `rust`, `java` or `launcher`.
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mc_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_tag: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Label {
    pub es: String,
    pub en: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportSection {
    pub name: String,
    pub label: Label,
    pub lines: usize,
    pub bytes: usize,
    pub text: String,
    pub included: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportPreview {
    pub draft_id: String,
    pub expires_at: u64,
    pub system: ReportSystem,
    pub sections: Vec<ReportSection>,
    pub total_bytes: usize,
    pub max_bytes: usize,
    pub redactions: usize,
}

/// What the interface may know of a report already sent. The key to erase it stays on disk.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReportReceipt {
    pub code: String,
    pub retention_days: u32,
    pub sent_at: u64,
    /// The key to erase it is there.
    pub can_erase: bool,
}

#[derive(Debug, Clone)]
struct Draft {
    system: ReportSystem,
    sections: Vec<(String, String)>,
    expires_at: u64,
}

/// Drafts in memory. Time is a parameter so the 10 minutes can be tested.
#[derive(Default)]
struct DraftStore {
    map: Mutex<HashMap<String, Draft>>,
}

impl DraftStore {
    fn put(&self, now: u64, id: String, draft: Draft) {
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, d| d.expires_at > now);
        while map.len() >= MAX_DRAFTS {
            let Some(oldest) = map.iter().min_by_key(|(_, d)| d.expires_at).map(|(k, _)| k.clone()) else { break };
            map.remove(&oldest);
        }
        map.insert(id, draft);
    }

    fn get(&self, now: u64, id: &str) -> Option<Draft> {
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, d| d.expires_at > now);
        map.get(id).cloned()
    }

    /// Takes a live draft out of the store: a second send of the same draft finds nothing.
    fn take(&self, now: u64, id: &str) -> Option<Draft> {
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, d| d.expires_at > now);
        map.remove(id)
    }
}

static DRAFTS: LazyLock<DraftStore> = LazyLock::new(DraftStore::default);

fn random_id() -> String {
    let mut b = [0u8; 16];
    // Without a source of randomness the id is the clock: still not guessable by anything remote.
    if getrandom::getrandom(&mut b).is_err() {
        b = (u128::from(now_ms()) * 0x9E37_79B9_7F4A_7C15).to_le_bytes();
    }
    hex::encode(b)
}

// ------------------------------------------------------------------ text

/// The last `max` lines, and then the last bytes that fit `budget` (cut at a line, so the end of the log stays).
fn tail_text(text: &str, max_lines: usize, budget: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let kept = &lines[lines.len().saturating_sub(max_lines)..];
    // One pass from the end: how many of the last lines fit the budget (each counts its line break).
    let mut size = 0usize;
    let mut from = kept.len();
    while from > 0 && size + kept[from - 1].len() < budget {
        from -= 1;
        size += kept[from].len() + 1;
    }
    kept[from..].join("\n")
}

fn head_text(text: &str, max_lines: usize, budget: usize) -> String {
    let mut out = String::new();
    for l in text.lines().take(max_lines) {
        if out.len() + l.len() + 1 > budget {
            break;
        }
        out.push_str(l);
        out.push('\n');
    }
    out.trim_end().to_string()
}

fn count_lines(t: &str) -> usize {
    t.lines().count()
}

const PLACEHOLDERS: &[&str] = &["<secret>", "<email>", "<id>", "<hex>", "<address>", "<ip>", "<user>", "<name>", "<chat message removed>"];

fn count_redactions(text: &str) -> usize {
    PLACEHOLDERS.iter().map(|p| text.matches(p).count()).sum()
}

fn label(name: &str) -> Label {
    let (es, en) = match name {
        "system" => ("Datos del equipo", "System"),
        "launcher_log" => ("Registro del launcher", "Launcher log"),
        "game_log" => ("Registro del juego", "Game log"),
        _ => ("Informe de fallo", "Crash report"),
    };
    Label { es: es.into(), en: en.into() }
}

/// First line of a log that tells which graphics adapter the client picked (best effort).
fn gpu_from_log(log: &str) -> Option<String> {
    log.lines()
        .find(|l| {
            let l = l.to_ascii_lowercase();
            l.contains("adapter") || l.contains("device name") || l.contains("gpu:") || l.contains("physical device")
        })
        .map(|l| l.trim().chars().take(200).collect())
}

/// `deviceName`, `driverName` and the API version out of `vulkaninfo --summary`.
fn parse_vulkaninfo(text: &str) -> Option<String> {
    let value = |key: &str| {
        text.lines().find_map(|l| {
            let (k, v) = l.split_once('=')?;
            (k.trim() == key).then(|| v.trim().to_string())
        })
    };
    let name = value("deviceName")?;
    let mut out = name;
    if let Some(d) = value("driverName") {
        out.push_str(&format!(" (driver {d}"));
        match value("apiVersion") {
            Some(v) => out.push_str(&format!(", Vulkan {v})")),
            None => out.push(')'),
        }
    }
    Some(out.chars().take(200).collect())
}

async fn vulkaninfo() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let mut cmd = tokio::process::Command::new("vulkaninfo");
    cmd.arg("--summary").stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true);
    let out = tokio::time::timeout(Duration::from_secs(5), cmd.output()).await.ok()?.ok()?;
    parse_vulkaninfo(&String::from_utf8_lossy(&out.stdout))
}

/// How the launcher was installed, as far as it can be told.
fn package_kind(appimage: bool, exe: &str, debian: bool, redhat: bool, debug: bool) -> &'static str {
    if debug {
        "dev"
    } else if cfg!(windows) {
        "exe"
    } else if appimage {
        "appimage"
    } else if exe.starts_with("/usr/") && debian {
        "deb"
    } else if exe.starts_with("/usr/") && redhat {
        "rpm"
    } else {
        "dev"
    }
}

fn current_pkg() -> String {
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    package_kind(
        std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty()),
        &exe,
        Path::new("/etc/debian_version").exists(),
        Path::new("/etc/redhat-release").exists() || Path::new("/etc/fedora-release").exists(),
        cfg!(debug_assertions),
    )
    .to_string()
}

/// The text of the `system` section: everything in `ReportSystem` and what the instance is, without its name or path.
fn system_text(s: &ReportSystem, instance_lines: &[String], ram_mb: u64, cpu_threads: usize) -> String {
    let mut l = vec![format!("Launcher: {}", s.launcher_version), format!("OS: {} {}", s.os, s.os_version.clone().unwrap_or_default()).trim().to_string()];
    l.push(format!("Architecture: {}", s.arch));
    if let Some(d) = &s.distro {
        l.push(format!("Distribution: {d}"));
    }
    if let Some(x) = s.session {
        l.push(format!("Session: {}", x.as_str()));
    }
    if let Some(p) = &s.pkg {
        l.push(format!("Package: {p}"));
    }
    l.push(format!("RAM: {ram_mb} MB, {cpu_threads} threads"));
    if let Some(g) = &s.gpu {
        l.push(format!("GPU: {g}"));
    }
    l.push(format!("Language: {}", s.lang));
    l.push(format!("Kind: {}", s.kind));
    if let Some(r) = &s.reason {
        l.push(format!("Reason: {r}"));
    }
    if let Some(c) = s.exit_code {
        l.push(format!("Exit code: {c}"));
    }
    l.extend(instance_lines.iter().cloned());
    l.join("\n")
}

// ------------------------------------------------------------------ the draft

/// What was gathered, before it is cleaned.
struct Gathered {
    system: ReportSystem,
    instance_lines: Vec<String>,
    launcher_log: String,
    game_log: String,
    crash: String,
    /// Names to remove wherever they appear: account, instance.
    names: Vec<String>,
}

fn assemble(g: Gathered, now: u64) -> (String, Draft, ReportPreview) {
    let mut redactor = Redactor::from_env(g.names.clone());
    // The extra names the computer knows.
    let host = sysinfo::System::host_name().into_iter().chain(["HOSTNAME", "LOGNAME"].into_iter().filter_map(|k| std::env::var(k).ok()));
    for n in host {
        redactor.add_name(&n);
    }
    for t in [&g.launcher_log, &g.game_log, &g.crash] {
        redactor.learn(t);
    }
    let sys = {
        use sysinfo::System;
        let mut s = System::new();
        s.refresh_cpu_all();
        (crate::system::total_ram_mb(), s.cpus().len())
    };
    let mut raw = vec![("system".to_string(), system_text(&g.system, &g.instance_lines, sys.0, sys.1))];
    raw.push(("launcher_log".into(), tail_text(&g.launcher_log, LOG_LINES, MAX_BYTES / 4)));
    raw.push(("game_log".into(), tail_text(&g.game_log, LOG_LINES, MAX_BYTES)));
    raw.push(("crash".into(), head_text(&g.crash, CRASH_LINES, MAX_BYTES / 4)));

    let mut sections: Vec<(String, String)> =
        raw.into_iter().map(|(n, t)| (n, redactor.text(&t))).filter(|(n, t)| n == "system" || !t.trim().is_empty()).collect();
    // The whole thing fits: the longest log gives up its beginning first; the system section never shrinks.
    loop {
        let total: usize = sections.iter().map(|s| s.1.len()).sum();
        if total <= MAX_BYTES {
            break;
        }
        let over = total - MAX_BYTES;
        let Some(i) = sections.iter().enumerate().filter(|(_, s)| s.0 != "system").max_by_key(|(_, s)| s.1.len()).map(|(i, _)| i) else { break };
        if sections[i].1.is_empty() {
            break;
        }
        let keep = sections[i].1.len().saturating_sub(over + 64);
        sections[i].1 = tail_text(&sections[i].1, usize::MAX, keep);
    }
    let redactions = sections.iter().map(|s| count_redactions(&s.1)).sum();
    let total_bytes = sections.iter().map(|s| s.1.len()).sum();
    let draft_id = random_id();
    let view: Vec<ReportSection> = sections
        .iter()
        .map(|(n, t)| ReportSection { name: n.clone(), label: label(n), lines: count_lines(t), bytes: t.len(), text: t.clone(), included: true })
        .collect();
    let draft = Draft { system: g.system.clone(), sections, expires_at: now + DRAFT_TTL_MS };
    let preview = ReportPreview {
        draft_id: draft_id.clone(),
        expires_at: draft.expires_at,
        system: g.system,
        sections: view,
        total_bytes,
        max_bytes: MAX_BYTES,
        redactions,
    };
    (draft_id, draft, preview)
}

// ------------------------------------------------------------------ the text that is sent

fn pick(draft: &Draft, include: &[String]) -> Result<Vec<(String, String)>> {
    for n in include {
        if !draft.sections.iter().any(|s| &s.0 == n) {
            return Err(err("report_draft_expired", format!("the draft has no section {n}")));
        }
    }
    // The data of the computer always goes: it is what makes a report readable.
    Ok(draft.sections.iter().filter(|s| s.0 == "system" || include.contains(&s.0)).cloned().collect())
}

fn full_text(sections: &[(String, String)], comment: &str) -> String {
    let mut out = String::new();
    for (name, text) in sections {
        out.push_str(&format!("=== {name} ===\n{text}\n\n"));
    }
    if !comment.is_empty() {
        out.push_str(&format!("=== comment ===\n{comment}\n"));
    }
    out
}

/// The comment as it is sent: cleaned and short.
fn clean_comment(raw: Option<&str>) -> Result<String> {
    let raw = raw.unwrap_or_default().trim();
    if raw.chars().count() > MAX_COMMENT {
        return Err(err("report_too_large", format!("the comment is longer than {MAX_COMMENT} characters")));
    }
    Ok(Redactor::from_env([]).text(raw))
}

// ------------------------------------------------------------------ the receipts

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Stored {
    code: String,
    sent_at: u64,
    #[serde(default)]
    erase_key: String,
    #[serde(default)]
    retention_days: u32,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Receipts {
    #[serde(default)]
    reports: Vec<Stored>,
}

static RECEIPTS_LOCK: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(|| tokio::sync::Mutex::new(()));

fn receipts_path(root: &Path) -> std::path::PathBuf {
    root.join("reports.json")
}

async fn read_receipts(root: &Path) -> Receipts {
    match tokio::fs::read(receipts_path(root)).await {
        Ok(b) => serde_json::from_slice(&b).unwrap_or_default(),
        Err(_) => Receipts::default(),
    }
}

async fn write_receipts(root: &Path, r: &Receipts) -> Result<()> {
    write_atomic(&receipts_path(root), &serde_json::to_vec_pretty(r)?).await
}

fn view(s: &Stored) -> ReportReceipt {
    ReportReceipt {
        code: s.code.clone(),
        retention_days: if s.retention_days == 0 { DEFAULT_RETENTION_DAYS } else { s.retention_days },
        sent_at: s.sent_at,
        can_erase: !s.erase_key.is_empty(),
    }
}

fn code_ok(code: &str) -> bool {
    code.len() <= 24 && code.starts_with("LR-") && code[3..].chars().all(|c| c.is_ascii_alphanumeric())
}

// ------------------------------------------------------------------ the server

/// The report server: the default one, or `LITORAL_REPORT_URL` when it is https or this computer.
pub fn server_base() -> String {
    let own = std::env::var("LITORAL_REPORT_URL").ok().and_then(|u| crate::rust_client::launch::auth_root(&u).ok());
    own.unwrap_or_else(|| DEFAULT_SERVER.to_string()).trim_end_matches('/').to_string()
}

fn http() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent(format!("LitoralLauncher/{}", launch::LAUNCHER_VERSION))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(25))
        .build()?)
}

/// The code the Worker gave for a refusal: `{ "error": { "code" } }`, `{ "error": "code" }` or `{ "code" }`.
fn server_code(body: &[u8]) -> String {
    let v: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    v["error"]["code"].as_str().or_else(|| v["error"].as_str()).or_else(|| v["code"].as_str()).unwrap_or_default().to_string()
}

fn retry_after(headers: &reqwest::header::HeaderMap, body: &[u8]) -> u64 {
    let v: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    v["retryAfterSec"]
        .as_u64()
        .or_else(|| v["error"]["retryAfterSec"].as_u64())
        .or_else(|| headers.get("retry-after").and_then(|h| h.to_str().ok()).and_then(|s| s.parse().ok()))
        .unwrap_or(0)
}

fn refusal(status: u16, headers: &reqwest::header::HeaderMap, body: &[u8]) -> Error {
    let code = server_code(body);
    match status {
        413 => err("report_too_large", "the server found the report too big"),
        429 => err("report_rate_limited", format!("retry_after={}", retry_after(headers, body))),
        503 => err("report_disabled", "reports are turned off right now"),
        400 if code == "consent_required" => err("report_consent_required", "the server asked for consent"),
        _ => err("report_server_error", format!("status {status} {code}").trim().to_string()),
    }
}

fn offline(e: reqwest::Error) -> Error {
    if e.is_connect() || e.is_timeout() || e.is_request() {
        err("report_offline", "the report server could not be reached")
    } else {
        err("report_server_error", e)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Wire<'a> {
    schema: u32,
    consent: bool,
    launcher_version: &'a str,
    os: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    os_version: Option<&'a str>,
    arch: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    distro: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pkg: Option<&'a str>,
    lang: &'a str,
    kind: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mc_version: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_tag: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gpu: Option<&'a str>,
    #[serde(skip_serializing_if = "String::is_empty")]
    comment: String,
    sections: Vec<WireSection<'a>>,
}

#[derive(Serialize)]
struct WireSection<'a> {
    name: &'a str,
    text: &'a str,
}

async fn post(base: &str, draft: &Draft, sections: &[(String, String)], comment: String) -> Result<Stored> {
    let s = &draft.system;
    let wire = Wire {
        schema: 1,
        consent: true,
        launcher_version: &s.launcher_version,
        os: &s.os,
        os_version: s.os_version.as_deref(),
        arch: &s.arch,
        distro: s.distro.as_deref(),
        session: s.session.map(Session::as_str),
        pkg: s.pkg.as_deref(),
        lang: &s.lang,
        kind: &s.kind,
        reason: s.reason.as_deref(),
        exit_code: s.exit_code,
        mc_version: s.mc_version.as_deref(),
        client_tag: s.client_tag.as_deref(),
        gpu: s.gpu.as_deref(),
        comment,
        sections: sections.iter().map(|(n, t)| WireSection { name: n, text: t }).collect(),
    };
    let body = serde_json::to_vec(&wire)?;
    let resp = http()?
        .post(format!("{base}/v1/reports"))
        .header("content-type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(offline)?;
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let bytes = resp.bytes().await.map_err(offline)?;
    if !(200..300).contains(&status) {
        return Err(refusal(status, &headers, &bytes));
    }
    let v: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| err("report_server_error", "the answer was not understood"))?;
    let code = v["code"].as_str().unwrap_or_default().to_string();
    if !code_ok(&code) {
        return Err(err("report_server_error", "the answer had no valid code"));
    }
    Ok(Stored {
        code,
        sent_at: now_ms(),
        erase_key: v["eraseKey"].as_str().or_else(|| v["erase_key"].as_str()).unwrap_or_default().to_string(),
        retention_days: v["retentionDays"].as_u64().or_else(|| v["retention_days"].as_u64()).unwrap_or(0).min(3650) as u32,
    })
}

async fn delete(base: &str, code: &str, key: &str) -> Result<()> {
    let resp = http()?.delete(format!("{base}/v1/reports/{code}")).header("x-erase-key", key).send().await.map_err(offline)?;
    let status = resp.status().as_u16();
    let headers = resp.headers().clone();
    let bytes = resp.bytes().await.map_err(offline)?;
    match status {
        200..=299 | 404 => Ok(()),
        _ => Err(refusal(status, &headers, &bytes)),
    }
}

// ------------------------------------------------------------------ the core

impl LauncherCore {
    /// Builds the draft of a report. Reads logs and asks the system; sends nothing.
    pub async fn report_preview(&self, scope: ReportScope, args: PreviewArgs) -> Result<ReportPreview> {
        use sysinfo::System;
        let lang = if args.lang.as_deref() == Some("en") { "en" } else { "es" }.to_string();
        let rel = platform::read_os_release();
        let linux = cfg!(target_os = "linux");
        let mut names = Vec::new();
        if let Some(account) = crate::yggdrasil::AccountStore::new(self.paths()).load().await.ok().flatten() {
            names.push(account.name);
        }
        let reason = args.reason.filter(|r| r.len() <= 40 && r.chars().all(|c| c.is_ascii_lowercase() || c == '_') && r.len() >= 3);

        let mut system = ReportSystem {
            launcher_version: launch::LAUNCHER_VERSION.to_string(),
            os: std::env::consts::OS.to_string(),
            os_version: System::long_os_version().map(|v| v.chars().take(64).collect()),
            arch: std::env::consts::ARCH.to_string(),
            distro: linux.then(|| platform::distro_label(&rel)).filter(|d| !d.is_empty()),
            session: linux.then(platform::current_session),
            pkg: Some(current_pkg()),
            gpu: None,
            lang,
            kind: "launcher".into(),
            reason,
            exit_code: args.exit_code,
            mc_version: None,
            client_tag: None,
        };
        let mut instance_lines = Vec::new();
        let (mut game_log, mut crash) = (String::new(), String::new());
        if let ReportScope::Instance { id } = &scope {
            let inst = instance::get(self.paths(), id).await?;
            names.push(inst.name.clone());
            let rust = inst.runtime == crate::rust_client::Runtime::Rust;
            system.kind = if rust { "rust" } else { "java" }.into();
            system.mc_version = Some(inst.mc_version.chars().take(16).collect());
            instance_lines.push(format!("Instance: {} on Minecraft {}", if rust { "rust" } else { "java" }, inst.mc_version));
            if rust {
                if let Some(meta) = crate::rust_client::read_meta(self.paths(), id).await {
                    system.client_tag = Some(meta.client_tag.chars().take(40).collect()).filter(|t: &String| !t.is_empty());
                    if let Some(t) = &system.client_tag {
                        instance_lines.push(format!("Client: {t}"));
                    }
                }
            } else {
                instance_lines.push(format!("Loader: {} {}", inst.loader, inst.loader_version.clone().unwrap_or_default()).trim().to_string());
                instance_lines.push(format!("Memory assigned: {} MB", inst.ram_mb));
                instance_lines.push(format!("Mods: {}", inst.mod_count));
            }
            let dir = self.paths().game_dir(id)?;
            let d2 = dir.clone();
            let read = tokio::task::spawn_blocking(move || {
                let log = crate::help::tail_bytes(&d2.join("logs").join("latest.log"), (MAX_BYTES * 2) as u64);
                let crash = crate::help::crash_files(&d2).into_iter().next().map(|p| crate::help::crash_text(&p)).unwrap_or_default();
                (log, crash)
            })
            .await
            .map_err(|e| Error::Task(e.to_string()))?;
            game_log = read.0;
            crash = read.1;
        }
        // The console of the window fills in when the game wrote no log file.
        let (launcher_lines, console_game): (Vec<&String>, Vec<&String>) = args.lines.iter().partition(|l| l.trim_start().starts_with("[launcher]") || l.trim_start().starts_with("[backup]"));
        let launcher_log = launcher_lines.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("\n");
        if game_log.trim().is_empty() {
            game_log = console_game.iter().map(|s| s.as_str()).collect::<Vec<_>>().join("\n");
        }
        system.gpu = match vulkaninfo().await {
            Some(g) => Some(g),
            None => gpu_from_log(&game_log),
        };
        let g = Gathered { system, instance_lines, launcher_log, game_log, crash, names };
        let (id, draft, mut preview) = tokio::task::spawn_blocking(move || assemble(g, now_ms())).await.map_err(|e| Error::Task(e.to_string()))?;
        preview.draft_id = id.clone();
        DRAFTS.put(now_ms(), id, draft);
        Ok(preview)
    }

    /// The exact text that would be sent (to copy it, or to keep it in a file).
    pub fn report_text(&self, draft_id: &str, include: &[String], comment: Option<&str>) -> Result<String> {
        self.report_text_at(now_ms(), &DRAFTS, draft_id, include, comment)
    }

    fn report_text_at(&self, now: u64, drafts: &DraftStore, draft_id: &str, include: &[String], comment: Option<&str>) -> Result<String> {
        let draft = drafts.get(now, draft_id).ok_or_else(|| err("report_draft_expired", "the preview is too old; build it again"))?;
        let sections = pick(&draft, include)?;
        Ok(full_text(&sections, &clean_comment(comment)?))
    }

    pub async fn report_save_file(&self, draft_id: &str, include: &[String], comment: Option<&str>, dest: &Path) -> Result<()> {
        let text = self.report_text(draft_id, include, comment)?;
        write_atomic(dest, text.as_bytes()).await
    }

    /// Sends the draft. Refused without consent, with an expired draft, when it is too big, or when
    /// anything that looks like a secret is left in it.
    pub async fn report_send(&self, draft_id: &str, include: &[String], comment: Option<&str>, consent: bool) -> Result<ReportReceipt> {
        self.report_send_to(&server_base(), now_ms(), &DRAFTS, draft_id, include, comment, consent).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn report_send_to(&self, base: &str, now: u64, drafts: &DraftStore, draft_id: &str, include: &[String], comment: Option<&str>, consent: bool) -> Result<ReportReceipt> {
        if !consent {
            return Err(err("report_consent_required", "the player has not agreed to send the report"));
        }
        let draft = drafts.get(now, draft_id).ok_or_else(|| err("report_draft_expired", "the preview is too old; build it again"))?;
        let sections = pick(&draft, include)?;
        let comment = clean_comment(comment)?;
        let total: usize = sections.iter().map(|s| s.1.len()).sum::<usize>() + comment.len();
        if total > MAX_BYTES {
            return Err(err("report_too_large", format!("{total} bytes; the limit is {MAX_BYTES}")));
        }
        if holds_secret(&full_text(&sections, &comment)) {
            return Err(err("report_unsafe", "something that looks like a secret is still in the report"));
        }
        // The draft leaves the store before the request: a double click or a retry cannot send it twice.
        let taken = drafts.take(now, draft_id).ok_or_else(|| err("report_draft_expired", "the preview is too old; build it again"))?;
        let stored = match post(base, &taken, &sections, comment).await {
            Ok(s) => s,
            Err(e) => {
                // Not sent: the player can try again with the same preview.
                drafts.put(now, draft_id.to_string(), taken);
                return Err(e);
            }
        };
        let _guard = RECEIPTS_LOCK.lock().await;
        let mut all = read_receipts(self.paths().root()).await;
        all.reports.insert(0, stored.clone());
        all.reports.truncate(MAX_RECEIPTS);
        // A receipt that cannot be saved does not undo a report that was sent.
        if let Err(e) = write_receipts(self.paths().root(), &all).await {
            tracing::warn!("could not save the report receipt: {e}");
        }
        Ok(view(&stored))
    }

    /// The reports this computer sent, newest first.
    pub async fn report_list(&self) -> Vec<ReportReceipt> {
        read_receipts(self.paths().root()).await.reports.iter().map(view).collect()
    }

    /// Asks the server to erase a report with the key kept at sending, and forgets it here.
    pub async fn report_erase(&self, code: &str) -> Result<()> {
        self.report_erase_at(&server_base(), code).await
    }

    async fn report_erase_at(&self, base: &str, code: &str) -> Result<()> {
        if !code_ok(code) {
            return Err(err("report_server_error", "that is not a report code"));
        }
        let _guard = RECEIPTS_LOCK.lock().await;
        let mut all = read_receipts(self.paths().root()).await;
        let Some(found) = all.reports.iter().find(|r| r.code == code).cloned() else {
            return Err(err("report_server_error", "no such report here"));
        };
        if found.erase_key.is_empty() {
            return Err(err("report_server_error", "the key to erase it was not kept"));
        }
        delete(base, code, &found.erase_key).await?;
        all.reports.retain(|r| r.code != code);
        write_receipts(self.paths().root(), &all).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{self, Req, Resp};

    #[test]
    fn tail_text_keeps_the_end_in_one_pass() {
        let text = (0..50_000).map(|i| format!("l{i}")).collect::<Vec<_>>().join("\n");
        let t = tail_text(&text, usize::MAX, 100);
        assert!(t.len() <= 100 && t.ends_with("l49999"), "{}", t.len());
        assert_eq!(tail_text("a\nb\nc", 2, 1000), "b\nc");
        assert_eq!(tail_text("a\nb\nc", usize::MAX, 0), "");
    }

    #[test]
    fn a_draft_can_be_taken_only_once() {
        let store = DraftStore::default();
        let d = Draft { system: system(), sections: vec![], expires_at: 1000 };
        store.put(0, "x".into(), d);
        assert!(store.take(1, "x").is_some());
        assert!(store.take(1, "x").is_none(), "a second send finds nothing");
    }

    const TOKEN: &str = "tok-SECRET-0123456789abcdef";

    fn system() -> ReportSystem {
        ReportSystem {
            launcher_version: "0.1.38".into(),
            os: "linux".into(),
            os_version: Some("Ubuntu 22.04".into()),
            arch: "x86_64".into(),
            distro: Some("ubuntu 22.04".into()),
            session: Some(Session::Wayland),
            pkg: Some("appimage".into()),
            gpu: Some("NVIDIA GeForce".into()),
            lang: "es".into(),
            kind: "rust".into(),
            reason: Some("rust_no_vulkan".into()),
            exit_code: Some(4),
            mc_version: Some("26.3".into()),
            client_tag: Some("v0.2.16-litoral.1".into()),
        }
    }

    fn gathered(launcher: &str, game: &str, crash: &str) -> Gathered {
        Gathered {
            system: system(),
            instance_lines: vec!["Instance: rust on Minecraft 26.3".into()],
            launcher_log: launcher.into(),
            game_log: game.into(),
            crash: crash.into(),
            names: vec!["MiMundoSecreto".into()],
        }
    }

    async fn core_in(dir: &Path) -> LauncherCore {
        LauncherCore::new(Some(dir.to_path_buf())).await.unwrap()
    }

    #[test]
    fn the_logs_lose_everything_personal_and_keep_the_end() {
        let game = format!(
            "{}\nSetting user: Capitan_77\ntoken={TOKEN} at /home/juan/.local/share/x from 10.1.2.3 mail a@b.com\nwrote /run/user/1000/pulse and /tmp/.mount_LitoraXyz/usr and /media/juan/USB/x\nplay MiMundoSecreto now\nlast line",
            (0..600).map(|i| format!("line {i}")).collect::<Vec<_>>().join("\n")
        );
        let (_, _, p) = assemble(gathered("[launcher] Launching MiMundoSecreto", &game, "boom\nat C:\\Users\\Pedro\\x"), 1_000);
        let all: String = p.sections.iter().map(|s| s.text.clone()).collect::<Vec<_>>().join("\n");
        for gone in [TOKEN, "juan", "Capitan_77", "10.1.2.3", "a@b.com", "MiMundoSecreto", "Pedro", "LitoraXyz", "/run/user/1000"] {
            assert!(!all.contains(gone), "{gone} leaked:\n{all}");
        }
        assert!(!holds_secret(&all), "{all}");
        assert!(all.contains("last line"), "the end of the log stays");
        let game_section = p.sections.iter().find(|s| s.name == "game_log").unwrap();
        assert!(game_section.lines <= LOG_LINES, "{}", game_section.lines);
        assert!(!game_section.text.contains("line 100\n"), "the beginning is cut");
        assert!(p.redactions > 0);
        assert_eq!(p.sections[0].name, "system");
        assert!(p.sections[0].text.contains("Instance: rust on Minecraft 26.3") && !p.sections[0].text.contains("MiMundoSecreto"));
    }

    #[test]
    fn a_report_without_logs_has_only_the_computer() {
        let (_, _, p) = assemble(gathered("", "", ""), 0);
        assert_eq!(p.sections.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(), ["system"]);
        assert!(p.sections[0].included);
    }

    #[test]
    fn the_whole_report_never_passes_64_kib_and_the_beginning_goes_first() {
        let big: String = (0..5000).map(|i| format!("INFO the renderer said something number {i:05}\n")).collect();
        let (_, draft, p) = assemble(gathered(&big, &big, &big), 0);
        assert!(p.total_bytes <= MAX_BYTES, "{}", p.total_bytes);
        assert!(draft.sections.iter().map(|s| s.1.len()).sum::<usize>() <= MAX_BYTES);
        let game = &p.sections.iter().find(|s| s.name == "game_log").unwrap().text;
        assert!(game.ends_with("number 04999"), "{}", &game[game.len().saturating_sub(40)..]);
        assert!(p.sections[0].text.contains("Launcher: 0.1.38"), "the computer is never cut");
    }

    #[test]
    fn the_draft_lives_ten_minutes() {
        let (id, draft, _) = assemble(gathered("[launcher] hi", "", ""), 1_000);
        let store = DraftStore::default();
        store.put(1_000, id.clone(), draft);
        assert!(store.get(1_000 + DRAFT_TTL_MS - 1, &id).is_some());
        assert!(store.get(1_000 + DRAFT_TTL_MS, &id).is_none());
        assert!(store.get(1_000, "nope").is_none());
    }

    #[test]
    fn a_comment_is_short_and_clean() {
        assert_eq!(clean_comment(None).unwrap(), "");
        let c = clean_comment(Some("  me llamo juan@mail.com y token=abcdefgh12345678 ")).unwrap();
        assert!(!c.contains("juan@mail.com") && !c.contains("abcdefgh12345678"), "{c}");
        assert!(clean_comment(Some(&"a".repeat(501))).unwrap_err().is_rust("report_too_large"));
        assert!(clean_comment(Some(&"a".repeat(500))).is_ok());
    }

    #[test]
    fn the_graphics_card_is_read_from_vulkaninfo_or_from_the_log() {
        let v = "Devices:\n========\nGPU0:\n\tapiVersion         = 1.3.280\n\tdriverName         = NVIDIA\n\tdeviceName         = NVIDIA GeForce RTX 3060\n";
        assert_eq!(parse_vulkaninfo(v).as_deref(), Some("NVIDIA GeForce RTX 3060 (driver NVIDIA, Vulkan 1.3.280)"));
        assert_eq!(parse_vulkaninfo("nothing"), None);
        assert_eq!(gpu_from_log("a\n[INFO] Selected adapter: llvmpipe (LLVM 15)\nb").as_deref(), Some("[INFO] Selected adapter: llvmpipe (LLVM 15)"));
        assert_eq!(gpu_from_log("nothing about it"), None);
    }

    #[test]
    fn the_package_is_told_from_how_the_launcher_runs() {
        if !cfg!(windows) {
            assert_eq!(package_kind(true, "/tmp/.mount_x/usr/bin/l", false, false, false), "appimage");
            assert_eq!(package_kind(false, "/usr/bin/litoral-launcher", true, false, false), "deb");
            assert_eq!(package_kind(false, "/usr/bin/litoral-launcher", false, true, false), "rpm");
        }
        assert_eq!(package_kind(false, "/home/u/target/debug/l", false, false, true), "dev");
    }

    fn drafts_with(now: u64, comment_logs: &str) -> (DraftStore, String) {
        let (id, draft, _) = assemble(gathered("[launcher] Launching", comment_logs, ""), now);
        let store = DraftStore::default();
        store.put(now, id.clone(), draft);
        (store, id)
    }

    #[tokio::test]
    async fn nothing_goes_without_consent_or_after_the_draft_expired() {
        let dir = crate::util::scratch("report-consent");
        let core = core_in(&dir).await;
        let srv = mock::start(|_: &Req| Resp::json(serde_json::json!({ "code": "LR-ABCD2345", "eraseKey": "k".repeat(20) })).with_header("x", "y")).await;
        let (store, id) = drafts_with(1_000, "game line");
        let none: Vec<String> = vec![];
        let e = core.report_send_to(&srv.base, 1_000, &store, &id, &none, None, false).await.unwrap_err();
        assert!(e.is_rust("report_consent_required"), "{e}");
        let e = core.report_send_to(&srv.base, 1_000 + DRAFT_TTL_MS + 1, &store, &id, &none, None, true).await.unwrap_err();
        assert!(e.is_rust("report_draft_expired"), "{e}");
        let e = core.report_send_to(&srv.base, 1_000, &store, "unknown", &none, None, true).await.unwrap_err();
        assert!(e.is_rust("report_draft_expired"), "{e}");
        assert_eq!(srv.hit_count("POST"), 0, "nothing reached the server");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn what_is_sent_is_the_preview_and_the_receipt_keeps_the_key_apart() {
        let dir = crate::util::scratch("report-send");
        let core = core_in(&dir).await;
        let seen = std::sync::Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let seen2 = seen.clone();
        let srv = mock::start(move |r: &Req| {
            if r.method == "POST" {
                assert!(r.header("origin").is_none() && r.header("authorization").is_none());
                seen2.lock().unwrap().push(r.json());
                Resp { status: 201, body: serde_json::json!({ "code": "LR-ABCD2345", "eraseKey": "K".repeat(20), "retentionDays": 30 }).to_string().into_bytes(), headers: vec![] }
            } else {
                Resp::status(204)
            }
        })
        .await;
        let (store, id) = drafts_with(1_000, "the game said hello\nand goodbye");
        let preview_text = core.report_text_at(1_000, &store, &id, &["game_log".into(), "launcher_log".into()], Some("it crashed")).unwrap();
        let receipt = core.report_send_to(&srv.base, 1_000, &store, &id, &["game_log".into(), "launcher_log".into()], Some("it crashed"), true).await.unwrap();
        assert_eq!((receipt.code.as_str(), receipt.retention_days, receipt.can_erase), ("LR-ABCD2345", 30, true));
        let body = seen.lock().unwrap()[0].clone();
        assert_eq!(body["schema"], 1);
        assert_eq!(body["consent"], true);
        assert_eq!(body["kind"], "rust");
        assert_eq!(body["reason"], "rust_no_vulkan");
        assert_eq!(body["exitCode"], 4);
        assert_eq!(body["session"], "wayland");
        assert_eq!(body["comment"], "it crashed");
        let sent: String = body["sections"].as_array().unwrap().iter().map(|s| format!("=== {} ===\n{}\n\n", s["name"].as_str().unwrap(), s["text"].as_str().unwrap())).collect::<String>() + "=== comment ===\nit crashed\n";
        assert_eq!(sent, preview_text, "the text sent is the text previewed");
        assert!(store.get(1_000, &id).is_none(), "a sent draft is gone");
        // The receipt is on disk with its key; the list only says it can be erased.
        let disk = std::fs::read_to_string(dir.join("reports.json")).unwrap();
        assert!(disk.contains(&"K".repeat(20)));
        let list = core.report_list().await;
        assert_eq!(list.len(), 1);
        assert!(!serde_json::to_string(&list).unwrap().contains("KKKK"));
        // Erasing sends the key and forgets the receipt.
        let del = std::sync::Arc::new(Mutex::new(String::new()));
        let del2 = del.clone();
        let srv2 = mock::start(move |r: &Req| {
            *del2.lock().unwrap() = format!("{} {} {}", r.method, r.path, r.header("x-erase-key").unwrap_or_default());
            Resp::status(204)
        })
        .await;
        core.report_erase_at(&srv2.base, "LR-ABCD2345").await.unwrap();
        assert_eq!(*del.lock().unwrap(), format!("DELETE /v1/reports/LR-ABCD2345 {}", "K".repeat(20)));
        assert!(core.report_list().await.is_empty());
        assert!(core.report_erase_at(&srv2.base, "LR-ABCD2345").await.is_err(), "already gone");
        assert!(core.report_erase_at(&srv2.base, "../x").await.is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_secret_that_survived_blocks_the_sending() {
        let dir = crate::util::scratch("report-unsafe");
        let core = core_in(&dir).await;
        let srv = mock::start(|_: &Req| Resp::status(201)).await;
        let (id, mut draft, _) = assemble(gathered("[launcher] x", "fine", ""), 1_000);
        // Whatever the cleaning missed.
        draft.sections.push(("game_log".into(), "password=Abc12345678xyz".into()));
        let store = DraftStore::default();
        store.put(1_000, id.clone(), draft);
        let e = core.report_send_to(&srv.base, 1_000, &store, &id, &["game_log".into()], None, true).await.unwrap_err();
        assert!(e.is_rust("report_unsafe"), "{e}");
        assert_eq!(srv.hit_count("POST"), 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn too_big_and_unknown_sections_are_refused() {
        let dir = crate::util::scratch("report-big");
        let core = core_in(&dir).await;
        let srv = mock::start(|_: &Req| Resp::status(201)).await;
        let (id, mut draft, _) = assemble(gathered("", "x", ""), 1_000);
        draft.sections.push(("crash".into(), "y".repeat(MAX_BYTES + 1)));
        let store = DraftStore::default();
        store.put(1_000, id.clone(), draft);
        let e = core.report_send_to(&srv.base, 1_000, &store, &id, &["crash".into()], None, true).await.unwrap_err();
        assert!(e.is_rust("report_too_large"), "{e}");
        let e = core.report_send_to(&srv.base, 1_000, &store, &id, &["nope".into()], None, true).await.unwrap_err();
        assert!(e.is_rust("report_draft_expired"), "{e}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn the_server_answers_become_stable_errors() {
        let dir = crate::util::scratch("report-errors");
        let core = core_in(&dir).await;
        for (status, body, want, detail) in [
            (429, serde_json::json!({ "error": { "code": "rate_limited" }, "retryAfterSec": 1800 }), "report_rate_limited", Some("retry_after=1800")),
            (413, serde_json::json!({ "error": "too_large" }), "report_too_large", None),
            (503, serde_json::json!({ "error": { "code": "reports_off" } }), "report_disabled", None),
            (400, serde_json::json!({ "error": { "code": "bad_report" } }), "report_server_error", None),
            (500, serde_json::json!({}), "report_server_error", None),
            (201, serde_json::json!({ "code": "nope" }), "report_server_error", None),
        ] {
            let b = body.clone();
            let srv = mock::start(move |_: &Req| Resp { status, body: b.to_string().into_bytes(), headers: vec![] }).await;
            let (store, id) = drafts_with(1_000, "x");
            let e = core.report_send_to(&srv.base, 1_000, &store, &id, &[], None, true).await.unwrap_err();
            assert!(e.is_rust(want), "{status}: {e}");
            if let Some(d) = detail {
                assert!(e.to_string().contains(d), "{e}");
            }
            assert!(store.get(1_000, &id).is_some(), "a failed sending keeps the draft for another try");
        }
        // Nobody is listening.
        let (store, id) = drafts_with(1_000, "x");
        let e = core.report_send_to("http://127.0.0.1:1", 1_000, &store, &id, &[], None, true).await.unwrap_err();
        assert!(e.is_rust("report_offline"), "{e}");
        assert!(core.report_list().await.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn the_preview_reads_an_instance_without_its_name_or_path() {
        let dir = crate::util::scratch("report-preview");
        let core = core_in(&dir).await;
        let inst = instance::create(core.paths(), "MiInstanciaPrivada", "1.21.1", crate::Loader::Vanilla, None, 2048).await.unwrap();
        let game = core.paths().game_dir(&inst.id).unwrap();
        std::fs::create_dir_all(game.join("logs")).unwrap();
        std::fs::write(game.join("logs/latest.log"), format!("Launching MiInstanciaPrivada\nat {}\nlast", game.display())).unwrap();
        let args = PreviewArgs { reason: Some("rust_crashed".into()), exit_code: Some(101), lang: Some("en".into()), lines: vec!["[launcher] ready".into(), "client says hi".into()] };
        let p = core.report_preview(ReportScope::Instance { id: inst.id.clone() }, args).await.unwrap();
        let all: String = p.sections.iter().map(|s| s.text.clone()).collect::<Vec<_>>().join("\n");
        assert!(!all.contains("MiInstanciaPrivada"), "{all}");
        assert_eq!((p.system.kind.as_str(), p.system.lang.as_str(), p.system.exit_code), ("java", "en", Some(101)));
        assert!(p.sections.iter().any(|s| s.name == "launcher_log" && s.text.contains("ready")));
        assert!(p.sections.iter().any(|s| s.name == "game_log" && s.text.contains("last")));
        let text = core.report_text(&p.draft_id, &["game_log".into()], None).unwrap();
        assert!(text.contains("=== system ===") && text.contains("=== game_log ==="));
        assert!(!text.contains("=== launcher_log ==="), "a section the player left out stays out");
        // A launcher report has no instance.
        let l = core.report_preview(ReportScope::Launcher, PreviewArgs::default()).await.unwrap();
        assert_eq!(l.system.kind, "launcher");
        assert!(core.report_preview(ReportScope::Instance { id: "../x".into() }, PreviewArgs::default()).await.is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
