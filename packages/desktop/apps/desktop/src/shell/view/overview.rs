//! Alow-style Task Overview side panel (`Обзор задачи`) showing session status, workspace
//! path/branch, context usage dot-matrix chart with Compaction action, and session file diffs.

use std::hash::{DefaultHasher, Hash, Hasher};

use opencode_kit::model::{Message, Pending};
use rune::{Color, Shape, TextStyle, Tracked, canvas};
use rune_kit::diff::FileStatus;
use rune_theme_opencode::icons as ic;

use super::*;
use crate::shell::view::header::plugins::with_colon_key;

fn hex(s: &str, fallback: Color) -> Color {
    rune::color::hex(s).unwrap_or(fallback)
}

pub(crate) fn is_forced(s: &App) -> bool {
    s.kernel
        .slots
        .try_untracked(&crate::view::sidebar::meadow::MEADOW)
        .is_some_and(|m| m.overview_open.get())
}

pub(crate) fn set_forced(s: &App, open: bool) {
    if let Some(m) = s.kernel.slots.try_untracked(&crate::view::sidebar::meadow::MEADOW) {
        m.overview_open.set(open);
    }
}

pub(crate) fn stamp(s: &App) -> u64 {
    let Some(sid) = s.active_session_id() else { return 0 };
    let mut h = DefaultHasher::new();
    (
        sid,
        is_forced(s),
        Tracked::version(&s.transcripts),
        Tracked::version(&s.running),
        Tracked::version(&s.requests),
        Tracked::version(&s.pending),
        Tracked::version(&s.sidebar_inbox.branches),
        s.kernel.slots.try_untracked(&crate::review::REVIEW).map_or(0, |r| r.revision),
    )
        .hash(&mut h);
    h.finish()
}

fn format_k(tokens: u64, ru: bool) -> String {
    if tokens >= 1_000_000 {
        let val = tokens as f64 / 1_000_000.0;
        if ru {
            format!("{val:.1} млн").replace('.', ",")
        } else {
            format!("{val:.1}M")
        }
    } else if tokens >= 1_000 {
        let val = tokens as f64 / 1_000.0;
        if ru {
            format!("{val:.1} тыс.").replace('.', ",")
        } else {
            format!("{val:.1}k")
        }
    } else {
        tokens.to_string()
    }
}

fn has_attention(s: &App, sid: &str) -> bool {
    let requests = Tracked::untracked(&s.requests);
    let pending = Tracked::untracked(&s.pending);
    requests.iter().any(|(rs, _)| rs == sid)
        || pending.iter().any(|p| match p {
            Pending::Form { session, fields, .. } => session == sid && !fields.is_empty(),
            Pending::Permission { session, .. } => session == sid,
        })
}

/// Renders Alow's dot-matrix context history area chart across turns.
fn context_dot_chart(p: &Pal, points: &[f32], chart_w: f32) -> El {
    let h = 68.0f32;
    let step = 4.0f32;
    let cols = ((chart_w / step).floor() as usize).clamp(16, 80);
    let rows = (h / step).floor() as usize;
    let mut shape = Shape::new().view_box(chart_w, h);
    let top_ink = if p.dark { hex("#d8d8d8", p.text) } else { p.text };
    let mid_ink = if p.dark { hex("#787878", p.muted) } else { p.muted };

    for cx in 0..cols {
        let ratio = if points.is_empty() {
            0.05
        } else if points.len() == 1 {
            points[0]
        } else {
            let pos = (cx as f32 / (cols - 1).max(1) as f32) * (points.len() - 1) as f32;
            let lo = (pos.floor() as usize).min(points.len() - 1);
            let hi = (lo + 1).min(points.len() - 1);
            let frac = pos - lo as f32;
            points[lo] * (1.0 - frac) + points[hi] * frac
        };
        let fill_rows = ((ratio.clamp(0.06, 1.0)) * rows as f32).round() as usize;
        let x = cx as f32 * step;
        for ry in 0..rows {
            let from_bottom = rows - 1 - ry;
            let y = ry as f32 * step;
            if from_bottom < fill_rows {
                let dist_from_top = fill_rows - 1 - from_bottom;
                let color = if dist_from_top <= 1 {
                    top_ink.alpha(0.92)
                } else {
                    let t = (from_bottom as f32 / fill_rows.max(1) as f32).clamp(0.0, 1.0);
                    mid_ink.alpha(0.22 + 0.50 * t)
                };
                shape = shape.rect([x, y, 2.0, 2.0], color);
            } else if ry == rows - 1 {
                shape = shape.rect([x, y, 2.0, 2.0], mid_ink.alpha(0.18));
            }
        }
    }

    canvas(shape).key("overview-context-dots").w(chart_w).h(h)
}

/// Renders the full Task Overview side panel (`Обзор задачи`).
pub(crate) fn panel(s: &App, ui_p: &opencode_ui::palette::Pal, width: f32) -> Option<El> {
    let sid = s.active_session_id()?;
    let p = &crate::palette::pal(ui_p.dark);
    let ru = opencode_i18n::locale().id().starts_with("ru");
    let info = s.session_untracked(sid);
    let transcript = Tracked::untracked(&s.transcripts).get(sid);

    let dir = info.map(|i| s.queue.starts.directory(&i.id).unwrap_or(&i.directory)).unwrap_or("");
    let project = info.and_then(|i| s.project_for_session_in(i, dir));
    let proj_name = super::project_or_dir(project, dir);
    let branch = (!dir.is_empty())
        .then(|| s.sidebar_inbox.branches.get(crate::servers::runtime::active(s), dir))
        .flatten();

    let busy = Tracked::untracked(&s.running).contains(sid);
    let attention = has_attention(s, sid);
    let (status_color, status_label) = if attention {
        (hex("#f1e9b4", p.muted), if ru { "Ждёт ответа" } else { "Waiting" })
    } else if busy {
        (hex("#3ecf8e", p.success), if ru { "Работает" } else { "Working" })
    } else {
        (hex("#3ecf8e", p.success), if ru { "Завершено" } else { "Completed" })
    };

    let mut turns = 0usize;
    let mut series: Vec<f32> = Vec::new();
    let mut latest_tokens: u64 = 0;
    let mut model_name = info
        .and_then(|i| i.model.as_deref())
        .map(|m| m.id.clone())
        .unwrap_or_default();
    let mut limit_tokens: u64 = 0;

    if let Some(t) = transcript {
        let catalog = s.composer_ext.pickers.catalog_untracked();
        for msg in &t.messages {
            match msg {
                Message::User { .. } => turns += 1,
                Message::Assistant(a) => {
                    if let Some(m) = a.model.as_deref() {
                        model_name = m.id.clone();
                        if limit_tokens == 0 {
                            limit_tokens = with_colon_key(m.provider.as_str(), m.id.as_str(), |k| {
                                catalog.limits.get(k).copied().unwrap_or(0) as u64
                            });
                        }
                    }
                    if let Some(tok) = a.tokens() {
                        let sum = tok
                            .input
                            .saturating_add(tok.output)
                            .saturating_add(tok.reasoning)
                            .saturating_add(tok.cache_read)
                            .saturating_add(tok.cache_write);
                        if sum > 0 {
                            latest_tokens = sum;
                            series.push(sum as f32);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    if limit_tokens == 0 {
        limit_tokens = 200_000;
    }
    let max_series = series
        .iter()
        .copied()
        .fold(latest_tokens as f32, f32::max)
        .max(1.0);
    let denom = (limit_tokens as f32 * 0.6).max(max_series);
    let norm_points: Vec<f32> = series.into_iter().map(|v| (v / denom).clamp(0.08, 1.0)).collect();
    let pct = ((latest_tokens as f64 / limit_tokens.max(1) as f64) * 100.0).clamp(0.0, 100.0);

    let panel_bg = if p.dark { hex("#171717", p.bg_deep) } else { p.bg_deep };
    let card_w = (width - 32.0).max(200.0);

    let sep = |key: &'static str| el().key(key).w_full().h(1.0).fill(p.border);

    // Header
    let header_title = if ru { "Обзор задачи" } else { "Task overview" };
    let top_bar = row()
        .key("overview-top-bar")
        .w_full()
        .h(44.0)
        .px(16.0)
        .center_y()
        .child(text(header_title).font(TextStyle::new(13.5, 580.0).lh(18.0)).color(p.text))
        .child(spacer())
        .child(
            row()
                .key("overview-close")
                .role("button")
                .label_static("Close overview")
                .size(26.0, 26.0)
                .radius(6.0)
                .center()
                .hover(p.hover)
                .press(p.pressed)
                .focus_inset(p)
                .on_press(|s: &mut App, tx: &mut Tx| {
                    tx.instant();
                    set_forced(s, false);
                    s.toggle_side_region(tx);
                })
                .child(icon(&ic::CLOSE, 14.0).color(p.icon_muted)),
        );

    // 1. Task section
    let turn_meta = if model_name.is_empty() {
        if ru { format!("ход {}", turns.max(1)) } else { format!("turn {}", turns.max(1)) }
    } else if ru {
        format!("ход {} · {}", turns.max(1), model_name)
    } else {
        format!("turn {} · {}", turns.max(1), model_name)
    };
    let task_section = col()
        .key("overview-sec-task")
        .w_full()
        .px(16.0)
        .py(14.0)
        .gap(8.0)
        .child(text(if ru { "Задача" } else { "Task" }).font(TextStyle::new(12.0, 480.0).lh(16.0)).color(p.muted))
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(el().size(7.0, 7.0).radius(2.0).fill(status_color))
                .child(text(status_label).font(TextStyle::new(13.0, 500.0).lh(18.0)).color(status_color))
                .child(spacer())
                .child(
                    text(turn_meta)
                        .font(TextStyle::new(12.0, 440.0).lh(16.0))
                        .color(p.muted)
                        .single_line()
                        .truncate_fade()
                        .max_w(card_w * 0.55),
                ),
        );

    // 2. Where section
    let branch_label = branch.unwrap_or("local");
    let where_section = col()
        .key("overview-sec-where")
        .w_full()
        .px(16.0)
        .py(14.0)
        .gap(8.0)
        .child(text(if ru { "Где идёт" } else { "Workspace" }).font(TextStyle::new(12.0, 480.0).lh(16.0)).color(p.muted))
        .child(
            text(if dir.is_empty() { "~" } else { dir })
                .font(TextStyle::new(12.0, 440.0).lh(16.0))
                .color(p.text)
                .single_line()
                .truncate_fade(),
        )
        .child(
            row()
                .w_full()
                .gap(6.0)
                .center_y()
                .child(icon(&ic::BRANCH, 13.0).color(p.icon_muted))
                .child(text(branch_label.to_owned()).font(TextStyle::new(12.0, 480.0).lh(16.0)).color(p.text))
                .child(spacer())
                .child(
                    text(if ru { format!("проект {proj_name}") } else { format!("{proj_name} folder") })
                        .font(TextStyle::new(11.5, 440.0).lh(16.0))
                        .color(p.faint),
                ),
        );

    // 3. Context section
    let pct_str = if ru {
        format!("{pct:.1}%").replace('.', ",")
    } else {
        format!("{pct:.1}%")
    };
    let big_tokens = format_k(latest_tokens, ru);
    let limit_str = format_k(limit_tokens, ru);
    let limit_caption = if ru {
        format!("{pct_str} из {limit_str} токенов")
    } else {
        format!("{pct_str} of {limit_str} tokens")
    };
    let compact_label = if ru { "Сжать сессию" } else { "Compact session" };
    let context_section = col()
        .key("overview-sec-context")
        .w_full()
        .px(16.0)
        .py(14.0)
        .gap(10.0)
        .child(
            row()
                .w_full()
                .center_y()
                .child(text(if ru { "Контекст" } else { "Context" }).font(TextStyle::new(12.0, 480.0).lh(16.0)).color(p.muted))
                .child(spacer())
                .child(text(pct_str).font(TextStyle::new(12.0, 460.0).lh(16.0)).color(p.muted)),
        )
        .child(
            row()
                .w_full()
                .center_y()
                .child(text(big_tokens).font(TextStyle::new(22.0, 650.0).lh(26.0)).color(p.text))
                .child(spacer())
                .child(text(limit_caption).font(TextStyle::new(11.5, 440.0).lh(16.0)).color(p.faint)),
        )
        .child(context_dot_chart(p, &norm_points, card_w))
        .child(
            row()
                .w_full()
                .child(text(if ru { "ход 1" } else { "turn 1" }).font(TextStyle::new(11.0, 440.0)).color(p.faint))
                .child(spacer())
                .child(
                    text(if ru { format!("ход {}", turns.max(1)) } else { format!("turn {}", turns.max(1)) })
                        .font(TextStyle::new(11.0, 440.0))
                        .color(p.faint),
                ),
        )
        .child(
            row()
                .w_full()
                .mt(2.0)
                .child(spacer())
                .child(
                    row()
                        .key("overview-compact-btn")
                        .role("button")
                        .label(compact_label)
                        .h(30.0)
                        .px(12.0)
                        .center_y()
                        .radius(8.0)
                        .border(1.0, p.border)
                        .hover(p.hover)
                        .press(p.pressed)
                        .focus_inset(p)
                        .on_press(|s: &mut App, tx: &mut Tx| {
                            tx.instant();
                            s.run_command("session.compact", tx);
                        })
                        .child(text(compact_label).font(TextStyle::new(12.0, 480.0).lh(16.0)).color(p.text)),
                ),
        );

    // 4. Changes section
    let review_slot = s.kernel.slots.try_untracked(&crate::review::REVIEW);
    let sess_rev = review_slot.and_then(|r| r.sessions.get(sid));
    let (total_add, total_del) = sess_rev.map_or((0, 0), |sr| sr.totals());
    let file_count = sess_rev.map_or(0, |sr| sr.meta.len());
    let add_color = hex("#3ecf8e", p.success);
    let del_color = hex("#e06c75", p.danger);

    let mut changes_section = col()
        .key("overview-sec-changes")
        .w_full()
        .px(16.0)
        .py(14.0)
        .gap(8.0)
        .child(
            row()
                .w_full()
                .center_y()
                .gap(6.0)
                .child(text(if ru { "Изменения" } else { "Changes" }).font(TextStyle::new(12.0, 480.0).lh(16.0)).color(p.muted))
                .child(spacer())
                .children((file_count > 0).then(|| {
                    row()
                        .gap(6.0)
                        .center_y()
                        .child(text(format!("+{total_add}")).font(TextStyle::new(11.5, 500.0)).color(add_color))
                        .child(text(format!("-{total_del}")).font(TextStyle::new(11.5, 500.0)).color(del_color))
                        .child(
                            text(if ru { format!("· {file_count} файлов") } else { format!("· {file_count} files") })
                                .font(TextStyle::new(11.5, 440.0))
                                .color(p.faint),
                        )
                })),
        );

    if let Some(sr) = sess_rev && !sr.meta.is_empty() {
        for meta in sr.meta.iter().take(5) {
            let (tag, tag_col) = match meta.status {
                FileStatus::Added => ("A", add_color),
                FileStatus::Deleted => ("D", del_color),
                _ => ("M", hex("#d9a76a", p.muted)),
            };
            changes_section = changes_section.child(
                row()
                    .w_full()
                    .h(22.0)
                    .gap(8.0)
                    .center_y()
                    .child(text(tag).font(TextStyle::new(11.5, 600.0)).color(tag_col))
                    .child(
                        text(meta.path.clone())
                            .font(TextStyle::new(12.0, 440.0).lh(16.0))
                            .color(p.text)
                            .single_line()
                            .truncate_fade()
                            .grow(1.0)
                            .shrink()
                            .min_w(0.0),
                    )
                    .child(text(format!("+{}", meta.additions)).font(TextStyle::new(11.5, 450.0)).color(add_color))
                    .child(text(format!("-{}", meta.deletions)).font(TextStyle::new(11.5, 450.0)).color(del_color)),
            );
        }
        if sr.meta.len() > 5 {
            let rem = sr.meta.len() - 5;
            changes_section = changes_section.child(
                text(if ru { format!("Ещё файлов: {rem}") } else { format!("More files: {rem}") })
                    .font(TextStyle::new(11.5, 440.0))
                    .color(p.faint)
                    .mt(2.0),
            );
        }
    } else {
        changes_section = changes_section.child(
            text(if ru {
                "Откройте ревью, чтобы посмотреть изменённые файлы"
            } else {
                "Open review to inspect changed files"
            })
            .font(TextStyle::new(12.0, 440.0).lh(16.0))
            .color(p.faint),
        );
    }

    let review_btn_label = if ru { "Ревью изменений" } else { "Review changes" };
    let term_btn_label = if ru { "Терминал" } else { "Terminal" };
    let primary_bg = if p.dark { hex("#e5e5e5", p.text) } else { p.text };
    let primary_fg = if p.dark { hex("#141414", p.bg_deep) } else { p.bg_deep };
    changes_section = changes_section.child(
        row()
            .w_full()
            .mt(6.0)
            .gap(8.0)
            .center_y()
            .child(
                row()
                    .key("overview-open-review")
                    .role("button")
                    .label(review_btn_label)
                    .h(30.0)
                    .px(12.0)
                    .gap(6.0)
                    .center_y()
                    .radius(8.0)
                    .fill(primary_bg)
                    .focus_inset(p)
                    .on_press(|s: &mut App, tx: &mut Tx| {
                        tx.instant();
                        set_forced(s, false);
                        s.run_command("review.open", tx);
                    })
                    .child(icon(&ic::REVIEW, 13.0).color(primary_fg))
                    .child(text(review_btn_label).font(TextStyle::new(12.0, 560.0).lh(16.0)).color(primary_fg)),
            )
            .child(
                row()
                    .key("overview-open-terminal")
                    .role("button")
                    .label(term_btn_label)
                    .h(30.0)
                    .px(12.0)
                    .center_y()
                    .radius(8.0)
                    .border(1.0, p.border)
                    .hover(p.hover)
                    .press(p.pressed)
                    .focus_inset(p)
                    .on_press(|s: &mut App, tx: &mut Tx| {
                        tx.instant();
                        s.run_command("terminal.toggle", tx);
                    })
                    .child(text(term_btn_label).font(TextStyle::new(12.0, 480.0).lh(16.0)).color(p.text)),
            ),
    );

    // 5. Pull request footer section
    let pr_hint = if ru {
        "Подключите Git или откройте настройки проекта для PR и интеграций."
    } else {
        "Open project settings to configure Git / GitHub integrations."
    };
    let settings_label = if ru { "Открыть настройки" } else { "Open settings" };
    let pr_section = col()
        .key("overview-sec-pr")
        .w_full()
        .px(16.0)
        .py(14.0)
        .gap(8.0)
        .child(text("Pull request").font(TextStyle::new(12.0, 480.0).lh(16.0)).color(p.muted))
        .child(text(pr_hint).font(TextStyle::new(12.0, 440.0).lh(17.0)).color(p.faint).wrap())
        .child(
            row()
                .mt(2.0)
                .child(
                    row()
                        .key("overview-open-settings")
                        .role("button")
                        .label(settings_label)
                        .h(30.0)
                        .px(12.0)
                        .gap(6.0)
                        .center_y()
                        .radius(8.0)
                        .border(1.0, p.border)
                        .hover(p.hover)
                        .press(p.pressed)
                        .focus_inset(p)
                        .on_press(|s: &mut App, tx: &mut Tx| {
                            tx.instant();
                            if !s.settings_open() {
                                s.toggle_settings(tx);
                            }
                        })
                        .child(icon(&ic::SETTINGS_GEAR, 13.0).color(p.icon_muted))
                        .child(text(settings_label).font(TextStyle::new(12.0, 480.0).lh(16.0)).color(p.text)),
                ),
        );

    let body_content = col()
        .key("overview-body-content")
        .w_full()
        .child(task_section)
        .child(sep("overview-sep-1"))
        .child(where_section)
        .child(sep("overview-sep-2"))
        .child(context_section)
        .child(sep("overview-sep-3"))
        .child(changes_section)
        .child(sep("overview-sep-4"))
        .child(pr_section);

    let viewport = col().w_full().shrink().min_h(0.0).clip_soft(0.0);
    let scroll_body = session_view::scroller::scroller("overview-scroll")
        .build::<App>(p, viewport, body_content)
        .grow(1.0);

    Some(
        col()
            .key("side-body")
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .fill(panel_bg)
            .child(top_bar)
            .child(sep("overview-sep-top"))
            .child(scroll_body),
    )
}
