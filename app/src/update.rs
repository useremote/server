//! Remote Server updates itself with the verified updater it shares with Remote Connect (packages/update). The installer
//! is downloaded and checked first; then the server is stopped, its data is backed up and the installer runs, which
//! starts the server again. If the backup or starting the installer fails, the server is started again and nothing is
//! installed. A copy of the app outside the install folder runs the installer, so a failed install reopens the app,
//! which starts the server again.

use std::sync::{Mutex, PoisonError};

use remote_update::{Installer, SERVER, Trust, channel};
use serde_json::{Value, json};

const REPO: &str = "useremote/remote";
const VERSION: &str = env!("REMOTE_VERSION");

/// The installer the last check offered.
static FOUND: Mutex<Option<Installer>> = Mutex::new(None);

/// The release key sets embedded at build time, as Remote Connect embeds them.
fn trust() -> Trust<'static> {
    Trust {
        stable: Trust::pins(option_env!("REMOTE_RELEASE_PUBLIC_KEY"), option_env!("REMOTE_RELEASE_MLDSA65_PUBLIC_KEY")),
        prerelease: Trust::pins(option_env!("REMOTE_PRERELEASE_PUBLIC_KEY"), option_env!("REMOTE_PRERELEASE_MLDSA65_PUBLIC_KEY")),
    }
}

fn block<T>(work: impl Future<Output = Result<T, String>>) -> Result<T, String> {
    tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?.block_on(work)
}

/// `{"version": "1.3.0"}` when a newer release can be installed, `{"version": null}` when this is the newest.
pub fn check() -> Result<Value, String> {
    let trust = trust();
    let Some(following) = channel::build().filter(|_| trust.any()) else {
        return Err("This copy wasn't made by a release, so it can't update itself.".into());
    };
    let found = block(remote_update::newer(&SERVER, remote_update::system_tls()?, REPO, VERSION, following, &trust, None))?;
    let version = found.as_ref().map(|i| i.version.clone());
    *FOUND.lock().unwrap_or_else(PoisonError::into_inner) = found;
    Ok(json!({ "version": version }))
}

/// Stops the server, backs its data up and starts the installer. `cli` runs one CLI command; `launch` the installer.
fn apply(cli: impl Fn(&[&str]) -> Result<Value, String>, launch: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
    // --remember: the installer's last step starts it again, only if it was running.
    cli(&["stop", "--remember", "--json"])?;
    let done = cli(&["backup", "create", "--json"]).map_err(|e| format!("Couldn't back up first, so nothing was installed. {e}")).and_then(|_| launch());
    if done.is_err() {
        let _ = cli(&["resume", "--json"]);
    }
    done
}

/// The argument that makes a copy of the app run the installer: `--watch-update <installer> <app>`.
pub const WATCH: &str = "--watch-update";

/// Runs the installer as an update that reopens the app; if it fails, reopens the app that was there.
pub fn watch(installer: &str, app: &str) {
    watch_with(
        || std::process::Command::new(installer).args(["/P", "/UPDATE", "/R"]).status().is_ok_and(|s| s.success()),
        || {
            let _ = std::process::Command::new(app).arg("--minimized").spawn();
        },
    );
}

fn watch_with(install: impl FnOnce() -> bool, reopen: impl FnOnce()) {
    if !install() {
        reopen();
    }
}

/// Installs what [`check`] found. On success the installer is running and the app must close.
pub fn install(cli: impl Fn(&[&str]) -> Result<Value, String>) -> Result<(), String> {
    let installer = FOUND.lock().unwrap_or_else(PoisonError::into_inner).clone().ok_or("Check for updates again.")?;
    // Downloaded and checked while the server still runs, so it is down only for the install itself.
    let (folder, file) = block(installer.download(None))?;
    apply(cli, || {
        // Outside the install folder and under another name, so the installer can replace the app and doesn't close it.
        let app = std::env::current_exe().map_err(|e| format!("Couldn't start the installer: {e}"))?;
        let watcher = std::env::temp_dir().join("remote-server-update-watch.exe");
        std::fs::copy(&app, &watcher)
            .and_then(|_| std::process::Command::new(&watcher).arg(WATCH).arg(&file).arg(&app).spawn())
            .map(|_| ())
            .map_err(|e| format!("Couldn't start the installer: {e}"))
    })?;
    // The installer runs from this folder after the app has closed; the next start removes it.
    let _ = folder.keep();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn run(fail: &str) -> (Result<(), String>, Vec<String>) {
        let steps = RefCell::new(Vec::new());
        let done = apply(
            |args| {
                steps.borrow_mut().push(args[..args.len() - 1].join(" "));
                if args[0] == fail { Err("No.".into()) } else { Ok(Value::Null) }
            },
            || {
                steps.borrow_mut().push("install".into());
                if fail == "install" { Err("No.".into()) } else { Ok(()) }
            },
        );
        (done, steps.into_inner())
    }

    #[test]
    fn a_failed_install_reopens_the_app() {
        for (installed, reopens) in [(true, 0), (false, 1)] {
            let mut opened = 0;
            watch_with(|| installed, || opened += 1);
            assert_eq!(opened, reopens);
        }
    }

    #[test]
    fn the_server_is_stopped_and_backed_up_before_installing() {
        assert_eq!(run(""), (Ok(()), vec!["stop --remember".into(), "backup create".into(), "install".into()]));
    }

    #[test]
    fn a_failure_installs_nothing_and_starts_the_server_again() {
        let (done, steps) = run("stop");
        assert!(done.is_err() && steps == ["stop --remember"]);
        let (done, steps) = run("backup");
        assert!(done.unwrap_err().contains("nothing was installed"));
        assert_eq!(steps, ["stop --remember", "backup create", "resume"]);
        let (done, steps) = run("install");
        assert!(done.is_err());
        assert_eq!(steps, ["stop --remember", "backup create", "install", "resume"]);
    }
}
