//! Context-linked mascot activity classification and deterministic state machine.

use opencode_kit::model::{Message, Part, Pending, ToolStatus};
use rune::{Easing, Tracked};

use super::*;

pub(super) const ENTER_SECS: f64 = 0.40;
pub(super) const CELEBRATE_SECS: f64 = 2.6;
pub(super) const ERROR_SECS: f64 = 1.8;
pub(super) const LEAVE_SECS: f64 = 0.35;
pub(super) const GLIDE_SECS: f64 = 0.28;

/// Live semantic activity of the active session, driving Clawd's animation without randomness.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum CrabActivity {
    #[default]
    Idle,
    UserTyping,
    Thinking,
    Reading,
    Searching,
    Forging,
    RunningShell,
    Subagents(usize),
    Compacting,
    WaitingUser,
}

impl CrabActivity {
    pub(super) fn is_work(self) -> bool {
        !matches!(self, Self::Idle | Self::UserTyping | Self::WaitingUser)
    }

    pub(super) fn badge_label(self) -> Option<&'static str> {
        match self {
            Self::WaitingUser => Some("?"),
            Self::Forging => Some("forge"),
            Self::RunningShell => Some("shell"),
            Self::Reading => Some("read"),
            Self::Searching => Some("scan"),
            Self::Thinking => Some("think"),
            Self::Compacting => Some("compact"),
            Self::Subagents(n) if n > 1 => Some("agents"),
            Self::Subagents(_) => Some("agent"),
            Self::Idle | Self::UserTyping => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) enum CrabState {
    #[default]
    Hidden,
    Peeking { since: f64 },
    Entering { started: f64 },
    Active {
        activity: CrabActivity,
        since: f64,
        from_x: f32,
        switched_at: f64,
    },
    Celebrating { started: f64, at_x: f32 },
    Errored { started: f64, at_x: f32 },
    Leaving { started: f64, from_x: f32 },
}

pub(super) struct SyncInput {
    pub now: f64,
    pub activity: CrabActivity,
    pub had_work: bool,
    pub errored: bool,
    pub width: f32,
    pub reduced_motion: bool,
}

pub(super) enum CrabEffect {
    NeedActiveTick,
    ClearWorkFlag,
}

#[inline]
fn active_sid(s: &App) -> Option<&str> {
    let _paused = rune::tracked::Paused::new();
    match Tracked::untracked(&s.route) {
        crate::Route::Session { id, .. } => Some(s.displayed_session(id).unwrap_or(id.as_str())),
        _ => None,
    }
}

pub(super) fn is_busy(s: &App) -> bool {
    !Tracked::untracked(&s.running).is_empty()
        || !Tracked::untracked(&s.queue.starts).is_empty()
        || Tracked::untracked(&s.inboxes).values().any(crate::stop::resuming)
}

pub(super) fn has_pending_attention(s: &App, busy: bool) -> bool {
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

fn classify_tool_name(raw: &str, sub_count: usize) -> CrabActivity {
    let lower = raw.trim().to_ascii_lowercase();
    let leaf = lower.rsplit('.').next().unwrap_or(lower.as_str());
    if matches!(leaf, "read" | "list" | "ls" | "view" | "open_file" | "todoread" | "file_read") {
        CrabActivity::Reading
    } else if matches!(leaf, "shell" | "bash" | "terminal" | "execute" | "execute_command" | "open_terminal") {
        CrabActivity::RunningShell
    } else if matches!(leaf, "grep" | "glob" | "find" | "search" | "websearch" | "webfetch" | "session_search")
        || leaf.starts_with("browser_")
        || leaf.starts_with("computer_")
    {
        CrabActivity::Searching
    } else if matches!(leaf, "subagent" | "task" | "agent") {
        CrabActivity::Subagents(sub_count.clamp(1, 3))
    } else {
        // edit, write, patch, apply_patch, codemode, build/code MCP tools forge on the anvil
        CrabActivity::Forging
    }
}

pub(super) fn detect_activity(s: &App) -> (CrabActivity, bool, bool) {
    let _paused = rune::tracked::Paused::new();
    let busy = is_busy(s);
    if has_pending_attention(s, busy) {
        return (CrabActivity::WaitingUser, true, false);
    }

    let sid = active_sid(s);
    let sub_count = sid.map_or(0, |id| s.running_subagents(id).len());
    let mut last_errored = false;

    if let Some(id) = sid
        && let Some(t) = Tracked::untracked(&s.transcripts).get(id)
    {
        if let Some(last_msg) = t.messages.iter().rev().find(|m| !matches!(m, Message::Notice(_))) {
            match last_msg {
                Message::Assistant(a) => last_errored = a.has_error(),
                Message::Note { failed, .. } => last_errored = *failed,
                _ => {}
            }
        }
        if !busy && Tracked::untracked(&s.stops).has(id) {
            last_errored = true;
        }
        if busy {
            for msg in t.messages.iter().rev().take(2) {
                match msg {
                    Message::Compaction(_) => return (CrabActivity::Compacting, false, false),
                    Message::Note { .. } => return (CrabActivity::RunningShell, false, false),
                    Message::Assistant(a) => {
                        if let Some(Part::Tool(tp)) = a.parts.iter().rev().find(|p| {
                            matches!(p, Part::Tool(t) if matches!(t.status, ToolStatus::Running | ToolStatus::Pending))
                        }) {
                            return (classify_tool_name(tp.name.as_str(), sub_count), false, false);
                        }
                        if a.parts.iter().rev().any(|p| {
                            matches!(p, Part::Reasoning { completed, .. } if completed.is_none())
                        }) {
                            return (CrabActivity::Thinking, false, false);
                        }
                    }
                    _ => {}
                }
            }
            if sub_count > 0 {
                return (CrabActivity::Subagents(sub_count.min(3)), false, false);
            }
            return (CrabActivity::Thinking, false, false);
        }
    }

    if busy {
        return if sub_count > 0 {
            (CrabActivity::Subagents(sub_count.min(3)), false, false)
        } else {
            (CrabActivity::Thinking, false, false)
        };
    }

    let typing = !Tracked::untracked(&s.composer).text.trim().is_empty();
    if typing {
        return (CrabActivity::UserTyping, false, last_errored);
    }
    (CrabActivity::Idle, false, last_errored)
}

pub(super) fn prop_x(width: f32) -> f32 {
    (width * 0.62).clamp(64.0, (width - 44.0).max(64.0))
}

pub(super) fn target_x_for(activity: CrabActivity, width: f32, t: f32) -> f32 {
    let px = prop_x(width);
    match activity {
        CrabActivity::UserTyping => 14.0,
        CrabActivity::WaitingUser => (width * 0.45 - 12.0).max(24.0),
        CrabActivity::Forging | CrabActivity::RunningShell => (px - 26.0).max(16.0),
        CrabActivity::Thinking | CrabActivity::Compacting => (width * 0.44 - 12.0).max(24.0),
        CrabActivity::Subagents(_) => (width * 0.46 - 12.0).max(24.0),
        CrabActivity::Reading => {
            let span = (width * 0.16).max(16.0);
            ((width * 0.40 - 12.0) + (t * 0.9).sin() * span * 0.5).clamp(18.0, (width - 42.0).max(24.0))
        }
        CrabActivity::Searching => {
            let span = (width * 0.24).max(24.0);
            ((width * 0.46 - 12.0) + (t * 1.4).sin() * span * 0.55).clamp(16.0, (width - 42.0).max(24.0))
        }
        CrabActivity::Idle => 14.0,
    }
}

pub(super) fn crab_x(state: CrabState, now: f64, width: f32, base_t: f32) -> f32 {
    let rest = target_x_for(CrabActivity::Idle, width, base_t); // Rest on the grass where the pointer can still reach us.
    match state {
        CrabState::Hidden => rest,
        CrabState::Peeking { .. } => target_x_for(CrabActivity::UserTyping, width, base_t),
        CrabState::Entering { started } => {
            let t = ((now - started) / ENTER_SECS).clamp(0.0, 1.0) as f32;
            let dest = (width * 0.36 - 12.0).max(24.0);
            rest + (dest - rest) * Easing::EASE_OUT.eval(t)
        }
        CrabState::Active { activity, from_x, switched_at, .. } => {
            let dest = target_x_for(activity, width, base_t);
            let k = ((now - switched_at) / GLIDE_SECS).clamp(0.0, 1.0) as f32;
            from_x + (dest - from_x) * Easing::EASE_OUT.eval(k)
        }
        CrabState::Celebrating { at_x, .. } | CrabState::Errored { at_x, .. } => at_x,
        CrabState::Leaving { started, from_x } => {
            let t = ((now - started) / LEAVE_SECS).clamp(0.0, 1.0) as f32;
            from_x + (rest - from_x) * Easing::EASE_IN.eval(t)
        }
    }
}

pub(super) fn step_crab(state: &mut CrabState, input: SyncInput, base_t: f32) -> Option<CrabEffect> {
    let SyncInput { now, activity, had_work, errored, width, reduced_motion } = input;
    if reduced_motion {
        *state = match activity {
            CrabActivity::Idle => CrabState::Hidden,
            CrabActivity::UserTyping => CrabState::Peeking { since: now },
            other => CrabState::Active { activity: other, since: now, from_x: target_x_for(other, width, 0.0), switched_at: now },
        };
        return if activity == CrabActivity::Idle || activity == CrabActivity::UserTyping {
            Some(CrabEffect::ClearWorkFlag)
        } else {
            None
        };
    }

    if activity != CrabActivity::Idle && activity != CrabActivity::UserTyping {
        match *state {
            CrabState::Hidden | CrabState::Leaving { .. } | CrabState::Peeking { .. } => {
                *state = CrabState::Entering { started: now };
            }
            CrabState::Entering { started } if now - started >= ENTER_SECS => {
                let x = crab_x(*state, now, width, base_t);
                *state = CrabState::Active { activity, since: now, from_x: x, switched_at: now };
            }
            CrabState::Active { activity: cur, since, .. } if cur != activity => {
                let x = crab_x(*state, now, width, base_t);
                let next_since = if cur == CrabActivity::WaitingUser || activity == CrabActivity::WaitingUser { now } else { since };
                *state = CrabState::Active { activity, since: next_since, from_x: x, switched_at: now };
            }
            CrabState::Celebrating { .. } | CrabState::Errored { .. } => {
                let x = crab_x(*state, now, width, base_t);
                *state = CrabState::Active { activity, since: now, from_x: x, switched_at: now };
            }
            CrabState::Entering { .. } | CrabState::Active { .. } => {}
        }
        return Some(CrabEffect::NeedActiveTick);
    }

    if activity == CrabActivity::UserTyping && !had_work {
        match *state {
            CrabState::Hidden => *state = CrabState::Peeking { since: now },
            CrabState::Peeking { .. } => {}
            CrabState::Leaving { .. } => *state = CrabState::Peeking { since: now },
            _ => {}
        }
        return if matches!(*state, CrabState::Peeking { .. }) { None } else { Some(CrabEffect::NeedActiveTick) };
    }

    // Idle or post-work completion
    match *state {
        CrabState::Entering { .. } | CrabState::Active { .. } => {
            let was_waiting = matches!(*state, CrabState::Active { activity: CrabActivity::WaitingUser, .. });
            let x = crab_x(*state, now, width, base_t).clamp(16.0, (width - 42.0).max(24.0));
            if had_work && !was_waiting {
                *state = if errored {
                    CrabState::Errored { started: now, at_x: x }
                } else {
                    CrabState::Celebrating { started: now, at_x: x }
                };
                Some(CrabEffect::ClearWorkFlag)
            } else {
                *state = CrabState::Leaving { started: now, from_x: x };
                Some(CrabEffect::ClearWorkFlag)
            }
        }
        CrabState::Peeking { .. } => {
            let x = crab_x(*state, now, width, base_t);
            *state = CrabState::Leaving { started: now, from_x: x };
            Some(CrabEffect::NeedActiveTick)
        }
        CrabState::Celebrating { started, at_x } if now - started >= CELEBRATE_SECS => {
            *state = CrabState::Leaving { started: now, from_x: at_x };
            Some(CrabEffect::NeedActiveTick)
        }
        CrabState::Errored { started, at_x } if now - started >= ERROR_SECS => {
            *state = CrabState::Leaving { started: now, from_x: at_x };
            Some(CrabEffect::NeedActiveTick)
        }
        CrabState::Celebrating { .. } | CrabState::Errored { .. } => Some(CrabEffect::NeedActiveTick),
        CrabState::Leaving { started, .. } if now - started >= LEAVE_SECS => {
            *state = CrabState::Hidden;
            None
        }
        CrabState::Leaving { .. } => Some(CrabEffect::NeedActiveTick),
        CrabState::Hidden => None,
    }
}
