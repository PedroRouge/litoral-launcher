use std::path::{Component, Path, PathBuf};

use crate::error::{Error, Result};

/// Layout of the launcher data directory. Libraries, assets, versions and
/// runtimes are shared across instances (the dedup/cache layer).
#[derive(Debug, Clone)]
pub struct Paths {
    root: PathBuf,
}

impl Paths {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }

    /// `%APPDATA%/LitoralLauncher` on Windows, `~/.local/share/litoral-launcher` elsewhere.
    pub fn default_root() -> Result<PathBuf> {
        let base = dirs::data_dir()
            .ok_or_else(|| Error::NotFound("platform data directory".into()))?;
        let name = if cfg!(windows) {
            "LitoralLauncher"
        } else {
            "litoral-launcher"
        };
        Ok(base.join(name))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
    pub fn libraries(&self) -> PathBuf {
        self.root.join("libraries")
    }
    pub fn assets(&self) -> PathBuf {
        self.root.join("assets")
    }
    pub fn assets_indexes(&self) -> PathBuf {
        self.assets().join("indexes")
    }
    pub fn assets_objects(&self) -> PathBuf {
        self.assets().join("objects")
    }
    pub fn assets_virtual(&self, index_id: &str) -> PathBuf {
        self.assets().join("virtual").join(sanitize_component(index_id))
    }
    pub fn versions(&self) -> PathBuf {
        self.root.join("versions")
    }
    pub fn runtimes(&self) -> PathBuf {
        self.root.join("runtimes")
    }
    /// Verified third-party game clients: `runtimes/rust/<client>/<tag>/`.
    pub fn rust_runtimes(&self) -> PathBuf {
        self.runtimes().join("rust")
    }
    /// Assets and versions the Rust client keeps for itself (it lays them out its own way): `rust/<client>/`.
    pub fn rust_shared(&self, client: &str) -> PathBuf {
        self.root.join("rust").join(sanitize_component(client))
    }
    pub fn instances(&self) -> PathBuf {
        self.root.join("instances")
    }
    /// Installer jars and installed-loader markers.
    pub fn loaders(&self) -> PathBuf {
        self.root.join("loaders")
    }
    /// Small API response cache (loader version lists).
    pub fn cache(&self) -> PathBuf {
        self.root.join("cache")
    }
    pub fn manifest_cache(&self) -> PathBuf {
        self.versions().join("version_manifest_v2.json")
    }

    /// Version ids come from the network: never trust them as path components.
    pub fn version_dir(&self, version_id: &str) -> Result<PathBuf> {
        validate_version_id(version_id)?;
        Ok(self.versions().join(version_id))
    }
    pub fn version_json(&self, version_id: &str) -> Result<PathBuf> {
        Ok(self.version_dir(version_id)?.join(format!("{version_id}.json")))
    }
    pub fn client_jar(&self, version_id: &str) -> Result<PathBuf> {
        Ok(self.version_dir(version_id)?.join(format!("{version_id}.jar")))
    }

    pub fn instance_dir(&self, id: &str) -> Result<PathBuf> {
        validate_instance_id(id)?;
        Ok(self.instances().join(id))
    }
    pub fn instance_json(&self, id: &str) -> Result<PathBuf> {
        Ok(self.instance_dir(id)?.join("instance.json"))
    }
    /// The `.minecraft` equivalent of an instance.
    pub fn game_dir(&self, id: &str) -> Result<PathBuf> {
        Ok(self.instance_dir(id)?.join("minecraft"))
    }
    pub fn natives_dir(&self, id: &str) -> Result<PathBuf> {
        Ok(self.instance_dir(id)?.join("natives"))
    }

    /// Resolve a relative path from a manifest under `base`, rejecting traversal.
    pub fn join_safe(base: &Path, rel: &str) -> Result<PathBuf> {
        let rel_path = Path::new(rel);
        for c in rel_path.components() {
            match c {
                Component::Normal(_) | Component::CurDir => {}
                _ => return Err(Error::Invalid(format!("unsafe path: {rel}"))),
            }
        }
        Ok(base.join(rel_path))
    }

    pub async fn ensure_base(&self) -> Result<()> {
        for d in [
            self.libraries(),
            self.assets_indexes(),
            self.assets_objects(),
            self.versions(),
            self.runtimes(),
            self.instances(),
        ] {
            tokio::fs::create_dir_all(d).await?;
        }
        Ok(())
    }
}

pub fn validate_instance_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok {
        Ok(())
    } else {
        Err(Error::Invalid(format!("bad instance id: {id}")))
    }
}

fn validate_version_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 128
        && id != "."
        && id != ".."
        && !id.contains(['/', '\\', ':', '\0']);
    if ok {
        Ok(())
    } else {
        Err(Error::Invalid(format!("bad version id: {id}")))
    }
}

fn sanitize_component(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_traversal() {
        let p = Paths::new(PathBuf::from("/x"));
        assert!(p.instance_dir("../evil").is_err());
        assert!(p.version_dir("..").is_err());
        assert!(p.instance_dir("ok-1_a").is_ok());
        assert!(Paths::join_safe(Path::new("/x"), "a/../b").is_err());
        assert!(Paths::join_safe(Path::new("/x"), "a/b.jar").is_ok());
    }
}
