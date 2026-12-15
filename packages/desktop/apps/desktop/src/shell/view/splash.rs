//! Full-window Anvil Code startup splash featuring a crisp pixel-art anvil forged with code
//! (`< />`) and struck by an animated blacksmith hammer before fading smoothly into the workspace.

use std::cell::Cell;
use std::time::Duration;

use opencode_kernel::Slot;
use rune::machine::Effects;
use rune::{Anim, Color, Cx, Direction, Easing, El, Shape, Transition, Tx, canvas, el};

use crate::palette::Pal;
use crate::App;

/// Total active showcase duration (~2 crisp hammer strikes onto the anvil) before fading out.
const FORGE_INTRO_SECS: f64 = 1.65;
/// Single strike cycle duration (2 strikes occur across `FORGE_INTRO_SECS`).
const STRIKE_CYCLE_SECS: f64 = 0.78;
/// Safety cap while first-launch onboarding waits on slow sidecar startup.
const HYDRATION_TIMEOUT_SECS: f64 = 30.0;
/// Opacity fade-out duration (`FADE_TIMEOUT_SECS` acts as its tick cap).
const FADE_DURATION_SECS: f64 = 0.32;
const FADE_TIMEOUT_SECS: f64 = 0.36;
/// ~60 Hz frame cadence during active splash animation.
const STEP_INTERVAL: Duration = Duration::from_millis(16);

const GRID_W: f32 = 46.0;
const GRID_H: f32 = 34.0;
const ANVIL_OX: f32 = 8.0;
const ANVIL_OY: f32 = 21.0;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum State {
    #[default]
    Booting,
    Playing {
        started: f64,
        app_ready: bool,
    },
    Fading {
        draw_started: f64,
        started: f64,
    },
    Revealed,
}

#[derive(Clone, Copy, Debug)]
enum Event {
    Activate { show: bool, now: f64, reduced_motion: bool },
    AppReady { now: f64, reduced_motion: bool },
    RevealNow,
    Tick { now: f64, reduced_motion: bool, onboarding_pending: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Effect {
    WakeAfter(Duration),
    Repaint,
}

#[inline]
fn hex(s: &str) -> Color {
    rune::color::hex(s).unwrap_or(Color::WHITE)
}

#[inline]
fn preview_enabled() -> bool {
    std::env::var_os("ANVIL_SPLASH_PREVIEW").is_some_and(|v| v == "1")
}

fn should_show(s: &App) -> bool {
    let env_ok = preview_enabled() || (!crate::headless() && s.fixture_run.stage.is_none());
    env_ok
        && !s.window.is_settings()
        && !s.settings_open()
        && !s.effective_reduced_motion_now()
}

fn should_abort(s: &App) -> bool {
    let env_ok = preview_enabled() || (!crate::headless() && s.fixture_run.stage.is_none());
    !env_ok || s.window.is_settings() || s.settings_open()
}

fn wake_for_elapsed(elapsed: f64, target: f64) -> Duration {
    let rem = (target - elapsed).max(0.0);
    STEP_INTERVAL.min(Duration::from_secs_f64(rem))
}

fn step(state: &mut State, event: Event) -> Effects<Effect> {
    match (*state, event) {
        (State::Booting, Event::Activate { show: false, .. }) => {
            *state = State::Revealed;
            Effects::none()
        }
        (State::Booting, Event::Activate { show: true, now, reduced_motion }) => {
            if reduced_motion {
                *state = State::Revealed;
                return Effects::none();
            }
            *state = State::Playing { started: now, app_ready: false };
            Effects::one(Effect::WakeAfter(STEP_INTERVAL))
        }
        (State::Booting, Event::RevealNow) => {
            *state = State::Revealed;
            Effects::none()
        }
        (State::Booting, Event::AppReady { now, reduced_motion }) => {
            if reduced_motion {
                *state = State::Revealed;
                return Effects::none();
            }
            *state = State::Playing { started: now, app_ready: true };
            Effects::one(Effect::WakeAfter(STEP_INTERVAL))
        }
        (State::Playing { .. } | State::Fading { .. }, Event::RevealNow) => {
            *state = State::Revealed;
            Effects::one(Effect::Repaint)
        }
        (State::Playing { started, .. }, Event::AppReady { reduced_motion, .. }) => {
            if reduced_motion {
                *state = State::Revealed;
                Effects::one(Effect::Repaint)
            } else {
                *state = State::Playing { started, app_ready: true };
                Effects::none()
            }
        }
        (State::Playing { started, app_ready }, Event::Tick { now, reduced_motion, onboarding_pending }) => {
            if reduced_motion {
                *state = State::Revealed;
                return Effects::one(Effect::Repaint);
            }
            let elapsed = (now - started).max(0.0);
            if elapsed >= HYDRATION_TIMEOUT_SECS {
                *state = State::Revealed;
                return Effects::one(Effect::Repaint);
            }
            let settled = app_ready || !onboarding_pending;
            if settled && elapsed >= FORGE_INTRO_SECS {
                *state = State::Fading { draw_started: started, started: now };
                return Effects::two(Effect::Repaint, Effect::WakeAfter(STEP_INTERVAL));
            }
            Effects::two(Effect::Repaint, Effect::WakeAfter(STEP_INTERVAL))
        }
        (State::Fading { started, .. }, Event::Tick { now, reduced_motion, .. }) => {
            let elapsed = (now - started).max(0.0);
            if reduced_motion || elapsed >= FADE_TIMEOUT_SECS {
                *state = State::Revealed;
                Effects::one(Effect::Repaint)
            } else {
                Effects::two(Effect::Repaint, Effect::WakeAfter(wake_for_elapsed(elapsed, FADE_TIMEOUT_SECS)))
            }
        }
        (State::Revealed, _)
        | (State::Booting, Event::Tick { .. })
        | (State::Playing { .. }, Event::Activate { .. })
        | (State::Fading { .. }, Event::Activate { .. } | Event::AppReady { .. }) => Effects::none(),
    }
}

/// Per-window splash state stored in `opencode_kernel::StateSlots` (zero `struct App` fields).
#[derive(Default)]
pub(crate) struct Splash {
    state: Cell<State>,
}

impl Splash {
    /// True once the boot splash has settled into [`State::Revealed`].
    #[inline]
    pub(crate) fn is_revealed(&self) -> bool {
        self.state.get() == State::Revealed
    }
}

pub(crate) static SPLASH: Slot<Splash> = Slot::new();

/// Arms the first animation wake right after Frame 1 presents (`launch::ready`).
pub(crate) fn on_ready(s: &mut App, tx: &mut Tx) {
    let Some(state) = s.kernel.slots.try_untracked(&SPLASH).map(|slot| slot.state.get()) else {
        return;
    };
    if matches!(state, State::Playing { .. } | State::Fading { .. }) {
        tx.wake_after(STEP_INTERVAL);
    }
}

fn apply_event(s: &mut App, event: Event, tx: &mut Tx) {
    let Some(current) = s.kernel.slots.try_untracked(&SPLASH).map(|slot| slot.state.get()) else {
        return;
    };
    if current == State::Revealed {
        return;
    }
    let mut state = current;
    let effects = step(&mut state, event);
    if let Some(slot) = s.kernel.slots.try_untracked(&SPLASH) {
        slot.state.set(state);
    }
    let mut armed = false;
    let mut repaint = false;
    for effect in effects {
        match effect {
            Effect::WakeAfter(dur) => {
                tx.wake_after(dur);
                armed = true;
            }
            Effect::Repaint => repaint = true,
        }
    }
    if repaint && !armed {
        tx.wake_after(Duration::ZERO);
    }
}

/// Marks background startup work as ready while letting active startup forge animation complete.
pub(crate) fn reveal_now(s: &mut App, tx: &mut Tx) {
    if should_abort(s) {
        apply_event(s, Event::RevealNow, tx);
        return;
    }
    apply_event(
        s,
        Event::AppReady { now: *s.clock, reduced_motion: s.effective_reduced_motion_now() },
        tx,
    );
}

/// Notifies the splash that first-launch onboarding settled into a usable workspace.
pub(crate) fn onboarding_settled(s: &mut App, tx: &mut Tx) {
    reveal_now(s, tx);
}

/// Per-frame poll advancing the blacksmith strike intro, safety timeout, and smooth fade-out.
pub(crate) fn poll(s: &mut App, now: f64, tx: &mut Tx) -> bool {
    let Some(current) = s.kernel.slots.try_untracked(&SPLASH).map(|slot| slot.state.get()) else {
        return false;
    };
    if current == State::Revealed {
        return false;
    }
    let reduced_motion = s.effective_reduced_motion_now();
    let event = match current {
        State::Booting => Event::Activate { show: should_show(s), now, reduced_motion },
        State::Playing { .. } | State::Fading { .. } if should_abort(s) => Event::RevealNow,
        State::Playing { .. } | State::Fading { .. } => Event::Tick {
            now,
            reduced_motion,
            onboarding_pending: crate::launch::onboarding::is_pending(),
        },
        State::Revealed => return false,
    };
    let mut state = current;
    let effects = step(&mut state, event);
    if let Some(slot) = s.kernel.slots.try_untracked(&SPLASH) {
        slot.state.set(state);
    }
    let mut changed = false;
    for effect in effects {
        match effect {
            Effect::WakeAfter(dur) => tx.wake_after(dur),
            Effect::Repaint => changed = true,
        }
    }
    changed
}

fn anvil_palette(dark: bool, impact: f32, ch: u8) -> Option<Color> {
    let col = match ch {
        b'h' => {
            if impact > 0.35 {
                if dark { hex("#fff0bd") } else { hex("#ffaa44") }
            } else if dark {
                hex("#eef2f8")
            } else {
                hex("#6d7482")
            }
        }
        b'l' => if dark { hex("#c2cad6") } else { hex("#525864") },
        b'm' => if dark { hex("#858f9f") } else { hex("#3c414b") },
        b'd' => if dark { hex("#555d6b") } else { hex("#282c34") },
        b's' => if dark { hex("#343943") } else { hex("#1d2027") },
        b'o' => if dark { hex("#22262e") } else { hex("#14161b") },
        _ => return None,
    };
    Some(col)
}

fn draw_anvil(mut shape: Shape, dark: bool, impact: f32) -> Shape {
    const ANVIL: [&str; 11] = [
        "......hhhhhhhhhhhhhhhhhh...",
        ".hhhhlllllllllllllllllll...",
        "llmmmmmmmmmmmmmmmmmmmmmmmo.",
        "..ddddmmmdmdmdmdmdmdmmmdd..",
        "......ooddddddddddddddso...",
        "........odddddsdssssdo.....",
        "........odddsdssssssdo.....",
        ".......oodddsssssssssso....",
        ".....ooolldddssssssssooo...",
        "....olllllddddssssssssooo..",
        "....ooooooooooooooooooooo..",
    ];
    for (ry, row_s) in ANVIL.iter().enumerate() {
        for (rx, ch) in row_s.bytes().enumerate() {
            if let Some(col) = anvil_palette(dark, impact, ch) {
                shape = shape.rect([ANVIL_OX + rx as f32, ANVIL_OY + ry as f32, 1.0, 1.0], col);
            }
        }
    }
    shape
}

fn draw_forged_code(mut shape: Shape, dark: bool, impact: f32, cycle_t: f32) -> Shape {
    const CODE_GLYPH: [&str; 5] = [
        "..c....c..c..",
        ".c.....c...c.",
        "c.....c.....c",
        ".c...c.....c.",
        "..c..c....c..",
    ];
    let pressed = if impact > 0.25 { 1.0 } else { 0.0 };
    let pulse = 0.78 + 0.22 * ((cycle_t * std::f32::consts::TAU).sin() * 0.5 + 0.5);
    let code_col = if impact > 0.45 {
        hex("#fff6d4")
    } else if impact > 0.12 {
        hex("#ffb65c")
    } else if dark {
        hex("#f09248").alpha(pulse)
    } else {
        hex("#c45518").alpha(pulse)
    };
    let code_dim = if dark { hex("#ff7733").alpha(0.42 + 0.45 * impact) } else { hex("#b54812").alpha(0.45) };

    // Thin heated workpiece billet underneath `< />` sitting along top face of anvil (`y = 20`)
    for x in 15..32 {
        let hot = (x % 2 == 0) || impact > 0.2;
        if hot {
            shape = shape.rect([x as f32, ANVIL_OY - 1.0, 1.0, 1.0], code_dim);
        }
    }
    for (ry, row_s) in CODE_GLYPH.iter().enumerate() {
        for (rx, ch) in row_s.bytes().enumerate() {
            if ch == b'c' {
                shape = shape.rect([16.0 + rx as f32, 15.0 + pressed + ry as f32, 1.0, 1.0], code_col);
            }
        }
    }
    shape
}

fn hammer_palette(dark: bool, ch: u8) -> Option<Color> {
    let col = match ch {
        b'h' => if dark { hex("#f2f5fa") } else { hex("#4f5563") },
        b'l' => if dark { hex("#c7cfdb") } else { hex("#393e49") },
        b'm' => if dark { hex("#8b94a5") } else { hex("#292d36") },
        b'd' => if dark { hex("#596170") } else { hex("#1d2027") },
        b'w' => if dark { hex("#b98456") } else { hex("#8c5c34") },
        b'b' => if dark { hex("#835634") } else { hex("#5f3b20") },
        _ => return None,
    };
    Some(col)
}

#[derive(Clone, Copy)]
enum HammerPose {
    Windup,
    Downswing,
    Impact,
    Rebound,
}

fn draw_hammer(mut shape: Shape, pose: HammerPose, dark: bool) -> Shape {
    const WINDUP: (&[&str], f32, f32) = (
        &[
            "..hhhhhl.....",
            ".hllllllm....",
            ".lmmmmmmbww..",
            "..mdddddbbwb.",
            "..........wbw",
            "...........wb",
            "............w",
            "............b",
        ],
        25.0,
        3.0,
    );
    const DOWNSWING: (&[&str], f32, f32) = (
        &[
            "..hhhhhl......",
            ".hllllllm.....",
            ".lmmmmmmbww...",
            "..ddddddbbww..",
            "..........bbw.",
            "...........bbw",
        ],
        22.0,
        7.0,
    );
    const IMPACT: (&[&str], f32, f32) = (
        &[
            ".hhhhhl............",
            "hllllllm...........",
            "lmmmmmmbwwwwwwwwwww",
            "ddddddddbbbbbbbbbbb",
            ".dddddd............",
        ],
        19.0,
        10.0,
    );
    const REBOUND: (&[&str], f32, f32) = (
        &[
            ".hhhhhl.........",
            "hllllllm........",
            "lmmmmmmbwww.....",
            "ddddddddbbbwwwww",
            "............bbbb",
        ],
        20.0,
        7.0,
    );

    let (rows, ox, oy) = match pose {
        HammerPose::Windup => WINDUP,
        HammerPose::Downswing => DOWNSWING,
        HammerPose::Impact => IMPACT,
        HammerPose::Rebound => REBOUND,
    };
    for (ry, row_s) in rows.iter().enumerate() {
        for (rx, ch) in row_s.bytes().enumerate() {
            if let Some(col) = hammer_palette(dark, ch) {
                shape = shape.rect([ox + rx as f32, oy + ry as f32, 1.0, 1.0], col);
            }
        }
    }
    // Crisp retro motion smear pixels when swinging fast downward
    if matches!(pose, HammerPose::Downswing) {
        let trail = if dark { hex("#c2cad6").alpha(0.32) } else { hex("#393e49").alpha(0.30) };
        for (tx, ty) in [(27.0, 3.0), (29.0, 4.0), (31.0, 5.0)] {
            shape = shape.rect([tx, ty, 1.0, 1.0], trail);
        }
    }
    shape
}

fn draw_sparks(mut shape: Shape, after_hit: f32, dark: bool) -> Shape {
    if after_hit < 0.0 || after_hit > 0.58 {
        return shape;
    }
    let p = (after_hit / 0.58).clamp(0.0, 1.0);
    let fade = (1.0 - p * 0.88).clamp(0.0, 1.0);

    // Impact core flash right at contact point (`y = 15..20`) during first ~110 ms
    if after_hit < 0.11 {
        let flash = (1.0 - after_hit / 0.11).clamp(0.0, 1.0);
        let core = hex("#fff9db").alpha(flash);
        for (fx, fy) in [(13.0, 19.0), (14.0, 20.0), (30.0, 20.0), (32.0, 19.0), (18.0, 15.0), (26.0, 15.0)] {
            shape = shape.rect([fx, fy, 1.0, 1.0], core);
        }
    }

    // Wide radial forge sparks (start_x, start_y, vx, vy, tint)
    let sparks: [(f32, f32, f32, f32, &str); 14] = [
        (17.0, 17.0, -13.0, -12.0, "#fff4c2"),
        (15.0, 18.0, -15.5, -6.5, "#ffc857"),
        (18.0, 16.0, -8.0, -15.5, "#ffe48f"),
        (14.0, 19.0, -10.5, 2.5, "#ff8b38"),
        (26.0, 16.0, 12.0, -12.5, "#fff4c2"),
        (28.0, 18.0, 15.5, -5.5, "#ffb648"),
        (25.0, 15.0, 7.0, -16.0, "#ffe48f"),
        (29.0, 19.0, 11.0, 2.0, "#ff7733"),
        (21.0, 15.0, -3.5, -17.0, "#fff8dc"),
        (23.0, 15.0, 3.5, -15.0, "#ffd166"),
        (12.0, 20.0, -13.0, -1.5, "#e86a28"),
        (31.0, 20.0, 13.5, -2.0, "#e86a28"),
        (19.0, 16.0, -11.5, -9.0, "#fff4c2"),
        (24.0, 16.0, 10.5, -9.5, "#ffd166"),
    ];
    for (idx, (sx0, sy0, vx, vy, hex_col)) in sparks.into_iter().enumerate() {
        let flicker = if p > 0.50 && ((idx + (p * 18.0) as usize) % 2 == 1) { 0.35 } else { 1.0 };
        let col = if dark { hex(hex_col) } else { hex("#c75314") }.alpha(fade * flicker);
        let gravity = 15.0 * p * p;
        let sx = (sx0 + vx * p).round();
        let sy = (sy0 + vy * p + gravity).round();
        if (0.0..GRID_W).contains(&sx) && (0.0..GRID_H).contains(&sy) {
            shape = shape.rect([sx, sy, 1.0, 1.0], col);
        }
    }
    shape
}

fn forge_shape(elapsed: f64, dark: bool) -> Shape {
    let e = elapsed.max(0.0) as f32;
    let cycle_t = (e % STRIKE_CYCLE_SECS as f32) / STRIKE_CYCLE_SECS as f32;
    let strike_at = 0.52_f32;
    let after_hit = if cycle_t >= strike_at {
        (cycle_t - strike_at) * STRIKE_CYCLE_SECS as f32
    } else if e >= STRIKE_CYCLE_SECS as f32 * 0.52 {
        (cycle_t + 1.0 - strike_at) * STRIKE_CYCLE_SECS as f32
    } else {
        -1.0
    };
    let impact = if (0.0..=0.22).contains(&after_hit) {
        1.0 - (after_hit / 0.22)
    } else {
        0.0
    };
    let pose = if cycle_t < 0.35 {
        HammerPose::Windup
    } else if cycle_t < 0.52 {
        HammerPose::Downswing
    } else if cycle_t < 0.68 {
        HammerPose::Impact
    } else {
        HammerPose::Rebound
    };

    let mut shape = Shape::new().view_box(GRID_W, GRID_H);
    shape = draw_anvil(shape, dark, impact);
    shape = draw_forged_code(shape, dark, impact, cycle_t);
    shape = draw_hammer(shape, pose, dark);
    shape = draw_sparks(shape, after_hit, dark);
    shape
}

fn centered_stage_rect(cx: &Cx<App>, safe: [f32; 4]) -> [f32; 4] {
    let (raw_w, raw_h) = cx.window_size();
    let win_w = (if raw_w > 0.0 { raw_w } else { 1280.0 } - safe[1] - safe[3]).max(0.0);
    let win_h = (if raw_h > 0.0 { raw_h } else { 800.0 } - safe[0] - safe[2]).max(0.0);
    // Crisp integer pixel block scale (`5×5` on standard desktop windows).
    let scale = (win_h / 160.0).min(win_w / 240.0).floor().clamp(3.0, 6.0);
    let w = (GRID_W * scale).round();
    let h = (GRID_H * scale).round();
    let x = ((win_w - w) * 0.5).round();
    let y = ((win_h - h) * 0.5).round();
    [x, y, w, h]
}

/// Renders the full-window Anvil Code forging startup splash while active (`Playing` or `Fading`).
pub(super) fn view(s: &App, p: &Pal, cx: &Cx<App>, safe: [f32; 4], reduced_motion: bool) -> Option<El> {
    let slot = s.kernel.slots.try_untracked(&SPLASH)?;
    let now = *s.clock;
    let mut state = slot.state.get();
    if state == State::Booting {
        for _ in step(&mut state, Event::Activate { show: should_show(s), now, reduced_motion }) {}
        slot.state.set(state);
    }
    let (draw_started, opacity, fading) = match state {
        State::Booting | State::Revealed => return None,
        State::Playing { started, .. } => {
            if should_abort(s) || reduced_motion {
                for _ in step(&mut state, Event::RevealNow) {}
                slot.state.set(state);
                return None;
            }
            (started, 1.0, false)
        }
        State::Fading { draw_started, started } => {
            if should_abort(s) || reduced_motion {
                for _ in step(&mut state, Event::RevealNow) {}
                slot.state.set(state);
                return None;
            }
            let t = ((now - started).max(0.0) / FADE_DURATION_SECS).clamp(0.0, 1.0) as f32;
            let opacity = (1.0 - Easing::EASE_OUT.eval(t)).clamp(0.0, 1.0);
            (draw_started, opacity, true)
        }
    };

    let c = super::chrome();
    let [sx, sy, sw, sh] = centered_stage_rect(cx, safe);
    let dark = (p.bg_base.r * 0.299 + p.bg_base.g * 0.587 + p.bg_base.b * 0.114) < 0.5;
    let elapsed = (now - draw_started).max(0.0);

    let mark = (sw > 0.0 && sh > 0.0).then(|| {
        canvas(forge_shape(elapsed, dark))
            .key("anvil-splash-forge")
            .absolute(sx, sy)
            .size(sw, sh)
            .dir(Direction::Ltr)
            .unmirrored()
    });

    let mut overlay = el()
        .key("first-launch-splash")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .paint_order(100)
        .fill(p.bg_base)
        .opacity(opacity)
        .opacity_motion(Anim::INSTANT)
        .transition(Transition::none())
        .a11y_hidden()
        .children((!fading).then(|| {
            el().key("first-launch-splash-drag")
                .pin(Some(0.0), Some(0.0), Some(c.caption_w), None)
                .h(c.top())
                .window_drag()
                .unmirrored()
        }))
        .children(mark);
    if fading {
        overlay = overlay.inert();
    }
    Some(overlay)
}
