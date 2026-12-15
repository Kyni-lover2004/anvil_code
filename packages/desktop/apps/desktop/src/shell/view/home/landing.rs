//! Alow-style project landing menu shared by `Route::Home` and `Route::Draft`.

use std::path::Path;

use opencode_kit::model::{self, project_git};
use rune::{Color, Shape, canvas};

use super::*;

const MAX_W: f32 = 720.0;
const CARD_GAP: f32 = 20.0;

fn hex(s: &str, fallback: Color) -> Color {
    rune::color::hex(s).unwrap_or(fallback)
}

fn card_bg(p: &Pal) -> Color {
    if p.dark { hex("#191919", p.bg_deep) } else { p.bg_deep }
}

/// Subtle radial dot-matrix canvas behind the landing composer and cards.
pub(crate) fn dot_backdrop(p: &Pal) -> El {
    let base = if p.dark { hex("#ffffff", p.icon_faint) } else { hex("#000000", p.icon_faint) };
    let w = 680.0f32;
    let h = 420.0f32;
    let step = 10.0f32;
    let cx = w * 0.5;
    let cy = 140.0f32;
    let max_r = 340.0f32;
    let mut shape = Shape::new().view_box(w, h);
    let mut y = 8.0f32;
    while y < h {
        let mut x = 8.0f32;
        while x < w {
            let dx = x - cx;
            let dy = (y - cy) * 1.15;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist < max_r {
                let falloff = 1.0 - (dist / max_r);
                let alpha = (falloff * falloff * if p.dark { 0.085 } else { 0.06 }).clamp(0.0, 0.12);
                if alpha > 0.008 {
                    shape = shape.rect([x, y, 1.5, 1.5], base.alpha(alpha));
                }
            }
            x += step;
        }
        y += step;
    }
    col()
        .key("alow-dot-backdrop")
        .pin(Some(0.0), Some(12.0), Some(0.0), None)
        .items_center()
        .inert()
        .child(canvas(shape).key("alow-dot-canvas").size(w, h))
}

/// Top project header row (`📁 <project>` + Settings gear).
pub(crate) fn project_header(s: &App, p: &Pal, name: &str) -> El {
    let _ = s;
    let badge_bg = if p.dark { hex("#231a1f", p.hover) } else { p.hover };
    let badge_border = if p.dark { hex("#34242c", p.border) } else { p.border };
    let folder_ink = if p.dark { hex("#d4829c", p.icon_muted) } else { p.icon_muted };

    let project_btn = row()
        .key("alow-landing-project")
        .role("button")
        .label(name.to_owned())
        .h(38.0)
        .px(4.0)
        .gap(12.0)
        .center_y()
        .radius(10.0)
        .hover(p.hover)
        .press(p.pressed)
        .focus_inset(p)
        .on_press(|s: &mut App, tx: &mut Tx| {
            tx.instant();
            s.open_project_switcher();
        })
        .child(
            el().key("alow-landing-folder-badge")
                .size(36.0, 36.0)
                .radius(10.0)
                .fill(badge_bg)
                .border(1.0, badge_border)
                .center()
                .child(icon(&ic::FOLDER, 17.0).color(folder_ink)),
        )
        .child(
            text(name.to_owned())
                .font(TextStyle::new(18.0, 580.0).lh(24.0))
                .color(p.text)
                .single_line()
                .truncate_fade()
                .max_w(420.0),
        );

    let gear = row()
        .key("alow-landing-settings")
        .role("button")
        .label_static(t!("sidebar.settings"))
        .help(t!("sidebar.settings"))
        .size(32.0, 32.0)
        .radius(8.0)
        .center()
        .hover(p.hover)
        .press(p.pressed)
        .focus_inset(p)
        .on_press(|s: &mut App, tx: &mut Tx| {
            if !s.settings_open() {
                s.toggle_settings(tx);
            }
        })
        .child(icon(&ic::SETTINGS_GEAR, 16.0).color(p.icon_muted));

    row()
        .key("alow-landing-header")
        .w_full()
        .max_w(MAX_W)
        .center_y()
        .child(project_btn)
        .child(spacer())
        .child(gear)
}

fn short_age(ms_delta: i64) -> String {
    let mins = (ms_delta / 60_000).max(0);
    let ru = opencode_i18n::locale().id().starts_with("ru");
    if mins < 1 {
        if ru { "сейчас".to_owned() } else { "now".to_owned() }
    } else if mins < 60 {
        if ru { format!("{mins} мин") } else { format!("{mins}m") }
    } else if mins < 1440 {
        let h = mins / 60;
        if ru { format!("{h} ч") } else { format!("{h}h") }
    } else {
        let d = mins / 1440;
        if ru { format!("{d} д") } else { format!("{d}d") }
    }
}

fn short_dir(dir: &str) -> String {
    if dir.is_empty() {
        return "~".to_owned();
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home_s = home.to_string_lossy();
        if !home_s.is_empty() && let Some(rest) = dir.strip_prefix(home_s.as_ref()) {
            return if rest.is_empty() { "~".to_owned() } else { format!("~{rest}") };
        }
    }
    dir.to_owned()
}

fn find_instructions_file(dir: &str) -> Option<(&'static str, String)> {
    if dir.is_empty() {
        return None;
    }
    let root = Path::new(dir);
    for file in ["AGENTS.md", "CLAUDE.md"] {
        let candidate = root.join(file);
        if candidate.is_file() {
            return Some((file, candidate.to_string_lossy().into_owned()));
        }
    }
    None
}

/// Two-column Alow dashboard below the landing composer (`Tasks` on left, info cards on right).
pub(crate) fn dashboard(s: &App, p: &Pal, project: Option<&model::Project>, dir: &str, name: &str) -> El {
    let ru = opencode_i18n::locale().id().starts_with("ru");
    let bg = card_bg(p);
    let now_ms = *s.now_ms;
    let groups = s.home_groups(project);
    let mut recent: Vec<&SessionInfo> = groups
        .iter()
        .flat_map(|g| g.rows.iter().copied())
        .filter(|ses| !ses.is_archived())
        .take(5)
        .collect();
    recent.sort_by_key(|ses| std::cmp::Reverse(s.recent_page.active_ms(ses)));

    let tasks_title = if ru { "Задачи" } else { "Tasks" };
    let recent_sub = if ru { "Недавние" } else { "Recent" };

    let mut tasks_col = col()
        .key("alow-landing-tasks")
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(8.0)
        .child(text(tasks_title).font(TextStyle::new(13.0, 520.0).lh(18.0)).color(p.muted))
        .child(text(recent_sub).font(TextStyle::new(11.5, 450.0).lh(16.0)).color(p.faint).mt(4.0));

    if recent.is_empty() {
        tasks_col = tasks_col.child(
            row()
                .key("alow-landing-tasks-empty")
                .w_full()
                .h(44.0)
                .px(14.0)
                .center_y()
                .radius(10.0)
                .fill(bg)
                .border(1.0, p.border)
                .child(text(t!("home.sessions.empty")).font(UI).color(p.faint)),
        );
    } else {
        for ses in recent {
            let sid = ses.id.to_string();
            let title = title_of(ses).to_owned();
            let age = short_age(now_ms - s.recent_page.active_ms(ses));
            tasks_col = tasks_col.child(
                row()
                    .key(format!("alow-task-{sid}"))
                    .role("button")
                    .label(title.clone())
                    .w_full()
                    .h(44.0)
                    .px(14.0)
                    .gap(12.0)
                    .center_y()
                    .radius(10.0)
                    .fill(bg)
                    .border(1.0, p.border)
                    .hover(p.hover)
                    .press(p.pressed)
                    .focus_inset(p)
                    .on_press(move |s: &mut App, tx: &mut Tx| {
                        tx.instant();
                        s.open(&sid, tx);
                    })
                    .child(
                        text(title)
                            .font(TextStyle::new(13.0, 480.0).lh(18.0))
                            .color(p.text)
                            .single_line()
                            .truncate_fade()
                            .grow(1.0)
                            .shrink()
                            .min_w(0.0),
                    )
                    .child(
                        text(age)
                            .font(TextStyle::new(12.0, 440.0).lh(16.0))
                            .color(p.faint)
                            .single_line(),
                    ),
            );
        }
    }

    // Right column: Instructions, Folders, and Workspace path cards.
    let instr = find_instructions_file(dir);
    let instr_title = if ru { "Инструкции" } else { "Instructions" };
    let instr_action = if instr.is_some() {
        if ru { "Открыть →" } else { "Open →" }
    } else if ru {
        "Настройки →"
    } else {
        "Configure →"
    };
    let instr_desc = match &instr {
        Some((file, _)) => {
            if ru { format!("Используется {file}") } else { format!("Using {file}") }
        }
        None => {
            if ru { "Своих инструкций у проекта нет".to_owned() } else { "No project instructions yet".to_owned() }
        }
    };
    let instr_path = instr.map(|(_, path)| path);
    let srv_for_settings = crate::servers::runtime::active(s).clone();
    let proj_id_for_settings = project.map(|pr| pr.id.clone());
    let instr_card = col()
        .key("alow-card-instructions")
        .role("button")
        .label(instr_title)
        .w_full()
        .px(14.0)
        .py(14.0)
        .gap(6.0)
        .radius(10.0)
        .fill(bg)
        .border(1.0, p.border)
        .hover(p.hover)
        .press(p.pressed)
        .focus_inset(p)
        .on_press(move |s: &mut App, tx: &mut Tx| {
            tx.instant();
            if let Some(ref abs) = instr_path {
                crate::open_in::reveal_abs(s, abs.clone());
            } else if let Some(ref pid) = proj_id_for_settings {
                s.open_project_settings(&srv_for_settings, pid, tx);
            } else if !s.settings_open() {
                s.toggle_settings(tx);
            }
        })
        .child(
            row()
                .w_full()
                .center_y()
                .child(text(instr_title).font(TextStyle::new(13.0, 560.0).lh(18.0)).color(p.text))
                .child(spacer())
                .child(text(instr_action).font(TextStyle::new(12.0, 440.0).lh(16.0)).color(p.muted)),
        )
        .child(text(instr_desc).font(TextStyle::new(12.0, 440.0).lh(16.0)).color(p.muted).single_line());

    let branch = (!dir.is_empty()).then(|| s.sidebar_inbox.branches.get(crate::servers::runtime::active(s), dir)).flatten();
    let branch_text = branch.unwrap_or_else(|| if ru { "главная" } else { "local" }).to_owned();
    let folders_title = if ru { "Папки" } else { "Folders" };
    let folders_action = if ru { "Ветка →" } else { "Workspace →" };
    let proj_for_wt = project.filter(|pr| project_git(&pr.id)).map(|pr| pr.id.clone());
    let folders_card = col()
        .key("alow-card-folders")
        .role("button")
        .label(folders_title)
        .w_full()
        .px(14.0)
        .py(14.0)
        .gap(10.0)
        .radius(10.0)
        .fill(bg)
        .border(1.0, p.border)
        .hover(p.hover)
        .press(p.pressed)
        .focus_inset(p)
        .on_press(move |s: &mut App, tx: &mut Tx| {
            tx.instant();
            if let Some(ref pid) = proj_for_wt {
                s.open_project_worktrees(pid, tx);
            } else {
                s.open_project_switcher();
            }
        })
        .child(
            row()
                .w_full()
                .center_y()
                .child(text(folders_title).font(TextStyle::new(13.0, 560.0).lh(18.0)).color(p.text))
                .child(spacer())
                .child(text(folders_action).font(TextStyle::new(12.0, 440.0).lh(16.0)).color(p.muted)),
        )
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(icon(&ic::FOLDER, 14.0).color(p.icon_muted))
                .child(
                    text(name.to_owned())
                        .font(TextStyle::new(12.5, 480.0).lh(16.0))
                        .color(p.text)
                        .single_line()
                        .truncate_fade()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                )
                .child(
                    row()
                        .h(22.0)
                        .px(8.0)
                        .center_y()
                        .radius(6.0)
                        .fill(p.hover)
                        .border(1.0, p.border)
                        .child(text(branch_text).font(TextStyle::new(11.5, 460.0).lh(14.0)).color(p.muted).single_line()),
                ),
        );

    let dir_short = short_dir(dir);
    let abs_dir = dir.to_owned();
    let path_card = row()
        .key("alow-card-workspace")
        .role("button")
        .label(dir_short.clone())
        .w_full()
        .px(14.0)
        .py(12.0)
        .gap(8.0)
        .center_y()
        .radius(10.0)
        .fill(bg)
        .border(1.0, p.border)
        .hover(p.hover)
        .press(p.pressed)
        .focus_inset(p)
        .on_press(move |s: &mut App, tx: &mut Tx| {
            tx.instant();
            if !abs_dir.is_empty() {
                crate::open_in::reveal_abs(s, abs_dir.clone());
            }
        })
        .child(icon(&ic::OUTLINE_DOTS, 14.0).color(p.icon_muted))
        .child(
            text(dir_short)
                .font(TextStyle::new(12.0, 440.0).lh(16.0))
                .color(p.muted)
                .single_line()
                .truncate_fade()
                .grow(1.0)
                .shrink()
                .min_w(0.0),
        );

    let right_col = col()
        .key("alow-landing-info")
        .w(284.0)
        .shrink()
        .gap(10.0)
        .child(instr_card)
        .child(folders_card)
        .child(path_card);

    row()
        .key("alow-landing-dashboard")
        .w_full()
        .max_w(MAX_W)
        .mt(24.0)
        .gap(CARD_GAP)
        .items_start()
        .child(tasks_col)
        .child(right_col)
}

/// Interactive Alow landing view rendered on `Route::Home` when a project is available.
pub(crate) fn home_page(s: &App, p: &Pal) -> Option<El> {
    let proj = s.home_selected().or_else(|| s.used_projects().first().copied())?;
    let ru = opencode_i18n::locale().id().starts_with("ru");
    let bg = card_bg(p);
    let dir = proj.directory.clone();
    let name = proj.name.clone();
    let placeholder = if ru {
        format!("Новая задача в проекте «{name}»")
    } else {
        format!("New task in project «{name}»")
    };

    let launch_dir = dir.clone();
    let composer_card = col()
        .key("alow-home-composer")
        .role("button")
        .label(placeholder.clone())
        .w_full()
        .max_w(MAX_W)
        .mt(18.0)
        .px(14.0)
        .py(14.0)
        .gap(18.0)
        .radius(14.0)
        .fill(bg)
        .border(1.0, p.border)
        .hover(p.hover)
        .press(p.pressed)
        .focus_inset(p)
        .on_press(move |s: &mut App, tx: &mut Tx| {
            tx.instant();
            s.new_session_in(&launch_dir, tx);
        })
        .child(
            text(placeholder)
                .font(TextStyle::new(14.0, 420.0).lh(20.0))
                .color(p.faint)
                .px(2.0),
        )
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(
                    el().size(28.0, 28.0)
                        .radius(14.0)
                        .border(1.0, p.border)
                        .center()
                        .child(icon(&ic::PLUS, 14.0).color(p.icon_muted)),
                )
                .child(
                    row()
                        .h(28.0)
                        .px(10.0)
                        .center_y()
                        .radius(14.0)
                        .border(1.0, p.border)
                        .child(
                            text(t!("command.session.new"))
                                .font(TextStyle::new(12.0, 460.0).lh(16.0))
                                .color(p.muted),
                        ),
                )
                .child(spacer())
                .child(
                    el().size(28.0, 28.0)
                        .radius(8.0)
                        .fill(p.hover)
                        .center()
                        .child(icon(&ic::ARROW_UP, 14.0).color(p.icon_muted)),
                ),
        );

    let center_col = col()
        .key("alow-home-column")
        .w_full()
        .max_w(MAX_W)
        .child(project_header(s, p, &name))
        .child(composer_card)
        .child(dashboard(s, p, Some(proj), &dir, &name));

    Some(
        col()
            .key("alow-home-landing")
            .grow(1.0)
            .w_full()
            .h_full()
            .child(dot_backdrop(p))
            .child(
                col()
                    .key("alow-home-scroll")
                    .w_full()
                    .grow(1.0)
                    .px(24.0)
                    .pt(56.0)
                    .pb(32.0)
                    .items_center()
                    .child(center_col),
            ),
    )
}
