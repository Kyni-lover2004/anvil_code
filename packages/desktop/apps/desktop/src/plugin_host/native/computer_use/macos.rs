use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use base64::Engine as _;
use opencode_kit::client_mcp::McpResult;
use serde_json::{Value, json};

use super::Policy;

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

const AX_MSG: &str = "macOS Accessibility permission is required for Computer Use input. Open System Settings -> Privacy & Security -> Accessibility and enable Anvil Code.";
const SC_MSG: &str = "macOS Screen Recording permission is required (or screencapture failed). Open System Settings -> Privacy & Security -> Screen & System Audio Recording and enable Anvil Code.";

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
    let value = run_jxa(
        r#"ObjC.import("AppKit");
        function run() {
          var f = $.NSWorkspace.sharedWorkspace.frontmostApplication;
          return JSON.stringify({ app: f ? ObjC.unwrap(f.localizedName) : null });
        }"#,
        &json!({}),
    )
    .ok()?;
    value.get("app").and_then(Value::as_str).map(str::to_owned)
}

pub(super) fn window_owner(window_id: u64) -> Option<String> {
    let value = run_jxa(
        r#"ObjC.import("CoreGraphics");
        function run(argv) {
          var a = JSON.parse(argv[0]);
          var list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(0, 0));
          for (var i = 0; i < list.count; i++) {
            var w = list.objectAtIndex(i);
            if (Number(ObjC.unwrap(w.objectForKey("kCGWindowNumber"))) === Number(a.id)) {
              var o = w.objectForKey("kCGWindowOwnerName");
              return JSON.stringify({ app: o ? ObjC.unwrap(o) : null });
            }
          }
          return JSON.stringify({ app: null });
        }"#,
        &json!({ "id": window_id }),
    )
    .ok()?;
    value.get("app").and_then(Value::as_str).map(str::to_owned)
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

fn screenshot(args: &Value, policy: &Policy) -> McpResult {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let raw_png: PathBuf = std::env::temp_dir().join(format!("anvil_cu_{pid}_{seq}.png"));
    let out_jpg: PathBuf = std::env::temp_dir().join(format!("anvil_cu_{pid}_{seq}.jpg"));

    let mut cmd = Command::new("/usr/sbin/screencapture");
    cmd.arg("-x").arg("-t").arg("png");
    if let Some(wid) = args.get("windowID").and_then(Value::as_u64) {
        cmd.args(["-o", "-l"]).arg(wid.to_string());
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

    let meta_jxa = match run_jxa(
        r#"ObjC.import("CoreGraphics"); ObjC.import("AppKit");
        function run(argv) {
          var a = JSON.parse(argv[0]);
          var f = $.NSWorkspace.sharedWorkspace.frontmostApplication;
          var result = { frontmostApp: f ? ObjC.unwrap(f.localizedName) : null };
          if (a.windowID) {
            var list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionIncludingWindow, a.windowID));
            if (!list.count) throw Error("The captured window closed");
            var rect = ObjC.deepUnwrap(list.objectAtIndex(0).objectForKey("kCGWindowBounds"));
            result.captureX = rect.X;
            result.captureY = rect.Y;
            result.logicalWidth = rect.Width;
            result.logicalHeight = rect.Height;
          } else {
            var screen = $.NSScreen.screens.objectAtIndex((a.display || 1) - 1);
            var id = ObjC.unwrap(screen.deviceDescription.objectForKey("NSScreenNumber"));
            var b = $.CGDisplayBounds(id);
            result.captureX = b.origin.x;
            result.captureY = b.origin.y;
            result.logicalWidth = b.size.width;
            result.logicalHeight = b.size.height;
          }
          return JSON.stringify(result);
        }"#,
        args,
    ) {
        Ok(v) => v,
        Err(e) => return McpResult::error(e),
    };

    let img_w = parse_sips_dim(&bytes.1, "pixelWidth");
    let img_h = parse_sips_dim(&bytes.1, "pixelHeight");
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes.0);
    let frontmost = meta_jxa.get("frontmostApp").and_then(Value::as_str);
    let frontmost_allowed = if policy.is_active() {
        frontmost.is_some_and(|app| policy.allows(app))
    } else {
        frontmost.is_some()
    };
    let meta = json!({
        "captureX": meta_jxa["captureX"],
        "captureY": meta_jxa["captureY"],
        "logicalWidth": meta_jxa.get("logicalWidth").cloned().unwrap_or(Value::Null),
        "logicalHeight": meta_jxa.get("logicalHeight").cloned().unwrap_or(Value::Null),
        "imageWidth": img_w,
        "imageHeight": img_h,
        "frontmostApp": if frontmost_allowed { meta_jxa.get("frontmostApp").cloned().unwrap_or(Value::Null) } else { Value::Null },
        "coordinateNote": super::common::COORDINATES
    });
    McpResult::with_image(meta.to_string(), b64, "image/jpeg")
}

fn parse_sips_dim(out: &str, key: &str) -> Option<u64> {
    out.lines()
        .find_map(|l| l.trim().strip_prefix(&format!("{key}:"))?.trim().parse::<u64>().ok())
}

fn windows(args: &Value, policy: &Policy) -> McpResult {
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
        Ok(mut v) => {
            if policy.is_active() {
                let front_allowed = v
                    .get("frontmostApp")
                    .and_then(Value::as_str)
                    .is_some_and(|app| policy.allows(app));
                if !front_allowed {
                    v["frontmostApp"] = Value::Null;
                }
                if let Some(wins) = v.get_mut("windows").and_then(Value::as_array_mut) {
                    wins.retain(|w| w.get("app").and_then(Value::as_str).is_some_and(|app| policy.allows(app)));
                }
            }
            McpResult::json(v)
        }
        Err(e) => McpResult::error(e),
    }
}

fn click(args: &Value) -> McpResult {
    let script = r#"ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices");
    function run(argv) {
      if (!$.AXIsProcessTrusted()) return JSON.stringify({ error: "AX" });
      var a = JSON.parse(argv[0]);
      ObjC.import("AppKit");
      var x = Number(a.x), y = Number(a.y);
      var displays = $.NSScreen.screens, inside = false;
      for (var i = 0; i < displays.count; i++) {
        var id = ObjC.unwrap(displays.objectAtIndex(i).deviceDescription.objectForKey("NSScreenNumber"));
        var b = $.CGDisplayBounds(id);
        if (x >= b.origin.x && x < b.origin.x + b.size.width &&
            y >= b.origin.y && y < b.origin.y + b.size.height) inside = true;
      }
      if (!inside) throw Error("Point is outside all connected displays");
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
        if (m === "cmd" || m === "command" || m === "win" || m === "super" || m === "meta") flags |= $.kCGEventFlagMaskCommand;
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
