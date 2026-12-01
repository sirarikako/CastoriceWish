//! In-memory handoff: the old window stays open until the helper has a complete frame.
use crate::{platform, Result};
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::Child,
};
use windows_sys::Win32::{Foundation::*, System::Threading::*};

const PREFIX: &str = "Local\\CastoriceWishUpdaterReady-";
pub const READY_TIMEOUT_MS: u32 = 15_000;

pub struct ReadyEvent {
    handle: OwnedHandle,
    name: String,
}
impl ReadyEvent {
    pub fn create() -> Result<Self> {
        let name = format!("{PREFIX}{}", uuid::Uuid::new_v4());
        let handle =
            unsafe { CreateEventW(std::ptr::null(), 1, 0, platform::wide(&name).as_ptr()) };
        if handle.is_null() {
            return Err(platform::error("无法准备更新窗口交接"));
        }
        let existed = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        if existed {
            return Err("更新窗口交接标识已存在".into());
        }
        Ok(Self { handle, name })
    }
    pub fn open(name: &str) -> Result<Self> {
        if name
            .strip_prefix(PREFIX)
            .and_then(|id| uuid::Uuid::parse_str(id).ok())
            .is_none()
        {
            return Err("更新窗口交接标识无效".into());
        }
        let handle = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, platform::wide(name).as_ptr()) };
        if handle.is_null() {
            return Err(platform::error("无法连接更新窗口交接"));
        }
        Ok(Self {
            handle: unsafe { OwnedHandle::from_raw_handle(handle) },
            name: name.into(),
        })
    }
    pub fn name(&self) -> &str {
        &self.name
    }
    pub fn signal(&self) -> Result<()> {
        if unsafe { SetEvent(self.handle.as_raw_handle()) } == 0 {
            return Err(platform::error("无法确认更新窗口就绪"));
        }
        Ok(())
    }
    pub fn wait(&self, child: &Child, timeout_ms: u32) -> Result<()> {
        // Prefer an exited helper over a simultaneous ready signal.
        let handles = [child.as_raw_handle(), self.handle.as_raw_handle()];
        match unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, timeout_ms) } {
            code if code == WAIT_OBJECT_0 + 1 => Ok(()),
            WAIT_OBJECT_0 => Err("更新助手在窗口就绪前退出，已保留主界面。".into()),
            WAIT_TIMEOUT => Err("更新助手启动超时，已保留主界面，请稍后重试。".into()),
            _ => Err(platform::error("无法等待更新窗口就绪")),
        }
    }
}
