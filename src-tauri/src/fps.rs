//! 星铁帧率服务。所有写入仅限两个已知 HKCU 图形项，测试使用内存适配器。
use base64::{engine::general_purpose::STANDARD, Engine};
use chrono::{SecondsFormat, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    sync::{Mutex, OnceLock},
};

const KEYS: [&str; 2] = [
    r"Software\miHoYo\崩坏：星穹铁道",
    r"Software\Cognosphere\Star Rail",
];
const BACKUP_FILE: &str = "starrail-fps-backup.json";
static QUEUE: Mutex<()> = Mutex::new(());

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    key: String,
    value_name: String,
    binary: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Backup {
    version: u32,
    #[serde(default)]
    created_at: String,
    entries: Vec<Entry>,
}

trait RegistryAdapter {
    fn read(&self) -> Result<Vec<Entry>, String>;
    fn write(&self, entry: &Entry) -> Result<(), String>;
    fn remove(&self, entry: &Entry) -> Result<(), String>;
    fn running(&self) -> Result<bool, String>;
}

fn allowed_name(name: &str) -> bool {
    static RE: OnceLock<Result<Regex, regex::Error>> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^GraphicsSettings_Model(?:_h[0-9]+)?$"))
        .as_ref()
        .is_ok_and(|re| re.is_match(name))
}

fn parse_graphics(binary: &[u8]) -> Result<(Value, usize), String> {
    if binary.len() > 1024 * 1024 {
        return Err("游戏图形设置的二进制格式不正确。".into());
    }
    let suffix = binary.iter().rev().take_while(|&&byte| byte == 0).count();
    let settings: Value =
        serde_json::from_slice(&binary[..binary.len() - suffix]).map_err(|_| {
            "无法解析游戏图形设置，请先在游戏内调整一次图形选项并退出游戏。".to_string()
        })?;
    if !settings.is_object()
        || !settings
            .get("FPS")
            .and_then(Value::as_f64)
            .is_some_and(|fps| [30.0, 60.0, 120.0].contains(&fps))
    {
        return Err("此版本游戏的 FPS 设置格式不受支持，未修改注册表。".into());
    }
    Ok((settings, suffix))
}

fn change_fps(binary: &[u8], fps: u32) -> Result<Vec<u8>, String> {
    if ![30, 60, 120].contains(&fps) {
        return Err("帧率只能设为 30、60 或 120。".into());
    }
    let (mut settings, suffix) = parse_graphics(binary)?;
    settings["FPS"] = fps.into();
    let mut bytes =
        serde_json::to_vec(&settings).map_err(|_| "无法编码游戏图形设置。".to_string())?;
    bytes.resize(bytes.len() + suffix, 0);
    Ok(bytes)
}

fn binary(entry: &Entry) -> Result<Vec<u8>, String> {
    if !KEYS.contains(&entry.key.as_str())
        || !allowed_name(&entry.value_name)
        || entry.binary.len() > 1400000
    {
        return Err("FPS 备份包含不受支持的注册表项。".into());
    }
    let bytes = STANDARD
        .decode(&entry.binary)
        .map_err(|_| "FPS 备份包含不受支持的注册表项。".to_string())?;
    parse_graphics(&bytes)?;
    Ok(bytes)
}

fn validate_entries(entries: &[Entry]) -> Result<(), String> {
    if entries.len() > 8 {
        return Err("FPS 图形项数量异常，未修改注册表。".into());
    }
    let mut seen = std::collections::HashSet::new();
    for entry in entries {
        binary(entry)?;
        if !seen.insert((&entry.key, &entry.value_name)) {
            return Err("FPS 备份包含重复注册表项。".into());
        }
    }
    Ok(())
}

fn read_backup(directory: &Path) -> Result<Option<Backup>, String> {
    let path = directory.join(BACKUP_FILE);
    let result = (|| {
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(()),
        };
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 4 * 1024 * 1024 {
            return Err(());
        }
        let saved: Backup =
            serde_json::from_slice(&fs::read(path).map_err(|_| ())?).map_err(|_| ())?;
        if saved.version != 1 {
            return Err(());
        }
        validate_entries(&saved.entries).map_err(|_| ())?;
        Ok(Some(saved))
    })();
    result.map_err(|_| "FPS 备份已损坏。请在数据目录中检查备份，未修改注册表。".into())
}

fn fps(entry: &Entry) -> Result<u32, String> {
    Ok(parse_graphics(&binary(entry)?)?.0["FPS"].as_f64().unwrap() as u32)
}

fn status_with(directory: &Path, adapter: &dyn RegistryAdapter) -> Result<Value, String> {
    let saved = read_backup(directory)?;
    let entries = match adapter.read().and_then(|entries| {
        validate_entries(&entries)?;
        Ok(entries)
    }) {
        Ok(entries) => entries,
        Err(_) => {
            return Ok(
                json!({"available":false,"backupAvailable":saved.is_some(),"message":"无法读取星穹铁道图形设置，请先在游戏内调整一次图形选项并退出。"}),
            )
        }
    };
    if entries.is_empty() {
        return Ok(
            json!({"available":saved.is_some(),"backupAvailable":saved.is_some(),"message":if saved.is_some(){"未找到当前图形项，可点击恢复以尝试还原备份。"}else{"尚未找到图形设置，请先启动星穹铁道、调整一次图形选项并退出游戏。"}}),
        );
    }
    let values = entries.iter().map(fps).collect::<Result<Vec<_>, _>>()?;
    let uniform = values.iter().all(|v| *v == values[0]);
    let current = uniform.then_some(values[0]);
    let message: String = match current {
        Some(120) => "已设置 120 FPS；重启游戏后生效。可从备份恢复原帧率。".into(),
        Some(fps) => format!("当前配置为 {fps} FPS。开启前会备份原图形设置。"),
        None => "国服与国际服帧率设置不同；开启将统一设置为 120 FPS。".into(),
    };
    let mut result = json!({"available":true,"backupAvailable":saved.is_some(),"key":entries.iter().map(|entry|format!("HKCU\\{}",entry.key)).collect::<Vec<_>>().join("；"),"message":message});
    if let Some(fps) = current {
        result["fps"] = fps.into();
    }
    Ok(result)
}

fn set_with(
    directory: &Path,
    enabled: bool,
    adapter: &dyn RegistryAdapter,
) -> Result<Value, String> {
    if adapter
        .running()
        .map_err(|_| "无法确认游戏是否已退出，未修改帧率设置。".to_string())?
    {
        return Err("请完全退出崩坏：星穹铁道后再修改帧率。".into());
    }
    let entries = adapter.read()?;
    validate_entries(&entries)?;
    let mut saved = read_backup(directory)?;
    let changes = if enabled {
        if entries.is_empty() {
            return Err("未找到游戏图形设置，请在游戏内调整一次图形选项并退出后重试。".into());
        }
        let mut old = saved
            .as_ref()
            .map(|s| s.entries.clone())
            .unwrap_or_default();
        let original_count = old.len();
        for entry in &entries {
            if !old
                .iter()
                .any(|e| e.key == entry.key && e.value_name == entry.value_name)
            {
                old.push(entry.clone());
            }
        }
        validate_entries(&old)?;
        if saved.is_none() || old.len() != original_count {
            saved = Some(Backup {
                version: 1,
                created_at: saved
                    .as_ref()
                    .map(|s| s.created_at.clone())
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
                entries: old,
            });
            let bytes = serde_json::to_vec_pretty(saved.as_ref().unwrap())
                .map_err(|_| "无法编码 FPS 备份，未修改注册表。".to_string())?;
            // exact 原始 REG_BINARY 先持久化，再允许首个注册表写入。
            crate::storage::atomic_write(&directory.join(BACKUP_FILE), &bytes)?;
        }
        entries
            .iter()
            .map(|entry| {
                Ok(Entry {
                    binary: STANDARD.encode(change_fps(&binary(entry)?, 120)?),
                    ..entry.clone()
                })
            })
            .collect::<Result<Vec<_>, String>>()?
    } else {
        let original = saved.as_ref().ok_or_else(|| {
            "未找到原帧率备份，无法确定原值。请在游戏内手动调整帧率。".to_string()
        })?;
        original
            .entries
            .iter()
            .map(|entry| {
                let current = entries
                    .iter()
                    .find(|e| e.key == entry.key && e.value_name == entry.value_name);
                let bytes = if let Some(current) = current {
                    change_fps(&binary(current)?, fps(entry)?)?
                } else {
                    binary(entry)?
                };
                Ok(Entry {
                    binary: STANDARD.encode(bytes),
                    ..entry.clone()
                })
            })
            .collect::<Result<Vec<_>, String>>()?
    };
    let mut attempted = vec![];
    for entry in &changes {
        // 包含本次失败项，确保能回滚“写入后返回失败”的适配器。
        attempted.push(entry);
        if adapter.write(entry).is_err() {
            let mut restored = true;
            for changed in attempted.iter().rev() {
                let current = entries
                    .iter()
                    .find(|e| e.key == changed.key && e.value_name == changed.value_name);
                let result = if let Some(current) = current {
                    adapter.write(current)
                } else {
                    adapter.remove(changed)
                };
                if result.is_err() {
                    restored = false;
                }
            }
            return Err(if restored {
                "写入 FPS 设置失败，已还原本次修改；原始备份仍保留在数据目录。"
            } else {
                "部分 FPS 设置写入失败。备份已保留，请使用恢复按钮重试还原。"
            }
            .into());
        }
    }
    let mut result = status_with(directory, adapter)?;
    result["message"] = if enabled {
        "已设置 120 FPS，重新启动游戏后生效。原始设置已备份到本地数据目录。"
    } else {
        "已恢复备份中的原帧率，并保留当前的其他图形选项。"
    }
    .into();
    Ok(result)
}

#[cfg(windows)]
struct WindowsRegistry;

#[cfg(windows)]
impl RegistryAdapter for WindowsRegistry {
    fn read(&self) -> Result<Vec<Entry>, String> {
        use winreg::{
            enums::{HKEY_CURRENT_USER, KEY_READ, REG_BINARY},
            RegKey,
        };
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let mut entries = vec![];
        for path in KEYS {
            let key = match hkcu.open_subkey_with_flags(path, KEY_READ) {
                Ok(key) => key,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err("无法读取星穹铁道图形设置。".into()),
            };
            for value in key.enum_values() {
                let (name, value) = value.map_err(|_| "无法读取星穹铁道图形设置。".to_string())?;
                if !allowed_name(&name) || value.vtype != REG_BINARY {
                    continue;
                }
                let entry = Entry {
                    key: path.into(),
                    value_name: name,
                    binary: STANDARD.encode(&value.bytes),
                };
                binary(&entry)?;
                entries.push(entry);
                if entries.len() > 8 {
                    return Err("FPS 图形项数量异常，未修改注册表。".into());
                }
            }
        }
        Ok(entries)
    }
    fn write(&self, entry: &Entry) -> Result<(), String> {
        use winreg::{
            enums::{HKEY_CURRENT_USER, KEY_SET_VALUE, REG_BINARY},
            RegKey, RegValue,
        };
        let bytes = binary(entry)?;
        let key = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(&entry.key, KEY_SET_VALUE)
            .map_err(|_| "无法打开星穹铁道图形设置。".to_string())?;
        key.set_raw_value(
            &entry.value_name,
            &RegValue {
                bytes,
                vtype: REG_BINARY,
            },
        )
        .map_err(|_| "无法写入星穹铁道图形设置。".into())
    }
    fn remove(&self, entry: &Entry) -> Result<(), String> {
        use winreg::{
            enums::{HKEY_CURRENT_USER, KEY_SET_VALUE},
            RegKey,
        };
        binary(entry)?;
        let key = RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey_with_flags(&entry.key, KEY_SET_VALUE)
            .map_err(|_| "无法打开星穹铁道图形设置。".to_string())?;
        match key.delete_value(&entry.value_name) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("无法还原星穹铁道图形设置。".into()),
        }
    }
    fn running(&self) -> Result<bool, String> {
        use windows_sys::Win32::{
            Foundation::{CloseHandle, GetLastError, ERROR_NO_MORE_FILES, INVALID_HANDLE_VALUE},
            System::Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
                TH32CS_SNAPPROCESS,
            },
        };
        // 只读快照，不创建进程或终端窗口。
        unsafe {
            let handle = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if handle == INVALID_HANDLE_VALUE {
                return Err("无法确认游戏是否已退出。".into());
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            if Process32FirstW(handle, &mut entry) == 0 {
                CloseHandle(handle);
                return Err("无法确认游戏是否已退出。".into());
            }
            loop {
                let length = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                if String::from_utf16_lossy(&entry.szExeFile[..length])
                    .eq_ignore_ascii_case("StarRail.exe")
                {
                    CloseHandle(handle);
                    return Ok(true);
                }
                if Process32NextW(handle, &mut entry) == 0 {
                    let error = GetLastError();
                    if error != ERROR_NO_MORE_FILES {
                        CloseHandle(handle);
                        return Err("无法确认游戏是否已退出。".into());
                    }
                    break;
                }
            }
            CloseHandle(handle);
            Ok(false)
        }
    }
}

pub fn status(directory: &Path) -> Result<Value, String> {
    let _guard = QUEUE
        .lock()
        .map_err(|_| "帧率服务暂时不可用。".to_string())?;
    #[cfg(windows)]
    {
        status_with(directory, &WindowsRegistry)
    }
    #[cfg(not(windows))]
    {
        let _ = directory;
        Ok(json!({"available":false,"message":"120 FPS 设置仅支持 Windows。"}))
    }
}

pub fn set(directory: &Path, enabled: bool) -> Result<Value, String> {
    let _guard = QUEUE
        .lock()
        .map_err(|_| "帧率服务暂时不可用。".to_string())?;
    #[cfg(windows)]
    {
        set_with(directory, enabled, &WindowsRegistry)
    }
    #[cfg(not(windows))]
    {
        let _ = (directory, enabled);
        Err("120 FPS 设置仅支持 Windows。".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    struct Mock {
        entries: Mutex<Vec<Entry>>,
        running: AtomicBool,
        writes: AtomicUsize,
        fail_at: AtomicUsize,
        directory: std::path::PathBuf,
    }
    impl RegistryAdapter for Mock {
        fn read(&self) -> Result<Vec<Entry>, String> {
            Ok(self.entries.lock().unwrap().clone())
        }
        fn running(&self) -> Result<bool, String> {
            Ok(self.running.load(Ordering::SeqCst))
        }
        fn write(&self, entry: &Entry) -> Result<(), String> {
            assert!(
                self.directory.join(BACKUP_FILE).exists(),
                "备份必须先于写入"
            );
            let count = self.writes.fetch_add(1, Ordering::SeqCst) + 1;
            let mut entries = self.entries.lock().unwrap();
            if let Some(current) = entries
                .iter_mut()
                .find(|e| e.key == entry.key && e.value_name == entry.value_name)
            {
                *current = entry.clone();
            } else {
                entries.push(entry.clone());
            }
            if count == self.fail_at.load(Ordering::SeqCst) {
                Err("模拟写入失败".into())
            } else {
                Ok(())
            }
        }
        fn remove(&self, entry: &Entry) -> Result<(), String> {
            self.entries
                .lock()
                .unwrap()
                .retain(|e| !(e.key == entry.key && e.value_name == entry.value_name));
            Ok(())
        }
    }
    fn entry(key: &str, fps: u32, quality: u32) -> Entry {
        Entry {
            key: key.into(),
            value_name: "GraphicsSettings_Model_h2986158309".into(),
            binary: STANDARD.encode(format!(
                "{{\"FPS\":{fps},\"Quality\":{quality},\"Nested\":{{\"Value\":7}}}}\0\0"
            )),
        }
    }
    fn fixture(name: &str, entries: Vec<Entry>) -> Mock {
        let directory =
            std::env::temp_dir().join(format!("castorice-fps-{name}-{}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        Mock {
            entries: Mutex::new(entries),
            running: AtomicBool::new(false),
            writes: AtomicUsize::new(0),
            fail_at: AtomicUsize::new(0),
            directory,
        }
    }
    #[test]
    fn transforms_only_fps_and_preserves_nul() {
        let original = binary(&entry(KEYS[0], 60, 4)).unwrap();
        let changed = change_fps(&original, 120).unwrap();
        let (parsed, nul) = parse_graphics(&changed).unwrap();
        assert_eq!(nul, 2);
        assert_eq!(parsed, json!({"FPS":120,"Quality":4,"Nested":{"Value":7}}));
        assert!(parse_graphics(br#"{"FPS":144}"#).is_err());
        assert!(parse_graphics(br#"{"FPS":60,"bad":NaN}"#).is_err());
    }
    #[test]
    fn durable_exact_backup_and_restore_keep_later_graphics_changes() {
        let original = entry(KEYS[0], 30, 3);
        let mock = fixture("restore", vec![original.clone()]);
        let result = set_with(&mock.directory, true, &mock).unwrap();
        assert_eq!(result["fps"], 120);
        assert_eq!(
            read_backup(&mock.directory).unwrap().unwrap().entries[0].binary,
            original.binary
        );
        mock.entries.lock().unwrap()[0] = entry(KEYS[0], 120, 5);
        set_with(&mock.directory, false, &mock).unwrap();
        let current = mock.read().unwrap();
        assert_eq!(fps(&current[0]).unwrap(), 30);
        assert_eq!(
            parse_graphics(&binary(&current[0]).unwrap()).unwrap().0["Quality"],
            5
        );
        fs::remove_dir_all(mock.directory).unwrap();
    }
    #[test]
    fn running_game_and_partial_write_are_safe() {
        let originals = KEYS.iter().map(|key| entry(key, 60, 4)).collect::<Vec<_>>();
        let mock = fixture("rollback", originals.clone());
        mock.running.store(true, Ordering::SeqCst);
        assert!(set_with(&mock.directory, true, &mock)
            .unwrap_err()
            .contains("退出"));
        assert!(!mock.directory.join(BACKUP_FILE).exists());
        mock.running.store(false, Ordering::SeqCst);
        mock.fail_at.store(2, Ordering::SeqCst);
        assert!(set_with(&mock.directory, true, &mock)
            .unwrap_err()
            .contains("已还原"));
        let current = mock.read().unwrap();
        assert_eq!(
            current.iter().map(|e| e.binary.clone()).collect::<Vec<_>>(),
            originals
                .iter()
                .map(|e| e.binary.clone())
                .collect::<Vec<_>>()
        );
        fs::remove_dir_all(mock.directory).unwrap();
    }
    #[test]
    fn corrupt_backup_rejects_writes_and_untrusted_names() {
        let mock = fixture("corrupt", vec![entry(KEYS[0], 60, 4)]);
        fs::write(mock.directory.join(BACKUP_FILE), "not JSON").unwrap();
        assert!(set_with(&mock.directory, true, &mock)
            .unwrap_err()
            .contains("损坏"));
        assert_eq!(mock.writes.load(Ordering::SeqCst), 0);
        let mut invalid = entry("Software\\Other", 60, 4);
        assert!(binary(&invalid).is_err());
        invalid.key = KEYS[0].into();
        invalid.value_name = "OtherGraphicsSettings_Model".into();
        assert!(binary(&invalid).is_err());
        fs::remove_dir_all(mock.directory).unwrap();
    }
}
