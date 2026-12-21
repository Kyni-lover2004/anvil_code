//! Windows Computer Use backend: GDI screen capture and user32 input/clipboard APIs.

use std::ffi::c_void;
use std::mem::size_of;
use std::ptr::{null, null_mut};
use std::thread::sleep;
use std::time::Duration;

use base64::Engine as _;
use opencode_kit::client_mcp::McpResult;
use serde_json::{Value, json};
use windows_sys::Win32::Foundation::{CloseHandle, GlobalFree, HGLOBAL, HWND, LPARAM, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleDC, CreateDIBSection,
    DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, ReleaseDC, SRCCOPY, SelectObject,
};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows_sys::Win32::System::Ole::CF_UNICODETEXT;
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_WHEEL, VkKeyScanW, keybd_event, mouse_event,
};
use windows_sys::Win32::UI::Shell::ShellExecuteW;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GWL_EXSTYLE, GetForegroundWindow, GetSystemMetrics, GetWindowLongW, GetWindowRect,
    GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible, SM_CXSCREEN,
    SM_CYSCREEN, SW_SHOWNORMAL, SetCursorPos, WS_EX_TOOLWINDOW,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
};

use super::Policy;
use super::common::{encode_jpeg, max_width};

pub(super) fn execute(name: &str, args: &Value, policy: &Policy) -> McpResult {
    match name {
        "computer_screenshot" => screenshot(args, policy),
        "computer_windows" => windows(args, policy),
        "computer_click" => click(args),
        "computer_type" => type_text(args),
        "computer_key" => press_key(args),
        "computer_scroll" => scroll(args),
        "computer_open_app" => open_app(args),
        _ => McpResult::error(format!("Unknown Computer Use tool: {name}")),
    }
}

pub(super) fn frontmost_app() -> Option<String> {
    let name = unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return None;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(fg, &mut pid);
        process_name(pid)
    };
    (!name.is_empty()).then_some(name)
}

pub(super) fn window_owner(window_id: u64) -> Option<String> {
    let name = unsafe {
        let hwnd = window_id as usize as HWND;
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        process_name(pid)
    };
    (!name.is_empty()).then_some(name)
}

fn screenshot(args: &Value, policy: &Policy) -> McpResult {
    let (cap_x, cap_y, width, height) = if let Some(id) = args.get("windowID").and_then(Value::as_u64) {
        let hwnd = id as usize as HWND;
        let mut rect = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
            return McpResult::error(format!("Invalid windowID {id}"));
        }
        (rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top)
    } else if args.get("display").and_then(Value::as_u64).is_some_and(|n| n != 1) {
        return McpResult::error("For another monitor, select its windowID from computer_windows.");
    } else {
        unsafe { (0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) }
    };
    let (rgb, w, h) = match capture_rgb(cap_x, cap_y, width, height) {
        Ok(v) => v,
        Err(e) => return McpResult::error(e),
    };
    let max_w = max_width(args);
    let (jpeg, img_w, img_h) = match encode_jpeg(rgb, w as u32, h as u32, max_w, 82) {
        Ok(v) => v,
        Err(e) => return McpResult::error(e),
    };
    let front = unsafe {
        let fg = GetForegroundWindow();
        let mut pid = 0u32;
        if !fg.is_null() {
            GetWindowThreadProcessId(fg, &mut pid);
        }
        process_name(pid)
    };
    let b64 = base64::engine::general_purpose::STANDARD.encode(&jpeg);
    let front_allowed = !front.is_empty() && (!policy.is_active() || policy.allows(&front));
    let meta = json!({
        "captureX": cap_x,
        "captureY": cap_y,
        "logicalWidth": w,
        "logicalHeight": h,
        "imageWidth": img_w,
        "imageHeight": img_h,
        "frontmostApp": if front_allowed { Value::String(front) } else { Value::Null },
        "coordinateNote": super::common::COORDINATES
    });
    McpResult::with_image(meta.to_string(), b64, "image/jpeg")
}

fn capture_rgb(x: i32, y: i32, width: i32, height: i32) -> Result<(Vec<u8>, i32, i32), String> {
    if width <= 0 || height <= 0 {
        return Err("Invalid capture dimensions".into());
    }
    unsafe {
        let screen_dc = GetDC(null_mut());
        if screen_dc.is_null() {
            return Err("Failed to get the screen device context".into());
        }
        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_null() {
            ReleaseDC(null_mut(), screen_dc);
            return Err("Failed to create a compatible device context".into());
        }
        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..Default::default()
        };
        let mut bits: *mut c_void = null_mut();
        let bmp = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        if bmp.is_null() || bits.is_null() {
            DeleteDC(mem_dc);
            ReleaseDC(null_mut(), screen_dc);
            return Err("Failed to allocate the screenshot bitmap".into());
        }
        let old = SelectObject(mem_dc, bmp);
        let copied = BitBlt(mem_dc, 0, 0, width, height, screen_dc, x, y, SRCCOPY | CAPTUREBLT);
        let data = if copied != 0 {
            // Convert directly from the live DIB; avoid a second full BGRA allocation.
            let pixels = width as usize * height as usize;
            let bgra = std::slice::from_raw_parts(bits.cast::<u8>(), pixels * 4);
            let mut rgb = Vec::with_capacity(pixels * 3);
            for chunk in bgra.chunks_exact(4) {
                rgb.extend_from_slice(&[chunk[2], chunk[1], chunk[0]]);
            }
            rgb
        } else {
            Vec::new()
        };
        SelectObject(mem_dc, old);
        DeleteObject(bmp);
        DeleteDC(mem_dc);
        ReleaseDC(null_mut(), screen_dc);
        if copied == 0 || data.is_empty() {
            return Err("Screen capture failed (BitBlt returned an error)".into());
        }
        Ok((data, width, height))
    }
}

unsafe extern "system" fn enum_window(hwnd: HWND, lparam: LPARAM) -> i32 {
    let (out, include_desktop) = unsafe { &mut *(lparam as *mut (Vec<Value>, bool)) };
    if out.len() >= 40 {
        return 0;
    }
    if unsafe { IsWindowVisible(hwnd) } == 0 {
        return 1;
    }
    let ex_style = unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) } as u32;
    if !*include_desktop && (ex_style & WS_EX_TOOLWINDOW) != 0 {
        return 1;
    }
    let mut rect = RECT::default();
    if unsafe { GetWindowRect(hwnd, &mut rect) } == 0 {
        return 1;
    }
    let width = rect.right - rect.left;
    let height = rect.bottom - rect.top;
    if !*include_desktop && (width < 40 || height < 24) {
        return 1;
    }
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    let title = if len > 0 {
        let mut buf = vec![0u16; len as usize + 1];
        let n = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    } else {
        String::new()
    };
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    let app = unsafe { process_name(pid) };
    out.push(json!({
        "windowID": hwnd as usize,
        "app": app,
        "pid": pid,
        "title": title,
        "x": rect.left,
        "y": rect.top,
        "width": width,
        "height": height,
        "layer": 0
    }));
    1
}

fn windows(args: &Value, policy: &Policy) -> McpResult {
    let include_desktop = args.get("includeDesktop").and_then(Value::as_bool).unwrap_or(false);
    let mut collected: Vec<Value> = Vec::new();
    let mut ctx = (collected, include_desktop);
    unsafe {
        EnumWindows(Some(enum_window), &mut ctx as *mut _ as LPARAM);
    }
    collected = ctx.0;
    if policy.is_active() {
        collected.retain(|w| w.get("app").and_then(Value::as_str).is_some_and(|app| policy.allows(app)));
    }
    let (screen_w, screen_h, front) = unsafe {
        let fg = GetForegroundWindow();
        let mut pid = 0u32;
        if !fg.is_null() {
            GetWindowThreadProcessId(fg, &mut pid);
        }
        (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN), process_name(pid))
    };
    let front_allowed = !front.is_empty() && (!policy.is_active() || policy.allows(&front));
    McpResult::json(json!({
        "screen": { "logicalWidth": screen_w, "logicalHeight": screen_h },
        "frontmostApp": if front_allowed { Value::String(front) } else { Value::Null },
        "accessibilityTrusted": true,
        "windows": collected
    }))
}

unsafe fn process_name(pid: u32) -> String {
    if pid == 0 {
        return String::new();
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 1024];
        let mut len = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(handle);
        if ok == 0 {
            return String::new();
        }
        let path = String::from_utf16_lossy(&buf[..len as usize]);
        path.rsplit(['\\', '/']).next().unwrap_or(&path).trim_end_matches(".exe").to_owned()
    }
}

fn click(args: &Value) -> McpResult {
    let Some(x) = args.get("x").and_then(Value::as_f64) else {
        return McpResult::error("Missing 'x'");
    };
    let Some(y) = args.get("y").and_then(Value::as_f64) else {
        return McpResult::error("Missing 'y'");
    };
    let (left, top, width, height) = unsafe {
        (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
         GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN))
    };
    let (px, py) = (x.round() as i32, y.round() as i32);
    if !(left..left + width).contains(&px) || !(top..top + height).contains(&py) {
        return McpResult::error("Point is outside the virtual screen.");
    }
    let right = args.get("button").and_then(Value::as_str) == Some("right");
    let action = args.get("action").and_then(Value::as_str).unwrap_or("click");
    let down = if right { MOUSEEVENTF_RIGHTDOWN } else { MOUSEEVENTF_LEFTDOWN };
    let up = if right { MOUSEEVENTF_RIGHTUP } else { MOUSEEVENTF_LEFTUP };
    unsafe {
        if SetCursorPos(px, py) == 0 {
            return McpResult::error("Failed to move the cursor");
        }
        match action {
            "move" => {}
            "down" => mouse_event(down, 0, 0, 0, 0),
            "up" => mouse_event(up, 0, 0, 0, 0),
            "click" => {
                let clicks = if args.get("clicks").and_then(Value::as_u64) == Some(2) { 2 } else { 1 };
                for i in 0..clicks {
                    mouse_event(down, 0, 0, 0, 0);
                    sleep(Duration::from_millis(20));
                    mouse_event(up, 0, 0, 0, 0);
                    if i + 1 < clicks {
                        sleep(Duration::from_millis(40));
                    }
                }
            }
            other => return McpResult::error(format!("Unsupported click action '{other}'")),
        }
    }
    McpResult::json(json!({ "ok": true, "x": px, "y": py }))
}

fn key_event(vk: u8, extended: bool, up: bool) {
    let mut flags: KEYBD_EVENT_FLAGS = 0;
    if extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    unsafe { keybd_event(vk, 0, flags, 0) };
}

fn key_lookup(raw: &str) -> Option<(u8, bool, bool)> {
    let named = match raw.trim().to_ascii_lowercase().as_str() {
        "return" | "enter" => Some((0x0D, false, false)),
        "tab" => Some((0x09, false, false)),
        "space" | " " => Some((0x20, false, false)),
        "backspace" | "delete" => Some((0x08, false, false)),
        "forwarddelete" | "del" => Some((0x2E, false, true)),
        "escape" | "esc" => Some((0x1B, false, false)),
        "left" | "arrowleft" => Some((0x25, false, true)),
        "up" | "arrowup" => Some((0x26, false, true)),
        "right" | "arrowright" => Some((0x27, false, true)),
        "down" | "arrowdown" => Some((0x28, false, true)),
        "home" => Some((0x24, false, true)),
        "end" => Some((0x23, false, true)),
        "pageup" => Some((0x21, false, true)),
        "pagedown" => Some((0x22, false, true)),
        "f1" => Some((0x70, false, false)),
        "f2" => Some((0x71, false, false)),
        "f3" => Some((0x72, false, false)),
        "f4" => Some((0x73, false, false)),
        "f5" => Some((0x74, false, false)),
        "f6" => Some((0x75, false, false)),
        "f7" => Some((0x76, false, false)),
        "f8" => Some((0x77, false, false)),
        "f9" => Some((0x78, false, false)),
        "f10" => Some((0x79, false, false)),
        "f11" => Some((0x7A, false, false)),
        "f12" => Some((0x7B, false, false)),
        _ => None,
    };
    if let Some(hit) = named {
        return Some(hit);
    }
    let mut chars = raw.chars();
    let ch = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    let scan = unsafe { VkKeyScanW(ch as u32 as u16) };
    if scan == -1 {
        return None;
    }
    let scan = scan as u16;
    let vk = (scan & 0xFF) as u8;
    let shift = (scan >> 8) & 1 != 0;
    Some((vk, shift, false))
}

fn modifier_vk(raw: &str) -> Option<(u8, bool)> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "cmd" | "command" | "win" | "super" | "meta" => Some((0x5B, true)),
        "ctrl" | "control" => Some((0x11, false)),
        "alt" | "option" => Some((0x12, false)),
        "shift" => Some((0x10, false)),
        _ => None,
    }
}

fn press_key(args: &Value) -> McpResult {
    let Some(raw_key) = args.get("key").and_then(Value::as_str) else {
        return McpResult::error("Missing 'key'");
    };
    let Some((vk, needs_shift, extended)) = key_lookup(raw_key) else {
        return McpResult::error(format!("Unsupported key name '{raw_key}'"));
    };
    let mut mods: Vec<(u8, bool)> = Vec::new();
    if let Some(list) = args.get("modifiers").and_then(Value::as_array) {
        for value in list {
            let Some(name) = value.as_str() else { continue };
            let Some(m) = modifier_vk(name) else {
                return McpResult::error(format!("Unsupported modifier '{name}'"));
            };
            if !mods.iter().any(|(existing, _)| *existing == m.0) {
                mods.push(m);
            }
        }
    }
    if needs_shift && !mods.iter().any(|(existing, _)| *existing == 0x10) {
        mods.push((0x10, false));
    }
    for (m, ext) in &mods {
        key_event(*m, *ext, false);
    }
    sleep(Duration::from_millis(10));
    key_event(vk, extended, false);
    sleep(Duration::from_millis(20));
    key_event(vk, extended, true);
    for (m, ext) in mods.iter().rev() {
        key_event(*m, *ext, true);
    }
    McpResult::json(json!({ "ok": true, "key": raw_key }))
}

fn scroll(args: &Value) -> McpResult {
    let Some(dy) = args.get("deltaY").and_then(Value::as_i64) else {
        return McpResult::error("Missing integer 'deltaY'");
    };
    let dx = args.get("deltaX").and_then(Value::as_i64).unwrap_or(0);
    unsafe {
        if let (Some(x), Some(y)) = (
            args.get("x").and_then(Value::as_f64),
            args.get("y").and_then(Value::as_f64),
        ) {
            SetCursorPos(x.round() as i32, y.round() as i32);
        }
    }
    let wheel = |delta: i64| -> i32 {
        if delta == 0 {
            return 0;
        }
        let steps = ((delta.abs() + 99) / 100).clamp(1, 20) as i32;
        let sign = if delta > 0 { 1 } else { -1 };
        sign * steps * 120
    };
    let wy = wheel(dy.clamp(-2000, 2000));
    let wx = wheel(dx.clamp(-2000, 2000));
    unsafe {
        if wy != 0 {
            mouse_event(MOUSEEVENTF_WHEEL, 0, 0, wy, 0);
        }
        if wx != 0 {
            mouse_event(MOUSEEVENTF_HWHEEL, 0, 0, wx, 0);
        }
    }
    McpResult::json(json!({ "ok": true }))
}

fn type_text(args: &Value) -> McpResult {
    let Some(text) = args.get("text").and_then(Value::as_str) else {
        return McpResult::error("Missing 'text'");
    };
    let previous = get_clipboard_text();
    if let Err(e) = set_clipboard_text(text) {
        return McpResult::error(e);
    }
    sleep(Duration::from_millis(30));
    key_event(0x11, false, false);
    key_event(0x56, false, false);
    sleep(Duration::from_millis(20));
    key_event(0x56, false, true);
    key_event(0x11, false, true);
    sleep(Duration::from_millis(60));
    if let Some(prev) = previous {
        let _ = set_clipboard_text(&prev);
    }
    McpResult::json(json!({ "ok": true, "chars": text.chars().count() }))
}

fn get_clipboard_text() -> Option<String> {
    unsafe {
        if OpenClipboard(null_mut()) == 0 {
            return None;
        }
        let handle = GetClipboardData(CF_UNICODETEXT as u32);
        if handle.is_null() {
            CloseClipboard();
            return None;
        }
        let ptr = GlobalLock(handle as HGLOBAL);
        if ptr.is_null() {
            CloseClipboard();
            return None;
        }
        let p = ptr as *const u16;
        let mut len = 0usize;
        while len < 1_000_000 && *p.add(len) != 0 {
            len += 1;
        }
        let text = String::from_utf16_lossy(std::slice::from_raw_parts(p, len));
        GlobalUnlock(handle as HGLOBAL);
        CloseClipboard();
        Some(text)
    }
}

fn set_clipboard_text(text: &str) -> Result<(), String> {
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    wide.push(0);
    let bytes = wide.len() * 2;
    unsafe {
        if OpenClipboard(null_mut()) == 0 {
            return Err("Failed to open the clipboard".into());
        }
        if EmptyClipboard() == 0 {
            CloseClipboard();
            return Err("Failed to clear the clipboard".into());
        }
        let handle = GlobalAlloc(GMEM_MOVEABLE, bytes);
        if handle.is_null() {
            CloseClipboard();
            return Err("Failed to allocate clipboard memory".into());
        }
        let ptr = GlobalLock(handle);
        if ptr.is_null() {
            GlobalFree(handle);
            CloseClipboard();
            return Err("Failed to lock clipboard memory".into());
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, ptr as *mut u8, bytes);
        GlobalUnlock(handle);
        if SetClipboardData(CF_UNICODETEXT as u32, handle).is_null() {
            GlobalFree(handle);
            CloseClipboard();
            return Err("Failed to set the clipboard text".into());
        }
        CloseClipboard();
    }
    Ok(())
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn shell_open(target: &str) -> Result<(), String> {
    let verb = wide("open");
    let file = wide(target);
    let result = unsafe {
        ShellExecuteW(
            null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize > 32 {
        Ok(())
    } else {
        Err(format!("ShellExecuteW failed for '{target}'"))
    }
}

fn open_app(args: &Value) -> McpResult {
    if let Some(app) = args.get("app").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        let app = app.trim();
        if shell_open(app).is_ok() {
            return McpResult::json(json!({ "ok": true }));
        }
        let candidates = std::env::var_os("PATH")
            .map(|p| {
                std::env::split_paths(&p)
                    .flat_map(|dir| [dir.join(app), dir.join(format!("{app}.exe"))])
                    .filter(|candidate| candidate.is_file())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        if let Some(exe) = candidates.first() {
            match std::process::Command::new(exe).spawn() {
                Ok(_) => return McpResult::json(json!({ "ok": true })),
                Err(e) => return McpResult::error(format!("Failed to launch '{app}': {e}")),
            }
        }
        return McpResult::error(format!("Application not found: '{app}'"));
    }
    if let Some(target) = args.get("path").or_else(|| args.get("url")).and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        let trimmed = target.trim();
        if trimmed.starts_with('-') {
            return McpResult::error("Invalid path or URL starting with '-'");
        }
        return match shell_open(trimmed) {
            Ok(()) => McpResult::json(json!({ "ok": true })),
            Err(e) => McpResult::error(e),
        };
    }
    McpResult::error("Provide 'app', 'path', or 'url'")
}
