//! The Remote Server window, drawn natively with Kumo (kumo-native). Every server action runs the remote-server CLI
//! through [`Server`]; the app adds file dialogs, folders, the browser and a status it reads without Node. Calls run off the window thread through
//! [`Spawn`], so the same views run in the app and in tests with fixtures.
//!
//! Four pages: Home, Backups, Settings and Diagnostics. Status every 3 seconds while the window shows,
//! diagnostics at start, switches applied at once, network settings saved together, and toasts for what happened.

pub mod address;
pub mod fmt;
pub mod info;
pub mod types;
mod view;
mod backup_schedule;

use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
pub use types::*;

pub use remote_ui;
use remote_ui::kumo::node::Node;
use remote_ui::kumo_native::ui::{App, Ctl, Cx, Effect};
use remote_ui::{Appearance, Toast, UpdateClock, TOAST_TIME};

/// The app's side: `cli` with `{ args }` runs `remote-server <args> --json`; the others are the app's own file and
/// window actions, as `src/main.rs` dispatches them.
pub trait Server: Send + Sync + 'static {
    /// Run a command. It may block; the window calls it off its own thread.
    fn invoke(&self, cmd: &str, args: Value) -> Result<Value, String>;
    /// Seconds since 1970.
    fn now(&self) -> f64;
    /// This computer's offset from UTC in seconds at that time, for showing times.
    fn utc_offset(&self, unix: f64) -> f64;
    /// Windows words its startup setting differently.
    fn windows(&self) -> bool {
        cfg!(windows)
    }
}

/// Runs a job away from the window and delivers its message back.
pub trait Spawn: 'static {
    fn spawn(&self, job: Box<dyn FnOnce() -> Msg + Send>);
}

const POLL: Duration = Duration::from_secs(3);
/// Until a window that was asked to show has done so.
const SHOWN_TIME: Duration = Duration::from_millis(50);
const COPIED_TIME: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Page {
    Overview,
    /// Diagnostics
    Help,
    Settings,
    Backups,
}

impl Page {
    pub fn parse(s: &str) -> Page {
        match s {
            "help" => Page::Help,
            "settings" => Page::Settings,
            "backups" => Page::Backups,
            _ => Page::Overview,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Power {
    Starting,
    Stopping,
    Restarting,
    Restoring,
}

impl Power {
    pub fn label(self) -> &'static str {
        match self {
            Power::Starting => "Starting",
            Power::Stopping => "Stopping",
            Power::Restarting => "Restarting",
            Power::Restoring => "Restoring",
        }
    }
}

/// Said before Windows asks to change its firewall.
pub const FIREWALL_NOTE: &str = "Windows asks once to let your other devices reach this computer. Choose Yes.";

/// Where checking for a newer Remote Server stands.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Update {
    #[default]
    Unchecked,
    Newest,
    Ready(String),
    Installing(String),
}

/// Looking for a newer version, by itself or because someone asked.
#[derive(Default)]
pub struct UpdateChecks {
    pub running: bool,
    /// Why the last check gave no answer.
    pub error: Option<String>,
    /// When the last one finished, in seconds since 1970.
    pub at: Option<f64>,
    /// The person asked for the one that runs.
    asked: bool,
    clock: UpdateClock,
}

/// Reads that may overtake each other: an answer that is older than the last one used says nothing any more.
#[derive(Default)]
struct Reads {
    sent: u64,
    used: u64,
}

impl Reads {
    fn next(&mut self) -> u64 {
        self.sent += 1;
        self.sent
    }
    /// Whether the answer to read `n` is to be used.
    fn take(&mut self, n: u64) -> bool {
        let new = n >= self.used;
        self.used = self.used.max(n);
        new
    }
    /// Something changed here, so what is on its way is old already.
    fn void(&mut self) {
        self.used = self.sent + 1;
    }
}

/// A change that needs a restart, waiting for the person to agree to cutting off who is connected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Apply {
    /// The network settings on Settings.
    Settings,
    /// The home network switch on Home.
    Lan,
}

/// What an answer belongs to. The numbers are those of [`Reads`].
#[derive(Clone, Debug)]
pub enum Op {
    Status(u64),
    Recovery(u64),
    Config(u64),
    Backups(u64),
    Checks,
    Report,
    /// Starting, stopping or restarting, and the title when it fails.
    Act(Power, &'static str),
    Setup,
    Fix(Check, Vec<Check>),
    /// Saving a setting, and what to say after it where the window doesn't show it.
    Schedule(Option<String>),
    BackupSchedule,
    SaveSettings,
    Domain,
    DomainOff,
    Links,
    LinksRefresh,
    /// Looks whether this address works.
    Look(String),
    Forget,
    /// Then opens this address.
    Trust(Option<String>),
    BackupCreate,
    BackupDelete,
    PickBackup,
    Restore(String),
    ExportBackup,
    OpenDatabase,
    CheckUpdate,
    InstallUpdate(String),
    AutoUpdate(bool),
    Appearance(Appearance),
    /// Opening something: only a failure is said, with this title.
    Open(&'static str),
    Ignore,
}

#[derive(Clone, Debug)]
pub enum Msg {
    None,
    Start,
    Tick,
    /// The window came back from the notification area.
    Shown,
    Retry,
    AddressSeen,
    Reply(Op, Result<Value, String>),
    Go(Page),
    Back,
    Minimize,
    Maximize,
    Close,
    CloseToast(u64),
    /// Closes a banner, by its name in [`ServerView::closable`].
    Hide(String),
    ToastTick,
    Copy(String, String),
    CopyReset(String),
    StartServer,
    StopAsk,
    StopConfirm,
    StopCancel,
    RestartServer,
    /// The notification area's Start (true) or Stop.
    TrayPower(bool),
    OpenDashboard(String),
    SetupAtSignIn,
    SetupGo,
    SetupDone,
    RunChecks,
    FixAsk(Vec<Check>),
    FixConfirm,
    FixCancel,
    TestLog(bool),
    TestLogCopy,
    CopyReport,
    ReportCopy,
    ReportClose,
    DbShow,
    DbOpen,
    BackupCreate,
    BackupDeleteAsk(String, String),
    BackupDeleteCancel,
    BackupDeleteConfirm,
    BackupScheduleEdit(bool),
    BackupPreset(&'static str),
    BackupEvery(String),
    BackupUnit(&'static str),
    BackupTime(String),
    BackupScheduleSave,
    /// Picks a backup file, then asks about it.
    RestoreFile,
    RestoreAsk(Option<String>, String),
    RestoreConfirm,
    RestoreCancel,
    ExportBackup(String),
    OpenBackupsFolder,
    Daily,
    Keep(&'static str),
    CustomInput(String),
    CustomBlur,
    DraftPort(String),
    /// Stops waiting for someone to sign in to a page in front of the domain.
    DomainCancel,
    Address(address::Do),
    DraftLan(String),
    SignIn,
    Appearance(Appearance),
    Discard,
    SaveSettings,
    ApplyConfirm,
    ApplyCancel,
    OpenDataFolder,
    CheckUpdate,
    UpdateTick,
    AutoUpdate,
    Advanced,
    /// Says what a setting does, by its row's key. None closes it.
    Info(Option<&'static str>),
    InstallAsk,
    InstallConfirm,
    InstallCancel,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Draft {
    pub mode: String,
    pub port: String,
    pub lan_address: String,
}

impl Draft {
    pub fn of(s: &Settings) -> Draft {
        Draft {
            mode: s.mode.clone(),
            port: s.port.to_string(),
            lan_address: s.lan_address.clone(),
        }
    }
}

#[derive(Default)]
pub struct SetupState {
    /// Start with Windows is on unless switched off.
    pub manual_start: bool,
    pub working: bool,
    pub result: Option<SetupResult>,
}

#[derive(Default)]
pub struct BackupState {
    pub creating: bool,
    list_request: u64,
    pub deleting: bool,
    pub delete_ask: Option<(String, String)>,
    pub schedule: backup_schedule::Draft,
    pub schedule_open: bool,
    /// A backup id, or None for the file that was picked, whose path only the app knows; and how the dialog names it.
    pub restoring: Option<(Option<String>, String)>,
    pub keep: String,
    pub custom: String,
    pub custom_error: String,
    pub keep_days: u32,
    pending_schedules: usize,
}

impl BackupState {
    fn reset_retention(&mut self, days: u32) {
        self.keep_days = days;
        self.keep = if [7, 14, 30].contains(&days) { days.to_string() } else { "custom".into() };
        self.custom = days.to_string();
        self.custom_error.clear();
    }
}

#[derive(Default)]
pub struct SettingsState {
    pub draft: Draft,
    pub saved: Draft,
    pub port_error: String,
    pub saving: bool,
    /// Waits for an answer, as people are connected.
    pub apply: Option<Apply>,
    /// They agreed to the restart after this save.
    agreed: bool,
    reset_on_config: bool,
}

/// Switching to another address, or away from one.
#[derive(Default)]
pub struct DomainState {
    /// Where to.
    pub value: String,
    pub busy: bool,
    /// It is done: `busy` stays until the answer to this read of the settings, which shows it.
    until: Option<u64>,
    /// A sign-in page is in front: who shows it, and the address to open and sign in at.
    pub sign_in: Option<(String, String)>,
    /// What still needs doing after it connected.
    pub notes: Vec<String>,
}

pub struct ServerView {
    server: Arc<dyn Server>,
    spawn: Box<dyn Spawn>,
    pub page: Page,
    history: Vec<Page>,
    pub status: Option<Status>,
    pub config: Option<ConfigInfo>,
    pub load_error: String,
    pub power: Option<Power>,
    status_reads: Reads,
    recovery_reads: Reads,
    config_reads: Reads,
    /// The read of the status that shows what `power` did. Until its answer `power` stays, so no old state comes back.
    power_until: Option<u64>,
    pub checks: Option<Vec<Check>>,
    pub checked_at: Option<f64>,
    pub checking: bool,
    /// View log: what the tests did.
    pub test_log: bool,
    pub backups: Vec<Backup>,
    /// The report shown before copying it.
    pub report: Option<String>,
    pub reporting: bool,
    pub restart_needed: bool,
    pub stop_open: bool,
    pub update: Update,
    pub updates: UpdateChecks,
    /// Look for updates at start and once a day. They are never installed without asking.
    pub auto_update: bool,
    /// The one that was saved, while `auto_update` may be ahead of it.
    saved_auto_update: bool,
    saving_auto_update: bool,
    /// The setting whose info is open.
    pub info: Option<&'static str>,
    pub advanced: bool,
    pub install_open: bool,
    pub recovery: Recovery,
    /// The 3-second timer is stopped while the window is hidden.
    paused: bool,
    pub setup: SetupState,
    pub fixing: Option<String>,
    pub confirm: Option<Vec<Check>>,
    pub bk: BackupState,
    pub st: SettingsState,
    pub domain: DomainState,
    /// Web addresses that lead to this server, as `domain find` found them.
    pub links: Vec<Link>,
    pub address: address::AddressState,
    finding: bool,
    ticks: u32,
    /// The app's name, which says when it is a Dev build.
    pub name: &'static str,
    pub copied: Option<String>,
    pub toasts: Vec<Toast>,
    /// Banners closed since what they say came up. One that goes away and comes back is shown again.
    hidden: Vec<String>,
    next_toast: u64,
    pub maximized: bool,
    pub appearance: Appearance,
    /// The one that was saved, while `appearance` may be ahead of it.
    saved_appearance: Appearance,
    saving_appearance: bool,
    on_close: Option<CloseHook>,
}

/// Decides what the window's close button does: true closes, false keeps it (it may hide instead).
pub type CloseHook = Box<dyn FnMut(&mut Ctl<Msg>) -> bool>;

fn parse<T: serde::de::DeserializeOwned>(v: Value) -> Result<T, serde_json::Error> {
    serde_json::from_value(v)
}

impl ServerView {
    /// A window over `server`. Send [`Msg::Start`] once: it reads everything and starts the timers.
    pub fn new(server: Arc<dyn Server>, spawn: Box<dyn Spawn>) -> Self {
        ServerView {
            server,
            spawn,
            page: Page::Overview,
            history: vec![],
            status: None,
            config: None,
            load_error: String::new(),
            power: None,
            status_reads: Reads::default(),
            recovery_reads: Reads::default(),
            config_reads: Reads::default(),
            power_until: None,
            checks: None,
            checked_at: None,
            checking: false,
            test_log: false,
            backups: vec![],
            report: None,
            reporting: false,
            restart_needed: false,
            stop_open: false,
            update: Update::default(),
            updates: UpdateChecks::default(),
            auto_update: true,
            saved_auto_update: true,
            saving_auto_update: false,
            info: None,
            advanced: false,
            install_open: false,
            recovery: Recovery::default(),
            paused: false,
            setup: SetupState::default(),
            fixing: None,
            confirm: None,
            bk: BackupState { keep: "14".into(), custom: "14".into(), ..Default::default() },
            st: SettingsState::default(),
            domain: DomainState::default(),
            links: vec![],
            address: address::AddressState::default(),
            finding: false,
            ticks: 0,
            name: "Remote Server",
            copied: None,
            toasts: vec![],
            hidden: vec![],
            next_toast: 0,
            maximized: false,
            appearance: Appearance::System,
            saved_appearance: Appearance::System,
            saving_appearance: false,
            on_close: None,
        }
    }

    /// What closing does. Without a hook the window closes.
    pub fn on_close(mut self, hook: impl FnMut(&mut Ctl<Msg>) -> bool + 'static) -> Self {
        self.on_close = Some(Box::new(hook));
        self
    }

    /// The saved appearance, which the window already draws in.
    pub fn appearance(mut self, appearance: Appearance) -> Self {
        self.appearance = appearance;
        self.saved_appearance = appearance;
        self
    }

    /// Whether to look for updates by itself, as it was saved.
    pub fn auto_update(mut self, on: bool) -> Self {
        self.auto_update = on;
        self.saved_auto_update = on;
        self
    }

    pub fn named(mut self, name: &'static str) -> Self {
        self.name = name;
        self
    }

    /// Opens on a page, as the web window did from its address (tests and the tray's links).
    pub fn with_page(mut self, page: Page) -> Self {
        self.page = page;
        self
    }

    pub fn running(&self) -> bool {
        self.status.as_ref().is_some_and(|s| s.state == "running")
    }

    pub fn busy(&self) -> bool {
        self.power.is_some() || self.status.as_ref().is_some_and(|s| s.state == "starting")
    }

    /// Local wall-clock seconds for a UTC time.
    pub fn local(&self, unix: f64) -> f64 {
        unix + self.server.utc_offset(unix)
    }

    /// Seconds since 1970.
    pub fn now(&self) -> f64 {
        self.server.now()
    }

    pub fn now_local(&self) -> f64 {
        self.local(self.server.now())
    }

    pub fn day(&self, iso: &str) -> String {
        fmt::parse_iso(iso).map_or_else(String::new, |t| fmt::day(self.local(t), self.now_local()))
    }

    pub fn windows(&self) -> bool {
        self.server.windows()
    }

    /// The links that aren't in use: the ones a tunnel's own settings name first, the ones not detected now last.
    pub fn other_links(&self) -> Vec<&Link> {
        let used = self.config.as_ref().map(|c| c.settings.public_url.as_str()).unwrap_or_default();
        let mut found: Vec<&Link> = self.links.iter().filter(|l| l.origin != used).collect();
        found.sort_by_key(|l| (!l.detected, !l.sure));
        found
    }

    /// The banners on Home that may be closed and have something to say now. The others say that the server doesn't work.
    pub fn closable(&self) -> Vec<String> {
        let running = self.running();
        let mut out = vec![];
        if self.restart_needed && running && self.power.is_none() {
            out.push("restart".to_string());
        }
        if self.checks.iter().flatten().any(|c| c.id == "firewall" && view::fixable(c)) {
            out.push("firewall".into());
        }
        if self.status.as_ref().is_some_and(|s| running && s.mode == "lan" && s.origin.starts_with("https://localhost")) {
            out.push("no-network".into());
        }
        if self.status.as_ref().is_some_and(|s| s.address_changed_from.is_some()) {
            out.push("address-changed".into());
        }
        if let Update::Ready(version) = &self.update {
            out.push(format!("update {version}"));
        }
        out.extend(self.closable_addresses());
        out
    }

    /// Whether the banner is one of them and wasn't closed.
    pub(crate) fn shows(&self, name: &str) -> bool {
        self.closable().iter().any(|n| n == name) && !self.hidden.iter().any(|n| n == name)
    }

    pub fn dirty(&self) -> bool {
        self.st.draft != self.st.saved
    }

    /// Whether a restart cuts someone off, so it asks first.
    pub(crate) fn cuts_off(&self) -> bool {
        self.running() && self.status.as_ref().is_some_and(|s| s.connected > 0)
    }

    /// Whether saving the network settings asks first: it cuts people off, or Windows may ask to let the home network in.
    /// That question never comes unannounced, and without it Windows asks on its own terms and allows far more.
    pub(crate) fn asks_to_restart(&self, mode: &str) -> bool {
        self.cuts_off() || self.running() && self.windows() && mode == "lan"
    }

    // ------------------------------------------------------------ calls

    fn job(&self, f: impl FnOnce(&dyn Server) -> Msg + Send + 'static) {
        let server = self.server.clone();
        self.spawn.spawn(Box::new(move || f(&*server)));
    }

    fn call(&self, op: Op, cmd: &'static str, args: Value) {
        self.job(move |s| Msg::Reply(op, s.invoke(cmd, args)));
    }

    fn cli(&self, op: Op, args: &[&str]) {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        self.job(move |s| Msg::Reply(op, s.invoke("cli", json!({ "args": args }))));
    }

    fn cli_owned(&self, op: Op, args: Vec<String>) {
        self.job(move |s| Msg::Reply(op, s.invoke("cli", json!({ "args": args }))));
    }

    fn tell(&mut self, title: impl Into<String>, description: Option<String>) {
        self.next_toast += 1;
        self.toasts.push(Toast { id: self.next_toast, title: title.into(), description, error: false, until: Some(Instant::now() + TOAST_TIME) });
    }

    fn fail(&mut self, title: impl Into<String>, error: impl Into<String>) {
        self.next_toast += 1;
        self.toasts.push(Toast { id: self.next_toast, title: title.into(), description: Some(error.into()), error: true, until: None });
    }

    fn refresh_status(&mut self) -> u64 {
        let n = self.recovery_reads.next();
        self.call(Op::Recovery(n), "recovery_status", json!({}));
        let n = self.status_reads.next();
        self.call(Op::Status(n), "status", json!({}));
        n
    }
    fn refresh_config(&mut self) -> u64 {
        let n = self.config_reads.next();
        self.cli(Op::Config(n), &["config", "get"]);
        n
    }
    /// What `power` stands for is done, or failed. The status that was asked for after it ends it.
    fn power_done(&mut self) {
        let n = self.refresh_status();
        self.power_until = Some(n);
    }
    fn refresh_backups(&mut self) {
        self.bk.list_request += 1;
        self.cli(Op::Backups(self.bk.list_request), &["backup", "list"]);
    }
    fn find_links(&mut self) {
        if !self.finding {
            self.finding = true;
            self.cli(Op::Links, &["domain", "find"]);
        }
    }
    fn run_checks(&mut self) {
        self.checking = true;
        self.cli(Op::Checks, &["diagnose"]);
    }
    fn start(&mut self, ctl: &mut Ctl<Msg>) {
        self.refresh_status();
        self.refresh_config();
        self.refresh_backups();
        self.run_checks();
        self.find_links();
        ctl.after(POLL, Msg::Tick);
        ctl.after(UpdateClock::LOOK, Msg::UpdateTick);
        self.keep_checking();
    }

    /// Looks for updates when it's time and the person lets it, also while the window is hidden. Not while one is
    /// confirmed or installed, which would change what gets installed.
    fn keep_checking(&mut self) {
        if self.auto_update && !self.install_open && self.updates.clock.due(Instant::now()) {
            self.check_update(false);
        }
    }

    fn check_update(&mut self, asked: bool) {
        if !self.updates.running && !matches!(self.update, Update::Installing(_)) {
            self.updates.running = true;
            self.updates.asked = asked;
            self.updates.clock.started(Instant::now());
            self.call(Op::CheckUpdate, "check_update", json!({}));
        }
    }

    fn save_auto_update(&mut self) {
        self.saving_auto_update = true;
        self.call(Op::AutoUpdate(self.auto_update), "set_auto_update", json!({ "on": self.auto_update }));
    }

    fn act(&mut self, kind: Power, args: &[&str], failed: &'static str) {
        self.power = Some(kind);
        self.power_until = None;
        self.cli(Op::Act(kind, failed), args);
    }

    fn save_appearance(&mut self) {
        self.saving_appearance = true;
        self.call(Op::Appearance(self.appearance), "set_appearance", json!({ "appearance": self.appearance.name() }));
    }

    fn go(&mut self, next: Page) {
        self.history.push(self.page);
        self.show(next);
    }

    fn show(&mut self, next: Page) {
        let before = self.page;
        self.page = next;
        // Each page starts fresh, as the web window remounted it.
        if next != before {
            self.confirm = None;
            self.report = None;
            self.test_log = false;
            self.info = None;
            self.st.apply = None;
            self.bk.restoring = None;
            self.bk.creating = false;
            if next == Page::Backups {
                self.refresh_backups();
                if let Some(c) = &self.config {
                    self.bk.reset_retention(c.settings.backups.keep_days);
                }
            }
            if next == Page::Overview {
                self.find_links();
            }
            if next == Page::Help && !self.checking {
                self.run_checks();
            }
            self.st.draft = self.st.saved.clone();
            self.clear_errors();
        }
    }

    fn set_config(&mut self, c: ConfigInfo) {
        let changed = self.config.as_ref().map(|o| &o.settings) != Some(&c.settings);
        self.call(Op::Ignore, "set_keep_running", json!({ "on": c.settings.startup.keep_running_when_closed }));
        if changed || self.st.reset_on_config {
            self.st.reset_on_config = false;
            self.st.saved = Draft::of(&c.settings);
            self.st.draft = self.st.saved.clone();
        }
        if self.config.as_ref().is_none_or(|o| o.settings.backups.keep_days != c.settings.backups.keep_days) {
            self.bk.reset_retention(c.settings.backups.keep_days);
        }
        let schedule = backup_schedule::Draft::from(&c.settings.backups);
        if self.config.as_ref().is_none_or(|o| backup_schedule::Draft::from(&o.settings.backups) != schedule) {
            self.bk.schedule = schedule;
        }
        self.config = Some(c);
    }

    fn save_now(&mut self, pairs: Vec<(&str, String)>, message: Option<String>) {
        self.save_config_keys(pairs, Op::Schedule(message));
    }

    fn save_config_keys(&mut self, pairs: Vec<(&str, String)>, op: Op) {
        let mut args = vec!["config".to_string(), "set".into()];
        for (k, v) in pairs {
            args.push(k.into());
            args.push(v);
        }
        self.bk.pending_schedules += 1;
        self.cli_owned(op, args);
    }

    /// The port as typed, or an error beside the field.
    fn typed_port(&mut self) -> Option<u32> {
        self.st.port_error.clear();
        let typed = self.st.draft.port.trim();
        let port = typed.parse::<u32>().ok().filter(|p| (1..=65535).contains(p) && typed == p.to_string());
        if port.is_none() {
            self.st.port_error = "Enter a port from 1 to 65535.".into();
            self.advanced = true;
        }
        port
    }

    /// Saves the home network switch the other way round.
    fn save_lan(&mut self) {
        self.st.draft.mode = if self.st.saved.mode == "lan" { "local" } else { "lan" }.into();
        self.st.saving = true;
        self.cli_owned(Op::SaveSettings, vec!["config".into(), "set".into(), "mode".into(), self.st.draft.mode.clone()]);
    }

    fn save_settings(&mut self) {
        let Some(port) = self.typed_port() else { return };
        let d = self.st.draft.clone();
        let saved = self.st.saved.clone();
        // Order matters: a mode switch resets the address, discovery and proxy trust, so later pairs override it.
        let mut args = vec!["config".to_string(), "set".into()];
        let mut pair = |k: &str, v: String| {
            args.push(k.into());
            args.push(v);
        };
        if d.mode != saved.mode {
            pair("mode", d.mode.clone());
        }
        // Empty is automatic, which a mode switch already sets.
        if d.mode == "lan" && d.lan_address != saved.lan_address && !(d.mode != saved.mode && d.lan_address.is_empty()) {
            pair("lanAddress", d.lan_address.clone());
        }
        pair("port", port.to_string());
        self.st.saving = true;
        self.cli_owned(Op::SaveSettings, args);
    }

    fn fix_next(&mut self, mut list: Vec<Check>) {
        if list.is_empty() {
            self.fixing = None;
            self.refresh_status();
            self.refresh_backups();
            self.run_checks();
            return;
        }
        let c = list.remove(0);
        let id = c.fix.as_ref().map(|f| f.id.clone()).unwrap_or_default();
        self.fixing = Some(id.clone());
        self.cli_owned(Op::Fix(c, list), vec!["fix".into(), id, "--yes".into()]);
    }

    fn reply(&mut self, op: Op, r: Result<Value, String>, ctl: &mut Ctl<Msg>) {
        match op {
            Op::Ignore => {}
            Op::Status(n) => {
                if self.power_until.is_some_and(|until| n >= until) {
                    self.power = None;
                    self.power_until = None;
                }
                if self.status_reads.take(n) {
                    match r.and_then(|v| parse(v).map_err(|e| e.to_string())) {
                        Ok(s) => self.status = Some(s),
                        Err(e) => self.load_error = e,
                    }
                }
            }
            Op::Recovery(n) => {
                if self.recovery_reads.take(n) && let Ok(Ok(rec)) = r.map(parse::<Recovery>) {
                    self.recovery = rec;
                }
            }
            Op::Config(n) => {
                if self.config_reads.take(n) {
                    match r.and_then(|v| parse(v).map_err(|e| e.to_string())) {
                        Ok(c) => self.set_config(c),
                        Err(e) => self.load_error = e,
                    }
                }
                self.address_landed(n);
            }
            Op::Backups(request) => {
                if request == self.bk.list_request && let Ok(v) = r {
                    self.backups = serde_json::from_value(v["backups"].clone()).unwrap_or_default();
                }
            }
            Op::Checks => {
                self.checking = false;
                match r {
                    Ok(v) => {
                        self.checks = Some(serde_json::from_value(v["checks"].clone()).unwrap_or_default());
                        self.checked_at = Some(self.server.now());
                    }
                    Err(e) => self.fail("The tests didn't run", e),
                }
            }
            Op::Report => {
                self.reporting = false;
                match r.map(|v| v["markdown"].as_str().map(String::from)) {
                    Ok(Some(text)) => self.report = Some(text),
                    Ok(None) => self.fail("The report wasn't made", "The answer had no report."),
                    Err(e) => self.fail("The report wasn't made", e),
                }
            }
            Op::Act(kind, failed) => {
                match r {
                    Ok(_) => {
                        if kind != Power::Stopping {
                            self.restart_needed = false;
                        }
                        // The firewall may still keep other devices from the port or address it uses now.
                        if kind == Power::Restarting {
                            self.run_checks();
                        }
                    }
                    Err(e) => {
                        self.fail(failed, e);
                        // Started or stopped from the notification area: the window says what went wrong.
                        if !ctl.is_visible() {
                            ctl.effect(Effect::Show);
                            ctl.after(SHOWN_TIME, Msg::Shown);
                        }
                    }
                }
                self.power_done();
            }
            Op::Setup => {
                self.setup.working = false;
                match r {
                    Ok(v) => {
                        self.setup.result = Some(parse(v).unwrap_or_default());
                        self.run_checks();
                    }
                    Err(e) => self.fail("Remote Server didn't start", e),
                }
            }
            Op::Fix(c, rest) => {
                match r {
                    Ok(v) => self.tell(c.title.clone(), v["message"].as_str().map(String::from)),
                    Err(e) => self.fail(format!("{} wasn't fixed", c.title), e),
                }
                self.fix_next(rest);
            }
            op @ (Op::Schedule(_) | Op::BackupSchedule) => {
                self.bk.pending_schedules -= 1;
                match r {
                    Ok(_) => {
                        if let Op::Schedule(message) = op {
                            if let Some(message) = message {
                                self.tell(message, None);
                            }
                        } else {
                            self.bk.schedule_open = false;
                            ctl.focus(Some("backup-schedule-edit"));
                        }
                    }
                    Err(e) => {
                        // Back to what is saved.
                        if self.bk.keep != "custom" && let Some(c) = &self.config {
                            self.bk.reset_retention(c.settings.backups.keep_days);
                        }
                        self.fail("The setting wasn't saved", e);
                    }
                }
                self.refresh_backups();
                self.refresh_config();
                self.refresh_status();
            }
            Op::SaveSettings => {
                self.st.saving = false;
                let agreed = std::mem::take(&mut self.st.agreed);
                match r {
                    Ok(v) => {
                        let needed = v["restartNeeded"].as_bool() == Some(true);
                        // Whoever connected meanwhile isn't cut off without a question: the banner offers the restart.
                        let now = needed && self.running() && !self.busy() && (agreed || !self.asks_to_restart(&self.st.draft.mode));
                        self.st.reset_on_config = true;
                        // The switch on Home shows it.
                        if self.page == Page::Settings {
                            self.tell("Settings saved", now.then(|| "The server restarts to use them.".into()));
                        }
                        self.refresh_config();
                        self.refresh_status();
                        if needed {
                            self.restart_needed = true;
                            self.hidden.retain(|h| h != "restart");
                        }
                        if now {
                            // The dialog before this said that Windows may ask (`asks_to_restart`).
                            let mut args = vec!["restart"];
                            if agreed && self.st.draft.mode == "lan" {
                                args.push("--firewall");
                            }
                            self.act(Power::Restarting, &args, "The server didn't restart");
                        }
                    }
                    Err(e) => {
                        if self.page == Page::Overview {
                            self.st.draft = self.st.saved.clone(); // The switch there shows what is saved.
                        }
                        self.fail("Settings weren't saved", e);
                    }
                }
            }
            Op::Domain => self.connect_reply(r),
            Op::DomainOff => self.stop_reply(r),
            Op::Look(origin) => self.look_reply(origin, r),
            Op::Links => self.links_reply(r, false),
            Op::LinksRefresh => self.links_reply(r, true),
            Op::Forget => self.forget_reply(r, ctl),
            Op::Trust(open) => self.trust_reply(r, open),
            Op::CheckUpdate => {
                self.updates.running = false;
                if let Err(e) = r {
                    self.updates.clock.failed();
                    // The version found before can still be installed.
                    if !matches!(self.update, Update::Ready(_) | Update::Installing(_)) {
                        self.update = Update::Unchecked;
                        self.updates.at = Some(self.server.now());
                        self.updates.error = Some(e);
                    } else if self.updates.asked {
                        self.fail("Couldn't check for updates", e);
                    }
                } else if let Ok(v) = r
                    && !matches!(self.update, Update::Installing(_))
                {
                    self.update = v["version"].as_str().map_or(Update::Newest, |v| Update::Ready(v.into()));
                    self.updates.at = Some(self.server.now());
                    self.updates.error = None;
                }
            }
            // On success the app closes for the installer, so only a failure comes back.
            Op::InstallUpdate(version) => {
                if let Err(e) = r {
                    self.update = Update::Ready(version);
                    self.fail("The update wasn't installed", e);
                    self.refresh_status();
                }
            }
            Op::AutoUpdate(sent) => {
                self.saving_auto_update = false;
                match r {
                    Ok(_) => {
                        self.saved_auto_update = sent;
                        if self.auto_update != sent {
                            self.save_auto_update();
                        }
                    }
                    Err(e) => {
                        self.auto_update = self.saved_auto_update;
                        self.fail("The setting wasn't saved", e);
                    }
                }
            }
            Op::Appearance(sent) => {
                self.saving_appearance = false;
                match r {
                    Ok(_) => {
                        self.saved_appearance = sent;
                        if self.appearance != sent {
                            self.save_appearance();
                        }
                    }
                    Err(e) => {
                        self.appearance = self.saved_appearance;
                        ctl.effect(Effect::Appearance(self.appearance));
                        self.fail("The appearance wasn't saved", e);
                    }
                }
            }
            Op::BackupCreate => {
                self.bk.creating = false;
                if let Err(e) = r {
                    self.fail("The backup wasn't created", e);
                }
                self.refresh_backups();
                self.refresh_config();
                self.refresh_status();
            }
            Op::BackupDelete => {
                self.bk.deleting = false;
                match r {
                    Ok(v) => self.backups.retain(|b| v["id"].as_str() != Some(b.id.as_str())),
                    Err(e) => self.fail("The backup wasn't deleted", e),
                }
                self.refresh_backups();
            }
            Op::PickBackup => match r {
                Ok(v) => {
                    if let Some(name) = v.as_str().filter(|_| self.page == Page::Backups && !self.busy()) {
                        self.bk.restoring = Some((None, fmt::short(name)));
                    }
                }
                Err(e) => self.fail("The file didn't open", e),
            },
            Op::Restore(label) => {
                match r {
                    Ok(Value::Null) => {}
                    Ok(v) => {
                        let before = !v["before"].is_null();
                        self.tell(format!("Restored {label}"), before.then(|| "The data from before is saved as a Before restore backup.".to_string()));
                    }
                    Err(e) => self.fail("The backup wasn't restored", e),
                }
                self.refresh_backups();
                self.refresh_config();
                self.power_done();
            }
            Op::ExportBackup => match r {
                Ok(Value::Null) => {}
                Ok(_) => self.tell("Copy saved", Some("It holds passwords and keys, so keep it private.".into())),
                Err(e) => self.fail("The copy wasn't saved", e),
            },
            Op::OpenDatabase => match r {
                Ok(v) if v.as_str() == Some("open-with") => {
                    self.tell("Choose an app", Some("No app opens .sqlite files yet. Pick one, such as DB Browser for SQLite.".into()))
                }
                Ok(_) => {}
                Err(e) => self.fail("The file didn't open", e),
            },
            Op::Open(title) => {
                if let Err(e) = r {
                    self.fail(title, e);
                }
            }
        }
    }

    fn handle(&mut self, msg: Msg, ctl: &mut Ctl<Msg>) {
        match msg {
            Msg::None => {}
            Msg::Start => self.start(ctl),
            Msg::Tick if !ctl.is_visible() => self.paused = true,
            Msg::Shown => {
                if std::mem::take(&mut self.paused) {
                    self.handle(Msg::Tick, ctl);
                }
            }
            Msg::Retry => {
                self.call(Op::Ignore, "retry", json!({}));
                self.recovery_reads.void();
                self.recovery = Recovery { problem: None, retrying: true };
            }
            Msg::AddressSeen => {
                self.hidden.push("address-changed".into());
                self.cli(Op::Ignore, &["address", "seen"]);
            }
            Msg::Tick => {
                self.refresh_status();
                if self.config.is_none() {
                    self.refresh_config();
                }
                // Each look starts Node, so only while Home shows the list, once a minute.
                self.ticks = self.ticks.wrapping_add(1);
                if self.page == Page::Overview && self.ticks.is_multiple_of(20) {
                    self.find_links();
                }
                if self.page == Page::Backups && self.ticks.is_multiple_of(20) {
                    self.refresh_backups(); // A terminal or the schedule may have made one.
                }
                ctl.after(POLL, Msg::Tick);
            }
            Msg::Reply(op, r) => self.reply(op, r, ctl),
            Msg::Go(p) => self.go(p),
            Msg::Back => match self.history.pop() {
                Some(p) => self.show(p),
                None => self.show(Page::Overview),
            },
            Msg::Minimize => ctl.effect(Effect::Minimize),
            Msg::Maximize => ctl.effect(Effect::ToggleMaximize),
            Msg::Close => ctl.effect(Effect::Close),
            Msg::CloseToast(id) => self.toasts.retain(|t| t.id != id),
            Msg::Hide(name) => self.hidden.push(name),
            Msg::ToastTick => {
                let now = Instant::now();
                self.toasts.retain(|t| t.until.is_none_or(|u| u > now));
            }
            Msg::Copy(key, text) => {
                ctl.copy(text);
                self.copied = Some(key.clone());
                ctl.after(COPIED_TIME, Msg::CopyReset(key));
            }
            Msg::CopyReset(key) => {
                if self.copied.as_deref() == Some(key.as_str()) {
                    self.copied = None;
                }
            }
            Msg::StartServer => self.act(Power::Starting, &["start"], "The server didn't start"),
            Msg::StopAsk => {
                if self.status.as_ref().is_some_and(|s| s.connected > 0) {
                    self.stop_open = true;
                } else {
                    self.act(Power::Stopping, &["stop"], "The server didn't stop");
                }
            }
            Msg::StopConfirm => {
                self.stop_open = false;
                self.act(Power::Stopping, &["stop"], "The server didn't stop");
            }
            Msg::StopCancel => self.stop_open = false,
            Msg::RestartServer => {
                let mut args = vec!["restart"];
                if self.st.saved.mode == "lan" {
                    args.push("--firewall");
                }
                self.act(Power::Restarting, &args, "The server didn't restart");
            }
            // The menu knows the server's state better than a hidden window, which doesn't look.
            Msg::TrayPower(on) => {
                if self.power.is_some() {
                    return;
                }
                if !on {
                    self.handle(Msg::StopConfirm, ctl);
                } else if self.config.as_ref().is_some_and(|c| c.exists) {
                    self.handle(Msg::StartServer, ctl);
                } else {
                    // Not set up yet: the window has its first steps.
                    self.refresh_config();
                    ctl.effect(Effect::Show);
                    ctl.after(SHOWN_TIME, Msg::Shown);
                }
            }
            Msg::OpenDashboard(url) => self.open_dashboard(url),
            Msg::SetupAtSignIn => self.setup.manual_start = !self.setup.manual_start,
            Msg::SetupGo => {
                if self.setup.working {
                    return;
                }
                self.setup.working = true;
                let sign_in = if self.setup.manual_start { "off" } else { "on" };
                self.cli(Op::Setup, &["setup", "--mode", "local", "--start", "--at-sign-in", sign_in]);
            }
            Msg::SetupDone => {
                self.refresh_status();
                self.refresh_config();
            }
            Msg::RunChecks => {
                if !self.checking {
                    self.run_checks();
                }
            }
            Msg::FixAsk(list) => {
                if list.iter().any(|c| c.fix.as_ref().is_some_and(|f| f.needs_confirmation || f.needs_admin)) {
                    self.confirm = Some(list);
                } else {
                    self.fix_next(list);
                }
            }
            Msg::FixConfirm => {
                if let Some(list) = self.confirm.take() {
                    self.fix_next(list);
                }
            }
            Msg::FixCancel => self.confirm = None,
            Msg::TestLog(open) => self.test_log = open,
            Msg::TestLogCopy => {
                if let Some(text) = view::test_log_text(self) {
                    ctl.copy(text);
                    self.test_log = false;
                    self.tell("Log copied", None);
                }
            }
            Msg::CopyReport => {
                if !self.reporting {
                    self.reporting = true;
                    self.cli(Op::Report, &["diagnose", "report"]);
                }
            }
            Msg::ReportCopy => {
                if let Some(text) = self.report.take() {
                    ctl.copy(text);
                    self.tell("Report copied", None);
                }
            }
            Msg::ReportClose => self.report = None,
            Msg::DbShow => self.call(Op::Open("The folder didn't open"), "show_database", json!({})),
            Msg::DbOpen => self.call(Op::OpenDatabase, "open_database", json!({})),
            Msg::CheckUpdate => self.check_update(true),
            Msg::UpdateTick => {
                self.keep_checking();
                ctl.after(UpdateClock::LOOK, Msg::UpdateTick);
            }
            Msg::AutoUpdate => {
                self.auto_update = !self.auto_update;
                if !self.saving_auto_update {
                    self.save_auto_update();
                }
                self.keep_checking();
            }
            Msg::Advanced => self.advanced = !self.advanced,
            Msg::Info(key) => {
                self.info = key;
                if key.is_some() {
                    ctl.focus(Some(remote_ui::INFO_CLOSE));
                }
            }
            Msg::InstallAsk => {
                if self.running() && self.status.as_ref().is_some_and(|s| s.connected > 0) {
                    self.install_open = true;
                } else {
                    self.handle(Msg::InstallConfirm, ctl); // Nobody is cut off.
                }
            }
            Msg::InstallCancel => self.install_open = false,
            Msg::InstallConfirm => {
                self.install_open = false;
                if let Update::Ready(version) = self.update.clone() {
                    self.update = Update::Installing(version.clone());
                    self.call(Op::InstallUpdate(version), "install_update", json!({}));
                }
            }
            Msg::BackupCreate => {
                if !self.bk.creating && !self.bk.deleting && !self.busy() {
                    self.bk.creating = true;
                    self.cli(Op::BackupCreate, &["backup", "create"]);
                }
            }
            Msg::BackupDeleteAsk(id, label) => {
                if !self.busy() && !self.bk.creating && !self.bk.deleting {
                    self.bk.delete_ask = Some((id, label));
                }
            }
            Msg::BackupDeleteCancel => self.bk.delete_ask = None,
            Msg::BackupDeleteConfirm => {
                if let Some((id, _)) = self.bk.delete_ask.take() {
                    self.bk.deleting = true;
                    self.cli_owned(Op::BackupDelete, vec!["backup".into(), "delete".into(), id, "--yes".into()]);
                }
            }
            Msg::BackupScheduleEdit(open) => {
                if self.bk.pending_schedules == 0 {
                    self.bk.schedule_open = open;
                    if let Some(c) = &self.config {
                        self.bk.schedule = backup_schedule::Draft::from(&c.settings.backups);
                    }
                    if open { ctl.focus(Some(&format!("backup-preset-{}", self.bk.schedule.choice))); }
                    else { ctl.focus(Some("backup-schedule-edit")); }
                }
            }
            Msg::BackupPreset(preset) => self.bk.schedule.preset(preset),
            Msg::BackupEvery(value) => {
                self.bk.schedule.every = value;
                self.bk.schedule.interval_error = "";
            }
            Msg::BackupUnit(unit) => self.bk.schedule.unit = unit,
            Msg::BackupTime(value) => {
                self.bk.schedule.time = value;
                self.bk.schedule.time_error = "";
            }
            Msg::BackupScheduleSave => {
                if self.bk.pending_schedules == 0 && let Some(pairs) = self.bk.schedule.settings() {
                    self.save_config_keys(pairs, Op::BackupSchedule);
                }
            }
            Msg::RestoreFile => self.call(Op::PickBackup, "pick_backup_file", json!({})),
            Msg::RestoreAsk(source, label) => self.bk.restoring = Some((source, label)),
            Msg::RestoreCancel => self.bk.restoring = None,
            Msg::RestoreConfirm => {
                let Some((source, label)) = self.bk.restoring.take() else { return };
                self.power = Some(Power::Restoring);
                self.power_until = None;
                match source {
                    Some(id) => self.cli_owned(Op::Restore(label), vec!["backup".into(), "restore".into(), id, "--yes".into()]),
                    None => self.call(Op::Restore(label), "restore_backup_file", json!({})),
                }
            }
            Msg::ExportBackup(id) => self.call(Op::ExportBackup, "export_backup", json!({ "id": id })),
            Msg::OpenBackupsFolder => self.call(Op::Open("The folder didn't open"), "open_backups_folder", json!({})),
            Msg::Daily => {
                if self.bk.pending_schedules != 0 { return; }
                self.bk.schedule_open = false;
                let on = !self.config.as_ref().is_some_and(|c| c.settings.backups.daily);
                self.save_now(vec![("backups.daily", on.to_string())], None);
            }
            Msg::Keep(v) => {
                ctl.focus(Some(&format!("keep-{v}")));
                self.bk.keep = v.into();
                if v != "custom" {
                    self.save_now(vec![("backups.keepDays", v.to_string())], None);
                }
            }
            Msg::CustomInput(v) => {
                self.bk.custom = v;
                self.bk.custom_error.clear();
            }
            Msg::CustomBlur => {
                // Enter submits the field and moving away can immediately submit it again.
                if self.bk.pending_schedules != 0 {
                    return;
                }
                let n = self.bk.custom.trim().parse::<u32>().ok().filter(|n| (1..=365).contains(n) && self.bk.custom.trim() == n.to_string());
                match n {
                    None => self.bk.custom_error = "Enter 1 to 365 days.".into(),
                    Some(n) if n != self.bk.keep_days => self.save_now(vec![("backups.keepDays", n.to_string())], Some(format!("Automatic backups are kept for {n} days"))),
                    Some(_) => {}
                }
            }
            Msg::DraftPort(v) => {
                self.st.draft.port = v;
                self.clear_errors();
            }
            Msg::DomainCancel => self.cli_owned(Op::Ignore, vec!["domain".into(), "cancel".into()]),
            Msg::Address(what) => self.address(what),
            Msg::DraftLan(v) => {
                ctl.focus(Some(&format!("lan-{v}")));
                self.st.draft.lan_address = v;
                self.clear_errors();
            }
            Msg::SignIn => {
                let on = !self.config.as_ref().is_some_and(|c| c.settings.startup.at_sign_in);
                let yes = "true".to_string();
                self.save_now(
                    vec![("startup.atSignIn", on.to_string()), ("startup.minimized", yes.clone()), ("startup.keepRunningWhenClosed", yes)],
                    None,
                );
            }
            Msg::Appearance(a) => {
                ctl.focus(Some(&format!("appearance-{}", a.name())));
                self.appearance = a;
                ctl.effect(Effect::Appearance(a));
                if !self.saving_appearance {
                    self.save_appearance();
                }
            }
            Msg::Discard => {
                self.st.draft = self.st.saved.clone();
                self.clear_errors();
            }
            Msg::SaveSettings => {
                if !self.dirty() || self.st.saving {
                    return;
                }
                let Some(port) = self.typed_port() else { return };
                let same = self.st.saved == Draft { port: port.to_string(), ..self.st.draft.clone() };
                if self.asks_to_restart(&self.st.draft.mode) && !same {
                    self.st.apply = Some(Apply::Settings);
                } else {
                    self.save_settings();
                }
            }
            Msg::ApplyCancel => self.st.apply = None,
            Msg::ApplyConfirm => {
                let Some(what) = self.st.apply.take().filter(|_| !self.st.saving) else { return };
                self.st.agreed = true;
                match what {
                    Apply::Settings => self.save_settings(),
                    Apply::Lan => self.save_lan(),
                }
            }
            Msg::OpenDataFolder => self.call(Op::Open("The folder didn't open"), "open_data_folder", json!({})),
        }
    }

    fn clear_errors(&mut self) {
        self.st.port_error.clear();
    }
}

impl App for ServerView {
    type Msg = Msg;

    fn view(&self, cx: &mut Cx<Msg>) -> Node {
        view::root(self, cx)
    }

    fn update(&mut self, msg: Msg, ctl: &mut Ctl<Msg>) {
        self.maximized = ctl.is_maximized();
        let previous_toast = self.next_toast;
        self.handle(msg, ctl);
        self.keep_looking();
        if !self.hidden.is_empty() {
            let now = self.closable();
            self.hidden.retain(|h| now.contains(h));
        }
        for next in self.toasts.iter().rev().take_while(|t| t.id > previous_toast).filter_map(|t| t.until) {
            ctl.after(next.saturating_duration_since(Instant::now()), Msg::ToastTick);
        }
    }

    fn close_requested(&mut self, ctl: &mut Ctl<Msg>) -> bool {
        self.on_close.as_mut().is_none_or(|hook| hook(ctl))
    }
}
