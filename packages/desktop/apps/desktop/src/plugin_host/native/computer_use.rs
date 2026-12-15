//! Native macOS Computer Use MCP tools (`computer_*`) for local desktop sessions.
//! Runs off the UI thread via `rune::task::spawn` and communicates strictly with local macOS APIs
//! (`screencapture`, `sips`, CoreGraphics `CGEvent` / `CGWindowList` via JXA, and `/usr/bin/open`).

use opencode_kit::client_mcp::{McpCall, McpTool};
use serde_json::{Value, json};

/// Returns the Computer Use MCP tool catalog (macOS local sessions only).
pub fn tools() -> Vec<McpTool> {
    #[cfg(target_os = "macos")]
    {
        vec![
            McpTool::new(
                "computer_screenshot",
                "Capture the macOS screen or a specific windowID, resized for fast vision inspection, returning logical screen bounds so (x, y) coordinates match computer_click.",
                json!({
                    "type": "object",
                    "properties": {
                        "display": { "type": "integer", "minimum": 1, "description": "Optional 1-based display index." },
                        "windowID": { "type": "integer", "minimum": 1, "description": "Optional CGWindowID from computer_windows to capture a single window." },
                        "maxWidth": { "type": "integer", "minimum": 640, "maximum": 2048, "description": "Maximum image dimension in pixels (default 1440)." }
                    },
                    "additionalProperties": false
                }),
            ),
            McpTool::new(
                "computer_windows",
                "List visible macOS windows (windowID, app, pid, title, x, y, width, height), frontmost app, logical screen dimensions, and Accessibility trust status.",
                json!({
                    "type": "object",
                    "properties": {
                        "includeDesktop": { "type": "boolean", "description": "Include tiny/helper windows (default false)." }
                    },
                    "additionalProperties": false
                }),
            ),
            McpTool::new(
                "computer_click",
                "Move or click the macOS mouse cursor at logical screen coordinates (x, y).",
                json!({
                    "type": "object",
                    "properties": {
                        "x": { "type": "number", "description": "Logical X coordinate on screen." },
                        "y": { "type": "number", "description": "Logical Y coordinate on screen." },
                        "button": { "type": "string", "enum": ["left", "right"], "description": "Mouse button (default 'left')." },
                        "clicks": { "type": "integer", "minimum": 1, "maximum": 2, "description": "1 for single click, 2 for double click (default 1)." },
                        "action": { "type": "string", "enum": ["click", "move", "down", "up"], "description": "Mouse action (default 'click')." }
                    },
                    "required": ["x", "y"],
                    "additionalProperties": false
                }),
            ),
            McpTool::new(
                "computer_type",
                "Type arbitrary Unicode or ASCII text into the focused macOS application.",
                json!({
                    "type": "object",
                    "properties": {
                        "text": { "type": "string", "description": "Text to type." }
                    },
                    "required": ["text"],
                    "additionalProperties": false
                }),
            ),
            McpTool::new(
                "computer_key",
                "Press a keyboard key or shortcut (e.g. 'Return', 'Escape', 'Tab', or 'c' with modifiers ['cmd']).",
                json!({
                    "type": "object",
                    "properties": {
                        "key": { "type": "string", "description": "Key name such as 'Return', 'Tab', 'Escape', 'Space', 'Backspace', 'Up', 'Down', 'Left', 'Right', 'F1'..'F12', or single character." },
                        "modifiers": { "type": "array", "items": { "type": "string", "enum": ["cmd", "command", "ctrl", "control", "alt", "option", "shift"] }, "description": "Optional modifier keys held during press." }
                    },
                    "required": ["key"],
                    "additionalProperties": false
                }),
            ),
            McpTool::new(
                "computer_scroll",
                "Scroll at the current cursor or specified (x, y) logical coordinates in macOS.",
                json!({
                    "type": "object",
                    "properties": {
                        "x": { "type": "number", "description": "Optional logical X coordinate to move to before scrolling." },
                        "y": { "type": "number", "description": "Optional logical Y coordinate to move to before scrolling." },
                        "deltaX": { "type": "integer", "minimum": -2000, "maximum": 2000, "description": "Horizontal pixel scroll delta (default 0)." },
                        "deltaY": { "type": "integer", "minimum": -2000, "maximum": 2000, "description": "Vertical pixel scroll delta (negative scrolls down, positive scrolls up)." }
                    },
                    "required": ["deltaY"],
                    "additionalProperties": false
                }),
            ),
            McpTool::new(
                "computer_open_app",
                "Launch or focus a macOS application by name, or open a local file/URL.",
                json!({
                    "type": "object",
                    "properties": {
                        "app": { "type": "string", "description": "Application name, e.g. 'Safari' or 'Finder'." },
                        "path": { "type": "string", "description": "Local file or folder path to open." },
                        "url": { "type": "string", "description": "HTTP/HTTPS URL to open in default handler." }
                    },
                    "additionalProperties": false
                }),
            ),
        ]
    }
    #[cfg(not(target_os = "macos"))]
    {
        Vec::new()
    }
}

/// Dispatches a `computer_*` call off the UI thread; returns `Some(call)` for non-matching names.
pub fn call(call: McpCall) -> Option<McpCall> {
    if !call.name.starts_with("computer_") {
        return Some(call);
    }
    #[cfg(target_os = "macos")]
    {
        drop(rune::task::spawn("desktop-computer-use", move || {
            let res = macos::execute(&call.name, &call.arguments);
            call.respond(res);
        }));
        None
    }
    #[cfg(not(target_os = "macos"))]
    {
        call.respond(opencode_kit::client_mcp::McpResult::error("computer_* tools are currently implemented for macOS only."));
        None
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    use base64::Engine as _;
    use opencode_kit::client_mcp::McpResult;
    use serde_json::{Value, json};

    static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

    const AX_MSG: &str = "macOS Accessibility permission is required for Computer Use input. Open System Settings -> Privacy & Security -> Accessibility and enable Anvil Code.";
    const SC_MSG: &str = "macOS Screen Recording permission is required (or screencapture failed). Open System Settings -> Privacy & Security -> Screen & System Audio Recording and enable Anvil Code.";

    pub(super) fn execute(name: &str, args: &Value) -> McpResult {
        match name {
            "computer_screenshot" => screenshot(args),
            "computer_windows" => windows(args),
            "computer_click" => click(args),
            "computer_type" => type_text(args),
            "computer_key" => press_key(args),
            "computer_scroll" => scroll(args),
            "computer_open_app" => open_app(args),
            _ => McpResult::error(format!("Unknown Computer Use tool: {name}")),
        }
    }

    fn run_jxa(script: &str, arg: &Value) -> Result<Value, String> {
        let payload = serde_json::to_string(arg).map_err(|e| e.to_string())?;
        let out = Command::new("/usr/bin/osascript")
            .args(["-l", "JavaScript", "-e", script, "--", &payload])
            .output()
            .map_err(|e| format!("Failed to run osascript: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_owned();
            return Err(if err.is_empty() { "osascript failed".into() } else { err });
        }
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        if stdout.is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_str(&stdout).map_err(|e| format!("Invalid JXA output ({e}): {stdout}"))
    }

    fn screenshot(args: &Value) -> McpResult {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let raw_png: PathBuf = std::env::temp_dir().join(format!("anvil_cu_{pid}_{seq}.png"));
        let out_jpg: PathBuf = std::env::temp_dir().join(format!("anvil_cu_{pid}_{seq}.jpg"));

        let mut cmd = Command::new("/usr/sbin/screencapture");
        cmd.arg("-x").arg("-t").arg("png");
        if let Some(wid) = args.get("windowID").and_then(Value::as_u64) {
            cmd.arg("-l").arg(wid.to_string());
        } else if let Some(disp) = args.get("display").and_then(Value::as_u64) {
            cmd.arg("-D").arg(disp.to_string());
        }
        cmd.arg(&raw_png);
        let cap = match cmd.output() {
            Ok(o) => o,
            Err(e) => return McpResult::error(format!("Failed to invoke screencapture: {e}")),
        };
        if !cap.status.success() || !raw_png.is_file() {
            let _ = std::fs::remove_file(&raw_png);
            let detail = String::from_utf8_lossy(&cap.stderr).trim().to_owned();
            return McpResult::error(if detail.is_empty() { SC_MSG.into() } else { format!("{SC_MSG} ({detail})") });
        }

        let max_w = args.get("maxWidth").and_then(Value::as_u64).unwrap_or(1440).clamp(640, 2048);
        let sips = Command::new("/usr/bin/sips")
            .args(["-Z", &max_w.to_string(), "-s", "format", "jpeg", "-s", "formatOptions", "82"])
            .arg(&raw_png)
            .arg("--out")
            .arg(&out_jpg)
            .output();
        let _ = std::fs::remove_file(&raw_png);

        let bytes = match sips {
            Ok(o) if o.status.success() && out_jpg.is_file() => {
                let data = std::fs::read(&out_jpg);
                let dims = Command::new("/usr/bin/sips")
                    .args(["-g", "pixelWidth", "-g", "pixelHeight"])
                    .arg(&out_jpg)
                    .output()
                    .ok()
                    .map(|d| String::from_utf8_lossy(&d.stdout).into_owned())
                    .unwrap_or_default();
                let _ = std::fs::remove_file(&out_jpg);
                match data {
                    Ok(b) if !b.is_empty() => (b, dims),
                    _ => return McpResult::error(SC_MSG),
                }
            }
            _ => {
                let _ = std::fs::remove_file(&out_jpg);
                return McpResult::error(SC_MSG);
            }
        };

        let meta_jxa = run_jxa(
            r#"ObjC.import("CoreGraphics"); ObjC.import("AppKit");
            function run() {
              var b = $.CGDisplayBounds($.CGMainDisplayID());
              var f = $.NSWorkspace.sharedWorkspace.frontmostApplication;
              return JSON.stringify({
                logicalWidth: b.size.width,
                logicalHeight: b.size.height,
                frontmostApp: f ? ObjC.unwrap(f.localizedName) : null
              });
            }"#,
            &json!({}),
        )
        .unwrap_or_else(|_| json!({}));

        let img_w = parse_sips_dim(&bytes.1, "pixelWidth");
        let img_h = parse_sips_dim(&bytes.1, "pixelHeight");
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes.0);
        let meta = json!({
            "logicalWidth": meta_jxa.get("logicalWidth").cloned().unwrap_or(Value::Null),
            "logicalHeight": meta_jxa.get("logicalHeight").cloned().unwrap_or(Value::Null),
            "imageWidth": img_w,
            "imageHeight": img_h,
            "frontmostApp": meta_jxa.get("frontmostApp").cloned().unwrap_or(Value::Null),
            "coordinateNote": "Pass computer_click (x, y) in logical screen coordinates (0..logicalWidth, 0..logicalHeight)."
        });
        McpResult::with_image(meta.to_string(), b64, "image/jpeg")
    }

    fn parse_sips_dim(out: &str, key: &str) -> Option<u64> {
        out.lines()
            .find_map(|l| l.trim().strip_prefix(&format!("{key}:"))?.trim().parse::<u64>().ok())
    }

    fn windows(args: &Value) -> McpResult {
        let script = r#"ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices"); ObjC.import("AppKit");
        function run(argv) {
          var a = JSON.parse(argv[0]);
          var b = $.CGDisplayBounds($.CGMainDisplayID());
          var front = $.NSWorkspace.sharedWorkspace.frontmostApplication;
          var list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0));
          var wins = [];
          for (var i = 0; i < list.count && wins.length < 40; i++) {
            var w = list.objectAtIndex(i);
            var wb = w.objectForKey("kCGWindowBounds");
            var x = Number(ObjC.unwrap(wb.objectForKey("X")));
            var y = Number(ObjC.unwrap(wb.objectForKey("Y")));
            var width = Number(ObjC.unwrap(wb.objectForKey("Width")));
            var height = Number(ObjC.unwrap(wb.objectForKey("Height")));
            var layer = Number(ObjC.unwrap(w.objectForKey("kCGWindowLayer")));
            if (!a.includeDesktop && (layer !== 0 || width < 40 || height < 24)) continue;
            wins.push({
              windowID: Number(ObjC.unwrap(w.objectForKey("kCGWindowNumber"))),
              app: ObjC.unwrap(w.objectForKey("kCGWindowOwnerName")),
              pid: Number(ObjC.unwrap(w.objectForKey("kCGWindowOwnerPID"))),
              title: w.objectForKey("kCGWindowName") ? ObjC.unwrap(w.objectForKey("kCGWindowName")) : "",
              x: x, y: y, width: width, height: height, layer: layer
            });
          }
          return JSON.stringify({
            screen: { logicalWidth: b.size.width, logicalHeight: b.size.height },
            frontmostApp: front ? ObjC.unwrap(front.localizedName) : null,
            accessibilityTrusted: $.AXIsProcessTrusted(),
            windows: wins
          });
        }"#;
        match run_jxa(script, args) {
            Ok(v) => McpResult::json(v),
            Err(e) => McpResult::error(e),
        }
    }

    fn click(args: &Value) -> McpResult {
        let script = r#"ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices");
        function run(argv) {
          if (!$.AXIsProcessTrusted()) return JSON.stringify({ error: "AX" });
          var a = JSON.parse(argv[0]);
          var b = $.CGDisplayBounds($.CGMainDisplayID());
          var x = Math.max(0, Math.min(b.size.width - 1, Number(a.x)));
          var y = Math.max(0, Math.min(b.size.height - 1, Number(a.y)));
          var pt = { x: x, y: y };
          var right = a.button === "right";
          var downT = right ? $.kCGEventRightMouseDown : $.kCGEventLeftMouseDown;
          var upT = right ? $.kCGEventRightMouseUp : $.kCGEventLeftMouseUp;
          var btn = right ? $.kCGMouseButtonRight : $.kCGMouseButtonLeft;
          var act = a.action || "click";
          function post(t, clicks) {
            var ev = $.CGEventCreateMouseEvent($(), t, pt, btn);
            if (clicks > 1) $.CGEventSetIntegerValueField(ev, 1, clicks);
            $.CGEventPost($.kCGHIDEventTap, ev);
          }
          post($.kCGEventMouseMoved, 1);
          if (act === "down") post(downT, 1);
          else if (act === "up") post(upT, 1);
          else if (act === "click") {
            var n = a.clicks === 2 ? 2 : 1;
            for (var c = 1; c <= n; c++) {
              post(downT, c);
              delay(0.02);
              post(upT, c);
              if (c < n) delay(0.04);
            }
          }
          return JSON.stringify({ ok: true, x: x, y: y });
        }"#;
        match run_jxa(script, args) {
            Ok(v) if v.get("error").and_then(Value::as_str) == Some("AX") => McpResult::error(AX_MSG),
            Ok(v) => McpResult::json(v),
            Err(e) => McpResult::error(e),
        }
    }

    fn type_text(args: &Value) -> McpResult {
        let Some(text) = args.get("text").and_then(Value::as_str) else {
            return McpResult::error("Missing 'text'");
        };
        let script = r#"ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices"); ObjC.import("AppKit");
        function run(argv) {
          if (!$.AXIsProcessTrusted()) return JSON.stringify({ error: "AX" });
          var a = JSON.parse(argv[0]);
          var pb = $.NSPasteboard.generalPasteboard;
          var prev = pb.stringForType($.NSPasteboardTypeString);
          pb.clearContents;
          pb.setStringForType($(a.text), $.NSPasteboardTypeString);
          delay(0.02);
          var down = $.CGEventCreateKeyboardEvent($(), 9, true);
          var up = $.CGEventCreateKeyboardEvent($(), 9, false);
          $.CGEventSetFlags(down, $.kCGEventFlagMaskCommand);
          $.CGEventSetFlags(up, $.kCGEventFlagMaskCommand);
          $.CGEventPost($.kCGHIDEventTap, down);
          $.CGEventPost($.kCGHIDEventTap, up);
          delay(0.06);
          if (prev) { pb.clearContents; pb.setStringForType(prev, $.NSPasteboardTypeString); }
          return JSON.stringify({ ok: true, chars: a.text.length });
        }"#;
        match run_jxa(script, &json!({ "text": text })) {
            Ok(v) if v.get("error").and_then(Value::as_str) == Some("AX") => McpResult::error(AX_MSG),
            Ok(v) => McpResult::json(v),
            Err(e) => McpResult::error(e),
        }
    }

    fn key_code(raw: &str) -> Option<u16> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "return" | "enter" => Some(36),
            "tab" => Some(48),
            "space" | " " => Some(49),
            "backspace" | "delete" => Some(51),
            "escape" | "esc" => Some(53),
            "forwarddelete" => Some(117),
            "left" | "arrowleft" => Some(123),
            "right" | "arrowright" => Some(124),
            "down" | "arrowdown" => Some(125),
            "up" | "arrowup" => Some(126),
            "home" => Some(115),
            "end" => Some(119),
            "pageup" => Some(116),
            "pagedown" => Some(121),
            "f1" => Some(122), "f2" => Some(120), "f3" => Some(99), "f4" => Some(118),
            "f5" => Some(96),  "f6" => Some(97),  "f7" => Some(98), "f8" => Some(100),
            "f9" => Some(101), "f10" => Some(109), "f11" => Some(103), "f12" => Some(111),
            "a" => Some(0),  "s" => Some(1),  "d" => Some(2),  "f" => Some(3),
            "h" => Some(4),  "g" => Some(5),  "z" => Some(6),  "x" => Some(7),
            "c" => Some(8),  "v" => Some(9),  "b" => Some(11), "q" => Some(12),
            "w" => Some(13), "e" => Some(14), "r" => Some(15), "y" => Some(16),
            "t" => Some(17), "1" => Some(18), "2" => Some(19), "3" => Some(20),
            "4" => Some(21), "6" => Some(22), "5" => Some(23), "=" => Some(24),
            "9" => Some(25), "7" => Some(26), "-" => Some(27), "8" => Some(28),
            "0" => Some(29), "]" => Some(30), "o" => Some(31), "u" => Some(32),
            "[" => Some(33), "i" => Some(34), "p" => Some(35), "l" => Some(37),
            "j" => Some(38), "'" => Some(39), "k" => Some(40), ";" => Some(41),
            "\\" => Some(42), "," => Some(43), "/" => Some(44), "n" => Some(45),
            "m" => Some(46), "." => Some(47), "`" => Some(50),
            _ => None,
        }
    }

    fn press_key(args: &Value) -> McpResult {
        let Some(raw_key) = args.get("key").and_then(Value::as_str) else {
            return McpResult::error("Missing 'key'");
        };
        let Some(code) = key_code(raw_key) else {
            return McpResult::error(format!("Unsupported key name '{raw_key}'"));
        };
        let mods = args.get("modifiers").and_then(Value::as_array).cloned().unwrap_or_default();
        let script = r#"ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices");
        function run(argv) {
          if (!$.AXIsProcessTrusted()) return JSON.stringify({ error: "AX" });
          var a = JSON.parse(argv[0]);
          var flags = 0;
          for (var i = 0; i < a.modifiers.length; i++) {
            var m = String(a.modifiers[i]).toLowerCase();
            if (m === "cmd" || m === "command") flags |= $.kCGEventFlagMaskCommand;
            else if (m === "ctrl" || m === "control") flags |= $.kCGEventFlagMaskControl;
            else if (m === "alt" || m === "option") flags |= $.kCGEventFlagMaskAlternate;
            else if (m === "shift") flags |= $.kCGEventFlagMaskShift;
          }
          var down = $.CGEventCreateKeyboardEvent($(), a.code, true);
          var up = $.CGEventCreateKeyboardEvent($(), a.code, false);
          $.CGEventSetFlags(down, flags);
          $.CGEventSetFlags(up, flags);
          $.CGEventPost($.kCGHIDEventTap, down);
          delay(0.02);
          $.CGEventPost($.kCGHIDEventTap, up);
          return JSON.stringify({ ok: true, key: a.key });
        }"#;
        match run_jxa(script, &json!({ "code": code, "key": raw_key, "modifiers": mods })) {
            Ok(v) if v.get("error").and_then(Value::as_str) == Some("AX") => McpResult::error(AX_MSG),
            Ok(v) => McpResult::json(v),
            Err(e) => McpResult::error(e),
        }
    }

    fn scroll(args: &Value) -> McpResult {
        let Some(dy) = args.get("deltaY").and_then(Value::as_i64) else {
            return McpResult::error("Missing integer 'deltaY'");
        };
        let dx = args.get("deltaX").and_then(Value::as_i64).unwrap_or(0);
        let script = r#"ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices");
        function run(argv) {
          if (!$.AXIsProcessTrusted()) return JSON.stringify({ error: "AX" });
          var a = JSON.parse(argv[0]);
          if (typeof a.x === "number" && typeof a.y === "number") {
            $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent($(), $.kCGEventMouseMoved, { x: a.x, y: a.y }, $.kCGMouseButtonLeft));
          }
          var ev = $.CGEventCreateScrollWheelEvent2($(), $.kCGScrollEventUnitPixel, 2, a.dy, a.dx, 0);
          $.CGEventPost($.kCGHIDEventTap, ev);
          return JSON.stringify({ ok: true });
        }"#;
        match run_jxa(script, &json!({ "x": args.get("x"), "y": args.get("y"), "dx": dx.clamp(-2000, 2000), "dy": dy.clamp(-2000, 2000) })) {
            Ok(v) if v.get("error").and_then(Value::as_str) == Some("AX") => McpResult::error(AX_MSG),
            Ok(v) => McpResult::json(v),
            Err(e) => McpResult::error(e),
        }
    }

    fn open_app(args: &Value) -> McpResult {
        let mut cmd = Command::new("/usr/bin/open");
        if let Some(app) = args.get("app").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
            cmd.arg("-a").arg(app.trim());
        } else if let Some(target) = args.get("path").or_else(|| args.get("url")).and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
            let trimmed = target.trim();
            if trimmed.starts_with('-') {
                return McpResult::error("Invalid path or URL starting with '-'");
            }
            cmd.arg("--").arg(trimmed);
        } else {
            return McpResult::error("Provide 'app', 'path', or 'url'");
        }
        match cmd.output() {
            Ok(o) if o.status.success() => McpResult::json(json!({ "ok": true })),
            Ok(o) => McpResult::error(String::from_utf8_lossy(&o.stderr).trim().to_owned()),
            Err(e) => McpResult::error(format!("Failed to invoke open: {e}")),
        }
    }
}
