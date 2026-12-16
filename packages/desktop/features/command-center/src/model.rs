//! Pure command-center model: session rows grouped into Working / Waiting / Done, search
//! filtering, list selection, and turning form field state into the server's answer object.

use std::collections::HashMap;

use serde_json::{Map, Value};

/// The three shelves a session sits on, in display order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Group {
    Working,
    Waiting,
    Done,
}

impl Group {
    pub const ALL: [Group; 3] = [Group::Working, Group::Waiting, Group::Done];

    pub fn index(self) -> usize {
        match self {
            Group::Working => 0,
            Group::Waiting => 1,
            Group::Done => 2,
        }
    }
}

/// A session's inbox state, copied out of App::inbox_entries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RowStatus {
    Approval,
    Input,
    Working,
    Queued(usize),
    Failed,
    Done,
    Ready,
}

impl RowStatus {
    pub fn group(self) -> Group {
        match self {
            RowStatus::Working => Group::Working,
            RowStatus::Approval | RowStatus::Input | RowStatus::Queued(_) => Group::Waiting,
            RowStatus::Failed | RowStatus::Done | RowStatus::Ready => Group::Done,
        }
    }

    pub fn waiting_on_person(self) -> bool {
        matches!(self, RowStatus::Approval | RowStatus::Input)
    }
}

/// One root session in the snapshot.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionRow {
    /// Identity across servers: App::inbox_entries's Entry::key.
    pub key: String,
    pub server: String,
    pub session: String,
    pub title: String,
    pub project: String,
    pub directory: String,
    pub worktree: bool,
    pub branch: Option<String>,
    pub status: RowStatus,
    pub since: Option<i64>,
    pub active_ms: i64,
    /// The row belongs to the server the window currently works against; only those rows carry
    /// pending-request and queue detail in a snapshot.
    pub active_server: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PermissionView {
    pub id: String,
    pub action: String,
    pub resources: Vec<String>,
    pub message: String,
    pub input: Vec<String>,
    pub can_save: bool,
    pub required: bool,
    pub busy: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FormKind {
    Text,
    Number,
    Boolean,
    Multi,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FormOptionView {
    pub value: String,
    pub label: String,
    pub description: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FormFieldView {
    pub key: String,
    pub title: String,
    pub description: String,
    pub kind: FormKind,
    pub options: Vec<FormOptionView>,
    pub custom: bool,
    pub required: bool,
    pub min_items: Option<usize>,
    pub max_items: Option<usize>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FormView {
    pub id: String,
    pub session: String,
    pub directory: Option<String>,
    pub title: String,
    pub fields: Vec<FormFieldView>,
    pub secret: bool,
    pub kind: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum PendingView {
    Permission(PermissionView),
    Form(FormView),
}

impl PendingView {
    pub fn id(&self) -> &str {
        match self {
            PendingView::Permission(p) => &p.id,
            PendingView::Form(f) => &f.id,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeliveryKind {
    Queue,
    Steer,
}

impl DeliveryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            DeliveryKind::Queue => "queue",
            DeliveryKind::Steer => "steer",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct QueueView {
    pub id: String,
    pub text: String,
    pub delivery: DeliveryKind,
    pub files: usize,
}

/// What a session waits on or holds back, read live on the active server.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Peek {
    pub pending: Vec<PendingView>,
    pub queue: Vec<QueueView>,
}

impl Peek {
    pub fn is_empty(&self) -> bool {
        self.pending.is_empty() && self.queue.is_empty()
    }
}

/// An owned snapshot of every inbox row and, by row key, the active server's pending detail.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Snapshot {
    pub rows: Vec<SessionRow>,
    pub peeks: HashMap<String, Peek>,
}

impl Snapshot {
    pub fn row(&self, key: &str) -> Option<&SessionRow> {
        self.rows.iter().find(|r| r.key == key)
    }

    pub fn peek(&self, key: &str) -> Option<&Peek> {
        self.peeks.get(key)
    }
}

fn lower(s: &str) -> String {
    s.to_lowercase()
}

/// Every character of query (already lowercased) appears in hay in order.
fn subsequence(query: &str, hay: &str) -> bool {
    let mut chars = hay.chars();
    query.chars().all(|q| chars.any(|h| h == q))
}

pub fn matches(row: &SessionRow, query_lower: &str) -> bool {
    if query_lower.trim().is_empty() {
        return true;
    }
    let hay = lower(&format!(
        "{} {} {} {} {} {}",
        row.title,
        row.project,
        row.branch.as_deref().unwrap_or_default(),
        row.directory,
        row.session,
        row.server
    ));
    subsequence(query_lower.trim(), &hay)
}

pub struct Section<'a> {
    pub group: Group,
    pub rows: Vec<&'a SessionRow>,
}

/// Rows grouped Working, Waiting, Done; within a group the snapshot's newest-first order holds.
/// Empty sections are omitted.
pub fn sections<'a>(rows: &'a [SessionRow], query: &str) -> Vec<Section<'a>> {
    let q = lower(query);
    Group::ALL
        .into_iter()
        .filter_map(|group| {
            let list: Vec<&SessionRow> = rows.iter().filter(|r| r.status.group() == group && matches(r, &q)).collect();
            (!list.is_empty()).then_some(Section { group, rows: list })
        })
        .collect()
}

/// All visible row keys in display order (the group shelves flattened).
pub fn visible_keys(rows: &[SessionRow], query: &str) -> Vec<String> {
    sections(rows, query)
        .into_iter()
        .flat_map(|s| s.rows.into_iter().map(|r| r.key.clone()))
        .collect()
}

/// The row that is lit: the remembered active row when it is still visible, else the first.
pub fn active_key(rows: &[SessionRow], query: &str, active: Option<&str>) -> Option<String> {
    let keys = visible_keys(rows, query);
    active
        .and_then(|a| keys.iter().find(|k| k.as_str() == a).cloned())
        .or_else(|| keys.into_iter().next())
}

/// Moves the lit row by delta steps through the visible rows, wrapping at the ends.
pub fn step(rows: &[SessionRow], query: &str, active: Option<&str>, delta: isize) -> Option<String> {
    let keys = visible_keys(rows, query);
    if keys.is_empty() {
        return None;
    }
    let len = keys.len() as isize;
    let at = active.and_then(|a| keys.iter().position(|k| k == a));
    let next = match (at, delta.signum()) {
        (Some(i), _) => (i as isize + delta).rem_euclid(len) as usize,
        (None, d) if d < 0 => keys.len() - 1,
        (None, _) => 0,
    };
    Some(keys[next].clone())
}

/// Field state key: a form id and field key pair, unique across open forms.
pub fn state_key(form_id: &str, field_key: &str) -> String {
    format!("{form_id}\0{field_key}")
}

/// Why a form could not be answered yet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AnswerError {
    Missing(String),
    InvalidNumber(String),
    TooFew(String),
    TooMany(String),
}

impl AnswerError {
    pub fn field(&self) -> &str {
        match self {
            AnswerError::Missing(f) | AnswerError::InvalidNumber(f) | AnswerError::TooFew(f) | AnswerError::TooMany(f) => f,
        }
    }
}

fn custom_items(text: Option<&String>) -> Vec<String> {
    let Some(text) = text else { return Vec::new() };
    text.split(['\n', ',']).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect()
}

/// Builds the server's answer object for form from chosen option values (values, keyed by
/// state_key) and free-text fields (texts, keyed the same). Mirrors the dock's answer shape:
/// required fields (and any lone field) must have a value.
pub fn answer(form: &FormView, values: &HashMap<String, Value>, texts: &HashMap<String, String>) -> Result<Value, AnswerError> {
    let mut out = Map::new();
    for f in &form.fields {
        let k = state_key(&form.id, &f.key);
        let label = if f.title.is_empty() { f.key.clone() } else { f.title.clone() };
        let picked = values.get(&k);
        let picked_str = picked.and_then(Value::as_str).filter(|s| !s.is_empty());
        let typed = texts.get(&k).map(|t| t.trim().to_owned()).filter(|t| !t.is_empty());
        let value = match f.kind {
            FormKind::Text => {
                let typed_value = if f.options.is_empty() || f.custom { typed } else { None };
                typed_value.or_else(|| picked_str.map(str::to_owned)).map(Value::from)
            }
            FormKind::Number => match typed {
                Some(t) => Some(Value::from(t.parse::<f64>().map_err(|_| AnswerError::InvalidNumber(label.clone()))?)),
                None => None,
            },
            FormKind::Boolean => picked.and_then(Value::as_bool).map(Value::Bool),
            FormKind::Multi => {
                let mut all: Vec<String> = picked
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
                    .unwrap_or_default();
                if f.custom {
                    for item in custom_items(typed.as_ref()) {
                        if !all.contains(&item) {
                            all.push(item);
                        }
                    }
                }
                if all.is_empty() {
                    None
                } else {
                    if f.min_items.is_some_and(|min| all.len() < min) {
                        return Err(AnswerError::TooFew(label));
                    }
                    if f.max_items.is_some_and(|max| all.len() > max) {
                        return Err(AnswerError::TooMany(label));
                    }
                    Some(Value::from(all))
                }
            }
        };
        match value {
            Some(v) => {
                out.insert(f.key.clone(), v);
            }
            None if f.required || form.fields.len() == 1 => {
                return Err(AnswerError::Missing(label));
            }
            None => {}
        }
    }
    Ok(Value::Object(out))
}
