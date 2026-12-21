//! Background GitHub release and commit polling updater for Anvil Code.
//!
//! Checks https://api.github.com/repos/Kyni-lover2004/anvil_code/commits/main
//! and /releases for newer builds, streams platform packages cleanly, and applies
//! staged updates on restart across Windows, macOS, and Linux.

use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;

const REPO_OWNER: &str = "Kyni-lover2004";
const REPO_NAME: &str = "anvil_code";
const POLL_INTERVAL: Duration = Duration::from_secs(120);
const API_TIMEOUT: Duration = Duration::from_secs(12);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);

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
static WAKER: OnceLock<Mutex<Option<rune::Waker>>> = OnceLock::new();

pub fn state() -> Arc<Mutex<AnvilUpdaterState>> {
    STATE
        .get_or_init(|| {
            Arc::new(Mutex::new(AnvilUpdaterState {
                status: UpdateStatus::Idle,
                last_checked: None,
                dismissed: false,
            }))
        })
        .clone()
}

pub fn sync_waker(waker: Option<rune::Waker>) {
    if waker.is_none() {
        return;
    }
    let lock = WAKER.get_or_init(|| Mutex::new(None));
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = waker;
    }
}

fn wake_ui() {
    let Some(lock) = WAKER.get() else { return };
    let waker = lock.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(wake) = waker {
        wake();
    }
}

pub fn current_status() -> UpdateStatus {
    state()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .status
        .clone()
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
            {
                let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                guard.last_checked = Some(Instant::now());
                let busy = matches!(
                    guard.status,
                    UpdateStatus::Downloading { .. } | UpdateStatus::ReadyToRestart { .. }
                );
                if !busy {
                    match res {
                        Ok(Some(status)) => {
                            let same_commit = matches!(
                                (&guard.status, &status),
                                (
                                    UpdateStatus::Available { commit: old_c, .. },
                                    UpdateStatus::Available { commit: new_c, .. }
                                ) if old_c == new_c
                            );
                            if !same_commit {
                                guard.status = status;
                                guard.dismissed = false;
                            }
                        }
                        Ok(None) => {
                            guard.status = UpdateStatus::Idle;
                        }
                        Err(e) => {
                            eprintln!("anvil updater check error: {e}");
                        }
                    }
                }
            }
            CHECKING.store(false, Ordering::SeqCst);
            wake_ui();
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

fn build_api_agent() -> ureq::Agent {
    net_trust::build_agent(
        net_trust::agent_config()
            .timeout_global(Some(API_TIMEOUT))
            .build(),
    )
}

fn build_download_agent() -> ureq::Agent {
    net_trust::build_agent(
        net_trust::with_external_buffers(net_trust::agent_config())
            .timeout_global(Some(DOWNLOAD_TIMEOUT))
            .build(),
    )
}

/// Priority rank for release assets on the current OS (`None` when incompatible).
/// Lower values are preferred (e.g., native setup `.exe` on Windows, `.zip` bundle on macOS).
fn asset_platform_rank(name: &str) -> Option<u8> {
    let name = name.to_ascii_lowercase();
    #[cfg(target_os = "windows")]
    {
        if name.contains("mac") || name.contains("darwin") || name.contains("linux") {
            return None;
        }
        if name.ends_with(".exe") {
            return Some(0);
        }
        if name.ends_with(".zip") {
            return Some(1);
        }
        None
    }
    #[cfg(target_os = "macos")]
    {
        if !(name.contains("mac") || name.contains("darwin") || name.contains("osx")) {
            return None;
        }
        let is_arm = cfg!(target_arch = "aarch64");
        let arch_mismatch = (is_arm && (name.contains("x64") || name.contains("x86_64") || name.contains("intel")))
            || (!is_arm && (name.contains("arm64") || name.contains("aarch64")));
        if arch_mismatch {
            return None;
        }
        if name.ends_with(".zip") {
            return Some(0);
        }
        if name.ends_with(".dmg") {
            return Some(1);
        }
        if name.ends_with(".tar.gz") {
            return Some(2);
        }
        None
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if name.contains("windows") || name.contains("mac") || name.contains("darwin") {
            return None;
        }
        if name.ends_with(".appimage") {
            return Some(0);
        }
        if name.ends_with(".tar.gz") {
            return Some(1);
        }
        None
    }
}

fn pick_platform_asset(releases: &[Value]) -> Option<(String, String)> {
    let mut best: Option<(u8, String, String)> = None;
    for rel in releases {
        let Some(assets) = rel["assets"].as_array() else { continue };
        for asset in assets {
            let Some(name) = asset["name"].as_str() else { continue };
            let Some(rank) = asset_platform_rank(name) else { continue };
            let Some(url) = asset["browser_download_url"].as_str() else { continue };
            if best.as_ref().is_none_or(|(best_rank, _, _)| rank < *best_rank) {
                best = Some((rank, url.to_owned(), name.to_owned()));
            }
        }
        if best.is_some() {
            break;
        }
    }
    best.map(|(_, url, name)| (url, name))
}

fn commits_match(a: &str, b: &str) -> bool {
    !a.is_empty()
        && !b.is_empty()
        && (a.eq_ignore_ascii_case(b)
            || a.to_ascii_lowercase().starts_with(&b.to_ascii_lowercase())
            || b.to_ascii_lowercase().starts_with(&a.to_ascii_lowercase()))
}

fn perform_check() -> Result<Option<UpdateStatus>, String> {
    let local_sha = crate::surfaces::updater::build_commit().unwrap_or("");
    if local_sha.is_empty() {
        return Ok(None);
    }

    let agent = build_api_agent();

    let commit_url = format!("https://api.github.com/repos/{REPO_OWNER}/{REPO_NAME}/commits/main");
    let resp = agent
        .get(&commit_url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Anvil-Code-Desktop")
        .call()
        .map_err(|e| format!("commit fetch error: {e}"))?;

    let body = resp
        .into_body()
        .read_to_string()
        .map_err(|e| format!("body read error: {e}"))?;

    let commit_json: Value = serde_json::from_str(&body).map_err(|e| format!("json parse error: {e}"))?;
    let latest_sha = commit_json["sha"].as_str().ok_or("no sha")?;
    if commits_match(latest_sha, local_sha) {
        return Ok(None);
    }

    let commit_msg = commit_json["commit"]["message"]
        .as_str()
        .unwrap_or("New update available");
    let first_line = commit_msg.lines().next().unwrap_or("Update").trim().to_string();

    let rel_url = format!("https://api.github.com/repos/{REPO_OWNER}/{REPO_NAME}/releases");
    let rel_resp = agent
        .get(&rel_url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Anvil-Code-Desktop")
        .call();

    let mut picked: Option<(String, String)> = None;
    if let Ok(resp) = rel_resp
        && let Ok(rel_body) = resp.into_body().read_to_string()
        && let Ok(releases) = serde_json::from_str::<Value>(&rel_body)
        && let Some(arr) = releases.as_array()
    {
        picked = pick_platform_asset(arr);
    }

    let Some((download_url, asset_name)) = picked else {
        return Ok(None);
    };

    let short = if latest_sha.len() >= 7 {
        &latest_sha[..7]
    } else {
        latest_sha
    };
    Ok(Some(UpdateStatus::Available {
        commit: latest_sha.to_string(),
        short_commit: short.to_string(),
        message: first_line,
        download_url: Some(download_url),
        asset_name: Some(asset_name),
    }))
}

pub fn trigger_update_and_restart(tx: &mut rune::Tx) {
    let s = state();
    let current = {
        let guard = s.lock().unwrap_or_else(|e| e.into_inner());
        guard.status.clone()
    };

    match current {
        UpdateStatus::Available {
            commit,
            download_url: Some(url),
            asset_name,
            ..
        } => {
            let name = asset_name.unwrap_or_else(|| "update.pkg".into());
            {
                let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                guard.status = UpdateStatus::Downloading {
                    progress: 0.01,
                    asset_name: name.clone(),
                };
            }
            tx.animated();

            std::thread::Builder::new()
                .name("anvil-update-dl".into())
                .spawn(move || {
                    download_and_stage(&url, &name, &commit);
                    wake_ui();
                })
                .ok();
        }
        UpdateStatus::ReadyToRestart { path: Some(staged), .. } => {
            if let Err(err) = apply_staged_and_restart(&staged, tx) {
                let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                guard.status = UpdateStatus::Error(err);
                wake_ui();
            }
        }
        UpdateStatus::ReadyToRestart { path: None, .. } => {
            crate::workspace::lifecycle::background_notice::relaunch(tx);
        }
        UpdateStatus::Error(_) => {
            {
                let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                guard.status = UpdateStatus::Checking;
            }
            check_now();
        }
        _ => {
            check_now();
        }
    }
}

fn set_error(msg: String) {
    let s = state();
    let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
    guard.status = UpdateStatus::Error(msg);
}

fn stage_dir_for(commit: &str) -> PathBuf {
    let short: String = commit
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect();
    let tag = if short.is_empty() { "latest" } else { &short };
    std::env::temp_dir().join("anvil-code-update").join(tag)
}

fn download_and_stage(url: &str, asset_name: &str, commit: &str) {
    let safe_name = Path::new(asset_name)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("update.pkg");

    let stage_dir = stage_dir_for(commit);
    let _ = std::fs::remove_dir_all(&stage_dir);
    if let Err(e) = std::fs::create_dir_all(&stage_dir) {
        set_error(format!("Stage dir failed: {e}"));
        return;
    }

    let target_file = stage_dir.join(safe_name);
    let file = match std::fs::File::create(&target_file) {
        Ok(f) => f,
        Err(e) => {
            set_error(format!("File create failed: {e}"));
            return;
        }
    };

    let agent = build_download_agent();
    let resp = match agent
        .get(url)
        .header("User-Agent", "Anvil-Code-Desktop")
        .call()
    {
        Ok(r) => r,
        Err(e) => {
            set_error(format!("Download failed: {e}"));
            return;
        }
    };

    let total_bytes = resp
        .headers()
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .filter(|&n| n > 0);

    let mut reader = resp.into_body().into_reader();
    let mut writer = BufWriter::new(file);
    let mut buf = [0u8; 64 * 1024];
    let mut downloaded: u64 = 0;
    let mut last_reported: f32 = 0.0;

    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if let Err(e) = writer.write_all(&buf[..n]) {
                    set_error(format!("Write failed: {e}"));
                    return;
                }
                downloaded += n as u64;
                if let Some(total) = total_bytes {
                    let pct = (downloaded as f32 / total as f32).clamp(0.01, 0.99);
                    if pct - last_reported >= 0.02 {
                        last_reported = pct;
                        let s = state();
                        let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
                        guard.status = UpdateStatus::Downloading {
                            progress: pct,
                            asset_name: safe_name.to_string(),
                        };
                        drop(guard);
                        wake_ui();
                    }
                }
            }
            Err(e) => {
                set_error(format!("Download read failed: {e}"));
                return;
            }
        }
    }

    if downloaded == 0 {
        set_error("Downloaded update archive was empty".into());
        return;
    }

    if let Err(e) = writer.flush() {
        set_error(format!("Flush failed: {e}"));
        return;
    }
    drop(writer);

    let staged_path = match prepare_platform_stage(&stage_dir, &target_file, safe_name) {
        Ok(path) => path,
        Err(e) => {
            set_error(e);
            return;
        }
    };

    let s = state();
    let mut guard = s.lock().unwrap_or_else(|e| e.into_inner());
    guard.status = UpdateStatus::ReadyToRestart {
        commit: commit.to_string(),
        path: Some(staged_path.to_string_lossy().to_string()),
    };
}

fn prepare_platform_stage(
    stage_dir: &Path,
    downloaded: &Path,
    safe_name: &str,
) -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        if safe_name.to_ascii_lowercase().ends_with(".zip") {
            let unpacked = stage_dir.join("unpacked");
            std::fs::create_dir_all(&unpacked)
                .map_err(|e| format!("Failed to create unpack dir: {e}"))?;
            let status = std::process::Command::new("/usr/bin/ditto")
                .args(["-x", "-k"])
                .arg(downloaded)
                .arg(&unpacked)
                .status()
                .map_err(|e| format!("Failed to unpack update: {e}"))?;
            if !status.success() {
                return Err(format!("Unpack failed with status {status}"));
            }
            return find_macos_app(&unpacked)
                .ok_or_else(|| "Unpacked macOS archive does not contain an .app bundle".to_owned());
        }
    }
    #[cfg(target_os = "linux")]
    {
        if safe_name.to_ascii_lowercase().ends_with(".appimage") {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(meta) = std::fs::metadata(downloaded) {
                let mut perms = meta.permissions();
                perms.set_mode(0o755);
                let _ = std::fs::set_permissions(downloaded, perms);
            }
        }
    }
    let _ = (stage_dir, safe_name);
    Ok(downloaded.to_path_buf())
}

#[cfg(target_os = "macos")]
fn find_macos_app(root: &Path) -> Option<PathBuf> {
    let preferred = root.join("Anvil Code.app");
    if preferred.join("Contents/MacOS/opencode-desktop").is_file() {
        return Some(preferred);
    }
    let entries = std::fs::read_dir(root).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("app")
            && path.join("Contents/MacOS").is_dir()
        {
            return Some(path);
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn current_app_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    for ancestor in exe.ancestors() {
        if ancestor.extension().and_then(|e| e.to_str()) == Some("app") {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

fn apply_staged_and_restart(staged: &str, tx: &mut rune::Tx) -> Result<(), String> {
    let staged_path = Path::new(staged);
    if !staged_path.exists() {
        return Err("Staged update file no longer exists".into());
    }

    #[cfg(target_os = "windows")]
    {
        let lower = staged.to_ascii_lowercase();
        if lower.ends_with(".exe") {
            std::process::Command::new(staged_path)
                .args(["--silent", "--launch"])
                .spawn()
                .map_err(|e| format!("Failed to start installer: {e}"))?;
            crate::workspace::lifecycle::background_notice::mark_relaunch();
            tx.quit();
            return Ok(());
        }
        let _ = harness_log::reveal(staged);
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        if staged_path.extension().and_then(|e| e.to_str()) == Some("app")
            && let Some(dest_app) = current_app_bundle()
        {
            let stage_root = staged_path
                .parent()
                .and_then(|p| p.parent())
                .unwrap_or(staged_path);
            let pid = std::process::id().to_string();
            let script = r#"
pid="$1"; src="$2"; dst="$3"; stage="$4"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 60 ]; do
  sleep 0.2
  i=$((i + 1))
done
/usr/bin/xattr -cr "$src" 2>/dev/null || true
bak="${dst}.updating-bak"
rm -rf "$bak"
if mv "$dst" "$bak" && mv "$src" "$dst"; then
  rm -rf "$bak" "$stage"
  /usr/bin/open -n "$dst"
else
  [ ! -e "$dst" ] && [ -e "$bak" ] && mv "$bak" "$dst" || true
fi
"#;
            std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(script)
                .arg("anvil-macos-update")
                .arg(&pid)
                .arg(staged_path)
                .arg(&dest_app)
                .arg(stage_root)
                .spawn()
                .map_err(|e| format!("Failed to launch update helper: {e}"))?;
            crate::workspace::lifecycle::background_notice::mark_relaunch();
            tx.quit();
            return Ok(());
        }
        let _ = harness_log::reveal(staged);
        return Ok(());
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if let Ok(appimage) = std::env::var("APPIMAGE")
            && staged.to_ascii_lowercase().ends_with(".appimage")
            && !appimage.is_empty()
        {
            let pid = std::process::id().to_string();
            let script = r#"
pid="$1"; src="$2"; dst="$3"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 60 ]; do
  sleep 0.2
  i=$((i + 1))
done
chmod +x "$src" && mv -f "$src" "$dst" && "$dst" &
"#;
            std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(script)
                .arg("anvil-linux-update")
                .arg(&pid)
                .arg(staged_path)
                .arg(&appimage)
                .spawn()
                .map_err(|e| format!("Failed to launch Linux updater: {e}"))?;
            crate::workspace::lifecycle::background_notice::mark_relaunch();
            tx.quit();
            return Ok(());
        }
        let _ = harness_log::reveal(staged);
        Ok(())
    }
}
