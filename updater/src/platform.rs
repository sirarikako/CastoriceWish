use crate::{
    job::{self, Process},
    Result,
};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Seek, SeekFrom},
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::{AsRawHandle, FromRawHandle},
    },
    path::{Path, PathBuf},
};
use windows_sys::Win32::{
    Foundation::*,
    Storage::FileSystem::*,
    System::{Diagnostics::ToolHelp::*, Threading::*},
};

pub fn wide(path: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    path.as_ref().encode_wide().chain(Some(0)).collect()
}
pub fn error(context: &str) -> String {
    format!("{context}：{}", std::io::Error::last_os_error())
}

pub fn local_drive(path: &Path) -> Result<()> {
    let text = path.to_str().ok_or("路径编码无效")?;
    let root = wide(&text[..3]);
    let kind = unsafe { GetDriveTypeW(root.as_ptr()) };
    if kind != 2 && kind != 3 {
        return Err("只允许本地固定或可移动磁盘".into());
    }
    Ok(())
}

pub fn check_file(file: &File) -> Result<()> {
    let mut info = unsafe { std::mem::zeroed::<BY_HANDLE_FILE_INFORMATION>() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(error("无法检查文件身份"));
    }
    if info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) != 0
        || info.nNumberOfLinks != 1
    {
        return Err("拒绝目录、重解析点或硬链接文件".into());
    }
    Ok(())
}

pub fn open_read(path: &Path, allow_delete: bool) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | if allow_delete { FILE_SHARE_DELETE } else { 0 })
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|e| format!("无法安全读取文件：{e}"))?;
    check_file(&file)?;
    Ok(file)
}

pub fn create_new(path: &Path) -> Result<File> {
    OpenOptions::new()
        .write(true)
        .read(true)
        .create_new(true)
        .share_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_WRITE_THROUGH)
        .open(path)
        .map_err(|e| format!("无法准备更新文件，请检查占用、空间和写入权限：{e}"))
}

// Pin each ancestor without FILE_SHARE_DELETE. Directory swaps/junction traversal are rejected.
pub fn pin_parents(path: &Path) -> Result<Vec<File>> {
    job::validate_absolute(path)?;
    let mut dirs: Vec<_> = path.parent().ok_or("缺少父目录")?.ancestors().collect();
    dirs.reverse();
    let mut guards = Vec::new();
    for dir in dirs {
        let handle = unsafe {
            CreateFileW(
                wide(dir).as_ptr(),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(error("无法锁定路径目录"));
        }
        let file = unsafe { File::from_raw_handle(handle) };
        if file
            .metadata()
            .map_err(|e| e.to_string())?
            .file_attributes()
            & FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return Err("路径中不允许重解析点或目录链接".into());
        }
        guards.push(file);
    }
    Ok(guards)
}

pub fn lock(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .access_mode(GENERIC_READ | GENERIC_WRITE | DELETE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_DELETE_ON_CLOSE)
        .open(path)
        .map_err(|e| format!("同一 EXE 的更新锁不可用（已有任务或权限不足）：{e}"))?;
    check_file(&file)?;
    Ok(file)
}

pub fn replace(target: &Path, new: &Path, displaced: &Path) -> Result<()> {
    if unsafe {
        ReplaceFileW(
            wide(target).as_ptr(),
            wide(new).as_ptr(),
            wide(displaced).as_ptr(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    } == 0
    {
        return Err(error("EXE 替换失败"));
    }
    Ok(())
}

pub fn move_file(source: &Path, target: &Path, overwrite: bool) -> Result<()> {
    if unsafe {
        MoveFileExW(
            wide(source).as_ptr(),
            wide(target).as_ptr(),
            MOVEFILE_WRITE_THROUGH
                | if overwrite {
                    MOVEFILE_REPLACE_EXISTING
                } else {
                    0
                },
        )
    } == 0
    {
        return Err(error("文件原子移动失败"));
    }
    Ok(())
}

pub struct ProcessGuard(File);
pub fn process_info(pid: u32) -> Result<(ProcessGuard, String, PathBuf)> {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid) };
    if handle.is_null() {
        return Err(error("无法读取原程序进程"));
    }
    let file = unsafe { File::from_raw_handle(handle) };
    let (mut created, mut exit, mut kernel, mut user) = unsafe { std::mem::zeroed() };
    if unsafe { GetProcessTimes(handle, &mut created, &mut exit, &mut kernel, &mut user) } == 0 {
        return Err(error("无法读取进程创建时间"));
    }
    let mut path = vec![0u16; 32768];
    let mut len = path.len() as u32;
    if unsafe { QueryFullProcessImageNameW(handle, 0, path.as_mut_ptr(), &mut len) } == 0 {
        return Err(error("无法读取进程路径"));
    }
    let creation = ((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64;
    Ok((
        ProcessGuard(file),
        creation.to_string(),
        PathBuf::from(String::from_utf16_lossy(&path[..len as usize])),
    ))
}

pub fn wait_process(process: &Process, target: &Path, timeout: u32) -> Result<()> {
    let handle = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
            0,
            process.pid,
        )
    };
    if handle.is_null() {
        if unsafe { GetLastError() } == ERROR_INVALID_PARAMETER {
            return Ok(());
        }
        return Err(error("无法验证旧进程是否退出"));
    }
    // Keep the first handle open while checking identity to prevent PID reuse.
    let _keep = unsafe { File::from_raw_handle(handle) };
    if unsafe { WaitForSingleObject(handle, 0) } == WAIT_OBJECT_0 {
        return Ok(());
    }
    let (guard, creation, path) = match process_info(process.pid) {
        Ok(info) => info,
        Err(_) if unsafe { WaitForSingleObject(handle, 0) } == WAIT_OBJECT_0 => return Ok(()),
        Err(e) => return Err(e),
    };
    if creation != process.creation_time || !same_path(&path, target) {
        return Err("PID、进程创建时间或原程序路径不匹配".into());
    }
    match unsafe { WaitForSingleObject(guard.0.as_raw_handle(), timeout) } {
        WAIT_OBJECT_0 => Ok(()),
        WAIT_TIMEOUT => Err("原程序尚未退出，请关闭后重试".into()),
        _ => Err(error("等待原程序退出失败")),
    }
}

pub fn same_path(a: &Path, b: &Path) -> bool {
    fn normalize(p: &Path) -> String {
        p.to_string_lossy()
            .trim_start_matches("\\\\?\\")
            .to_lowercase()
    }
    normalize(a) == normalize(b)
}

pub fn ensure_not_running(target: &Path) -> Result<()> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(error("无法检查运行中的程序"));
    }
    let _snapshot = unsafe { File::from_raw_handle(snapshot) };
    let mut entry = unsafe { std::mem::zeroed::<PROCESSENTRY32W>() };
    entry.dwSize = std::mem::size_of_val(&entry) as u32;
    let mut next = unsafe { Process32FirstW(snapshot, &mut entry) };
    while next != 0 {
        let end = entry
            .szExeFile
            .iter()
            .position(|c| *c == 0)
            .unwrap_or(entry.szExeFile.len());
        let name = String::from_utf16_lossy(&entry.szExeFile[..end]);
        if target
            .file_name()
            .is_some_and(|s| s.to_string_lossy().eq_ignore_ascii_case(&name))
        {
            match process_info(entry.th32ProcessID) {
                Ok((guard, _, path)) if same_path(&path, target) => {
                    if unsafe { WaitForSingleObject(guard.0.as_raw_handle(), 0) } != WAIT_OBJECT_0 {
                        return Err("目标程序仍有运行中的进程".into());
                    }
                }
                Ok(_) => {}
                Err(e) => {
                    // Toolhelp is a snapshot: a matching process may exit during inspection.
                    let h = unsafe { OpenProcess(SYNCHRONIZE, 0, entry.th32ProcessID) };
                    if h.is_null() {
                        if unsafe { GetLastError() } != ERROR_INVALID_PARAMETER {
                            return Err(e);
                        }
                    } else {
                        let _guard = unsafe { File::from_raw_handle(h) };
                        if unsafe { WaitForSingleObject(h, 0) } != WAIT_OBJECT_0 {
                            return Err(e);
                        }
                    }
                }
            }
        }
        next = unsafe { Process32NextW(snapshot, &mut entry) };
    }
    Ok(())
}

pub fn verify_exe(path: &Path, hash: &str, version: &str, size: Option<u64>) -> Result<File> {
    let mut file = open_read(path, true)?;
    if size.is_some_and(|n| file.metadata().map(|m| m.len()).ok() != Some(n))
        || job::hash_file(&mut file)? != hash
    {
        return Err("EXE 摘要或大小不匹配".into());
    }
    let mut dos = [0u8; 64];
    file.read_exact(&mut dos).map_err(|_| "EXE 文件头无效")?;
    if &dos[..2] != b"MZ" {
        return Err("不是 Windows EXE".into());
    }
    let offset = u32::from_le_bytes(dos[60..64].try_into().unwrap());
    if offset > 16 * 1024 * 1024 {
        return Err("PE 偏移异常".into());
    }
    file.seek(SeekFrom::Start(offset as u64))
        .map_err(|e| e.to_string())?;
    let mut pe = [0u8; 94];
    file.read_exact(&mut pe).map_err(|_| "PE 头不完整")?;
    if &pe[..4] != b"PE\0\0"
        || u16::from_le_bytes([pe[4], pe[5]]) != 0x8664
        || u16::from_le_bytes([pe[24], pe[25]]) != 0x20b
        || u16::from_le_bytes([pe[22], pe[23]]) & 0x2000 != 0
    {
        return Err("仅允许 x64 Windows 主程序 EXE".into());
    }
    unsafe {
        let path = wide(path);
        let mut unused = 0;
        let len = GetFileVersionInfoSizeW(path.as_ptr(), &mut unused);
        if len == 0 || len > 1024 * 1024 {
            return Err("缺少合法的产品版本资源".into());
        }
        let mut data = vec![0u8; len as usize];
        if GetFileVersionInfoW(path.as_ptr(), 0, len, data.as_mut_ptr().cast()) == 0 {
            return Err(error("无法读取版本资源"));
        }
        let mut ptr = std::ptr::null_mut();
        let mut length = 0;
        if VerQueryValueW(
            data.as_ptr().cast(),
            wide("\\").as_ptr(),
            &mut ptr,
            &mut length,
        ) == 0
            || length < std::mem::size_of::<VS_FIXEDFILEINFO>() as u32
        {
            return Err("版本资源无效".into());
        }
        let info = std::ptr::read_unaligned(ptr as *const VS_FIXEDFILEINFO);
        let expected = semver::Version::parse(version).map_err(|_| "版本无效")?;
        if info.dwSignature != 0xfeef04bd
            || info.dwFileVersionMS >> 16 != expected.major as u32
            || info.dwFileVersionMS & 0xffff != expected.minor as u32
            || info.dwFileVersionLS >> 16 != expected.patch as u32
            || info.dwFileVersionLS & 0xffff != 0
        {
            return Err("EXE 内部版本与更新元数据不一致".into());
        }
        if VerQueryValueW(
            data.as_ptr().cast(),
            wide("\\VarFileInfo\\Translation").as_ptr(),
            &mut ptr,
            &mut length,
        ) == 0
            || length < 4
        {
            return Err("版本语言资源无效".into());
        }
        let language = std::ptr::read_unaligned(ptr as *const u16);
        let codepage = std::ptr::read_unaligned((ptr as *const u16).add(1));
        for (key, expected) in [
            ("ProductName", "CastoriceWish"),
            // tauri-build 2.7 emits ProductName/FileDescription; OriginalFilename is absent.
            ("FileDescription", "CastoriceWish"),
        ] {
            let query = wide(format!(
                "\\StringFileInfo\\{language:04x}{codepage:04x}\\{key}"
            ));
            if VerQueryValueW(data.as_ptr().cast(), query.as_ptr(), &mut ptr, &mut length) == 0
                || length == 0
                || length > 256
            {
                return Err("缺少 CastoriceWish 产品身份".into());
            }
            let text = String::from_utf16_lossy(std::slice::from_raw_parts(
                ptr as *const u16,
                length as usize,
            ))
            .trim_end_matches('\0')
            .to_string();
            if text != expected {
                return Err("EXE 不是已授权的 CastoriceWish 产品".into());
            }
        }
    }
    file.rewind().map_err(|e| e.to_string())?;
    Ok(file)
}
