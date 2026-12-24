#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Started again from a copy of itself to keep a hosted server up: no window, no plugins.
    if launcher_core::keeper::host::run_if_requested() {
        return;
    }
    litoral_launcher_app_lib::run();
}

