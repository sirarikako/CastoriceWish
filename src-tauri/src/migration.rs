//! Copy legacy persistent data only. Source archives and WebView caches never move.
use crate::storage::{atomic_write, read_bounded, read_state, MAX_STATE_BYTES};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Serialize;
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

type AppResult<T> = Result<T, String>;
const MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_FILES: usize = 10000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacySummary {
    pub source: String,
    pub accounts: usize,
    pub records: usize,
    pub files: usize,
    pub bytes: u64,
    pub has_backup: bool,
    pub has_window_state: bool,
    pub has_fps_backup: bool,
    pub image_files: usize,
    pub recovery_from_backup: bool,
}
struct Inventory {
    files: Vec<PathBuf>,
    bytes: u64,
    image_files: usize,
    images_present: bool,
}
fn unsafe_link(path: &Path) -> AppResult<bool> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|e| format!("无法检查迁移文件 {}：{e}", path.display()))?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return Ok(true);
        }
    }
    Ok(metadata.file_type().is_symlink())
}
fn canonical_directory(path: &Path) -> AppResult<PathBuf> {
    if unsafe_link(path)? || !path.is_dir() {
        return Err("迁移目录必须是普通目录，不能使用符号链接或目录联接。".into());
    }
    fs::canonicalize(path).map_err(|e| format!("迁移目录无法规范化：{e}"))
}
fn path_key(path: &Path) -> String {
    path.to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}
fn overlaps(a: &Path, b: &Path) -> bool {
    let a = path_key(a);
    let b = path_key(b);
    a == b || a.starts_with(&(b.clone() + "/")) || b.starts_with(&(a + "/"))
}
fn persistent(name: &str) -> bool {
    [
        "state.json",
        "state.backup.json",
        "window-state.json",
        "starrail-fps-backup.json",
        "images",
    ]
    .contains(&name)
        || (name.starts_with("state.corrupt-") && name.ends_with(".json"))
}
fn add_file(root: &Path, path: &Path, inventory: &mut Inventory, image: bool) -> AppResult<()> {
    if unsafe_link(path)? {
        return Err("迁移文件包含符号链接或目录联接，已停止迁移。".into());
    }
    let canonical = fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !canonical.starts_with(root) || !path.is_file() {
        return Err("迁移文件越出来源目录或不是普通文件。".into());
    }
    let size = fs::metadata(path).map_err(|e| e.to_string())?.len();
    let limit = if image {
        MAX_IMAGE_BYTES
    } else if path.file_name().and_then(|v| v.to_str()) == Some("window-state.json") {
        64 * 1024
    } else if path.file_name().and_then(|v| v.to_str()) == Some("starrail-fps-backup.json") {
        16 * 1024 * 1024
    } else {
        MAX_STATE_BYTES
    };
    if size > limit {
        return Err(format!("迁移文件超过大小限制：{}", path.display()));
    }
    inventory.bytes = inventory.bytes.checked_add(size).ok_or("迁移数据过大。")?;
    if inventory.bytes > MAX_TOTAL_BYTES || inventory.files.len() >= MAX_FILES {
        return Err("迁移数据超过 512 MiB 或 10000 个文件。".into());
    }
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "迁移路径越界。")?
        .to_path_buf();
    inventory.files.push(relative);
    if image {
        inventory.image_files += 1;
    }
    Ok(())
}
fn image_tree(
    root: &Path,
    directory: &Path,
    inventory: &mut Inventory,
    depth: usize,
) -> AppResult<()> {
    if depth > 16 {
        return Err("图片目录层级过深。".into());
    }
    if unsafe_link(directory)? {
        return Err("图片目录包含符号链接或目录联接。".into());
    }
    if !fs::canonicalize(directory)
        .map_err(|e| e.to_string())?
        .starts_with(root)
    {
        return Err("图片目录路径越界。".into());
    }
    for entry in fs::read_dir(directory).map_err(|e| e.to_string())? {
        let path = entry.map_err(|e| e.to_string())?.path();
        if unsafe_link(&path)? {
            return Err("图片目录包含符号链接或目录联接。".into());
        }
        if path.is_dir() {
            image_tree(root, &path, inventory, depth + 1)?;
        } else {
            add_file(root, &path, inventory, true)?;
        }
    }
    Ok(())
}
fn inventory(root: &Path) -> AppResult<Inventory> {
    let mut result = Inventory {
        files: vec![],
        bytes: 0,
        image_files: 0,
        images_present: false,
    };
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !persistent(&name) {
            continue;
        }
        let path = entry.path();
        if name == "images" {
            if unsafe_link(&path)? || !path.is_dir() {
                return Err("images 必须是普通目录。".into());
            }
            result.images_present = true;
            image_tree(root, &path, &mut result, 0)?;
        } else {
            add_file(root, &path, &mut result, false)?;
        }
    }
    result.files.sort();
    Ok(result)
}
fn validate_window(root: &Path) -> AppResult<()> {
    let path = root.join("window-state.json");
    if !path.exists() {
        return Ok(());
    }
    let value: Value = serde_json::from_slice(&read_bounded(&path, 64 * 1024)?)
        .map_err(|_| "窗口配置不是有效 JSON。")?;
    let dim = |name: &str| {
        value[name]
            .as_f64()
            .is_some_and(|v| v.is_finite() && v > 0.0 && v <= 32768.0)
    };
    if !value.is_object() || !dim("width") || !dim("height") || !value["maximized"].is_boolean() {
        return Err("窗口配置无效。".into());
    }
    Ok(())
}
fn validate_fps(root: &Path) -> AppResult<()> {
    let path = root.join("starrail-fps-backup.json");
    if !path.exists() {
        return Ok(());
    }
    let value: Value = serde_json::from_slice(&read_bounded(&path, 16 * 1024 * 1024)?)
        .map_err(|_| "FPS 备份不是有效 JSON。")?;
    let entries = value["entries"].as_array().ok_or("FPS 备份列表无效。")?;
    if value["version"].as_u64() != Some(1) || entries.len() > 8 || !value["createdAt"].is_string()
    {
        return Err("FPS 备份版本或数量无效。".into());
    }
    let pattern = regex::Regex::new(r"^GraphicsSettings_Model(?:_h\d+)?$").unwrap();
    for entry in entries {
        let key = entry["key"].as_str().ok_or("FPS 备份键名无效。")?;
        if ![
            "Software\\miHoYo\\崩坏：星穹铁道",
            "Software\\Cognosphere\\Star Rail",
        ]
        .contains(&key)
            || !entry["valueName"]
                .as_str()
                .is_some_and(|v| pattern.is_match(v))
        {
            return Err("FPS 备份包含不受支持的注册表项。".into());
        }
        let binary = entry["binary"].as_str().ok_or("FPS 备份二进制无效。")?;
        if binary.len() > 1400000 {
            return Err("FPS 备份二进制过大。".into());
        }
        let bytes = STANDARD
            .decode(binary)
            .map_err(|_| "FPS 备份 Base64 无效。")?;
        if bytes.len() > 1024 * 1024 {
            return Err("FPS 备份二进制过大。".into());
        }
        let raw = std::str::from_utf8(&bytes)
            .map_err(|_| "FPS 备份 UTF-8 无效。")?
            .trim_end_matches('\0');
        let settings: Value = serde_json::from_str(raw).map_err(|_| "FPS 备份图形 JSON 无效。")?;
        if !settings.is_object()
            || !settings["FPS"]
                .as_u64()
                .is_some_and(|v| [30, 60, 120].contains(&v))
        {
            return Err("FPS 备份图形设置不受支持。".into());
        }
    }
    Ok(())
}
fn valid_archive(root: &Path) -> AppResult<(Value, bool)> {
    match read_state(&root.join("state.json")) {
        Ok(value) => Ok((value, false)),
        Err(_) => read_state(&root.join("state.backup.json"))
            .map(|v| (v, true))
            .map_err(|_| "来源档案及备份无效，未修改任何档案。".into()),
    }
}
pub fn source_validate(source: &Path) -> AppResult<LegacySummary> {
    let source = canonical_directory(source)?;
    let data = inventory(&source)?;
    let (state, recovery) = valid_archive(&source)?;
    validate_window(&source)?;
    validate_fps(&source)?;
    let accounts = state["accounts"].as_array().unwrap();
    let records = accounts
        .iter()
        .map(|v| v["records"].as_array().unwrap().len())
        .sum();
    Ok(LegacySummary {
        source: source.to_string_lossy().into(),
        accounts: accounts.len(),
        records,
        files: data.files.len(),
        bytes: data.bytes,
        has_backup: source.join("state.backup.json").exists(),
        has_window_state: source.join("window-state.json").exists(),
        has_fps_backup: source.join("starrail-fps-backup.json").exists(),
        image_files: data.image_files,
        recovery_from_backup: recovery,
    })
}
pub fn preview(source: &Path) -> AppResult<LegacySummary> {
    source_validate(source)
}
fn copy_inventory(source: &Path, destination: &Path, data: &Inventory) -> AppResult<()> {
    fs::create_dir_all(destination).map_err(|e| format!("迁移暂存目录不可写：{e}"))?;
    if data.images_present {
        fs::create_dir_all(destination.join("images")).map_err(|e| e.to_string())?;
    }
    for relative in &data.files {
        let path = source.join(relative);
        // Check again immediately before reading, including every ancestor.
        let mut ancestor = path.as_path();
        loop {
            if unsafe_link(ancestor)? {
                return Err("迁移来源在复制期间变为符号链接。".into());
            }
            if ancestor == source {
                break;
            }
            ancestor = ancestor.parent().ok_or("迁移复制路径越界。")?;
        }
        if !fs::canonicalize(&path)
            .map_err(|e| e.to_string())?
            .starts_with(source)
        {
            return Err("迁移复制路径越界。".into());
        }
        let limit = if relative.starts_with("images") {
            MAX_IMAGE_BYTES
        } else {
            MAX_STATE_BYTES
        };
        let bytes = read_bounded(&path, limit)?;
        atomic_write(&destination.join(relative), &bytes)?;
    }
    Ok(())
}
fn clear_persistent(root: &Path) -> AppResult<()> {
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if !persistent(&entry.file_name().to_string_lossy()) {
            continue;
        }
        let path = entry.path();
        // Refuse deletion through a reparse point. Files are enumerated within root.
        if unsafe_link(&path)? {
            return Err("目标持久数据包含符号链接，已停止迁移。".into());
        }
        if path.is_dir() {
            let canonical = fs::canonicalize(&path).map_err(|e| e.to_string())?;
            if !canonical.starts_with(root) {
                return Err("目标持久数据路径越界。".into());
            }
            fs::remove_dir_all(&path).map_err(|e| format!("无法替换目标图片目录：{e}"))?;
        } else {
            fs::remove_file(&path).map_err(|e| format!("无法替换目标持久文件：{e}"))?;
        }
    }
    Ok(())
}
pub fn apply_legacy(source: &Path, destination: &Path) -> AppResult<()> {
    apply_impl(source, destination, false)
}
fn apply_impl(source: &Path, destination: &Path, simulate_failure: bool) -> AppResult<()> {
    let source = canonical_directory(source)?;
    let destination_existed = destination.exists();
    let normalized_destination = if destination_existed {
        canonical_directory(destination)?
    } else {
        let parent = destination.parent().ok_or("目标目录无父目录。")?;
        canonical_directory(parent)?.join(destination.file_name().ok_or("目标目录无效。")?)
    };
    if overlaps(&source, &normalized_destination) {
        return Err("来源与目标目录相同或互相包含，不能迁移。".into());
    }
    source_validate(&source)?;
    let source_inventory = inventory(&source)?;
    let parent = normalized_destination
        .parent()
        .ok_or("目标目录无父目录。")?;
    let staging = parent.join(format!(".legacy-stage-{}", Uuid::new_v4()));
    let result = (|| {
        copy_inventory(&source, &staging, &source_inventory)?;
        // Validate the exact copied bytes before modifying destination.
        source_validate(&staging)?;
        // Rebuild valid archives from known fields; the source remains byte-for-byte intact.
        for name in ["state.json", "state.backup.json"] {
            if let Ok(state) = read_state(&staging.join(name)) {
                let bytes = serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?;
                if bytes.len() as u64 > MAX_STATE_BYTES {
                    return Err("迁移归一化档案超过 100 MiB。".into());
                }
                atomic_write(&staging.join(name), &bytes)?;
            }
        }
        if !destination_existed {
            fs::rename(&staging, &normalized_destination)
                .map_err(|e| format!("发布迁移档案失败：{e}"))?;
            return Ok(());
        }
        let destination_inventory = inventory(&normalized_destination)?;
        let backup = normalized_destination.join(format!(
            "migration-backup-{}-{}",
            chrono::Utc::now().format("%Y%m%d-%H%M%S"),
            Uuid::new_v4()
        ));
        if !destination_inventory.files.is_empty() || destination_inventory.images_present {
            copy_inventory(&normalized_destination, &backup, &destination_inventory)?;
        }
        let publish: AppResult<()> = (|| {
            clear_persistent(&normalized_destination)?;
            if simulate_failure {
                return Err("合成发布失败。".into());
            }
            let staged_inventory = inventory(&staging)?;
            copy_inventory(&staging, &normalized_destination, &staged_inventory)?;
            source_validate(&normalized_destination)?;
            Ok(())
        })();
        if let Err(error) = publish {
            let rollback = (|| {
                clear_persistent(&normalized_destination)?;
                if backup.exists() {
                    let saved = inventory(&backup)?;
                    copy_inventory(&backup, &normalized_destination, &saved)?;
                }
                Ok::<(), String>(())
            })();
            return match rollback {
                Ok(()) => Err(format!("迁移失败，已回滚原档案：{error}")),
                Err(rollback) => Err(format!(
                    "迁移失败：{error}；自动回滚失败：{rollback}。原数据完整备份位于 {}。",
                    backup.display()
                )),
            };
        }
        Ok(())
    })();
    // Staging lives below the verified destination parent and contains only copied files.
    if staging.exists() && staging.parent() == Some(parent) {
        let _ = fs::remove_dir_all(&staging);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn sample(name: &str) -> Value {
        json!({"version":1,"accounts":[],"settings":{"appName":name,"background":"builtin:castorice","backgroundOpacity":50,"gamePaths":{"genshin":"","starrail":""},"logPaths":{"genshin":"","starrail":""},"avatarOverrides":{}},"updatedAt":null})
    }
    fn write_state(root: &Path, name: &str) {
        fs::create_dir_all(root).unwrap();
        atomic_write(
            &root.join("state.json"),
            &serde_json::to_vec(&sample(name)).unwrap(),
        )
        .unwrap();
    }
    #[test]
    fn migrates_unicode_paths_retains_source_cache_and_durable_backup() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("旧数据 中文");
        let destination = dir.path().join("新数据 空格");
        write_state(&source, "来源");
        write_state(&destination, "目标");
        fs::create_dir(source.join("images")).unwrap();
        fs::write(source.join("images/portrait.png"), b"synthetic").unwrap();
        fs::create_dir(source.join("Cache")).unwrap();
        fs::write(source.join("Cache/token"), b"cache").unwrap();
        fs::create_dir(destination.join("WebView2")).unwrap();
        fs::write(destination.join("WebView2/cache"), b"existing cache").unwrap();
        let summary = preview(&source).unwrap();
        assert_eq!(summary.image_files, 1);
        assert_eq!(summary.files, 2);
        apply_legacy(&source, &destination).unwrap();
        assert_eq!(
            read_state(&destination.join("state.json")).unwrap()["settings"]["appName"],
            "来源"
        );
        assert_eq!(
            read_state(&source.join("state.json")).unwrap()["settings"]["appName"],
            "来源"
        );
        assert!(!destination.join("Cache").exists());
        assert!(destination.join("WebView2/cache").exists());
        let backup = fs::read_dir(&destination)
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| {
                p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("migration-backup-")
            })
            .unwrap();
        assert_eq!(
            read_state(&backup.join("state.json")).unwrap()["settings"]["appName"],
            "目标"
        );
    }
    #[test]
    fn refuses_same_and_overlapping_directories() {
        let dir = tempfile::tempdir().unwrap();
        write_state(dir.path(), "来源");
        assert!(apply_legacy(dir.path(), dir.path()).is_err());
        assert!(apply_legacy(dir.path(), &dir.path().join("nested")).is_err());
    }
    #[test]
    fn invalid_source_keeps_both_archives() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let destination = dir.path().join("target");
        write_state(&source, "来源");
        write_state(&destination, "目标");
        fs::write(source.join("state.json"), b"damaged").unwrap();
        let previous = fs::read(destination.join("state.json")).unwrap();
        assert!(apply_legacy(&source, &destination).is_err());
        assert_eq!(fs::read(source.join("state.json")).unwrap(), b"damaged");
        assert_eq!(fs::read(destination.join("state.json")).unwrap(), previous);
    }
    #[test]
    fn publish_failure_rolls_back_exact_original_files() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let destination = dir.path().join("target");
        write_state(&source, "来源");
        write_state(&destination, "目标");
        fs::create_dir(destination.join("images")).unwrap();
        fs::write(destination.join("images/original.png"), b"original").unwrap();
        let previous = fs::read(destination.join("state.json")).unwrap();
        assert!(apply_impl(&source, &destination, true)
            .unwrap_err()
            .contains("已回滚"));
        assert_eq!(fs::read(destination.join("state.json")).unwrap(), previous);
        assert_eq!(
            fs::read(destination.join("images/original.png")).unwrap(),
            b"original"
        );
        assert_eq!(
            read_state(&source.join("state.json")).unwrap()["settings"]["appName"],
            "来源"
        );
    }
    #[test]
    fn valid_backup_allows_source_recovery_without_mutating_source() {
        let dir = tempfile::tempdir().unwrap();
        write_state(dir.path(), "来源");
        fs::copy(
            dir.path().join("state.json"),
            dir.path().join("state.backup.json"),
        )
        .unwrap();
        fs::write(dir.path().join("state.json"), b"damaged").unwrap();
        assert!(preview(dir.path()).unwrap().recovery_from_backup);
        assert_eq!(fs::read(dir.path().join("state.json")).unwrap(), b"damaged");
    }
    #[test]
    fn migration_rebuilds_known_fields_and_accepts_scaled_window_size() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let destination = dir.path().join("target");
        write_state(&source, "来源");
        write_state(&destination, "目标");
        let mut value = sample("来源");
        value["authkey"] = json!("synthetic-secret");
        let original = serde_json::to_vec(&value).unwrap();
        atomic_write(&source.join("state.json"), &original).unwrap();
        atomic_write(
            &source.join("window-state.json"),
            br#"{"width":1180.5,"height":780.25,"maximized":false}"#,
        )
        .unwrap();
        apply_legacy(&source, &destination).unwrap();
        assert_eq!(fs::read(source.join("state.json")).unwrap(), original);
        assert!(
            !String::from_utf8(fs::read(destination.join("state.json")).unwrap())
                .unwrap()
                .contains("synthetic-secret")
        );
        assert_eq!(
            fs::read(source.join("window-state.json")).unwrap(),
            fs::read(destination.join("window-state.json")).unwrap()
        );
    }
    #[cfg(windows)]
    #[test]
    fn rejects_junction_in_image_tree() {
        use std::os::windows::process::CommandExt;
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let external = dir.path().join("external");
        write_state(&source, "来源");
        fs::create_dir(&external).unwrap();
        fs::create_dir(source.join("images")).unwrap();
        // cmd built-ins interpret `/link` as a switch; join components separately
        // so Windows supplies native backslashes rather than a slash in the path.
        let link = source.join("images").join("link");
        let result = std::process::Command::new("cmd.exe")
            .args(["/D", "/C", "mklink", "/J"])
            .arg(&link)
            .arg(&external)
            .creation_flags(0x08000000)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "测试目录联接创建失败：{} {}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        let rejected = preview(&source).is_err();
        fs::remove_dir(&link).unwrap();
        assert!(rejected);
    }
    #[cfg(windows)]
    #[test]
    fn locked_destination_keeps_source_and_target_unchanged() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let destination = dir.path().join("target");
        write_state(&source, "来源");
        write_state(&destination, "目标");
        let previous = fs::read(destination.join("state.json")).unwrap();
        let locked = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(destination.join("state.json"))
            .unwrap();
        assert!(apply_legacy(&source, &destination).is_err());
        drop(locked);
        assert_eq!(fs::read(destination.join("state.json")).unwrap(), previous);
        assert_eq!(
            read_state(&source.join("state.json")).unwrap()["settings"]["appName"],
            "来源"
        );
    }
}
