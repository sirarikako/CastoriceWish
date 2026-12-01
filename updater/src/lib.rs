#![cfg(windows)]
#[cfg(all(feature = "test-trust", not(debug_assertions)))]
compile_error!("test-trust 只能用于 debug 测试构建；禁止进入正式 release 助手");

pub mod cleanup;
pub mod job;
pub mod platform;
pub mod replace;
pub mod session;
pub mod startup;
pub mod trust;
#[path = "../../src-tauri/src/update_trust.rs"]
pub mod update_trust;
pub type Result<T> = std::result::Result<T, String>;
