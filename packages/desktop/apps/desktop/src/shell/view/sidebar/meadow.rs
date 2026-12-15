//! Bottom-left nocturnal pixel meadow, 4-point pixel sparkles, animated Clawd mascot
//! (`Running` / `Straining ><` / `Waiting ?` / `Celebrating ^ ^ + finish flag`), and
//! Anvil Code brand bar in the sidebar footer.

use std::cell::Cell;
use std::time::Duration;

use opencode_kernel::{Feature, KernelBuilder, Slot};
use opencode_kit::model::Pending;
use rune::{Color, Cx, Easing, El, RetainedRegion, Shape, TextStyle, Tracked, Tx, WakeKey, canvas, col, el, row, spacer, text};

use super::*;

const MEADOW_WAKE_KEY: WakeKey = WakeKey::new(0x414E_5649_4C5F_4D44);
const MEADOW_H: f32 = 56.0;
const BRAND_H: f32 = 34.0;
const PX: f32 = 2.0;
const ENTER_SECS: f64 = 0.42;
const CELEBRATE_SECS: f64 = 2.6;
const LEAVE_SECS: f64 = 0.36;
const RUN_CYCLE_SECS: f64 = 9.6;
const ACTIVE_INTERVAL: Duration = Duration::from_millis(33);
const IDLE_INTERVAL: Duration = Duration::from_millis(90);
const ACTIVE_STEP: f64 = 0.033;
const IDLE_STEP: f64 = 0.090;

/// Explicit state machine for the bottom-left pixel crab mascot.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum CrabState {
    #[default]
    Hidden,
    Entering { started: f64 },
    Running { started: f64, origin_x: f32 },
    Waiting { arrived: f64, origin_x: f32 },
    Celebrating { started: f64, at_x: f32 },
    Leaving { started: f64, from_x: f32 },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CrabMood {
    Neutral,
    Blink,
    Straining,
    HappyFlag,
}

enum CrabEvent {
    Sync {
        now: f64,
        attention: bool,
        busy: bool,
        had_work: bool,
        width: f32,
        target_x: f32,
        reduced_motion: bool,
    },
}

enum CrabEffect {
    NeedActiveTick,
    ClearWorkFlag,
}

fn ease_in_out(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Piecewise-continuous choreography for `Running`:
/// 0.0..2.8s patrol -> 2.8..5.2s planted straining (`> <`) -> 5.2..7.8s return patrol -> 7.8..9.6s focus.
fn patrol_pose(elapsed: f64, origin_x: f32, width: f32) -> (f32, bool, bool, f32) {
    let min_x = 18.0_f32;
    let max_x = (width - 42.0).max(min_x + 24.0);
    let left_x = (min_x + (max_x - min_x) * 0.16).clamp(min_x, max_x);
    let right_x = (min_x + (max_x - min_x) * 0.82).clamp(left_x + 12.0, max_x);
    let phase = (elapsed % RUN_CYCLE_SECS) as f32;

    let (base_x, moving, straining, moving_right) = if phase < 2.8 {
        let k = ease_in_out(phase / 2.8);
        let start = if elapsed < 2.8 { origin_x } else { left_x };
        (start + (right_x - start) * k, true, false, right_x >= start)
    } else if phase < 5.2 {
        (right_x, false, true, false)
    } else if phase < 7.8 {
        let k = ease_in_out((phase - 5.2) / 2.6);
        (right_x + (left_x - right_x) * k, true, false, false)
    } else {
        // Long projects (> 8s) show extra straining bursts; short ones look curious/focused.
        let long_strain = elapsed >= 8.0 || ((phase - 7.8) < 1.3);
        (left_x, false, long_strain, true)
    };

    // Occasional cheerful jump mid-patrol on long tasks
    let hop = if moving && ((elapsed * 1.4).sin() > 0.88) {
        -3.0 * ((elapsed * 14.0).sin().abs() as f32)
    } else {
        0.0
    };
    let _ = moving_right;
    (base_x, moving, straining, hop)
}

fn crab_x(state: CrabState, now: f64, width: f32, target_x: f32) -> f32 {
    let off = -28.0;
    match state {
        CrabState::Hidden => off,
        CrabState::Entering { started } => {
            let t = ((now - started) / ENTER_SECS).clamp(0.0, 1.0) as f32;
            let dest = running_entry_x(width);
            off + (dest - off) * Easing::EASE_OUT.eval(t)
        }
        CrabState::Running { started, origin_x } => {
            let (x, _, _, _) = patrol_pose((now - started).max(0.0), origin_x, width);
            x
        }
        CrabState::Waiting { arrived, origin_x } => {
            let t = ((now - arrived) / 0.28).clamp(0.0, 1.0) as f32;
            origin_x + (target_x - origin_x) * Easing::EASE_OUT.eval(t)
        }
        CrabState::Celebrating { at_x, .. } => at_x,
        CrabState::Leaving { started, from_x } => {
            let t = ((now - started) / LEAVE_SECS).clamp(0.0, 1.0) as f32;
            from_x + (off - from_x) * Easing::EASE_IN.eval(t)
        }
    }
}

fn running_entry_x(width: f32) -> f32 {
    let min_x = 18.0_f32;
    let max_x = (width - 42.0).max(min_x + 24.0);
    (min_x + (max_x - min_x) * 0.16).clamp(min_x, max_x)
}

fn step_crab(state: &mut CrabState, event: CrabEvent) -> Option<CrabEffect> {
    let CrabEvent::Sync { now, attention, busy, had_work, width, target_x, reduced_motion } = event;
    if reduced_motion {
        *state = if attention {
            CrabState::Waiting { arrived: now, origin_x: target_x }
        } else if busy {
            CrabState::Running { started: now, origin_x: running_entry_x(width) }
        } else {
            CrabState::Hidden
        };
        return if !busy && !attention { Some(CrabEffect::ClearWorkFlag) } else { None };
    }

    if attention {
        match *state {
            CrabState::Hidden | CrabState::Leaving { .. } => {
                *state = CrabState::Entering { started: now };
            }
            CrabState::Entering { started } if now - started >= ENTER_SECS => {
                let x = crab_x(*state, now, width, target_x);
                *state = CrabState::Waiting { arrived: now, origin_x: x };
            }
            CrabState::Running { .. } | CrabState::Celebrating { .. } => {
                let x = crab_x(*state, now, width, target_x);
                *state = CrabState::Waiting { arrived: now, origin_x: x };
            }
            CrabState::Entering { .. } | CrabState::Waiting { .. } => {}
        }
        return Some(CrabEffect::NeedActiveTick);
    }

    if busy {
        match *state {
            CrabState::Hidden | CrabState::Leaving { .. } => {
                *state = CrabState::Entering { started: now };
            }
            CrabState::Entering { started } if now - started >= ENTER_SECS => {
                let x = crab_x(*state, now, width, target_x);
                *state = CrabState::Running { started: now, origin_x: x };
            }
            CrabState::Waiting { .. } | CrabState::Celebrating { .. } => {
                let x = crab_x(*state, now, width, target_x);
                *state = CrabState::Running { started: now, origin_x: x };
            }
            CrabState::Entering { .. } | CrabState::Running { .. } => {}
        }
        return Some(CrabEffect::NeedActiveTick);
    }

    // Neither busy nor needing attention: celebrate finished work, then leave cleanly.
    match *state {
        CrabState::Entering { .. } | CrabState::Running { .. } => {
            let x = crab_x(*state, now, width, target_x).clamp(16.0, (width - 42.0).max(24.0));
            if had_work {
                *state = CrabState::Celebrating { started: now, at_x: x };
                Some(CrabEffect::ClearWorkFlag)
            } else {
                *state = CrabState::Leaving { started: now, from_x: x };
                Some(CrabEffect::NeedActiveTick)
            }
        }
        CrabState::Waiting { .. } => {
            let x = crab_x(*state, now, width, target_x);
            *state = CrabState::Leaving { started: now, from_x: x };
            Some(CrabEffect::ClearWorkFlag)
        }
        CrabState::Celebrating { started, at_x } => {
            if now - started >= CELEBRATE_SECS {
                *state = CrabState::Leaving { started: now, from_x: at_x };
            }
            Some(CrabEffect::NeedActiveTick)
        }
        CrabState::Leaving { started, .. } => {
            if now - started >= LEAVE_SECS {
                *state = CrabState::Hidden;
                None
            } else {
                Some(CrabEffect::NeedActiveTick)
            }
        }
        CrabState::Hidden => None,
    }
}

pub(crate) struct Meadow {
    region: RetainedRegion,
    crab: Cell<CrabState>,
    started: Cell<Option<f64>>,
    now_seen: Cell<f64>,
    last_draw: Cell<Option<f64>>,
    width: Cell<f32>,
    last_attention: Cell<bool>,
    last_busy: Cell<bool>,
    had_work: Cell<bool>,
    pub(crate) overview_open: Cell<bool>,
}

impl Default for Meadow {
    fn default() -> Self {
        Self {
            region: RetainedRegion::new(),
            crab: Cell::new(CrabState::Hidden),
            started: Cell::new(None),
            now_seen: Cell::new(0.0),
            last_draw: Cell::new(None),
            width: Cell::new(SIDEBAR_W),
            last_attention: Cell::new(false),
            last_busy: Cell::new(false),
            had_work: Cell::new(false),
            overview_open: Cell::new(false),
        }
    }
}

pub(crate) static MEADOW: Slot<Meadow> = Slot::new();

pub(crate) struct MeadowFeature;

impl Feature<App> for MeadowFeature {
    fn id(&self) -> &'static str {
        "feature.sidebar-meadow"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&MEADOW);
        builder.schedule(crate::tick::stage::REACT_SHELL, "sidebar.meadow", poll);
    }
}

fn has_pending_attention(s: &App, busy: bool) -> bool {
    let requests = Tracked::untracked(&s.requests);
    let pending = Tracked::untracked(&s.pending);
    if requests.is_empty() && pending.is_empty() {
        return false;
    }
    let active_sid = match Tracked::untracked(&s.route) {
        crate::Route::Session { id, .. } => Some(id.as_str()),
        _ => None,
    };
    let sent = s.kernel.slots.get(&crate::permission::PERMISSION_SENT);
    for (session, id) in requests.iter() {
        if busy && active_sid.is_some_and(|aid| aid != session.as_str()) {
            continue;
        }
        let (form, required) = match pending.iter().find(|p| p.id() == id) {
            Some(Pending::Form { .. }) => (true, false),
            Some(Pending::Permission { required, .. }) => (false, *required),
            None => (!id.starts_with("per"), false),
        };
        if form || (!sent.busy(id) && (!s.auto_accepts(session) || required)) {
            return true;
        }
    }
    for p in pending.iter() {
        match p {
            Pending::Form { session, fields, .. }
                if !fields.is_empty()
                    && (!busy || active_sid.is_none_or(|aid| aid == session.as_str())) =>
            {
                return true;
            }
            Pending::Permission { id, session, required, .. }
                if !sent.busy(id)
                    && (!s.auto_accepts(session) || *required)
                    && (!busy || active_sid.is_none_or(|aid| aid == session.as_str())) =>
            {
                return true;
            }
            _ => {}
        }
    }
    false
}

fn is_busy(s: &App) -> bool {
    !Tracked::untracked(&s.running).is_empty()
        || !Tracked::untracked(&s.queue.starts).is_empty()
        || Tracked::untracked(&s.inboxes).values().any(crate::stop::resuming)
}

fn target_x_for(width: f32) -> f32 {
    (width * 0.45 - 12.0).max(24.0)
}

fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let Some(slot) = s.kernel.slots.try_untracked(&MEADOW) else {
        return false;
    };
    if slot.started.get().is_none() {
        slot.started.set(Some(now));
    }
    slot.now_seen.set(now);
    let busy = is_busy(s);
    let attention = has_pending_attention(s, busy);
    if busy {
        slot.had_work.set(true);
    }
    let had_work = slot.had_work.get();
    let reduced = s.effective_reduced_motion_now();
    let width = slot.width.get();
    let target_x = target_x_for(width);

    let mut state = slot.crab.get();
    let prev = state;
    let effect = step_crab(
        &mut state,
        CrabEvent::Sync { now, attention, busy, had_work, width, target_x, reduced_motion: reduced },
    );
    slot.crab.set(state);
    if matches!(effect, Some(CrabEffect::ClearWorkFlag)) {
        slot.had_work.set(false);
    }

    let status_changed = slot.last_attention.replace(attention) != attention
        || slot.last_busy.replace(busy) != busy;
    let state_changed = state != prev;

    if !s.shows_sidebar()
        || (!*Tracked::untracked(&s.sidebar_open) && !s.peek_state().shown())
    {
        return false;
    }
    if !slot.region.is_mounted() {
        if !reduced {
            tx.wake_after_key(MEADOW_WAKE_KEY, ACTIVE_INTERVAL);
        }
        return false;
    }

    if reduced {
        if state_changed || status_changed {
            slot.last_draw.set(Some(now));
            tx.invalidate_region(slot.region.token());
            return true;
        }
        return false;
    }

    let active_anim = effect.is_some() || busy || state != CrabState::Hidden;
    let (interval, step_s) = if active_anim {
        (ACTIVE_INTERVAL, ACTIVE_STEP)
    } else {
        (IDLE_INTERVAL, IDLE_STEP)
    };
    let due = state_changed
        || status_changed
        || slot.last_draw.get().is_none_or(|t| now - t >= step_s);
    if due {
        slot.last_draw.set(Some(now));
        tx.invalidate_region(slot.region.token());
        tx.wake_after_key(MEADOW_WAKE_KEY, interval);
        true
    } else if let Some(last) = slot.last_draw.get() {
        let remaining = (step_s - (now - last)).max(0.005);
        tx.wake_after_key(MEADOW_WAKE_KEY, Duration::from_secs_f64(remaining));
        false
    } else {
        false
    }
}

#[inline]
fn hex(s: &str) -> Color {
    rune::color::hex(s).unwrap_or(Color::WHITE)
}

#[inline]
fn rect_px(shape: Shape, x: f32, y: f32, w: f32, h: f32, c: Color) -> Shape {
    shape.rect([x, y, w, h], c)
}

fn grass_shades(dark: bool) -> [Color; 5] {
    if dark {
        [hex("#151a12"), hex("#1e2718"), hex("#283420"), hex("#34432a"), hex("#415234")]
    } else {
        [hex("#bccab3"), hex("#a3b996"), hex("#87a278"), hex("#6a8a5b"), hex("#547247")]
    }
}

fn draw_grass_back(mut shape: Shape, width: f32, t: f32, dark: bool) -> Shape {
    let shades = grass_shades(dark);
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

/// Sparse foreground tufts overlapping Clawd's feet so he stands inside the meadow like Alow.
fn draw_grass_front(mut shape: Shape, width: f32, dark: bool) -> Shape {
    let shades = grass_shades(dark);
    let cols = (width / PX).ceil() as usize;
    for col_i in (0..cols).step_by(2) {
        let h_hash = ((col_i * 53 + 7) ^ (col_i * 29)) % 7;
        if h_hash > 3 {
            continue;
        }
        let blades = if h_hash == 0 { 3 } else { 2 };
        let x = col_i as f32 * PX;
        for row_i in 0..blades {
            let y = MEADOW_H - 4.0 - (row_i as f32 + 1.0) * PX;
            shape = rect_px(shape, x, y, PX, PX, shades[(row_i + 2).min(4)]);
        }
    }
    shape
}

/// Draws a crisp 4-point pixel sparkle star (`2x2` core + 4 cardinal dots separated by 1px gap).
fn draw_sparkle(mut shape: Shape, cx: f32, cy: f32, big: bool, color: Color, alpha: f32) -> Shape {
    let core = color.alpha(alpha);
    let arm = color.alpha(alpha * 0.44);
    if big {
        shape = rect_px(shape, cx, cy, 2.0, 2.0, core);
        shape = rect_px(shape, cx, cy - 3.0, 2.0, 2.0, arm);
        shape = rect_px(shape, cx, cy + 3.0, 2.0, 2.0, arm);
        shape = rect_px(shape, cx - 3.0, cy, 2.0, 2.0, arm);
        shape = rect_px(shape, cx + 3.0, cy, 2.0, 2.0, arm);
    } else {
        shape = rect_px(shape, cx, cy, 2.0, 2.0, core);
        shape = rect_px(shape, cx + 0.5, cy - 2.0, 1.0, 1.0, arm);
        shape = rect_px(shape, cx + 0.5, cy + 3.0, 1.0, 1.0, arm);
        shape = rect_px(shape, cx - 2.0, cy + 0.5, 1.0, 1.0, arm);
        shape = rect_px(shape, cx + 3.0, cy + 0.5, 1.0, 1.0, arm);
    }
    shape
}

fn draw_fireflies(mut shape: Shape, width: f32, t: f32, busy: bool, celebrating: bool, dark: bool) -> Shape {
    let idle_col = if dark { hex("#f2e6b0") } else { hex("#8c732a") };
    let busy_col = if dark { hex("#c8f2b0") } else { hex("#4d8a3c") };
    let celeb_col = if dark { hex("#ffe28a") } else { hex("#b57c16") };
    let speed = if celebrating { 4.8 } else if busy { 3.1 } else { 1.8 };

    // 5 floating Alow-style pixel stars across different heights (including near the grass)
    let specs: [(f32, f32, f32, bool); 5] = [
        (0.16, 22.0, 0.0, true),
        (0.32, 31.0, 1.9, true),
        (0.49, 17.0, 3.3, true),
        (0.66, 26.0, 4.7, false),
        (0.84, 13.0, 2.6, true),
    ];
    for (idx, (frac, base_y, phase, big)) in specs.into_iter().enumerate() {
        let wave = ((t * speed + phase).sin() * 0.5 + 0.5).clamp(0.0, 1.0);
        let alpha = 0.25 + 0.75 * wave;
        let drift_y = ((t * 1.15 + phase).cos() * 1.5).round();
        let cx = ((width * frac) / PX).round() * PX;
        let cy = (base_y + drift_y).round();
        let tint = if celebrating {
            if idx % 2 == 0 { celeb_col } else { idle_col }
        } else if busy && idx % 2 == 1 {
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
            shape = rect_px(shape, ox + 3.0 * PX, oy + 1.0 * PX, PX, PX, ink);
            shape = rect_px(shape, ox + 8.0 * PX, oy + 1.0 * PX, PX, PX, ink);
        }
        CrabMood::Blink => {
            shape = rect_px(shape, ox + 3.0 * PX, oy + 1.5 * PX, PX, 1.0, ink);
            shape = rect_px(shape, ox + 8.0 * PX, oy + 1.5 * PX, PX, 1.0, ink);
        }
        CrabMood::Straining => {
            // Sharp pixel `>` (left) and `<` (right) eyes matching reference sprite
            let ly = oy + 1.5;
            for (dy, dx_l, dx_r) in [(0.0, 5.0, 17.0), (1.0, 6.0, 16.0), (2.0, 7.0, 15.0), (3.0, 6.0, 16.0), (4.0, 5.0, 17.0)] {
                shape = rect_px(shape, ox + dx_l, ly + dy, 2.0, 1.0, ink);
                shape = rect_px(shape, ox + dx_r, ly + dy, 2.0, 1.0, ink);
            }
        }
        CrabMood::HappyFlag => {
            // Curved pixel `^ ^` eyes
            let hy = oy + 2.0;
            // Left `^` centered around x = 6..8
            shape = rect_px(shape, ox + 6.0, hy, 2.0, 1.0, ink);
            shape = rect_px(shape, ox + 5.0, hy + 1.0, 1.0, 1.0, ink);
            shape = rect_px(shape, ox + 8.0, hy + 1.0, 1.0, 1.0, ink);
            shape = rect_px(shape, ox + 5.0, hy + 2.0, 1.0, 1.0, ink);
            shape = rect_px(shape, ox + 8.0, hy + 2.0, 1.0, 1.0, ink);
            // Right `^` mirrored around x = 16..18
            shape = rect_px(shape, ox + 16.0, hy, 2.0, 1.0, ink);
            shape = rect_px(shape, ox + 15.0, hy + 1.0, 1.0, 1.0, ink);
            shape = rect_px(shape, ox + 18.0, hy + 1.0, 1.0, 1.0, ink);
            shape = rect_px(shape, ox + 15.0, hy + 2.0, 1.0, 1.0, ink);
            shape = rect_px(shape, ox + 18.0, hy + 2.0, 1.0, 1.0, ink);
        }
    }
    shape
}

fn draw_finish_flag(mut shape: Shape, ox: f32, oy: f32, t: f32, dark: bool) -> Shape {
    let coral = hex("#da7758");
    // Raised right shoulder block above head like celebration sprite
    shape = rect_px(shape, ox + 8.0 * PX, oy - PX, 2.0 * PX, PX, coral);
    let pole_x = ox + 9.0 * PX;
    let pole_top = (oy - 16.0).max(2.0);
    let pole_col = if dark { hex("#dcd7cc") } else { hex("#202022") };
    shape = rect_px(shape, pole_x, pole_top, 1.5, oy - pole_top, pole_col);

    // Waving 5×4 checkered finish flag extending left from flagpole
    let white_sq = hex("#f7f4ec");
    let black_sq = if dark { hex("#25272b") } else { hex("#19191b") };
    let cols = 5usize;
    let rows = 4usize;
    let cell = 2.0;
    for c in 0..cols {
        let wave_dy = ((t * 9.0 + c as f32 * 0.9).sin() * 0.8).round();
        for r in 0..rows {
            let is_light = (r + c) % 2 == 0;
            let fx = pole_x - (cols - c) as f32 * cell;
            let fy = pole_top + r as f32 * cell + wave_dy;
            shape = rect_px(shape, fx, fy, cell, cell, if is_light { white_sq } else { black_sq });
        }
    }
    shape
}

/// Draws the 12×7 exact-proportion Clawd sprite at `(ox, oy)` plus mood eyes, flag, or `?`.
fn draw_crab(
    mut shape: Shape,
    ox: f32,
    oy: f32,
    step_frame: bool,
    flex_arms: bool,
    mood: CrabMood,
    show_question: bool,
    q_bob: f32,
    t: f32,
    dark: bool,
) -> Shape {
    const BODY_STAND: [&str; 7] = [
        "..cccccccc..",
        "..cccccccc..",
        "cccccccccccc",
        "cccccccccccc",
        "..cccccccc..",
        "..c.c..c.c..",
        "..c.c..c.c..",
    ];
    const BODY_STEP: [&str; 7] = [
        "..cccccccc..",
        "..cccccccc..",
        "cccccccccccc",
        "cccccccccccc",
        "..cccccccc..",
        "..c.c..c.c..",
        ".c...cc...c.",
    ];
    const BODY_FLEX: [&str; 7] = [
        "..cccccccc..",
        "cc.cccccc.cc",
        "..cccccccc..",
        "..cccccccc..",
        "..cccccccc..",
        "..c.c..c.c..",
        "..c.c..c.c..",
    ];
    const BODY_FLAG: [&str; 7] = [
        "..cccccccc..",
        "..cccccccc..",
        "cccccccccc..",
        "cccccccccc..",
        "..cccccccc..",
        "..c.c..c.c..",
        "..c.c..c.c..",
    ];

    let coral = hex("#da7758");
    let sprite = if mood == CrabMood::HappyFlag {
        &BODY_FLAG
    } else if flex_arms {
        &BODY_FLEX
    } else if step_frame {
        &BODY_STAND
    } else {
        &BODY_STEP
    };

    for (ry, row_s) in sprite.iter().enumerate() {
        for (rx, ch) in row_s.bytes().enumerate() {
            if ch == b'c' {
                shape = rect_px(shape, ox + rx as f32 * PX, oy + ry as f32 * PX, PX, PX, coral);
            }
        }
    }

    shape = draw_eyes(shape, ox, oy, mood);

    if mood == CrabMood::HappyFlag {
        shape = draw_finish_flag(shape, ox, oy, t, dark);
    }

    if show_question {
        const Q: [&str; 7] = [
            ".qqq.",
            "q...q",
            "....q",
            "..qq.",
            "..q..",
            ".....",
            "..q..",
        ];
        let q_ink = if dark { hex("#f6f1e7") } else { hex("#252525") };
        let q_shadow = if dark { hex("#141414cc") } else { hex("#ffffffcc") };
        let qx = ox + 7.0;
        let qy = (oy - 18.0 + q_bob).max(1.0);
        for (ry, row_s) in Q.iter().enumerate() {
            for (rx, ch) in row_s.bytes().enumerate() {
                if ch == b'q' {
                    let px_x = qx + rx as f32 * PX;
                    let px_y = qy + ry as f32 * PX;
                    shape = rect_px(shape, px_x + 1.0, px_y + 1.0, PX, PX, q_shadow);
                    shape = rect_px(shape, px_x, px_y, PX, PX, q_ink);
                }
            }
        }
    }
    shape
}

fn mini_anvil_icon() -> El {
    const ANVIL: [&str; 8] = [
        "....oooo",
        ".oohhhho",
        "ohlllmd.",
        "..omdds.",
        "...odso.",
        "..ooldso",
        ".ollddso",
        ".ooooooo",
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

fn build_scene(s: &App, p: &Pal, slot: &Meadow, width: f32) -> El {
    let now = slot.now_seen.get().max(*s.clock);
    let base = slot.started.get().unwrap_or(now);
    let t = (now - base).max(0.0) as f32;
    let reduced = s.effective_reduced_motion_now();
    let busy = is_busy(s);
    let attention = has_pending_attention(s, busy);
    let target_x = target_x_for(width);
    let state = slot.crab.get();
    let celebrating = matches!(state, CrabState::Celebrating { .. });

    let mut shape = Shape::new().view_box(width, MEADOW_H);
    shape = draw_grass_back(shape, width, if reduced { 0.0 } else { t }, p.dark);
    shape = draw_fireflies(shape, width, if reduced { 0.0 } else { t }, busy, celebrating, p.dark);

    if state != CrabState::Hidden {
        let blink_now = !reduced && ((t % 3.8) < 0.14);
        let x = crab_x(state, now, width, target_x);
        let (walk_bob, step_frame, flex_arms, mood) = match state {
            CrabState::Running { started, origin_x } => {
                let elapsed = (now - started).max(0.0);
                let (_, moving, straining, hop) = patrol_pose(elapsed, origin_x, width);
                if straining {
                    let strain_pulse = ((t * 8.0) as i32) % 4 == 0;
                    (if strain_pulse { 1.0 } else { 0.0 }, true, strain_pulse, CrabMood::Straining)
                } else {
                    let bob = if moving && ((t * 11.0) as i32) % 2 == 0 { -2.0 } else { 0.0 };
                    let step = !moving || ((t * 11.0) as i32) % 2 == 0;
                    let mood = if blink_now { CrabMood::Blink } else { CrabMood::Neutral };
                    (bob + hop, step, false, mood)
                }
            }
            CrabState::Celebrating { started, .. } => {
                let ce = ((now - started).max(0.0)) as f32;
                let hop_wave = (ce * 7.0).sin().max(0.0);
                (-(hop_wave * 4.0).round(), true, false, CrabMood::HappyFlag)
            }
            CrabState::Entering { .. } | CrabState::Leaving { .. } => {
                let bob = if ((t * 11.0) as i32) % 2 == 0 { -2.0 } else { 0.0 };
                let step = ((t * 11.0) as i32) % 2 == 0;
                (bob, step, false, CrabMood::Neutral)
            }
            CrabState::Waiting { .. } => {
                let bob = if !reduced && ((t * 1.8) as i32) % 2 == 0 { -1.0 } else { 0.0 };
                let mood = if blink_now { CrabMood::Blink } else { CrabMood::Neutral };
                (bob, true, false, mood)
            }
            CrabState::Hidden => (0.0, true, false, CrabMood::Neutral),
        };
        let show_q = matches!(state, CrabState::Waiting { .. });
        let q_bob = if reduced { 0.0 } else { (t * 3.4).sin().round() * 1.0 };
        let oy = (MEADOW_H - 4.0 - 14.0) + walk_bob;
        shape = draw_crab(shape, x, oy, step_frame, flex_arms, mood, show_q, q_bob, t, p.dark);
    }

    shape = draw_grass_front(shape, width, p.dark);

    let meadow_canvas = canvas(shape)
        .key("sidebar-meadow-canvas")
        .w(width)
        .h(MEADOW_H)
        .clip_soft(0.0);

    let (status_dot, status_label) = if attention {
        (hex("#f1e9b4"), Some("?"))
    } else if celebrating {
        (hex("#f5ba56"), None)
    } else if busy {
        (p.success, None)
    } else {
        (p.icon_faint, None)
    };

    let hairline = el().key("anvil-brand-hairline").w(width).h(1.0).fill(p.border);

    let brand_bar = row()
        .key("sidebar-anvil-brand")
        .w(width)
        .h(BRAND_H)
        .px(12.0)
        .gap(8.0)
        .center_y()
        .fill(p.bg_deep)
        .child(mini_anvil_icon())
        .child(text("Anvil Code").font(TextStyle::new(12.5, 530.0).lh(16.0)).color(p.text))
        .child(spacer())
        .children(status_label.map(|lbl| {
            text(lbl).font(TextStyle::new(11.5, 600.0).lh(14.0)).color(hex("#f1e9b4"))
        }))
        .child(el().key("anvil-status-dot").size(6.0, 6.0).radius(3.0).fill(status_dot));

    col()
        .key("sidebar-meadow-inner")
        .w(width)
        .child(meadow_canvas)
        .child(hairline)
        .child(brand_bar)
}

/// Renders the bottom-left pixel meadow, fireflies, animated crab, and Anvil Code brand bar.
pub(super) fn footer(s: &App, _p: &Pal, width: f32, peek_shown: bool) -> El {
    let Some(slot) = s.kernel.slots.try_untracked(&MEADOW) else {
        return el().key("sidebar-meadow-empty");
    };
    slot.width.set(width);
    let region = &slot.region;
    let mounted = el()
        .key("sidebar-meadow-region")
        .w(width)
        .retained(region, move |s: &App, cx: &mut Cx<App>| {
            let wp = crate::view::WindowPalette::sync_retained(s, cx);
            let slot = s.kernel.slots.untracked(&MEADOW);
            build_scene(s, &wp, slot, slot.width.get())
        });
    el()
        .key("sidebar-meadow-wrap")
        .w_full()
        .pr(if peek_shown { super::GAP_ROOM } else { 0.0 })
        .child(mounted)
}
