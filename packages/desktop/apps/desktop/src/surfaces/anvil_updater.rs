//! Background GitHub release and commit polling updater for Anvil Code.
//!
//! Checks https://api.github.com/repos/Kyni-lover2004/anvil_code/commits/main
//! and /releases for new updates, handles download and installation / restart handoff.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

const REPO_OWNER: &str = "Kyni-lover2004";
const REPO_NAME: &str = "anvil_code";
const POLL_INTERVAL: Duration = Duration::from_secs(120);

#[derive(Clone, Debug, PartialEq)]
pub enum UpdateStatus {
    Idle,
    Checking,
    Available {
        commit: String,
        short_commit: String,
        message: String,
        download_url: Option<String>,
        asset_name: Option<String>,
    },
    Downloading {
        progress: f32,
        asset_name: String,
    },
    ReadyToRestart {
        commit: String,
        path: Option<String>,
    },
    Error(String),
}

impl Default for UpdateStatus {
    fn default() -> Self {
        Self::Idle
    }
}

pub struct AnvilUpdaterState {
    pub status: UpdateStatus,
    pub last_checked: Option<Instant>,
    pub dismissed: bool,
}

static STATE: OnceLock<Arc<Mutex<AnvilUpdaterState>>> = OnceLock::new();
static CHECKING: AtomicBool = AtomicBool::new(false);

pub fn state() -> Arc<Mutex<AnvilUpdaterState>> {
    STATE.get_or_init(|| {
        Arc::new(Mutex::new(AnvilUpdaterState {
            status: UpdateStatus::Idle,
            last_checked: None,
            dismissed: false,
        }))
    }).clone()
}

pub fn current_status() -> UpdateStatus {
    state().lock().unwrap_or_else(|e| e.into_inner()).status.clone()
}

pub fn dismiss() {
    let s = state();
    let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
    guard.dismissed = true;
}

pub fn check_now() {
    if CHECKING.swap(true, Ordering::SeqCst) {
        return;
    }

    std::thread::Builder::new()
        .name("anvil-update-check".into())
        .spawn(move || {
            let res = perform_check();
            let s = state();
            let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
            guard.last_checked = Some(Instant::now());
            match res {
                Ok(Some(status)) => {
                    guard.status = status;
                    guard.dismissed = false;
                }
                Ok(None) => {
                    if matches!(guard.status, UpdateStatus::Checking) {
                        guard.status = UpdateStatus::Idle;
                    }
                }
                Err(e) => {
                    eprintln!("anvil updater check error: {e}");
                }
            }
            CHECKING.store(false, Ordering::SeqCst);
        })
        .ok();
}

pub fn poll_tick() {
    let should_check = {
        let s = state();
        let guard = s.lock().unwrap_or_else(|e| e.into_inner());
        match guard.last_checked {
            None => true,
            Some(t) => t.elapsed() >= POLL_INTERVAL,
        }
    };
    if should_check {
        check_now();
    }
}

fn build_agent() -> ureq::Agent {
    net_trust::build_agent(
        net_trust::agent_config()
            .timeout_global(Some(Duration::from_secs(12)))
            .build()
    )
}

fn perform_check() -> Result<Option<UpdateStatus>, String> {
    let agent = build_agent();

    // 1. Check latest commit on main
    let commit_url = format!("https://api.github.com/repos/{REPO_OWNER}/{REPO_NAME}/commits/main");
    let resp = agent
        .get(&commit_url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Anvil-Code-Desktop")
        .call()
        .map_err(|e| format!("commit fetch error: {e}"))?;

    let body = resp.into_body().read_to_string().map_err(|e| format!("body read error: {e}"))?;

    let commit_json: Value = serde_json::from_str(&body).map_err(|e| format!("json parse error: {e}"))?;
    let latest_sha = commit_json["sha"].as_str().ok_or("no sha")?;
    let commit_msg = commit_json["commit"]["message"].as_str().unwrap_or("New update available");
    let first_line = commit_msg.lines().next().unwrap_or("Update").trim().to_string();

    let local_sha = crate::surfaces::updater::build_commit().unwrap_or("");
    let is_new_commit = if local_sha.is_empty() {
        // If local build has no commit, we still check releases or allow update
        false
    } else {
        !latest_sha.starts_with(local_sha) && !local_sha.starts_with(latest_sha)
    };

    // 2. Check releases for assets
    let rel_url = format!("https://api.github.com/repos/{REPO_OWNER}/{REPO_NAME}/releases");
    let rel_resp = agent
        .get(&rel_url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Anvil-Code-Desktop")
        .call();

    let mut download_url = None;
    let mut asset_name = None;

    if let Ok(resp) = rel_resp {
        if let Ok(rel_body) = resp.into_body().read_to_string() {
            if let Ok(releases) = serde_json::from_str::<Value>(&rel_body) {
                if let Some(arr) = releases.as_array() {
                    'outer: for rel in arr {
                        if let Some(assets) = rel["assets"].as_array() {
                            for a in assets {
                                let name = a["name"].as_str().unwrap_or("");
                                #[cfg(target_os = "windows")]
                                if name.ends_with(".exe") || name.ends_with(".zip") {
                                    download_url = a["browser_download_url"].as_str().map(String::from);
                                    asset_name = Some(name.to_string());
                                    break 'outer;
                                }
                                #[cfg(target_os = "macos")]
                                if name.ends_with(".dmg") || name.ends_with(".zip") || name.ends_with(".tar.gz") {
                                    download_url = a["browser_download_url"].as_str().map(String::from);
                                    asset_name = Some(name.to_string());
                                    break 'outer;
                                }
                                #[cfg(not(any(target_os = "windows", target_os = "macos")))]
                                if name.ends_with(".AppImage") || name.ends_with(".tar.gz") {
                                    download_url = a["browser_download_url"].as_str().map(String::from);
                                    asset_name = Some(name.to_string());
                                    break 'outer;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if is_new_commit || download_url.is_some() {
        let short = if latest_sha.len() >= 7 { &latest_sha[..7] } else { latest_sha };
        Ok(Some(UpdateStatus::Available {
            commit: latest_sha.to_string(),
            short_commit: short.to_string(),
            message: first_line,
            download_url,
            asset_name,
        }))
    } else {
        Ok(None)
    }
}

pub fn trigger_update_and_restart(tx: &mut rune::Tx) {
    let s = state();
    let current = {
        let guard = s.lock().unwrap_or_else(|e| e.into_inner());
        guard.status.clone()
    };

    match current {
        UpdateStatus::Available { commit, download_url, asset_name, .. } => {
            if let Some(url) = download_url {
                let name = asset_name.unwrap_or_else(|| "update.pkg".into());
                {
                    let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                    guard.status = UpdateStatus::Downloading { progress: 0.05, asset_name: name.clone() };
                }
                tx.animated();

                std::thread::Builder::new()
                    .name("anvil-update-dl".into())
                    .spawn(move || {
                        download_and_stage(&url, &name, &commit);
                    })
                    .ok();
            } else {
                // If it's a new commit without a binary asset on github releases,
                // we can trigger git pull if running in git repo or relaunch
                let _ = std::process::Command::new("git").args(["pull", "--rebase"]).status();
                crate::workspace::lifecycle::background_notice::relaunch(tx);
            }
        }
        UpdateStatus::ReadyToRestart { .. } => {
            crate::workspace::lifecycle::background_notice::relaunch(tx);
        }
        _ => {
            check_now();
        }
    }
}

fn download_and_stage(url: &str, asset_name: &str, commit: &str) {
    let agent = build_agent();
    let resp = match agent.get(url).call() {
        Ok(r) => r,
        Err(e) => {
            let s = state();
            let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
            guard.status = UpdateStatus::Error(format!("Download failed: {e}"));
            return;
        }
    };

    let temp_dir = std::env::temp_dir();
    let target_file = temp_dir.join(asset_name);
    let mut file = match std::fs::File::create(&target_file) {
        Ok(f) => f,
        Err(e) => {
            let s = state();
            let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
            guard.status = UpdateStatus::Error(format!("File create failed: {e}"));
            return;
        }
    };

    use std::io::Write;
    match resp.into_body().read_to_vec() {
        Ok(bytes) => {
            if let Err(e) = file.write_all(&bytes) {
                let s = state();
                let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                guard.status = UpdateStatus::Error(format!("Write failed: {e}"));
                return;
            }
        }
        Err(e) => {
            let s = state();
            let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
            guard.status = UpdateStatus::Error(format!("Download read failed: {e}"));
            return;
        }
    }

    #[cfg(target_os = "windows")]
    if asset_name.ends_with(".exe") {
        // Run the installer silently or staging
        let _ = std::process::Command::new(&target_file)
            .arg("/SILENT")
            .spawn();
    }

    let s = state();
    let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
    guard.status = UpdateStatus::ReadyToRestart {
        commit: commit.to_string(),
        path: Some(target_file.to_string_lossy().to_string()),
    };
}
