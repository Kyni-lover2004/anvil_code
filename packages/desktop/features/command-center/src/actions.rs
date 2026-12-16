//! Command-center transitions: open/close, list navigation, inline queue refine, and form
//! submission. The host adapter performs the actual server-side actions.

use std::collections::HashMap;

use opencode_i18n::t;
use rune::{Key, KeyEvent, TextEdit, Tx};
use serde_json::Value;

use crate::model::{self, AnswerError, DeliveryKind, FormView, SessionRow, Snapshot};
use crate::{CommandCenterHost, OVERLAY_ID, Open, QueueAction, Refining};

/// Element-key fragment for a row identity (server \0 session); NUL is not usable in element keys.
pub(crate) fn row_dom_key(row_key: &str) -> String {
    row_key.replace('\0', ":")
}

fn section_key(group: model::Group) -> &'static str {
    match group {
        model::Group::Working => "working",
        model::Group::Waiting => "waiting",
        model::Group::Done => "done",
    }
}

pub(crate) fn dom_row_key(row_key: &str) -> String {
    format!("command-center-row-{}", row_dom_key(row_key))
}

pub fn toggle<H: CommandCenterHost + ?Sized>(host: &mut H, tx: &mut Tx) {
    if host.command_center().is_open() {
        close(host, tx);
    } else {
        open(host, tx);
    }
}

pub fn open<H: CommandCenterHost + ?Sized>(host: &mut H, tx: &mut Tx) {
    if host.command_center().is_open() {
        return;
    }
    tx.instant();
    host.before_dialog_open();
    let mut search = TextEdit::new("");
    search.focused = true;
    {
        let cc = host.command_center_mut();
        cc.open = Some(Open { search });
        cc.active = None;
        cc.reset_inputs();
    }
    let return_focus = tx.focused().map(str::to_owned);
    host.on_overlay_opened(OVERLAY_ID, return_focus);
}

pub fn close<H: CommandCenterHost + ?Sized>(host: &mut H, tx: &mut Tx) {
    tx.instant();
    if !host.command_center().is_open() {
        return;
    }
    {
        let cc = host.command_center_mut();
        cc.open = None;
        cc.active = None;
        cc.reset_inputs();
    }
    host.on_overlay_closed(OVERLAY_ID);
    host.auto_focus_composer(tx);
}

/// Selects row key (click or hover activation).
pub fn select_row<H: CommandCenterHost + ?Sized>(host: &mut H, key: &str, tx: &mut Tx) {
    tx.instant();
    let cc = host.command_center_mut();
    cc.active = Some(key.to_owned());
    if cc.refining.as_ref().is_some_and(|r| r.row != key) {
        cc.refining = None;
        cc.refine_edit = TextEdit::new("");
    }
}

/// Moves the lit row by a component step from the current snapshot and query.
fn move_active<H: CommandCenterHost + ?Sized>(host: &mut H, snap: &Snapshot, tx: &mut Tx, delta: isize) -> bool {
    let query = host.command_center().search().text.clone();
    let active = host.command_center().active.clone();
    let Some(next) = model::step(&snap.rows, &query, active.as_deref(), delta) else {
        return false;
    };
    let keys = model::visible_keys(&snap.rows, &query);
    tx.instant();
    if let Some(i) = keys.iter().position(|k| k == &next) {
        if i == 0 {
            tx.scroll_to_y("command-center-scroll", 0.0);
        } else {
            tx.scroll_into_view_in("command-center-scroll", dom_row_key(&next));
        }
    }
    host.command_center_mut().active = Some(next);
    true
}

/// Opens the currently lit session and closes the dialog.
pub fn open_selected<H: CommandCenterHost + ?Sized>(host: &mut H, tx: &mut Tx) {
    let snap = host.snapshot();
    let query = host.command_center().search().text.clone();
    let active = host.command_center().active.clone();
    let Some(key) = model::active_key(&snap.rows, &query, active.as_deref()) else {
        return;
    };
    let Some(row) = snap.row(&key).cloned() else {
        return;
    };
    open_row(host, &row, tx);
}

/// Closes the dialog and opens session row on its server.
pub fn open_row<H: CommandCenterHost + ?Sized>(host: &mut H, row: &SessionRow, tx: &mut Tx) {
    close(host, tx);
    host.open_session(row, tx);
}

/// Dialog key handler: Escape cancels refine or closes; arrows / j / k move; Enter opens the
/// selected session. Returns whether the key was consumed.
pub fn key<H: CommandCenterHost + ?Sized>(host: &mut H, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if !host.command_center().is_open() {
        return false;
    }
    if ev.key == Key::Escape {
        if host.command_center().refining.is_some() {
            cancel_refine(host, tx);
        } else {
            close(host, tx);
        }
        return true;
    }
    if host.command_center().refining.is_some() {
        return false;
    }
    let form_focused = tx
        .focused()
        .is_some_and(|f| f.starts_with("command-center-form-") || f == "command-center-refine");
    if form_focused {
        return false;
    }
    nav(host, ev, tx)
}

pub(crate) fn nav<H: CommandCenterHost + ?Sized>(host: &mut H, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if host.command_center().search().is_composing() {
        return false;
    }
    let plain = !ev.mods.cmd && !ev.mods.alt && !ev.mods.ctrl;
    let delta = match &ev.key {
        Key::Down => Some(1),
        Key::Up => Some(-1),
        Key::Text(t) if plain && t == "j" => Some(1),
        Key::Text(t) if plain && t == "k" => Some(-1),
        _ => None,
    };
    if let Some(d) = delta {
        let snap = host.snapshot();
        return move_active(host, &snap, tx, d);
    }
    if ev.key == Key::Enter {
        open_selected(host, tx);
        return true;
    }
    false
}

/// Cancels the open inline refine.
pub fn cancel_refine<H: CommandCenterHost + ?Sized>(host: &mut H, tx: &mut Tx) {
    tx.instant();
    let cc = host.command_center_mut();
    cc.refining = None;
    cc.refine_edit = TextEdit::new("");
}

/// Starts refining queued prompt item_id on row_key.
pub fn begin_refine<H: CommandCenterHost + ?Sized>(host: &mut H, row_key: &str, item_id: &str, text: &str, delivery: DeliveryKind, tx: &mut Tx) {
    tx.instant();
    let mut edit = TextEdit::new(text);
    edit.focused = true;
    let cc = host.command_center_mut();
    cc.active = Some(row_key.to_owned());
    cc.refining = Some(Refining {
        row: row_key.to_owned(),
        item: item_id.to_owned(),
        delivery,
    });
    cc.refine_edit = edit;
}

/// Keys inside the inline refine field: Enter saves, Escape cancels.
pub fn refine_key<H: CommandCenterHost + ?Sized>(host: &mut H, ev: &KeyEvent, tx: &mut Tx) -> bool {
    match ev.key {
        Key::Enter => {
            submit_refine(host, tx);
            true
        }
        Key::Escape => {
            cancel_refine(host, tx);
            true
        }
        _ => false,
    }
}

/// Sends the refined text as an edit of the refining inbox item.
pub fn submit_refine<H: CommandCenterHost + ?Sized>(host: &mut H, tx: &mut Tx) {
    let Some(refining) = host.command_center().refining.clone() else {
        return;
    };
    let text = host.command_center().refine_edit.text.trim().to_owned();
    if text.is_empty() {
        return;
    }
    let snap = host.snapshot();
    let Some(row) = snap.row(&refining.row).cloned() else {
        cancel_refine(host, tx);
        return;
    };
    host.refine_queue(&row, &refining.item, text, refining.delivery);
    tx.instant();
    let cc = host.command_center_mut();
    cc.refining = None;
    cc.refine_edit = TextEdit::new("");
}

/// Clears any stored form state belonging to form_id.
fn clear_form<H: CommandCenterHost + ?Sized>(host: &mut H, form_id: &str) {
    let prefix = format!("{form_id}\0");
    let cc = host.command_center_mut();
    cc.form_text.retain(|k, _| !k.starts_with(&prefix));
    cc.form_values.retain(|k, _| !k.starts_with(&prefix));
}

/// Builds the answer object for form and submits it, toasting why when a field is not ready.
pub fn submit_form<H: CommandCenterHost + 'static>(host: &mut H, row: &SessionRow, form: &FormView, tx: &mut Tx) {
    let texts: HashMap<String, String> = form
        .fields
        .iter()
        .filter_map(|f| {
            let k = model::state_key(&form.id, &f.key);
            host.command_center().form_text.get(&k).map(|e| (k.clone(), e.text.clone()))
        })
        .collect();
    let values = host.command_center().form_values.clone();
    match model::answer(form, &values, &texts) {
        Ok(answer) => {
            tx.instant();
            clear_form(host, &form.id);
            host.submit_form(row, &form.id, answer);
        }
        Err(err) => {
            let detail = match err {
                AnswerError::Missing(_) => t!("rune.commandCenter.form.missing"),
                AnswerError::InvalidNumber(_) => t!("rune.commandCenter.form.invalidNumber"),
                AnswerError::TooFew(_) => t!("rune.commandCenter.form.tooFew"),
                AnswerError::TooMany(_) => t!("rune.commandCenter.form.tooMany"),
            };
            host.toast_say(t!("rune.commandCenter.form.invalid").to_owned(), detail.to_owned());
        }
    }
}

/// Dismisses form and clears its local input state.
pub fn dismiss_form<H: CommandCenterHost + ?Sized>(host: &mut H, row: &SessionRow, form_id: &str, tx: &mut Tx) {
    tx.instant();
    clear_form(host, form_id);
    host.dismiss_form(row, form_id);
}

/// Sets a single chosen option value (Text option or Boolean) for field state key.
pub fn choose<H: CommandCenterHost + ?Sized>(host: &mut H, key: &str, value: Value, tx: &mut Tx) {
    tx.instant();
    host.command_center_mut().form_values.insert(key.to_owned(), value);
}

/// Toggles one multi-select option value in field state key.
pub fn toggle_multi<H: CommandCenterHost + ?Sized>(host: &mut H, key: &str, value: &str, tx: &mut Tx) {
    tx.instant();
    let cc = host.command_center_mut();
    let entry = cc.form_values.entry(key.to_owned()).or_insert_with(|| Value::Array(Vec::new()));
    let Some(list) = entry.as_array_mut() else {
        *entry = Value::Array(Vec::new());
        if let Some(list) = entry.as_array_mut() {
            list.push(Value::from(value));
        }
        return;
    };
    if let Some(pos) = list.iter().position(|v| v.as_str() == Some(value)) {
        list.remove(pos);
    } else {
        list.push(Value::from(value));
    }
}

/// Clears a chosen value when the user types in a custom field.
pub fn clear_choice<H: CommandCenterHost + ?Sized>(host: &mut H, key: &str) {
    host.command_center_mut().form_values.remove(key);
}

/// Whether a queued prompt is mid-refine.
pub fn is_refining(host: &dyn CommandCenterHost, row_key: &str, item_id: &str) -> bool {
    host.command_center().refining.as_ref().is_some_and(|r| r.row == row_key && r.item == item_id)
}

/// Section element key id.
pub fn section_dom_key(group: model::Group) -> &'static str {
    section_key(group)
}

/// Host-side queue action helper invoked from view callbacks.
pub fn queue_action<H: CommandCenterHost + ?Sized>(host: &mut H, row: &SessionRow, item_id: &str, action: QueueAction, tx: &mut Tx) {
    tx.instant();
    host.queue_action(row, item_id, action);
}

/// Host-side permission decision helper invoked from view callbacks.
pub fn reply_permission<H: CommandCenterHost + ?Sized>(host: &mut H, row: &SessionRow, request_id: &str, decision: &str, tx: &mut Tx) {
    tx.instant();
    host.reply_permission(row, request_id, decision);
}
