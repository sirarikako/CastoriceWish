use fs2::FileExt;
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    path::Path,
};

pub struct InstanceGuard {
    _file: File,
}

#[cfg(windows)]
fn main_property() -> &'static [u16] {
    static PROPERTY: std::sync::OnceLock<Vec<u16>> = std::sync::OnceLock::new();
    PROPERTY.get_or_init(|| {
        "CastoriceWish.MainWindow"
            .encode_utf16()
            .chain(Some(0))
            .collect()
    })
}

pub fn mark_main(window: &tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    unsafe {
        let hwnd = window.hwnd().map_err(|_| "无法识别桌面主窗口。")?;
        if windows_sys::Win32::UI::WindowsAndMessaging::SetPropW(
            hwnd.0,
            main_property().as_ptr(),
            std::ptr::dangling_mut(),
        ) == 0
        {
            return Err("无法登记桌面主窗口。".into());
        }
    }
    Ok(())
}

pub fn acquire(directory: &Path) -> Result<Option<InstanceGuard>, String> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(directory.join(".instance.lock"))
        .map_err(|_| "无法锁定数据目录。")?;
    if let Err(error) = file.try_lock_exclusive() {
        if error.raw_os_error() != fs2::lock_contended_error().raw_os_error() {
            return Err("数据目录锁定失败，请检查权限和磁盘状态。".into());
        }
        if let Ok(pid) = std::fs::read_to_string(directory.join(".instance.pid")) {
            if let Ok(pid) = pid.trim().parse::<u32>() {
                focus_process(pid);
            }
        }
        return Ok(None);
    }
    std::fs::write(
        directory.join(".instance.pid"),
        std::process::id().to_string(),
    )
    .map_err(|_| "无法写入窗口实例标识。")?;
    #[cfg(windows)]
    unsafe {
        use std::os::windows::ffi::OsStrExt;
        let identity = format!(
            "CastoriceWish.v2.{}",
            &format!(
                "{:x}",
                Sha256::digest(directory.to_string_lossy().to_lowercase().as_bytes())
            )[..24]
        );
        let wide: Vec<u16> = std::ffi::OsStr::new(&identity)
            .encode_wide()
            .chain(Some(0))
            .collect();
        windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(wide.as_ptr());
    }
    Ok(Some(InstanceGuard { _file: file }))
}

#[cfg(windows)]
fn focus_process(pid: u32) {
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM},
        UI::WindowsAndMessaging::*,
    };
    unsafe extern "system" fn visit(hwnd: HWND, pid: LPARAM) -> i32 {
        let mut owner = 0;
        GetWindowThreadProcessId(hwnd, &mut owner);
        if owner == pid as u32
            && IsWindowVisible(hwnd) != 0
            && !GetPropW(hwnd, main_property().as_ptr()).is_null()
        {
            if IsIconic(hwnd) != 0 {
                ShowWindow(hwnd, SW_RESTORE);
            }
            SetForegroundWindow(hwnd);
            return 0;
        }
        1
    }
    unsafe {
        EnumWindows(Some(visit), pid as LPARAM);
    }
}

#[cfg(not(windows))]
fn focus_process(_: u32) {}
