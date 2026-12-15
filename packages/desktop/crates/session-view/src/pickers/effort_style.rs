//! Shared visual vocabulary for thinking effort tiers, provider short labels, and model tags.

use opencode_kit::model::is_default_effort;
use rune::{Color, El, Shape, TextStyle, canvas, row, text};

use crate::palette::Pal;

const BADGE_FONT: TextStyle = TextStyle::new(11.0, 560.0).lh(14.0).tracking(0.02);

#[inline]
fn hex(s: &str) -> Color {
    rune::color::hex(s).unwrap_or(Color::WHITE)
}

#[derive(Clone, Copy)]
pub struct EffortVisual {
    pub tier: u8,
    pub accent: Color,
    pub ink: Color,
    pub pill_bg: Color,
    pub pill_hover: Color,
    pub pill_border: Color,
}

/// Maps any variant identifier (`""`, `"default"`, `"low"`, `"minimal"`, `"medium"`, `"high"`,
/// `"xhigh"`, `"max"`) to a discrete intensity tier `0..=4`.
pub fn tier_of(raw: &str) -> u8 {
    let norm = raw.trim().to_ascii_lowercase();
    if norm.is_empty() || is_default_effort(&norm) {
        return 0;
    }
    match norm.as_str() {
        "minimal" | "low" => 1,
        "medium" | "med" => 2,
        "high" => 3,
        "xhigh" | "max" | "ultra" => 4,
        _ => 2,
    }
}

/// Returns cohesive nocturnal/daylight accent colors for each thinking effort tier.
pub fn visual(p: &Pal, raw: &str) -> EffortVisual {
    let tier = tier_of(raw);
    let accent = match (tier, p.dark) {
        (0, _) => p.icon_muted,
        (1, true) => hex("#7bc0ef"),
        (1, false) => hex("#256ba3"),
        (2, true) => hex("#e6bd6a"),
        (2, false) => hex("#9a670b"),
        (3, true) => hex("#ee8555"),
        (3, false) => hex("#bc4614"),
        (_, true) => hex("#eb7290"),
        (_, false) => hex("#ab2648"),
    };
    let ink = if tier == 0 { p.muted } else { accent };
    let (pill_bg, pill_hover, pill_border) = if tier == 0 {
        (Color::TRANSPARENT, p.hover, Color::TRANSPARENT)
    } else if p.dark {
        (accent.alpha(0.11), accent.alpha(0.18), accent.alpha(0.28))
    } else {
        (accent.alpha(0.09), accent.alpha(0.16), accent.alpha(0.26))
    };
    EffortVisual { tier, accent, ink, pill_bg, pill_hover, pill_border }
}

/// Crisp 14×12 stepped signal-bars icon indicating the active/row thinking intensity.
pub fn bars_icon(p: &Pal, raw: &str) -> El {
    let v = visual(p, raw);
    let dim = if p.dark { p.border.alpha(0.65) } else { p.border.alpha(0.9) };
    let mut shape = Shape::new().view_box(14.0, 12.0);
    // 3 stepped bars (`x = 1.5, 5.5, 9.5`, heights `4, 6.5, 9` bottom-aligned at `y = 10.5`)
    let bars: [(f32, f32, u8); 3] = [(1.5, 4.0, 1), (5.5, 6.5, 2), (9.5, 9.0, 3)];
    for (x, h, req) in bars {
        let lit = v.tier == 0 || v.tier >= req;
        let col = if v.tier == 0 {
            p.icon_muted.alpha(0.55)
        } else if lit {
            v.accent
        } else {
            dim
        };
        shape = shape.rounded_rect([x, 10.5 - h, 2.5, h], 1.0, col);
    }
    if v.tier >= 4 {
        // Extra glint cap for max / xhigh effort
        shape = shape.rounded_rect([12.5, 1.5, 1.5, 2.5], 0.75, v.accent);
    }
    canvas(shape).key(format!("effort-bars-{}", v.tier)).size(14.0, 12.0)
}

/// Trims trailing verbose gateway suffixes like `" (OpenAI-compatible)"` or `" (LOKALKA)"`
/// in compact UI pills while leaving short names intact.
pub fn short_provider_name(name: &str) -> &str {
    let trimmed = name.trim();
    if let Some(idx) = trimmed.rfind(" (")
        && trimmed.ends_with(')')
    {
        let head = trimmed[..idx].trim_end();
        if head.chars().count() >= 3 {
            return head;
        }
    }
    trimmed
}

/// Emerald-tinted `Free` tag pill replacing drab flat grey badges.
pub fn free_badge(p: &Pal, label: &str) -> El {
    let (fill, border, ink) = if p.dark {
        (hex("#1b3024"), hex("#2e5840"), hex("#72da9e"))
    } else {
        (hex("#e8f7ee"), hex("#9ad8b4"), hex("#186a3b"))
    };
    row()
        .key(format!("badge-{label}"))
        .h(17.0)
        .px(5.0)
        .center()
        .radius(4.0)
        .fill(fill)
        .border(0.5, border)
        .child(text(label.to_owned()).font(BADGE_FONT).color(ink))
}

/// Sky-tinted `Latest` tag pill.
pub fn latest_badge(p: &Pal, label: &str) -> El {
    let (fill, border, ink) = if p.dark {
        (hex("#192a38"), hex("#2d4e69"), hex("#7ec4f5"))
    } else {
        (hex("#e9f3fc"), hex("#9ec8eb"), hex("#1b5c91"))
    };
    row()
        .key(format!("badge-{label}"))
        .h(17.0)
        .px(5.0)
        .center()
        .radius(4.0)
        .fill(fill)
        .border(0.5, border)
        .child(text(label.to_owned()).font(BADGE_FONT).color(ink))
}
