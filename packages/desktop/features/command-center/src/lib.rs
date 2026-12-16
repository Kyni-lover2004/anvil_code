//! Agent command center: every root session grouped Working / Waiting / Done, with a peek pane
//! that shows the active session's waiting requests and undelivered prompts, inline permission
//! and form replies, and accept / reject / refine actions for queued inbox items.

#![forbid(unsafe_code)]

pub mod actions;
pub mod model;
pub mod view;

use std::collections::HashMap;

use opencode_kernel::{AppEnv, AppFeedback, AppOverlays};
use rune::{TextEdit, Tx};
use serde_json::Value;

pub use model::*;

/// Overlay stack identifier for the command center dialog.
pub const OVERLAY_ID: &str = "dialog.command_center";

/// What the inline queue acts on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QueueAction {
    /// Steer a queued prompt into the running turn.
    Accept,
    /// Withdraw queued or steering prompt.
    Reject,
}

/// The dialog's transient state, held in a kernel slot by the host adapter.
#[derive(Default)]
pub struct CommandCenter {
    pub open: Option<Open>,
    /// The remembered selected row key.
    pub active: Option<String>,
    /// The queued prompt being rewritten inline.
    pub refining: Option<Refining>,
    pub refine_edit: TextEdit,
    /// Lazy text fields for form inputs, keyed by state_key(form, field).
    pub form_text: HashMap<String, TextEdit>,
    /// Chosen option / boolean / multi values, keyed the same.
    pub form_values: HashMap<String, Value>,
    /// Empty field shown when a form field has not been rendered yet.
    pub blank: TextEdit,
}

#[derive(Default)]
pub struct Open {
    pub search: TextEdit,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refining {
    pub row: String,
    pub item: String,
    pub delivery: DeliveryKind,
}

impl CommandCenter {
    pub fn is_open(&self) -> bool {
        self.open.is_some()
    }

    pub fn search(&self) -> &TextEdit {
        self.open.as_ref().map(|o| &o.search).unwrap_or(&self.blank)
    }

    pub(crate) fn search_mut(&mut self) -> Option<&mut TextEdit> {
        self.open.as_mut().map(|o| &mut o.search)
    }

    pub fn form_text(&self, key: &str) -> &TextEdit {
        self.form_text.get(key).unwrap_or(&self.blank)
    }

    pub fn form_text_mut(&mut self, key: &str) -> &mut TextEdit {
        self.form_text.entry(key.to_owned()).or_insert_with(|| TextEdit::new(""))
    }

    /// Clears form input state; called when the dialog opens.
    pub fn reset_inputs(&mut self) {
        self.refining = None;
        self.refine_edit = TextEdit::new("");
        self.form_text.clear();
        self.form_values.clear();
    }
}

/// Object-safe host boundary for the command center.
pub trait CommandCenterHost: AppEnv + AppFeedback + AppOverlays {
    fn command_center(&self) -> &CommandCenter;
    fn command_center_mut(&mut self) -> &mut CommandCenter;

    /// Builds an owned view of every inbox row and the active server's pending detail.
    fn snapshot(&self) -> Snapshot;

    fn form_text(&self, key: &str) -> &TextEdit {
        self.command_center().form_text(key)
    }

    fn form_text_mut(&mut self, key: &str) -> &mut TextEdit {
        self.command_center_mut().form_text_mut(key)
    }

    fn before_dialog_open(&mut self) {}
    fn auto_focus_composer(&mut self, tx: &mut Tx) {
        let _ = tx;
    }

    fn can_write(&self) -> bool {
        self.is_live()
    }

    fn open_session(&mut self, row: &SessionRow, tx: &mut Tx);
    fn reply_permission(&mut self, row: &SessionRow, request_id: &str, decision: &str);
    fn submit_form(&mut self, row: &SessionRow, form_id: &str, answer: Value);
    fn dismiss_form(&mut self, row: &SessionRow, form_id: &str);
    fn queue_action(&mut self, row: &SessionRow, item_id: &str, action: QueueAction);
    fn refine_queue(&mut self, row: &SessionRow, item_id: &str, text: String, delivery: DeliveryKind);
}

/// Opens the command center, or closes it when it is already open.
pub fn toggle(host: &mut dyn CommandCenterHost, tx: &mut Tx) {
    actions::toggle(host, tx);
}

/// Opens the command center.
pub fn open(host: &mut dyn CommandCenterHost, tx: &mut Tx) {
    actions::open(host, tx);
}

/// Closes the command center.
pub fn close(host: &mut dyn CommandCenterHost, tx: &mut Tx) {
    actions::close(host, tx);
}

/// Dialog key handler; returns whether the key was consumed.
pub fn key(host: &mut dyn CommandCenterHost, ev: &rune::KeyEvent, tx: &mut Tx) -> bool {
    actions::key(host, ev, tx)
}
