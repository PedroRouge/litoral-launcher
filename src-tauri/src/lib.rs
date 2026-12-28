// The real engine is reached only through ridge.rs.
use launcher_core as _;

mod background;
mod bridge;
mod calls;
mod chat;
mod communities;
mod commands;
mod events;
mod external;
mod help;
mod hosting_offer;
mod ingame;
mod invite_links;
mod model;
mod report;
mod rust_client;
mod server_copies;
mod server_extras;
mod server_timers;
mod server_progress;
mod server_stats;
mod servers;
mod shared;
mod sleep;
mod state;
mod tray;

use tauri::{Manager, RunEvent};

/// The webview keeps `localStorage` (settings, accounts, language) under
/// `%LOCALAPPDATA%\<identifier>`. The identifier changed with the rename, so the
/// old folder is moved once, before the webview starts, to keep that data.
#[cfg(windows)]
fn migrate_webview_data() {
    const OLD_ID: &str = "app.mclauncher.desktop";
    const NEW_ID: &str = "app.litorallabs.launcher";
    let Some(base) = std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from) else {
        return;
    };
    let (old, new) = (base.join(OLD_ID), base.join(NEW_ID));
    if old.is_dir() && !new.exists() {
        if let Err(e) = std::fs::rename(&old, &new) {
            tracing::warn!("could not move webview data from the previous identifier: {e}");
        }
    }
}

pub fn run() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,litoral_launcher_app_lib=debug")),
        )
        .try_init();

    #[cfg(windows)]
    migrate_webview_data();

    let builder = tauri::Builder::default();
    // First plugin: a second launch brings back the window hidden in the tray instead of running a
    // second launcher that would take over (and kill) the servers of the first one.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        events::show_window(app);
    }));
    // After single-instance, which hands it the link of a second launch.
    let builder = builder.plugin(tauri_plugin_deep_link::init());
    let builder = builder
        .on_window_event(background::on_window_event)
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init());
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_global_shortcut::Builder::new().build());
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    let app = builder
        .manage(state::AppState::default())
        .setup(|app| {
            let mut core = tauri::async_runtime::block_on(launcher_core::LauncherCore::new(None))?;
            match launcher_core::keeper::install(core.paths().root()) {
                Ok(exe) => core = core.with_keeper_exe(exe),
                Err(e) => tracing::warn!("hosted servers will run the launcher itself as their keeper: {e}"),
            }
            // Friends' heads paint from disk on the next start instead of being downloaded again.
            launcher_core::persist_skins_in(core.paths().cache().join("skins"));
            app.manage(core);
            invite_links::setup(app);
            // Before the window can ask for anything: a server still running is never started twice.
            tauri::async_runtime::block_on(servers::adopt_all(app.handle()));
            // Sign the catalog in early so Mods works as soon as the player opens it.
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move { bridge::sync_catalog(&handle).await });
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move { bridge::java_prefetch(&handle).await });
            tauri::async_runtime::spawn(bridge::presence_heartbeat(app.handle().clone()));
            tauri::async_runtime::spawn(chat::watch(app.handle().clone()));
            tauri::async_runtime::spawn(calls::watch(app.handle().clone()));
            tauri::async_runtime::spawn(sleep::watch(app.handle().clone()));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            sleep::ui_sleep,
            sleep::ui_restore,
            calls::call_poll,
            calls::call_start,
            calls::call_accept,
            calls::call_leave,
            calls::call_signal,
            calls::call_set_active,
            calls::call_announce,
            calls::call_ptt_key,
            calls::call_escalate,
            calls::call_token,
            calls::voice_join,
            calls::voice_leave,
            calls::voice_poll,
            calls::voice_signal,
            calls::voice_escalate,
            calls::voice_token,
            rust_client::rust_catalog,
            rust_client::rust_list_versions,
            rust_client::rust_status,
            rust_client::rust_install,
            rust_client::rust_reinstall,
            external::open_external,
            report::report_preview,
            report::report_text,
            report::report_save_file,
            report::report_send,
            report::report_list,
            report::report_erase,
            commands::list_instances,
            commands::create_instance,
            commands::delete_instance,
            commands::update_instance,
            commands::system_ram_mb,
            help::diagnose,
            help::diag_export,
            help::ram_advice,
            help::server_set_ram,
            commands::perf_recommend,
            commands::mr_search,
            commands::mr_list_installed,
            commands::mr_remove,
            commands::mr_list_versions,
            commands::mr_install,
            commands::mr_install_modpack,
            chat::chat_send,
            chat::chat_conversation,
            communities::chat_inbox,
            communities::community_detail,
            communities::community_messages,
            communities::community_action,
            chat::chat_react,
            chat::chat_typing,
            chat::chat_upload,
            chat::chat_file,
            chat::chat_file_save,
            commands::share_preview,
            commands::share_send,
            commands::share_install,
            commands::skin_get,
            commands::skin_set,
            commands::skin_remove,
            commands::perf_apply,
            commands::backup_worlds,
            commands::backup_list,
            commands::backup_create,
            commands::backup_restore,
            commands::backup_delete,
            commands::play,
            commands::kill_game,
            commands::set_low_power,
            commands::set_background_prefs,
            commands::server_set_auto_restart,
            commands::servers_prepare_update,
            commands::get_logs,
            commands::running_instance,
            commands::list_versions,
            commands::list_loader_versions,
            commands::set_game_settings,
            commands::validate_java,
            commands::probe_java_path,
            commands::cf_set_key,
            commands::cf_key_status,
            commands::cf_search,
            commands::cf_list_files,
            commands::cf_install_mod,
            commands::cf_remove_mod,
            commands::cf_list_installed_mods,
            commands::cf_check_mod_updates,
            commands::cf_update_mods,
            commands::cf_list_mod_backups,
            commands::cf_restore_mod_backup,
            commands::cf_install_modpack,
            commands::cf_import_manual_files,
            commands::import_mrpack,
            commands::export_instance,
            commands::import_scan,
            commands::import_preview,
            commands::import_run,
            commands::screenshots_list,
            commands::screenshot_thumbnail,
            commands::screenshot_image,
            commands::screenshot_delete,
            commands::screenshots_open,
            commands::lan_port,
            commands::litoral_public,
            commands::litoral_status,
            commands::litoral_skin,
            commands::friends_list,
            commands::friends_request,
            commands::friends_respond,
            commands::friends_remove,
            commands::friends_presence,
            commands::friend_join_check,
            commands::friend_join_address,
            commands::friend_join_prepare,
            invite_links::friend_invite_take,
            invite_links::friend_invite_create,
            invite_links::friend_invites_list,
            invite_links::friend_invite_revoke,
            invite_links::friend_invite_lookup,
            invite_links::friend_invite_redeem,
            commands::world_share,
            commands::server_list,
            commands::server_create,
            commands::server_delete,
            commands::server_start,
            commands::server_sync_mods,
            commands::server_stop,
            commands::server_kill,
            commands::server_command,
            commands::server_access_get,
            commands::server_access_set,
            commands::server_logs,
            commands::server_share,
            commands::server_unshare,
            commands::world_unshare,
            commands::game_invites,
            commands::game_invite_send,
            commands::game_invite_dismiss,
            commands::litoral_login,
            commands::litoral_logout,
            commands::install_cancel,
            commands::install_pause,
            commands::mr_update_all,
            commands::mod_orphans,
            commands::pack_status,
            commands::pack_update,
            commands::server_backup_worlds,
            commands::server_backup_list,
            commands::server_backup_create,
            commands::server_backup_restore,
            commands::server_backup_delete,
            commands::server_backup_now,
            commands::server_set_backup_hours,
            commands::server_stats,
            commands::server_player_action,
            server_extras::server_software_versions,
            server_extras::server_software_build,
            server_extras::server_software_update,
            server_extras::server_plugins_list,
            server_extras::server_plugin_add,
            server_extras::server_plugin_set_enabled,
            server_extras::server_plugin_remove,
            server_extras::server_plugins_open,
            server_extras::server_schedule_get,
            server_extras::server_schedule_set,
            server_extras::diagnose_fixes,
            server_extras::apply_fix,
            commands::shared_list,
            commands::shared_preview,
            commands::shared_share,
            commands::shared_sync,
            commands::shared_resolve,
            commands::shared_join,
            commands::shared_remove_member,
            commands::shared_stop,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the launcher");

    app.run(|handle, event| {
        // Closing the last window quits, except while a game runs or the window was freed on purpose:
        // then the process stays alive (tray) so it can reopen the UI.
        if let RunEvent::ExitRequested { api, code: None, .. } = event {
            let state = handle.state::<state::AppState>();
            // A freed window (minimized, tray, low power) is not a reason to quit.
            if state.sleep.is_asleep() || state::lock(&state.running).is_some() {
                api.prevent_exit();
            } else if servers::any_active(handle) {
                // Save and stop hosted servers before the launcher quits (they would otherwise be killed mid-save).
                api.prevent_exit();
                let h = handle.clone();
                tauri::async_runtime::spawn(async move {
                    servers::stop_all_and_wait(&h, std::time::Duration::from_secs(30)).await;
                    h.exit(0);
                });
            }
        }
    });
}
