//! Keeping a shared server the same on every PC: what starts, receives and publishes a version.
//!
//! Nothing local is replaced before every new byte arrived and was verified, and before the world it
//! replaces was copied.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::api::{self, request};
use super::files::{self, Entry, WORLD_DIRS, WORLD_MAX};
use super::mods::ModRef;
use super::{blocking, link_of, save_link, Link};
use crate::backups::Store;
use crate::download::{sha1_file, Progress, ProgressTx};
use crate::error::{Error, Result};
use crate::hosting::{self, HostedServer};
use crate::instance::Loader;
use crate::util::write_atomic;
use crate::yggdrasil::Account;
use crate::LauncherCore;

const STAGING: &str = ".shared-staging";
const PREVIOUS: &str = "shared-previous";

/// What sharing a server would upload, shown before anything leaves the PC.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    /// Compressed size.
    pub bytes: u64,
    pub limit: u64,
    pub files: u32,
    /// Jars of the player that are uploaded.
    pub own_mods: Vec<String>,
    /// Mods the friend downloads from Modrinth or CurseForge.
    pub catalog_mods: u32,
    /// Config files left out because they look like they carry keys or addresses.
    pub withheld: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Transfer {
    pub version: u64,
    /// `true` when the files came from a friend, `false` when they went up.
    pub downloaded: bool,
    /// Bytes that went up or came down.
    pub bytes: u64,
    pub files: u32,
    /// Mods the player has to download by hand (blocked by their author).
    pub manual_mods: Vec<String>,
    pub withheld: Vec<String>,
}

/// A held lock.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedSession {
    pub id: String,
    pub token: String,
    /// What arrived when the lock was taken; only of interest at that moment.
    #[serde(skip)]
    pub received: Transfer,
    was_dirty: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Resolution {
    /// Take the friend's newer version; the local world is copied first.
    Theirs,
    /// Publish the local files over the newer version.
    Mine,
    /// Accept the new jars the friends added.
    Trust,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Manifest {
    #[serde(default)]
    files: Vec<Entry>,
    #[serde(default)]
    mods: Vec<ModRef>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Head {
    version: u64,
    manifest: Option<Manifest>,
    available: HashSet<String>,
    #[serde(default)]
    updated_by: Option<String>,
    #[serde(default)]
    mine: bool,
}

impl Manifest {
    fn chunks(&self) -> BTreeMap<&str, u64> {
        self.files.iter().flat_map(|f| f.c.iter()).map(|(h, s)| (h.as_str(), *s)).collect()
    }

    /// The list comes from another PC: nothing in it is trusted.
    fn check(&self) -> Result<()> {
        let bad = self.files.iter().map(|f| f.p.as_str()).find(|p| !files::safe_path(p));
        let bad = bad.or_else(|| self.mods.iter().map(|m| m.p.as_str()).find(|p| !files::safe_path(p) || !p.starts_with("mods/")));
        match bad {
            Some(p) => Err(Error::Invalid(format!("unsafe path: {p}"))),
            None => Ok(()),
        }
    }
}

fn report(tx: Option<&ProgressTx>, stage: &str, done: u64, total: u64, bytes_done: u64, bytes_total: u64) {
    if let Some(tx) = tx {
        let _ = tx.send(Progress { stage: stage.into(), files_done: done, files_total: total, bytes_done, bytes_total, message: None });
    }
}

fn jars_of(m: &Manifest) -> BTreeSet<String> {
    m.files.iter().map(|f| &f.p).chain(m.mods.iter().map(|r| &r.p)).filter(|p| p.starts_with("mods/")).cloned().collect()
}

async fn head(http: &Client, account: &Account, id: &str) -> Result<Head> {
    let head: Head = serde_json::from_value(request(http, account, Method::GET, id, "/manifest", None).await?)?;
    if let Some(m) = &head.manifest {
        m.check()?;
    }
    Ok(head)
}

async fn tell_have(http: &Client, account: &Account, id: &str, version: u64, chunks: Vec<&str>) -> Result<()> {
    request(http, account, Method::POST, id, "/have", Some(json!({ "version": version, "chunks": chunks }))).await.map(drop)
}

impl LauncherCore {
    fn linked(&self, server_id: &str) -> Result<(PathBuf, Link)> {
        let dir = hosting::server_dir(self.paths(), server_id)?;
        let link = link_of(&dir).ok_or_else(|| Error::Invalid("this server is not shared".into()))?;
        Ok((dir, link))
    }

    /// The files of a stopped server as they would be published.
    async fn collect(&self, dir: &Path, link: &mut Link) -> Result<(Manifest, Vec<String>, Vec<String>)> {
        let (d, mut cache) = (dir.to_path_buf(), std::mem::take(&mut link.cache));
        let (mut scan, cache) = blocking(move || Ok((files::scan(&d, &mut cache)?, cache))).await?;
        link.cache = cache;
        let (mut refs, own) = self.classify_jars(&scan.jars).await?;
        let own_names: Vec<String> = own.iter().map(|(rel, _)| rel.trim_start_matches("mods/").to_string()).collect();
        for (rel, _) in &own {
            scan.entries.push(files::entry(dir, rel, &mut link.cache)?);
        }
        let waiting: Vec<ModRef> = link.missing_mods.iter().filter(|m| !dir.join(&m.p).is_file()).cloned().collect();
        refs.extend(waiting);
        Ok((Manifest { files: scan.entries, mods: refs }, own_names, scan.withheld))
    }

    /// Size and contents of what sharing this server would upload.
    pub async fn shared_preview(&self, server_id: &str) -> Result<Preview> {
        let dir = hosting::server_dir(self.paths(), server_id)?;
        let mut link = link_of(&dir).unwrap_or_default();
        let (manifest, own_mods, withheld) = self.collect(&dir, &mut link).await?;
        Ok(Preview {
            bytes: manifest.chunks().values().sum(),
            limit: WORLD_MAX,
            files: manifest.files.len() as u32,
            own_mods,
            catalog_mods: manifest.mods.len() as u32,
            withheld,
        })
    }

    /// Publishes the local files: uploads only what somebody else lacks. Needs the lock.
    pub async fn shared_push(&self, account: &Account, server_id: &str, token: &str, tx: Option<&ProgressTx>) -> Result<Transfer> {
        let http = crate::yggdrasil::http_client()?;
        let (dir, mut link) = self.linked(server_id)?;
        let id = link.shared_id.clone();
        let (manifest, _, withheld) = self.collect(&dir, &mut link).await?;
        let total: u64 = manifest.chunks().values().sum();
        if total > WORLD_MAX {
            return Err(Error::auth("shared_too_big", format!("the server takes {} MB compressed and the limit is {} MB", total / 1_048_576, WORLD_MAX / 1_048_576)));
        }
        let body = serde_json::to_value(&manifest)?;
        let plan = request(&http, account, Method::POST, &id, "/plan", Some(json!({ "token": token, "manifest": body }))).await?;
        let missing: Vec<String> = serde_json::from_value(plan["missing"].clone())?;
        let bytes_total = plan["bytes"].as_u64().unwrap_or(0);
        let mut at: HashMap<&str, (&str, usize)> = HashMap::new();
        for f in &manifest.files {
            for (i, (hash, _)) in f.c.iter().enumerate() {
                at.insert(hash, (&f.p, i));
            }
        }
        let mut sent = 0;
        for (n, hash) in missing.iter().enumerate() {
            let &(rel, index) = at.get(hash.as_str()).ok_or_else(|| Error::Invalid("the server asked for an unknown piece".into()))?;
            let (d, rel) = (dir.clone(), rel.to_string());
            let bytes = blocking(move || files::read_chunk(&d, &rel, index)).await?;
            if files::digest(&bytes) != *hash {
                link.cache.clear();
                save_link(&dir, &link).await?;
                return Err(Error::Invalid("a file changed while it was being uploaded, try again".into()));
            }
            sent += bytes.len() as u64;
            api::put_chunk(&http, account, &id, token, hash, bytes).await?;
            report(tx, "share-upload", n as u64 + 1, missing.len() as u64, sent, bytes_total);
        }
        let out = request(&http, account, Method::POST, &id, "/commit", Some(json!({ "token": token, "base": link.base, "manifest": body }))).await?;
        link.base = out["version"].as_u64().ok_or_else(|| Error::auth("auth_server", "no version in the answer"))?;
        link.dirty = false;
        link.acked = true;
        link.managed = jars_of(&manifest);
        save_link(&dir, &link).await?;
        Ok(Transfer { version: link.base, downloaded: false, bytes: sent, files: missing.len() as u32, manual_mods: Vec::new(), withheld })
    }

    /// Brings the newest version to this PC.
    pub async fn shared_pull(&self, account: &Account, server_id: &str, tx: Option<&ProgressTx>) -> Result<Transfer> {
        let http = crate::yggdrasil::http_client()?;
        let (dir, mut link) = self.linked(server_id)?;
        let id = link.shared_id.clone();
        let head = head(&http, account, &id).await?;
        let version = head.version;
        let Some(manifest) = head.manifest else { return Ok(Transfer::default()) };
        if version == link.base {
            // A confirmation that did not arrive keeps the files waiting for nothing.
            if !link.acked && tell_have(&http, account, &id, version, manifest.chunks().into_keys().collect()).await.is_ok() {
                link.acked = true;
                save_link(&dir, &link).await?;
            }
            return Ok(Transfer { version, ..Transfer::default() });
        }

        // Where each piece already is on this PC.
        let mut local: HashMap<String, (String, usize)> = HashMap::new();
        let mut differing: Vec<&Entry> = Vec::new();
        {
            let (d, mut cache) = (dir.clone(), std::mem::take(&mut link.cache));
            let (scan, cache) = blocking(move || Ok((files::scan(&d, &mut cache)?, cache))).await?;
            link.cache = cache;
            let mut mine = scan.entries;
            for f in manifest.files.iter().filter(|f| f.p.starts_with("mods/") && dir.join(&f.p).is_file()) {
                mine.push(files::entry(&dir, &f.p, &mut link.cache)?);
            }
            let by_path: HashMap<&str, &Entry> = mine.iter().map(|e| (e.p.as_str(), e)).collect();
            for e in &mine {
                for (i, (hash, _)) in e.c.iter().enumerate() {
                    local.insert(hash.clone(), (e.p.clone(), i));
                }
            }
            differing.extend(manifest.files.iter().filter(|f| by_path.get(f.p.as_str()).is_none_or(|l| l.c != f.c)));
        }

        // Jars run code on this PC: a friend's new ones need a yes. Joining was already a yes.
        if !link.invited && !head.mine && link.trusted != version {
            let mut jars: Vec<&str> = differing.iter().filter(|f| f.p.starts_with("mods/")).map(|f| f.p.trim_start_matches("mods/")).collect();
            for m in &manifest.mods {
                let at = files::target(&dir, &m.p)?;
                let had = link.missing_mods.iter().any(|x| x.sha1 == m.sha1) || (at.is_file() && sha1_file(&at).await? == m.sha1);
                if !had {
                    jars.push(m.p.trim_start_matches("mods/"));
                }
            }
            if !jars.is_empty() {
                link.offered = version;
                save_link(&dir, &link).await?;
                // Only data ("who: jars"): the UI writes the sentence in the player's language.
                let by = head.updated_by.as_deref().unwrap_or("");
                return Err(Error::auth("shared_new_jars", format!("{by}: {}", jars.join(", "))));
            }
        }

        let staging = dir.join(STAGING);
        let pieces = staging.join("pieces");
        tokio::fs::create_dir_all(&pieces).await?;
        let needed: BTreeMap<&str, u64> = differing.iter().flat_map(|f| f.c.iter()).filter(|(h, _)| !local.contains_key(h)).map(|(h, s)| (h.as_str(), *s)).collect();
        let to_get: Vec<(&str, u64)> = needed.iter().filter(|(h, _)| !pieces.join(h).is_file()).map(|(h, s)| (*h, *s)).collect();
        if to_get.iter().any(|(h, _)| !head.available.contains(*h)) {
            // Say exactly what is here, so only the rest has to be sent again.
            let held: Vec<&str> = manifest.chunks().into_keys().filter(|h| local.contains_key(*h) || pieces.join(h).is_file()).collect();
            tell_have(&http, account, &id, version, held).await?;
            let from = head.updated_by.as_deref().unwrap_or("your friend");
            return Err(Error::auth("shared_expired", format!("the files of the latest version are no longer waiting: ask {from} to press Send changes")));
        }

        let bytes_total: u64 = to_get.iter().map(|p| p.1).sum();
        let mut got = 0;
        for (n, &(hash, _)) in to_get.iter().enumerate() {
            // Only hexadecimal names ever reach the disk.
            if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(Error::Invalid("bad piece name".into()));
            }
            let bytes = api::get_chunk(&http, account, &id, hash).await?;
            files::unpack(&bytes, hash)?;
            got += bytes.len() as u64;
            write_atomic(&pieces.join(hash), &bytes).await?;
            report(tx, "share-download", n as u64 + 1, to_get.len() as u64, got, bytes_total);
        }

        // Build every new file before touching the old ones.
        let mut ready: Vec<(String, PathBuf)> = Vec::new();
        for (n, f) in differing.iter().enumerate() {
            let out = staging.join(format!("f{n}"));
            let (d, p, entry, staged) = (dir.clone(), pieces.clone(), (*f).clone(), out.clone());
            let sources: Vec<Option<(String, usize)>> = entry.c.iter().map(|(h, _)| local.get(h).cloned()).collect();
            blocking(move || {
                use std::io::Write;
                let mut to = std::fs::File::create(&staged)?;
                for ((hash, _), from) in entry.c.iter().zip(sources) {
                    let packed = match from {
                        Some((rel, index)) => files::read_chunk(&d, &rel, index)?,
                        None => std::fs::read(p.join(hash))?,
                    };
                    to.write_all(&files::unpack(&packed, hash)?)?;
                }
                Ok(())
            })
            .await?;
            ready.push((f.p.clone(), out));
        }
        let mut missing_mods = Vec::new();
        for (n, m) in manifest.mods.iter().enumerate() {
            let at = files::target(&dir, &m.p)?;
            if at.is_file() && sha1_file(&at).await? == m.sha1 {
                continue;
            }
            let out = staging.join(format!("m{n}.jar"));
            if self.fetch_mod(m, &out).await? {
                ready.push((m.p.clone(), out));
            } else {
                missing_mods.push(m.clone());
            }
        }

        let listed: HashSet<&str> = manifest.files.iter().map(|f| f.p.as_str()).chain(manifest.mods.iter().map(|m| m.p.as_str())).collect();
        let mut stale: Vec<String> = link.managed.iter().filter(|p| !listed.contains(p.as_str())).cloned().collect();
        // World folders are mirrored; a version without that world leaves it alone.
        stale.extend(link.cache.keys().filter(|p| {
            let top = p.split('/').next().unwrap_or("");
            WORLD_DIRS.contains(&top) && !listed.contains(p.as_str()) && manifest.files.iter().any(|f| f.p.starts_with(&format!("{top}/")))
        }).cloned());
        let touches_world = |p: &str| WORLD_DIRS.iter().any(|w| p.starts_with(&format!("{w}/")));
        if ready.iter().map(|r| r.0.as_str()).chain(stale.iter().map(String::as_str)).any(touches_world) {
            let (paths, sid) = (self.paths().clone(), server_id.to_string());
            blocking(move || {
                let store = Store::server(&paths, &sid)?;
                for world in store.list_worlds()? {
                    store.backup_world(&world, "before-sync")?;
                }
                Ok(())
            })
            .await?;
        }

        let previous = dir.join(PREVIOUS);
        let _ = tokio::fs::remove_dir_all(&previous).await;
        let replaced = ready.iter().map(|r| r.0.as_str()).chain(stale.iter().map(String::as_str)).filter(|p| !touches_world(p));
        for rel in replaced {
            let from = files::target(&dir, rel)?;
            if from.is_file() {
                let to = previous.join(rel);
                if let Some(parent) = to.parent() {
                    tokio::fs::create_dir_all(parent).await?;
                }
                tokio::fs::copy(from, to).await?;
            }
        }
        let count = ready.len() as u32;
        for (rel, from) in ready {
            let to = files::target(&dir, &rel)?;
            if let Some(parent) = to.parent() {
                tokio::fs::create_dir_all(parent).await?;
            }
            if rel == files::PROPERTIES {
                let shared = files::shared_properties(&tokio::fs::read_to_string(&from).await?);
                let set: Vec<(&str, String)> = shared.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
                let mine = tokio::fs::read_to_string(&to).await.unwrap_or_default();
                write_atomic(&to, hosting::merge_properties(&mine, &set).as_bytes()).await?;
            } else {
                tokio::fs::rename(from, to).await?;
            }
        }
        for rel in &stale {
            match tokio::fs::remove_file(files::target(&dir, rel)?).await {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
                _ => {}
            }
            link.cache.remove(rel);
        }
        for f in manifest.files.iter().filter(|f| f.p != files::PROPERTIES) {
            files::remember(&dir, &mut link.cache, f);
        }
        link.managed = jars_of(&manifest);
        link.missing_mods = missing_mods;
        link.base = version;
        link.dirty = false;
        link.invited = false;
        link.acked = false;
        save_link(&dir, &link).await?;
        let _ = tokio::fs::remove_dir_all(&staging).await;
        // Only now, with everything verified and in place, may the waiting copy go.
        if tell_have(&http, account, &id, version, manifest.chunks().into_keys().collect()).await.is_ok() {
            link.acked = true;
            save_link(&dir, &link).await?;
        }
        Ok(Transfer { version, downloaded: true, bytes: got, files: count, manual_mods: link.missing_mods.iter().map(|m| m.name.clone()).collect(), withheld: Vec::new() })
    }

    /// Takes the lock and brings the files up to date, before a shared server starts.
    pub async fn shared_begin(&self, account: &Account, server_id: &str, tx: Option<&ProgressTx>) -> Result<SharedSession> {
        let http = crate::yggdrasil::http_client()?;
        let (dir, link) = self.linked(server_id)?;
        let (token, version) = api::lock(&http, account, &link.shared_id).await?;
        let ready = async {
            if version > link.base && link.dirty {
                return Err(Error::auth("shared_conflict", "a friend published a newer version while this PC had changes that were never sent"));
            }
            self.shared_pull(account, server_id, tx).await
        }
        .await;
        match ready {
            Ok(received) => {
                let (_, mut link) = self.linked(server_id)?;
                let was_dirty = link.dirty;
                link.dirty = true;
                save_link(&dir, &link).await?;
                Ok(SharedSession { id: link.shared_id, token, received, was_dirty })
            }
            Err(e) => {
                let _ = api::release(&http, account, &link.shared_id, &token).await;
                Err(e)
            }
        }
    }

    /// After the server stopped: publishes (only after a clean stop) and frees the lock.
    pub async fn shared_finish(&self, account: &Account, server_id: &str, token: &str, clean: bool, tx: Option<&ProgressTx>) -> Result<Option<Transfer>> {
        let http = crate::yggdrasil::http_client()?;
        let (_, link) = self.linked(server_id)?;
        let sent = if clean { self.shared_push(account, server_id, token, tx).await.map(Some) } else { Ok(None) };
        let _ = api::release(&http, account, &link.shared_id, token).await;
        sent
    }

    /// The server never came up, so nothing changed: frees the lock and leaves the link as it was.
    pub async fn shared_abort(&self, account: &Account, server_id: &str, session: &SharedSession) -> Result<()> {
        let http = crate::yggdrasil::http_client()?;
        let (dir, mut link) = self.linked(server_id)?;
        link.dirty = session.was_dirty;
        save_link(&dir, &link).await?;
        api::release(&http, account, &session.id, &session.token).await
    }

    /// "Send changes" / "Get changes" with the server stopped.
    pub async fn shared_sync(&self, account: &Account, server_id: &str, tx: Option<&ProgressTx>) -> Result<Transfer> {
        let http = crate::yggdrasil::http_client()?;
        let (_, link) = self.linked(server_id)?;
        let (token, version) = api::lock(&http, account, &link.shared_id).await?;
        let result = async {
            if version > link.base {
                if link.dirty {
                    return Err(Error::auth("shared_conflict", "a friend published a newer version while this PC had changes that were never sent"));
                }
                return self.shared_pull(account, server_id, tx).await;
            }
            self.shared_push(account, server_id, &token, tx).await
        }
        .await;
        let _ = api::release(&http, account, &link.shared_id, &token).await;
        result
    }

    pub async fn shared_resolve(&self, account: &Account, server_id: &str, choice: Resolution) -> Result<()> {
        let http = crate::yggdrasil::http_client()?;
        let (dir, mut link) = self.linked(server_id)?;
        match choice {
            Resolution::Theirs => link.dirty = false,
            Resolution::Mine => link.base = head(&http, account, &link.shared_id).await?.version,
            Resolution::Trust => link.trusted = link.offered,
        }
        save_link(&dir, &link).await
    }

    /// Shares a stopped server with a friend: uploads it and then posts the invitation in the chat.
    pub async fn shared_share(&self, account: &Account, server_id: &str, username: &str, tx: Option<&ProgressTx>) -> Result<Transfer> {
        let http = crate::yggdrasil::http_client()?;
        let dir = hosting::server_dir(self.paths(), server_id)?;
        if link_of(&dir).is_none() {
            let size = self.shared_preview(server_id).await?.bytes;
            if size > WORLD_MAX {
                return Err(Error::auth("shared_too_big", format!("the server takes {} MB compressed and the limit is {} MB", size / 1_048_576, WORLD_MAX / 1_048_576)));
            }
            let s: HostedServer = hosting::get(self.paths(), server_id).await?;
            // The account server only knows loaders: a friend would get a server without plugins.
            if !s.software.is_vanilla() {
                return Err(Error::auth("shared_unsupported_software", "Paper and Purpur servers cannot be shared with friends yet"));
            }
            let body: Value = json!({ "name": s.name, "mcVersion": s.mc_version, "loader": s.loader.to_string().to_ascii_lowercase(), "loaderVersion": s.loader_version });
            let shared_id = api::create(&http, account, body).await?;
            save_link(&dir, &Link { shared_id, dirty: true, ..Link::default() }).await?;
        }
        let (_, link) = self.linked(server_id)?;
        // Invited first (so the upload includes what they need), told afterwards.
        api::add_member(&http, account, &link.shared_id, username, false).await?;
        let sent = self.shared_sync(account, server_id, tx).await?;
        api::add_member(&http, account, &link.shared_id, username, true).await?;
        Ok(sent)
    }

    /// Adds a friend's server to this PC and links it. A download that fails leaves it linked: it is
    /// retried when the server starts.
    pub async fn shared_join(&self, account: &Account, shared_id: &str, accept_eula: bool, tx: Option<&ProgressTx>) -> Result<(HostedServer, Transfer)> {
        let http = crate::yggdrasil::http_client()?;
        let found = api::list(&http, account).await?.items.into_iter().find(|s| s.id == shared_id);
        let shared = found.ok_or_else(|| Error::auth("shared_gone", "you no longer have access to that shared server"))?;
        let linked = self.server_list().await?.into_iter().find(|s| hosting::server_dir(self.paths(), &s.id).ok().and_then(|d| link_of(&d)).is_some_and(|l| l.shared_id == shared_id));
        let server = match linked {
            Some(s) => s,
            None => {
                let loader = match shared.loader.as_str() {
                    "fabric" => Loader::Fabric,
                    "forge" => Loader::Forge,
                    "neoforge" => Loader::NeoForge,
                    "quilt" => Loader::Quilt,
                    _ => Loader::Vanilla,
                };
                let ram_mb = if loader == Loader::Vanilla { 2048 } else { 6144 };
                let req = hosting::NewServer { name: shared.name.chars().take(40).collect(), mc_version: shared.mc_version.clone(), ram_mb, litoral_only: true, accept_eula, instance_id: None, software: Default::default(), allow_experimental: false };
                let mut s = self.server_create(req, tx.cloned()).await?;
                s.loader = loader;
                s.loader_version = shared.loader_version.clone();
                let dir = hosting::server_dir(self.paths(), &s.id)?;
                hosting::save(&dir, &s).await?;
                save_link(&dir, &Link { shared_id: shared_id.to_string(), invited: true, ..Link::default() }).await?;
                s
            }
        };
        let received = self.shared_pull(account, &server.id, tx).await?;
        Ok((server, received))
    }
}
