//! "Join" a friend who is hosting: the manifest of what they play, how an instance of yours compares to it,
//! and the steps to get one ready. Nothing of the player's is ever removed or replaced, only added.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::curseforge::{BlockedFile, CfKind, FailedFile};
use crate::download::{sha1_file, Progress, ProgressTx};
use crate::error::{Error, Result};
use crate::instance::{self, Instance, Loader};
use crate::{serversync, LauncherCore};

/// The server accepts at most this many entries.
pub const MAX_MODS: usize = 600;
/// An instance with more mods of its own than this (or a fifth of the host's) is not the one to join with.
const EXTRA_ALLOWED: usize = 15;
const FOLDERS: [(&str, &str); 3] = [("mods", "mods"), ("resourcepacks", "resourcepacks"), ("shaders", "shaderpacks")];

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinMod {
    /// `curseforge`, `modrinth`, or `local` (a file of the host's that no catalog knows).
    pub source: String,
    /// `mods`, `resourcepacks` or `shaders`.
    pub kind: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub file: String,
    pub name: String,
    pub file_name: String,
    #[serde(default)]
    pub sha1: Option<String>,
    /// Id the jar declares, so another build of the same mod is never added next to it.
    #[serde(default)]
    pub mod_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinModpack {
    pub source: String,
    pub id: String,
    pub file: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinManifest {
    pub name: String,
    pub mc_version: String,
    pub loader: String,
    #[serde(default)]
    pub loader_version: Option<String>,
    #[serde(default)]
    pub modpack: Option<JoinModpack>,
    #[serde(default)]
    pub mods: Vec<JoinMod>,
}

/// What a friend's presence offers: where to connect and what is needed to do it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinInfo {
    pub address: String,
    pub manifest: JoinManifest,
}

/// The same rule the account server applies: a host name with an optional port, nothing that reads as an option.
pub fn address_ok(address: &str) -> bool {
    let (host, port) = match address.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (address, None),
    };
    let edge = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    !host.is_empty()
        && host.len() <= 80
        && host.starts_with(edge)
        && host.ends_with(edge)
        && host.chars().all(|c| edge(c) || c == '.' || c == '-')
        && port.is_none_or(|p| p.chars().all(|c| c.is_ascii_digit()) && p.parse::<u16>().is_ok_and(|n| n > 0))
}

fn file_name_ok(name: &str) -> bool {
    !name.is_empty() && name.len() <= 160 && !name.starts_with('.') && !name.contains(['/', '\\', ':']) && !name.chars().any(char::is_control)
}

/// Cuts to `max` UTF-16 units, which is how the server counts.
fn clip(s: &str, max: usize) -> String {
    let mut used = 0;
    let out: String = s.chars().filter(|c| !c.is_control()).take_while(|c| { used += c.len_utf16(); used <= max }).collect();
    let out = out.trim().to_string();
    if out.is_empty() { "mod".into() } else { out }
}


fn folder_of_kind(kind: &str) -> &'static str {
    FOLDERS.iter().find(|(k, _)| *k == kind).map_or("mods", |(_, f)| f)
}

/// A file an instance already has.
#[derive(Debug, Clone, Default)]
pub struct Local {
    pub kind: String,
    pub file_name: String,
    pub sha1: Option<String>,
    pub mod_id: Option<String>,
    /// `(source, project, file)` when it came from a catalog.
    pub tracked: Option<(String, String, String)>,
    pub name: String,
}

/// How an instance compares with what the host runs.
#[derive(Debug, Default)]
pub struct Diff {
    /// Entries to download.
    pub add: Vec<JoinMod>,
    /// Present in another version; the player's copy is kept.
    pub different: Vec<String>,
    /// Missing and in no catalog: only the host can hand them over.
    pub unavailable: Vec<String>,
    /// Mods of the instance the host does not have.
    pub extra: usize,
}

pub fn diff(manifest: &JoinManifest, have: &[Local]) -> Diff {
    let mut out = Diff::default();
    let mut used = HashSet::new();
    for m in &manifest.mods {
        let find = |f: &dyn Fn(&Local) -> bool| have.iter().position(|l| l.kind == m.kind && f(l));
        let project = |l: &Local| l.tracked.as_ref().is_some_and(|(s, p, _)| *s == m.source && *p == m.id);
        let same = find(&|l| m.sha1.is_some() && l.sha1 == m.sha1).or_else(|| find(&|l| project(l) && l.tracked.as_ref().is_some_and(|t| t.2 == m.file)));
        if let Some(i) = same {
            used.insert(i);
            continue;
        }
        let other = find(&|l| project(l) || (m.mod_id.is_some() && l.mod_id == m.mod_id) || l.file_name.eq_ignore_ascii_case(&m.file_name));
        if let Some(i) = other {
            used.insert(i);
            out.different.push(m.name.clone());
        } else if m.source == "local" {
            out.unavailable.push(m.name.clone());
        } else {
            out.add.push(m.clone());
        }
    }
    out.extra = have.iter().enumerate().filter(|(i, l)| l.kind == "mods" && !used.contains(i)).count();
    out
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinCandidate {
    pub instance_id: String,
    pub name: String,
    pub add: Vec<String>,
    pub different: Vec<String>,
    pub unavailable: Vec<String>,
    pub extra: u32,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinResult {
    pub instance_id: String,
    pub installed: u32,
    pub blocked_files: Vec<BlockedFile>,
    pub failed_files: Vec<FailedFile>,
    pub unavailable: Vec<String>,
}

/// Order of preference between instances: fewer other versions, fewer downloads, fewer mods of their own,
/// the same loader build, played most recently.
type Rank = (usize, usize, usize, bool, u64);

/// Jars and packs directly inside a folder of the game directory.
async fn files_in(dir: PathBuf) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    let Ok(mut rd) = tokio::fs::read_dir(dir).await else { return out };
    while let Ok(Some(e)) = rd.next_entry().await {
        let path = e.path();
        let wanted = path.extension().is_some_and(|x| x.eq_ignore_ascii_case("jar") || x.eq_ignore_ascii_case("zip"));
        let name = e.file_name().to_string_lossy().into_owned();
        if wanted && name != crate::invitesmod::FILE_NAME && e.file_type().await.is_ok_and(|t| t.is_file()) {
            out.push((name, path));
        }
    }
    out.sort();
    out
}

impl LauncherCore {
    /// Every file of an instance that matters for playing together.
    async fn join_files(&self, id: &str) -> Result<Vec<Local>> {
        let cf = self.cf_list_installed_mods(id).await?;
        let mr = self.mr_list_installed(id).await?;
        let game = self.paths().game_dir(id)?;
        let mut tracked: HashMap<(String, String), (String, String, String, String)> = HashMap::new();
        for m in cf {
            tracked.insert((m.folder, m.file_name), ("curseforge".into(), m.project_id.to_string(), m.file_id.to_string(), m.project_name));
        }
        for m in mr {
            tracked.insert((m.folder, m.file_name), ("modrinth".into(), m.project_id, m.version_id, m.name));
        }
        let mut out = Vec::new();
        for (kind, folder) in FOLDERS {
            for (file_name, path) in files_in(game.join(folder)).await {
                let known = tracked.remove(&(folder.to_string(), file_name.clone()));
                // Resource packs and shaders the player added by hand are their own business.
                if known.is_none() && kind != "mods" {
                    continue;
                }
                let sha1 = sha1_file(&path).await.ok();
                let mod_id = if kind == "mods" {
                    tokio::task::spawn_blocking(move || serversync::mod_ids(&path).into_iter().next()).await.map_err(|e| Error::Task(e.to_string()))?
                } else {
                    None
                };
                let name = known.as_ref().map_or_else(|| file_name.clone(), |k| k.3.clone());
                out.push(Local { kind: kind.into(), file_name, sha1, mod_id, tracked: known.map(|k| (k.0, k.1, k.2)), name });
            }
        }
        Ok(out)
    }

    /// What this instance needs a friend to have.
    pub async fn join_manifest(&self, id: &str) -> Result<JoinManifest> {
        let inst = self.get_instance(id).await?;
        let mut mods: Vec<JoinMod> = if inst.loader == Loader::Vanilla {
            Vec::new()
        } else {
            self.join_files(id)
                .await?
                .into_iter()
                .filter(|l| file_name_ok(&l.file_name))
                .map(|l| {
                    let (source, id, file) = l.tracked.unwrap_or_else(|| ("local".into(), String::new(), String::new()));
                    let mod_id = l.mod_id.filter(|i| i.len() <= 64 && i.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c)));
                    JoinMod { source, kind: l.kind, id, file, name: clip(&l.name, 80), file_name: l.file_name, sha1: l.sha1, mod_id }
                })
                .collect()
        };
        // Mods first: they are what matters if the list has to be cut.
        mods.sort_by_key(|m| m.kind != "mods");
        mods.truncate(MAX_MODS);
        let meta: Value = tokio::fs::read(self.paths().instance_dir(id)?.join("modpack.json")).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null);
        let modpack = match (&meta["project_id"], &meta["file_id"], &meta["version_id"]) {
            (Value::Number(p), Value::Number(f), _) => Some(("curseforge", p.to_string(), f.to_string())),
            (Value::String(p), _, Value::String(v)) => Some(("modrinth", p.clone(), v.clone())),
            _ => None,
        }
        .map(|(source, id, file)| JoinModpack { source: source.into(), id, file, name: clip(meta["name"].as_str().unwrap_or(&inst.name), 64) });
        Ok(JoinManifest {
            name: clip(&inst.name, 64),
            mc_version: inst.mc_version.clone(),
            loader: inst.loader.to_string(),
            loader_version: inst.loader_version.clone().filter(|v| !v.is_empty()),
            modpack,
            mods,
        })
    }

    /// The instance of the player's best suited to join, if any is.
    pub async fn join_candidate(&self, manifest: &JoinManifest) -> Result<Option<JoinCandidate>> {
        let loader: Loader = manifest.loader.parse()?;
        let allowed = EXTRA_ALLOWED.max(manifest.mods.len() / 5);
        let mut best: Option<(Rank, JoinCandidate)> = None;
        let same = |i: &Instance| i.mc_version == manifest.mc_version && i.loader == loader;
        for inst in self.list_instances().await?.into_iter().filter(same) {
            let d = diff(manifest, &self.join_files(&inst.id).await?);
            if d.extra > allowed {
                continue;
            }
            let other_build = manifest.loader_version.is_some() && inst.loader_version != manifest.loader_version;
            let rank = (d.different.len(), d.add.len() + d.unavailable.len(), d.extra, other_build, u64::MAX - inst.last_played.unwrap_or(0));
            if best.as_ref().is_none_or(|(r, _)| rank < *r) {
                let add = d.add.iter().map(|m| m.name.clone()).collect();
                best = Some((rank, JoinCandidate { instance_id: inst.id, name: inst.name, add, different: d.different, unavailable: d.unavailable, extra: d.extra as u32 }));
            }
        }
        Ok(best.map(|(_, c)| c))
    }

    /// Downloads into an instance what it is missing, exactly the files the host has.
    pub async fn join_apply(&self, id: &str, manifest: &JoinManifest, tx: Option<ProgressTx>) -> Result<JoinResult> {
        let inst = instance::get(self.paths(), id).await?;
        if inst.mc_version != manifest.mc_version || inst.loader != manifest.loader.parse::<Loader>()? {
            return Err(Error::Invalid("this instance does not use the host's Minecraft version and loader".into()));
        }
        let d = diff(manifest, &self.join_files(id).await?);
        let game = self.paths().game_dir(id)?;
        let mut out = JoinResult { instance_id: id.to_string(), unavailable: d.unavailable, ..JoinResult::default() };
        let total = d.add.len() as u64;
        for (i, m) in d.add.iter().enumerate() {
            self.control.ready().await?;
            if let Some(tx) = &tx {
                let _ = tx.send(Progress { stage: "join".into(), message: Some(format!("{}/{total} {}", i + 1, m.name)), files_done: i as u64, files_total: total, ..Default::default() });
            }
            // Never write over a file that is already there.
            if file_name_ok(&m.file_name) && game.join(folder_of_kind(&m.kind)).join(&m.file_name).exists() {
                continue;
            }
            let failed = |reason: String| FailedFile { project_id: 0, file_id: i as u32, name: m.name.clone(), reason };
            let result: Result<(usize, Vec<BlockedFile>, Vec<FailedFile>)> = match m.source.as_str() {
                "curseforge" => match (m.id.parse::<u32>(), m.file.parse::<u32>()) {
                    (Ok(p), Ok(f)) => self.cf_install_exact(id, p, f).await.map(|r| (r.installed.len(), r.blocked_files, r.failed_files)),
                    _ => Err(Error::Invalid("bad CurseForge ids".into())),
                },
                "modrinth" => {
                    let kind: CfKind = m.kind.parse().unwrap_or(CfKind::Mods);
                    self.mr_install_exact(id, &m.id, &m.file, kind).await.map(|r| (r.installed.len(), Vec::new(), r.failed_files))
                }
                _ => Err(Error::Invalid("unknown source".into())),
            };
            match result {
                Ok((n, blocked, failures)) => {
                    out.installed += u32::from(n > 0);
                    out.blocked_files.extend(blocked);
                    out.failed_files.extend(failures);
                }
                Err(Error::Cancelled) => return Err(Error::Cancelled),
                Err(e) => out.failed_files.push(failed(e.to_string())),
            }
        }
        self.control.check()?;
        Ok(out)
    }

    /// A new instance for the host's game: their modpack when there is one, then whatever is still missing.
    pub async fn join_install(&self, manifest: &JoinManifest, tx: Option<ProgressTx>) -> Result<JoinResult> {
        let loader: Loader = manifest.loader.parse()?;
        let mut pack = None;
        if let Some(p) = &manifest.modpack {
            let made = match p.source.as_str() {
                "curseforge" => match (p.id.parse::<u32>(), p.file.parse::<u32>()) {
                    (Ok(project), Ok(file)) => self.cf_install_modpack(project, Some(file), Some(&manifest.name), tx.clone()).await,
                    _ => Err(Error::Invalid("bad CurseForge ids".into())),
                },
                _ => self.mr_install_modpack(&p.id, Some(&p.file), Some(&manifest.name), tx.clone()).await,
            };
            match made {
                Ok(r) if r.instance.mc_version == manifest.mc_version && r.instance.loader == loader => pack = Some(r),
                Ok(r) => self.discard_failed_install(&r.instance.id).await,
                Err(Error::Cancelled) => return Err(Error::Cancelled),
                // The list of mods is enough to build it without the pack.
                Err(e) => tracing::warn!("could not install the host's modpack: {e}"),
            }
        }
        let fresh = pack.is_none();
        let (id, mut blocked, mut failed, placed) = match pack {
            Some(r) => (r.instance.id, r.blocked_files, r.failed_files, r.installed),
            None => {
                let inst = self.create_instance_with(&manifest.name, &manifest.mc_version, loader, manifest.loader_version.clone(), None).await?;
                (inst.id, Vec::new(), Vec::new(), 0)
            }
        };
        match self.join_apply(&id, manifest, tx).await {
            Ok(mut r) => {
                blocked.append(&mut r.blocked_files);
                failed.append(&mut r.failed_files);
                Ok(JoinResult { blocked_files: blocked, failed_files: failed, installed: r.installed + placed, ..r })
            }
            Err(e) => {
                // A half-made instance of our own is cleared away; a finished modpack stays.
                if fresh {
                    self.discard_failed_install(&id).await;
                }
                Err(e)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(source: &str, id: &str, file: &str, name: &str, sha: &str) -> JoinMod {
        JoinMod { source: source.into(), kind: "mods".into(), id: id.into(), file: file.into(), name: name.into(), file_name: format!("{name}.jar"), sha1: Some(sha.into()), mod_id: Some(name.to_lowercase()) }
    }

    fn manifest(mods: Vec<JoinMod>) -> JoinManifest {
        JoinManifest { name: "Pack".into(), mc_version: "1.21.1".into(), loader: "fabric".into(), loader_version: None, modpack: None, mods }
    }

    fn local(file_name: &str, sha: &str, mod_id: &str, tracked: Option<(&str, &str, &str)>) -> Local {
        Local { kind: "mods".into(), file_name: file_name.into(), sha1: Some(sha.into()), mod_id: Some(mod_id.into()), tracked: tracked.map(|(a, b, c)| (a.into(), b.into(), c.into())), name: file_name.into() }
    }

    #[test]
    fn only_what_is_missing_is_added_and_other_versions_are_left_alone() {
        let m = manifest(vec![
            entry("curseforge", "1", "10", "Same", "aa"),
            entry("modrinth", "P", "v2", "Newer", "bb"),
            entry("curseforge", "3", "30", "Lib", "cc"),
            entry("local", "", "", "Custom", "dd"),
            entry("modrinth", "N", "v1", "Missing", "ee"),
        ]);
        let have = [
            // the same bytes under another name and catalog
            local("same-renamed.jar", "aa", "same", None),
            local("newer-old.jar", "00", "newer", Some(("modrinth", "P", "v1"))),
            // another build of the same mod from another catalog, known only by what the jar declares
            local("lib-x.jar", "11", "lib", Some(("modrinth", "Z", "1"))),
            local("mine.jar", "22", "mine", None),
        ];
        let d = diff(&m, &have);
        assert_eq!(d.add.iter().map(|m| m.name.as_str()).collect::<Vec<_>>(), ["Missing"]);
        assert_eq!(d.different, ["Newer", "Lib"]);
        assert_eq!(d.unavailable, ["Custom"]);
        assert_eq!(d.extra, 1);
    }

    #[test]
    fn addresses_cannot_smuggle_game_options() {
        for ok in ["edu-mold.tun.ply.gg", "relay.example.net:41000", "10.0.0.2:25565"] {
            assert!(address_ok(ok), "{ok}");
        }
        for bad in ["", "--demo", "a b", "host:0", "host:70000", "host:+1", "HOST", "host/x", "a:1:2"] {
            assert!(!address_ok(bad), "{bad}");
        }
    }

    #[tokio::test]
    async fn builds_a_manifest_and_picks_the_closest_instance_without_touching_it() {
        let dir = std::env::temp_dir().join(format!("ll-join-{}-{}", std::process::id(), crate::util::now_ms()));
        let core = LauncherCore::new(Some(dir.clone())).await.unwrap();
        let jar = |id: &str, file: &str, body: &[u8]| {
            let mods = core.paths().game_dir(id).unwrap().join("mods");
            std::fs::create_dir_all(&mods).unwrap();
            std::fs::write(mods.join(file), body).unwrap();
        };
        let host = core.create_instance("Host", "1.21.1", Loader::Fabric, Some(4096)).await.unwrap().id;
        jar(&host, "a.jar", b"a");
        jar(&host, "custom.jar", b"c");
        std::fs::write(core.paths().instance_dir(&host).unwrap().join("modrinth.json"), br#"{"mods":[{"project_id":"AAA","version_id":"v1","name":"A","file_name":"a.jar","folder":"mods"}]}"#).unwrap();
        let m = core.join_manifest(&host).await.unwrap();
        assert_eq!((m.loader.as_str(), m.mods.len()), ("fabric", 2));
        assert_eq!((m.mods[0].source.as_str(), m.mods[0].id.as_str(), m.mods[1].source.as_str()), ("modrinth", "AAA", "local"));
        assert!(m.mods.iter().all(|x| x.sha1.as_ref().is_some_and(|s| s.len() == 40)));

        core.delete_instance(&host).await.unwrap();
        let empty = core.create_instance("Empty", "1.21.1", Loader::Fabric, Some(4096)).await.unwrap().id;
        let close = core.create_instance("Close", "1.21.1", Loader::Fabric, Some(4096)).await.unwrap().id;
        jar(&close, "custom.jar", b"c");
        core.create_instance("Other loader", "1.21.1", Loader::NeoForge, Some(4096)).await.unwrap();
        let c = core.join_candidate(&m).await.unwrap().unwrap();
        assert_eq!((c.instance_id.as_str(), c.add.len(), c.unavailable.len()), (close.as_str(), 1, 0));
        assert!(core.join_candidate(&JoinManifest { mc_version: "1.20.1".into(), ..m.clone() }).await.unwrap().is_none());
        // a different version is never added on top, and the wrong kind of instance is refused
        assert!(core.join_apply(&empty, &JoinManifest { loader: "forge".into(), ..m.clone() }, None).await.is_err());
        let only_local = JoinManifest { mods: m.mods[1..].to_vec(), ..m.clone() };
        let r = core.join_apply(&empty, &only_local, None).await.unwrap();
        assert_eq!((r.installed, r.unavailable.len()), (0, 1));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn installs_exactly_the_hosts_files_and_writes_over_nothing() {
        use crate::curseforge::CfClient;
        use crate::mock::{self, Req, Resp};
        use serde_json::json;
        let cell = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let c2 = cell.clone();
        let srv = mock::start(move |r: &Req| {
            let base = c2.lock().unwrap().clone();
            match r.path.split('?').next().unwrap_or("") {
                // The version asks for a dependency; the host's list is what counts, so it is not followed.
                "/version/v1" => Resp::json(json!({ "id": "v1", "project_id": "AAA", "name": "A", "version_number": "1", "version_type": "release", "date_published": "2025-01-01T00:00:00Z",
                    "game_versions": ["1.21.1"], "loaders": ["fabric"], "dependencies": [{ "project_id": "BBB", "dependency_type": "required" }],
                    "files": [{ "filename": "a.jar", "primary": true, "size": 3, "url": format!("{base}/cdn/a.jar"), "hashes": {} }] })),
                "/project/AAA" => Resp::json(json!({ "title": "A" })),
                "/cdn/a.jar" => Resp::bytes(b"JAR".to_vec()),
                p => panic!("unexpected request {p}"),
            }
        })
        .await;
        *cell.lock().unwrap() = srv.base.clone();
        let dir = std::env::temp_dir().join(format!("ll-join-dl-{}-{}", std::process::id(), crate::util::now_ms()));
        let cf = CfClient::with_base(&srv.base, &dir, Some("k")).unwrap();
        let core = LauncherCore::new(Some(dir.clone())).await.unwrap().with_curseforge(cf).with_modrinth_base(&srv.base);
        let mut a = entry("modrinth", "AAA", "v1", "A", "");
        (a.sha1, a.file_name) = (None, "a.jar".into());
        let m = manifest(vec![a]);
        let r = core.join_install(&m, None).await.unwrap();
        assert_eq!((r.installed, r.failed_files.len()), (1, 0), "{r:?}");
        let mods = core.paths().game_dir(&r.instance_id).unwrap().join("mods");
        assert_eq!(std::fs::read(mods.join("a.jar")).unwrap(), b"JAR");
        assert!(core.join_candidate(&m).await.unwrap().is_some_and(|c| c.add.is_empty()));
        // the player changed the file by hand: it is reported as another version and left alone
        std::fs::write(mods.join("a.jar"), b"MINE").unwrap();
        let again = core.join_apply(&r.instance_id, &m, None).await.unwrap();
        assert_eq!(again.installed, 0);
        assert_eq!(std::fs::read(mods.join("a.jar")).unwrap(), b"MINE");
        let _ = std::fs::remove_dir_all(dir);
    }
}
