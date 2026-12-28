//! Remote Server: the desktop window for the remote-server CLI.
//!
//! Every server action runs the CLI (cli/main.ts) with `--json` and hands its one JSON answer to the
//! window. The CLI is the single source of truth for starting, stopping, settings, diagnostics, backups and logs, and
//! keeps working when this app isn't running. The app adds what a CLI can't: native file dialogs, showing files in the
//! file manager, the notification area icon, staying open when its window closes, and how the window looks. The window
//! never passes a file path: file actions are typed operations whose paths come from the CLI or a native dialog.
//!
//! Node: REMOTE_SERVER_NODE, then `node/node.exe` beside the app (bundled by the installer, see docs/development.md), then
//! `node` from PATH. The CLI: REMOTE_SERVER_CLI, then `server/apps/server/cli/main.ts` beside the app (bundled), then
//! the checkout's cli/. One copy runs per Windows user: a second launch shows the first one's window.
//!
//! The window is native: the Kumo view in view/, drawn by kumo-native (src/shell.rs). Its commands arrive in
//! [`dispatch`], on threads of their own.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod look;
mod monitor;
mod path;
mod quit;
mod shell;
mod update;

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};

pub static KEEP_RUNNING: AtomicBool = AtomicBool::new(true);
pub static QUITTING: AtomicBool = AtomicBool::new(false);
pub const APP_ID: &str = env!("REMOTE_APP_ID");
/// "Remote Server", or "Remote Server (Dev)" for a build from dev (scripts/bundle.mjs).
pub const NAME: &str = env!("REMOTE_PRODUCT_NAME");

/// The CLI commands the window may run. `open` is left out: the app shows files itself.
const ALLOWED: &[&str] = &["start", "stop", "restart", "status", "setup", "diagnose", "fix", "backup", "db", "config", "version", "address", "domain", "certificate"];

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf))
}

/// Node: the copy bundled beside the app. A debug build also takes REMOTE_SERVER_NODE, then `node` from PATH; a
/// release build runs only the bundled one, so nothing on PATH or in the environment picks the program it starts.
fn node_path() -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if let Some(p) = std::env::var_os("REMOTE_SERVER_NODE") {
        return Ok(PathBuf::from(p));
    }
    let bundled = exe_dir().map(|d| d.join("node").join(if cfg!(windows) { "node.exe" } else { "node" }));
    match bundled {
        Some(p) if p.is_file() => Ok(p),
        _ if cfg!(debug_assertions) => Ok(PathBuf::from("node")),
        _ => Err("Remote Server's bundled Node is missing. Reinstall Remote Server.".into()),
    }
}

/// The CLI: the bundled server beside the app. A debug build also takes REMOTE_SERVER_CLI, then the checkout's.
fn cli_path() -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if let Some(p) = std::env::var_os("REMOTE_SERVER_CLI") {
        return Ok(PathBuf::from(p));
    }
    match exe_dir().map(|d| d.join("server").join("apps").join("server").join("cli").join("main.ts")) {
        Some(p) if p.is_file() => Ok(p),
        _ if cfg!(debug_assertions) => Ok(PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../cli/main.ts"))),
        _ => Err("Remote Server's bundled server files are missing. Reinstall Remote Server.".into()),
    }
}

/// A Windows program by its full path: explorer.exe from the Windows folder, the others from System32, so a program of
/// the same name earlier on PATH or in the working folder is never started. Elsewhere, the name.
fn system_program(name: &str) -> String {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::{GetSystemDirectoryW, GetWindowsDirectoryW};
        let mut buf = vec![0u16; 1024];
        // SAFETY: the buffer is as long as stated; the call writes at most that many characters.
        let n = unsafe {
            if name.eq_ignore_ascii_case("explorer.exe") { GetWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } else { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) }
        } as usize;
        if n > 0 && n < buf.len() {
            return Path::new(&String::from_utf16_lossy(&buf[..n])).join(name).to_string_lossy().into_owned();
        }
        // Never fall back to a bare name that PATH could answer.
        return format!(r"C:\Windows\{}{name}", if name.eq_ignore_ascii_case("explorer.exe") { "" } else { r"System32\" });
    }
    #[cfg(not(windows))]
    name.to_string()
}

/// The command line for the CLI, with a hidden console on Windows.
fn cli_command(args: &[String]) -> Result<Command, String> {
    let mut cmd = Command::new(node_path()?);
    cmd.arg(cli_path()?).args(args);
    if let Ok(exe) = std::env::current_exe() {
        // The CLI writes this into the sign-in entry, so start at sign-in opens the app rather than a console.
        cmd.env("REMOTE_SERVER_APP", exe);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    Ok(cmd)
}

fn run_cli(args: Vec<String>) -> Result<Value, String> {
    // A stop asked for here isn't something to recover from.
    if args.first().is_some_and(|a| a == "stop") {
        monitor::with_keeper(|k| k.stopped_on_request());
    }
    // Windows' question about the certificate comes from a program without a window, and would open behind this one.
    #[cfg(windows)]
    if args.first().is_some_and(|a| a == "certificate") {
        use windows_sys::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow};
        // SAFETY: no pointers. It only works while this app is in front, and Windows ends it at the next input.
        unsafe { AllowSetForegroundWindow(ASFW_ANY) };
    }
    run_cli_unchecked(cli_args(&args)?)
}

/// Runs the CLI with arguments Rust built itself (paths from a native dialog), past the window's checks.
fn run_cli_unchecked(args: Vec<String>) -> Result<Value, String> {
    let working = monitor::changes_the_server(&args).then(monitor::Working::new);
    // Force Quit stops the server: nothing starts it again behind its back.
    if working.is_some() && QUITTING.load(Ordering::SeqCst) {
        return Err(format!("{NAME} is closing."));
    }
    let out = cli_command(&args)?.output().map_err(|e| format!("Couldn't run the remote-server CLI with Node ({e}). Install Node 26, or reinstall Remote Server."))?;
    let text = String::from_utf8_lossy(&out.stdout);
    let last = text.lines().rev().find(|l| l.trim_start().starts_with('{')).unwrap_or("");
    let value: Value = serde_json::from_str(last).map_err(|_| {
        let err = String::from_utf8_lossy(&out.stderr);
        format!("The CLI gave no answer. {}", err.trim())
    })?;
    if value.get("ok").and_then(Value::as_bool) == Some(true) {
        Ok(value)
    } else {
        Err(value.get("error").and_then(Value::as_str).unwrap_or("The command failed.").to_string())
    }
}


// ---------- files ----------
//
// The window never names a path. Each file action is a typed operation whose path Rust gets from the CLI (the data
// folder, the database, the backups folder) or from a native dialog the person answers, so a compromised page can't
// open, reveal, read or write anything else.

/// A backup id as the CLI makes them (backup.ts).
fn is_backup_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("remote-") else { return false };
    let parts: Vec<&str> = rest.split('-').collect();
    let digits = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_digit());
    let kind = |s: &[&str]| matches!(s, ["manual"] | ["automatic"] | ["before", "restore"]);
    match parts.as_slice() {
        [d, t, tail @ ..] if digits(d, 8) && digits(t, 6) => match tail {
            [n, k @ ..] if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => kind(k),
            k => kind(k),
        },
        _ => false,
    }
}

/// Checks the window's arguments: a known command first, and `--json` added here, never by the window. Commands that
/// take a file path are refused: those go through the typed operations below.
fn cli_args(args: &[String]) -> Result<Vec<String>, String> {
    let first = args.first().ok_or("No command.")?;
    if !ALLOWED.contains(&first.as_str()) {
        return Err(format!("Not a Remote Server command: {first}"));
    }
    if args.iter().any(|a| a == "--data-dir" || a.starts_with("--data-dir=")) {
        return Err("The app always uses its own data folder.".into());
    }
    let words: Vec<&str> = args.iter().map(String::as_str).filter(|a| !a.starts_with("--")).collect();
    match words.as_slice() {
        ["backup", "export", ..] | ["diagnose", "export", ..] => return Err("The app doesn't write to a path from the window.".into()),
        ["backup", "restore", id, ..] if !is_backup_id(id) => return Err("Choose Restore from a file in the app's Backups.".into()),
        _ => {}
    }
    let mut out: Vec<String> = args.iter().filter(|a| a.as_str() != "--json").cloned().collect();
    out.push("--json".into());
    Ok(out)
}

fn cli_string(args: &[&str], key: &str) -> Result<String, String> {
    let value = run_cli(args.iter().map(|a| a.to_string()).collect())?;
    value.get(key).and_then(Value::as_str).map(str::to_string).ok_or_else(|| format!("The CLI didn't say where {key} is."))
}

/// The program and arguments that show a file selected in its folder.
fn reveal_command(path: &str) -> (String, Vec<String>) {
    if cfg!(windows) {
        (system_program("explorer.exe"), vec![format!("/select,{path}")])
    } else if cfg!(target_os = "macos") {
        ("open".into(), vec!["-R".into(), path.into()])
    } else {
        let folder = Path::new(path).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| path.into());
        ("xdg-open".into(), vec![folder])
    }
}

fn folder_command(path: &str) -> (String, Vec<String>) {
    if cfg!(windows) {
        (system_program("explorer.exe"), vec![path.into()])
    } else if cfg!(target_os = "macos") {
        ("open".into(), vec![path.into()])
    } else {
        ("xdg-open".into(), vec![path.into()])
    }
}

fn spawn_detached((program, args): (String, Vec<String>)) -> Result<(), String> {
    Command::new(&program).args(&args).spawn().map(|_| ()).map_err(|e| format!("Couldn't run {program}: {e}"))
}

/// Whether Windows has an app for this file's type.
#[cfg(windows)]
fn has_association(path: &str) -> bool {
    use windows_sys::Win32::UI::Shell::{ASSOCF_INIT_IGNOREUNKNOWN, ASSOCSTR_EXECUTABLE, AssocQueryStringW};
    let Some(ext) = Path::new(path).extension() else { return false };
    let ext: Vec<u16> = format!(".{}", ext.to_string_lossy()).encode_utf16().chain([0]).collect();
    let verb: Vec<u16> = "open".encode_utf16().chain([0]).collect();
    let mut len: u32 = 0;
    // SAFETY: null-terminated UTF-16 strings that live through the call; a null output buffer asks only for the length.
    let hr = unsafe { AssocQueryStringW(ASSOCF_INIT_IGNOREUNKNOWN as _, ASSOCSTR_EXECUTABLE, ext.as_ptr(), verb.as_ptr(), std::ptr::null_mut(), &mut len) };
    hr >= 0 && len > 1
}

/// What "Open file" runs: the associated app, Windows' Open with chooser when there is none, or a message.
fn open_file_plan(path: &str, associated: bool) -> Result<(String, Vec<String>), String> {
    if cfg!(windows) {
        if associated {
            Ok((system_program("explorer.exe"), vec![path.into()]))
        } else {
            Ok((system_program("rundll32.exe"), vec!["shell32.dll,OpenAs_RunDLL".into(), path.into()]))
        }
    } else if cfg!(target_os = "macos") {
        Ok(("open".into(), vec![path.into()]))
    } else if associated {
        Ok(("xdg-open".into(), vec![path.into()]))
    } else {
        Err("No app opens this file type. Install a SQLite viewer, such as DB Browser for SQLite.".into())
    }
}

/// The database must exist before anything opens or shows it: Explorer would otherwise open a default folder and
/// the Open with chooser would offer to open nothing.
fn existing_database(path: &str) -> Result<&str, String> {
    if Path::new(path).is_file() {
        Ok(path)
    } else {
        Err("There is no database yet. It is created when the server first records activity.".into())
    }
}

/// What "Open file" runs for the database and what it answers: "opened" (its app), or "open-with" (Windows asks).
fn open_database_plan(path: &str, associated: bool) -> Result<((String, Vec<String>), &'static str), String> {
    let path = existing_database(path)?;
    Ok((open_file_plan(path, associated)?, if associated { "opened" } else { "open-with" }))
}

/// Opens the activity database with its app. Answers "opened" or "open-with" (Windows asked which app to use).
fn open_database() -> Result<String, String> {
    let path = cli_string(&["db", "path"], "path")?;
    #[cfg(windows)]
    let associated = has_association(&path);
    #[cfg(not(windows))]
    let associated = true;
    let (command, answer) = open_database_plan(&path, associated)?;
    spawn_detached(command)?;
    Ok(answer.into())
}

/// Shows the activity database selected in its folder.
fn show_database() -> Result<(), String> {
    let path = cli_string(&["db", "path"], "path")?;
    spawn_detached(reveal_command(existing_database(&path)?))
}

fn open_data_folder() -> Result<(), String> {
    spawn_detached(folder_command(&cli_string(&["version"], "dataDir")?))
}

fn open_backups_folder() -> Result<(), String> {
    let dir = cli_string(&["backup", "list"], "dir")?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("Couldn't make {dir}: {e}"))?;
    spawn_detached(folder_command(&dir))
}

/// Copies a backup to a file the person chooses. Answers the file, or None when they cancel.
fn export_backup(id: String) -> Result<Option<String>, String> {
    if !is_backup_id(&id) {
        return Err("That isn't a backup.".into());
    }
    let Some(path) = shell::save_dialog(&format!("{id}.rsbak"), "Remote Server backup")? else { return Ok(None) };
    let args = vec!["backup".to_string(), "export".into(), id, path.to_string_lossy().into_owned(), "--json".into()];
    run_cli_unchecked(args).map(|v| v.get("file").and_then(Value::as_str).map(str::to_string))
}

/// The backup file the person picked last. It stays here, and the window only learns its name.
static PICKED: Mutex<Option<PathBuf>> = Mutex::new(None);

/// Keeps the file for [`restore_picked`] and answers its name, or None when the person cancelled.
fn keep_picked(path: Option<PathBuf>) -> Option<String> {
    let name = path.as_ref().map(|p| p.file_name().unwrap_or(p.as_os_str()).to_string_lossy().into_owned());
    *PICKED.lock().unwrap_or_else(|e| e.into_inner()) = path;
    name
}

/// Lets the person pick a backup file. Nothing is restored until they confirm it.
fn pick_backup_file() -> Result<Option<String>, String> {
    Ok(keep_picked(shell::open_dialog("Remote Server backup", "rsbak")?))
}

/// The command that restores the file they picked, once.
fn restore_picked() -> Result<Vec<String>, String> {
    let path = PICKED.lock().unwrap_or_else(|e| e.into_inner()).take().ok_or("Choose the backup file again.")?;
    Ok(vec!["backup".to_string(), "restore".into(), path.to_string_lossy().into_owned(), "--yes".into(), "--json".into()])
}

/// Whether the window may open this address: an https page, or the dashboard on this computer over http.
fn url_allowed(url: &str) -> bool {
    match url::Url::parse(url) {
        Ok(u) => match u.scheme() {
            "https" => u.host_str().is_some() && u.username().is_empty() && u.password().is_none(),
            "http" => matches!(u.host_str(), Some("localhost" | "127.0.0.1")) && u.username().is_empty() && u.password().is_none(),
            _ => false,
        },
        Err(_) => false,
    }
}

fn open_url(url: String) -> Result<(), String> {
    if !url_allowed(&url) {
        return Err("Only the dashboard's address opens from here.".into());
    }
    if cfg!(windows) {
        // rundll32 hands the URL to the default browser without a console or cmd's quoting rules.
        spawn_detached((system_program("rundll32.exe"), vec!["url.dll,FileProtocolHandler".into(), url]))
    } else if cfg!(target_os = "macos") {
        spawn_detached(("open".into(), vec![url]))
    } else {
        spawn_detached(("xdg-open".into(), vec![url]))
    }
}

fn set_keep_running(on: bool) {
    KEEP_RUNNING.store(on, Ordering::SeqCst);
}

fn install_update() -> Result<(), String> {
    // The server is stopped on purpose until the installer starts it again.
    let wanted = monitor::with_keeper(|k| {
        let wanted = k.wanted;
        k.stopped_on_request();
        wanted
    });
    // From stopping the server until the installer runs. The download before it leaves the server alone.
    let working = std::cell::OnceCell::new();
    let done = update::install(|args| {
        working.get_or_init(monitor::Working::new);
        run_cli_unchecked(args.iter().map(|a| a.to_string()).collect())
    });
    match done {
        Ok(()) => shell::exit(),
        Err(_) if wanted => monitor::with_keeper(|k| k.want(std::time::Instant::now())),
        Err(_) => {}
    }
    done
}

/// The view's commands, by name, with the arguments it sends. Runs on a thread of its own: it may block.
pub fn dispatch(cmd: &str, args: Value) -> Result<Value, String> {
    let text = |name: &str| args.get(name).and_then(Value::as_str).map(str::to_string).ok_or_else(|| format!("{cmd} needs {name}."));
    let to = |v: Result<_, String>| v.map(|x: Option<String>| x.map_or(Value::Null, Value::String));
    match cmd {
        "cli" => run_cli(serde_json::from_value(args.get("args").cloned().unwrap_or_default()).map_err(|_| "No command.".to_string())?),
        "open_database" => open_database().map(Value::String),
        "show_database" => show_database().map(|_| Value::Null),
        "open_data_folder" => open_data_folder().map(|_| Value::Null),
        "open_backups_folder" => open_backups_folder().map(|_| Value::Null),
        "export_backup" => to(export_backup(text("id")?)),
        "pick_backup_file" => to(pick_backup_file()),
        "restore_backup_file" => run_cli_unchecked(restore_picked()?),
        "open_url" => open_url(text("url")?).map(|_| Value::Null),
        "set_keep_running" => {
            set_keep_running(args.get("on").and_then(Value::as_bool).unwrap_or(true));
            Ok(Value::Null)
        }
        "set_appearance" => {
            let path = look::file().ok_or("Windows didn't say where app settings go.")?;
            look::save(&path, remote_ui::Appearance::parse(&text("appearance")?)).map(|_| Value::Null)
        }
        "set_auto_update" => {
            let path = look::file().ok_or("Windows didn't say where app settings go.")?;
            look::save_auto_update(&path, args.get("on").and_then(Value::as_bool).ok_or("Missing on")?).map(|_| Value::Null)
        }
        "status" => monitor::status(),
        "recovery_status" => Ok(json!(monitor::with_keeper(|k| k.recovery()))),
        "retry" => {
            monitor::with_keeper(|k| k.want(std::time::Instant::now()));
            Ok(Value::Null)
        }
        "check_update" => update::check(),
        "install_update" => install_update().map(|_| Value::Null),
        _ => Err(format!("Unknown command: {cmd}")),
    }
}

/// One running copy per Windows user. A second launch asks the first to show its window, unless it was started
/// minimized (at sign-in), and exits: two copies would each start the server and draw two icons. `Local\\` names are
/// this session's. The first copy answers on a second event once its window has been brought forward, so a copy that
/// hangs, or an event some other program made, is told apart from one that answered.
#[derive(Debug, PartialEq)]
enum Claim {
    First,
    Answered,
    NoAnswer,
}

#[cfg(windows)]
fn claim_instance(show_first: bool, wait: std::time::Duration, on_show: impl Fn(Box<dyn FnOnce() + Send>) + Send + 'static) -> Claim {
    use windows_sys::Win32::{
        Foundation::{ERROR_ALREADY_EXISTS, GetLastError, WAIT_OBJECT_0},
        System::Threading::{CreateEventW, INFINITE, SetEvent, WaitForSingleObject},
    };
    let name = instance_name();
    let wide = |n: &str| n.encode_utf16().chain([0]).collect::<Vec<u16>>();
    // SAFETY: NUL-terminated names and default security. The handles stay open for the life of the process.
    let (event, answer) = unsafe {
        let event = CreateEventW(std::ptr::null(), 0, 0, wide(&name).as_ptr());
        let exists = GetLastError() == ERROR_ALREADY_EXISTS;
        let answer = CreateEventW(std::ptr::null(), 0, 0, wide(&format!("{name}.shown")).as_ptr());
        if event.is_null() || answer.is_null() {
            return Claim::First; // Can't tell: run rather than refuse to start.
        }
        if exists {
            if !show_first {
                return Claim::Answered;
            }
            SetEvent(event);
            return if WaitForSingleObject(answer, wait.as_millis() as u32) == WAIT_OBJECT_0 { Claim::Answered } else { Claim::NoAnswer };
        }
        (event as usize, answer as usize)
    };
    std::thread::spawn(move || {
        // SAFETY: the handles are never closed while the process runs.
        while unsafe { WaitForSingleObject(event as _, INFINITE) } == 0 {
            on_show(Box::new(move || unsafe { SetEvent(answer as _); }));
        }
    });
    Claim::First
}

#[cfg(not(windows))]
fn claim_instance(_: bool, _: std::time::Duration, _: impl Fn(Box<dyn FnOnce() + Send>) + Send + 'static) -> Claim {
    Claim::First
}

/// Says that another copy runs but didn't answer. Only from main(), never from tests.
#[cfg(windows)]
fn tell_no_answer() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONWARNING, MB_OK, MessageBoxW};
    let text: Vec<u16> = "Remote Server is already running but didn't respond. End it in Task Manager, then open Remote Server again.".encode_utf16().chain([0]).collect();
    let title: Vec<u16> = "Remote Server".encode_utf16().chain([0]).collect();
    // SAFETY: NUL-terminated strings that live through the call.
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_OK | MB_ICONWARNING) };
}

#[cfg(not(windows))]
fn tell_no_answer() {}

/// The instance event's name. Test runs (REMOTE_SERVER_INSTANCE) use their own.
fn instance_name() -> String {
    match std::env::var("REMOTE_SERVER_INSTANCE") {
        Ok(suffix) if cfg!(debug_assertions) && !suffix.is_empty() => format!("Local\\dev.remote.server.open.{suffix}"),
        _ => "Local\\dev.remote.server.open".into(),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // The copy that watches an update (update.rs): no window and no claim on the one running copy.
    if let [flag, installer, app] = args.as_slice()
        && flag == update::WATCH
    {
        return update::watch(installer, app);
    }
    // The installer and the uninstaller (installer-hooks.nsh): no window either.
    if let [flag] = args.as_slice()
        && (flag == path::ADD || flag == path::REMOVE)
    {
        std::process::exit(if path::change(flag == path::ADD).is_ok() { 0 } else { 1 });
    }
    let minimized = args.iter().any(|a| a == "--minimized");
    let autostart = args.iter().any(|a| a == "--autostart");
    let claim = claim_instance(!minimized, std::time::Duration::from_secs(5), shell::show_for_second_instance);
    match claim {
        Claim::First => {}
        Claim::Answered => return,
        Claim::NoAnswer => return tell_no_answer(),
    }
    // Installers from earlier updates.
    std::thread::spawn(|| remote_update::clean_stale(&remote_update::SERVER));
    let started = shell::run(minimized, look::file().map(|f| look::load(&f)).unwrap_or_default(), move || {
        // Started at sign-in: bring the server up whether or not the window shows.
        std::thread::spawn(move || {
            // An upgrade that stopped the server and didn't get it running again. A failure is retried like any other.
            if run_cli_unchecked(vec!["resume".into(), "--json".into()]).is_err() {
                monitor::with_keeper(|k| k.want(std::time::Instant::now()));
            }
            monitor::keep(autostart)
        });
    });
    if let Err(e) = started {
        eprintln!("Remote Server could not start: {e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_with_paths_are_refused_from_the_window() {
        let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(cli_args(&v(&["backup", "export", "remote-20261218-093000-manual", r"C:\Users\x\evil.rsbak"])).is_err());
        assert!(cli_args(&v(&["diagnose", "export", r"C:\Windows\x.json"])).is_err());
        assert!(cli_args(&v(&["backup", "restore", r"\\server\share\x.rsbak", "--yes"])).is_err());
        assert!(cli_args(&v(&["backup", "restore", "../x.rsbak"])).is_err());
        assert!(cli_args(&v(&["status", "--data-dir", r"C:\other"])).is_err());
        assert!(cli_args(&v(&["status", "--data-dir=C:\\other"])).is_err());
        assert!(cli_args(&v(&["backup", "restore", "remote-20261218-093000-manual", "--yes"])).is_ok());
        assert!(cli_args(&v(&["backup", "restore", "remote-20261218-093000-2-before-restore", "--yes"])).is_ok());
        assert!(cli_args(&v(&["diagnose"])).is_ok());
    }

    #[test]
    fn a_picked_backup_is_restored_once_and_only_its_name_leaves() {
        assert!(restore_picked().is_err());
        assert_eq!(keep_picked(Some(PathBuf::from("C:/Users/you/Old backups/Fall.rsbak"))).as_deref(), Some("Fall.rsbak"));
        assert_eq!(restore_picked().unwrap(), ["backup", "restore", "C:/Users/you/Old backups/Fall.rsbak", "--yes", "--json"]);
        assert!(restore_picked().is_err(), "confirmed once, restored once");
        keep_picked(Some(PathBuf::from("Fall.rsbak")));
        assert_eq!(keep_picked(None), None);
        assert!(restore_picked().is_err(), "nothing picked the second time");
    }

    #[test]
    fn backup_ids() {
        assert!(is_backup_id("remote-20261218-093000-manual"));
        assert!(is_backup_id("remote-20261218-093000-automatic"));
        assert!(is_backup_id("remote-20261218-093000-12-before-restore"));
        assert!(!is_backup_id("remote-20261218-093000-other"));
        assert!(!is_backup_id("remote-2026121-093000-manual"));
        assert!(!is_backup_id("C:\\x.rsbak"));
        assert!(!is_backup_id("remote-20261218-093000-manual/../../x"));
    }

    #[test]
    fn only_known_commands_run_and_json_is_added_here() {
        assert_eq!(cli_args(&["status".into()]).unwrap(), vec!["status", "--json"]);
        assert_eq!(cli_args(&["backup".into(), "list".into(), "--json".into()]).unwrap(), vec!["backup", "list", "--json"]);
        assert!(cli_args(&["open".into(), "data".into()]).is_err());
        assert!(cli_args(&["node".into()]).is_err());
        assert!(cli_args(&[]).is_err());
        assert!(cli_args(&["logs".into()]).is_err());
    }

    #[test]
    fn file_commands() {
        let db = r"C:\Data\auth.json.activity.sqlite";
        if cfg!(windows) {
            assert_eq!(reveal_command(db), (system_program("explorer.exe"), vec![format!("/select,{db}")]));
            assert!(Path::new(&system_program("explorer.exe")).is_absolute() && Path::new(&system_program("rundll32.exe")).is_file());
            assert_eq!(open_file_plan(db, true).unwrap(), (system_program("explorer.exe"), vec![db.to_string()]));
            assert_eq!(open_file_plan(db, false).unwrap(), (system_program("rundll32.exe"), vec!["shell32.dll,OpenAs_RunDLL".to_string(), db.to_string()]));
            assert_eq!(folder_command(r"C:\Data").0, system_program("explorer.exe"));
        }
    }

    #[test]
    fn the_database_opens_only_once_it_exists() {
        let dir = std::env::temp_dir().join(format!("remote-server-db-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("auth.json.activity.sqlite");
        let path = db.to_string_lossy().into_owned();
        let _ = std::fs::remove_file(&db);
        assert!(open_database_plan(&path, true).unwrap_err().contains("no database yet"));
        assert!(existing_database(&path).is_err(), "show in folder waits for the file too");
        assert!(existing_database(&dir.to_string_lossy()).is_err(), "a folder isn't the database");
        std::fs::write(&db, b"SQLite format 3\0").unwrap();
        let (command, answer) = open_database_plan(&path, true).unwrap();
        assert_eq!(answer, "opened");
        assert_eq!(command, open_file_plan(&path, true).unwrap());
        if cfg!(windows) {
            // No app for the type: Windows' Open with chooser, never an error or a guess.
            let (command, answer) = open_database_plan(&path, false).unwrap();
            assert_eq!(answer, "open-with");
            assert_eq!(command, (system_program("rundll32.exe"), vec!["shell32.dll,OpenAs_RunDLL".to_string(), path.clone()]));
            assert_eq!(reveal_command(existing_database(&path).unwrap()), (system_program("explorer.exe"), vec![format!("/select,{path}")]));
        } else if !cfg!(target_os = "macos") {
            assert!(open_database_plan(&path, false).unwrap_err().contains("SQLite viewer"));
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn association_lookup_tells_known_from_unknown_types() {
        assert!(!has_association(r"C:\x\file.remote-no-such-type-7f3a"), "an unregistered type has no app");
        assert!(!has_association(r"C:\x\no-extension"), "no extension, no app");
        // Every Windows install opens .txt files.
        assert!(has_association(r"C:\x\notes.txt"));
    }

    #[cfg(windows)]
    #[test]
    fn a_second_copy_hands_over_to_the_first_and_notices_no_answer() {
        use std::{sync::{Arc, atomic::AtomicUsize}, time::Duration};
        // SAFETY of the environment change: this test is the only one that reads REMOTE_SERVER_INSTANCE.
        unsafe { std::env::set_var("REMOTE_SERVER_INSTANCE", format!("test.{}", std::process::id())) };
        let shown = Arc::new(AtomicUsize::new(0));
        let answering = Arc::new(AtomicBool::new(true));
        let (counter, answers) = (shown.clone(), answering.clone());
        let first = claim_instance(true, Duration::from_secs(5), move |answer| {
            counter.fetch_add(1, Ordering::SeqCst);
            if answers.load(Ordering::SeqCst) { answer(); }
        });
        assert_eq!(first, Claim::First);
        assert_eq!(claim_instance(false, Duration::from_secs(5), |_| {}), Claim::Answered, "a minimized second copy exits without asking");
        assert_eq!(claim_instance(true, Duration::from_secs(5), |_| {}), Claim::Answered, "the first copy answered");
        answering.store(false, Ordering::SeqCst);
        assert_eq!(claim_instance(true, Duration::from_millis(300), |_| {}), Claim::NoAnswer, "a first copy that doesn't answer is noticed");
        assert_eq!(shown.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn open_url_only_allows_the_dashboard() {
        assert!(open_url("file:///C:/Windows".into()).is_err());
        assert!(open_url("javascript:alert(1)".into()).is_err());
        assert!(open_url("http://example.com".into()).is_err());
        assert!(!url_allowed("http://localhost:@evil.example/"), "user info can't smuggle another host");
        assert!(!url_allowed("http://localhost.evil.example:5173/"));
        assert!(url_allowed("http://localhost:5173/#setup=ABCD-EFGH"));
        assert!(url_allowed("https://192.168.1.20:5173/#setup=ABCD"));
        assert!(url_allowed("https://localhost:5173/#setup=ABCD"));
        assert!(!url_allowed("https://user:pw@192.168.1.20/"));
    }
}
