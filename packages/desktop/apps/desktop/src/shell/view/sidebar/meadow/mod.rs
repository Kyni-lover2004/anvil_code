//! Bottom-left nocturnal pixel meadow, context-linked Clawd + Anvil animations, and Anvil Code
//! brand bar in the sidebar footer.

mod art;
mod grab;
mod state;

use std::cell::Cell;
use std::time::Duration;

use opencode_kernel::{Feature, KernelBuilder, Slot};
use rune::{Cx, El, RetainedRegion, Shape, TextStyle, Tracked, Tx, WakeKey, canvas, col, el, row, spacer, text};

use super::*;
use art::{CrabMood, draw_anvil_forge, draw_crab, draw_fireflies, draw_grass_back, draw_mini_helpers, draw_terminal_prop, hex, mini_anvil_icon};
use state::{CrabActivity, CrabEffect, CrabState, SyncInput, crab_x, detect_activity, step_crab};

const MEADOW_WAKE_KEY: WakeKey = WakeKey::new(0x414E_5649_4C5F_4D44);
pub(super) const MEADOW_H: f32 = 56.0;
const BRAND_H: f32 = 34.0;
const ACTIVE_INTERVAL: Duration = Duration::from_millis(33);
const IDLE_INTERVAL: Duration = Duration::from_millis(90);
const ACTIVE_STEP: f64 = 0.033;
const IDLE_STEP: f64 = 0.090;

pub(crate) struct Meadow {
    region: RetainedRegion,
    update_revision: Cell<u64>,
    crab: Cell<CrabState>,
    play: Cell<grab::Play>,
    started: Cell<Option<f64>>,
    now_seen: Cell<f64>,
    last_draw: Cell<Option<f64>>,
    width: Cell<f32>,
    last_activity: Cell<CrabActivity>,
    had_work: Cell<bool>,
    pub(crate) overview_open: Cell<bool>,
}

impl Default for Meadow {
    fn default() -> Self {
        Self {
            region: RetainedRegion::new(),
            update_revision: Cell::new(0),
            crab: Cell::new(CrabState::Hidden),
            play: Cell::default(),
            started: Cell::new(None),
            now_seen: Cell::new(0.0),
            last_draw: Cell::new(None),
            width: Cell::new(SIDEBAR_W),
            last_activity: Cell::new(CrabActivity::Idle),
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

fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let Some(slot) = s.kernel.slots.try_untracked(&MEADOW) else {
        return false;
    };
    let start = slot.started.get().unwrap_or(now);
    if slot.started.get().is_none() {
        slot.started.set(Some(now));
    }
    slot.now_seen.set(now);
    let base_t = (now - start).max(0.0) as f32;

    #[cfg(not(target_arch = "wasm32"))]
    let update_changed = {
        let rev = crate::anvil_updater::revision();
        slot.update_revision.replace(rev) != rev
    };
    #[cfg(target_arch = "wasm32")]
    let update_changed = false;
    let (activity, attention, errored) = detect_activity(s);
    if activity.is_work() {
        slot.had_work.set(true);
    }
    let had_work = slot.had_work.get();
    let reduced = s.effective_reduced_motion_now();
    let width = slot.width.get();

    let mut state = slot.crab.get();
    let prev = state;
    let effect = step_crab(&mut state, SyncInput { now, activity, had_work, errored, width, reduced_motion: reduced }, base_t);
    slot.crab.set(state);
    if matches!(effect, Some(CrabEffect::ClearWorkFlag)) {
        slot.had_work.set(false);
    }

    let act_changed = slot.last_activity.replace(activity) != activity || attention && prev == CrabState::Hidden;
    let playing = slot.play.get().active();
    slot.play.set(slot.play.get().expire(now, reduced));
    let state_changed = (playing && !slot.play.get().active()) || update_changed || state != prev;

    if !s.shows_sidebar() || (!*Tracked::untracked(&s.sidebar_open) && !s.peek_state().shown()) {
        slot.play.set(grab::Play::Idle);
        return false;
    }
    if !slot.region.is_mounted() {
        slot.play.set(grab::Play::Idle);
        if !reduced {
            tx.wake_after_key(MEADOW_WAKE_KEY, ACTIVE_INTERVAL);
        }
        return false;
    }

    if reduced {
        if state_changed || act_changed {
            slot.last_draw.set(Some(now));
            tx.invalidate_region(slot.region.token());
            return true;
        }
        return false;
    }

    let active_anim = playing || effect.is_some() || activity.is_work() || !matches!(state, CrabState::Hidden | CrabState::Peeking { .. });
    let (interval, step_s) = if active_anim { (ACTIVE_INTERVAL, ACTIVE_STEP) } else { (IDLE_INTERVAL, IDLE_STEP) };
    let due = state_changed || act_changed || slot.last_draw.get().is_none_or(|t| now - t >= step_s);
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

fn pose_for_state(state: CrabState, now: f64, t: f32, width: f32, reduced: bool) -> (f32, bool, bool, CrabMood, CrabActivity) {
    let blink_now = !reduced && ((t % 3.8) < 0.14);
    match state {
        CrabState::Hidden => (0.0, true, false, CrabMood::Neutral, CrabActivity::Idle),
        CrabState::Peeking { .. } => {
            let mood = if blink_now { CrabMood::Blink } else { CrabMood::GlanceRight };
            let bob = if !reduced && ((t * 2.0) as i32) % 2 == 0 { 1.0 } else { 0.0 };
            (bob, true, false, mood, CrabActivity::UserTyping)
        }
        CrabState::Entering { .. } | CrabState::Leaving { .. } => {
            let bob = if ((t * 11.0) as i32) % 2 == 0 { -2.0 } else { 0.0 };
            let step = ((t * 11.0) as i32) % 2 == 0;
            (bob, step, false, CrabMood::Neutral, CrabActivity::Idle)
        }
        CrabState::Celebrating { started, .. } => {
            let ce = ((now - started).max(0.0)) as f32;
            let hop_wave = (ce * 7.0).sin().max(0.0);
            (-(hop_wave * 4.0).round(), true, false, CrabMood::HappyFlag, CrabActivity::Idle)
        }
        CrabState::Errored { .. } => (0.0, true, false, CrabMood::ErrorDizzy, CrabActivity::Idle),
        CrabState::Active { activity, switched_at, .. } => {
            let gliding = !reduced && (now - switched_at) < 0.28 && (state::prop_x(width) > 0.0);
            match activity {
                CrabActivity::Forging => {
                    let phase = if reduced { 0.5 } else { (t * 2.8) % 1.0 };
                    let strike = phase > 0.55;
                    let step = !gliding || ((t * 11.0) as i32) % 2 == 0;
                    let mood = if strike { CrabMood::Straining } else if blink_now { CrabMood::Blink } else { CrabMood::Neutral };
                    (if strike { 1.0 } else { 0.0 }, step, !strike, mood, activity)
                }
                CrabActivity::RunningShell => {
                    let tap = !reduced && ((t * 8.0) as i32) % 2 == 0;
                    let mood = if ((t * 0.6) % 1.0) > 0.72 { CrabMood::Straining } else if blink_now { CrabMood::Blink } else { CrabMood::Neutral };
                    (if tap { -1.0 } else { 0.0 }, true, tap, mood, activity)
                }
                CrabActivity::Reading => {
                    let look_r = ((t * 2.4) as i32) % 2 == 0;
                    let step = ((t * 6.0) as i32) % 2 == 0;
                    let mood = if blink_now { CrabMood::Blink } else if look_r { CrabMood::GlanceRight } else { CrabMood::GlanceLeft };
                    (0.0, step, false, mood, activity)
                }
                CrabActivity::Searching => {
                    let step = ((t * 10.0) as i32) % 2 == 0;
                    let look_r = (t * 1.4).cos() >= 0.0;
                    let bob = if ((t * 10.0) as i32) % 2 == 0 { -2.0 } else { 0.0 };
                    let mood = if blink_now { CrabMood::Blink } else if look_r { CrabMood::GlanceRight } else { CrabMood::GlanceLeft };
                    (bob, step, false, mood, activity)
                }
                CrabActivity::Thinking => {
                    let bob = if !reduced && ((t * 1.8) as i32) % 2 == 0 { -1.0 } else { 0.0 };
                    let mood = if blink_now { CrabMood::Blink } else { CrabMood::GlanceUp };
                    (bob, true, false, mood, activity)
                }
                CrabActivity::Compacting => {
                    let pulse = !reduced && ((t * 7.0) as i32) % 2 == 0;
                    (if pulse { 1.0 } else { 0.0 }, true, pulse, CrabMood::Straining, activity)
                }
                CrabActivity::Subagents(_) => {
                    let wave = !reduced && ((t * 4.0) as i32) % 2 == 0;
                    (0.0, true, wave, if blink_now { CrabMood::Blink } else { CrabMood::Neutral }, activity)
                }
                CrabActivity::WaitingUser => {
                    let bob = if !reduced && ((t * 1.8) as i32) % 2 == 0 { -1.0 } else { 0.0 };
                    let mood = if blink_now { CrabMood::Blink } else { CrabMood::Neutral };
                    (bob, true, false, mood, activity)
                }
                CrabActivity::Idle | CrabActivity::UserTyping => (0.0, true, false, CrabMood::Neutral, activity),
            }
        }
    }
}

fn build_scene(s: &App, p: &Pal, slot: &Meadow, width: f32) -> El {
    let now = slot.now_seen.get().max(*s.clock);
    let base = slot.started.get().unwrap_or(now);
    let t = (now - base).max(0.0) as f32;
    let reduced = s.effective_reduced_motion_now();
    let (activity, attention, _) = detect_activity(s);
    let state = slot.crab.get();
    let celebrating = matches!(state, CrabState::Celebrating { .. });
    let errored = matches!(state, CrabState::Errored { .. });

    let mut shape = Shape::new().view_box(width, MEADOW_H);
    shape = draw_grass_back(shape, width, if reduced { 0.0 } else { t }, p.dark);
    shape = draw_fireflies(shape, width, if reduced { 0.0 } else { t }, activity, celebrating, p.dark);

    let handle = {
        let mut x = crab_x(state, now, width, if reduced { 0.0 } else { t });
        if errored && !reduced {
            x += ((t * 28.0).sin() * 2.0).round();
        }
        let (walk_bob, step_frame, flex_arms, mood, cur_act) = pose_for_state(state, now, t, width, reduced);
        let oy = (MEADOW_H - 4.0 - 13.0) + walk_bob;

        if matches!(state, CrabState::Active { activity: CrabActivity::Forging, .. }) {
            shape = draw_anvil_forge(shape, x, width, if reduced { 0.5 } else { t }, reduced);
        } else if matches!(state, CrabState::Active { activity: CrabActivity::RunningShell, .. }) {
            shape = draw_terminal_prop(shape, x, width, if reduced { 0.0 } else { t }, p.dark);
        } else if let CrabState::Active { activity: CrabActivity::Subagents(n), .. } = state {
            shape = draw_mini_helpers(shape, n, width, if reduced { 0.0 } else { t });
        }

        if let Some(pose) = slot.play.get().pose(now, x, width, reduced) {
            shape = pose.draw(shape);
            grab::handle(pose.x, pose.y)
        } else {
            shape = draw_crab(shape, x, oy, step_frame, flex_arms, mood, cur_act, state, if reduced { 0.0 } else { t }, reduced, p.dark);
            grab::handle(x, oy)
        }
    };

    #[cfg(target_arch = "wasm32")]
    let update_btn: Option<El> = None;
    #[cfg(not(target_arch = "wasm32"))]
    let update_btn = crate::anvil_updater::button().map(|(btn_text, btn_sub, busy, meter)| {
        // Stylized Anvil Code update button sitting directly above the character
        let glow_anim = if busy || reduced { 1.0 } else { (t * 4.0).sin() * 0.5 + 0.5 };
        let accent = hex("#f5ba56");
        let border_col = if p.dark { accent.alpha(0.4 + glow_anim * 0.4) } else { accent };

        row()
            .key("sidebar-anvil-update-btn")
            .w(width - 16.0)
            .mx(8.0)
            .mb(6.0)
            .px(10.0)
            .py(6.0)
            .gap(8.0)
            .center_y()
            .radius(6.0)
            .fill(if p.dark { hex("#201e19") } else { hex("#fef8ed") })
            .border(1.0, border_col)
            .hover(if p.dark { hex("#2a2720") } else { hex("#fdedd2") })
            .press(if p.dark { hex("#332f26") } else { hex("#fce2b8") })
            .on_press(move |_app: &mut App, tx: &mut Tx| {
                if busy { return; }
                crate::anvil_updater::click();
                tx.instant();
            })
            .child(
                el()
                    .key("anvil-upd-icon")
                    .size(16.0, 16.0)
                    .center()
                    .child(rune::icon(&rune_theme_opencode::icons::ARROW_DOWN_TO_LINE, 13.0).color(accent))
            )
            .child(
                col()
                    .gap(1.0)
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .child(
                        text(btn_text)
                            .font(TextStyle::new(11.5, 600.0).lh(14.0))
                            .color(if p.dark { hex("#fef3c7") } else { hex("#92400e") })
                    )
                    .child(
                        text(btn_sub)
                            .font(TextStyle::new(10.0, 400.0).lh(12.0))
                            .color(p.faint)
                            .truncate()
                    )
                    .children(meter.map(|progress| {
                        let w = (width - 66.0).max(1.0);
                        let fill = w * progress as f32;
                        let mut bar = Shape::new().view_box(w, 4.0)
                            .rect([0.0, 0.0, w, 4.0], accent.alpha(0.25))
                            .rect([0.0, 0.0, fill, 4.0], accent);
                        if !reduced {
                            let span = if fill == 0.0 { w } else { fill };
                            let size = span.min(18.0);
                            let left = (span - size) * (0.5 - 0.5 * (t * 4.0).cos());
                            bar = bar.rect([left, 0.0, size, 4.0], if fill == 0.0 { accent } else { hex("#fff1c4") });
                        }
                        canvas(bar).size(w, 4.0)
                    }))
            )
    });

    let meadow_canvas = el().key("sidebar-meadow-scene").size(width, MEADOW_H).clip_soft(0.0)
        .child(canvas(shape).key("sidebar-meadow-canvas").size(width, MEADOW_H))
        .child(handle);

    let (status_dot, status_label) = if attention {
        (hex("#ece2a8"), Some("?"))
    } else if errored {
        (hex("#e57373"), Some("!"))
    } else if celebrating {
        (hex("#f5ba56"), Some("done"))
    } else if activity == CrabActivity::Forging {
        (hex("#f5ba56"), activity.badge_label())
    } else if activity.is_work() {
        (p.success, activity.badge_label())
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
            let lbl_col = if attention { hex("#ece2a8") } else if errored { hex("#e57373") } else { p.v1_text_weak };
            text(lbl).font(TextStyle::new(11.0, 500.0).lh(14.0)).color(lbl_col)
        }))
        .child(el().key("anvil-status-dot").size(6.0, 6.0).radius(3.0).fill(status_dot));

    col().key("sidebar-meadow-inner").w(width).children(update_btn).child(meadow_canvas).child(hairline).child(brand_bar)
}

/// Renders the bottom-left pixel meadow, fireflies, context-linked mascot, and Anvil Code brand bar.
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
