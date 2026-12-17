//! Pixel art sprites, forge anvil + sparks, terminal, props, and expressions for the meadow.

use rune::{Color, El, Shape, canvas};

use super::MEADOW_H;
use super::state::{CrabActivity, CrabState, prop_x};

pub(super) const PX: f32 = 2.0;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum CrabMood {
    Neutral,
    Blink,
    GlanceLeft,
    GlanceRight,
    GlanceUp,
    Straining,
    HappyFlag,
    ErrorDizzy,
}

#[inline]
pub(super) fn hex(s: &str) -> Color {
    rune::color::hex(s).unwrap_or(Color::WHITE)
}

#[inline]
pub(super) fn rect_px(shape: Shape, x: f32, y: f32, w: f32, h: f32, c: Color) -> Shape {
    shape.rect([x, y, w, h], c)
}

pub(super) fn draw_grass_back(mut shape: Shape, width: f32, t: f32, dark: bool) -> Shape {
    let shades = if dark {
        [hex("#151a12"), hex("#1e2718"), hex("#283420"), hex("#34432a"), hex("#415234")]
    } else {
        [hex("#bccab3"), hex("#a3b996"), hex("#87a278"), hex("#6a8a5b"), hex("#547247")]
    };
    let cols = (width / PX).ceil() as usize;
    shape = rect_px(shape, 0.0, MEADOW_H - 4.0, width, 4.0, shades[0]);
    for col_i in 0..cols {
        let x = col_i as f32 * PX;
        let h_hash = ((col_i * 73 + 19) ^ (col_i * 37)) % 13;
        let blades = match h_hash {
            0 | 6 => 7,
            1 | 4 | 9 => 5,
            2 | 7 | 11 => 4,
            3 | 8 => 3,
            _ => 2,
        };
        for row_i in 0..blades {
            let sway = if row_i + 1 == blades && blades >= 5 {
                let b = ((t * 1.4 + col_i as f32 * 0.45).sin() > 0.65) as i32;
                if col_i % 2 == 0 { b as f32 * PX } else { -(b as f32) * PX }
            } else {
                0.0
            };
            let y = MEADOW_H - 4.0 - (row_i as f32 + 1.0) * PX;
            let shade_idx = (row_i / 2 + (col_i % 2) + if row_i + 1 == blades { 1 } else { 0 }).min(4);
            shape = rect_px(shape, x + sway, y, PX, PX, shades[shade_idx]);
        }
    }
    shape
}

fn draw_sparkle(mut shape: Shape, cx: f32, cy: f32, big: bool, color: Color, alpha: f32) -> Shape {
    let core = color.alpha(alpha);
    let arm = color.alpha(alpha * 0.44);
    shape = rect_px(shape, cx, cy, 2.0, 2.0, core);
    let arms = if big {
        [(0.0, -3.0, 2.0), (0.0, 3.0, 2.0), (-3.0, 0.0, 2.0), (3.0, 0.0, 2.0)]
    } else {
        [(0.5, -2.0, 1.0), (0.5, 3.0, 1.0), (-2.0, 0.5, 1.0), (3.0, 0.5, 1.0)]
    };
    for (dx, dy, sz) in arms {
        shape = rect_px(shape, cx + dx, cy + dy, sz, sz, arm);
    }
    shape
}

pub(super) fn draw_fireflies(
    mut shape: Shape, width: f32, t: f32, activity: CrabActivity, celebrating: bool, dark: bool,
) -> Shape {
    let idle_col = if dark { hex("#f2e6b0") } else { hex("#8c732a") };
    let forge_col = if dark { hex("#ffbe6b") } else { hex("#c26a19") };
    let busy_col = if dark { hex("#c8f2b0") } else { hex("#4d8a3c") };
    let celeb_col = if dark { hex("#ffe28a") } else { hex("#b57c16") };
    let speed = if celebrating { 4.8 } else if activity.is_work() { 3.0 } else { 1.8 };
    let specs: [(f32, f32, f32, bool); 5] = [
        (0.16, 22.0, 0.0, true), (0.32, 31.0, 1.9, true), (0.49, 17.0, 3.3, true),
        (0.66, 26.0, 4.7, false), (0.84, 13.0, 2.6, true),
    ];
    for (idx, (frac, base_y, phase, big)) in specs.into_iter().enumerate() {
        let wave = ((t * speed + phase).sin() * 0.5 + 0.5).clamp(0.0, 1.0);
        let alpha = 0.25 + 0.75 * wave;
        let drift_y = ((t * 1.15 + phase).cos() * 1.5).round();
        let cx = ((width * frac) / PX).round() * PX;
        let cy = (base_y + drift_y).round();
        let tint = if celebrating && idx % 2 == 0 {
            celeb_col
        } else if activity == CrabActivity::Forging && idx % 2 == 1 {
            forge_col
        } else if activity.is_work() && idx % 2 == 1 {
            busy_col
        } else {
            idle_col
        };
        shape = draw_sparkle(shape, cx, cy, big, tint, alpha);
    }
    shape
}

fn draw_eyes(mut shape: Shape, ox: f32, oy: f32, mood: CrabMood) -> Shape {
    let ink = hex("#141414");
    match mood {
        CrabMood::Neutral => {
            shape = rect_px(shape, ox + 3.0 * PX, oy + PX, PX, 2.0 * PX, ink);
            shape = rect_px(shape, ox + 8.0 * PX, oy + PX, PX, 2.0 * PX, ink);
        }
        CrabMood::Blink => {
            shape = rect_px(shape, ox + 3.0 * PX, oy + 2.0 * PX, PX, 1.0, ink);
            shape = rect_px(shape, ox + 8.0 * PX, oy + 2.0 * PX, PX, 1.0, ink);
        }
        CrabMood::GlanceLeft | CrabMood::GlanceRight | CrabMood::GlanceUp => {
            let dx = match mood {
                CrabMood::GlanceLeft => -1.0,
                CrabMood::GlanceRight => 1.0,
                _ => 0.0,
            };
            let dy = if mood == CrabMood::GlanceUp { -1.0 } else { 0.0 };
            shape = rect_px(shape, ox + 3.0 * PX + dx, oy + PX + dy, PX, 2.0 * PX, ink);
            shape = rect_px(shape, ox + 8.0 * PX + dx, oy + PX + dy, PX, 2.0 * PX, ink);
        }
        CrabMood::Straining => {
            let ly = oy + 1.5;
            for (dy, dx_l, dx_r) in [(0.0, 5.0, 17.0), (1.0, 6.0, 16.0), (2.0, 7.0, 15.0), (3.0, 6.0, 16.0), (4.0, 5.0, 17.0)] {
                shape = rect_px(shape, ox + dx_l, ly + dy, 2.0, 1.0, ink);
                shape = rect_px(shape, ox + dx_r, ly + dy, 2.0, 1.0, ink);
            }
        }
        CrabMood::HappyFlag => {
            let hy = oy + 2.0;
            for base_x in [ox + 5.0, ox + 15.0] {
                shape = rect_px(shape, base_x + 1.0, hy, 2.0, 1.0, ink);
                for (dx, dy) in [(0.0, 1.0), (3.0, 1.0), (0.0, 2.0), (3.0, 2.0)] {
                    shape = rect_px(shape, base_x + dx, hy + dy, 1.0, 1.0, ink);
                }
            }
        }
        CrabMood::ErrorDizzy => {
            let ey = oy + 2.0;
            for base_x in [ox + 5.0, ox + 16.0] {
                for (dx, dy) in [(0.0, 0.0), (2.0, 0.0), (1.0, 1.0), (0.0, 2.0), (2.0, 2.0)] {
                    shape = rect_px(shape, base_x + dx, ey + dy, 1.0, 1.0, ink);
                }
            }
        }
    }
    shape
}

/// Draws the pixel blacksmith anvil beside Clawd with hot glowing bar and forge sparks on strike.
pub(super) fn draw_anvil_forge(mut shape: Shape, crab_x: f32, width: f32, t: f32, reduced: bool) -> Shape {
    let ax = prop_x(width).max(crab_x + 25.0).min((width - 22.0).max(20.0));
    let ay = MEADOW_H - 4.0 - 12.0;
    const ANVIL: [&str; 6] = [
        "..hhhh..",
        "llllllll",
        "..mmmm..",
        "...dd...",
        "..dddd..",
        ".ssssss.",
    ];
    for (ry, row_s) in ANVIL.iter().enumerate() {
        for (rx, ch) in row_s.bytes().enumerate() {
            let col = match ch {
                b'h' => hex("#ff8a3d"), // glowing hot metal billet on top
                b'l' => hex("#c8d0dc"),
                b'm' => hex("#8690a0"),
                b'd' => hex("#565e6d"),
                b's' => hex("#353a44"),
                _ => continue,
            };
            shape = rect_px(shape, ax + rx as f32 * PX, ay + ry as f32 * PX, PX, PX, col);
        }
    }

    // Hammer strike cycle synced to 2.8 Hz rhythm
    let phase = if reduced { 0.5 } else { (t * 2.8) % 1.0 };
    let striking = phase > 0.55;
    let handle_col = hex("#9f7348");
    let head_col = hex("#d8dee8");
    if striking {
        // Hammer swinging down onto hot billet
        shape = rect_px(shape, crab_x + 19.0, ay - 2.0, 7.0, 2.0, handle_col);
        shape = rect_px(shape, ax + 4.0, ay - 4.0, 6.0, 4.0, head_col);
        // Bright forge sparks arcing off the anvil!
        let sp = ((phase - 0.55) / 0.45).clamp(0.0, 1.0);
        let alpha = (1.0 - sp * 0.7).clamp(0.2, 1.0);
        let sparks = [
            (ax + 4.0 - sp * 8.0, ay - 3.0 - sp * 11.0, hex("#fff3c4")),
            (ax + 8.0 + sp * 7.0, ay - 4.0 - sp * 13.0, hex("#ffbe55")),
            (ax + 11.0 + sp * 10.0, ay - 2.0 - sp * 7.0, hex("#ff7b38")),
            (ax + 2.0 - sp * 4.0, ay - 5.0 - sp * 14.0, hex("#ffe28a")),
        ];
        for (sx, sy, col) in sparks {
            shape = rect_px(shape, sx.round(), sy.round(), 2.0, 2.0, col.alpha(alpha));
        }
    } else {
        // Hammer raised back up on shoulder before next strike
        shape = rect_px(shape, crab_x + 18.0, ay - 8.0, 2.0, 8.0, handle_col);
        shape = rect_px(shape, crab_x + 16.0, ay - 11.0, 6.0, 4.0, head_col);
    }
    shape
}

/// Draws a tiny pixel terminal screen (`>_`) with blinking green cursor beside Clawd.
pub(super) fn draw_terminal_prop(mut shape: Shape, crab_x: f32, width: f32, t: f32, dark: bool) -> Shape {
    let tx = prop_x(width).max(crab_x + 25.0).min((width - 22.0).max(20.0));
    let ty = MEADOW_H - 4.0 - 14.0;
    let frame_col = if dark { hex("#3a3e46") } else { hex("#656c78") };
    let screen_col = hex("#101614");
    let green = hex("#6be38c");
    shape = rect_px(shape, tx, ty, 16.0, 12.0, frame_col);
    shape = rect_px(shape, tx + 2.0, ty + 2.0, 12.0, 8.0, screen_col);
    shape = rect_px(shape, tx + 5.0, ty + 12.0, 6.0, 2.0, frame_col);
    // `>_` prompt lines
    shape = rect_px(shape, tx + 4.0, ty + 4.0, 2.0, 2.0, green);
    if ((t * 4.0) as i32) % 2 == 0 {
        shape = rect_px(shape, tx + 7.0, ty + 6.0, 4.0, 1.5, green);
    }
    shape
}

/// Draws context-specific handheld prop (book/page when reading, magnifying glass when scanning, thoughts when thinking).
fn draw_overhead_or_hand_prop(mut shape: Shape, ox: f32, oy: f32, activity: CrabActivity, t: f32, dark: bool) -> Shape {
    match activity {
        CrabActivity::Reading => {
            let page = if dark { hex("#f2e6b0") } else { hex("#fff9e8") };
            let ink = hex("#5b6472");
            shape = rect_px(shape, ox + 17.0, oy + 4.0, 8.0, 7.0, hex("#d4829c"));
            shape = rect_px(shape, ox + 18.0, oy + 5.0, 6.0, 5.0, page);
            shape = rect_px(shape, ox + 19.0, oy + 6.0, 4.0, 1.0, ink);
            shape = rect_px(shape, ox + 19.0, oy + 8.0, 3.0, 1.0, ink);
        }
        CrabActivity::Searching => {
            let rim = if dark { hex("#c8d0dc") } else { hex("#4b525e") };
            let lens = hex("#86e5ff");
            let bob = ((t * 4.0).sin() * 1.5).round();
            let lx = ox + 18.0;
            let ly = oy + 2.0 + bob;
            shape = rect_px(shape, lx, ly, 6.0, 6.0, rim);
            shape = rect_px(shape, lx + 1.5, ly + 1.5, 3.0, 3.0, lens);
            shape = rect_px(shape, lx + 4.5, ly + 5.5, 2.0, 3.0, hex("#9f7348"));
        }
        CrabActivity::Thinking => {
            let bub = if dark { hex("#dcd7cc") } else { hex("#4b525e") };
            let step = ((t * 2.5) as usize) % 3;
            shape = rect_px(shape, ox + 14.0, oy - 4.0, 2.0, 2.0, bub.alpha(0.85));
            shape = rect_px(shape, ox + 16.0, oy - 8.0, 3.0, 3.0, bub.alpha(if step >= 1 { 0.9 } else { 0.35 }));
            shape = rect_px(shape, ox + 18.0, oy - 14.0, 6.0, 4.0, bub.alpha(if step == 2 { 0.95 } else { 0.45 }));
        }
        _ => {}
    }
    shape
}

/// Draws mini helper crab assistants scurrying across the meadow when foreground subagents run.
pub(super) fn draw_mini_helpers(mut shape: Shape, count: usize, width: f32, t: f32) -> Shape {
    let coral = hex("#e58a6d");
    let ink = hex("#141414");
    for i in 0..count.clamp(1, 3) {
        let phase = i as f32 * 2.1;
        let span = (width - 36.0).max(20.0);
        let x = (12.0 + ((t * 1.4 + phase).sin() * 0.5 + 0.5) * span).round();
        let hop = if ((t * 9.0 + phase) as i32) % 2 == 0 { -1.0 } else { 0.0 };
        let y = MEADOW_H - 4.0 - 7.0 + hop;
        // 10×5 mini helper crab
        shape = rect_px(shape, x + 1.0, y, 8.0, 4.0, coral);
        shape = rect_px(shape, x, y + 2.0, 10.0, 1.5, coral);
        shape = rect_px(shape, x + 2.5, y + 1.0, 1.5, 1.5, ink);
        shape = rect_px(shape, x + 6.0, y + 1.0, 1.5, 1.5, ink);
        shape = rect_px(shape, x + 2.0, y + 4.0, 1.5, 2.0, coral);
        shape = rect_px(shape, x + 6.5, y + 4.0, 1.5, 2.0, coral);
    }
    shape
}

fn draw_finish_flag(mut shape: Shape, ox: f32, oy: f32, t: f32, dark: bool) -> Shape {
    let coral = hex("#da7758");
    shape = rect_px(shape, ox + 8.0 * PX, oy - PX, 2.0 * PX, PX, coral);
    let pole_x = ox + 9.0 * PX;
    let pole_top = (oy - 16.0).max(2.0);
    let pole_col = if dark { hex("#dcd7cc") } else { hex("#202022") };
    shape = rect_px(shape, pole_x, pole_top, 1.5, oy - pole_top, pole_col);
    let white_sq = hex("#f7f4ec");
    let black_sq = if dark { hex("#25272b") } else { hex("#19191b") };
    let cell = 2.0;
    for c in 0..5usize {
        let wave_dy = ((t * 9.0 + c as f32 * 0.9).sin() * 0.8).round();
        for r in 0..4usize {
            let is_light = (r + c) % 2 == 0;
            shape = rect_px(shape, pole_x - (5 - c) as f32 * cell, pole_top + r as f32 * cell + wave_dy, cell, cell, if is_light { white_sq } else { black_sq });
        }
    }
    shape
}

pub(super) fn draw_crab(
    mut shape: Shape,
    ox: f32,
    oy: f32,
    step_frame: bool,
    flex_arms: bool,
    mood: CrabMood,
    activity: CrabActivity,
    state: CrabState,
    t: f32,
    reduced: bool,
    dark: bool,
) -> Shape {
    const TORSO_STAND: [&str; 5] = ["..cccccccc..", "..cccccccc..", "..cccccccc..", "cccccccccccc", "..cccccccc.."];
    const TORSO_FLEX: [&str; 5] = ["..cccccccc..", "..cccccccc..", "cccccccccccc", "..cccccccc..", "..cccccccc.."];
    const TORSO_FLAG: [&str; 5] = ["..cccccccc..", "..cccccccc..", "..cccccccc..", "cccccccccc..", "..cccccccc.."];

    let coral = hex("#da7758");
    let torso = if mood == CrabMood::HappyFlag { &TORSO_FLAG } else if flex_arms { &TORSO_FLEX } else { &TORSO_STAND };
    for (ry, row_s) in torso.iter().enumerate() {
        for (rx, ch) in row_s.bytes().enumerate() {
            if ch == b'c' {
                shape = rect_px(shape, ox + rx as f32 * PX, oy + ry as f32 * PX, PX, PX, coral);
            }
        }
    }
    let leg_y = oy + 5.0 * PX;
    for (idx, col_x) in [2.0, 4.0, 7.0, 9.0].into_iter().enumerate() {
        let lift = if !step_frame && (idx % 2 == 1) { -1.5 } else { 0.0 };
        shape = rect_px(shape, ox + col_x * PX, leg_y + lift, PX, 1.5 * PX + lift.abs().min(0.5), coral);
    }

    shape = draw_eyes(shape, ox, oy, mood);
    if mood == CrabMood::HappyFlag {
        shape = draw_finish_flag(shape, ox, oy, t, dark);
    } else if matches!(state, CrabState::Errored { .. }) {
        let ex_col = hex("#e57373");
        let ex = ox + 11.0;
        let ey = (oy - 13.0).max(2.0);
        shape = rect_px(shape, ex, ey, PX, 6.0, ex_col);
        shape = rect_px(shape, ex, ey + 8.0, PX, PX, ex_col);
    } else if matches!(state, CrabState::Active { activity: CrabActivity::WaitingUser, .. }) {
        const Q: [&str; 6] = [".qqq.", "q...q", "...q.", "..q..", ".....", "..q.."];
        let pulse = 0.78 + 0.22 * ((t * 3.8).sin() * 0.5 + 0.5);
        let q_ink = (if dark { hex("#ece2a8") } else { hex("#252525") }).alpha(pulse);
        let q_shadow = if dark { hex("#141414cc") } else { hex("#ffffffcc") };
        let q_bob = if reduced { 0.0 } else { (t * 2.8).sin().round() * 1.5 };
        let qy = (oy - 15.0 + q_bob).max(1.0);
        for (ry, row_s) in Q.iter().enumerate() {
            for (rx, ch) in row_s.bytes().enumerate() {
                if ch == b'q' {
                    let px_x = ox + 7.0 + rx as f32 * PX;
                    let px_y = qy + ry as f32 * PX;
                    shape = rect_px(shape, px_x + 1.0, px_y + 1.0, PX, PX, q_shadow);
                    shape = rect_px(shape, px_x, px_y, PX, PX, q_ink);
                }
            }
        }
    } else if matches!(state, CrabState::Active { .. }) {
        shape = draw_overhead_or_hand_prop(shape, ox, oy, activity, t, dark);
    }
    shape
}

pub(super) fn mini_anvil_icon() -> El {
    const ANVIL: [&str; 8] = [
        "....oooo", ".oohhhho", "ohlllmd.", "..omdds.", "...odso.", "..ooldso", ".ollddso", ".ooooooo",
    ];
    let mut shape = Shape::new().view_box(16.0, 16.0);
    shape = rect_px(shape, 4.0, 0.0, 2.0, 2.0, hex("#f1e9b4"));
    shape = rect_px(shape, 10.0, 1.0, 2.0, 2.0, hex("#f5ba56"));
    for (ry, row_s) in ANVIL.iter().enumerate() {
        for (rx, ch) in row_s.bytes().enumerate() {
            let color = match ch {
                b'o' => hex("#0e0e10"),
                b'h' => hex("#efefef"),
                b'l' => hex("#c4ccd8"),
                b'm' => hex("#868f9e"),
                b'd' => hex("#525967"),
                b's' => hex("#323741"),
                _ => continue,
            };
            shape = rect_px(shape, rx as f32 * 2.0, 2.0 + ry as f32 * 1.75, 2.0, 1.75, color);
        }
    }
    canvas(shape).key("anvil-mini-icon").size(16.0, 16.0)
}

/// Draws an animated pixel arrow badge pointing down/up above the mascot when an update is available or downloading.
pub(super) fn draw_update_badge(mut shape: Shape, cx: f32, cy: f32, t: f32, downloading: bool, dark: bool) -> Shape {
    let bounce = if downloading {
        ((t * 12.0).sin() * 2.0).round()
    } else {
        ((t * 5.0).sin() * 1.5).round()
    };
    let y = cy + bounce;

    // Glowing badge background bubble
    let gold = if dark { hex("#f5ba56") } else { hex("#d97706") };
    let glow = if dark { hex("#fef3c7").alpha(0.35) } else { hex("#f59e0b").alpha(0.25) };
    let core_arrow = if dark { hex("#18181b") } else { hex("#ffffff") };

    shape = rect_px(shape, cx - 7.0, y - 7.0, 14.0, 14.0, glow);
    shape = rect_px(shape, cx - 6.0, y - 6.0, 12.0, 12.0, gold);

    if downloading {
        // Spinning or pulsing download indicator
        let phase = ((t * 8.0) as usize) % 4;
        let (dx, dy) = match phase {
            0 => (0.0, -2.0),
            1 => (2.0, 0.0),
            2 => (0.0, 2.0),
            _ => (-2.0, 0.0),
        };
        shape = rect_px(shape, cx - 2.0 + dx, y - 2.0 + dy, 4.0, 4.0, core_arrow);
    } else {
        // Pixel arrow pointing down to the crab
        shape = rect_px(shape, cx - 1.0, y - 4.0, 2.0, 4.0, core_arrow);
        shape = rect_px(shape, cx - 3.0, y, 6.0, 2.0, core_arrow);
        shape = rect_px(shape, cx - 2.0, y + 2.0, 4.0, 1.0, core_arrow);
        shape = rect_px(shape, cx - 1.0, y + 3.0, 2.0, 1.0, core_arrow);
    }

    shape
}
