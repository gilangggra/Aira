// Interactive Screen Snip + 100% local Windows Native OCR (Windows.Media.Ocr).
// Zero external binaries, zero API keys: captures the virtual desktop with GDI,
// opens a fast native Win32 crosshair rubberband overlay, crops to PNG, runs
// Windows.Media.Ocr, copies extracted text to clipboard, and returns the image
// path + recognized text so the notch can attach it straight to Ask AI.

use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnipOcrResult {
    pub image_path: String,
    pub image_name: String,
    pub text: String,
    pub width: u32,
    pub height: u32,
}

/// Normalizes two drag endpoints into `(left, top, width, height)` clamped to `(max_w, max_h)`.
pub fn normalize_rect(
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
    max_w: i32,
    max_h: i32,
) -> Option<(u32, u32, u32, u32)> {
    let left = x0.min(x1).clamp(0, max_w);
    let top = y0.min(y1).clamp(0, max_h);
    let right = x0.max(x1).clamp(0, max_w);
    let bottom = y0.max(y1).clamp(0, max_h);
    let w = right - left;
    let h = bottom - top;
    if w < 8 || h < 8 {
        return None;
    }
    Some((left as u32, top as u32, w as u32, h as u32))
}

/// Crops a top-down BGRA pixel buffer and converts it to RGBA bytes.
pub fn crop_bgra_to_rgba(
    bgra: &[u8],
    src_w: u32,
    src_h: u32,
    rx: u32,
    ry: u32,
    rw: u32,
    rh: u32,
) -> Result<Vec<u8>, String> {
    if rx.saturating_add(rw) > src_w || ry.saturating_add(rh) > src_h || rw == 0 || rh == 0 {
        return Err("Crop rectangle out of bounds".into());
    }
    let expected = (src_w as usize)
        .checked_mul(src_h as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(|| "Source dimensions overflow".to_string())?;
    if bgra.len() < expected {
        return Err("Source pixel buffer too small".into());
    }
    let mut out = vec![0u8; (rw as usize) * (rh as usize) * 4];
    for row in 0..rh {
        let src_row = ((ry + row) as usize) * (src_w as usize) * 4 + (rx as usize) * 4;
        let dst_row = (row as usize) * (rw as usize) * 4;
        for col in 0..(rw as usize) {
            let s = src_row + col * 4;
            let d = dst_row + col * 4;
            out[d] = bgra[s + 2]; // R
            out[d + 1] = bgra[s + 1]; // G
            out[d + 2] = bgra[s]; // B
            out[d + 3] = 255; // A
        }
    }
    Ok(out)
}

/// Encodes an RGBA pixel buffer to PNG bytes using the `png` crate.
pub fn encode_rgba_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut buf, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("PNG header error: {e}"))?;
        writer
            .write_image_data(rgba)
            .map_err(|e| format!("PNG encode error: {e}"))?;
    }
    Ok(buf)
}

#[tauri::command]
pub async fn screen_snip_ocr(app: tauri::AppHandle) -> Result<Option<SnipOcrResult>, String> {
    #[cfg(windows)]
    {
        // Hide the island briefly so the notch itself does not block the screenshot.
        let was_visible = crate::island::window(&app)
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        if was_visible {
            if let Some(w) = crate::island::window(&app) {
                let _ = w.hide();
            }
            tokio::time::sleep(std::time::Duration::from_millis(90)).await;
        }

        let res = tauri::async_runtime::spawn_blocking(win::run_snip_and_ocr)
            .await
            .map_err(|e| format!("Snip task failed: {e}"))?;

        if was_visible {
            if let Some(w) = crate::island::window(&app) {
                let _ = w.show();
            }
        }
        res
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("Screen Snip & OCR is currently supported on Windows.".into())
    }
}

#[tauri::command]
pub async fn ocr_image_file(path: String) -> Result<String, String> {
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let bytes = std::fs::read(&path).map_err(|e| format!("Failed to read image: {e}"))?;
            win::ocr_image_bytes(&bytes)
        })
        .await
        .map_err(|e| format!("OCR task failed: {e}"))?
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("Local OCR is currently supported on Windows.".into())
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::time::{SystemTime, UNIX_EPOCH};
    use windows::core::{w, PCWSTR};
    use windows::Graphics::Imaging::BitmapDecoder;
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};
    use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreateDIBSection,
        CreatePen, DeleteDC, DeleteObject, EndPaint, GetDC, GetDIBits, GetStockObject,
        InvalidateRect, Rectangle, ReleaseDC, SelectObject, BI_RGB, BITMAPINFO, BITMAPINFOHEADER,
        DIB_RGB_COLORS, HBITMAP, HDC, NULL_BRUSH, PAINTSTRUCT, PS_SOLID, SRCCOPY,
    };
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Input::KeyboardAndMouse::{ReleaseCapture, SetCapture, VK_ESCAPE};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
        GetSystemMetrics, LoadCursorW, PostQuitMessage, RegisterClassW, SetForegroundWindow,
        ShowWindow, TranslateMessage, UnregisterClassW, IDC_CROSS, MSG, SM_CXVIRTUALSCREEN,
        SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_SHOW, WM_ERASEBKGND,
        WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_PAINT, WM_RBUTTONDOWN,
        WNDCLASSW, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
    };

    struct SnipState {
        width: i32,
        height: i32,
        bright_dc: HDC,
        dim_dc: HDC,
        dragging: bool,
        x0: i32,
        y0: i32,
        x1: i32,
        y1: i32,
        result: Option<(u32, u32, u32, u32)>,
    }

    thread_local! {
        static SNIP_STATE: RefCell<Option<SnipState>> = const { RefCell::new(None) };
    }

    fn loword(v: usize) -> i32 {
        (v & 0xFFFF) as i16 as i32
    }

    fn hiword(v: usize) -> i32 {
        ((v >> 16) & 0xFFFF) as i16 as i32
    }

    unsafe extern "system" fn snip_wndproc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_ERASEBKGND => LRESULT(1),
            WM_KEYDOWN => {
                if wparam.0 == VK_ESCAPE.0 as usize {
                    SNIP_STATE.with(|cell| {
                        if let Some(st) = cell.borrow_mut().as_mut() {
                            st.result = None;
                        }
                    });
                    PostQuitMessage(0);
                    return LRESULT(0);
                }
                DefWindowProcW(hwnd, msg, wparam, lparam)
            }
            WM_RBUTTONDOWN => {
                SNIP_STATE.with(|cell| {
                    if let Some(st) = cell.borrow_mut().as_mut() {
                        st.result = None;
                    }
                });
                PostQuitMessage(0);
                LRESULT(0)
            }
            WM_LBUTTONDOWN => {
                let x = loword(lparam.0 as usize);
                let y = hiword(lparam.0 as usize);
                SNIP_STATE.with(|cell| {
                    if let Some(st) = cell.borrow_mut().as_mut() {
                        st.dragging = true;
                        st.x0 = x;
                        st.y0 = y;
                        st.x1 = x;
                        st.y1 = y;
                    }
                });
                let _ = SetCapture(hwnd);
                let _ = InvalidateRect(Some(hwnd), None, false);
                LRESULT(0)
            }
            WM_MOUSEMOVE => {
                let mut repaint = false;
                let x = loword(lparam.0 as usize);
                let y = hiword(lparam.0 as usize);
                SNIP_STATE.with(|cell| {
                    if let Some(st) = cell.borrow_mut().as_mut() {
                        if st.dragging {
                            st.x1 = x;
                            st.y1 = y;
                            repaint = true;
                        }
                    }
                });
                if repaint {
                    let _ = InvalidateRect(Some(hwnd), None, false);
                }
                LRESULT(0)
            }
            WM_LBUTTONUP => {
                let x = loword(lparam.0 as usize);
                let y = hiword(lparam.0 as usize);
                let _ = ReleaseCapture();
                SNIP_STATE.with(|cell| {
                    if let Some(st) = cell.borrow_mut().as_mut() {
                        if st.dragging {
                            st.dragging = false;
                            st.x1 = x;
                            st.y1 = y;
                            st.result = normalize_rect(
                                st.x0, st.y0, st.x1, st.y1, st.width, st.height,
                            );
                        }
                    }
                });
                PostQuitMessage(0);
                LRESULT(0)
            }
            WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                let hdc = BeginPaint(hwnd, &mut ps);
                SNIP_STATE.with(|cell| {
                    if let Some(st) = cell.borrow().as_ref() {
                        // Double buffer into a memory DC to avoid flicker.
                        let buf_dc = CreateCompatibleDC(Some(hdc));
                        let buf_bmp = CreateCompatibleBitmap(hdc, st.width, st.height);
                        let old_bmp = SelectObject(buf_dc, buf_bmp.into());

                        let _ = BitBlt(
                            buf_dc,
                            0,
                            0,
                            st.width,
                            st.height,
                            Some(st.dim_dc),
                            0,
                            0,
                            SRCCOPY,
                        );

                        if st.dragging {
                            if let Some((rx, ry, rw, rh)) = normalize_rect(
                                st.x0, st.y0, st.x1, st.y1, st.width, st.height,
                            ) {
                                let _ = BitBlt(
                                    buf_dc,
                                    rx as i32,
                                    ry as i32,
                                    rw as i32,
                                    rh as i32,
                                    Some(st.bright_dc),
                                    rx as i32,
                                    ry as i32,
                                    SRCCOPY,
                                );
                                // #0A84FF in COLORREF (0x00BBGGRR) = 0x00FF840A
                                let pen = CreatePen(PS_SOLID, 2, COLORREF(0x00FF_840A));
                                let old_pen = SelectObject(buf_dc, pen.into());
                                let old_brush = SelectObject(buf_dc, GetStockObject(NULL_BRUSH));
                                let _ = Rectangle(
                                    buf_dc,
                                    rx as i32,
                                    ry as i32,
                                    (rx + rw) as i32,
                                    (ry + rh) as i32,
                                );
                                SelectObject(buf_dc, old_brush);
                                SelectObject(buf_dc, old_pen);
                                let _ = DeleteObject(pen.into());
                            }
                        }

                        let _ = BitBlt(hdc, 0, 0, st.width, st.height, Some(buf_dc), 0, 0, SRCCOPY);
                        SelectObject(buf_dc, old_bmp);
                        let _ = DeleteObject(buf_bmp.into());
                        let _ = DeleteDC(buf_dc);
                    }
                });
                let _ = EndPaint(hwnd, &ps);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    fn create_dib_from_bgra(
        ref_dc: HDC,
        width: i32,
        height: i32,
        bgra: &[u8],
    ) -> Result<(HDC, HBITMAP), String> {
        unsafe {
            let mem_dc = CreateCompatibleDC(Some(ref_dc));
            if mem_dc.is_invalid() {
                return Err("Failed to create memory DC".into());
            }
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height, // top-down
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut c_void = std::ptr::null_mut();
            let bmp = CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
                .map_err(|e| format!("CreateDIBSection failed: {e}"))?;
            if bits.is_null() {
                let _ = DeleteObject(bmp.into());
                let _ = DeleteDC(mem_dc);
                return Err("CreateDIBSection returned null buffer".into());
            }
            std::ptr::copy_nonoverlapping(bgra.as_ptr(), bits.cast::<u8>(), bgra.len());
            SelectObject(mem_dc, bmp.into());
            Ok((mem_dc, bmp))
        }
    }

    fn capture_virtual_desktop() -> Result<(i32, i32, i32, i32, Vec<u8>), String> {
        unsafe {
            let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if vw <= 0 || vh <= 0 {
                return Err("Invalid screen dimensions".into());
            }

            let screen_dc = GetDC(None);
            if screen_dc.is_invalid() {
                return Err("GetDC failed".into());
            }
            let mem_dc = CreateCompatibleDC(Some(screen_dc));
            let bmp = CreateCompatibleBitmap(screen_dc, vw, vh);
            let old = SelectObject(mem_dc, bmp.into());

            let blt = BitBlt(mem_dc, 0, 0, vw, vh, Some(screen_dc), vx, vy, SRCCOPY);
            let mut pixels = vec![0u8; (vw as usize) * (vh as usize) * 4];
            let mut bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: vw,
                    biHeight: -vh, // top-down BGRA
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let rows = GetDIBits(
                mem_dc,
                bmp,
                0,
                vh as u32,
                Some(pixels.as_mut_ptr().cast::<c_void>()),
                &mut bmi,
                DIB_RGB_COLORS,
            );

            SelectObject(mem_dc, old);
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(None, screen_dc);

            if blt.is_err() || rows == 0 {
                return Err("Failed to capture screen pixels".into());
            }
            Ok((vx, vy, vw, vh, pixels))
        }
    }

    pub fn ocr_image_bytes(bytes: &[u8]) -> Result<String, String> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        let stream =
            InMemoryRandomAccessStream::new().map_err(|e| format!("Stream init failed: {e}"))?;
        let writer =
            DataWriter::CreateDataWriter(&stream).map_err(|e| format!("DataWriter failed: {e}"))?;
        writer
            .WriteBytes(bytes)
            .map_err(|e| format!("WriteBytes failed: {e}"))?;
        writer
            .StoreAsync()
            .map_err(|e| format!("StoreAsync failed: {e}"))?
            .get()
            .map_err(|e| format!("StoreAsync wait failed: {e}"))?;
        writer
            .FlushAsync()
            .map_err(|e| format!("FlushAsync failed: {e}"))?
            .get()
            .map_err(|e| format!("FlushAsync wait failed: {e}"))?;
        let _ = writer.DetachStream();
        stream
            .Seek(0)
            .map_err(|e| format!("Seek failed: {e}"))?;

        let decoder = BitmapDecoder::CreateAsync(&stream)
            .map_err(|e| format!("BitmapDecoder failed: {e}"))?
            .get()
            .map_err(|e| format!("BitmapDecoder wait failed: {e}"))?;
        let bitmap = decoder
            .GetSoftwareBitmapAsync()
            .map_err(|e| format!("GetSoftwareBitmapAsync failed: {e}"))?
            .get()
            .map_err(|e| format!("GetSoftwareBitmapAsync wait failed: {e}"))?;

        let engine = OcrEngine::TryCreateFromUserProfileLanguages()
            .map_err(|e| format!("Windows OCR engine unavailable: {e}"))?;
        let ocr_result = engine
            .RecognizeAsync(&bitmap)
            .map_err(|e| format!("OCR RecognizeAsync failed: {e}"))?
            .get()
            .map_err(|e| format!("OCR RecognizeAsync wait failed: {e}"))?;

        let lines = ocr_result
            .Lines()
            .map_err(|e| format!("OCR Lines failed: {e}"))?;
        let mut out = Vec::new();
        for i in 0..lines.Size().unwrap_or(0) {
            if let Ok(line) = lines.GetAt(i) {
                if let Ok(txt) = line.Text() {
                    let s = txt.to_string();
                    if !s.trim().is_empty() {
                        out.push(s);
                    }
                }
            }
        }
        Ok(out.join("\n"))
    }

    pub fn run_snip_and_ocr() -> Result<Option<SnipOcrResult>, String> {
        let (vx, vy, vw, vh, bright_bgra) = capture_virtual_desktop()?;
        let mut dim_bgra = bright_bgra.clone();
        for px in dim_bgra.chunks_exact_mut(4) {
            px[0] = ((px[0] as u16 * 128) >> 8) as u8;
            px[1] = ((px[1] as u16 * 128) >> 8) as u8;
            px[2] = ((px[2] as u16 * 128) >> 8) as u8;
        }

        let selection = unsafe {
            let screen_dc = GetDC(None);
            let (bright_dc, bright_bmp) = create_dib_from_bgra(screen_dc, vw, vh, &bright_bgra)?;
            let (dim_dc, dim_bmp) = match create_dib_from_bgra(screen_dc, vw, vh, &dim_bgra) {
                Ok(pair) => pair,
                Err(e) => {
                    let _ = DeleteObject(bright_bmp.into());
                    let _ = DeleteDC(bright_dc);
                    let _ = ReleaseDC(None, screen_dc);
                    return Err(e);
                }
            };
            let _ = ReleaseDC(None, screen_dc);

            SNIP_STATE.with(|cell| {
                *cell.borrow_mut() = Some(SnipState {
                    width: vw,
                    height: vh,
                    bright_dc,
                    dim_dc,
                    dragging: false,
                    x0: 0,
                    y0: 0,
                    x1: 0,
                    y1: 0,
                    result: None,
                });
            });

            let hmodule = GetModuleHandleW(None).unwrap_or_default();
            let hinst: HINSTANCE = hmodule.into();
            let cls_name = w!("AiraSnipOverlayClass");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(snip_wndproc),
                hInstance: hinst,
                hCursor: LoadCursorW(None, IDC_CROSS).unwrap_or_default(),
                lpszClassName: cls_name,
                ..Default::default()
            };
            let _ = RegisterClassW(&wc);

            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                cls_name,
                PCWSTR::null(),
                WS_POPUP | WS_VISIBLE,
                vx,
                vy,
                vw,
                vh,
                None,
                None,
                Some(hinst),
                None,
            );

            let picked = if let Ok(hwnd) = hwnd {
                let _ = ShowWindow(hwnd, SW_SHOW);
                let _ = SetForegroundWindow(hwnd);
                let _ = InvalidateRect(Some(hwnd), None, false);

                let mut msg = MSG::default();
                while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = DestroyWindow(hwnd);
                SNIP_STATE.with(|cell| cell.borrow_mut().take().and_then(|st| st.result))
            } else {
                SNIP_STATE.with(|cell| {
                    let _ = cell.borrow_mut().take();
                });
                None
            };

            let _ = UnregisterClassW(cls_name, Some(hinst));
            let _ = DeleteObject(bright_bmp.into());
            let _ = DeleteDC(bright_dc);
            let _ = DeleteObject(dim_bmp.into());
            let _ = DeleteDC(dim_dc);
            picked
        };

        let Some((rx, ry, rw, rh)) = selection else {
            return Ok(None);
        };

        let rgba = crop_bgra_to_rgba(&bright_bgra, vw as u32, vh as u32, rx, ry, rw, rh)?;
        let png_bytes = encode_rgba_png(&rgba, rw, rh)?;

        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let image_name = format!("aira-snip-{ts}.png");
        let image_path = std::env::temp_dir().join(&image_name);
        std::fs::write(&image_path, &png_bytes)
            .map_err(|e| format!("Failed to save snip PNG: {e}"))?;

        let text = ocr_image_bytes(&png_bytes).unwrap_or_default();
        if !text.trim().is_empty() {
            if let Ok(mut cb) = arboard::Clipboard::new() {
                let _ = cb.set_text(text.clone());
            }
        }

        // Allow the saved temp file to be read by Ask AI's file attachment pipeline.
        let path_str = image_path.to_string_lossy().to_string();
        crate::files::allow_dropped(std::iter::once(path_str.clone()));

        let _ = RECT::default();
        Ok(Some(SnipOcrResult {
            image_path: path_str,
            image_name,
            text,
            width: rw,
            height: rh,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_rect_handles_reverse_drag_and_minimum_size() {
        assert_eq!(normalize_rect(100, 100, 104, 104, 1920, 1080), None);
        assert_eq!(
            normalize_rect(300, 250, 100, 50, 1920, 1080),
            Some((100, 50, 200, 200))
        );
        assert_eq!(
            normalize_rect(-20, 10, 50, 2000, 100, 100),
            Some((0, 10, 50, 90))
        );
    }

    #[test]
    fn crop_and_encode_png_outputs_valid_png_signature() {
        // 4x4 BGRA image with solid #112233 (B=0x33, G=0x22, R=0x11, A=0xFF)
        let mut bgra = Vec::with_capacity(4 * 4 * 4);
        for _ in 0..16 {
            bgra.extend_from_slice(&[0x33, 0x22, 0x11, 0xFF]);
        }
        let rgba = crop_bgra_to_rgba(&bgra, 4, 4, 1, 1, 2, 2).unwrap();
        assert_eq!(rgba.len(), 16);
        assert_eq!(&rgba[0..4], &[0x11, 0x22, 0x33, 0xFF]);
        let png = encode_rgba_png(&rgba, 2, 2).unwrap();
        assert_eq!(&png[0..8], b"\x89PNG\r\n\x1a\n");
    }
}
