//! Modrinth catalog: search, versions and installs (mods, resource packs, shaders and modpacks).
//! Works like the CurseForge side but needs no API key. Installed files are tracked in `modrinth.json`.

use super::*;

pub const MODRINTH_API: &str = "https://api.modrinth.com/v2";
const MR_HOSTS: &[&str] = &["cdn.modrinth.com"];
const PAGE: u32 = 20;
const MAX_DEPS: usize = 40;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MrProject {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub summary: String,
    pub author: String,
    pub downloads: u64,
    pub logo_url: Option<String>,
    pub categories: Vec<String>,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MrSearchResult {
    pub projects: Vec<MrProject>,
    pub total: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MrVersion {
    pub id: String,
    pub name: String,
    pub version_number: String,
    pub release_type: ReleaseType,
    pub date: String,
    pub game_versions: Vec<String>,
    pub loaders: Vec<String>,
    pub file_name: String,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MrInstalled {
    pub project_id: String,
    pub version_id: String,
    pub name: String,
    pub file_name: String,
    /// `mods`, `resourcepacks` or `shaderpacks`.
    pub folder: String,
    #[serde(default)]
    pub auto_dependency: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MrInstallResult {
    pub installed: Vec<MrInstalled>,
    pub failed_files: Vec<FailedFile>,
}

/// Outcome of updating every Modrinth file that has a newer release.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MrUpdateResult {
    pub updated: Vec<String>,
    pub failed: Vec<String>,
    pub backup_id: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct MrState {
    #[serde(default)]
    pub(super) mods: Vec<MrInstalled>,
}

pub(super) fn state_path(paths: &Paths, id: &str) -> Result<PathBuf> {
    Ok(paths.instance_dir(id)?.join("modrinth.json"))
}

fn project_type(kind: CfKind) -> &'static str {
    match kind {
        CfKind::Mods => "mod",
        CfKind::Modpacks => "modpack",
        CfKind::ResourcePacks => "resourcepack",
        CfKind::Shaders => "shader",
    }
}

fn folder_for(kind: CfKind) -> &'static str {
    match kind {
        CfKind::ResourcePacks => "resourcepacks",
        CfKind::Shaders => "shaderpacks",
        _ => "mods",
    }
}

fn ident_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 40 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn pick(s: &str) -> String {
    // Facet values are quoted JSON strings; refuse anything that could break out of one.
    s.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+')).collect()
}

fn release_type(s: &str) -> ReleaseType {
    match s {
        "beta" => ReleaseType::Beta,
        "alpha" => ReleaseType::Alpha,
        _ => ReleaseType::Release,
    }
}

fn parse_version(v: &Value) -> Option<MrVersion> {
    let files = v["files"].as_array()?;
    let f = files.iter().find(|f| f["primary"].as_bool() == Some(true)).or_else(|| files.first())?;
    let strs = |k: &str| v[k].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
    Some(MrVersion {
        id: v["id"].as_str()?.to_string(),
        name: v["name"].as_str().unwrap_or("").to_string(),
        version_number: v["version_number"].as_str().unwrap_or("").to_string(),
        release_type: release_type(v["version_type"].as_str().unwrap_or("release")),
        date: v["date_published"].as_str().unwrap_or("").to_string(),
        game_versions: strs("game_versions"),
        loaders: strs("loaders"),
        file_name: f["filename"].as_str()?.to_string(),
        size: f["size"].as_u64().unwrap_or(0),
    })
}

/// Newest release first, then beta, alpha (the API already sorts by date).
fn best<'a>(list: &'a [Value]) -> Option<&'a Value> {
    ["release", "beta", "alpha"].iter().find_map(|t| list.iter().find(|v| v["version_type"].as_str().unwrap_or("release") == *t))
}

impl LauncherCore {
    pub(crate) async fn mr_get(&self, path_and_query: &str) -> Result<Value> {
        let url = format!("{}{}", self.modrinth_base, path_and_query);
        let bytes = self.downloader.fetch_bytes(&url).await.map_err(|e| match &e {
            Error::Http(h) if h.status().is_some_and(|s| s.as_u16() == 404) => Error::Invalid("Modrinth has no such project or version".into()),
            Error::Http(h) => match h.status() {
                Some(status) => Error::Invalid(format!("Modrinth answered {status}")),
                None => Error::Invalid(format!("could not reach Modrinth: {e}")),
            },
            _ => e,
        })?;
        serde_json::from_slice(&bytes).map_err(|e| Error::Invalid(format!("unexpected answer from Modrinth: {e}")))
    }

    pub async fn mr_search(
        &self,
        kind: CfKind,
        query: &str,
        mc_version: Option<&str>,
        loader: Option<Loader>,
        sort: CfSort,
        page: u32,
    ) -> Result<MrSearchResult> {
        let mut facets = vec![format!("[\"project_type:{}\"]", project_type(kind))];
        if let Some(v) = mc_version.map(pick).filter(|v| !v.is_empty()) {
            facets.push(format!("[\"versions:{v}\"]"));
        }
        if let (true, Some(l)) = (kind.uses_loader(), loader.filter(|l| *l != Loader::Vanilla)) {
            // Entries of one facet are alternatives: Quilt runs Fabric mods too.
            facets.push(match l {
                Loader::Quilt => "[\"categories:quilt\",\"categories:fabric\"]".into(),
                l => format!("[\"categories:{l}\"]"),
            });
        }
        let index = match sort {
            CfSort::Updated => "updated",
            CfSort::Featured | CfSort::Popularity | CfSort::Downloads => "downloads",
            CfSort::Name => "relevance",
        };
        let enc = |s: &str| s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect::<String>();
        let q = format!("/search?query={}&facets={}&index={index}&limit={PAGE}&offset={}", enc(query.trim()), enc(&format!("[{}]", facets.join(","))), page.saturating_mul(PAGE));
        let v = self.mr_get(&q).await?;
        let projects = v["hits"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|h| {
                        let slug = h["slug"].as_str()?.to_string();
                        Some(MrProject {
                            id: h["project_id"].as_str()?.to_string(),
                            name: h["title"].as_str().unwrap_or(&slug).to_string(),
                            summary: h["description"].as_str().unwrap_or("").to_string(),
                            author: h["author"].as_str().unwrap_or("").to_string(),
                            downloads: h["downloads"].as_u64().unwrap_or(0),
                            logo_url: h["icon_url"].as_str().filter(|u| u.starts_with("https://")).map(str::to_string),
                            categories: h["display_categories"].as_array().or(h["categories"].as_array()).map(|c| c.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default(),
                            url: format!("https://modrinth.com/{}/{}", project_type(kind), slug),
                            slug,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(MrSearchResult { projects, total: v["total_hits"].as_u64().unwrap_or(0) })
    }

    async fn mr_versions_raw(&self, project: &str, mc_version: Option<&str>, loader: Option<&str>) -> Result<Vec<Value>> {
        if !ident_ok(project) {
            return Err(Error::Invalid("bad Modrinth project id".into()));
        }
        let mut q = String::from("?include_changelog=false");
        if let Some(v) = mc_version.map(pick).filter(|v| !v.is_empty()) {
            q.push_str(&format!("&game_versions=%5B%22{v}%22%5D"));
        }
        if let Some(l) = loader.map(pick).filter(|l| !l.is_empty()) {
            let also = if l == "quilt" { "%2C%22fabric%22" } else { "" };
            q.push_str(&format!("&loaders=%5B%22{l}%22{also}%5D"));
        }
        Ok(self.mr_get(&format!("/project/{project}/version{q}")).await?.as_array().cloned().unwrap_or_default())
    }

    pub async fn mr_list_versions(&self, project: &str, mc_version: Option<&str>, loader: Option<Loader>) -> Result<Vec<MrVersion>> {
        let l = loader.filter(|l| *l != Loader::Vanilla).map(|l| l.to_string().to_ascii_lowercase());
        Ok(self.mr_versions_raw(project, mc_version, l.as_deref()).await?.iter().filter_map(parse_version).collect())
    }

    pub async fn mr_list_installed(&self, instance_id: &str) -> Result<Vec<MrInstalled>> {
        Ok(read_state::<MrState>(&state_path(&self.paths, instance_id)?).await.mods)
    }

    /// Installs a mod / resource pack / shader (and the required dependencies of a mod) into an instance.
    pub async fn mr_install(
        &self,
        instance_id: &str,
        project: &str,
        version_id: Option<&str>,
        kind: CfKind,
        tx: Option<ProgressTx>,
    ) -> Result<MrInstallResult> {
        self.require_java_instance(instance_id, "mods").await?;
        let mut set = modbackup::BackupSet::new(&self.paths, instance_id, modbackup::REASON_UPDATE)?;
        let out = self.mr_install_into(instance_id, project, version_id, kind, true, tx, &mut set).await;
        self.commit_backup(instance_id, set).await;
        out
    }

    /// Exactly this version and nothing else (see `cf_install_exact`).
    pub(crate) async fn mr_install_exact(&self, instance_id: &str, project: &str, version_id: &str, kind: CfKind) -> Result<MrInstallResult> {
        let mut set = modbackup::BackupSet::new(&self.paths, instance_id, modbackup::REASON_UPDATE)?;
        let out = self.mr_install_into(instance_id, project, Some(version_id), kind, false, None, &mut set).await;
        self.commit_backup(instance_id, set).await;
        out
    }

    /// Like `mr_install`, saving what it replaces into `set`.
    #[allow(clippy::too_many_arguments)] // one private worker behind two public calls
    async fn mr_install_into(
        &self,
        instance_id: &str,
        project: &str,
        version_id: Option<&str>,
        kind: CfKind,
        dependencies: bool,
        tx: Option<ProgressTx>,
        set: &mut modbackup::BackupSet,
    ) -> Result<MrInstallResult> {
        self.control.check()?;
        if kind == CfKind::Modpacks {
            return Err(Error::Invalid("modpacks are installed as a new instance".into()));
        }
        let inst = instance::get(&self.paths, instance_id).await?;
        let needs_loader = kind == CfKind::Mods;
        if needs_loader && inst.loader == Loader::Vanilla {
            return Err(Error::cf("curseforge_vanilla_instance", "this instance has no mod loader; change it first"));
        }
        let loader = needs_loader.then(|| inst.loader.to_string().to_ascii_lowercase());
        let game_dir = self.paths.game_dir(instance_id)?;
        let folder = folder_for(kind);

        let mut state: MrState = read_state(&state_path(&self.paths, instance_id)?).await;
        let mut queue: Vec<(String, Option<String>, bool)> = vec![(project.to_string(), version_id.map(str::to_string), false)];
        let mut seen: HashSet<String> = state.mods.iter().map(|m| m.project_id.clone()).collect();
        seen.remove(project);
        let mut placed: Vec<(MrInstalled, DownloadTask)> = Vec::new();
        let mut failed = Vec::new();
        let mut visited = 0usize;
        while let Some((pid, vid, auto)) = queue.pop() {
            if !seen.insert(pid.clone()) && auto {
                continue;
            }
            visited += 1;
            if visited > MAX_DEPS {
                break;
            }
            let ver = match &vid {
                Some(v) => {
                    if !ident_ok(v) {
                        return Err(Error::Invalid("bad Modrinth version id".into()));
                    }
                    self.mr_get(&format!("/version/{v}")).await?
                }
                None => {
                    let list = self.mr_versions_raw(&pid, Some(&inst.mc_version), loader.as_deref()).await?;
                    match best(&list) {
                        Some(v) => v.clone(),
                        None if auto => {
                            failed.push(FailedFile { project_id: 0, file_id: 0, name: pid.clone(), reason: format!("no compatible version of this dependency for {}", inst.mc_version) });
                            continue;
                        }
                        None => {
                            return Err(Error::cf("modrinth_no_compatible_file", format!("no compatible file for Minecraft {} ({pid})", inst.mc_version)));
                        }
                    }
                }
            };
            let Some(mv) = parse_version(&ver) else {
                failed.push(FailedFile { project_id: 0, file_id: 0, name: pid.clone(), reason: "the version has no files".into() });
                continue;
            };
            safe_file_name(&mv.file_name)?;
            let file = ver["files"].as_array().and_then(|a| a.iter().find(|f| f["filename"].as_str() == Some(&mv.file_name))).cloned().unwrap_or(Value::Null);
            let url = file["url"].as_str().unwrap_or("").to_string();
            self.cf.check_cdn(&url, MR_HOSTS)?;
            let target = game_dir.join(folder).join(&mv.file_name);
            let name = self.mr_title(&pid).await.unwrap_or_else(|| pid.clone());
            placed.push((
                MrInstalled { project_id: pid.clone(), version_id: mv.id.clone(), name, file_name: mv.file_name.clone(), folder: folder.into(), auto_dependency: auto },
                DownloadTask { url, path: target, sha1: file["hashes"]["sha1"].as_str().map(str::to_string), size: file["size"].as_u64().filter(|s| *s > 0) },
            ));
            if needs_loader && dependencies {
                for d in ver["dependencies"].as_array().into_iter().flatten() {
                    if d["dependency_type"].as_str() == Some("required") {
                        if let Some(dp) = d["project_id"].as_str().filter(|p| ident_ok(p)) {
                            if !seen.contains(dp) {
                                queue.push((dp.to_string(), d["version_id"].as_str().filter(|v| ident_ok(v)).map(str::to_string), true));
                            }
                        }
                    }
                }
            }
        }
        let tasks: Vec<DownloadTask> = placed.iter().map(|(_, t)| DownloadTask { url: t.url.clone(), path: t.path.clone(), sha1: t.sha1.clone(), size: t.size }).collect();
        // Copy what is about to be replaced, and remember which files are new (to clean up a cancel).
        let mut replaced = Vec::new();
        let mut fresh = Vec::new();
        for (m, t) in &placed {
            let old = state.mods.iter().find(|o| o.project_id == m.project_id && o.folder == m.folder);
            if let Some(old) = old.filter(|o| o.version_id != m.version_id) {
                set.add_mr(old).await?;
                replaced.push(old.clone());
            }
            if tokio::fs::metadata(&t.path).await.is_err() {
                fresh.push(t.path.clone());
            }
        }
        let failures = self.downloader.download_all_lenient(tasks, Tracker::new("mods", tx)).await;
        if let Err(e) = self.control.check() {
            for path in fresh {
                let _ = tokio::fs::remove_file(path).await;
            }
            for old in &replaced {
                set.revert_mr(old).await;
            }
            return Err(e);
        }
        for old in &replaced {
            if placed.iter().any(|(m, t)| m.project_id == old.project_id && failures.iter().any(|(f, _)| f.path == t.path)) {
                set.revert_mr(old).await;
            }
        }
        let mut installed = Vec::new();
        for (m, t) in placed {
            if let Some((_, e)) = failures.iter().find(|(ft, _)| ft.path == t.path) {
                failed.push(FailedFile { project_id: 0, file_id: 0, name: m.name.clone(), reason: e.to_string() });
                continue;
            }
            // Replacing an older file of the same project: drop the stale one.
            if let Some(old) = state.mods.iter().find(|o| o.project_id == m.project_id && o.folder == m.folder && o.file_name != m.file_name) {
                if safe_file_name(&old.file_name).is_ok() {
                    let _ = tokio::fs::remove_file(game_dir.join(&old.folder).join(&old.file_name)).await;
                }
            }
            state.mods.retain(|o| !(o.project_id == m.project_id && o.folder == m.folder));
            state.mods.push(m.clone());
            installed.push(m);
        }
        let _g = self.cf.inner.state_lock.lock().await;
        write_state(&state_path(&self.paths, instance_id)?, &state).await?;
        Ok(MrInstallResult { installed, failed_files: failed })
    }

    /// Deletes a tracked Modrinth file and forgets it. Other mods that need it may stop loading.
    pub async fn mr_remove(&self, instance_id: &str, project: &str) -> Result<MrInstalled> {
        self.require_java_instance(instance_id, "mods").await?;
        if !ident_ok(project) {
            return Err(Error::Invalid("bad Modrinth project id".into()));
        }
        instance::get(&self.paths, instance_id).await?;
        let _g = self.cf.inner.state_lock.lock().await;
        let path = state_path(&self.paths, instance_id)?;
        let mut state: MrState = read_state(&path).await;
        let i = state.mods.iter().position(|m| m.project_id == project).ok_or_else(|| Error::NotFound(format!("Modrinth project {project} in this instance")))?;
        let m = state.mods.remove(i);
        let mut set = modbackup::BackupSet::new(&self.paths, instance_id, modbackup::REASON_REMOVE)?;
        set.add_mr(&m).await?;
        if valid_folder(&m.folder) && safe_file_name(&m.file_name).is_ok() {
            let f = self.paths.game_dir(instance_id)?.join(&m.folder).join(&m.file_name);
            if let Err(e) = tokio::fs::remove_file(&f).await {
                if e.kind() != std::io::ErrorKind::NotFound {
                    return Err(e.into());
                }
            }
        }
        write_state(&path, &state).await?;
        self.commit_backup(instance_id, set).await;
        Ok(m)
    }

    /// Tracked Modrinth files with a newer compatible release, as `(installed, newest)`.
    pub async fn mr_check_updates(&self, instance_id: &str) -> Result<Vec<(MrInstalled, MrVersion)>> {
        let inst = instance::get(&self.paths, instance_id).await?;
        let loader = (inst.loader != Loader::Vanilla).then(|| inst.loader.to_string().to_ascii_lowercase());
        let mut out = Vec::new();
        for m in self.mr_list_installed(instance_id).await? {
            let l = if m.folder == "mods" { loader.as_deref() } else { None };
            let Ok(list) = self.mr_versions_raw(&m.project_id, Some(&inst.mc_version), l).await else { continue };
            if let Some(newest) = best(&list).and_then(parse_version) {
                // A release older than the installed build (a beta picked by hand) is not an update.
                let current = list.iter().find(|v| v["id"].as_str() == Some(&m.version_id)).and_then(parse_version);
                let older = current.is_some_and(|c| c.date > newest.date);
                if newest.id != m.version_id && newest.release_type == ReleaseType::Release && !older {
                    out.push((m, newest));
                }
            }
        }
        Ok(out)
    }

    /// Updates every Modrinth file with a newer release, as one backup set. Progress stages:
    /// `update` (message "i/n name") plus the download stages.
    pub async fn mr_update_all(&self, instance_id: &str, tx: Option<ProgressTx>) -> Result<MrUpdateResult> {
        self.require_java_instance(instance_id, "mods").await?;
        let updates = self.mr_check_updates(instance_id).await?;
        let mut set = modbackup::BackupSet::new(&self.paths, instance_id, modbackup::REASON_UPDATE)?;
        let mut out = MrUpdateResult::default();
        let total = updates.len();
        for (i, (m, v)) in updates.iter().enumerate() {
            if self.control.ready().await.is_err() {
                break;
            }
            send_stage(&tx, "update", format!("{}/{} {}", i + 1, total, m.name));
            let kind = match m.folder.as_str() {
                "resourcepacks" => CfKind::ResourcePacks,
                "shaderpacks" => CfKind::Shaders,
                _ => CfKind::Mods,
            };
            match self.mr_install_into(instance_id, &m.project_id, Some(&v.id), kind, true, tx.clone(), &mut set).await {
                Ok(r) if r.installed.iter().any(|x| x.project_id == m.project_id) => out.updated.push(m.name.clone()),
                Ok(r) => out.failed.push(format!("{}: {}", m.name, r.failed_files.first().map_or("not installed", |f| f.reason.as_str()))),
                Err(Error::Cancelled) => break,
                Err(e) => out.failed.push(format!("{}: {e}", m.name)),
            }
        }
        out.backup_id = self.commit_backup(instance_id, set).await;
        self.control.check()?;
        Ok(out)
    }

    async fn mr_title(&self, project: &str) -> Option<String> {
        self.mr_get(&format!("/project/{project}")).await.ok().and_then(|v| v["title"].as_str().map(str::to_string))
    }

    /// Downloads a modpack's `.mrpack` and installs it as a new instance.
    pub async fn mr_install_modpack(&self, project: &str, version_id: Option<&str>, name: Option<&str>, tx: Option<ProgressTx>) -> Result<ModpackInstallResult> {
        let ver = match version_id {
            Some(v) if ident_ok(v) => self.mr_get(&format!("/version/{v}")).await?,
            Some(_) => return Err(Error::Invalid("bad Modrinth version id".into())),
            None => {
                let list = self.mr_versions_raw(project, None, None).await?;
                best(&list).cloned().ok_or_else(|| Error::cf("modrinth_no_compatible_file", "this modpack has no versions"))?
            }
        };
        let mv = parse_version(&ver).ok_or_else(|| Error::Invalid("the version has no files".into()))?;
        safe_file_name(&mv.file_name)?;
        let file = ver["files"].as_array().and_then(|a| a.iter().find(|f| f["filename"].as_str() == Some(&mv.file_name))).cloned().unwrap_or(Value::Null);
        let url = file["url"].as_str().unwrap_or("").to_string();
        self.cf.check_cdn(&url, MR_HOSTS)?;
        let dir = self.paths.cache().join("mrpacks");
        tokio::fs::create_dir_all(&dir).await?;
        let dest = dir.join(format!("{}-{}", pick(&mv.id), mv.file_name.replace(' ', "_")));
        let task = DownloadTask { url, path: dest.clone(), sha1: file["hashes"]["sha1"].as_str().map(str::to_string), size: file["size"].as_u64().filter(|s| *s > 0) };
        self.downloader.download_all_lenient(vec![task], Tracker::new("modpack", tx.clone())).await.into_iter().next().map_or(Ok(()), |(_, e)| Err(e))?;
        let pack_name = match name {
            Some(n) if !n.trim().is_empty() => Some(n.to_string()),
            _ => self.mr_title(project).await,
        };
        let res = self.install_mrpack(&dest, pack_name.as_deref(), tx).await;
        let _ = tokio::fs::remove_file(&dest).await;
        // Which project and version this is, so the pack can be updated later.
        if let (Ok(r), Some(project_id)) = (&res, ver["project_id"].as_str()) {
            let path = self.paths.instance_dir(&r.instance.id)?.join("modpack.json");
            let mut meta: Value = read_state(&path).await;
            meta["project_id"] = json!(project_id);
            meta["version_id"] = json!(mv.id);
            write_state(&path, &meta).await?;
        }
        res
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::{self, Req, Resp};

    const PACK_FILE: &[u8] = b"JAR-BYTES";
    static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

    fn sha1_hex(b: &[u8]) -> String {
        use sha1::{Digest, Sha1};
        hex::encode(Sha1::digest(b))
    }

    fn version(id: &str, pid: &str, name: &str, vt: &str, base: &str, deps: Value) -> Value {
        json!({
            "id": id, "project_id": pid, "name": name, "version_number": "1.0", "version_type": vt, "date_published": "2025-01-01T00:00:00Z",
            "game_versions": ["1.21.1"], "loaders": ["fabric"], "dependencies": deps,
            "files": [{ "filename": format!("{name}.jar"), "primary": true, "size": PACK_FILE.len(), "url": format!("{base}/cdn/{name}.jar"), "hashes": { "sha1": sha1_hex(PACK_FILE) } }]
        })
    }

    fn api_for(base: String) -> impl Fn(&Req) -> Resp + Send + Sync + 'static {
        move |r: &Req| {
            let p = r.path.split('?').next().unwrap_or("");
            match p {
                "/search" => {
                    assert!(r.path.contains("project_type%3Amod"), "{}", r.path);
                    Resp::json(json!({ "total_hits": 1, "hits": [{ "project_id": "AAAA", "slug": "sodium", "title": "Sodium", "description": "Fast", "author": "jellysquid", "downloads": 5, "icon_url": "https://cdn.modrinth.com/i.png", "categories": ["optimization"] }] }))
                }
                "/project/AAAA/version" => Resp::json(json!([
                    version("va2", "AAAA", "sodium-beta", "beta", &base, json!([])),
                    version("va1", "AAAA", "sodium", "release", &base, json!([{ "project_id": "BBBB", "version_id": null, "dependency_type": "required" }, { "project_id": "CCCC", "dependency_type": "optional" }]))
                ])),
                "/project/BBBB/version" => Resp::json(json!([version("vb1", "BBBB", "fabric-api", "release", &base, json!([]))])),
                "/project/AAAA" => Resp::json(json!({ "title": "Sodium" })),
                "/project/BBBB" => Resp::json(json!({ "title": "Fabric API" })),
                "/cdn/sodium.jar" | "/cdn/fabric-api.jar" => Resp::bytes(PACK_FILE.to_vec()),
                _ => Resp::status(404),
            }
        }
    }

    async fn core(handler: impl Fn(&Req) -> Resp + Send + Sync + 'static) -> (LauncherCore, mock::MockServer, PathBuf) {
        let srv = mock::start(handler).await;
        let dir = std::env::temp_dir().join(format!("ll-mr-{}-{}", std::process::id(), N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)));
        let _ = std::fs::remove_dir_all(&dir);
        let cf = CfClient::with_base(&srv.base, &dir, Some("k")).unwrap();
        let core = LauncherCore::new(Some(dir.clone())).await.unwrap().with_curseforge(cf).with_modrinth_base(&srv.base);
        (core, srv, dir)
    }

    #[tokio::test]
    async fn searches_lists_versions_and_installs_with_required_dependencies() {
        // The mock must know its own address to build CDN urls, so answer through a shared cell.
        let cell = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let c2 = cell.clone();
        let (core, srv, dir) = core(move |r| api_for(c2.lock().unwrap().clone())(r)).await;
        *cell.lock().unwrap() = srv.base.clone();

        let found = core.mr_search(CfKind::Mods, "sod ium", Some("1.21.1"), Some(Loader::Fabric), CfSort::Popularity, 0).await.unwrap();
        assert_eq!((found.total, found.projects[0].name.as_str(), found.projects[0].url.as_str()), (1, "Sodium", "https://modrinth.com/mod/sodium"));
        let vers = core.mr_list_versions("AAAA", Some("1.21.1"), Some(Loader::Fabric)).await.unwrap();
        assert_eq!(vers.len(), 2);

        let inst = core.create_instance("t", "1.21.1", Loader::Fabric, Some(4096)).await.unwrap();
        let r = core.mr_install(&inst.id, "AAAA", None, CfKind::Mods, None).await.unwrap();
        // newest *release* wins over the newer beta, and the required dependency came along
        let mut names: Vec<_> = r.installed.iter().map(|m| m.file_name.as_str()).collect();
        names.sort();
        assert_eq!(names, vec!["fabric-api.jar", "sodium.jar"], "{r:?}");
        assert!(r.installed.iter().any(|m| m.auto_dependency && m.project_id == "BBBB"));
        assert!(r.failed_files.is_empty());
        let mods = core.paths().game_dir(&inst.id).unwrap().join("mods");
        assert_eq!(std::fs::read(mods.join("sodium.jar")).unwrap(), PACK_FILE);
        assert_eq!(core.mr_list_installed(&inst.id).await.unwrap().len(), 2);

        // vanilla instances cannot take mods; resource packs can go anywhere
        let van = core.create_instance("v", "1.21.1", Loader::Vanilla, Some(2048)).await.unwrap();
        let e = core.mr_install(&van.id, "AAAA", None, CfKind::Mods, None).await.unwrap_err();
        assert!(e.is_cf("curseforge_vanilla_instance"), "{e}");
        let rp = core.mr_install(&van.id, "AAAA", Some("va1"), CfKind::ResourcePacks, None).await;
        // version lookup by id is not in the mock: surfaces as a clean error, not a panic
        assert!(rp.is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn removes_and_updates_tracked_files() {
        let cell = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let c2 = cell.clone();
        let (core, srv, dir) = core(move |r| api_for(c2.lock().unwrap().clone())(r)).await;
        *cell.lock().unwrap() = srv.base.clone();
        let inst = core.create_instance("t", "1.21.1", Loader::Fabric, Some(4096)).await.unwrap();
        core.mr_install(&inst.id, "AAAA", Some("va1"), CfKind::Mods, None).await.ok();
        // a file installed from an older release is reported as updatable (the mock's newest release is "va1")
        let mut st: MrState = read_state(&state_path(core.paths(), &inst.id).unwrap()).await;
        st.mods.push(MrInstalled { project_id: "BBBB".into(), version_id: "old".into(), name: "Fabric API".into(), file_name: "fabric-api.jar".into(), folder: "mods".into(), auto_dependency: false });
        write_state(&state_path(core.paths(), &inst.id).unwrap(), &st).await.unwrap();
        let ups = core.mr_check_updates(&inst.id).await.unwrap();
        assert_eq!(ups.iter().map(|(m, v)| (m.project_id.as_str(), v.id.as_str())).collect::<Vec<_>>(), vec![("BBBB", "vb1")]);

        let mods = core.paths().game_dir(&inst.id).unwrap().join("mods");
        std::fs::create_dir_all(&mods).unwrap();
        std::fs::write(mods.join("fabric-api.jar"), b"x").unwrap();
        let gone = core.mr_remove(&inst.id, "BBBB").await.unwrap();
        assert_eq!(gone.file_name, "fabric-api.jar");
        assert!(!mods.join("fabric-api.jar").exists());
        assert!(core.mr_list_installed(&inst.id).await.unwrap().iter().all(|m| m.project_id != "BBBB"));
        assert!(core.mr_remove(&inst.id, "BBBB").await.is_err(), "already gone");
        assert!(core.mr_remove(&inst.id, "../x").await.is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn rejects_bad_ids_untrusted_hosts_and_tampered_files() {
        let cell = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let c2 = cell.clone();
        let (core, srv, dir) = core(move |r| {
            let base = c2.lock().unwrap().clone();
            if r.path.starts_with("/project/ZZZZ/version") {
                let mut v = version("vz1", "ZZZZ", "evil", "release", &base, json!([]));
                v["files"][0]["hashes"]["sha1"] = json!("0000000000000000000000000000000000000000");
                return Resp::json(json!([v]));
            }
            api_for(base)(r)
        })
        .await;
        *cell.lock().unwrap() = srv.base.clone();
        let inst = core.create_instance("t", "1.21.1", Loader::Fabric, Some(4096)).await.unwrap();
        for bad in ["../x", "a/b", "", "x y"] {
            assert!(core.mr_install(&inst.id, bad, None, CfKind::Mods, None).await.is_err(), "{bad}");
            assert!(core.mr_list_versions(bad, None, None).await.is_err(), "{bad}");
        }
        // a wrong hash never lands in mods/
        let r = core.mr_install(&inst.id, "ZZZZ", None, CfKind::Mods, None).await.unwrap();
        assert!(r.installed.is_empty() && r.failed_files.len() == 1, "{r:?}");
        assert!(!core.paths().game_dir(&inst.id).unwrap().join("mods/evil.jar").exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}
