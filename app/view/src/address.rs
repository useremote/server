//! The Address section on Home: where the dashboard opens on this computer and on the other devices, whether that works,
//! and what else leads here. Rows are named after the question they answer. An address counts only once it reached this
//! server (cli/domain.ts), and looking at one never changes anything.

use crate::view::{action_button, address_text, confirm_dialog, copy_button, segmented, setting_row, text, DIALOG};
use crate::*;
use remote_ui::kumo::components::Button;
use remote_ui::kumo::node::{div, el, icon, span};
use remote_ui::{
    banner, banner_action, banner_btn, btn, button, closable_banner, dialog, dialog_actions, dialog_heading, ghost_icon, primary, section, with_reason, DialogSize, Tone,
};
use std::collections::HashMap;

/// Seconds between looks at an address, at the one in use while it fails, and until an answer says nothing any more.
const LOOK_EVERY: f64 = 300.0;
const LOOK_AGAIN: f64 = 60.0;
const ANSWER_LASTS: f64 = 600.0;

/// What a tunnel or proxy is pointed at. It stays plain http, which every proxy takes without more settings.
fn target(c: &ConfigInfo) -> String {
    format!("http://localhost:{}", c.settings.port)
}

#[derive(Clone, Debug)]
pub enum Do {
    /// Looks for addresses now, and brings back deleted ones that still lead here.
    Refresh,
    /// Looks whether an address works. It changes nothing.
    Check(String),
    /// Asks before using an address in the list, as that replaces the one in use.
    SwitchAsk(String),
    SwitchConfirm,
    SwitchCancel,
    /// Finishes the check of the address in use, which someone has to sign in for. It stays as it is.
    SignIn,
    StopAsk,
    StopConfirm,
    StopCancel,
    /// What to do about an address that can't be used.
    Fix(String),
    /// How to get an address for away from home.
    Away,
    /// Picks one of the ways to get one.
    Way(usize),
    HelpClose,
    OpenPage(String),
    ForgetAsk(String),
    ForgetConfirm,
    ForgetCancel,
    /// Asks Windows to trust the certificate of localhost, then opens this address when there is one.
    Trust(Option<String>),
    /// Opens the address that was waiting over plain http, and the next ones too.
    OpenPlain,
    OpenCancel,
    /// Lets the home network in, or not.
    Lan,
}

/// The steps a dialog shows.
#[derive(Clone, Debug)]
pub enum Guide {
    Away,
    Fix { origin: String, detail: String, help: Help },
}

/// A look at an address that is under way.
struct Look {
    origin: String,
    asked: bool,
    /// The server went away meanwhile, so the answer says nothing about the address.
    void: bool,
}

#[derive(Default)]
pub struct AddressState {
    pub refreshing: bool,
    /// The last answer about each address, and when it came.
    seen: HashMap<String, (Seen, f64)>,
    looked: HashMap<String, f64>,
    looks: Vec<Look>,
    /// The address the switch dialog asks about.
    pub ask: Option<String>,
    /// The dialog about not using the address any more.
    pub stop: bool,
    pub stopping: bool,
    /// A switch that didn't happen: to where, and why.
    pub attempt: Option<(String, String)>,
    pub guide: Option<Guide>,
    /// The ways to get an address, as `domain find` gives them.
    pub ways: Vec<Help>,
    way: usize,
    /// The browser opens for signing in, as the person was told.
    browser: bool,
    /// The address the dialog asks about.
    pub forget: Option<String>,
    pub forgetting: Option<String>,
    pub trusting: bool,
    /// A dashboard address that waits, because browsers would warn about it.
    pub waiting: Option<String>,
    plain: bool,
}

fn detected(links: &[Link]) -> Vec<&str> {
    links.iter().filter(|l| l.detected).map(|l| l.origin.as_str()).collect()
}

fn addresses(n: usize) -> String {
    if n == 1 { "1 address".into() } else { format!("{n} addresses") }
}

impl ServerView {
    fn own_address(&self) -> Local {
        self.status.as_ref().map(|s| s.local.clone()).unwrap_or_default()
    }

    /// The address for the other devices, when one was chosen.
    pub fn used(&self) -> Option<&str> {
        self.config.as_ref().filter(|c| c.settings.mode == "proxy").map(|c| c.settings.public_url.as_str())
    }

    fn in_use(&self, origin: &str) -> bool {
        self.used() == Some(origin)
    }

    fn link(&self, origin: &str) -> Option<&Link> {
        self.links.iter().find(|l| l.origin == origin)
    }

    /// The last answer about an address, while it still says something.
    pub fn seen(&self, origin: &str) -> Option<&Seen> {
        self.address.seen.get(origin).filter(|(_, at)| (0.0..ANSWER_LASTS).contains(&(self.now() - at))).map(|(s, _)| s)
    }

    /// Why an address can't be used, and what to do about it.
    fn problem(&self, origin: &str) -> Option<(&str, &Help)> {
        match self.link(origin) {
            Some(Link { problem: Some(_), detail, help, .. }) => Some((detail, help)),
            _ => self.seen(origin).filter(|s| s.state == "failed").map(|s| (s.detail.as_str(), &s.help)),
        }
    }

    fn usable(&self, origin: &str) -> bool {
        self.problem(origin).is_none() && self.seen(origin).is_some_and(|s| s.state == "ready" || s.state == "sign-in")
    }

    /// Why nothing can be done with the addresses now.
    fn held(&self) -> Option<&'static str> {
        if self.domain.busy {
            Some("Wait until the change is done")
        } else if self.busy() {
            Some("Wait until the server is ready")
        } else if !self.running() {
            Some("Start the server first")
        } else {
            None
        }
    }

    /// The address in use, when it doesn't lead here.
    fn down(&self) -> Option<&str> {
        self.used().filter(|u| self.running() && self.problem(u).is_some())
    }

    /// An address a tunnel's own settings name, that works and waits to be used.
    pub(crate) fn ready_link(&self) -> Option<&Link> {
        if self.used().is_some() || !self.running() {
            return None;
        }
        self.other_links().into_iter().find(|l| l.sure && l.detected && self.usable(&l.origin))
    }

    /// The banners about addresses that may be closed and have something to say now.
    pub(crate) fn closable_addresses(&self) -> Vec<String> {
        [
            ("address-down", self.down().is_some()),
            ("switch-failed", self.address.attempt.is_some()),
            ("passkeys", !self.domain.notes.is_empty()),
            ("address-ready", self.ready_link().is_some()),
        ]
        .into_iter()
        .filter(|(_, on)| *on)
        .map(|(name, _)| name.to_string())
        .collect()
    }

    /// Whether an address is looked at without being asked: a tunnel's own settings name it, or it is in use. Anyone can
    /// make up the others.
    fn looks_itself(&self, origin: &str) -> bool {
        self.in_use(origin) || self.link(origin).is_some_and(|l| l.sure && l.detected && l.problem.is_none())
    }

    fn look(&mut self, origin: &str, asked: bool) {
        self.address.looked.insert(origin.into(), self.now());
        self.address.looks.push(Look { origin: origin.into(), asked, void: false });
        // Without https there is nothing to ask. The tunnel's own settings say when that changed.
        if self.link(origin).is_some_and(|l| l.problem.is_some()) {
            self.cli(Op::LinksAgain(origin.into()), &["domain", "find"]);
        } else {
            self.cli(Op::Look(origin.into()), &["domain", "check", origin]);
        }
    }

    /// Looks at the next address that is due, one at a time and only while Home shows the list.
    pub(crate) fn keep_looking(&mut self) {
        if self.held().is_some() {
            self.address.looks.iter_mut().for_each(|l| l.void = true);
            return;
        }
        if self.page != Page::Overview || !self.address.looks.is_empty() {
            return;
        }
        let now = self.now();
        let due = |o: &&str| {
            let wait = if self.in_use(o) && self.problem(o).is_some() { LOOK_AGAIN } else { LOOK_EVERY };
            self.looks_itself(o) && self.address.looked.get(*o).is_none_or(|t| !(0.0..wait).contains(&(now - t)))
        };
        let next = self.used().into_iter().chain(self.links.iter().map(|l| l.origin.as_str())).find(due).map(String::from);
        if let Some(next) = next {
            self.look(&next, false);
        }
    }

    /// Ends a look. None when its answer says nothing, otherwise whether someone asked for it.
    fn looked(&mut self, origin: &str) -> Option<bool> {
        let at = self.address.looks.iter().position(|l| l.origin == origin)?;
        let look = self.address.looks.remove(at);
        if look.void {
            self.address.looked.remove(origin);
            return None;
        }
        Some(look.asked)
    }

    pub(crate) fn look_reply(&mut self, origin: String, r: Result<Value, String>) {
        let Some(asked) = self.looked(&origin) else { return };
        match r.and_then(|v| parse::<Seen>(v).map_err(|e| e.to_string())) {
            Ok(seen) => {
                if asked {
                    let name = host(&origin);
                    match seen.state.as_str() {
                        "failed" => self.fail(format!("{name} doesn't work yet"), seen.detail.clone()),
                        "sign-in" => self.tell(format!("{name} answered"), Some(format!("{} asks people to sign in first.", seen.by))),
                        _ => self.tell(format!("{name} works"), None),
                    }
                }
                self.address.seen.insert(origin, (seen, self.now()));
            }
            Err(e) if asked => self.fail("The address wasn't checked", e),
            Err(_) => {}
        }
    }

    /// Looked again at an address that opened without https.
    pub(crate) fn links_again_reply(&mut self, origin: String, r: Result<Value, String>) {
        let asked = self.looked(&origin).unwrap_or_default();
        match r {
            Ok(v) => {
                self.set_links(v);
                let still = self.link(&origin).filter(|l| l.problem.is_some()).map(|l| (host(&l.shown()).to_string(), l.detail.clone()));
                match still {
                    Some((name, why)) if asked => self.fail(format!("{name} doesn't work yet"), why),
                    None if asked => self.tell("The address changed", Some("The list shows what leads here now.".into())),
                    _ => {}
                }
            }
            Err(e) if asked => self.fail("The address wasn't checked", e),
            Err(_) => {}
        }
    }

    /// Opens the dashboard. At localhost only where the browser won't warn, unless the person says otherwise.
    pub(crate) fn open_dashboard(&mut self, url: String) {
        let local = self.own_address();
        let here = !local.plain.is_empty() && local.url != local.plain && url.starts_with(&local.url);
        if !here || local.trusted {
            self.call(Op::Open("The dashboard didn't open"), "open_url", json!({ "url": url }));
        } else if local.can_trust && !self.address.plain {
            self.address.waiting = Some(url);
        } else {
            let url = url.replacen(&local.url, &local.plain, 1);
            self.call(Op::Open("The dashboard didn't open"), "open_url", json!({ "url": url }));
        }
    }

    fn open_page(&self, url: String) {
        self.call(Op::Open("The page didn't open"), "open_url", json!({ "url": url }));
    }

    fn connect(&mut self, origin: String, wait: bool) {
        self.domain.notes.clear();
        self.domain.busy = true;
        self.address.attempt = None;
        let mut args = vec!["domain".to_string(), "connect".into(), origin.clone()];
        if wait {
            args.push("--wait".into());
        }
        self.domain.value = origin;
        self.cli_owned(Op::Domain, args);
    }

    pub(crate) fn connect_reply(&mut self, r: Result<Value, String>) {
        let origin = self.domain.value.clone();
        if let Ok(v) = &r
            && v["state"] == "sign-in"
        {
            let text = |k: &str| v[k].as_str().unwrap_or_default().to_string();
            let url = text("url");
            self.domain.sign_in = Some((text("by"), url.clone()));
            self.connect(origin, true);
            if self.address.browser {
                self.open_page(url);
            }
            return;
        }
        self.domain.busy = false;
        let sign_in = self.domain.sign_in.take();
        let used = self.in_use(&origin);
        match r {
            Ok(v) => {
                self.domain.notes = parse(v["notes"].clone()).unwrap_or_default();
                self.hidden.retain(|h| h != "passkeys");
                self.restart_needed = false;
                // It has just been reached.
                let (state, by) = sign_in.map_or(("ready", String::new()), |(by, _)| ("sign-in", by));
                let now = self.now();
                self.address.seen.insert(origin.clone(), (Seen { state: state.into(), by, passed: true, ..Default::default() }, now));
                self.address.looked.insert(origin.clone(), now);
                self.tell(format!("{} {}", host(&origin), if used { "works" } else { "is in use now" }), None);
            }
            // Someone who chose Cancel knows.
            Err(e) if e.contains("Cancelled") => {}
            Err(e) => {
                // What is wrong now decides what to do, for this one and for the one that stays in use.
                self.address.seen.remove(&origin);
                self.address.looked.clear();
                self.address.attempt = Some((origin, e));
                self.hidden.retain(|h| h != "switch-failed");
            }
        }
        self.after_change();
    }

    pub(crate) fn stop_reply(&mut self, r: Result<Value, String>) {
        self.domain.busy = false;
        self.address.stopping = false;
        match r {
            Ok(_) => {
                self.domain.notes.clear();
                self.address.attempt = None;
                self.restart_needed = false;
                self.tell("The address isn't used any more", Some("Only this computer opens the dashboard now.".into()));
            }
            Err(e) => self.fail("The address is still in use", e),
        }
        self.after_change();
    }

    fn after_change(&mut self) {
        self.st.reset_on_config = true;
        self.refresh_config();
        self.refresh_status();
        self.run_checks();
    }

    pub(crate) fn address(&mut self, what: Do, ctl: &mut Ctl<Msg>) {
        match what {
            Do::Refresh => {
                self.address.guide = None;
                if !self.address.refreshing {
                    self.address.refreshing = true;
                    self.cli(Op::LinksRefresh, &["domain", "find", "--refresh"]);
                }
            }
            Do::Check(origin) => {
                self.address.guide = None;
                if self.held().is_some() {
                    return;
                }
                match self.address.looks.iter_mut().find(|l| l.origin == origin) {
                    Some(l) => l.asked = true,
                    None => self.look(&origin, true),
                }
            }
            Do::SwitchAsk(origin) => {
                if self.held().is_none() && self.usable(&origin) {
                    self.address.ask = Some(origin);
                }
            }
            Do::SwitchCancel => self.address.ask = None,
            Do::SwitchConfirm => {
                if let Some(origin) = self.address.ask.take().filter(|_| self.held().is_none()) {
                    self.address.browser = self.seen(&origin).is_some_and(|s| s.state == "sign-in");
                    self.connect(origin, false);
                }
            }
            Do::SignIn => {
                if let Some(origin) = self.used().map(String::from).filter(|_| self.held().is_none()) {
                    self.address.browser = true;
                    self.connect(origin, false);
                }
            }
            Do::StopAsk => self.address.stop = self.held().is_none() && self.used().is_some(),
            Do::StopCancel => self.address.stop = false,
            Do::StopConfirm => {
                if std::mem::take(&mut self.address.stop) && self.held().is_none() {
                    self.domain.busy = true;
                    self.address.stopping = true;
                    self.cli(Op::DomainOff, &["domain", "disconnect"]);
                }
            }
            Do::Fix(origin) => {
                self.address.guide = self.problem(&origin).map(|(detail, help)| Guide::Fix { origin: origin.clone(), detail: detail.into(), help: help.clone() });
            }
            Do::Away => self.address.guide = Some(Guide::Away),
            Do::Way(i) => {
                self.address.way = i;
                ctl.focus(Some(&format!("way-{i}")));
            }
            Do::HelpClose => self.address.guide = None,
            Do::OpenPage(url) => self.open_page(url),
            Do::ForgetAsk(origin) => {
                if !self.domain.busy && self.address.forgetting.is_none() && !self.in_use(&origin) {
                    self.address.forget = Some(origin);
                }
            }
            Do::ForgetCancel => self.address.forget = None,
            Do::ForgetConfirm => {
                if let Some(origin) = self.address.forget.take() {
                    self.address.forgetting = Some(origin.clone());
                    self.cli_owned(Op::Forget, vec!["domain".into(), "forget".into(), origin, "--yes".into()]);
                }
            }
            Do::Trust(open) => {
                self.address.waiting = None;
                if !self.address.trusting {
                    self.address.trusting = true;
                    self.cli(Op::Trust(open), &["certificate", "trust"]);
                }
            }
            Do::OpenPlain => {
                self.address.plain = true;
                if let Some(url) = self.address.waiting.take() {
                    self.open_dashboard(url);
                }
            }
            Do::OpenCancel => self.address.waiting = None,
            Do::Lan => {
                if !self.st.saving {
                    self.st.draft.mode = if self.st.saved.mode == "lan" { "local" } else { "lan" }.into();
                    self.st.saving = true;
                    self.cli_owned(Op::SaveSettings, vec!["config".into(), "set".into(), "mode".into(), self.st.draft.mode.clone()]);
                }
            }
        }
    }

    fn set_links(&mut self, v: Value) {
        self.links = parse(v["links"].clone()).unwrap_or_default();
        if let Ok(ways) = parse::<Vec<Help>>(v["away"].clone()) {
            self.address.ways = ways;
        }
    }

    pub(crate) fn links_reply(&mut self, r: Result<Value, String>, asked: bool) {
        if asked {
            self.address.refreshing = false;
        } else if std::mem::take(&mut self.finding) && self.address.refreshing {
            return; // The newer look is on its way.
        }
        let v = match r {
            Ok(v) => v,
            Err(e) if asked => return self.fail("Couldn't look for addresses", e),
            Err(_) => return,
        };
        let before = std::mem::take(&mut self.links);
        self.set_links(v);
        if asked {
            // Whoever looks again also wants to know what works now.
            self.address.looked.clear();
            let (before, now) = (detected(&before), detected(&self.links));
            let found = now.iter().filter(|o| !before.contains(o)).count();
            let lost = before.iter().filter(|o| !now.contains(o)).count();
            let title = match (found, lost) {
                (0, 0) => "No new addresses".to_string(),
                (f, 0) => format!("Found {}", addresses(f)),
                (0, l) => format!("{} not found any more", addresses(l)),
                (f, l) => format!("Found {}, {l} not found any more", addresses(f)),
            };
            self.tell(title, None);
        }
    }

    pub(crate) fn forget_reply(&mut self, r: Result<Value, String>, ctl: &mut Ctl<Msg>) {
        let gone = self.address.forgetting.take();
        match r {
            Ok(v) => {
                self.links.retain(|l| Some(&l.origin) != gone.as_ref());
                if self.address.attempt.as_ref().map(|(o, _)| o) == gone.as_ref() {
                    self.address.attempt = None;
                }
                self.tell("Address deleted", None);
                ctl.focus(Some("links-refresh"));
                // Someone began to use it in a terminal meanwhile.
                if v["disconnected"] == true {
                    self.after_change();
                }
            }
            Err(e) => self.fail("The address wasn't deleted", e),
        }
    }

    pub(crate) fn trust_reply(&mut self, r: Result<Value, String>, open: Option<String>) {
        self.address.trusting = false;
        match r {
            Ok(_) => {
                if let Some(s) = &mut self.status {
                    s.local.trusted = true;
                }
                self.tell("Windows trusts this address", Some("Restart your browser if it still warns.".into()));
                if let Some(url) = open {
                    self.open_dashboard(url);
                }
                self.run_checks();
            }
            Err(e) => self.fail("The address isn't trusted yet", e),
        }
        self.refresh_status();
    }
}

/// How an address is doing, in front of the words that say it.
#[derive(Clone, Copy, PartialEq)]
enum Mark {
    Plain,
    Good,
    Bad,
}

/// An address with the question it answers above it, how it is doing below, and its buttons, which go under it where both
/// don't fit.
fn entry(cx: &mut Cx<Msg>, title: Option<&str>, address: Option<&str>, key: &str, (mark, about): (Mark, String), actions: Vec<Node>) -> Node {
    let key = format!("about-{key}");
    let sign = match mark {
        Mark::Plain => None,
        Mark::Good => Some(icon("check-circle").class("size-4 text-kumo-success")),
        Mark::Bad => Some(icon("warning-circle").class("size-4 text-kumo-warning")),
    };
    cx.tooltip(&key, &about);
    let state = div()
        .class("flex min-w-0 items-start gap-1.5 text-kumo-subtle")
        .child_opt(sign.map(|i| span().class("flex h-lh shrink-0 items-center").child(i)))
        .child(span().attr("role", "status").attr("data-key", key).class("min-w-0 flex-1").text(about));
    div()
        .class("flex min-h-12 flex-wrap items-center gap-x-4 gap-y-2 border-t border-kumo-hairline px-4 py-2.5 first:border-t-0")
        .child(
            div()
                .class("grid min-w-64 flex-1 gap-0.5 text-sm")
                .child_opt(title.map(|t| span().class("font-medium").text(t)))
                .child_opt(address.map(address_text))
                .child(state),
        )
        .child(div().class("ml-auto flex items-center gap-2").children(actions))
        .into()
}

/// A button that says why it is off.
fn held_btn(v: &ServerView, cx: &mut Cx<Msg>, key: &str, label: &str, b: Button, msg: Do) -> Node {
    match v.held() {
        Some(why) => with_reason(cx, key, label, why, btn(key, b.disabled(true))),
        None => {
            cx.on_click(key, Msg::Address(msg));
            btn(key, b)
        }
    }
}

fn plain_btn(cx: &mut Cx<Msg>, key: &str, label: &str, msg: Do) -> Node {
    cx.on_click(key, Msg::Address(msg));
    btn(key, button(label))
}

fn trash(v: &ServerView, cx: &mut Cx<Msg>, l: &Link) -> Node {
    let key = format!("forget-{}", l.origin);
    let busy = v.address.forgetting.as_deref() == Some(l.origin.as_str());
    let off = v.domain.busy || v.address.forgetting.is_some();
    if !off {
        cx.on_click(&key, Msg::Address(Do::ForgetAsk(l.origin.clone())));
    }
    cx.tooltip(&key, "Delete");
    btn(&key, ghost_icon(icon("trash"), &format!("Delete {}", host(&l.shown()))).loading(busy).disabled(off))
}

pub(crate) fn host(origin: &str) -> &str {
    origin.trim_start_matches("https://").trim_start_matches("http://")
}

/// What is wrong, beside the address it is about, so that isn't said twice.
fn reason(why: &str, origin: &str) -> String {
    let why = why.trim_end_matches('.');
    why.strip_prefix(host(origin)).filter(|rest| rest.starts_with(' ')).map_or_else(|| why.into(), |rest| format!("It{rest}"))
}

/// Who can open an address, where its tunnel says so.
fn reach(v: &ServerView, origin: &str) -> &'static str {
    match v.link(origin).map(|l| l.by.as_str()) {
        Some("Tailscale") => ". It opens on devices signed in to your Tailscale",
        Some("Tailscale Funnel" | "Cloudflare Tunnel") => ". It opens from anywhere",
        _ => "",
    }
}

/// Being looked at, as far as someone should see: a look nobody asked for doesn't hide what is known.
fn checking(v: &ServerView, origin: &str) -> bool {
    let look = v.address.looks.iter().find(|l| l.origin == origin && !l.void);
    if look.is_some_and(|l| l.asked) {
        return true;
    }
    let soon = v.held().is_none() && v.looks_itself(origin) && !v.address.looked.contains_key(origin);
    v.problem(origin).is_none() && v.seen(origin).is_none() && (look.is_some() || soon)
}

/// The address the other devices use.
fn used_row(v: &ServerView, cx: &mut Cx<Msg>, url: &str) -> Node {
    let mut actions = vec![];
    let state = if v.address.stopping {
        (Mark::Plain, "Stopping".into())
    } else if v.busy() || (v.domain.busy && !v.running()) {
        (Mark::Plain, "Waiting for the server".into())
    } else if !v.running() {
        (Mark::Plain, "Offline until you start the server".into())
    } else if checking(v, url) || (v.domain.busy && v.domain.value == url) {
        (Mark::Plain, "Checking".into())
    } else if let Some((why, _)) = v.problem(url) {
        // While the banner above says it, once is enough.
        let said = v.shows("address-down");
        if !said {
            actions.push(plain_btn(cx, "fix-used", "What to do", Do::Fix(url.into())));
        }
        actions.push(held_btn(v, cx, "check-used", "Check again", button("Check again"), Do::Check(url.into())));
        (Mark::Bad, if said { "Not working now".into() } else { format!("Not working now. {}", reason(why, url)) })
    } else {
        match v.seen(url) {
            Some(s) if s.state == "sign-in" && s.passed => (Mark::Good, format!("In use. {} asks people to sign in first", s.by)),
            Some(s) if s.state == "sign-in" => {
                actions.push(held_btn(v, cx, "sign-in-used", "Sign in to check", button("Sign in to check"), Do::SignIn));
                (Mark::Plain, format!("In use. Not checked yet, because {} asks for a sign-in first", s.by))
            }
            Some(_) => (Mark::Good, format!("Working{}", reach(v, url))),
            None => (Mark::Plain, "In use".into()),
        }
    };
    actions.push(held_btn(v, cx, "stop-using", "Stop using", button("Stop using").loading(v.address.stopping), Do::StopAsk));
    actions.push(copy_button(v, cx, "origin", url));
    entry(cx, Some("On your other devices"), Some(url), "used", state, actions)
}

/// An address that isn't in use.
fn other_row(v: &ServerView, cx: &mut Cx<Msg>, l: &Link) -> Node {
    let origin = l.origin.as_str();
    let mut actions = vec![];
    let check = |cx: &mut Cx<Msg>, label: &str| held_btn(v, cx, &format!("check-{origin}"), label, button(label), Do::Check(origin.into()));
    let state = if v.domain.busy && v.domain.value == origin {
        (Mark::Plain, if v.domain.sign_in.is_some() { "Waiting for you to sign in" } else { "Switching to this address" }.into())
    } else if checking(v, origin) {
        (Mark::Plain, "Checking".into())
    } else if let Some((why, _)) = v.problem(origin) {
        actions.push(plain_btn(cx, &format!("fix-{origin}"), "What to do", Do::Fix(origin.into())));
        actions.push(check(cx, "Check again"));
        // While the banner above says it, once is enough.
        let said = v.shows("switch-failed") && v.address.attempt.as_ref().is_some_and(|(o, _)| o == origin);
        (Mark::Bad, if said { "Can't be used yet".into() } else { format!("Can't be used yet. {}", reason(why, origin)) })
    } else if let Some(s) = v.seen(origin).filter(|_| v.running()) {
        actions.push(held_btn(v, cx, &format!("use-{origin}"), "Use this address", button("Use this address"), Do::SwitchAsk(origin.into())));
        let more = if s.state == "sign-in" {
            format!(". {} asks people to sign in first", s.by)
        } else if l.by.is_empty() {
            ". Use it only if it's yours".into()
        } else {
            reach(v, origin).into()
        };
        (Mark::Good, format!("Ready to use{more}"))
    } else {
        actions.push(check(cx, "Check"));
        let about = match l {
            Link { sure: true, by, .. } => format!("Found in {by}. Not checked yet"),
            Link { detected: true, .. } => "Someone opened this server with it. Use it only if it's yours".into(),
            _ => "Found or used before, but not now".into(),
        };
        (Mark::Plain, about)
    };
    actions.push(trash(v, cx, l));
    entry(cx, None, Some(&l.shown()), origin, state, actions)
}

/// What the section is waiting for or found wrong, above it.
fn notices(v: &ServerView, cx: &mut Cx<Msg>) -> Vec<Node> {
    let d = &v.domain;
    let mut out = vec![];
    if let Some((by, url)) = d.sign_in.as_ref().filter(|_| d.busy) {
        cx.on_click("domain-open", Msg::Address(Do::OpenPage(url.clone())));
        cx.on_click("domain-cancel", Msg::DomainCancel);
        let (open, what) = if v.address.browser { ("Open again", "A page opened in your browser. Sign in there") } else { ("Open", "Open the page and sign in") };
        out.push(banner(
            Tone::Alert,
            "sign-in",
            &format!("Sign in to {by} to finish"),
            Some(text(format!("{what}. Remote Server then goes on by itself."))),
            vec![
                banner_btn("domain-cancel", Tone::Alert, banner_action(Tone::Alert, false, "Cancel", None, false, false)),
                banner_btn("domain-open", Tone::Alert, banner_action(Tone::Alert, true, open, Some("arrow-square-out"), false, false)),
            ],
        ));
    }
    let fix = |cx: &mut Cx<Msg>, key: &str, tone: Tone, origin: &str| {
        cx.on_click(key, Msg::Address(Do::Fix(origin.into())));
        vec![banner_btn(key, tone, banner_action(tone, false, "What to do", None, false, false))]
    };
    let down = v.down().filter(|_| v.shows("address-down")).and_then(|u| v.problem(u).map(|(why, _)| (u, why)));
    if let Some((url, why)) = down {
        let actions = fix(cx, "fix-down", Tone::Error, url);
        let title = format!("{} doesn't work now", host(url));
        out.push(closable_banner(cx, "close-address-down", Msg::Hide("address-down".into()), Tone::Error, "warning-circle", &title, Some(text(format!("{}.", reason(why, url)))), actions));
    }
    if let Some((origin, why)) = v.address.attempt.as_ref().filter(|_| v.shows("switch-failed")) {
        let (title, still) = match v.used() {
            Some(used) if used == origin => (format!("{} wasn't checked", host(origin)), String::new()),
            Some(used) => (format!("Didn't switch to {}", host(origin)), format!(" {} is still in use.", host(used))),
            None => (format!("Didn't switch to {}", host(origin)), " Nothing changed.".into()),
        };
        let actions = if v.problem(origin).is_some() && v.used() != Some(origin.as_str()) { fix(cx, "fix-switch", Tone::Alert, origin) } else { vec![] };
        let why = Some(text(format!("{}.{still}", reason(why, origin))));
        out.push(closable_banner(cx, "close-switch-failed", Msg::Hide("switch-failed".into()), Tone::Alert, "warning-circle", &title, why, actions));
    }
    if v.shows("passkeys") {
        let (title, why) = ("Check that you can still sign in", Some(text(d.notes.join(" "))));
        out.push(closable_banner(cx, "close-passkeys", Msg::Hide("passkeys".into()), Tone::Alert, "warning-circle", title, why, vec![]));
    }
    out
}

pub fn view(v: &ServerView, cx: &mut Cx<Msg>, s: &Status, c: &ConfigInfo) -> Vec<Node> {
    let mut out = notices(v, cx);
    let own = if s.local.url.is_empty() { target(c) } else { s.local.url.clone() };
    let warned = s.local.can_trust && !s.local.trusted;
    let mut actions = vec![];
    if warned {
        cx.on_click("trust", Msg::Address(Do::Trust(None)));
        actions.push(btn("trust", button("Trust").loading(v.address.trusting)));
    }
    if own != s.origin {
        let key = "open-local";
        if v.running() {
            cx.on_click(key, Msg::OpenDashboard(own.clone()));
        }
        cx.tooltip(key, if v.running() { "Open" } else { "Start the server first" });
        actions.push(btn(key, action_button("arrow-square-out", "Open on this computer").disabled(!v.running())));
    }
    actions.push(copy_button(v, cx, "local-address", &own));
    let about = if warned { "Only opens here. Browsers warn until Windows trusts it" } else { "Only opens here" };
    let mut rows = vec![entry(cx, Some("On this computer"), Some(&own), "local", (Mark::Plain, about.into()), actions)];

    let used = v.used();
    if let Some(url) = used {
        rows.push(used_row(v, cx, url));
    } else {
        if !s.origin.is_empty() && s.origin != own && s.origin != s.local.plain {
            let copy = copy_button(v, cx, "origin", &s.origin);
            let home = s.mode == "lan";
            let about = match (v.running(), home) {
                (false, _) => "Offline until you start the server",
                (_, true) => "Opens on devices in your home network",
                _ => "In use",
            };
            rows.push(entry(cx, Some(if home { "At home" } else { "On your other devices" }), Some(&s.origin), "origin", (Mark::Plain, about.into()), vec![copy]));
        }
        // An address already decides who reaches the server.
        rows.push(setting_row(cx, "lan-mode", "Let devices on my home network connect directly", v.st.draft.mode == "lan", Msg::Address(Do::Lan)));
    }
    let others = v.other_links();
    if used.is_none() && !v.address.ways.is_empty() && !others.iter().any(|l| v.usable(&l.origin)) {
        let how = plain_btn(cx, "away", "Show me how", Do::Away);
        rows.push(entry(cx, Some("Away from home"), None, "away", (Mark::Plain, "Not set up yet".into()), vec![how]));
    }

    if !v.address.refreshing {
        cx.on_click("links-refresh", Msg::Address(Do::Refresh));
    }
    cx.tooltip("links-refresh", "Look for addresses again");
    let refresh = btn("links-refresh", action_button("arrow-clockwise", "Look for addresses again").loading(v.address.refreshing));
    out.push(section("Address", Some(refresh), rows));
    if !others.is_empty() {
        let rows = others.into_iter().map(|l| other_row(v, cx, l)).collect();
        out.push(section("Other addresses", None, rows));
    }
    out
}

/// Numbered steps, with what to paste or open under the one it belongs to.
fn steps(v: &ServerView, cx: &mut Cx<Msg>, help: &Help) -> Node {
    let mut items: Vec<Node> = vec![];
    for (i, s) in help.steps.iter().enumerate() {
        let mut step = div().class("grid min-w-0 flex-1 gap-2").child(span().text(s.text.clone()));
        if let Some(copy) = &s.copy {
            let key = format!("step-{i}");
            let k = format!("copy-{key}");
            let copied = v.copied.as_deref() == Some(key.as_str());
            cx.on_click(&k, Msg::Copy(key, copy.clone()));
            let b = button(if copied { "Copied" } else { "Copy" }).icon(if copied { "check" } else { "copy" });
            step = step.child(
                div()
                    .class("flex min-w-0 items-center gap-2 rounded-lg bg-kumo-recessed py-1.5 pr-1.5 pl-3")
                    .child(span().class("min-w-0 flex-1 font-mono text-[0.9em]").text(copy.clone()))
                    .child(btn(&k, b)),
            );
        }
        if let Some(url) = &s.open {
            let key = format!("open-step-{i}");
            cx.on_click(&key, Msg::Address(Do::OpenPage(url.clone())));
            let name = host(url).split('/').next().unwrap_or_default();
            step = step.child(div().class("flex").child(btn(&key, button(&format!("Open {name}")).icon("arrow-square-out"))));
        }
        let number = span().class("w-4 shrink-0 text-kumo-subtle tabular-nums").text(format!("{}.", i + 1));
        items.push(el("li").class("flex items-start gap-2").child(number).child(step).into());
    }
    el("ol").class("m-0 grid list-none gap-4 p-0 text-sm").children(items).into()
}

fn guide(v: &ServerView, cx: &mut Cx<Msg>, g: &Guide) -> Node {
    let close = Msg::Address(Do::HelpClose);
    cx.on_click("help-close", close.clone());
    let mut kids = vec![];
    let again = match g {
        Guide::Fix { origin, detail, help } => {
            kids.push(dialog_heading(&help.title, Some(text(format!("{}.", reason(detail, origin))))));
            kids.push(steps(v, cx, help));
            held_btn(v, cx, "help-again", "Check again", primary("Check again"), Do::Check(origin.clone()))
        }
        Guide::Away => {
            let ways = &v.address.ways;
            let at = v.address.way.min(ways.len().saturating_sub(1));
            let why = "Pick a service that leads to this computer. The new address then shows up under Other addresses.";
            kids.push(dialog_heading("Open the dashboard away from home", Some(text(why))));
            if ways.len() > 1 {
                let tabs: Vec<(String, String)> = ways.iter().enumerate().map(|(i, w)| (i.to_string(), w.name.clone())).collect();
                kids.push(segmented(cx, "way", None, &tabs, &at.to_string(), |i| Msg::Address(Do::Way(i.parse().unwrap_or_default()))));
            }
            if let Some(way) = ways.get(at) {
                kids.push(div().class("grid gap-3").child(el("h3").class("m-0 text-sm font-medium").text(way.title.clone())).child(steps(v, cx, way)).into());
            }
            cx.on_click("help-again", Msg::Address(Do::Refresh));
            btn("help-again", primary("Look for the address"))
        }
    };
    kids.push(dialog_actions(vec![btn("help-close", button("Close")), again]));
    dialog(cx, "address-help", DialogSize::Lg, DIALOG, Some(close), kids)
}

/// What changes with a switch, only as far as it applies.
fn switch_dialog(v: &ServerView, cx: &mut Cx<Msg>, origin: &str) -> Node {
    let to = host(origin);
    let mode = v.config.as_ref().map(|c| c.settings.mode.as_str()).unwrap_or_default();
    let mut lines = match (v.used().map(host), mode) {
        (Some(used), _) => vec![
            format!("Your other devices then open the dashboard at {to}, not at {used} any more."),
            format!("Computers you added at {used} stay connected only while it still leads here."),
        ],
        (_, "lan") => vec![
            format!("Your other devices then open the dashboard at {to}. Your home network address stops working."),
            "Computers you added over your home network go offline until you add them again.".into(),
        ],
        _ => vec![format!("Your other devices can then open the dashboard at {to}.")],
    };
    if v.status.as_ref().is_some_and(|s| s.connected > 0) {
        lines.push("The server restarts, so connected devices drop out for a moment.".into());
    }
    let seen = v.seen(origin);
    if let Some(s) = seen.filter(|s| s.state == "sign-in") {
        lines.push(format!("{} asks you to sign in first, and your browser opens for that. Remote Connect can't sign in there, so you can only add this computer, not others.", s.by));
    }
    if v.link(origin).is_some_and(|l| l.by.is_empty() && l.detected) {
        lines.push("Use it only if it's yours. Remote Server only knows it because someone opened it.".into());
    }
    lines.extend(seen.iter().flat_map(|s| s.notes.iter().cloned()));
    let first = lines.remove(0);
    let more = (!lines.is_empty()).then(|| {
        let lines: Vec<Node> = lines.into_iter().map(|l| el("p").class("m-0").text(l).into()).collect();
        div().class("-mt-3 grid gap-3 text-sm text-kumo-subtle").children(lines).into()
    });
    confirm_dialog(cx, "switch-dialog", "Use this address?", Some(first), "Use this address", false, Msg::Address(Do::SwitchConfirm), Msg::Address(Do::SwitchCancel), more)
}

pub fn dialogs(v: &ServerView, cx: &mut Cx<Msg>) -> Vec<Node> {
    let mut out = vec![];
    if let Some(origin) = &v.address.ask {
        out.push(switch_dialog(v, cx, origin));
    }
    if let Some(url) = v.used().filter(|_| v.address.stop) {
        let what = format!("Only this computer can open the dashboard then, and computers you added at {} go offline. It stays in the list, so you can use it again.", host(url));
        out.push(confirm_dialog(cx, "stop-using-dialog", "Stop using this address?", Some(what), "Stop using", true, Msg::Address(Do::StopConfirm), Msg::Address(Do::StopCancel), None));
    }
    if let Some(g) = &v.address.guide {
        out.push(guide(v, cx, g));
    }
    if let Some(origin) = &v.address.forget {
        let name = v.link(origin).map_or_else(|| origin.clone(), Link::shown);
        let what = format!("{} is removed from the list. It comes back when you look for addresses again, if a tunnel or proxy still leads here.", host(&name));
        out.push(confirm_dialog(cx, "forget-dialog", "Delete this address?", Some(what), "Delete", true, Msg::Address(Do::ForgetConfirm), Msg::Address(Do::ForgetCancel), None));
    }
    if let Some(url) = &v.address.waiting {
        let cancel = Msg::Address(Do::OpenCancel);
        cx.on_click("trust-dialog-cancel", cancel.clone());
        cx.on_click("trust-dialog-plain", Msg::Address(Do::OpenPlain));
        cx.on_click("trust-dialog-ok", Msg::Address(Do::Trust(Some(url.clone()))));
        out.push(dialog(cx, "trust-dialog", DialogSize::Lg, DIALOG, Some(cancel), vec![
            dialog_heading(
                "Let Windows trust this address?",
                Some(text("The dashboard uses a certificate made on this computer, for localhost only. Browsers warn about it until Windows trusts it. Windows asks you once: choose Yes. It's removed when you uninstall Remote Server.")),
            ),
            dialog_actions(vec![
                btn("trust-dialog-cancel", button("Cancel")),
                btn("trust-dialog-plain", button("Open without HTTPS")),
                btn("trust-dialog-ok", primary("Trust and open")),
            ]),
        ]));
    }
    out
}
