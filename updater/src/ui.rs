use castoricewish_updater::{job::Job, platform::wide, replace, startup::ReadyEvent, Result};
use std::result::Result::Ok;
use std::{
    ptr::{null, null_mut},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::*,
    Graphics::{Gdi::*, GdiPlus::*},
    System::LibraryLoader::GetModuleHandleW,
    UI::{HiDpi::*, WindowsAndMessaging::*},
};

const MINIMUM: Duration = Duration::from_secs(3);
fn resource(id: u16) -> *const u16 {
    id as usize as *const u16
}
struct Shared {
    painted: Option<Instant>,
    result: Option<Result<replace::Outcome>>,
}
struct View {
    shared: Arc<Mutex<Shared>>,
    pixels: Vec<u8>,
    image: *mut GpBitmap,
    scale: f32,
    failed: bool,
    reason: String,
    #[cfg(feature = "test-trust")]
    frames: Vec<(f32, f32)>,
    #[cfg(feature = "test-trust")]
    first_frame_before_show: Option<bool>,
}

fn wait_minimum(shared: &Arc<Mutex<Shared>>) {
    loop {
        let remaining = shared
            .lock()
            .unwrap()
            .painted
            .map(|t| MINIMUM.saturating_sub(t.elapsed()));
        match remaining {
            Some(d) if d.is_zero() => break,
            Some(d) => std::thread::sleep(d.min(Duration::from_millis(40))),
            None => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

pub fn run(
    load: impl FnOnce() -> Result<Job> + Send + 'static,
    ready: Option<ReadyEvent>,
) -> Result<()> {
    let started = Instant::now();
    unsafe {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let mut token = 0;
        let startup = GdiplusStartupInput {
            GdiplusVersion: 1,
            DebugEventCallback: 0,
            SuppressBackgroundThread: 0,
            SuppressExternalCodecs: 1,
        };
        if GdiplusStartup(&mut token, &startup, null_mut()) != 0 {
            return Err("无法初始化窗口绘制".into());
        }
        let result = run_window(load, ready, started);
        GdiplusShutdown(token);
        result
    }
}

unsafe fn run_window(
    load: impl FnOnce() -> Result<Job> + Send + 'static,
    ready: Option<ReadyEvent>,
    _started: Instant,
) -> Result<()> {
    #[cfg(feature = "test-trust")]
    let gdiplus_ms = _started.elapsed().as_secs_f64() * 1000.0;
    #[cfg(feature = "test-trust")]
    if let Ok(delay) = std::env::var("CW_UPDATER_TEST_STARTUP_DELAY_MS") {
        std::thread::sleep(Duration::from_millis(
            delay.parse::<u64>().unwrap_or(0).min(5000),
        ));
    }
    let shared = Arc::new(Mutex::new(Shared {
        painted: None,
        result: None,
    }));
    let mut decoder = png::Decoder::new(std::io::Cursor::new(include_bytes!(
        "../../public/castorice-buns-icon-simple.png"
    )));
    decoder.set_transformations(
        png::Transformations::EXPAND | png::Transformations::STRIP_16 | png::Transformations::ALPHA,
    );
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let mut pixels = vec![0; reader.output_buffer_size().ok_or("图标过大")?];
    let info = reader.next_frame(&mut pixels).map_err(|e| e.to_string())?;
    if info.color_type != png::ColorType::Rgba {
        return Err("图标必须是 RGBA PNG".into());
    }
    for rgba in pixels.as_chunks_mut::<4>().0 {
        rgba.swap(0, 2);
    }
    #[cfg(feature = "test-trust")]
    let decoded_ms = _started.elapsed().as_secs_f64() * 1000.0;
    let mut image = null_mut();
    if GdipCreateBitmapFromScan0(
        info.width as i32,
        info.height as i32,
        (info.width * 4) as i32,
        0x26200a,
        pixels.as_mut_ptr(),
        &mut image,
    ) != 0
    {
        return Err("无法读取图标".into());
    }
    let class = wide("CastoriceWish.IndependentUpdater.v1");
    let instance = GetModuleHandleW(null());
    let wc = WNDCLASSW {
        lpfnWndProc: Some(wndproc),
        hInstance: instance,
        lpszClassName: class.as_ptr(),
        hCursor: LoadCursorW(null_mut(), IDC_ARROW),
        // MAKEINTRESOURCEW(1), not a dereferenced memory pointer.
        hIcon: LoadIconW(instance, resource(1)),
        ..std::mem::zeroed()
    };
    if RegisterClassW(&wc) == 0 {
        GdipDisposeImage(image.cast());
        return Err("无法注册更新窗口".into());
    }
    let scale = GetDpiForSystem() as f32 / 96.0;
    let mut view = Box::new(View {
        shared: shared.clone(),
        pixels,
        image,
        scale,
        failed: false,
        reason: String::new(),
        #[cfg(feature = "test-trust")]
        frames: Vec::new(),
        #[cfg(feature = "test-trust")]
        first_frame_before_show: None,
    });
    let width = (420.0 * scale) as i32;
    let height = (150.0 * scale) as i32;
    let hwnd = CreateWindowExW(
        WS_EX_APPWINDOW | WS_EX_LAYERED,
        class.as_ptr(),
        wide("CastoriceWish 更新助手").as_ptr(),
        WS_POPUP,
        (GetSystemMetrics(SM_CXSCREEN) - width) / 2,
        (GetSystemMetrics(SM_CYSCREEN) - height) / 2,
        width,
        height,
        null_mut(),
        null_mut(),
        instance,
        (&mut *view as *mut View).cast(),
    );
    if hwnd.is_null() {
        GdipDisposeImage(image.cast());
        return Err("无法创建更新窗口".into());
    }
    // Publish the complete off-screen surface while still hidden. Showing a normal
    // window before WM_PAINT lets the compositor display an empty white surface,
    // especially while GDI+ initializes fonts for the first time.
    if let Err(error) = present(hwnd, &mut view) {
        DestroyWindow(hwnd);
        GdipDisposeImage(image.cast());
        return Err(error);
    }
    #[cfg(feature = "test-trust")]
    let prepared_ms = _started.elapsed().as_secs_f64() * 1000.0;
    ShowWindow(hwnd, SW_SHOW);
    // The host may close only after this complete surface becomes visible.
    if let Some(ready) = ready {
        if IsWindowVisible(hwnd) == 0 {
            DestroyWindow(hwnd);
            GdipDisposeImage(image.cast());
            return Err("更新窗口尚未显示，已停止交接".into());
        }
        if let Err(error) = ready.signal() {
            DestroyWindow(hwnd);
            GdipDisposeImage(image.cast());
            return Err(error);
        }
    }
    #[cfg(feature = "test-trust")]
    let shown_ms = _started.elapsed().as_secs_f64() * 1000.0;
    // Count only visible time; preparing the first frame must not shorten the
    // minimum display interval. No update work starts before the window is ready.
    shared.lock().unwrap().painted = Some(Instant::now());
    let worker_shared = shared.clone();
    let worker = std::thread::spawn(move || {
        let result = load().and_then(|job| replace::execute(job, || wait_minimum(&worker_shared)));
        wait_minimum(&worker_shared);
        worker_shared.lock().unwrap().result = Some(result);
    });
    SetTimer(hwnd, 1, 16, None);
    let mut message = std::mem::zeroed();
    loop {
        let code = GetMessageW(&mut message, null_mut(), 0, 0);
        if code <= 0 {
            break;
        }
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    let _ = worker.join();
    #[cfg(feature = "test-trust")]
    if let Some(path) = std::env::var_os("CW_UPDATER_TEST_TRACE") {
        let shown = shared
            .lock()
            .unwrap()
            .painted
            .map(|t| t.elapsed().as_secs_f64())
            .unwrap_or(0.0);
        let trace = serde_json::json!({"shownSeconds":shown,"frames":view.frames,"firstFrameBeforeShow":view.first_frame_before_show,"startupMilliseconds":{"gdiplus":gdiplus_ms,"decoded":decoded_ms,"prepared":prepared_ms,"shown":shown_ms},"failed":view.failed,"logicalSize":[420,150],"scale":scale});
        let _ = std::fs::write(path, serde_json::to_vec_pretty(&trace).unwrap());
    }
    GdipDisposeImage(view.image.cast());
    // Pixel backing memory remains alive until GDI+ image disposal.
    let _ = view.pixels.len();
    let result = shared
        .lock()
        .unwrap()
        .result
        .take()
        .ok_or("更新任务未完成")?;
    result.map(|_| ())
}

unsafe extern "system" fn wndproc(hwnd: HWND, message: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if message == WM_NCCREATE {
        let creation = &*(l as *const CREATESTRUCTW);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, creation.lpCreateParams as isize);
    }
    let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut View;
    if ptr.is_null() {
        return DefWindowProcW(hwnd, message, w, l);
    }
    let view = &mut *ptr;
    match message {
        WM_ERASEBKGND => 1,
        WM_TIMER => {
            let shared = view.shared.lock().unwrap();
            if let Some(result) = &shared.result {
                match result {
                    Ok(_) => {
                        drop(shared);
                        DestroyWindow(hwnd);
                        return 0;
                    }
                    Err(reason) => {
                        if !view.failed {
                            view.failed = true;
                            view.reason = reason.clone();
                            SetWindowTextW(
                                hwnd,
                                wide(format!("CastoriceWish 更新失败：{reason}")).as_ptr(),
                            );
                            KillTimer(hwnd, 1);
                        }
                    }
                }
            }
            drop(shared);
            InvalidateRect(hwnd, null(), 0);
            0
        }
        WM_PAINT => {
            let mut ps = std::mem::zeroed();
            BeginPaint(hwnd, &mut ps);
            // A failed refresh retains the last complete layered surface.
            let _ = present(hwnd, view);
            EndPaint(hwnd, &ps);
            0
        }
        WM_LBUTTONUP => {
            let x = (l as u16 as i16) as f32 / view.scale;
            let y = ((l >> 16) as u16 as i16) as f32 / view.scale;
            if view.failed && (326.0..405.0).contains(&x) && (111.0..143.0).contains(&y) {
                DestroyWindow(hwnd);
            }
            0
        }
        WM_KEYDOWN if view.failed && (w == 27 || w == 13) => {
            DestroyWindow(hwnd);
            0
        }
        WM_CLOSE => {
            if view.failed {
                DestroyWindow(hwnd);
            }
            0
        }
        WM_NCHITTEST => {
            let mut point = POINT {
                x: (l as u16 as i16) as i32,
                y: ((l >> 16) as u16 as i16) as i32,
            };
            ScreenToClient(hwnd, &mut point);
            if view.failed
                && point.x as f32 / view.scale > 326.0
                && point.y as f32 / view.scale > 111.0
            {
                HTCLIENT as isize
            } else {
                HTCAPTION as isize
            }
        }
        WM_DESTROY => {
            KillTimer(hwnd, 1);
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, message, w, l),
    }
}

unsafe fn text(
    graphics: *mut GpGraphics,
    family: *mut GpFontFamily,
    value: &str,
    size: f32,
    color: u32,
    rect: RectF,
) {
    let mut font = null_mut();
    let mut brush = null_mut();
    GdipCreateFont(family, size, 0, UnitPixel, &mut font);
    GdipCreateSolidFill(color, &mut brush);
    let value: Vec<u16> = value.encode_utf16().collect();
    GdipDrawString(
        graphics,
        value.as_ptr(),
        value.len() as i32,
        font,
        &rect,
        null(),
        brush.cast(),
    );
    GdipDeleteBrush(brush.cast());
    GdipDeleteFont(font);
}

unsafe fn present(hwnd: HWND, view: &mut View) -> Result<()> {
    // A screen-compatible DC also works before the window becomes visible;
    // drawing to a hidden window's client DC would be clipped away.
    let dc = GetDC(null_mut());
    let mut bounds = std::mem::zeroed();
    GetClientRect(hwnd, &mut bounds);
    let memory = CreateCompatibleDC(dc);
    let bitmap = CreateCompatibleBitmap(dc, bounds.right, bounds.bottom);
    if dc.is_null() || memory.is_null() || bitmap.is_null() {
        if !bitmap.is_null() {
            DeleteObject(bitmap);
        }
        if !memory.is_null() {
            DeleteDC(memory);
        }
        if !dc.is_null() {
            ReleaseDC(null_mut(), dc);
        }
        return Err("无法创建更新窗口画面".into());
    }
    let previous = SelectObject(memory, bitmap);
    let mut graphics = null_mut();
    if GdipCreateFromHDC(memory, &mut graphics) != 0 {
        SelectObject(memory, previous);
        DeleteObject(bitmap);
        DeleteDC(memory);
        ReleaseDC(null_mut(), dc);
        return Err("无法初始化更新窗口画面".into());
    }
    GdipGraphicsClear(graphics, 0xff191722);
    // Include the thin border in the same surface so no non-client frame can
    // appear separately from the icon and text.
    let mut border = null_mut();
    GdipCreatePen1(0xff393045, 1.0, UnitPixel, &mut border);
    GdipDrawRectangle(
        graphics,
        border,
        0.5,
        0.5,
        (bounds.right - 1) as f32,
        (bounds.bottom - 1) as f32,
    );
    GdipDeletePen(border);
    GdipSetInterpolationMode(graphics, InterpolationModeHighQualityBicubic);
    GdipSetTextRenderingHint(graphics, TextRenderingHintAntiAliasGridFit);
    GdipScaleWorldTransform(graphics, view.scale, view.scale, MatrixOrderPrepend);
    let elapsed = view
        .shared
        .lock()
        .unwrap()
        .painted
        .map(|t| t.elapsed().as_secs_f32())
        .unwrap_or(0.0);
    let angle = if view.failed {
        0.0
    } else {
        (elapsed * std::f32::consts::TAU / 1.2).sin() * 8.0
    };
    #[cfg(feature = "test-trust")]
    view.frames.push((elapsed, angle));
    GdipTranslateWorldTransform(graphics, 78.0, 75.0, MatrixOrderPrepend);
    GdipRotateWorldTransform(graphics, angle, MatrixOrderPrepend);
    GdipDrawImageRectI(graphics, view.image.cast(), -46, -46, 92, 92);
    GdipResetWorldTransform(graphics);
    GdipScaleWorldTransform(graphics, view.scale, view.scale, MatrixOrderPrepend);
    let mut family = null_mut();
    GdipCreateFontFamilyFromName(wide("Microsoft YaHei UI").as_ptr(), null_mut(), &mut family);
    if view.failed {
        text(
            graphics,
            family,
            "更新失败",
            20.0,
            0xffe9c1d5,
            RectF {
                X: 148.0,
                Y: 23.0,
                Width: 245.0,
                Height: 32.0,
            },
        );
        // Keep the complete reason in the window title; bounded on-canvas copy stays concise.
        let reason: String = view.reason.chars().take(70).collect();
        text(
            graphics,
            family,
            &reason,
            12.0,
            0xffbcb5c9,
            RectF {
                X: 148.0,
                Y: 60.0,
                Width: 248.0,
                Height: 47.0,
            },
        );
        let mut button = null_mut();
        GdipCreateSolidFill(0xff393045, &mut button);
        GdipFillRectangle(graphics, button.cast(), 328.0, 113.0, 69.0, 27.0);
        GdipDeleteBrush(button.cast());
        text(
            graphics,
            family,
            "关闭",
            13.0,
            0xffefeaf5,
            RectF {
                X: 348.0,
                Y: 117.0,
                Width: 40.0,
                Height: 23.0,
            },
        );
    } else {
        text(
            graphics,
            family,
            "正在更新…",
            22.0,
            0xffeee8f6,
            RectF {
                X: 148.0,
                Y: 59.0,
                Width: 250.0,
                Height: 40.0,
            },
        );
    }
    GdipDeleteFontFamily(family);
    GdipDeleteGraphics(graphics);
    let size = SIZE {
        cx: bounds.right,
        cy: bounds.bottom,
    };
    let source = POINT { x: 0, y: 0 };
    let published = UpdateLayeredWindow(
        hwnd,
        dc,
        null(),
        &size,
        memory,
        &source,
        0,
        null(),
        ULW_OPAQUE,
    );
    let error = GetLastError();
    #[cfg(feature = "test-trust")]
    if published != 0 && view.first_frame_before_show.is_none() {
        view.first_frame_before_show = Some(IsWindowVisible(hwnd) == 0);
    }
    SelectObject(memory, previous);
    DeleteObject(bitmap);
    DeleteDC(memory);
    ReleaseDC(null_mut(), dc);
    if published == 0 {
        return Err(format!("无法显示更新窗口画面（Windows 错误 {error}）"));
    }
    Ok(())
}
