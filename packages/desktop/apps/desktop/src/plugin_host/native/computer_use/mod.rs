//! Native Computer Use MCP tools (`computer_*`) for local desktop sessions.
//! Runs off the UI thread via `rune::task::spawn` and uses each platform's native capture and
//! input APIs: CoreGraphics/screencapture on macOS, GDI/user32 on Windows.

mod common;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "macos")]
use macos as platform;
#[cfg(target_os = "windows")]
use windows as platform;

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod unsupported {
    use opencode_kit::client_mcp::McpResult;
    use serde_json::Value;

    pub(super) fn execute(name: &str, _args: &Value) -> McpResult {
        McpResult::error(format!("{name} is not supported on this operating system."))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
use unsupported as platform;

use opencode_kit::client_mcp::{McpCall, McpTool};
use serde_json::json;

fn os_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macOS"
    } else if cfg!(target_os = "windows") {
        "Windows"
    } else {
        "desktop"
    }
}

/// Returns the Computer Use MCP tool catalog.
pub fn tools() -> Vec<McpTool> {
    let os = os_name();
    vec![
        McpTool::new(
            "computer_screenshot",
            format!(
                "Capture the {os} screen or a specific windowID, resized for fast vision inspection, returning logical screen bounds so (x, y) coordinates match computer_click."
            ),
            json!({
                "type": "object",
                "properties": {
                    "display": { "type": "integer", "minimum": 1, "description": "Optional 1-based display index." },
                    "windowID": { "type": "integer", "minimum": 1, "description": "Optional window ID from computer_windows to capture a single window." },
                    "maxWidth": { "type": "integer", "minimum": 640, "maximum": 2048, "description": "Maximum image dimension in pixels (default 1440)." }
                },
                "additionalProperties": false
            }),
        ),
        McpTool::new(
            "computer_windows",
            format!(
                "List visible {os} windows (windowID, app, pid, title, x, y, width, height), frontmost app, logical screen dimensions, and input permission/trust status."
            ),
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
            format!("Move or click the {os} mouse cursor at logical screen coordinates (x, y)."),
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
            format!("Type arbitrary Unicode or ASCII text into the focused {os} application."),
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
                    "modifiers": { "type": "array", "items": { "type": "string", "enum": ["cmd", "command", "win", "super", "meta", "ctrl", "control", "alt", "option", "shift"] }, "description": "Optional modifier keys held during press." }
                },
                "required": ["key"],
                "additionalProperties": false
            }),
        ),
        McpTool::new(
            "computer_scroll",
            "Scroll at the current cursor or specified (x, y) logical coordinates.",
            json!({
                "type": "object",
                "properties": {
                    "x": { "type": "number", "description": "Optional logical X coordinate to move to before scrolling." },
                    "y": { "type": "number", "description": "Optional logical Y coordinate to move to before scrolling." },
                    "deltaX": { "type": "integer", "minimum": -2000, "maximum": 2000, "description": "Horizontal scroll delta (default 0)." },
                    "deltaY": { "type": "integer", "minimum": -2000, "maximum": 2000, "description": "Vertical scroll delta, positive up and negative down." }
                },
                "required": ["deltaY"],
                "additionalProperties": false
            }),
        ),
        McpTool::new(
            "computer_open_app",
            "Launch or focus an application by name, or open a local file/URL.",
            json!({
                "type": "object",
                "properties": {
                    "app": { "type": "string", "description": "Application name, e.g. 'Safari', 'Notepad' or 'firefox'." },
                    "path": { "type": "string", "description": "Local file or folder path to open." },
                    "url": { "type": "string", "description": "HTTP/HTTPS URL to open in default handler." }
                },
                "additionalProperties": false
            }),
        ),
    ]
}

/// Dispatches a `computer_*` call off the UI thread; returns `Some(call)` for non-matching names.
pub fn call(call: McpCall) -> Option<McpCall> {
    if !call.name.starts_with("computer_") {
        return Some(call);
    }
    drop(rune::task::spawn("desktop-computer-use", move || {
        let res = platform::execute(&call.name, &call.arguments);
        call.respond(res);
    }));
    None
}
