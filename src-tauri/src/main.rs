#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(result) = castoricewish_updater::session::cleanup_entry() {
        std::process::exit(if result.is_ok() { 0 } else { 1 });
    }
    castoricewish_lib::run();
}
