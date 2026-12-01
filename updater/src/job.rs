use crate::{trust, Result};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::Read,
    path::{Component, Path, PathBuf},
};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Job {
    pub protocol_version: u32,
    pub current_version: String,
    pub target_version: String,
    pub original_exe: PathBuf,
    pub staged_exe: PathBuf,
    pub sha256: String,
    pub process: Process,
    pub restart: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ephemeral: bool,
    pub authorization: Authorization,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Process {
    pub pid: u32,
    // Decimal Windows FILETIME, never a JSON float.
    pub creation_time: String,
}

pub use crate::update_trust::{Authorization, Payload};

pub fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    let file = crate::platform::open_read(path, false)?;
    let mut bytes = Vec::new();
    file.take(65537)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("无法读取任务：{e}"))?;
    if bytes.len() > 65536 {
        return Err("任务文件过大".into());
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("JSON 格式无效：{e}"))
}

pub fn validate_absolute(path: &Path) -> Result<()> {
    let text = path.to_str().ok_or("路径必须是有效 Unicode")?;
    // Only ordinary drive-qualified paths; no UNC, device namespace, ADS or aliases.
    let bytes = text.as_bytes();
    if bytes.len() < 4
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || bytes[2] != b'\\'
        || text.len() > 220
    {
        return Err("仅支持本地盘符绝对路径（最长 220 字符）".into());
    }
    if text[2..].contains([':', '/', '\0']) {
        return Err("路径包含非法字符".into());
    }
    for part in path.components() {
        match part {
            Component::Normal(s) => {
                let s = s.to_str().ok_or("路径编码无效")?;
                let base = s.split('.').next().unwrap_or("").to_ascii_uppercase();
                if s.ends_with(['.', ' '])
                    || s.contains(['<', '>', '|', '?', '*', '"'])
                    || s.chars().any(|c| c.is_control())
                    || s.eq_ignore_ascii_case("CastoriceWish_Data")
                    || [
                        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6",
                        "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6",
                        "LPT7", "LPT8", "LPT9",
                    ]
                    .contains(&base.as_str())
                {
                    return Err("路径包含保留名称或用户数据目录".into());
                }
            }
            Component::ParentDir | Component::CurDir => return Err("路径不允许相对分量".into()),
            _ => {}
        }
    }
    // Path::components normalizes interior '.', so inspect the original too.
    if text
        .split('\\')
        .any(|s| s == "." || s == ".." || s.is_empty())
    {
        return Err("路径不允许空或相对分量".into());
    }
    crate::platform::local_drive(path)
}

impl Job {
    pub fn validate(&self) -> Result<()> {
        self.validate_context(true)
    }
    /// The application prepares its own PID; only the separate helper must reject its own PID.
    pub fn validate_handoff(&self) -> Result<()> {
        self.validate_context(false)
    }
    fn validate_context(&self, helper: bool) -> Result<()> {
        if self.protocol_version != 1 {
            return Err("不支持的任务协议版本".into());
        }
        self.authorization.verify()?;
        let p = &self.authorization.payload;
        if self.current_version != p.current_version
            || self.target_version != p.target_version
            || self.sha256 != p.target_sha256
        {
            return Err("任务内容与更新元数据不一致".into());
        }
        validate_absolute(&self.original_exe)?;
        validate_absolute(&self.staged_exe)?;
        if self.ephemeral {
            crate::session::validate(
                self.staged_exe.parent().ok_or("缺少更新工作目录")?,
                &self.original_exe,
            )?;
        }
        if self
            .original_exe
            .to_string_lossy()
            .eq_ignore_ascii_case(&self.staged_exe.to_string_lossy())
        {
            return Err("新旧文件不能相同".into());
        }
        if self.process.pid == 0
            || helper && self.process.pid == std::process::id()
            || self
                .process
                .creation_time
                .parse::<u64>()
                .ok()
                .filter(|v| *v > 0)
                .is_none()
        {
            return Err("原程序进程信息无效".into());
        }
        Ok(())
    }
}

impl Authorization {
    pub fn verify(&self) -> Result<()> {
        trust::verify(self)
    }
}

pub fn hash_file(file: &mut File) -> Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::{Seek, SeekFrom};
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    file.rewind().map_err(|e| e.to_string())?;
    Ok(hex::encode(hash.finalize()))
}
