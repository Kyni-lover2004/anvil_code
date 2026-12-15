//! Agent capability feature flags enabled by default in Anvil Code and configurable under
//! Settings › Experimental (`OPENCODE_FLAGS` + `PATCH /api/experimental/config`).

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU8, Ordering};

use serde_json::{Value, json};

const BIT_TODO: u8 = 1 << 0;
const BIT_HOME_MEMORY: u8 = 1 << 1;
const BIT_CODEMODE_AGENTS: u8 = 1 << 2;
const BIT_SESSION_SEARCH: u8 = 1 << 3;
const DEFAULT_BITS: u8 = BIT_TODO | BIT_HOME_MEMORY | BIT_CODEMODE_AGENTS | BIT_SESSION_SEARCH;

static ACTIVE_BITS: AtomicU8 = AtomicU8::new(DEFAULT_BITS);

/// Core feature flag groups toggled by each setting.
const GROUPS: &[(u8, &[&str])] = &[
    (BIT_TODO, &["todo"]),
    (BIT_HOME_MEMORY, &["home_memory"]),
    (
        BIT_CODEMODE_AGENTS,
        &["full_codemode", "codemode_agents", "codemode_repl", "codemode_wait", "codemode_shell_timeout"],
    ),
    (BIT_SESSION_SEARCH, &["sqlite_fts", "session_tools"]),
];

/// Persisted Anvil Code defaults for built-in agent capabilities (all enabled out-of-the-box).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AgentFlags {
    pub todo: bool,
    pub home_memory: bool,
    pub codemode_agents: bool,
    pub session_search: bool,
}

impl Default for AgentFlags {
    fn default() -> Self {
        Self { todo: true, home_memory: true, codemode_agents: true, session_search: true }
    }
}

impl AgentFlags {
    fn bits(self) -> u8 {
        let mut b = 0;
        if self.todo { b |= BIT_TODO; }
        if self.home_memory { b |= BIT_HOME_MEMORY; }
        if self.codemode_agents { b |= BIT_CODEMODE_AGENTS; }
        if self.session_search { b |= BIT_SESSION_SEARCH; }
        b
    }

    pub fn sync_active(self) {
        ACTIVE_BITS.store(self.bits(), Ordering::Relaxed);
    }

    pub fn to_json(self) -> Value {
        json!({
            "todo": self.todo,
            "homeMemory": self.home_memory,
            "codeModeAgents": self.codemode_agents,
            "sessionSearch": self.session_search,
        })
    }

    pub fn from_json(v: &Value) -> Self {
        let d = Self::default();
        Self {
            todo: v["todo"].as_bool().unwrap_or(d.todo),
            home_memory: v["homeMemory"].as_bool().unwrap_or(d.home_memory),
            codemode_agents: v["codeModeAgents"].as_bool().unwrap_or(d.codemode_agents),
            session_search: v["sessionSearch"].as_bool().unwrap_or(d.session_search),
        }
    }

    /// Builds a `PATCH /api/experimental/config` payload syncing these feature flags live.
    pub fn patch_payload(self) -> Value {
        let bits = self.bits();
        let mut exp = serde_json::Map::new();
        for &(mask, keys) in GROUPS {
            let on = (bits & mask) != 0;
            for &k in keys {
                exp.insert(k.to_owned(), Value::Bool(on));
            }
        }
        json!({ "experimental": Value::Object(exp) })
    }
}

/// Syncs raw bitmask (or default) into an `OPENCODE_FLAGS` env string, preserving unrelated flags.
pub fn opencode_flags_env(existing: Option<&str>) -> String {
    let bits = ACTIVE_BITS.load(Ordering::Relaxed);
    let managed: BTreeSet<&str> = GROUPS.iter().flat_map(|&(_, ks)| ks.iter().copied()).collect();
    let mut out: Vec<String> = existing
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|tok| !tok.is_empty() && !managed.contains(tok.trim_start_matches('-')))
        .map(str::to_owned)
        .collect();
    for &(mask, keys) in GROUPS {
        let on = (bits & mask) != 0;
        for &k in keys {
            out.push(if on { k.to_owned() } else { format!("-{k}") });
        }
    }
    out.join(",")
}
