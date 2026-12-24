use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::jvm_flags::JvmPreset;
use crate::paths::{validate_instance_id, Paths};
use crate::util::{now_secs, write_atomic};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Loader {
    Vanilla,
    Fabric,
    Forge,
    NeoForge,
    Quilt,
}

impl std::fmt::Display for Loader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Loader::Vanilla => "vanilla",
            Loader::Fabric => "fabric",
            Loader::Forge => "forge",
            Loader::NeoForge => "neoforge",
            Loader::Quilt => "quilt",
        })
    }
}

impl std::str::FromStr for Loader {
    type Err = Error;
    fn from_str(s: &str) -> Result<Self> {
        match s.to_ascii_lowercase().as_str() {
            "vanilla" => Ok(Loader::Vanilla),
            "fabric" => Ok(Loader::Fabric),
            "forge" => Ok(Loader::Forge),
            "neoforge" => Ok(Loader::NeoForge),
            "quilt" => Ok(Loader::Quilt),
            other => Err(Error::Invalid(format!("unknown loader: {other}"))),
        }
    }
}

/// Persisted at `instances/<id>/instance.json`. Timestamps are unix seconds.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Instance {
    pub id: String,
    pub name: String,
    pub mc_version: String,
    pub loader: Loader,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loader_version: Option<String>,
    /// Version id of the installed loader profile (set by `prepare`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loader_version_id: Option<String>,
    pub ram_mb: u32,
    #[serde(default)]
    pub java_path: Option<PathBuf>,
    /// Extra / overriding JVM flags, whitespace separated.
    #[serde(default)]
    pub jvm_args: Option<String>,
    #[serde(default)]
    pub jvm_preset: JvmPreset,
    /// Performance profile chosen for this instance (sets RAM; Max also asks for ZGC on Java 21+).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perf_profile: Option<crate::profiles::PerfProfile>,
    pub created: u64,
    #[serde(default)]
    pub playtime_secs: u64,
    #[serde(default)]
    pub last_played: Option<u64>,
    /// `.jar` files in `minecraft/mods`. Computed on read, never trusted from disk.
    #[serde(default)]
    pub mod_count: u32,
    /// What runs the game. Computed on read from `rust.json`; never written to `instance.json`, so a
    /// launcher that rewrites that file cannot lose it.
    #[serde(default, skip_serializing)]
    pub runtime: crate::rust_client::Runtime,
    /// Rust instances: the client of the catalog that plays them. Computed like `runtime`.
    #[serde(default, skip_serializing)]
    pub rust_client: Option<String>,
}

/// Number of `.jar` files directly inside `mods/`.
pub async fn count_mods(paths: &Paths, id: &str) -> u32 {
    let Ok(dir) = paths.game_dir(id).map(|d| d.join("mods")) else {
        return 0;
    };
    let Ok(mut rd) = tokio::fs::read_dir(dir).await else {
        return 0;
    };
    let mut n = 0u32;
    while let Ok(Some(e)) = rd.next_entry().await {
        let is_jar = e
            .path()
            .extension()
            .is_some_and(|x| x.eq_ignore_ascii_case("jar"));
        let ours = e.file_name().to_str() == Some(crate::invitesmod::FILE_NAME);
        if is_jar && !ours && e.file_type().await.map(|t| t.is_file()).unwrap_or(false) {
            n += 1;
        }
    }
    n
}

fn slugify(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    let s: String = trimmed.chars().take(40).collect();
    if s.is_empty() {
        "instance".into()
    } else {
        s
    }
}

/// Marks an instance that is only a work area: it is left out of the list.
const STAGING_MARK: &str = "staging";

pub async fn mark_staging(paths: &Paths, id: &str) -> Result<()> {
    Ok(tokio::fs::write(paths.instance_dir(id)?.join(STAGING_MARK), b"").await?)
}

/// Marks an instance whose files are still being copied from another launcher. It has its own name so
/// that the clean-up of pack updates never removes an import in progress.
const IMPORT_MARK: &str = "importing";

pub async fn mark_importing(paths: &Paths, id: &str) -> Result<()> {
    Ok(tokio::fs::write(paths.instance_dir(id)?.join(IMPORT_MARK), b"").await?)
}

pub async fn unmark_importing(paths: &Paths, id: &str) -> Result<()> {
    Ok(tokio::fs::remove_file(paths.instance_dir(id)?.join(IMPORT_MARK)).await?)
}

pub async fn importing_ids(paths: &Paths) -> Vec<String> {
    marked_ids(paths, IMPORT_MARK).await
}

pub async fn staging_ids(paths: &Paths) -> Vec<String> {
    marked_ids(paths, STAGING_MARK).await
}

async fn marked_ids(paths: &Paths, mark: &str) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(mut rd) = tokio::fs::read_dir(paths.instances()).await else { return out };
    while let Ok(Some(e)) = rd.next_entry().await {
        if e.path().join(mark).exists() {
            out.push(e.file_name().to_string_lossy().to_string());
        }
    }
    out
}

pub async fn list(paths: &Paths) -> Result<Vec<Instance>> {
    let mut out = Vec::new();
    let mut rd = match tokio::fs::read_dir(paths.instances()).await {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return Err(e.into()),
    };
    while let Some(entry) = rd.next_entry().await? {
        if entry.path().join(STAGING_MARK).exists() || entry.path().join(IMPORT_MARK).exists() {
            continue;
        }
        let file = entry.path().join("instance.json");
        let Ok(bytes) = tokio::fs::read(&file).await else {
            continue;
        };
        match serde_json::from_slice::<Instance>(&bytes) {
            Ok(mut i) => {
                crate::rust_client::apply_runtime(paths, &mut i).await;
                i.mod_count = count_mods(paths, &i.id).await;
                out.push(i);
            }
            Err(e) => tracing::warn!("skipping corrupt {}: {e}", file.display()),
        }
    }
    out.sort_by(|a, b| b.last_played.cmp(&a.last_played).then(b.created.cmp(&a.created)));
    Ok(out)
}

pub async fn get(paths: &Paths, id: &str) -> Result<Instance> {
    let bytes = tokio::fs::read(paths.instance_json(id)?)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => Error::NotFound(format!("instance {id}")),
            _ => e.into(),
        })?;
    let mut inst: Instance = serde_json::from_slice(&bytes)?;
    crate::rust_client::apply_runtime(paths, &mut inst).await;
    inst.mod_count = count_mods(paths, &inst.id).await;
    Ok(inst)
}

pub async fn save(paths: &Paths, inst: &Instance) -> Result<()> {
    validate_instance_id(&inst.id)?;
    let bytes = serde_json::to_vec_pretty(inst)?;
    write_atomic(&paths.instance_json(&inst.id)?, &bytes).await
}

pub async fn create(
    paths: &Paths,
    name: &str,
    mc_version: &str,
    loader: Loader,
    loader_version: Option<String>,
    ram_mb: u32,
) -> Result<Instance> {
    if let Some(v) = &loader_version {
        crate::loader::validate_token(v)?;
    }
    let name = name.trim();
    if name.is_empty() || name.len() > 64 {
        return Err(Error::Invalid("instance name must be 1-64 chars".into()));
    }
    let base = slugify(name);
    let mut id = base.clone();
    let mut n = 2;
    while tokio::fs::try_exists(paths.instance_dir(&id)?).await? {
        id = format!("{base}-{n}");
        n += 1;
    }
    let inst = Instance {
        id,
        name: name.to_string(),
        mc_version: mc_version.to_string(),
        loader,
        loader_version: loader_version.filter(|_| loader != Loader::Vanilla),
        loader_version_id: None,
        ram_mb,
        java_path: None,
        jvm_args: None,
        jvm_preset: JvmPreset::default(),
        perf_profile: None,
        created: now_secs(),
        playtime_secs: 0,
        last_played: None,
        mod_count: 0,
        runtime: crate::rust_client::Runtime::Java,
        rust_client: None,
    };
    tokio::fs::create_dir_all(paths.game_dir(&inst.id)?).await?;
    save(paths, &inst).await?;
    Ok(inst)
}

pub async fn delete(paths: &Paths, id: &str) -> Result<()> {
    let dir = paths.instance_dir(id)?;
    if !tokio::fs::try_exists(&dir).await? {
        return Err(Error::NotFound(format!("instance {id}")));
    }
    crate::removal::remove_dir(paths, &dir).await
}

/// Update mutable fields. `id`, `created`, `playtime_secs` and `last_played` are
/// preserved from disk so a stale UI copy cannot clobber playtime.
pub async fn update(paths: &Paths, new: Instance) -> Result<Instance> {
    let mut cur = get(paths, &new.id).await?;
    if new.name.trim().is_empty() {
        return Err(Error::Invalid("instance name is empty".into()));
    }
    if let Some(v) = &new.loader_version {
        crate::loader::validate_token(v)?;
    }
    let changed = cur.loader != new.loader || cur.mc_version != new.mc_version;
    // A loader/MC change invalidates the old pin unless the caller set a new one.
    let loader_version = if changed && new.loader_version == cur.loader_version {
        None
    } else {
        new.loader_version
    };
    if changed || loader_version != cur.loader_version {
        cur.loader_version_id = None;
    }
    cur.name = new.name;
    cur.mc_version = new.mc_version;
    if cur.runtime == crate::rust_client::Runtime::Rust {
        // No loader, memory or Java to choose: only the name and the version change.
        save(paths, &cur).await?;
        return Ok(cur);
    }
    cur.loader = new.loader;
    cur.loader_version = loader_version;
    cur.ram_mb = new.ram_mb.max(512);
    cur.java_path = new.java_path;
    cur.jvm_args = new.jvm_args;
    cur.jvm_preset = new.jvm_preset;
    cur.perf_profile = new.perf_profile;
    save(paths, &cur).await?;
    Ok(cur)
}

pub async fn record_session(paths: &Paths, id: &str, secs: u64) -> Result<()> {
    let mut cur = get(paths, id).await?;
    cur.playtime_secs += secs;
    cur.last_played = Some(now_secs());
    save(paths, &cur).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs() {
        assert_eq!(slugify("All The Mods 10!"), "all-the-mods-10");
        assert_eq!(slugify("***"), "instance");
        assert_eq!(slugify("Créate+"), "cr-ate");
    }

    #[tokio::test]
    async fn crud_roundtrip() {
        let dir = std::env::temp_dir().join(format!("ll-test-{}", crate::util::now_ms()));
        let paths = Paths::new(dir.clone());
        let a = create(&paths, "My Pack", "1.21.1", Loader::Vanilla, None, 4096).await.expect("create");
        let b = create(&paths, "My Pack", "1.21.1", Loader::Fabric, None, 2048).await.expect("create2");
        assert_eq!(a.id, "my-pack");
        assert_eq!(b.id, "my-pack-2");
        assert_eq!(list(&paths).await.expect("list").len(), 2);
        record_session(&paths, &a.id, 90).await.expect("playtime");
        let mut a2 = get(&paths, &a.id).await.expect("get");
        assert_eq!(a2.playtime_secs, 90);
        a2.playtime_secs = 0;
        a2.ram_mb = 6144;
        let a3 = update(&paths, a2).await.expect("update");
        assert_eq!(a3.playtime_secs, 90);
        assert_eq!(a3.ram_mb, 6144);
        delete(&paths, &a.id).await.expect("delete");
        assert!(get(&paths, &a.id).await.is_err());
        let _ = tokio::fs::remove_dir_all(dir).await;
    }
}
