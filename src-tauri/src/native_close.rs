//! Per-window Win32 entry points. No global keyboard hooks/shortcuts.
use tauri::{Manager, WebviewWindow};
use windows_sys::Win32::{
    Foundation::*,
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::*,
    },
};
const RECOVER: usize = 0x1ef0; // Custom system commands must be below 0xf000 and aligned to 16.
const SUBCLASS: usize = 0x4357;

unsafe extern "system" fn procedure(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    data: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(procedure), SUBCLASS);
        drop(Box::from_raw(data as *mut tauri::AppHandle));
    } else if message == WM_SYSCOMMAND && wparam & 0xfff0 == RECOVER {
        let app = &*(data as *const tauri::AppHandle);
        if let Some(window) = app.get_webview_window("main") {
            crate::closing::request_close(&window, true);
        }
        return 0;
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

pub fn attach(window: &WebviewWindow) -> tauri::Result<()> {
    let hwnd = window.hwnd()?.0;
    // setup runs on the owning UI thread; subclass removal happens on that same thread.
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        SetWindowLongPtrW(hwnd, GWL_STYLE, style | WS_SYSMENU as isize);
        let menu = GetSystemMenu(hwnd, 0);
        let title: Vec<u16> = "恢复关闭（保留已保存档案）…"
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let data = Box::into_raw(Box::new(window.app_handle().clone()));
        if menu.is_null() || SetWindowSubclass(hwnd, Some(procedure), SUBCLASS, data as usize) == 0
        {
            drop(Box::from_raw(data));
            return Err(tauri::Error::Io(std::io::Error::last_os_error()));
        }
        AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
        if AppendMenuW(menu, MF_STRING, RECOVER, title.as_ptr()) == 0 {
            return Err(tauri::Error::Io(std::io::Error::last_os_error()));
        }
    }
    let hwnd = hwnd as isize;
    let directory = window
        .state::<crate::Runtime>()
        .store
        .directory()
        .to_owned();
    window.with_webview(move |webview| unsafe {
        use webview2_com::{AcceleratorKeyPressedEventHandler, Microsoft::Web::WebView2::Win32::*};
        let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND(0);
                let mut key = 0;
                args.KeyEventKind(&mut kind)?;
                args.VirtualKey(&mut key)?;
                // SYSTEM_KEY_DOWN is Alt+key. Post and return: COM forbids cross-process
                // calls inside this synchronous input callback until Handled is set.
                if kind == COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
                    && (key == 0x73 || key == 0x20)
                {
                    args.SetHandled(true)?;
                    let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                    args.PhysicalKeyStatus(&mut status)?;
                    if status.WasKeyDown.as_bool() {
                        return Ok(());
                    }
                    if key == 0x73 {
                        PostMessageW(hwnd as _, WM_CLOSE, 0, 0);
                    } else {
                        PostMessageW(hwnd as _, WM_SYSCOMMAND, SC_KEYMENU as usize, 0x20);
                    }
                }
            }
            Ok(())
        }));
        let mut token = 0;
        let result = webview
            .controller()
            .add_AcceleratorKeyPressed(&handler, &mut token);
        // The system menu/taskbar entry still works if the controller observer is unavailable.
        // Registration failures are visible in the same redacted local diagnostics.
        crate::diagnostics::record(
            &directory,
            "native.accelerator",
            serde_json::json!({"success":result.is_ok()}),
        );
    })
}
