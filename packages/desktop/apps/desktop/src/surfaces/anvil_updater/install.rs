use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::release::{self, Asset};

#[derive(Debug)]
pub(super) struct Stage {
    pub version: String,
    package: PathBuf,
    destination: PathBuf,
    root: PathBuf,
}

pub(super) fn prepare(asset: &Asset) -> Result<Stage, String> {
    let (parent, destination) = location()?;
    let nonce = getrandom::u64().map_err(|e| e.to_string())?;
    let root = parent.join(format!(".anvil-stage-{nonce:016x}"));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(&root)
        .map_err(|e| format!("Cannot update in {}: {e}", parent.display()))?;
    let archive = root.join(&asset.name);
    let result = release::download(asset, &archive).and_then(|()| unpack(&archive, &root, asset));
    match result {
        Ok(package) => Ok(Stage {
            version: asset.commit[..8].to_owned(),
            package,
            destination,
            root,
        }),
        Err(err) => {
            fs::remove_dir_all(&root).ok();
            Err(err)
        }
    }
}

#[cfg(target_os = "macos")]
fn location() -> Result<(PathBuf, PathBuf), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let app = exe
        .ancestors()
        .find(|p| p.extension().is_some_and(|s| s == "app"))
        .ok_or("Launch Anvil Code from its installed .app bundle")?;
    if app
        .components()
        .any(|c| c.as_os_str() == "AppTranslocation")
    {
        return Err("Move Anvil Code to Applications before updating".into());
    }
    // Keep both renames on one volume. A read-only installation fails before quitting.
    Ok((
        app.parent().ok_or("No installation folder")?.to_owned(),
        app.to_owned(),
    ))
}

#[cfg(windows)]
fn location() -> Result<(PathBuf, PathBuf), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("No installation folder")?;
    if !dir.join("opencode-cli.exe").is_file()
        || !dir.join("opencode-cli.version").is_file()
        || !dir.join("opencode-desktop.exe").is_file()
    {
        return Err("Run Anvil Code from a complete installation".into());
    }
    win_install::InstallLocation::resolve(&crate::launch::product(), Some(dir), true)?
        .ok_or("Anvil installation is unavailable")?;
    let cache = crate::dirs::updates().ok_or("Anvil update cache unavailable")?;
    fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    // A running Windows installer cannot delete itself. Retire only old Anvil setup files.
    if let Ok(entries) = fs::read_dir(&cache) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if !name
                .to_str()
                .and_then(|s| s.strip_prefix(".anvil-stage-"))
                .is_some_and(|s| s.len() == 16 && s.bytes().all(|c| c.is_ascii_hexdigit()))
                || !entry
                    .file_type()
                    .is_ok_and(|t| t.is_dir() && !t.is_symlink())
                || !entry
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|age| age.as_secs() > 86400)
            {
                continue;
            }
            if let Ok(files) = fs::read_dir(entry.path()) {
                for file in files.flatten() {
                    if file
                        .file_name()
                        .to_str()
                        .is_some_and(|s| s.starts_with("Anvil-Code-") && s.ends_with("-setup.exe"))
                        && file.file_type().is_ok_and(|t| t.is_file())
                    {
                        fs::remove_file(file.path()).ok();
                    }
                }
            }
            fs::remove_dir(entry.path()).ok();
        }
    }
    Ok((cache, dir.to_owned()))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn location() -> Result<(PathBuf, PathBuf), String> {
    Err("Unsupported update platform".into())
}

#[cfg(target_os = "macos")]
fn unpack(archive: &Path, root: &Path, asset: &Asset) -> Result<PathBuf, String> {
    let output = root.join("unpacked");
    super::send(super::Event::Phase(super::StageStep::Unpacking));
    let status = Command::new("/usr/bin/ditto")
        .args(["-x", "-k"])
        .arg(archive)
        .arg(&output)
        .status()
        .map_err(|e| e.to_string())?;
    let app = output.join("Anvil Code.app");
    if !status.success()
        || app.is_symlink()
        || !app.join("Contents/MacOS/opencode-desktop").is_file()
        || !app.join("Contents/Resources/opencode-cli").is_file()
    {
        return Err("Incomplete Anvil Code.app bundle".into());
    }
    let stamp = fs::read_to_string(app.join("Contents/Resources/anvil-commit"))
        .map_err(|e| e.to_string())?;
    if stamp.trim() != asset.commit {
        return Err("Anvil build stamp does not match the release".into());
    }
    super::send(super::Event::Phase(super::StageStep::Verifying));
    let status = Command::new("/usr/bin/codesign")
        .args([
            "--verify",
            "--deep",
            "--strict",
            "-R=identifier com.anvilcode.desktop",
        ])
        .arg(&app)
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("Bundle signature check failed".into());
    }
    fs::remove_file(archive).map_err(|e| e.to_string())?;
    Ok(app)
}

#[cfg(not(target_os = "macos"))]
fn unpack(archive: &Path, _: &Path, _: &Asset) -> Result<PathBuf, String> {
    Ok(archive.to_owned())
}

#[cfg(target_os = "macos")]
fn helper(stage: &Stage) -> Command {
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(include_str!("swap.sh"))
        .arg("anvil-update")
        .arg(std::process::id().to_string())
        .arg(&stage.package)
        .arg(&stage.destination)
        .arg(&stage.root);
    cmd
}

#[cfg(windows)]
fn helper(stage: &Stage) -> Command {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    let mut cmd = Command::new(&stage.package);
    cmd.env_remove("__COMPAT_LAYER")
        .creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS)
        .args(["--updated", "--force-run", "--dir"])
        .arg(&stage.destination)
        .arg("--log")
        .arg(stage.root.with_file_name("anvil-update-install.log"));
    cmd
}

#[cfg(any(windows, target_os = "macos"))]
pub(super) fn launch(stage: &Stage) -> Result<(), String> {
    if !stage.package.exists() || !stage.destination.is_dir() {
        return Err("Update package or installation is missing".into());
    }
    let logs = crate::dirs::updates().ok_or("Anvil update cache unavailable")?;
    fs::create_dir_all(&logs).map_err(|e| e.to_string())?;
    let log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(logs.join("anvil-update-helper.log"))
        .map_err(|e| e.to_string())?;
    helper(stage)
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(log)
        .spawn()
        .map_err(|e| format!("Cannot start update helper: {e}"))?;
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(super) fn launch(_: &Stage) -> Result<(), String> {
    Err("Unsupported update platform".into())
}
