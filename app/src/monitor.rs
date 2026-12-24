//! What the server is doing, and keeping it running.
//!
//! [`status`] answers the window from the server's own files: the CLI (Node) runs only when something changed, such as
//! the server starting or stopping or a settings file being written. [`keep`] looks every [`CHECK_EVERY`] and starts
//! the server again after a failed start, a crash or a change of this computer's network address.

use std::collections::VecDeque;
use std::net::{Ipv4Addr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError, atomic::{AtomicUsize, Ordering}};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};

/// The server writes server-status.json every 5 seconds; older than this and it isn't serving (lifecycle.ts).
const STATUS_STALE: Duration = Duration::from_secs(30);
/// data-dir.ts LOCK_STALE_MS.
const LOCK_STALE: Duration = Duration::from_secs(60);

pub const CHECK_EVERY: Duration = Duration::from_secs(5);
/// Waits between tries to start. After the last one the app says so and stops trying.
const BACKOFF: [Duration; 4] = [Duration::from_secs(5), Duration::from_secs(15), Duration::from_secs(45), Duration::from_secs(120)];
const RESTART_WINDOW: Duration = Duration::from_secs(10 * 60);
const RESTARTS_PER_WINDOW: usize = 3;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

// ---------- status from files ----------

#[derive(Debug, Default, PartialEq)]
struct Live {
    state: &'static str,
    pid: u32,
    /// The running server's own report (server-status.json).
    report: Value,
}

fn modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).ok()?.modified().ok()
}

struct Record {
    modified: SystemTime,
    body: Value,
}

fn read(path: &Path) -> Option<Record> {
    Some(Record {
        modified: modified(path)?,
        body: serde_json::from_slice(&std::fs::read(path).ok()?).ok()?,
    })
}

fn process_id(record: &Record) -> Option<u32> {
    u32::try_from(record.body["pid"].as_u64()?).ok().filter(|&pid| pid != 0)
}

fn state_of(lock: Option<Record>, report: Option<Record>, now: SystemTime, host: &str, living: bool) -> Live {
    let stopped = Live { state: "stopped", ..Default::default() };
    let age = |r: &Record| now.duration_since(r.modified).unwrap_or_default();
    let Some(lock) = lock else { return stopped };
    let Some(pid) = process_id(&lock) else { return stopped };
    let here = lock.body["host"].as_str().is_some_and(|h| h.eq_ignore_ascii_case(host));
    if !living || !here || age(&lock) > LOCK_STALE {
        return stopped;
    }
    match report.filter(|r| age(r) <= STATUS_STALE && process_id(r) == Some(pid)) {
        Some(r) => Live { state: "running", pid, report: r.body },
        None => Live { state: "starting", pid, report: Value::Null },
    }
}

fn observe(dir: &Path) -> Live {
    let lock = read(&dir.join("dashboard.lock"));
    let pid = lock.as_ref().and_then(process_id);
    let report = pid.and_then(|_| read(&dir.join("server-status.json")));
    state_of(lock, report, SystemTime::now(), &sys::hostname(), pid.is_some_and(sys::alive))
}

/// What makes the CLI's last answer out of date.
#[derive(Debug, PartialEq)]
struct Key {
    state: &'static str,
    pid: u32,
    origin: String,
    files: [Option<SystemTime>; 4],
}

fn key(dir: &Path, live: &Live, value: &Value) -> Key {
    cache_key(live, value, |name| modified(&dir.join(name)))
}

fn cache_key(live: &Live, value: &Value, time: impl Fn(&str) -> Option<SystemTime>) -> Key {
    Key {
        state: live.state,
        pid: live.pid,
        origin: live.report["origin"].as_str().unwrap_or_default().into(),
        files: [
            time("server.json"),
            time("server-exit.json"),
            time("address.json"),
            if value["setupCode"].is_null() { None } else { time("auth.json") },
        ],
    }
}

// The server can stop between the first CLI answer and the first file read.
fn reusable(known: &Key, now: &Key, value: &Value) -> bool {
    now == known && (now.state != "stopped" || value["state"] == "stopped")
}

fn percent(part: f64, whole: f64) -> Value {
    if whole > 0.0 { json!(((part / whole * 1000.0).round() / 10.0).min(100.0)) } else { Value::Null }
}

/// The last CLI answer with what changes while the server runs, as system.ts resources works it out.
fn patched(value: &Value, live: &Live, dir: &Path) -> Value {
    let mut out = value.clone();
    let running = live.state != "stopped";
    let number = |name: &str| live.report[name].as_f64();
    out["connected"] = json!(live.report["connected"].as_u64().unwrap_or(0));
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get()) as f64;
    out["cpuPercent"] = number("cpu").filter(|_| running).map_or(Value::Null, |c| percent(c, 100.0 * cores));
    out["memoryPercent"] = number("rss").filter(|_| running).map_or(Value::Null, |r| percent(r, sys::memory()));
    out["diskPercent"] = sys::disk(dir).map_or(Value::Null, |(free, total)| percent(total - free, total));
    out
}

/// The answer to `remote-server status`, from the files when nothing changed since the CLI last said it.
pub fn status() -> Result<Value, String> {
    let value = look_up()?;
    *lock(&DIR) = value["dataDir"].as_str().map(PathBuf::from);
    *lock(&STATE) = value["state"].as_str().unwrap_or_default().into();
    show_power();
    Ok(value)
}

fn look_up() -> Result<Value, String> {
    static CACHE: Mutex<Option<(Key, Value)>> = Mutex::new(None);
    let mut cache = lock(&CACHE);
    let mut before = None;
    if let Some((known, value)) = &*cache {
        let dir = Path::new(value["dataDir"].as_str().unwrap_or_default());
        let live = observe(dir);
        let now = key(dir, &live, value);
        if reusable(known, &now, value) {
            return Ok(patched(value, &live, dir));
        }
        before = Some(now);
    }
    let value = crate::run_cli(vec!["status".into()])?;
    let dir = Path::new(value["dataDir"].as_str().unwrap_or_default()).to_path_buf();
    // Read before the CLI ran where possible, so a change while it ran is seen next time.
    let known = before.unwrap_or_else(|| key(&dir, &observe(&dir), &value));
    *cache = Some((known, value.clone()));
    Ok(value)
}

// ---------- the notification area's Start or Stop ----------

/// Where the server keeps its files, and what it was doing at the last look.
static DIR: Mutex<Option<PathBuf>> = Mutex::new(None);
static STATE: Mutex<String> = Mutex::new(String::new());
/// Commands running now that start or stop the server.
static WORKING: AtomicUsize = AtomicUsize::new(0);

/// The menu's first entry.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Power {
    /// Start rather than Stop.
    pub starts: bool,
    pub enabled: bool,
}

impl Power {
    pub fn label(self) -> &'static str {
        if self.starts { "Start" } else { "Stop" }
    }
}

/// `state` is empty before the first look.
pub fn power(state: &str, working: bool) -> Power {
    Power { starts: state != "running", enabled: !working && matches!(state, "running" | "stopped") }
}

fn show_power() {
    static SHOWN: Mutex<Option<Power>> = Mutex::new(None);
    // Held while it is sent, so the last one sent is the newest.
    let mut shown = lock(&SHOWN);
    let now = power(&lock(&STATE), working() || crate::QUITTING.load(Ordering::SeqCst));
    if *shown != Some(now) {
        *shown = Some(now);
        crate::shell::show_power(now);
    }
}

/// Whether a command starts or stops the server.
pub fn changes_the_server(args: &[String]) -> bool {
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["start" | "stop" | "restart" | "resume", ..] | ["backup", "restore", ..] => true,
        ["fix", "start-server" | "restart-server", ..] | ["domain", "disconnect", ..] => true,
        ["diagnose", rest @ ..] => rest.contains(&"--fix"),
        ["setup", rest @ ..] => rest.contains(&"--start"),
        _ => false,
    }
}

pub fn working() -> bool {
    WORKING.load(Ordering::SeqCst) > 0
}

/// Held while the server is being started or stopped. The menu waits until the state after it is known.
pub struct Working(());

impl Working {
    pub fn new() -> Self {
        WORKING.fetch_add(1, Ordering::SeqCst);
        show_power();
        Working(())
    }
}

impl Drop for Working {
    fn drop(&mut self) {
        std::thread::spawn(|| {
            let _ = status();
            WORKING.fetch_sub(1, Ordering::SeqCst);
            show_power();
        });
    }
}

/// Tells commands still running not to start the server any more (lifecycle.ts `quitSince`).
pub fn note_quit() {
    if let Some(dir) = lock(&DIR).clone() {
        let _ = std::fs::write(dir.join("app.quit"), "{}");
    }
}

/// The server's process now, starting or running. None before the first look.
pub fn server_process() -> Option<Option<u32>> {
    let dir = lock(&DIR).clone()?;
    Some(observe(&dir).pid).map(|pid| (pid != 0).then_some(pid))
}

// ---------- keeping it running ----------

/// What the window shows about a server that should run and doesn't.
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct Recovery {
    /// Why it isn't running, once the app has stopped trying.
    pub problem: Option<String>,
    pub retrying: bool,
}

#[derive(Debug, PartialEq)]
pub enum Do {
    Nothing,
    Start,
    Restart,
    /// Stopped trying: say why.
    Tell,
}

/// One look at the server.
pub struct Seen<'a> {
    pub state: &'a str,
    pub crashed: bool,
    /// The address it listens on is no longer this computer's.
    pub address_gone: bool,
    /// It listens on this computer only, though the network now has this address for it.
    pub address_new: Option<Ipv4Addr>,
}

#[derive(Default)]
pub struct Keeper {
    /// The server should be running: started at sign-in or seen running, and not stopped on request since.
    pub wanted: bool,
    seen_running: bool,
    failures: usize,
    next_try: Option<Instant>,
    crashes: VecDeque<Instant>,
    address_strikes: u32,
    moved_to: Option<Ipv4Addr>,
    problem: Option<String>,
}

impl Keeper {
    /// Starts it, and keeps trying: at sign-in, and from the window's Try again.
    pub fn want(&mut self, now: Instant) {
        self.wanted = true;
        self.failures = 0;
        self.problem = None;
        self.next_try = Some(now);
    }

    /// Stopped from the window.
    pub fn stopped_on_request(&mut self) {
        self.wanted = false;
        self.seen_running = false;
        self.next_try = None;
        self.problem = None;
    }

    pub fn recovery(&self) -> Recovery {
        Recovery { problem: self.problem.clone(), retrying: self.wanted && self.failures > 0 }
    }

    pub fn step(&mut self, seen: Seen, now: Instant) -> Do {
        match seen.state {
            "running" => {
                *self = Keeper { wanted: true, seen_running: true, crashes: std::mem::take(&mut self.crashes), moved_to: self.moved_to, address_strikes: self.address_strikes, ..Default::default() };
                let new = seen.address_new.filter(|a| self.moved_to != Some(*a));
                if !seen.address_gone && new.is_none() {
                    self.address_strikes = 0;
                    return Do::Nothing;
                }
                // Twice in a row, so a network that is reconnecting is left to settle.
                self.address_strikes += 1;
                if self.address_strikes < 2 {
                    return Do::Nothing;
                }
                self.address_strikes = 0;
                self.moved_to = seen.address_new;
                Do::Restart
            }
            "stopped" => {
                if std::mem::take(&mut self.seen_running) {
                    if !seen.crashed {
                        self.stopped_on_request();
                    } else {
                        while self.crashes.front().is_some_and(|t| now.duration_since(*t) >= RESTART_WINDOW) {
                            self.crashes.pop_front();
                        }
                        if self.crashes.len() >= RESTARTS_PER_WINDOW {
                            self.wanted = false;
                            self.problem = Some("It stopped three times in ten minutes, so it wasn't started again.".into());
                            return Do::Tell;
                        }
                        self.crashes.push_back(now);
                        self.next_try = Some(now);
                    }
                }
                if self.wanted && self.next_try.is_some_and(|t| t <= now) {
                    self.next_try = None;
                    return Do::Start;
                }
                Do::Nothing
            }
            _ => Do::Nothing,
        }
    }

    /// A start or restart failed. Do::Tell once there are no tries left.
    pub fn failed(&mut self, error: String, now: Instant) -> Do {
        self.wanted = true;
        match BACKOFF.get(self.failures) {
            Some(wait) => {
                self.failures += 1;
                self.next_try = Some(now + *wait);
                Do::Nothing
            }
            None => {
                self.wanted = false;
                self.problem = Some(error);
                Do::Tell
            }
        }
    }
}

pub static KEEPER: Mutex<Option<Keeper>> = Mutex::new(None);

pub fn with_keeper<T>(f: impl FnOnce(&mut Keeper) -> T) -> T {
    f(lock(&KEEPER).get_or_insert_with(Keeper::default))
}

/// The server's first listening address, from "ip:port, 127.0.0.1:port".
fn listen_address(listen: &str) -> Option<Ipv4Addr> {
    listen.split(',').next()?.trim().rsplit_once(':')?.0.parse().ok()
}

/// Whether this computer no longer has the address: nothing can be bound to it.
fn gone(address: Ipv4Addr) -> bool {
    !address.is_loopback() && UdpSocket::bind((address, 0)).is_err_and(|e| e.kind() == std::io::ErrorKind::AddrNotAvailable)
}

/// The private address this computer reaches its network from. Connecting a UDP socket sends nothing.
fn network_address() -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    match socket.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(a) if a.is_private() => Some(a),
        _ => None,
    }
}

fn look(status: &Value) -> Seen<'_> {
    let dir = Path::new(status["dataDir"].as_str().unwrap_or_default());
    let report = observe(dir).report;
    let listening = listen_address(report["listen"].as_str().unwrap_or_default());
    let home = status["mode"].as_str() == Some("lan");
    Seen {
        state: status["state"].as_str().unwrap_or_default(),
        crashed: status["stoppedUnexpectedly"].as_bool() == Some(true),
        address_gone: home && listening.is_some_and(gone),
        address_new: network_address().filter(|_| home && listening.is_some_and(|a| a.is_loopback())),
    }
}

/// The notification for a new address, once for each.
fn tell_new_address() {
    static TOLD: Mutex<String> = Mutex::new(String::new());
    let Ok(status) = status() else { return };
    if status["addressChangedFrom"].is_null() {
        return;
    }
    let origin = status["origin"].as_str().unwrap_or_default();
    let mut told = lock(&TOLD);
    if *told != origin {
        *told = origin.into();
        crate::shell::notify("This server's address changed", "Pair your devices with it again.");
    }
}

fn tell(problem: &str) {
    crate::shell::notify("Remote Server isn't running", problem.lines().next().unwrap_or_default());
}

fn act(todo: Do) {
    let command = match todo {
        Do::Nothing => return,
        Do::Tell => return tell(&with_keeper(|k| k.recovery().problem).unwrap_or_default()),
        Do::Start => "start",
        Do::Restart => "restart",
    };
    match crate::run_cli(vec![command.into()]) {
        Ok(_) => tell_new_address(),
        Err(e) => {
            let next = with_keeper(|k| k.failed(e, Instant::now()));
            act(next);
        }
    }
}

/// Runs for as long as the app does. `start` brings the server up first (started at sign-in).
pub fn keep(start: bool) {
    if start {
        with_keeper(|k| k.want(Instant::now()));
    }
    while !crate::QUITTING.load(Ordering::SeqCst) {
        if let Ok(status) = status() {
            let seen = look(&status);
            let todo = with_keeper(|k| k.step(seen, Instant::now()));
            act(todo);
        }
        std::thread::sleep(CHECK_EVERY);
    }
}

#[cfg(windows)]
mod sys {
    use std::path::Path;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, STILL_ACTIVE},
        Storage::FileSystem::GetDiskFreeSpaceExW,
        System::{
            SystemInformation::{ComputerNameDnsHostname, GetComputerNameExW, GlobalMemoryStatusEx, MEMORYSTATUSEX},
            Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        },
    };

    pub fn hostname() -> String {
        let mut buf = [0u16; 256];
        let mut len = buf.len() as u32;
        // SAFETY: the buffer is as long as stated; on success len is the characters written.
        let ok = unsafe { GetComputerNameExW(ComputerNameDnsHostname, buf.as_mut_ptr(), &mut len) } != 0;
        if ok { String::from_utf16_lossy(&buf[..len as usize]) } else { String::new() }
    }

    pub fn alive(pid: u32) -> bool {
        // SAFETY: a query-only handle, closed here.
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return false;
            }
            let mut code = 0;
            let ok = GetExitCodeProcess(process, &mut code) != 0;
            CloseHandle(process);
            ok && code == STILL_ACTIVE as u32
        }
    }

    /// Physical memory in bytes.
    pub fn memory() -> f64 {
        // SAFETY: a plain struct with its size set, filled by the call.
        unsafe {
            let mut m: MEMORYSTATUSEX = std::mem::zeroed();
            m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
            if GlobalMemoryStatusEx(&mut m) == 0 { 0.0 } else { m.ullTotalPhys as f64 }
        }
    }

    /// Free and total bytes of the drive holding `path`.
    pub fn disk(path: &Path) -> Option<(f64, f64)> {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
        let (mut total, mut free) = (0u64, 0u64);
        // SAFETY: a NUL-terminated path and two out numbers.
        let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), std::ptr::null_mut(), &mut total, &mut free) } != 0;
        ok.then_some((free as f64, total as f64))
    }
}

/// Windows is the only platform the app ships for; elsewhere the server reads as stopped.
#[cfg(not(windows))]
mod sys {
    pub fn hostname() -> String {
        String::new()
    }
    pub fn alive(_: u32) -> bool {
        false
    }
    pub fn memory() -> f64 {
        0.0
    }
    pub fn disk(_: &std::path::Path) -> Option<(f64, f64)> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../cli/tests/server-state.json")).unwrap()
    }

    #[test]
    fn shared_server_states() {
        let data = fixture();
        assert_eq!(LOCK_STALE.as_millis() as u64, data["lockStaleMs"]);
        assert_eq!(STATUS_STALE.as_millis() as u64, data["statusStaleMs"]);
        for row in data["cases"].as_array().unwrap() {
            let mut f = data["defaults"].clone();
            f.as_object_mut().unwrap().extend(row.as_object().unwrap().clone());
            let time = |key: &str| SystemTime::UNIX_EPOCH + Duration::from_millis(f[key].as_u64().unwrap());
            let record = |key: &str, stamp| {
                let body = match &f[key] {
                    Value::Null => return None,
                    Value::String(raw) => serde_json::from_str(raw).ok()?,
                    body => body.clone(),
                };
                Some(Record { modified: time(stamp), body })
            };
            let live = state_of(record("lock", "lockTime"), record("report", "reportTime"),
                time("now"), f["host"].as_str().unwrap(), f["living"].as_bool().unwrap());
            let expected = row.get("window").unwrap_or(&row["state"]);
            assert_eq!(live.state, expected, "{}", row["name"]);
            assert_eq!(live.pid, if expected == "stopped" { 0 } else { f["lock"]["pid"].as_u64().unwrap() as u32 });
            if row["exit"]["requested"] == true {
                let mut keeper = Keeper::default();
                let now = Instant::now();
                keeper.step(seen("running", false), now);
                assert_eq!(keeper.step(seen(live.state, false), now), Do::Nothing);
            }
            assert_eq!(live.report, if expected == "running" { f["report"].clone() } else { Value::Null });
        }
    }

    #[test]
    fn changes_that_need_another_cli_answer() {
        for row in fixture()["cache"].as_array().unwrap() {
            let mut live = Live { state: "running", pid: 7, report: json!({"origin": "home"}) };
            let known = cache_key(&live, row, |_| None);
            if row["state"] == "starting" { live.state = "starting"; }
            if let Some(pid) = row["pid"].as_u64() { live.pid = pid as u32; }
            for field in ["origin", "connected"] {
                if !row[field].is_null() { live.report[field] = row[field].clone(); }
            }
            let now = cache_key(&live, row, |name| (row["file"] == name).then_some(SystemTime::UNIX_EPOCH));
            assert_eq!(!reusable(&known, &now, &json!({"state": "running"})), row["refresh"], "{row}");
        }
    }

    #[test]
    fn the_menu_follows_the_server() {
        let shown = |state, working| { let p = power(state, working); (p.label(), p.enabled) };
        assert_eq!(shown("running", false), ("Stop", true));
        assert_eq!(shown("stopped", false), ("Start", true));
        assert_eq!(shown("running", true), ("Stop", false), "stopping");
        assert_eq!(shown("stopped", true), ("Start", false), "starting");
        assert_eq!(shown("starting", false), ("Start", false), "started outside the app");
        assert_eq!(shown("", false), ("Start", false), "not known yet");
        let changes = |a: &str| changes_the_server(&a.split(' ').map(String::from).collect::<Vec<_>>());
        for command in ["start", "stop --json", "stop --remember --json", "restart --firewall", "resume --json", "setup --mode local --start", "backup restore x --yes", "fix restart-server --yes", "domain disconnect", "diagnose --fix"] {
            assert!(changes(command), "{command}");
        }
        for command in ["status", "backup create", "setup --mode local", "config set port 1", "diagnose"] {
            assert!(!changes(command), "{command}");
        }
    }

    #[test]
    fn stopped_before_the_first_cache_read() {
        let live = Live { state: "stopped", ..Default::default() };
        let key = cache_key(&live, &Value::Null, |_| None);
        assert!(!reusable(&key, &key, &json!({"state": "running"})));
        assert!(reusable(&key, &key, &json!({"state": "stopped"})));
    }

    fn seen(state: &'static str, crashed: bool) -> Seen<'static> {
        Seen { state, crashed, address_gone: false, address_new: None }
    }

    #[cfg(windows)]
    #[test]
    fn state_comes_from_the_lock_and_a_recent_report() {
        let dir = std::env::temp_dir().join(format!("remote-server-observe-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(observe(&dir).state, "stopped");
        let pid = std::process::id();
        std::fs::write(dir.join("dashboard.lock"), json!({ "pid": pid, "host": sys::hostname() }).to_string()).unwrap();
        assert_eq!(observe(&dir).state, "starting");
        std::fs::write(dir.join("server-status.json"), json!({ "pid": pid, "connected": 2, "cpu": 50.0, "rss": 1.0 }).to_string()).unwrap();
        let live = observe(&dir);
        assert_eq!((live.state, live.pid), ("running", pid));
        let out = patched(&json!({ "name": "pc", "setupCode": null }), &live, &dir);
        assert_eq!((out["connected"].as_u64(), out["name"].as_str()), (Some(2), Some("pc")));
        assert!(out["cpuPercent"].as_f64().unwrap() > 0.0 && out["diskPercent"].as_f64().unwrap() > 0.0);
        let first = key(&dir, &live, &out);
        std::fs::write(dir.join("server.json"), "{}").unwrap();
        assert_ne!(key(&dir, &live, &out), first, "a settings change asks the CLI again");
        std::fs::write(dir.join("dashboard.lock"), json!({ "pid": pid, "host": "another-computer" }).to_string()).unwrap();
        assert_eq!(observe(&dir).state, "stopped");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// How long one look at a running server takes: `cargo test --release probe_cost -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn probe_cost() {
        let dir = std::path::PathBuf::from(std::env::var("REMOTE_PROBE_DIR").expect("a running server's data folder"));
        let value = json!({ "setupCode": null });
        let start = Instant::now();
        for _ in 0..1000 {
            let live = observe(&dir);
            std::hint::black_box((key(&dir, &live, &value), patched(&value, &live, &dir)));
        }
        println!("{} looks in {:?} ({})", 1000, start.elapsed(), observe(&dir).state);
    }

    #[test]
    fn failed_starts_wait_longer_and_then_say_why() {
        let mut k = Keeper::default();
        let mut now = Instant::now();
        k.want(now);
        for wait in BACKOFF {
            assert_eq!(k.step(seen("stopped", false), now), Do::Start);
            assert_eq!(k.failed("Port 5173 is in use.".into(), now), Do::Nothing);
            assert!(k.recovery().retrying);
            assert_eq!(k.step(seen("stopped", false), now + wait - Duration::from_secs(1)), Do::Nothing);
            now += wait;
        }
        assert_eq!(k.step(seen("stopped", false), now), Do::Start);
        assert_eq!(k.failed("Port 5173 is in use.".into(), now), Do::Tell);
        assert_eq!(k.recovery().problem.as_deref(), Some("Port 5173 is in use."));
        assert_eq!(k.step(seen("stopped", false), now + Duration::from_secs(600)), Do::Nothing);
        assert_eq!(k.step(seen("running", false), now), Do::Nothing);
        assert!(k.recovery().problem.is_none());
    }

    #[test]
    fn crashes_restart_three_times_and_a_requested_stop_is_left_alone() {
        let mut k = Keeper::default();
        let t = Instant::now();
        let at = |s: u64| t + Duration::from_secs(s);
        assert_eq!(k.step(seen("stopped", true), t), Do::Nothing, "down when the app started");
        for i in 0..3 {
            assert_eq!(k.step(seen("running", false), at(i * 60)), Do::Nothing);
            assert_eq!(k.step(seen("stopped", true), at(i * 60 + 5)), Do::Start);
        }
        k.step(seen("running", false), at(200));
        assert_eq!(k.step(seen("stopped", true), at(205)), Do::Tell, "a fourth crash in ten minutes");
        assert_eq!(k.step(seen("stopped", true), at(210)), Do::Nothing);
        k.step(seen("running", false), at(220));
        assert_eq!(k.step(seen("stopped", false), at(225)), Do::Nothing, "a stop someone asked for");
        assert_eq!(k.step(seen("stopped", true), at(230)), Do::Nothing);
    }

    #[test]
    fn a_changed_address_restarts_once_it_has_held() {
        let mut k = Keeper::default();
        let t = Instant::now();
        let gone = || Seen { address_gone: true, ..seen("running", false) };
        assert_eq!(k.step(gone(), t), Do::Nothing);
        assert_eq!(k.step(seen("running", false), t), Do::Nothing, "it came back");
        assert_eq!(k.step(gone(), t), Do::Nothing);
        assert_eq!(k.step(gone(), t), Do::Restart);
        let new = || Seen { address_new: Some(Ipv4Addr::new(192, 168, 1, 30)), ..seen("running", false) };
        assert_eq!(k.step(new(), t), Do::Nothing);
        assert_eq!(k.step(new(), t), Do::Restart);
        assert_eq!(k.step(new(), t), Do::Nothing, "not again for the same address");
        assert_eq!(k.step(new(), t), Do::Nothing);
        assert_eq!(listen_address("192.168.1.30:5173, 127.0.0.1:5173"), Some(Ipv4Addr::new(192, 168, 1, 30)));
        assert!(!super::gone(Ipv4Addr::LOCALHOST));
        assert!(super::gone(Ipv4Addr::new(192, 0, 2, 7)));
    }
}
