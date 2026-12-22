//! Temporary pose over the live activity. Drag offsets are relative to pointer down.
use super::{App, El, MEADOW, MEADOW_H, Shape, Tx, el, hex};
use rune::{Drag, Phase};

const GROUND: f32 = MEADOW_H - 17.0;
const GRAVITY: f32 = 780.0;

#[derive(Clone, Copy, Default)]
pub(super) enum Play {
    #[default]
    Idle,
    Held {
        origin: (f32, f32),
        motion: Motion,
    },
    Falling {
        motion: Motion,
        impact: f32,
    },
}

#[derive(Clone, Copy, Default)]
pub(super) struct Motion {
    x: f32,
    y: f32,
    vx: f32,
    vy: f32,
    shake: f32,
    time: f64,
}

fn bound(x: f32, width: f32) -> f32 {
    x.clamp(4.0, (width - 28.0).max(4.0))
}

impl Play {
    pub(super) fn active(self) -> bool {
        !matches!(self, Self::Idle)
    }

    pub(super) fn expire(self, now: f64, reduced: bool) -> Self {
        if let Self::Falling { motion, impact } = self {
            if reduced || now - motion.time >= f64::from(impact + 1.05) {
                return Self::Idle;
            }
        }
        self
    }

    fn drag(self, d: &Drag, now: f64, start: (f32, f32), width: f32, reduced: bool) -> Self {
        if d.phase == Phase::Down {
            let origin = (start.0, (start.1 - 7.0).max(4.0));
            return Self::Held {
                origin,
                motion: Motion {
                    x: origin.0,
                    y: origin.1,
                    time: now,
                    ..Motion::default()
                },
            };
        }
        let Self::Held { origin, mut motion } = self else {
            return self;
        };
        let dt = (now - motion.time).max(0.008) as f32;
        let x = bound(origin.0 + d.dx, width);
        let y = (origin.1 + d.dy).clamp(4.0, GROUND);
        if d.phase == Phase::Move {
            motion.vx = ((x - motion.x) / dt).clamp(-750.0, 750.0);
            motion.vy = ((y - motion.y) / dt).clamp(-750.0, 750.0);
            motion.shake = (motion.shake * (-4.0 * dt).exp()
                + motion.vx.hypot(motion.vy) * dt / 85.0)
                .min(1.0);
            motion.x = x;
            motion.y = y;
            motion.time = now;
            return Self::Held { origin, motion };
        }
        if reduced || d.cancelled() {
            return Self::Idle;
        }
        let momentum = 0.28 * (-12.0 * dt).exp();
        motion.vx *= momentum;
        motion.vy = (motion.vy * momentum).max(-(2.0 * GRAVITY * (motion.y - 4.0)).sqrt());
        motion.shake *= (-4.0 * dt).exp();
        motion.time = now;
        let impact = ((motion.vy.powi(2) + 2.0 * GRAVITY * (GROUND - motion.y)).sqrt() - motion.vy)
            / GRAVITY;
        Self::Falling { motion, impact }
    }

    pub(super) fn pose(self, now: f64, home: f32, width: f32, reduced: bool) -> Option<Pose> {
        match self {
            Self::Idle => None,
            Self::Held { motion: m, .. } => {
                let t = (now - m.time) as f32;
                let sway = if reduced {
                    0.0
                } else {
                    (-m.vx / 320.0 + m.shake * (t * 37.0).sin() * 2.5) * (-6.0 * t).exp()
                };
                Some(Pose {
                    x: bound(m.x, width),
                    y: m.y,
                    tilt: sway,
                    squash: 0.0,
                    stars: None,
                })
            }
            Self::Falling { motion: m, impact } => {
                let elapsed = (now - m.time).max(0.0) as f32;
                let t = elapsed.min(impact);
                let x = bound(m.x + m.vx * t * (1.0 - 0.5 * t), width);
                let age = elapsed - impact;
                if age < 0.0 {
                    return Some(Pose {
                        x,
                        y: m.y + m.vy * t + 0.5 * GRAVITY * t * t,
                        tilt: -m.vx / 105.0,
                        squash: 0.0,
                        stars: None,
                    });
                }
                let bounce = ((age - 0.06) / 0.19).clamp(0.0, 1.0);
                let shake = ((age - 0.18) / 0.55).clamp(0.0, 1.0);
                let back = ((age - 0.73) / 0.32).clamp(0.0, 1.0);
                Some(Pose {
                    x: x + (home - x) * back * back * (3.0 - 2.0 * back),
                    y: GROUND
                        - 4.0 * bounce * (1.0 - bounce) * (2.0 + 3.0 * m.shake)
                        - (back * 12.56637).sin().abs() * 2.0,
                    tilt: (shake * 16.0).sin() * (1.0 - shake) * (3.0 + 2.0 * m.shake),
                    squash: 3.0 * (1.0 - age / 0.11).max(0.0),
                    stars: (age < 0.65).then_some(age),
                })
            }
        }
    }
}

pub(super) fn handle(x: f32, y: f32) -> El {
    el().key("meadow-crab")
        .absolute(x - 4.0, y - 4.0)
        .size(32.0, 21.0)
        .on_drag(move |s: &mut App, d: &mut Drag, tx: &mut Tx| {
            let slot = s.kernel.slots.untracked(&MEADOW);
            let now = slot.now_seen.get().max(*s.clock);
            slot.play.set(slot.play.get().drag(
                d,
                now,
                (x, y),
                slot.width.get(),
                s.effective_reduced_motion_now(),
            ));
            tx.invalidate_region(slot.region.token());
            tx.instant();
        })
}

pub(super) struct Pose {
    pub x: f32,
    pub y: f32,
    tilt: f32,
    squash: f32,
    stars: Option<f32>,
}

impl Pose {
    pub(super) fn draw(&self, mut shape: Shape) -> Shape {
        let coral = hex("#da7758");
        let x = self.x.round();
        let y = self.y.round();
        let lean = self.tilt.round();
        let top = y + self.squash.round();
        let shadow = 8.0 + (GROUND - y) * 0.12;
        shape = shape.rect(
            [x + shadow / 2.0, GROUND + 12.0, 24.0 - shadow, 2.0],
            hex("#17151e").alpha(0.32),
        );
        for foot in [4.0, 8.0, 14.0, 18.0] {
            shape = shape.rect([x + foot, y + 8.0, 2.0, 5.0], coral);
        }
        // Tilt the head and claws while keeping the feet planted.
        for i in 0..8 {
            let dy = (lean * (i as f32 - 3.5) / 7.0).round();
            shape = shape.rect(
                [
                    x + 4.0 + lean + i as f32 * 2.0,
                    top + dy,
                    2.0,
                    y + 10.0 - top - dy,
                ],
                coral,
            );
        }
        for side in [-1.0, 1.0] {
            let dy = (lean * side * 0.5).round();
            shape = shape.rect(
                [x + 10.0 + side * 10.0 + lean, top + 4.0 + dy, 4.0, 2.0],
                coral,
            );
            let blink = self.squash > 0.0 || lean.abs() > 2.0;
            shape = shape.rect(
                [
                    x + 11.0 + side * 5.0 + lean,
                    top + 2.0 + dy,
                    2.0,
                    if blink { 1.0 } else { 4.0 },
                ],
                hex("#24191c"),
            );
        }
        if let Some(age) = self.stars {
            for i in 0..3 {
                let a = age * 10.0 + i as f32 * 2.0944;
                let sx = x + 12.0 + (10.0 * a.cos()).round();
                let sy = y - 7.0 + (3.0 * a.sin()).round();
                let gold = hex("#f5ba56").alpha((1.0 - age / 0.65).sqrt());
                shape = shape
                    .rect([sx - 2.0, sy, 5.0, 1.0], gold)
                    .rect([sx, sy - 2.0, 1.0, 5.0], gold);
            }
        }
        shape
    }
}
