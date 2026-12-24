use std::io::Write;
use std::path::PathBuf;

use clap::{Parser, Subcommand};
use launcher_core::{
    AuthProvider, CfKind, CfSort, LauncherCore, LogStream, Loader, OfflineAuth, Progress,
};

#[derive(Parser)]
#[command(name = "launcher-cli", about = "Litoral Launcher CLI")]
struct Cli {
    /// Override the data directory
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// List Minecraft versions (releases by default)
    Versions {
        #[arg(long)]
        all: bool,
    },
    /// Create an instance (vanilla, fabric, quilt, forge or neoforge)
    Create {
        name: String,
        mc_version: String,
        #[arg(long)]
        ram: Option<u32>,
        #[arg(long, default_value = "vanilla")]
        loader: Loader,
        /// Pin a loader build (default: newest stable)
        #[arg(long)]
        loader_version: Option<String>,
    },
    /// List loader builds for a Minecraft version
    LoaderVersions { loader: Loader, mc_version: String },
    /// List instances
    List,
    /// Prepare (download) and launch an instance
    Play {
        id: String,
        #[arg(long, default_value = "Player")]
        user: String,
    },
    /// Search CurseForge (needs an API key: cf-set-key or CURSEFORGE_API_KEY)
    CfSearch {
        kind: CfKind,
        #[arg(default_value = "")]
        query: String,
        #[arg(long)]
        mc: Option<String>,
        #[arg(long)]
        loader: Option<Loader>,
        #[arg(long, default_value = "popularity")]
        sort: CfSort,
        #[arg(long, default_value_t = 0)]
        page: u32,
    },
    /// Install a CurseForge mod (and its required dependencies) into an instance
    CfInstallMod {
        instance: String,
        project_id: u32,
        #[arg(long)]
        file: Option<u32>,
    },
    /// Install a CurseForge modpack as a new instance
    CfInstallPack {
        project_id: u32,
        #[arg(long)]
        file: Option<u32>,
        #[arg(long)]
        name: Option<String>,
    },
    /// Save the CurseForge API key (read from stdin, never echoed)
    CfSetKey,
    /// List tracked mods of an instance
    CfMods { instance: String },
    /// Remove a tracked mod from an instance
    CfRemoveMod { instance: String, project_id: u32 },
    /// Place manually downloaded files (blocked by CurseForge) from a folder
    CfImportManual { instance: String, dir: PathBuf },
    /// Import a Modrinth .mrpack as a new instance
    ImportMrpack {
        file: PathBuf,
        #[arg(long)]
        name: Option<String>,
    },
}

/// Prints install progress (stages pack / instance / mods / overrides).
fn spawn_printer() -> (launcher_core::ProgressTx, tokio::task::JoinHandle<()>) {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Progress>();
    let h = tokio::spawn(async move {
        while let Some(p) = rx.recv().await {
            print_progress(&p);
        }
        println!();
    });
    (tx, h)
}

fn print_blocked(blocked: &[launcher_core::BlockedFile]) {
    if blocked.is_empty() {
        return;
    }
    println!("\n{} file(s) must be downloaded manually (the authors disallow third-party downloads):", blocked.len());
    for b in blocked {
        println!("  {} - {}\n    {}", b.name, b.file_name, b.website_url);
    }
    println!("Download them, then run: cf-import-manual <instance> <folder>");
}

fn print_progress(p: &Progress) {
    if let Some(m) = &p.message {
        println!("\r[{}] {m}", p.stage);
        return;
    }
    let mb = |b: u64| b as f64 / 1_048_576.0;
    print!(
        "\r[{:<9}] files {}/{}  {:.1}/{:.1} MB      ",
        p.stage,
        p.files_done,
        p.files_total,
        mb(p.bytes_done),
        mb(p.bytes_total)
    );
    let _ = std::io::stdout().flush();
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();
    let cli = Cli::parse();
    if let Err(e) = run(cli).await {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

async fn run(cli: Cli) -> launcher_core::Result<()> {
    let core = LauncherCore::new(cli.data_dir).await?;
    match cli.cmd {
        Cmd::Versions { all } => {
            for v in core.list_versions().await? {
                if all || v.kind == "release" {
                    println!("{:<12} {}", v.id, v.kind);
                }
            }
        }
        Cmd::Create {
            name,
            mc_version,
            ram,
            loader,
            loader_version,
        } => {
            let inst = core
                .create_instance_with(&name, &mc_version, loader, loader_version, ram)
                .await?;
            println!("created {} ({} {} {} MB)", inst.id, inst.mc_version, inst.loader, inst.ram_mb);
        }
        Cmd::LoaderVersions { loader, mc_version } => {
            for v in core.list_loader_versions(loader, &mc_version).await? {
                println!("{}{}", v.version, if v.stable { "" } else { "  (unstable)" });
            }
        }
        Cmd::List => {
            for i in core.list_instances().await? {
                println!(
                    "{:<20} {:<10} {:<9} {:>6} MB  {:>3} mods  played {}s",
                    i.id, i.mc_version, i.loader, i.ram_mb, i.mod_count, i.playtime_secs
                );
            }
        }
        Cmd::Play { id, user } => {
            let session = OfflineAuth::new(user)?.authenticate().await?;
            let (ptx, mut prx) = tokio::sync::mpsc::unbounded_channel();
            let printer = tokio::spawn(async move {
                while let Some(p) = prx.recv().await {
                    print_progress(&p);
                }
            });
            let info = core.prepare(&id, ptx).await?;
            let _ = printer.await;
            println!("\nready: java {} ({})", info.java_major, info.java_path.display());

            let (ltx, mut lrx) = tokio::sync::mpsc::unbounded_channel();
            let game = core.launch(&id, session, ltx).await?;
            println!("pid {}", game.pid());
            let g2 = game.clone();
            tokio::spawn(async move {
                if tokio::signal::ctrl_c().await.is_ok() {
                    let _ = g2.kill();
                }
            });
            while let Some(l) = lrx.recv().await {
                match l.stream {
                    LogStream::Stderr => eprintln!("{}", l.line),
                    _ => println!("{}", l.line),
                }
            }
            let exit = game.wait().await?;
            println!("exit {:?}, played {}s", exit.code, exit.playtime_secs);
        }
        Cmd::CfSearch { kind, query, mc, loader, sort, page } => {
            let r = core.cf_search(kind, &query, mc.as_deref(), loader, sort, page).await?;
            println!("{} result(s), page {page}", r.total);
            for p in r.projects {
                println!("{:>8}  {:<40} {:>12} dl  by {}", p.id, p.name, p.download_count, p.author);
            }
        }
        Cmd::CfInstallMod { instance, project_id, file } => {
            let (tx, printer) = spawn_printer();
            let r = core.cf_install_mod(&instance, project_id, file, Some(tx)).await?;
            let _ = printer.await;
            for m in &r.installed {
                println!("installed {} ({}){}", m.project_name, m.file_name, if m.auto_dependency { "  [dependency]" } else { "" });
            }
            for f in &r.failed_files {
                println!("FAILED {} : {}", f.name, f.reason);
            }
            for d in &r.unresolved_dependencies {
                println!("no compatible file for required dependency {d}");
            }
            print_blocked(&r.blocked_files);
        }
        Cmd::CfInstallPack { project_id, file, name } => {
            let (tx, printer) = spawn_printer();
            let r = core.cf_install_modpack(project_id, file, name.as_deref(), Some(tx)).await?;
            let _ = printer.await;
            println!(
                "created {} ({} {} {}), {}/{} files installed",
                r.instance.id, r.instance.mc_version, r.instance.loader, r.pack_name, r.installed, r.total
            );
            for f in &r.failed_files {
                println!("FAILED {} : {}", f.name, f.reason);
            }
            print_blocked(&r.blocked_files);
        }
        Cmd::CfSetKey => {
            let mut key = String::new();
            std::io::stdin().read_line(&mut key)?;
            core.cf_set_key(key.trim()).await?;
            println!("CurseForge key saved");
        }
        Cmd::CfMods { instance } => {
            for m in core.cf_list_installed_mods(&instance).await? {
                println!("{:>8}  {:<36} {}{}", m.project_id, m.project_name, m.file_name, if m.auto_dependency { "  [dependency]" } else { "" });
            }
        }
        Cmd::CfRemoveMod { instance, project_id } => {
            let m = core.cf_remove_mod(&instance, project_id).await?;
            println!("removed {} ({})", m.project_name, m.file_name);
        }
        Cmd::CfImportManual { instance, dir } => {
            let r = core.cf_import_manual_files(&instance, &dir).await?;
            for m in &r.imported {
                println!("imported {} ({})", m.project_name, m.file_name);
            }
            print_blocked(&r.remaining);
        }
        Cmd::ImportMrpack { file, name } => {
            let (tx, printer) = spawn_printer();
            let r = core.install_mrpack(&file, name.as_deref(), Some(tx)).await?;
            let _ = printer.await;
            println!("created {} ({} {}), {}/{} files", r.instance.id, r.instance.mc_version, r.instance.loader, r.installed, r.total);
            for f in &r.failed_files {
                println!("FAILED {} : {}", f.name, f.reason);
            }
        }
    }
    Ok(())
}
