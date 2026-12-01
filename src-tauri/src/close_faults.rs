//! Debug desktop acceptance only. Release builds contain no fault controls.
use std::path::{Path, PathBuf};
pub fn data_directory() -> Option<PathBuf> {
    let directory = std::fs::canonicalize(std::env::var_os("CASTORICE_QA_DATA")?).ok()?;
    let root =
        std::fs::canonicalize(Path::new(env!("CARGO_MANIFEST_DIR")).parent()?.join(".qa")).ok()?;
    (directory.starts_with(&root) && directory != root).then_some(directory)
}
pub async fn point(directory: &Path, stage: &str) {
    if data_directory().as_deref() != Some(directory) {
        return;
    }
    loop {
        let blocked = std::fs::read_to_string(directory.join("close-faults.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .is_some_and(|v| v[stage] == true);
        if !blocked {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}
