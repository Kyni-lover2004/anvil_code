//! A moving release is usable only when its notes and its exact platform asset agree.
use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

use serde_json::Value;
use sha2::{Digest, Sha256};

const REPO: &str = "Kyni-lover2004/anvil_code";
const MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;

#[derive(Debug)]
pub(super) struct Asset {
    pub commit: String,
    pub name: String,
    url: String,
    pub(super) bytes: u64,
    sha256: String,
}

fn platform() -> Option<(&'static str, &'static str)> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("windows", "x86_64") => Some(("windows-latest", "-windows-x64-setup.exe")),
        ("windows", "aarch64") => Some(("windows-latest", "-windows-arm64-setup.exe")),
        ("macos", "aarch64") => Some(("macos-latest", "-macos-arm64.zip")),
        ("macos", "x86_64") => Some(("macos-latest", "-macos-x64.zip")),
        _ => None,
    }
}

fn field<'a>(body: &'a str, key: &str) -> Result<&'a str, String> {
    let prefix = format!("<!-- anvil-{key}:");
    body.lines()
        .find_map(|line| line.trim().strip_prefix(&prefix)?.strip_suffix(" -->"))
        .ok_or_else(|| format!("Release metadata missing: {key}"))
}

fn pick(
    rel: &Value,
    tag: &str,
    suffix: &str,
    local: &str,
    build: Option<u64>,
) -> Result<Option<Asset>, String> {
    if rel["tag_name"] != tag || rel["draft"] != false {
        return Err("Unexpected Anvil release".into());
    }
    let body = rel["body"].as_str().ok_or("Missing release details")?;
    let commit = field(body, "commit")?;
    if commit.len() != 40 || !commit.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("Invalid release commit".into());
    }
    if local.eq_ignore_ascii_case(commit) {
        return Ok(None);
    }
    let run = field(body, "build")?
        .parse::<u64>()
        .map_err(|_| "Invalid build number")?;
    if build.is_some_and(|b| run <= b) {
        return Ok(None);
    }
    let name = field(body, "asset")?;
    if !name.starts_with("Anvil-Code-")
        || !name.ends_with(suffix)
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
    {
        return Err("No compatible Anvil installer for this processor".into());
    }
    let sha256 = field(body, "sha256")?;
    if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid update checksum".into());
    }
    let asset = rel["assets"]
        .as_array()
        .and_then(|list| {
            list.iter()
                .find(|a| a["name"] == name && a["state"] == "uploaded")
        })
        .ok_or("Release upload is incomplete")?;
    let url = format!("https://github.com/{REPO}/releases/download/{tag}/{name}");
    if asset["browser_download_url"] != url
        || asset["digest"]
            .as_str()
            .is_some_and(|d| d != format!("sha256:{sha256}"))
    {
        return Err("Release changed during publication. Try again shortly.".into());
    }
    let bytes = asset["size"]
        .as_u64()
        .filter(|n| (1..=MAX_BYTES).contains(n))
        .ok_or("Invalid update size")?;
    Ok(Some(Asset {
        commit: commit.into(),
        name: name.into(),
        url,
        bytes,
        sha256: sha256.into(),
    }))
}

fn api(agent: &ureq::Agent, endpoint: &str) -> Result<Value, String> {
    let response = agent
        .get(format!("https://api.github.com/repos/{REPO}/{endpoint}"))
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Anvil-Code-Desktop")
        .call()
        .map_err(|e| format!("GitHub: {e}"))?;
    let body = response
        .into_body()
        .read_to_string()
        .map_err(|e| e.to_string())?;
    serde_json::from_str(&body).map_err(|e| e.to_string())
}

pub(super) fn check() -> Result<Option<Asset>, String> {
    let (tag, suffix) = platform().ok_or("Unsupported Anvil update platform")?;
    let local = crate::updater::build_commit().ok_or("Unknown installed build")?;
    let build = option_env!("ANVIL_BUILD_NUMBER").and_then(|s| s.parse().ok());
    let agent = net_trust::build_agent(
        net_trust::agent_config()
            .timeout_global(Some(Duration::from_secs(20)))
            .build(),
    );
    let rel = api(&agent, &format!("releases/tags/{tag}"))?;
    let Some(asset) = pick(&rel, tag, suffix, local, build)? else {
        return Ok(None);
    };
    // A manually packaged build has no workflow number. Never downgrade a local checkout.
    if build.is_none() {
        let comparison = api(
            &agent,
            &format!("compare/{local}...{}?per_page=1", asset.commit),
        )?;
        if comparison["status"] != "ahead" {
            return Ok(None);
        }
    }
    Ok(Some(asset))
}

pub(super) fn download(asset: &Asset, file: &Path) -> Result<(), String> {
    let agent = net_trust::build_agent(
        net_trust::with_external_buffers(net_trust::agent_config())
            .timeout_global(Some(Duration::from_secs(1800)))
            .build(),
    );
    let response = agent
        .get(&asset.url)
        .header("User-Agent", "Anvil-Code-Desktop")
        .call()
        .map_err(|e| format!("Download: {e}"))?;
    if response.status().as_u16() != 200 {
        return Err(format!("Download: HTTP {}", response.status()));
    }
    let mut reader = response.into_body().into_reader();
    let mut writer = std::fs::File::create_new(file).map_err(|e| e.to_string())?;
    copy_verified(&mut reader, &mut writer, asset, super::progress)?;
    writer.sync_all().map_err(|e| e.to_string())
}

fn copy_verified(
    reader: &mut dyn Read,
    writer: &mut dyn Write,
    asset: &Asset,
    progress: fn(u64),
) -> Result<(), String> {
    let mut buf = [0u8; 64 * 1024];
    let mut hasher = Sha256::new();
    let mut downloaded = 0;
    let mut previous = None;
    let mut last = std::time::Instant::now();
    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("Download: {e}"))?;
        if n == 0 {
            break;
        }
        downloaded += n as u64;
        if downloaded > asset.bytes {
            return Err("Update exceeds expected size".into());
        }
        writer.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        hasher.update(&buf[..n]);
        let percent = (downloaded * 100 / asset.bytes).min(99) as u8;
        if previous != Some(percent) || downloaded == asset.bytes || last.elapsed().as_millis() >= 250 {
            previous = Some(percent);
            last = std::time::Instant::now();
            progress(downloaded);
        }
    }
    super::send(super::Event::Phase(super::StageStep::Verifying));
    if downloaded != asset.bytes || format!("{:x}", hasher.finalize()) != asset.sha256 {
        return Err("Incomplete or changed update. Check the connection and retry.".into());
    }
    Ok(())
}
