//! Litoral Launcher core: vanilla download, Java management, offline auth and launch.

pub mod assets;
pub mod backups;
pub mod calls;
pub mod control;
pub mod profiles;
pub mod share;
pub mod shared;
pub mod auth;
pub mod chat;
pub mod communities;
pub mod curseforge;
pub mod diagnosis;
pub mod help;
pub mod redact;
pub mod report;
pub mod download;
pub mod error;
pub mod forward;
pub mod friend_invites;
mod friend_skins;
pub use friend_skins::persist_in as persist_skins_in;
pub mod friends;
pub mod hosting;
pub mod import;
pub mod lan;
pub mod screenshots;
pub mod tunnel;
pub mod instance;
pub mod invitesmod;
pub mod java;
pub mod join;
pub mod keeper;
pub mod jvm_flags;
pub mod launch;
pub mod localapi;
pub mod loader;
pub mod manifest;
#[cfg(test)]
mod mock;
pub mod paths;
pub mod system;
pub mod yggdrasil;
mod removal;
pub mod rust_client;
pub mod serverfiles;
pub mod serversync;
pub mod server_panel;
pub mod server_watch;
pub mod server_schedule;
pub mod software;
mod software_kind;
mod modmeta;
pub mod fixes;
mod util;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

pub use auth::{offline_uuid, AuthProvider, AuthlibLaunch, OfflineAuth, Session};
pub use curseforge::{
    BlockedFile, CfClient, CfFile, CfKind, CfProject, CfSearchResult, CfSort, FailedFile, InstalledMod,
    ManualImportResult, ModBackupInfo, MrUpdateResult, Orphan, PackStatus, PackUpdateResult, PackVersion, ModInstallResult, ModUpdate, ModUpdateOutcome, ModUpdateResult,
    ModpackInstallResult,
};
pub use control::Control;
pub use download::{Progress, ProgressTx};
pub use backups::WorldBackup;
pub use error::{Error, Result};
pub use profiles::{java_major_for, recommend, recommend_all, PerfProfile, Recommendation};
pub use instance::{Instance, Loader};
pub use rust_client::Runtime;
pub use import::{ImportCandidate, ImportDone, ImportPreview, ImportScan, ImportSource};
pub use java::JavaInstall;
pub use jvm_flags::{auto_preset, build_flags, is_low_end, JvmPreset};
pub use loader::LoaderVersion;
pub use launch::{ExitInfo, LogLine, LogStream, LogTx, RunningGame};
pub use manifest::VersionEntry;
/// Litoral's own tunnel (host side); `tunnel` keeps the playit.gg alternative.
pub use litoral_relay::client as relay;
pub use paths::Paths;
pub use system::{cpu_cores, total_ram_mb};

use download::{DownloadTask, Downloader, Tracker};

/// Result of `prepare`: everything needed to launch is on disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedInfo {
    pub version_id: String,
    pub java_path: PathBuf,
    pub java_major: u32,
}

/// Facade over the whole core. Cheap to clone (share it in Tauri state).
#[derive(Clone)]
pub struct LauncherCore {
    paths: Paths,
    downloader: Downloader,
    cf: CfClient,
    /// Modrinth API root (tests point it at a local mock server).
    modrinth_base: String,
    /// The in-game invites mod is wanted (set while a Litoral account is signed in).
    invites_mod: Arc<AtomicBool>,
    /// Pause / cancel of the install this copy of the core is running.
    control: Control,
    /// Instances created by this copy stay hidden (the staging side of a modpack update).
    staging: bool,
    /// Program that keeps hosted servers up; `None` runs this executable.
    keeper_exe: Option<PathBuf>,
    /// Where Paper and Purpur are downloaded from.
    software_apis: software::SoftwareApis,
}

impl LauncherCore {
    /// `data_dir = None` uses the platform default (`%APPDATA%/LitoralLauncher`).
    pub async fn new(data_dir: Option<PathBuf>) -> Result<Self> {
        let root = match data_dir {
            Some(d) => d,
            None => Paths::default_root()?,
        };
        let paths = Paths::new(root);
        paths.ensure_base().await?;
        let client = reqwest::Client::builder()
            .user_agent(format!("{}/{}", launch::LAUNCHER_NAME, launch::LAUNCHER_VERSION))
            .connect_timeout(Duration::from_secs(15))
            // No total timeout: a big pack on a slow line takes longer than any fixed limit.
            // A transfer that stops sending data still fails.
            .read_timeout(Duration::from_secs(60))
            .build()?;
        let cf = CfClient::new(paths.root())?;
        let resume = paths.cache().join("resume");
        Ok(Self {
            paths,
            downloader: Downloader::new(client).with_resume_dir(resume),
            cf,
            modrinth_base: curseforge::MODRINTH_API.to_string(),
            invites_mod: Arc::new(AtomicBool::new(false)),
            control: Control::default(),
            staging: false,
            keeper_exe: None,
            software_apis: software::SoftwareApis::default(),
        })
    }

    /// Where the program that keeps hosted servers up lives (see [`keeper`]).
    pub fn with_keeper_exe(mut self, exe: PathBuf) -> Self {
        self.keeper_exe = Some(exe);
        self
    }

    /// A copy whose installs and downloads obey `control`.
    pub fn with_control(&self, control: Control) -> Self {
        let mut c = self.clone();
        c.downloader = c.downloader.with_control(control.clone());
        c.control = control;
        c
    }

    /// Replace the CurseForge client (tests point it at a local mock server).
    pub fn with_curseforge(mut self, cf: CfClient) -> Self {
        self.cf = cf;
        self
    }

    /// Point the Modrinth catalog at another API root (tests).
    pub fn with_modrinth_base(mut self, base: &str) -> Self {
        self.modrinth_base = base.trim_end_matches('/').to_string();
        self
    }

    pub fn curseforge(&self) -> &CfClient {
        &self.cf
    }

    /// Turns the in-game invites mod on or off for the next launches (on while a Litoral account is signed in).
    pub fn set_invites_mod(&self, on: bool) {
        self.invites_mod.store(on, Ordering::Relaxed);
    }

    pub fn paths(&self) -> &Paths {
        &self.paths
    }

    pub fn total_ram_mb(&self) -> u64 {
        system::total_ram_mb()
    }

    // ----- versions / java -----

    /// All Minecraft versions (releases, snapshots, old_*), newest first.
    pub async fn list_versions(&self) -> Result<Vec<VersionEntry>> {
        Ok(manifest::fetch_manifest(&self.downloader, &self.paths).await?.versions)
    }

    pub async fn detect_java(&self) -> Vec<JavaInstall> {
        java::detect_installed(&self.paths).await
    }

    // ----- instances -----

    pub async fn list_instances(&self) -> Result<Vec<Instance>> {
        instance::list(&self.paths).await
    }

    pub async fn get_instance(&self, id: &str) -> Result<Instance> {
        instance::get(&self.paths, id).await
    }

    /// `ram_mb = None` picks half of system RAM clamped to 1-4 GB.
    pub async fn create_instance(
        &self,
        name: &str,
        mc_version: &str,
        loader: Loader,
        ram_mb: Option<u32>,
    ) -> Result<Instance> {
        self.create_instance_with(name, mc_version, loader, None, ram_mb).await
    }

    /// Like `create_instance`, pinning a loader build (`None` = newest stable at first prepare).
    pub async fn create_instance_with(
        &self,
        name: &str,
        mc_version: &str,
        loader: Loader,
        loader_version: Option<String>,
        ram_mb: Option<u32>,
    ) -> Result<Instance> {
        loader::validate_token(mc_version)?;
        let ram = ram_mb.unwrap_or_else(|| {
            let half = (system::total_ram_mb() / 2).clamp(1024, 4096) as u32;
            half / 256 * 256
        });
        let inst = instance::create(&self.paths, name, mc_version, loader, loader_version, ram.max(512)).await?;
        if self.staging {
            instance::mark_staging(&self.paths, &inst.id).await?;
        }
        Ok(inst)
    }

    /// Loader builds available for an MC version, newest first (cached 1 h, stale on offline).
    pub async fn list_loader_versions(&self, loader: Loader, mc_version: &str) -> Result<Vec<LoaderVersion>> {
        loader::list_versions(&self.downloader, &self.paths, loader, mc_version).await
    }

    /// Minecraft versions this loader can be installed on (cached 1 h). `None` = any.
    pub async fn loader_game_versions(&self, loader: Loader) -> Result<Option<Vec<String>>> {
        loader::game_versions(&self.downloader, &self.paths, loader).await
    }

    pub async fn update_instance(&self, inst: Instance) -> Result<Instance> {
        instance::update(&self.paths, inst).await
    }

    pub async fn delete_instance(&self, id: &str) -> Result<()> {
        instance::delete(&self.paths, id).await
    }

    // ----- prepare / launch -----

    /// Instance Java override, else a suitable installed Java, else (when `download`)
    /// Mojang's runtime.
    async fn pick_java(
        &self,
        inst: &Instance,
        version: &manifest::VersionJson,
        download: Option<ProgressTx>,
    ) -> Result<JavaInstall> {
        let required = version.required_java_major();
        if let Some(p) = inst.java_path.as_ref().filter(|p| p.is_file()) {
            let major = java::detect_installed(&self.paths)
                .await
                .into_iter()
                .find(|j| &j.path == p)
                .map(|j| j.major)
                .unwrap_or(required);
            return Ok(JavaInstall { path: p.clone(), major });
        }
        match download {
            Some(tx) => {
                java::ensure_java(&self.downloader, &self.paths, required, version.java_component(), Some(tx)).await
            }
            None => java::find_java(&self.paths, required)
                .await
                .ok_or_else(|| Error::Java(format!("no Java {required} found (run prepare first)"))),
        }
    }

    /// Download and verify everything the instance needs: client jar, loader (Fabric
    /// profile or Forge/NeoForge installer), libraries, assets and Java. Progress
    /// stages: "loader", "libraries", "assets", "java".
    pub async fn prepare(&self, instance_id: &str, progress_tx: ProgressTx) -> Result<PreparedInfo> {
        self.require_java_instance(instance_id, "a Java launch").await?;
        let mut inst = instance::get(&self.paths, instance_id).await?;
        self.paths.ensure_base().await?;
        let dl = &self.downloader;
        let base = manifest::load_version(dl, &self.paths, &inst.mc_version).await?;
        // Vanilla starts through Fabric Loader when the invites mod is wanted; the saved instance stays vanilla.
        let wanted = self.invites_mod.load(Ordering::Relaxed);
        let real_loader = inst.loader;
        inst.loader = invitesmod::effective_loader(&inst, wanted);

        let version = if inst.loader == Loader::Vanilla {
            base
        } else {
            // Installers need Java and the vanilla client jar before they run.
            let java = self.pick_java(&inst, &base, Some(progress_tx.clone())).await?;
            dl.download_file(
                &base.downloads.client.url,
                &self.paths.client_jar(&base.id)?,
                Some(&base.downloads.client.sha1),
                Some(base.downloads.client.size),
            )
            .await?;
            let installed = loader::ensure_loader(
                dl,
                &self.paths,
                inst.loader,
                &inst.mc_version,
                inst.loader_version.as_deref(),
                &java.path,
                Some(&progress_tx),
            )
            .await?;
            if inst.loader_version.as_deref() != Some(installed.loader_version.as_str())
                || inst.loader_version_id.as_deref() != Some(installed.version_id.as_str())
            {
                inst.loader_version = Some(installed.loader_version);
                inst.loader_version_id = Some(installed.version_id.clone());
                let mut saved = inst.clone();
                saved.loader = real_loader;
                instance::save(&self.paths, &saved).await?;
            }
            manifest::load_version(dl, &self.paths, &installed.version_id).await?
        };

        let client = &version.downloads.client;
        let mut tasks = vec![DownloadTask {
            url: client.url.clone(),
            path: self.paths.client_jar(&version.base_id)?,
            sha1: Some(client.sha1.clone()),
            size: Some(client.size),
        }];
        for lib in version.libraries.iter().filter(|l| l.applicable()) {
            for f in [lib.artifact(), lib.native_file()].into_iter().flatten() {
                let path = Paths::join_safe(&self.paths.libraries(), &f.path)?;
                if f.url.is_empty() {
                    // Produced by the loader installer: must already be there.
                    if !path.is_file() {
                        return Err(Error::NotFound(format!(
                            "library {} (loader install incomplete; reinstall the loader)",
                            lib.name
                        )));
                    }
                    continue;
                }
                tasks.push(DownloadTask { url: f.url, path, sha1: f.sha1, size: f.size });
            }
        }
        dl.download_all(tasks, Tracker::new("libraries", Some(progress_tx.clone())))
            .await?;

        let game_dir = self.paths.game_dir(&inst.id)?;
        assets::ensure_assets(dl, &self.paths, &version.asset_index, &game_dir, Some(progress_tx.clone()))
            .await?;

        let java = self.pick_java(&inst, &version, Some(progress_tx)).await?;
        Ok(PreparedInfo {
            version_id: version.id,
            java_path: java.path,
            java_major: java.major,
        })
    }

    /// Spawn the game. Stdout/stderr lines are streamed to `log_tx`.
    /// Requires a previous successful `prepare`.
    pub async fn launch(&self, instance_id: &str, session: Session, log_tx: LogTx) -> Result<RunningGame> {
        self.launch_with(instance_id, session, Vec::new(), log_tx).await
    }

    /// Like `launch`, with extra JVM arguments (the local API address for the invites mod).
    pub async fn launch_with(&self, instance_id: &str, session: Session, extra_jvm: Vec<String>, log_tx: LogTx) -> Result<RunningGame> {
        self.launch_joining(instance_id, session, extra_jvm, None, log_tx).await
    }

    /// Like `launch_with`, opening straight into the server at `join`.
    pub async fn launch_joining(&self, instance_id: &str, session: Session, extra_jvm: Vec<String>, join: Option<&str>, log_tx: LogTx) -> Result<RunningGame> {
        self.require_java_instance(instance_id, "a Java launch").await?;
        let mut inst = instance::get(&self.paths, instance_id).await?;
        let wanted = self.invites_mod.load(Ordering::Relaxed);
        let mut extra_jvm = extra_jvm;
        extra_jvm.extend(invitesmod::install(&self.paths, &self.paths.game_dir(&inst.id)?, &inst, wanted).await?);
        inst.loader = invitesmod::effective_loader(&inst, wanted);
        let version_id = match inst.loader {
            Loader::Vanilla => inst.mc_version.clone(),
            _ => inst
                .loader_version_id
                .clone()
                .ok_or_else(|| Error::NotFound(format!("{} not installed (run prepare first)", inst.loader)))?,
        };
        let version = manifest::load_version(&self.downloader, &self.paths, &version_id).await?;
        let java = self.pick_java(&inst, &version, None).await?;
        launch::launch_game(
            launch::LaunchInput {
                paths: &self.paths,
                instance: &inst,
                session: &session,
                version: &version,
                java: &java.path,
                java_major: java.major,
                extra_jvm: &extra_jvm,
                join,
            },
            log_tx,
        )
        .await
    }

    // ----- hosted servers & tunnel -----

    pub async fn server_list(&self) -> Result<Vec<hosting::HostedServer>> {
        hosting::list(&self.paths).await
    }

    /// Sets a server up: the vanilla server jar and, when made from a modded instance, the
    /// matching server loader and mods.
    pub async fn server_create(&self, mut req: hosting::NewServer, progress: Option<ProgressTx>) -> Result<hosting::HostedServer> {
        let source = match req.instance_id.as_deref() {
            Some(id) => Some(instance::get(&self.paths, id).await?),
            None => None,
        };
        if !req.software.is_vanilla() {
            return self.plugin_server_create(req, progress).await;
        }
        if let Some(inst) = &source {
            req.mc_version = inst.mc_version.clone();
        }
        let version = manifest::load_version(&self.downloader, &self.paths, &req.mc_version).await?;
        let jar = version
            .downloads
            .server
            .clone()
            .ok_or_else(|| Error::Invalid(format!("Minecraft {} has no server download", req.mc_version)))?;
        let server = hosting::create(&self.downloader, &self.paths, req, &jar, progress.clone()).await?;
        let Some(inst) = source.filter(|i| i.loader != Loader::Vanilla) else { return Ok(server) };
        let id = server.id.clone();
        let _hidden = hosting::Installing::hide(hosting::server_dir(&self.paths, &id)?);
        let made = self.make_modded_server(server, &inst, &version, progress).await;
        if made.is_err() {
            let dir = hosting::server_dir(&self.paths, &id)?;
            hosting::stop_leftovers(&dir, &id).await;
            if let Err(e) = removal::remove_dir(&self.paths, &dir).await {
                tracing::warn!("could not remove the unfinished server {id}: {e}");
            }
        }
        made
    }

    /// Deletes the folder and, if the launcher is linked to playit, the server's tunnel (best effort).
    pub async fn server_delete(&self, id: &str) -> Result<()> {
        hosting::get(&self.paths, id).await?;
        let _ = tunnel::close_tunnel(&self.playit(), &self.paths, id).await;
        hosting::delete(&self.paths, id).await
    }

    /// Starts the server process. `api_root` is the Litoral account server, needed for Litoral-only servers.
    pub async fn server_start(
        &self,
        id: &str,
        api_root: Option<&str>,
        log_tx: LogTx,
        progress: Option<ProgressTx>,
    ) -> Result<hosting::RunningServer> {
        let server = hosting::get(&self.paths, id).await?;
        // Out-of-date mods are not a reason to keep the server from starting.
        if server.source_instance_id.is_some() {
            match self.server_sync_mods(id, None).await {
                Ok(r) => launch::emit(&log_tx, LogStream::Launcher, r.summary()),
                Err(e) => launch::emit(&log_tx, LogStream::Launcher, format!("Mods were not synced: {e}")),
            }
        }
        let server = hosting::get(&self.paths, id).await?;
        let version = manifest::load_version(&self.downloader, &self.paths, &server.mc_version).await?;
        let needed = version.required_java_major();
        // Mojang's runtime name only matches the version's own Java.
        let (major, component) = match server.java_major.filter(|m| *m > needed) {
            Some(m) => (m, None),
            None => (needed, version.java_component()),
        };
        let java = java::ensure_java(&self.downloader, &self.paths, major, component, progress.clone()).await?;
        let injector = if server.litoral_only && api_root.is_some() {
            Some(yggdrasil::ensure_injector(&self.paths, self.downloader.client(), yggdrasil::INJECTOR_SOURCES).await?)
        } else {
            None
        };
        // A vanilla server whose jar was deleted gets it downloaded again.
        let jar = hosting::jar_path(&hosting::server_dir(&self.paths, id)?);
        if !server.software.is_vanilla() {
            self.restore_server_jar(&server, progress.clone()).await?;
        } else if server.loader == Loader::Vanilla && !jar.exists() {
            if let Some(file) = version.downloads.server.as_ref() {
                let sha1 = (!file.sha1.is_empty()).then(|| file.sha1.clone());
                let task = download::DownloadTask { url: file.url.clone(), path: jar, sha1, size: (file.size > 0).then_some(file.size) };
                self.downloader.download_all(vec![task], download::Tracker::new("server", progress.clone())).await?;
            }
        }
        // A loader whose files are missing (interrupted install, deleted by hand) is installed again.
        self.ensure_server_loader(&server, &java.path, progress).await?;
        let authlib = injector.as_deref().zip(api_root);
        let keeper = match &self.keeper_exe {
            Some(exe) => exe.clone(),
            None => std::env::current_exe()?,
        };
        hosting::start(&self.paths, &server, &keeper, &java.path, java.major, authlib, log_tx).await
    }

    /// Makes sure a Java of this major is on disk (downloads Mojang's runtime if none is found).
    pub async fn ensure_java_major(&self, major: u32, tx: Option<ProgressTx>) -> Result<JavaInstall> {
        java::ensure_java(&self.downloader, &self.paths, major, None, tx).await
    }

    pub fn playit(&self) -> tunnel::Playit {
        tunnel::Playit::new(self.downloader.client().clone())
    }

    pub async fn tunnel_daemon_path(&self) -> Result<PathBuf> {
        tunnel::ensure_daemon(self.downloader.client(), &self.paths).await
    }
}
