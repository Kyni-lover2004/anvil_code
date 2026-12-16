//! Desktop host adapter for `opencode-feature-command-center`.

pub use opencode_feature_command_center::*;

use std::collections::HashMap;

use opencode_kernel::{CommandEntry, Feature, KernelBuilder, OverlayRegistration, Slot};
use opencode_kit::client::Write;
use opencode_kit::model::{Delivery, Field, FieldKind, Pending};
use rune::Tx;
use serde_json::Value;

use crate::App;
use crate::pickers::PickerHost as _;
use crate::question::reply::Action;
use crate::session::inbox::model::InboxStatus;

pub(crate) static COMMAND_CENTER: Slot<CommandCenter> = Slot::new();

impl CommandCenterHost for App {
    fn command_center(&self) -> &CommandCenter {
        self.kernel.slots.get(&COMMAND_CENTER)
    }

    fn command_center_mut(&mut self) -> &mut CommandCenter {
        self.kernel.slots.get_mut(&COMMAND_CENTER)
    }

    fn snapshot(&self) -> Snapshot {
        let here = crate::servers::runtime::active(self);
        let mut rows = Vec::new();
        let mut peeks = HashMap::new();
        for entry in self.inbox_entries() {
            let active_server = entry.server == here;
            let session_id = entry.session.id.as_str().to_owned();
            let key = entry.key();
            let title = if entry.session.title.is_empty() {
                session_id.clone()
            } else {
                entry.session.title.to_string()
            };
            let status = match entry.status {
                InboxStatus::Approval => RowStatus::Approval,
                InboxStatus::Input => RowStatus::Input,
                InboxStatus::Working => RowStatus::Working,
                InboxStatus::Queued(count) => RowStatus::Queued(count),
                InboxStatus::Failed => RowStatus::Failed,
                InboxStatus::Done => RowStatus::Done,
                InboxStatus::Ready => RowStatus::Ready,
            };
            rows.push(SessionRow {
                key: key.clone(),
                server: entry.server.as_str().to_owned(),
                session: session_id.clone(),
                title,
                project: entry.project.map(|p| p.name.clone()).unwrap_or_default(),
                directory: entry.session.directory.as_str().to_owned(),
                worktree: entry.worktree,
                branch: entry.branch.map(str::to_owned),
                status,
                since: entry.since,
                active_ms: entry.session.updated,
                active_server,
            });
            if active_server {
                let mut peek = Peek::default();
                for pending in self.pending_for(&session_id) {
                    peek.pending.push(pending_view(self, pending));
                }
                if let Some(inbox) = self.inbox_for(&session_id) {
                    for item in inbox.queued().chain(inbox.steering()) {
                        peek.queue.push(QueueView {
                            id: item.id.clone(),
                            text: item.text.clone(),
                            delivery: match item.delivery {
                                Delivery::Queue => DeliveryKind::Queue,
                                Delivery::Steer => DeliveryKind::Steer,
                            },
                            files: item.files.len(),
                        });
                    }
                }
                if !peek.is_empty() {
                    peeks.insert(key, peek);
                }
            }
        }
        Snapshot { rows, peeks }
    }

    fn before_dialog_open(&mut self) {
        self.close_picker(false);
        self.composer.focused = false;
    }

    fn auto_focus_composer(&mut self, tx: &mut Tx) {
        if crate::auto_focus_composer(tx) {
            let cc = self.kernel.slots.get(&COMMAND_CENTER);
            self.composer.focused = self.has_composer() && !self.settings_open() && !cc.is_open();
        }
    }

    fn can_write(&self) -> bool {
        App::can_write(self)
    }

    fn open_session(&mut self, row: &SessionRow, tx: &mut Tx) {
        self.open_inbox_session(&row.key, tx);
    }

    fn reply_permission(&mut self, row: &SessionRow, request_id: &str, decision: &str) {
        let id = request_id.to_owned();
        let decision = decision.to_owned();
        self.on_inbox_row(&row.key, move |s, _| {
            s.reply_permission(&id, &decision);
        });
    }

    fn submit_form(&mut self, row: &SessionRow, form_id: &str, answer: Value) {
        let id = form_id.to_owned();
        self.on_inbox_row(&row.key, move |s, _| {
            s.send_form(&id, Action::Reply(answer));
        });
    }

    fn dismiss_form(&mut self, row: &SessionRow, form_id: &str) {
        let id = form_id.to_owned();
        self.on_inbox_row(&row.key, move |s, _| {
            s.send_form(&id, Action::Dismiss);
        });
    }

    fn queue_action(&mut self, row: &SessionRow, item_id: &str, action: QueueAction) {
        let session = row.session.clone();
        let item = item_id.to_owned();
        let write = match action {
            QueueAction::Accept => Write::Deliver { session, item, delivery: Delivery::Steer },
            QueueAction::Reject => Write::Cancel { session, item },
        };
        self.on_inbox_row(&row.key, move |s, _| {
            s.write(write);
        });
    }

    fn refine_queue(&mut self, row: &SessionRow, item_id: &str, text: String, delivery: DeliveryKind) {
        let write = Write::EditInbox {
            session: row.session.clone(),
            item: item_id.to_owned(),
            text,
            delivery: match delivery {
                DeliveryKind::Queue => Delivery::Queue,
                DeliveryKind::Steer => Delivery::Steer,
            },
        };
        self.on_inbox_row(&row.key, move |s, _| {
            s.write(write);
        });
    }
}

fn pending_view(app: &App, pending: &Pending) -> PendingView {
    match pending {
        Pending::Permission {
            id,
            action,
            resources,
            message,
            input,
            can_save,
            required,
            ..
        } => PendingView::Permission(PermissionView {
            id: id.clone(),
            action: action.clone(),
            resources: resources.clone(),
            message: message.clone(),
            input: input.clone(),
            can_save: *can_save,
            required: *required,
            busy: app.kernel.slots.get(&crate::permission::PERMISSION_SENT).busy(id),
        }),
        Pending::Form { id, session, directory, title, fields, secret, kind } => {
            PendingView::Form(FormView {
                id: id.clone(),
                session: session.clone(),
                directory: directory.clone(),
                title: title.clone(),
                fields: fields.iter().map(field_view).collect(),
                secret: secret.is_some(),
                kind: kind.clone(),
            })
        }
    }
}

fn field_view(field: &Field) -> FormFieldView {
    FormFieldView {
        key: field.key.clone(),
        title: field.title.clone(),
        description: field.description.clone(),
        kind: match field.kind {
            FieldKind::Text => FormKind::Text,
            FieldKind::Number => FormKind::Number,
            FieldKind::Boolean => FormKind::Boolean,
            FieldKind::Multi => FormKind::Multi,
        },
        options: field
            .options
            .iter()
            .map(|o| FormOptionView {
                value: o.value.clone(),
                label: o.label.clone(),
                description: o.description.clone(),
            })
            .collect(),
        custom: field.custom,
        required: field.required,
        min_items: field.min_items,
        max_items: field.max_items,
    }
}

impl App {
    /// Opens the command center, or closes it when it is already open.
    pub fn toggle_command_center(&mut self, tx: &mut Tx) {
        toggle(self, tx);
    }

    /// Opens the command center.
    pub fn open_command_center(&mut self, tx: &mut Tx) {
        open(self, tx);
    }
}

/// Kernel feature registration for the command center dialog.
pub struct CommandCenterFeature;

impl Feature<App> for CommandCenterFeature {
    fn id(&self) -> &'static str {
        "feature.command_center"
    }

    fn register(&self, builder: &mut KernelBuilder<App>) {
        builder.register_slot(&COMMAND_CENTER);
        builder.add_command(
            CommandEntry::<App>::from_key(
                "command_center",
                opencode_i18n::key!("rune.commandCenter.title"),
                crate::commands::order::COMMAND_CENTER,
                |s, tx| s.toggle_command_center(tx),
            )
            .bind_id(crate::keymap::Bind::CommandCenter.id())
            .describe(opencode_i18n::key!("rune.commandCenter.description"))
            .section("session"),
        );
        builder.register_overlay(
            OverlayRegistration::<App>::new(OVERLAY_ID)
                .with_render(crate::overlays::layer::DIALOG, |s, cx| {
                    let p = &crate::palette::pal(s.dark(cx));
                    view::layer(s, p, cx)
                })
                .with_key(|s, ev, tx| key(s, ev, tx))
                .with_dismiss(|s, tx| close(s, tx)),
        );
    }
}
