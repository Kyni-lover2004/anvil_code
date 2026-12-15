//! Minimalist Alow-style right-edge horizontal tick rail for jumping between user prompts.

use opencode_feature_history::message_nav::{Cursor, Seek, jump_to, prompt_ids};
use opencode_kit::model::Message;
use rune::Tracked;
use session_view::timeline::RowContent;

use crate::message_nav::MESSAGE_NAV;

use super::*;

const MAX_TICKS: usize = 24;

/// Resolves the currently active user prompt index (`0..prompts.len()`) in session `sid`.
fn active_prompt_index(s: &App, sid: &str, prompts: &[String]) -> usize {
    if prompts.is_empty() {
        return 0;
    }
    let nav = s.kernel.slots.untracked(&MESSAGE_NAV);
    if let Cursor::Selected { session, prompt, seek, .. } = &nav.cursor {
        if session == sid && !matches!(seek, Seek::Stale) && !s.timeline_fx.ends.at_end(sid) {
            if let Some(pos) = prompts.iter().position(|id| *id == *prompt) {
                return pos;
            }
        }
    }
    let ends = Tracked::untracked(&s.timeline_fx.ends);
    if ends.at_end(sid) {
        return prompts.len() - 1;
    }
    if let Some((first_key, _)) = ends.recall.place(sid) {
        if let Some(t) = Tracked::untracked(&s.transcripts).get(sid) {
            let rows = session_view::timeline::rows(s, t);
            let mut active_id: Option<&str> = None;
            let mut found = false;
            for r in rows.iter() {
                match &r.content {
                    RowContent::User { message, .. } => {
                        if let Some(Message::User { id, .. }) = t.messages.get(*message) {
                            active_id = Some(id.as_str());
                        }
                    }
                    RowContent::UserImages { id, .. } => {
                        active_id = Some(id.as_str());
                    }
                    _ => {}
                }
                if r.key == first_key {
                    found = true;
                    break;
                }
            }
            if found {
                if let Some(id) = active_id {
                    if let Some(pos) = prompts.iter().position(|p| p == id) {
                        return pos;
                    }
                }
            }
        }
    }
    prompts.len() - 1
}

/// First line preview (up to 48 chars) of prompt `id` for hover tooltips.
fn prompt_preview(s: &App, sid: &str, id: &str) -> Option<String> {
    let t = Tracked::untracked(&s.transcripts).get(sid)?;
    t.messages.iter().find_map(|m| match m {
        Message::User { id: mid, text } if mid == id => {
            let line = text.with_str(|raw| {
                raw.lines()
                    .find(|l| !l.trim().is_empty())
                    .unwrap_or("")
                    .trim()
                    .chars()
                    .take(48)
                    .collect::<String>()
            });
            (!line.is_empty()).then_some(line)
        }
        _ => None,
    })
}

/// Maps `total` prompts into at most [`MAX_TICKS`] indices while keeping first, last, and `active`.
fn sampled_indices(total: usize, active: usize) -> Vec<usize> {
    if total <= MAX_TICKS {
        return (0..total).collect();
    }
    let mut out = Vec::with_capacity(MAX_TICKS);
    for slot in 0..MAX_TICKS {
        let idx = slot * (total - 1) / (MAX_TICKS - 1);
        if out.last().copied() != Some(idx) {
            out.push(idx);
        }
    }
    if !out.contains(&active) {
        if let Some(nearest) = out.iter_mut().min_by_key(|v| (**v).abs_diff(active)) {
            *nearest = active;
        }
    }
    out
}

/// Renders the vertical tick rail along the right edge of the session timeline.
pub(super) fn view(s: &App, p: &Pal, shown: &str) -> Option<El> {
    if s.narrow() {
        return None;
    }
    let prompts = prompt_ids(s, shown);
    if prompts.is_empty() {
        return None;
    }
    let active = active_prompt_index(s, shown, &prompts);
    let indices = sampled_indices(prompts.len(), active);
    let muted_tick = if p.dark {
        rune::color::hex("#424242").unwrap_or(p.icon_faint)
    } else {
        p.icon_faint
    };
    let hover_tick = if p.dark {
        rune::color::hex("#787878").unwrap_or(p.muted)
    } else {
        p.muted
    };
    let active_tick = if p.dark {
        rune::color::hex("#b8b8b8").unwrap_or(p.text)
    } else {
        p.text
    };

    let ticks = indices.into_iter().map(|idx| {
        let is_active = idx == active;
        let sid = shown.to_owned();
        let pid = prompts[idx].clone();
        let bar_w = if is_active { 16.0 } else { 10.0 };
        let bar_color = if is_active { active_tick } else { muted_tick };
        let mut bar = el()
            .key(format!("tick-bar-{idx}"))
            .w(bar_w)
            .h(2.0)
            .radius(1.0)
            .fill(bar_color);
        if !is_active {
            bar = bar.group_fill(hover_tick);
        }
        let mut hit = row()
            .key(format!("tick-{idx}"))
            .role("button")
            .label(format!("Prompt {}", idx + 1))
            .w(22.0)
            .h(12.0)
            .justify_end()
            .center_y()
            .hover_group()
            .hover_motion(INSTANT, INSTANT)
            .focus_inset(p)
            .child(bar)
            .on_press(move |s: &mut App, tx: &mut Tx| {
                tx.instant();
                jump_to(s, &sid, &pid, tx);
            });
        if let Some(tip) = prompt_preview(s, shown, &prompts[idx]) {
            hit = hit.help(tip);
        }
        hit
    });

    let top_inset = session_view::style::HEADER_H + 18.0;
    Some(
        col()
            .key("timeline-tick-rail")
            .pin(None, Some(top_inset), Some(10.0), Some(18.0))
            .w(22.0)
            .justify_center()
            .paint_order(1)
            .child(col().key("tick-rail-stack").w(22.0).gap(2.0).children(ticks)),
    )
}
