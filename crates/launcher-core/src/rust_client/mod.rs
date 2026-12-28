//! Instances that run on the Litoral Rust client instead of Java. See `README.md` in this folder.
//!
//! The truth about an instance's runtime lives in a sidecar, `instances/<id>/rust.json`, that older
//! launchers never read nor rewrite: an instance without it is a Java instance, and a launcher that
//! rewrites `instance.json` cannot lose the runtime.

pub mod catalog;
pub mod catalog_sig;
pub mod install;
pub mod launch;
pub mod platform;

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::instance::{self, Instance, Loader};
use crate::paths::Paths;
use crate::util::write_atomic;
use crate::LauncherCore;

pub use catalog::{CatalogView, Client, Policy, Source, Support, Text};
pub use install::{InstallStatus, Phase};

/// What runs the game of an instance.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Runtime {
    #[default]
    Java,
    Rust,
}

impl Runtime {
    pub fn is_java(&self) -> bool {
        *self == Runtime::Java
    }
}

const SIDECAR: &str = "rust.json";
const SIDECAR_SCHEMA: u32 = 1;

/// `instances/<id>/rust.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RustMeta {
    pub schema: u32,
    /// Client id from the catalog.
    pub client: String,
    /// Tag of the client when the instance was made (informative: a launch uses the catalog's tag).
    #[serde(default)]
    pub client_tag: String,
}

fn sidecar_path(paths: &Paths, id: &str) -> Result<std::path::PathBuf> {
    Ok(paths.instance_dir(id)?.join(SIDECAR))
}

/// The sidecar of an instance; `None` for a Java instance. A sidecar nobody can read leaves the
/// instance as Java (what a launcher without this feature would do), with a warning.
pub async fn read_meta(paths: &Paths, id: &str) -> Option<RustMeta> {
    let file = sidecar_path(paths, id).ok()?;
    let bytes = match tokio::fs::read(&file).await {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => {
            tracing::warn!("cannot read {}: {e}", file.display());
            return None;
        }
    };
    match serde_json::from_slice::<RustMeta>(&bytes) {
        Ok(m) if catalog::valid_id(&m.client) => Some(m),
        Ok(m) => {
            tracing::warn!("{} names an invalid client {:?}", file.display(), m.client);
            None
        }
        Err(e) => {
            tracing::warn!("corrupt {}: {e}", file.display());
            None
        }
    }
}

pub async fn write_meta(paths: &Paths, id: &str, meta: &RustMeta) -> Result<()> {
    write_atomic(&sidecar_path(paths, id)?, &serde_json::to_vec_pretty(meta)?).await
}

/// Fills the computed fields of an instance just read from disk.
pub(crate) async fn apply_runtime(paths: &Paths, inst: &mut Instance) {
    match read_meta(paths, &inst.id).await {
        Some(meta) => {
            inst.runtime = Runtime::Rust;
            inst.rust_client = Some(meta.client);
            // Whatever `instance.json` says, a Rust instance has no loader.
            inst.loader = Loader::Vanilla;
            inst.loader_version = None;
            inst.loader_version_id = None;
        }
        None => {
            inst.runtime = Runtime::Java;
            inst.rust_client = None;
        }
    }
}

/// Mods, loaders, memory, Java and sharing exist only on Java instances.
pub fn require_java(inst: &Instance, what: &str) -> Result<()> {
    match inst.runtime {
        Runtime::Java => Ok(()),
        Runtime::Rust => Err(Error::rust(
            "rust_instance_has_no_mods",
            format!("{what} is not available on instances that use the Rust client"),
        )),
    }
}

/// Makes the instance (and its sidecar) of a Rust client. Always vanilla, no pinned loader.
pub async fn create_instance(paths: &Paths, name: &str, mc_version: &str, client: &Client) -> Result<Instance> {
    if !client.versions.iter().any(|v| v.mc == mc_version) {
        return Err(Error::rust(
            "rust_version_unavailable",
            format!("{} has no build for Minecraft {mc_version}", client.name),
        ));
    }
    let mut inst = instance::create(paths, name, mc_version, Loader::Vanilla, None, 1024).await?;
    let meta = RustMeta { schema: SIDECAR_SCHEMA, client: client.id.clone(), client_tag: client.tag.clone() };
    if let Err(e) = write_meta(paths, &inst.id, &meta).await {
        // An instance without its sidecar would pass for a Java one: do not leave it behind.
        let _ = instance::delete(paths, &inst.id).await;
        return Err(e);
    }
    inst.runtime = Runtime::Rust;
    inst.rust_client = Some(client.id.clone());
    Ok(inst)
}

fn is_dir_empty(dir: &Path) -> bool {
    std::fs::read_dir(dir).map(|mut d| d.next().is_none()).unwrap_or(true)
}

/// True until the client has downloaded its game resources into its shared folder.
pub fn first_start(paths: &Paths, client: &str) -> bool {
    is_dir_empty(&paths.rust_shared(client).join("assets"))
}

impl LauncherCore {
    /// The catalog of Rust clients: fresh copy, last good copy, or the one built into the launcher.
    /// `refresh` skips the cache's validity time (a retry from the offline state).
    pub async fn rust_catalog(&self, refresh: bool) -> Result<CatalogView> {
        catalog::load(&self.paths, self.downloader.client(), &Policy::standard(), refresh).await
    }

    async fn rust_client_of(&self, client: &str) -> Result<(Client, CatalogView)> {
        let view = self.rust_catalog(false).await?;
        let found = view.catalog.clients.iter().find(|c| c.id == client).cloned();
        match found {
            Some(c) => Ok((c, view)),
            None => Err(Error::rust("rust_unknown_client", format!("no client named {client} in the catalog"))),
        }
    }

    pub async fn rust_status(&self, client: &str) -> Result<InstallStatus> {
        let (c, _) = self.rust_client_of(client).await?;
        Ok(install::status(&self.paths, &c).await)
    }

    /// Downloads, verifies and installs the client of the catalog. Progress stages: `download`,
    /// `verify`, `extract`, `done`. Pause and cancel come from the core's [`Control`](crate::Control).
    pub async fn rust_install(&self, client: &str, tx: Option<crate::ProgressTx>) -> Result<InstallStatus> {
        let (c, _) = self.rust_client_of(client).await?;
        let policy = Policy::standard();
        let env = install::Env { paths: &self.paths, downloader: &self.downloader, control: &self.control, policy: &policy };
        install::install(&env, &c, tx).await?;
        Ok(install::status(&self.paths, &c).await)
    }

    /// Installs the client again over a damaged copy. `running` is the instance that is playing now
    /// (if any): when it uses this client the call is refused with `rust_client_in_use`. The old copy
    /// stays until the new one is verified and unpacked. Progress stages as in `rust_install`.
    pub async fn rust_reinstall(&self, client: &str, running: Option<&str>, tx: Option<crate::ProgressTx>) -> Result<InstallStatus> {
        let (c, _) = self.rust_client_of(client).await?;
        let running = match running {
            Some(id) => instance::get(&self.paths, id).await.ok(),
            None => None,
        };
        let policy = Policy::standard();
        let env = install::Env { paths: &self.paths, downloader: &self.downloader, control: &self.control, policy: &policy };
        install::reinstall(&env, &c, running.as_ref(), tx).await?;
        Ok(install::status(&self.paths, &c).await)
    }

    pub async fn create_rust_instance(&self, name: &str, mc_version: &str, client: &str) -> Result<Instance> {
        crate::loader::validate_token(mc_version)?;
        let (c, _) = self.rust_client_of(client).await?;
        let inst = create_instance(&self.paths, name, mc_version, &c).await?;
        if self.staging {
            instance::mark_staging(&self.paths, &inst.id).await?;
        }
        Ok(inst)
    }

    /// Fails unless `mc_version` is one the catalog lists for the client.
    pub async fn rust_check_version(&self, client: &str, mc_version: &str) -> Result<()> {
        let (c, _) = self.rust_client_of(client).await?;
        if c.versions.iter().any(|v| v.mc == mc_version) {
            Ok(())
        } else {
            Err(Error::rust("rust_version_unavailable", format!("{} has no build for Minecraft {mc_version}", c.name)))
        }
    }

    /// Fails (code `rust_instance_has_no_mods`) when the instance runs on the Rust client.
    pub async fn require_java_instance(&self, id: &str, what: &str) -> Result<()> {
        let inst = instance::get(&self.paths, id).await?;
        require_java(&inst, what)
    }

    /// Before the window: the client downloads the game resources of the instance's version
    /// (`--install-only`). Progress stage `assets` (`bytes_done` = percent of 100). Errors:
    /// `rust_assets_download_failed` (no network and the like), cancel through the core's `Control`.
    pub async fn rust_prepare(&self, instance_id: &str, tx: Option<crate::ProgressTx>) -> Result<()> {
        let inst = instance::get(&self.paths, instance_id).await?;
        let Some(client_id) = inst.rust_client.clone().filter(|_| inst.runtime == Runtime::Rust) else {
            return Err(Error::Invalid("this instance does not use the Rust client".into()));
        };
        let (c, _) = self.rust_client_of(&client_id).await?;
        launch::preinstall(&self.paths, &inst, &c, &self.control, tx).await
    }

    /// Starts the installed client for a Rust instance. `creds` is the Litoral session; the token is
    /// passed in the environment of the client (never on its command line) and is never logged. Requires [`LauncherCore::rust_install`] first.
    pub async fn rust_launch(
        &self,
        instance_id: &str,
        creds: launch::Credentials,
        join: Option<&str>,
        log_tx: crate::LogTx,
    ) -> Result<launch::RustGame> {
        let inst = instance::get(&self.paths, instance_id).await?;
        let Some(client_id) = inst.rust_client.clone().filter(|_| inst.runtime == Runtime::Rust) else {
            return Err(Error::Invalid("this instance does not use the Rust client".into()));
        };
        let (c, _) = self.rust_client_of(&client_id).await?;
        launch::start(&self.paths, &inst, &c, creds, join, log_tx).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> std::path::PathBuf {
        crate::util::scratch(tag)
    }

    fn client() -> Client {
        let v = catalog::embedded(&Policy::standard()).expect("embedded catalog");
        v.catalog.clients.into_iter().next().expect("one client")
    }

    #[tokio::test]
    async fn an_old_instance_without_sidecar_stays_java() {
        let dir = tmp("old");
        let paths = Paths::new(dir.clone());
        // What a launcher from before this feature wrote: no `runtime`, no `rust.json`.
        let old = serde_json::json!({
            "id": "old-one", "name": "Old", "mc_version": "1.20.1", "loader": "fabric",
            "loader_version": "0.16.0", "ram_mb": 4096, "created": 1, "mod_count": 3
        });
        tokio::fs::create_dir_all(paths.instance_dir("old-one").unwrap()).await.unwrap();
        tokio::fs::write(paths.instance_json("old-one").unwrap(), old.to_string()).await.unwrap();
        let got = instance::get(&paths, "old-one").await.unwrap();
        assert_eq!(got.runtime, Runtime::Java);
        assert_eq!(got.loader, Loader::Fabric);
        assert!(got.rust_client.is_none());
        let listed = instance::list(&paths).await.unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].runtime, Runtime::Java);
        let _ = tokio::fs::remove_dir_all(dir).await;
    }

    #[tokio::test]
    async fn the_runtime_comes_from_the_sidecar_and_survives_a_launcher_that_rewrites_instance_json() {
        let dir = tmp("sidecar");
        let paths = Paths::new(dir.clone());
        let c = client();
        let made = create_instance(&paths, "Rusty", "26.3", &c).await.unwrap();
        assert_eq!(made.runtime, Runtime::Rust);
        assert_eq!(made.loader, Loader::Vanilla);
        // instance.json itself says nothing about the runtime...
        let raw = tokio::fs::read_to_string(paths.instance_json(&made.id).unwrap()).await.unwrap();
        assert!(!raw.contains("runtime") && !raw.contains("rust_client"), "{raw}");
        // ...so an older launcher that rewrites it with only the fields it knows changes nothing.
        let old_view = serde_json::json!({
            "id": made.id, "name": "Renamed", "mc_version": "26.3", "loader": "vanilla",
            "ram_mb": 2048, "created": made.created
        });
        tokio::fs::write(paths.instance_json(&made.id).unwrap(), old_view.to_string()).await.unwrap();
        let got = instance::get(&paths, &made.id).await.unwrap();
        assert_eq!(got.runtime, Runtime::Rust);
        assert_eq!(got.rust_client.as_deref(), Some(c.id.as_str()));
        assert_eq!(got.name, "Renamed");
        // and it is also what `list` reports
        assert_eq!(instance::list(&paths).await.unwrap()[0].runtime, Runtime::Rust);
        let _ = tokio::fs::remove_dir_all(dir).await;
    }

    #[tokio::test]
    async fn a_loader_written_into_a_rust_instance_is_ignored() {
        let dir = tmp("loader");
        let paths = Paths::new(dir.clone());
        let made = create_instance(&paths, "Rusty", "26.3", &client()).await.unwrap();
        let mut tampered = instance::get(&paths, &made.id).await.unwrap();
        tampered.loader = Loader::Fabric;
        tampered.loader_version = Some("0.1".into());
        // `update` goes through the same read, so the loader never sticks.
        let saved = instance::update(&paths, tampered).await.unwrap();
        assert_eq!(saved.loader, Loader::Vanilla);
        assert_eq!(saved.loader_version, None);
        let _ = tokio::fs::remove_dir_all(dir).await;
    }

    #[tokio::test]
    async fn an_unreadable_sidecar_leaves_the_instance_java() {
        let dir = tmp("corrupt");
        let paths = Paths::new(dir.clone());
        let made = instance::create(&paths, "Plain", "1.21.1", Loader::Vanilla, None, 2048).await.unwrap();
        tokio::fs::write(sidecar_path(&paths, &made.id).unwrap(), b"{not json").await.unwrap();
        assert_eq!(instance::get(&paths, &made.id).await.unwrap().runtime, Runtime::Java);
        tokio::fs::write(sidecar_path(&paths, &made.id).unwrap(), br#"{"schema":1,"client":"../evil"}"#).await.unwrap();
        assert_eq!(instance::get(&paths, &made.id).await.unwrap().runtime, Runtime::Java);
        let _ = tokio::fs::remove_dir_all(dir).await;
    }

    #[tokio::test]
    async fn a_version_the_catalog_does_not_list_cannot_be_created() {
        let dir = tmp("badver");
        let paths = Paths::new(dir.clone());
        let err = create_instance(&paths, "Rusty", "1.8.9", &client()).await.unwrap_err();
        assert!(err.is_rust("rust_version_unavailable"), "{err}");
        assert!(instance::list(&paths).await.unwrap().is_empty(), "nothing is left behind");
        let _ = tokio::fs::remove_dir_all(dir).await;
    }

    #[tokio::test]
    async fn the_java_guard_turns_mods_loaders_memory_java_and_sharing_away() {
        let dir = tmp("guard");
        let paths = Paths::new(dir.clone());
        let rust = create_instance(&paths, "Rusty", "26.3", &client()).await.unwrap();
        let java = instance::create(&paths, "Plain", "1.21.1", Loader::Vanilla, None, 2048).await.unwrap();
        let e = require_java(&rust, "mods").unwrap_err();
        assert!(e.is_rust("rust_instance_has_no_mods"), "{e}");
        assert!(require_java(&java, "mods").is_ok());
        let _ = tokio::fs::remove_dir_all(dir).await;
    }

    #[test]
    fn the_first_start_is_the_one_without_resources() {
        let dir = tmp("first");
        let paths = Paths::new(dir.clone());
        assert!(first_start(&paths, "litoral-rust-client"));
        std::fs::create_dir_all(paths.rust_shared("litoral-rust-client").join("assets/objects")).unwrap();
        assert!(!first_start(&paths, "litoral-rust-client"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
