//! Curated Anvil Code folder-icon and secondary-accent color presets plus lock-free
//! overrides applied across `Pal`, `Kit`, sidebar folder rows, and Settings swatches.

use std::sync::atomic::{AtomicU32, Ordering};

use rune::Color;

use crate::palette::Pal;

/// One selectable color preset shown in Settings › Appearance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ColorPreset {
    pub id: &'static str,
    pub label_en: &'static str,
    pub label_ru: &'static str,
    /// Primary visual swatch hex shown inside Settings pills (`#RRGGBB`).
    pub swatch_hex: &'static str,
    /// Dark-mode switch/badge fill or folder icon hex (`#RRGGBB`).
    pub dark_fill_hex: &'static str,
    /// Dark-mode text/link/cursor accent hex (`#RRGGBB`).
    pub dark_ink_hex: &'static str,
    /// Light-mode fill/folder hex (`#RRGGBB`).
    pub light_fill_hex: &'static str,
    /// Light-mode text/link accent hex (`#RRGGBB`).
    pub light_ink_hex: &'static str,
}

/// Curated project-folder icon tints (default: `"rose"` `#d4829c`).
pub const FOLDER_PRESETS: &[ColorPreset] = &[
    ColorPreset {
        id: "rose",
        label_en: "Rose",
        label_ru: "Розовый",
        swatch_hex: "#d4829c",
        dark_fill_hex: "#d4829c",
        dark_ink_hex: "#d4829c",
        light_fill_hex: "#9e4c66",
        light_ink_hex: "#9e4c66",
    },
    ColorPreset {
        id: "sand",
        label_en: "Sand",
        label_ru: "Песочный",
        swatch_hex: "#e6cf8b",
        dark_fill_hex: "#e6cf8b",
        dark_ink_hex: "#f1e9b4",
        light_fill_hex: "#9c7d2d",
        light_ink_hex: "#8a6d24",
    },
    ColorPreset {
        id: "amber",
        label_en: "Amber",
        label_ru: "Янтарный",
        swatch_hex: "#e5a97b",
        dark_fill_hex: "#e5a97b",
        dark_ink_hex: "#e5a97b",
        light_fill_hex: "#a66332",
        light_ink_hex: "#a66332",
    },
    ColorPreset {
        id: "mint",
        label_en: "Mint",
        label_ru: "Мятный",
        swatch_hex: "#86d1b0",
        dark_fill_hex: "#86d1b0",
        dark_ink_hex: "#86d1b0",
        light_fill_hex: "#2d7a58",
        light_ink_hex: "#2d7a58",
    },
    ColorPreset {
        id: "sky",
        label_en: "Sky",
        label_ru: "Небесный",
        swatch_hex: "#7eb6f7",
        dark_fill_hex: "#7eb6f7",
        dark_ink_hex: "#7eb6f7",
        light_fill_hex: "#2e66b2",
        light_ink_hex: "#2e66b2",
    },
    ColorPreset {
        id: "lilac",
        label_en: "Lilac",
        label_ru: "Лиловый",
        swatch_hex: "#b4a2f6",
        dark_fill_hex: "#b4a2f6",
        dark_ink_hex: "#b4a2f6",
        light_fill_hex: "#6650b5",
        light_ink_hex: "#6650b5",
    },
    ColorPreset {
        id: "coral",
        label_en: "Coral",
        label_ru: "Коралловый",
        swatch_hex: "#f08088",
        dark_fill_hex: "#f08088",
        dark_ink_hex: "#f08088",
        light_fill_hex: "#b83c45",
        light_ink_hex: "#b83c45",
    },
    ColorPreset {
        id: "mono",
        label_en: "Graphite",
        label_ru: "Графит",
        swatch_hex: "#8c8c8c",
        dark_fill_hex: "#8c8c8c",
        dark_ink_hex: "#a6a6a6",
        light_fill_hex: "#666666",
        light_ink_hex: "#666666",
    },
];

/// Curated secondary / accent colors across switches, active rings, links, and cursors
/// (`"default"` uses the active theme's own tokens, `#826d3b` / `#f1e9b4` on Anvil Code).
pub const ACCENT_PRESETS: &[ColorPreset] = &[
    ColorPreset {
        id: "default",
        label_en: "Forge Gold",
        label_ru: "Золото",
        swatch_hex: "#e6cf8b",
        dark_fill_hex: "#826d3b",
        dark_ink_hex: "#f1e9b4",
        light_fill_hex: "#3b5cf6",
        light_ink_hex: "#3b5cf6",
    },
    ColorPreset {
        id: "rose",
        label_en: "Rose",
        label_ru: "Розовый",
        swatch_hex: "#d4829c",
        dark_fill_hex: "#9e4e68",
        dark_ink_hex: "#e69bb3",
        light_fill_hex: "#a84464",
        light_ink_hex: "#8f3250",
    },
    ColorPreset {
        id: "sage",
        label_en: "Sage",
        label_ru: "Изумрудный",
        swatch_hex: "#68b896",
        dark_fill_hex: "#37755d",
        dark_ink_hex: "#86d1b0",
        light_fill_hex: "#2b6e53",
        light_ink_hex: "#1f5942",
    },
    ColorPreset {
        id: "amber",
        label_en: "Copper",
        label_ru: "Медный",
        swatch_hex: "#e59460",
        dark_fill_hex: "#a15f31",
        dark_ink_hex: "#f0aa7d",
        light_fill_hex: "#a8551f",
        light_ink_hex: "#8a4212",
    },
    ColorPreset {
        id: "sky",
        label_en: "Arctic",
        label_ru: "Синий",
        swatch_hex: "#6ea3f7",
        dark_fill_hex: "#3464b0",
        dark_ink_hex: "#8fb8fa",
        light_fill_hex: "#2656a8",
        light_ink_hex: "#1c438c",
    },
    ColorPreset {
        id: "lilac",
        label_en: "Lilac",
        label_ru: "Лиловый",
        swatch_hex: "#9e8bf5",
        dark_fill_hex: "#6752b3",
        dark_ink_hex: "#c5b8f8",
        light_fill_hex: "#5a42ad",
        light_ink_hex: "#473194",
    },
    ColorPreset {
        id: "coral",
        label_en: "Crimson",
        label_ru: "Красный",
        swatch_hex: "#ee6b62",
        dark_fill_hex: "#a33f47",
        dark_ink_hex: "#f29096",
        light_fill_hex: "#b0323a",
        light_ink_hex: "#91242b",
    },
    ColorPreset {
        id: "mono",
        label_en: "Silver",
        label_ru: "Серебро",
        swatch_hex: "#a6a6a6",
        dark_fill_hex: "#545454",
        dark_ink_hex: "#d4d4d4",
        light_fill_hex: "#474747",
        light_ink_hex: "#2e2e2e",
    },
];

pub const DEFAULT_FOLDER: &str = "rose";
pub const DEFAULT_ACCENT: &str = "default";

const FLAG_SET: u32 = 0x8000_0000;
const FLAG_PRESET: u32 = 0x4000_0000;

static FOLDER_PACKED: AtomicU32 = AtomicU32::new(0);
static ACCENT_PACKED: AtomicU32 = AtomicU32::new(0);

fn parse_rgb24(hex: &str) -> Option<u32> {
    let s = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    if s.len() != 6 || !s.is_ascii() {
        return None;
    }
    u32::from_str_radix(s, 16).ok().map(|v| v & 0x00FF_FFFF)
}

fn color_from_rgb24(rgb: u32) -> Color {
    Color::srgb(rgb & 0x00FF_FFFF)
}

pub fn encode_spec(presets: &[ColorPreset], default_id: &str, spec: &str) -> u32 {
    let trimmed = spec.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(default_id) {
        return 0;
    }
    if let Some(idx) = presets.iter().position(|p| p.id.eq_ignore_ascii_case(trimmed)) {
        return FLAG_SET | FLAG_PRESET | (idx as u32);
    }
    if let Some(rgb) = parse_rgb24(trimmed) {
        return FLAG_SET | rgb;
    }
    0
}

pub fn normalize_folder_spec(spec: &str) -> String {
    let trimmed = spec.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(DEFAULT_FOLDER) {
        return DEFAULT_FOLDER.to_owned();
    }
    if let Some(p) = FOLDER_PRESETS.iter().find(|p| p.id.eq_ignore_ascii_case(trimmed)) {
        return p.id.to_owned();
    }
    if let Some(rgb) = parse_rgb24(trimmed) {
        return format!("#{rgb:06x}");
    }
    DEFAULT_FOLDER.to_owned()
}

pub fn normalize_accent_spec(spec: &str) -> String {
    let trimmed = spec.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(DEFAULT_ACCENT) {
        return DEFAULT_ACCENT.to_owned();
    }
    if let Some(p) = ACCENT_PRESETS.iter().find(|p| p.id.eq_ignore_ascii_case(trimmed)) {
        return p.id.to_owned();
    }
    if let Some(rgb) = parse_rgb24(trimmed) {
        return format!("#{rgb:06x}");
    }
    DEFAULT_ACCENT.to_owned()
}

/// Applies the folder color preference; returns `true` if the active value changed.
pub fn set_folder_color(spec: &str) -> bool {
    let next = encode_spec(FOLDER_PRESETS, DEFAULT_FOLDER, spec);
    FOLDER_PACKED.swap(next, Ordering::Relaxed) != next
}

/// Applies the secondary/accent color preference; returns `true` if the active value changed.
pub fn set_accent_color(spec: &str) -> bool {
    let next = encode_spec(ACCENT_PRESETS, DEFAULT_ACCENT, spec);
    ACCENT_PACKED.swap(next, Ordering::Relaxed) != next
}

/// Active resolved folder icon color for sidebar/header/landing rows.
pub fn folder_ink(p: &Pal) -> Color {
    let packed = FOLDER_PACKED.load(Ordering::Relaxed);
    if packed == 0 {
        let def = &FOLDER_PRESETS[0];
        let h = if p.dark { def.dark_fill_hex } else { def.light_fill_hex };
        return rune::color::hex(h).unwrap_or(p.icon_muted);
    }
    if packed & FLAG_PRESET != 0 {
        let idx = (packed & 0xFFFF) as usize;
        if let Some(preset) = FOLDER_PRESETS.get(idx) {
            let h = if p.dark { preset.dark_fill_hex } else { preset.light_fill_hex };
            if let Some(c) = rune::color::hex(h) {
                return c;
            }
        }
    }
    let raw = color_from_rgb24(packed & 0x00FF_FFFF);
    if p.dark { raw } else { raw.mix(Color::BLACK, 0.28) }
}

/// Resolved `(bg_accent, text_accent, text_accent_hover, border_focus)` override if customized.
pub fn accent_override(dark: bool) -> Option<(Color, Color, Color, Color)> {
    let packed = ACCENT_PACKED.load(Ordering::Relaxed);
    if packed == 0 {
        return None;
    }
    if packed & FLAG_PRESET != 0 {
        let idx = (packed & 0xFFFF) as usize;
        if let Some(preset) = ACCENT_PRESETS.get(idx) {
            let fill = rune::color::hex(if dark { preset.dark_fill_hex } else { preset.light_fill_hex })?;
            let ink = rune::color::hex(if dark { preset.dark_ink_hex } else { preset.light_ink_hex })?;
            let hover = if dark { ink.mix(Color::WHITE, 0.25) } else { ink.mix(Color::BLACK, 0.15) };
            let focus = ink.alpha(if dark { 0.72 } else { 0.80 });
            return Some((fill, ink, hover, focus));
        }
        return None;
    }
    let raw = color_from_rgb24(packed & 0x00FF_FFFF);
    if dark {
        let fill = raw.mix(Color::BLACK, 0.34);
        let ink = raw.mix(Color::WHITE, 0.22);
        let hover = ink.mix(Color::WHITE, 0.24);
        let focus = ink.alpha(0.72);
        Some((fill, ink, hover, focus))
    } else {
        let fill = raw.mix(Color::BLACK, 0.24);
        let ink = raw.mix(Color::BLACK, 0.32);
        let hover = ink.mix(Color::BLACK, 0.16);
        let focus = ink.alpha(0.80);
        Some((fill, ink, hover, focus))
    }
}

pub fn has_accent_override() -> bool {
    ACCENT_PACKED.load(Ordering::Relaxed) != 0
}
