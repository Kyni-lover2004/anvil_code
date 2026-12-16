//! Command-center dialog: searchable Working / Waiting / Done session list with a peek pane that
//! shows the active session's waiting requests and undelivered prompts, with inline reply and
//! accept / reject / refine controls.

use opencode_i18n::t;
use opencode_ui::dialog::{self as dlg, DialogSize};
use opencode_ui::palette::{Pal, kit};
use opencode_ui::scroller::{Bar, scroller};
use opencode_ui::style::UI;
use opencode_ui::widgets::{self, button};
use rune::{Color, Cx, El, KeyEvent, TextStyle, Tx, col, el, hairline, row, text};
use rune_kit::{ButtonVariant, TextInput};
use serde_json::Value;

use crate::model::{self, DeliveryKind, FormFieldView, FormKind, FormView, Group, PendingView, PermissionView, QueueView, RowStatus, SessionRow, Snapshot};
use crate::{CommandCenterHost, QueueAction};

const META: TextStyle = TextStyle::new(11.0, 440.0).lh(16.0).tracking(0.02);
const CARD_TITLE: TextStyle = TextStyle::new(13.0, 530.0).lh(18.0).tracking(-0.04);
const SECTION: TextStyle = TextStyle::new(12.0, 440.0).lh(18.0).tracking(0.05);

fn status_color(p: &Pal, status: RowStatus) -> Color {
    match status {
        RowStatus::Working => p.success,
        RowStatus::Approval | RowStatus::Input => p.warning,
        RowStatus::Failed => p.danger,
        RowStatus::Queued(_) | RowStatus::Done | RowStatus::Ready => p.icon_faint,
    }
}

fn status_label(status: RowStatus) -> String {
    match status {
        RowStatus::Approval => t!("rune.commandCenter.status.approval").to_owned(),
        RowStatus::Input => t!("rune.commandCenter.status.input").to_owned(),
        RowStatus::Working => t!("rune.commandCenter.status.working").to_owned(),
        RowStatus::Queued(count) => t!("rune.commandCenter.status.queued", count = count),
        RowStatus::Failed => t!("rune.commandCenter.status.failed").to_owned(),
        RowStatus::Done => t!("rune.commandCenter.status.done").to_owned(),
        RowStatus::Ready => t!("rune.commandCenter.status.ready").to_owned(),
    }
}

fn group_label(group: Group) -> &'static str {
    match group {
        Group::Working => t!("rune.commandCenter.group.working"),
        Group::Waiting => t!("rune.commandCenter.group.waiting"),
        Group::Done => t!("rune.commandCenter.group.done"),
    }
}

fn dot(color: Color) -> El {
    el().key("command-center-dot").size(6.0, 6.0).radius(3.0).fill(color)
}

/// The command-center modal layer (`DialogSize::Large`).
pub fn layer<H: CommandCenterHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Vec<El> {
    if s.command_center().open.is_none() {
        return Vec::new();
    }
    let win = widgets::dialog_window(cx, s.zoom());
    let snap = s.snapshot();
    let query = s.command_center().search().text.clone();
    let active = s.command_center().active.clone();
    let active_key = model::active_key(&snap.rows, &query, active.as_deref());
    let sections = model::sections(&snap.rows, &query);

    let close = dlg::dialog_close_button(p, "command-center-close").on_press(|s: &mut H, tx: &mut Tx| {
        crate::actions::close(s, tx);
    });
    let placeholder = t!("rune.commandCenter.searchPlaceholder");
    let search_input = dlg::compact_search_field_colored(s.command_center().search(), p, "command-center-search", placeholder, p.faint)
        .label_static(placeholder)
        .on_edit_opt(|s: &mut H| s.command_center_mut().search_mut())
        .on_input_change(|s: &mut H, tx: &mut Tx| {
            tx.instant();
            // A query change must not leave a stale refine open on a row that is gone.
            let _ = s;
        })
        .on_input_key(|s: &mut H, ev: &KeyEvent, tx: &mut Tx| crate::actions::key(s, ev, tx));
    let search_field = dlg::compact_search_row(
        "command-center-search-field",
        dlg::COMPACT_SEARCH_ROW,
        dlg::compact_search_icon(p),
        search_input,
        None,
    )
    .grow(1.0)
    .shrink()
    .min_w(0.0);
    let header = col()
        .key("command-center-header")
        .w_full()
        .pt(6.0)
        .px(6.0)
        .pb(2.0)
        .gap(6.0)
        .child(row().w_full().gap(4.0).center_y().child(search_field).child(close))
        .child(hairline(p.border).key("command-center-divider").mx(-6.0));

    let results = build_results::<H>(p, &snap, &sections, active_key.as_deref());
    let scroll = scroller("command-center-scroll")
        .bar(Bar::MenuScroll)
        .build::<H>(p, col().w_full().shrink().min_h(0.0), results);
    let list_panel = col().key("command-center-list").w(300.0).shrink().min_w(0.0).min_h(0.0).child(scroll);

    let selected = active_key.as_deref().and_then(|k| snap.row(k));
    let peek_content = match selected {
        Some(row) => peek::<H>(s, p, &snap, row),
        None => col()
            .key("command-center-peek-empty")
            .w_full()
            .px(16.0)
            .py(16.0)
            .child(text(t!("rune.commandCenter.peek.empty").to_owned()).font(UI).color(p.muted)),
    };
    let peek_scroll = scroller("command-center-peek-scroll").build::<H>(p, col().w_full().shrink().min_h(0.0), peek_content);
    let peek_panel = col().key("command-center-peek").grow(1.0).shrink().min_w(0.0).min_h(0.0).child(peek_scroll);

    let body = row()
        .key("command-center-body")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .child(list_panel)
        .child(el().key("command-center-body-divider").w(1.0).fill(p.border))
        .child(peek_panel);

    let size = DialogSize::Large;
    let card = dlg::compact_list_surface(p, "command-center-dialog", t!("rune.commandCenter.title"))
        .w(size.width(win[0]))
        .h(size.height(win[1]))
        .child(header)
        .child(body)
        .modal_tx(true, |s: &mut H, tx: &mut Tx| {
            crate::actions::close(s, tx);
            tx.animated();
        });
    widgets::modal("command-center", p, card, Some(size.top(win[1])))
}

fn build_results<H: CommandCenterHost + 'static>(p: &Pal, snap: &Snapshot, sections: &[model::Section<'_>], active_key: Option<&str>) -> El {
    if sections.is_empty() {
        let message = if snap.rows.is_empty() {
            t!("rune.commandCenter.empty")
        } else {
            t!("rune.commandCenter.noMatches")
        };
        return row()
            .key("command-center-empty")
            .w_full()
            .min_h(dlg::COMPACT_EMPTY_H)
            .center()
            .child(text(message.to_owned()).font(UI).color(p.muted));
    }
    let mut rows: Vec<El> = Vec::new();
    for section in sections {
        rows.push(dlg::compact_group_heading(
            p,
            crate::actions::section_dom_key(section.group),
            group_label(section.group),
        ));
        for r in &section.rows {
            rows.push(session_row::<H>(p, r, active_key == Some(r.key.as_str())));
        }
    }
    let _ = std::marker::PhantomData::<H>;
    dlg::compact_results_col("command-center-results").children(rows)
}

fn session_row<H: CommandCenterHost + 'static>(p: &Pal, row: &SessionRow, active: bool) -> El {
    let key = row.key.clone();
    let el = dlg::compact_option_row(p, crate::actions::dom_row_key(&row.key), row.title.clone(), active, 8.0)
        .child(dot(status_color(p, row.status)))
        .child(
            text(row.title.clone())
                .font(TextStyle::new(13.0, 440.0).lh(16.0))
                .color(p.text)
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .truncate(),
        )
        .child(text(status_label(row.status)).font(META).color(p.muted).shrink());
    el.on_press(move |s: &mut H, tx: &mut Tx| {
        crate::actions::select_row(s, &key, tx);
    })
}

fn peek<H: CommandCenterHost + 'static>(s: &H, p: &Pal, snap: &Snapshot, row: &SessionRow) -> El {
    let mut out: Vec<El> = Vec::new();
    let row_c = row.clone();
    let open_btn = button(t!("rune.commandCenter.open"), ButtonVariant::Neutral)
        .on_press(move |s: &mut H, tx: &mut Tx| crate::actions::open_row(s, &row_c, tx))
        .build(&kit(p))
        .key("command-center-open");
    let mut meta_parts: Vec<String> = Vec::new();
    if !row.project.is_empty() {
        meta_parts.push(row.project.clone());
    }
    if let Some(branch) = &row.branch {
        meta_parts.push(t!("rune.commandCenter.branch", branch = branch.as_str()));
    }
    if row.worktree {
        meta_parts.push(t!("rune.commandCenter.worktree").to_owned());
    }
    let heading = rune::row()
        .key("command-center-peek-heading")
        .w_full()
        .gap(8.0)
        .center_y()
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(2.0)
                .child(text(row.title.clone()).font(CARD_TITLE).color(p.text).truncate())
                .child(text(meta_parts.join(" · ")).font(META).color(p.muted).truncate()),
        )
        .child(open_btn);
    out.push(heading);

    if !row.active_server {
        out.push(
            col()
                .key("command-center-peek-readonly")
                .w_full()
                .px(10.0)
                .py(10.0)
                .radius(8.0)
                .fill(p.layer1)
                .child(text(t!("rune.commandCenter.peek.readOnly").to_owned()).font(UI).color(p.muted).wrap_anywhere()),
        );
        return col().key("command-center-peek-inner").w_full().px(12.0).py(12.0).gap(12.0).children(out);
    }

    let Some(peek) = snap.peek(&row.key) else {
        return col().key("command-center-peek-inner").w_full().px(12.0).py(12.0).gap(12.0).children(out);
    };
    if peek.is_empty() {
        out.push(
            rune::row()
                .key("command-center-peek-idle")
                .w_full()
                .px(10.0)
                .py(10.0)
                .center_y()
                .child(text(t!("rune.commandCenter.peek.empty").to_owned()).font(UI).color(p.muted)),
        );
        return col().key("command-center-peek-inner").w_full().px(12.0).py(12.0).gap(12.0).children(out);
    }
    if !peek.pending.is_empty() {
        out.push(section_title(p, "command-center-pending-title", t!("rune.commandCenter.peek.waitingHeading")));
        for pending in &peek.pending {
            out.push(pending_card::<H>(s, p, row, pending));
        }
    }
    if !peek.queue.is_empty() {
        out.push(section_title(p, "command-center-queue-title", t!("rune.commandCenter.peek.queueHeading")));
        for q in &peek.queue {
            out.push(queue_card::<H>(s, p, row, q));
        }
    }
    col().key("command-center-peek-inner").w_full().px(12.0).py(12.0).gap(10.0).children(out)
}

fn section_title(p: &Pal, key: &'static str, label: &str) -> El {
    row().key(key).w_full().pt(2.0).child(text(label.to_owned()).font(SECTION).color(p.faint))
}

fn pending_card<H: CommandCenterHost + 'static>(s: &H, p: &Pal, row: &SessionRow, pending: &PendingView) -> El {
    match pending {
        PendingView::Permission(perm) => permission_card::<H>(s, p, row, perm),
        PendingView::Form(form) => form_card::<H>(s, p, row, form),
    }
}

fn permission_card<H: CommandCenterHost + 'static>(s: &H, p: &Pal, row: &SessionRow, perm: &PermissionView) -> El {
    let can_write = s.can_write();
    let disabled = perm.busy || !can_write;
    let mut lines: Vec<El> = Vec::new();
    let action = if perm.action.is_empty() {
        t!("rune.commandCenter.permission.request").to_owned()
    } else {
        perm.action.clone()
    };
    lines.push(text(action).font(CARD_TITLE).color(p.text).wrap_anywhere());
    if !perm.message.is_empty() {
        lines.push(text(perm.message.clone()).font(UI).color(p.muted).wrap_anywhere());
    }
    for res in &perm.resources {
        lines.push(text(res.clone()).font(META).color(p.muted).wrap_anywhere());
    }
    for input in &perm.input {
        lines.push(text(input.clone()).font(META).color(p.faint).wrap_anywhere());
    }
    let row1 = row.clone();
    let id1 = perm.id.clone();
    let allow_once = button(t!("rune.commandCenter.permission.allowOnce"), ButtonVariant::Neutral)
        .disabled(disabled)
        .on_press(move |s: &mut H, tx: &mut Tx| {
            crate::actions::reply_permission(s, &row1, &id1, "once", tx);
        })
        .build(&kit(p))
        .key(format!("command-center-permit-once-{}", perm.id));
    let row2 = row.clone();
    let id2 = perm.id.clone();
    let allow_always = button(t!("rune.commandCenter.permission.allowAlways"), ButtonVariant::Neutral)
        .disabled(disabled || !perm.can_save)
        .on_press(move |s: &mut H, tx: &mut Tx| {
            crate::actions::reply_permission(s, &row2, &id2, "always", tx);
        })
        .build(&kit(p))
        .key(format!("command-center-permit-always-{}", perm.id));
    let row3 = row.clone();
    let id3 = perm.id.clone();
    let reject = button(t!("rune.commandCenter.permission.reject"), ButtonVariant::GhostMuted)
        .disabled(disabled)
        .on_press(move |s: &mut H, tx: &mut Tx| {
            crate::actions::reply_permission(s, &row3, &id3, "reject", tx);
        })
        .build(&kit(p))
        .key(format!("command-center-permit-reject-{}", perm.id));
    let mut actions = vec![allow_once, allow_always, reject];
    if perm.busy {
        actions.push(widgets::status_row(p, "command-center-permit-busy", t!("rune.commandCenter.permission.busy")));
    }
    lines.push(rune::row().w_full().gap(6.0).wrap().children(actions));
    card_shell(p, format!("command-center-permit-{}", perm.id)).children(lines)
}

fn card_shell(p: &Pal, key: String) -> El {
    col()
        .key(key)
        .w_full()
        .px(10.0)
        .py(10.0)
        .gap(6.0)
        .radius(8.0)
        .fill(p.layer1)
        .border(1.0, p.border)
}

fn form_card<H: CommandCenterHost + 'static>(s: &H, p: &Pal, row: &SessionRow, form: &FormView) -> El {
    let can_write = s.can_write();
    let mut out: Vec<El> = Vec::new();
    let title = if form.title.is_empty() {
        t!("rune.commandCenter.form.title").to_owned()
    } else {
        form.title.clone()
    };
    out.push(text(title).font(CARD_TITLE).color(p.text).wrap_anywhere());
    if form.secret {
        out.push(
            text(t!("rune.commandCenter.form.secretUnsupported").to_owned())
                .font(UI)
                .color(p.muted)
                .wrap_anywhere(),
        );
    } else {
        for field in &form.fields {
            out.push(form_field::<H>(s, p, form, field, can_write));
        }
    }
    let row1 = row.clone();
    let form1 = form.clone();
    let mut actions: Vec<El> = Vec::new();
    if !form.secret {
        let submit = button(t!("rune.commandCenter.form.submit"), ButtonVariant::Contrast)
            .disabled(!can_write)
            .on_press(move |s: &mut H, tx: &mut Tx| {
                crate::actions::submit_form(s, &row1, &form1, tx);
            })
            .build(&kit(p))
            .key(format!("command-center-form-submit-{}", form.id));
        actions.push(submit);
    }
    let row2 = row.clone();
    let form_id = form.id.clone();
    let dismiss = button(t!("rune.commandCenter.form.dismiss"), ButtonVariant::GhostMuted)
        .disabled(!can_write)
        .on_press(move |s: &mut H, tx: &mut Tx| {
            crate::actions::dismiss_form(s, &row2, &form_id, tx);
        })
        .build(&kit(p))
        .key(format!("command-center-form-dismiss-{}", form.id));
    actions.push(dismiss);
    out.push(rune::row().w_full().gap(6.0).wrap().children(actions));
    card_shell(p, format!("command-center-form-{}", form.id)).children(out)
}

fn field_label(field: &FormFieldView) -> String {
    let title = if field.title.is_empty() { &field.key } else { &field.title };
    if field.description.is_empty() {
        title.clone()
    } else {
        format!("{title} — {}", field.description)
    }
}

fn option_label(label: &str, description: &str) -> String {
    if description.is_empty() {
        label.to_owned()
    } else {
        format!("{label} — {description}")
    }
}

fn form_field<H: CommandCenterHost + 'static>(s: &H, p: &Pal, form: &FormView, field: &FormFieldView, can_write: bool) -> El {
    let state_key = model::state_key(&form.id, &field.key);
    let current = s.command_center().form_values.get(&state_key).cloned();
    let mut out: Vec<El> = Vec::new();
    let label = field_label(field);
    out.push(
        row()
            .key("command-center-field-label")
            .w_full()
            .gap(4.0)
            .center_y()
            .child(text(label.clone()).font(META).color(p.muted).wrap_anywhere())
            .children(field.required.then(|| text("*").font(META).color(p.danger))),
    );
    match field.kind {
        FormKind::Text => {
            if !field.options.is_empty() {
                for opt in &field.options {
                    let active = current.as_ref().and_then(Value::as_str) == Some(opt.value.as_str());
                    let k = format!("{state_key}-opt-{}", opt.value);
                    let key_for_click = state_key.clone();
                    let value = opt.value.clone();
                    let row_el =
                        dlg::compact_option_row(p, k, option_label(&opt.label, &opt.description), active, 6.0).on_press(move |s: &mut H, tx: &mut Tx| {
                            crate::actions::choose(s, &key_for_click, Value::from(value.clone()), tx);
                        });
                    out.push(row_el);
                }
            }
            if field.options.is_empty() || field.custom {
                out.push(text_field::<H>(s, p, &state_key, &label, field, can_write, !field.options.is_empty()));
            }
        }
        FormKind::Number => {
            out.push(text_field::<H>(s, p, &state_key, &label, field, can_write, false));
        }
        FormKind::Boolean => {
            let current_bool = current.as_ref().and_then(Value::as_bool);
            for (value, label_opt) in [(true, t!("rune.commandCenter.form.yes")), (false, t!("rune.commandCenter.form.no"))] {
                let active = current_bool == Some(value);
                let k = format!("{state_key}-bool-{value}");
                let key_for_click = state_key.clone();
                let row_el = dlg::compact_option_row(p, k, label_opt.to_owned(), active, 6.0).on_press(move |s: &mut H, tx: &mut Tx| {
                    crate::actions::choose(s, &key_for_click, Value::Bool(value), tx);
                });
                out.push(row_el);
            }
        }
        FormKind::Multi => {
            let selected: Vec<String> = current
                .as_ref()
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                .unwrap_or_default();
            for opt in &field.options {
                let active = selected.iter().any(|v| v == &opt.value);
                let k = format!("{state_key}-multi-{}", opt.value);
                let key_for_click = state_key.clone();
                let value = opt.value.clone();
                let row_el = dlg::compact_option_row(p, k, option_label(&opt.label, &opt.description), active, 6.0).on_press(move |s: &mut H, tx: &mut Tx| {
                    crate::actions::toggle_multi(s, &key_for_click, &value, tx);
                });
                out.push(row_el);
            }
            if field.custom {
                out.push(text_field::<H>(s, p, &state_key, &label, field, can_write, false));
            }
        }
    }
    col().key(format!("command-center-field-{}", state_key)).w_full().gap(4.0).children(out)
}

fn text_field<H: CommandCenterHost + 'static>(s: &H, p: &Pal, state_key: &str, label: &str, field: &FormFieldView, can_write: bool, clear_choice: bool) -> El {
    let edit_key = format!("command-center-form-{}", state_key.replace('\0', "-"));
    let placeholder = if field.description.is_empty() {
        t!("rune.commandCenter.form.customPlaceholder")
    } else {
        field.description.as_str()
    };
    let key_for_edit = state_key.to_owned();
    let key_for_change = state_key.to_owned();
    TextInput::new(s.form_text(state_key))
        .placeholder(placeholder.to_owned())
        .label(label.to_owned())
        .width(None)
        .spellcheck(false)
        .disabled(!can_write)
        .selection_style(p.field_selection)
        .on_edit_opt(move |s: &mut H| Some(s.form_text_mut(&key_for_edit)))
        .on_change(move |s: &mut H, tx: &mut Tx| {
            tx.instant();
            if clear_choice {
                crate::actions::clear_choice(s, &key_for_change);
            }
        })
        .build(&kit(p))
        .key(edit_key)
}

fn queue_card<H: CommandCenterHost + 'static>(s: &H, p: &Pal, row: &SessionRow, q: &QueueView) -> El {
    let can_write = s.can_write();
    let mut out: Vec<El> = Vec::new();
    out.push(text(q.text.clone()).font(UI).color(p.text).wrap_anywhere());
    let mut meta = vec![match q.delivery {
        DeliveryKind::Queue => t!("rune.commandCenter.queue.queued").to_owned(),
        DeliveryKind::Steer => t!("rune.commandCenter.queue.steer").to_owned(),
    }];
    if q.files > 0 {
        meta.push(t!("rune.commandCenter.queue.files", count = q.files));
    }
    out.push(text(meta.join(" · ")).font(META).color(p.muted));
    if crate::actions::is_refining(s, &row.key, &q.id) {
        let edit = &s.command_center().refine_edit;
        let input = TextInput::new(edit)
            .placeholder(t!("rune.commandCenter.queue.refinePlaceholder"))
            .label(t!("rune.commandCenter.queue.refine").to_owned())
            .width(None)
            .spellcheck(false)
            .disabled(!can_write)
            .selection_style(p.field_selection)
            .on_edit_opt(|s: &mut H| Some(&mut s.command_center_mut().refine_edit))
            .on_key(|s: &mut H, ev: &KeyEvent, tx: &mut Tx| crate::actions::refine_key(s, ev, tx))
            .build(&kit(p))
            .key(format!("command-center-refine-{}", q.id));
        let save = button(t!("rune.commandCenter.queue.save"), ButtonVariant::Contrast)
            .disabled(!can_write)
            .on_press(|s: &mut H, tx: &mut Tx| crate::actions::submit_refine(s, tx))
            .build(&kit(p))
            .key(format!("command-center-refine-save-{}", q.id));
        let cancel = button(t!("rune.commandCenter.queue.cancel"), ButtonVariant::GhostMuted)
            .on_press(|s: &mut H, tx: &mut Tx| crate::actions::cancel_refine(s, tx))
            .build(&kit(p))
            .key(format!("command-center-refine-cancel-{}", q.id));
        out.push(input);
        out.push(rune::row().w_full().gap(6.0).wrap().child(save).child(cancel));
    } else {
        let mut actions: Vec<El> = Vec::new();
        if q.delivery == DeliveryKind::Queue {
            let row1 = row.clone();
            let item = q.id.clone();
            let accept = button(t!("rune.commandCenter.queue.accept"), ButtonVariant::Neutral)
                .disabled(!can_write)
                .on_press(move |s: &mut H, tx: &mut Tx| {
                    crate::actions::queue_action(s, &row1, &item, QueueAction::Accept, tx);
                })
                .build(&kit(p))
                .key(format!("command-center-queue-accept-{}", q.id));
            actions.push(accept);
        }
        let row2 = row.clone();
        let item2 = q.id.clone();
        let reject = button(t!("rune.commandCenter.queue.reject"), ButtonVariant::GhostMuted)
            .disabled(!can_write)
            .on_press(move |s: &mut H, tx: &mut Tx| {
                crate::actions::queue_action(s, &row2, &item2, QueueAction::Reject, tx);
            })
            .build(&kit(p))
            .key(format!("command-center-queue-reject-{}", q.id));
        let item3 = q.id.clone();
        let text3 = q.text.clone();
        let delivery = q.delivery;
        let row_key = row.key.clone();
        let refine = button(t!("rune.commandCenter.queue.refine"), ButtonVariant::Ghost)
            .disabled(!can_write)
            .on_press(move |s: &mut H, tx: &mut Tx| {
                crate::actions::begin_refine(s, &row_key, &item3, &text3, delivery, tx);
            })
            .build(&kit(p))
            .key(format!("command-center-queue-refine-btn-{}", q.id));
        actions.push(reject);
        actions.push(refine);
        out.push(rune::row().w_full().gap(6.0).wrap().children(actions));
    }
    card_shell(p, format!("command-center-queue-{}", q.id)).children(out)
}
