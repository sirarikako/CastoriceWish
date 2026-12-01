//! Optional local credential; never part of state.json, exports, or error text.
use std::path::Path;
const FILE: &str = "github-token.dpapi";

pub fn configured(directory: &Path) -> bool {
    directory.join(FILE).is_file()
}
fn valid(token: &str) -> bool {
    !token.is_empty() && token.len() <= 4096 && token.bytes().all(|b| b.is_ascii_graphic())
}
pub fn save(directory: &Path, token: Option<String>) -> Result<bool, String> {
    save_named(directory, FILE, token)
}
pub fn save_sync(directory: &Path, token: Option<String>) -> Result<bool, String> {
    save_named(directory, "github-sync-token.dpapi", token)
}
pub fn sync_configured(directory: &Path) -> bool {
    directory.join("github-sync-token.dpapi").is_file()
}
fn save_named(directory: &Path, file: &str, token: Option<String>) -> Result<bool, String> {
    let Some(token) = token else {
        match std::fs::remove_file(directory.join(file)) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("无法移除 GitHub Token。".into()),
        }
        return Ok(false);
    };
    let token = token.trim();
    if !valid(token) {
        return Err("GitHub Token 格式无效，请重新输入。".into());
    }
    let encrypted = crypt(token.as_bytes(), true)?;
    crate::storage::atomic_write(&directory.join(file), &encrypted)
        .map_err(|_| "无法加密保存 GitHub Token。")?;
    Ok(true)
}
pub fn load(directory: &Path) -> Result<Option<String>, String> {
    load_named(directory, FILE)
}
pub fn load_sync(directory: &Path) -> Result<Option<String>, String> {
    load_named(directory, "github-sync-token.dpapi")
}
fn load_named(directory: &Path, file: &str) -> Result<Option<String>, String> {
    if !directory.join(file).is_file() {
        return Ok(None);
    }
    let bytes = crate::storage::read_bounded(&directory.join(file), 64 * 1024)
        .map_err(|_| "无法读取 GitHub Token，请在设置中重新保存或移除。")?;
    let token = String::from_utf8(crypt(&bytes, false)?)
        .map_err(|_| "GitHub Token 已损坏，请重新保存。")?;
    if !valid(&token) {
        return Err("GitHub Token 已损坏，请重新保存。".into());
    }
    Ok(Some(token))
}
#[cfg(windows)]
fn crypt(bytes: &[u8], protect: bool) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes.len() as u32,
        pbData: bytes.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // DPAPI is scoped to the current Windows user. All output is allocated by Windows.
    let success = unsafe {
        if protect {
            CryptProtectData(
                &input,
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if success == 0 {
        return Err("GitHub Token 加解密失败；更换电脑或 Windows 用户后请重新填写或移除。".into());
    }
    let result =
        unsafe { std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec() };
    unsafe {
        LocalFree(output.pbData.cast());
    }
    Ok(result)
}
#[cfg(not(windows))]
fn crypt(_: &[u8], _: bool) -> Result<Vec<u8>, String> {
    Err("当前系统不支持 Windows Token 加密存储。".into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn synthetic_token_is_encrypted_roundtrips_and_can_be_removed() {
        let dir = tempfile::tempdir().unwrap();
        let token = "synthetic-github-token-do-not-use";
        assert!(!configured(dir.path()));
        assert_eq!(load(dir.path()).unwrap(), None);
        assert!(save(dir.path(), Some(token.into())).unwrap());
        let bytes = std::fs::read(dir.path().join(FILE)).unwrap();
        assert!(!bytes.windows(token.len()).any(|b| b == token.as_bytes()));
        assert_eq!(load(dir.path()).unwrap().as_deref(), Some(token));
        assert!(save(dir.path(), Some("invalid\r\nheader".into())).is_err());
        assert_eq!(load(dir.path()).unwrap().as_deref(), Some(token));
        std::fs::write(dir.path().join(FILE), b"corrupt").unwrap();
        assert!(load(dir.path()).is_err());
        assert!(!save(dir.path(), None).unwrap());
    }
}
