//! The Address section on Home: this computer's own address, the ones that lead here from elsewhere, and what can be
//! done with each. A link counts only once it has reached this server (cli/domain.ts).

use crate::view::{action_button, address_text, confirm_dialog, copy_button, setting_row, text, DIALOG};
use crate::*;
use remote_ui::kumo::node::{div, span};
use remote_ui::{banner, banner_action, banner_btn, btn, button, dialog, dialog_actions, dialog_heading, ghost_icon, primary, row, section, DialogSize, Tone};

/// How the dashboard is reached from outside the home network. `{}` is where a tunnel points.
pub fn anywhere(target: &str) -> String {
    format!("To open it from anywhere, point a Cloudflare Tunnel, Tailscale or your own proxy at {target}.")
}

/// What a tunnel or proxy is pointed at. It stays plain http, which every proxy takes without more settings.
pub fn target(c: &ConfigInfo) -> String {
    format!("http://localhost:{}", c.settings.port)
}

#[derive(Clone, Debug)]
pub enum Do {
    /// Looks again now, and brings back deleted addresses that still lead here.
    Refresh,
    /// Moves to an address in the list.
    Show(String),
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

#[derive(Default)]
pub struct AddressState {
    pub refreshing: bool,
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

    fn in_use(&self, origin: &str) -> bool {
        self.config.as_ref().is_some_and(|c| c.settings.mode == "proxy" && c.settings.public_url == origin)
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

    pub(crate) fn address(&mut self, what: Do, ctl: &mut Ctl<Msg>) {
        match what {
            Do::Refresh => {
                if !self.address.refreshing {
                    self.address.refreshing = true;
                    self.cli(Op::LinksRefresh, &["domain", "find", "--refresh"]);
                }
            }
            Do::Show(origin) => ctl.focus(Some(&format!("use-{origin}"))),
            Do::ForgetAsk(origin) => {
                if !self.domain.busy && self.address.forgetting.is_none() {
                    self.address.forget = Some(origin);
                }
            }
            Do::ForgetCancel => self.address.forget = None,
            Do::ForgetConfirm => {
                if let Some(origin) = self.address.forget.take() {
                    // Disconnecting restarts the server.
                    self.domain.busy = self.in_use(&origin);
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

    pub(crate) fn links_reply(&mut self, r: Result<Value, String>, asked: bool) {
        if asked {
            self.address.refreshing = false;
        } else if std::mem::take(&mut self.finding) && self.address.refreshing {
            return; // The newer look is on its way.
        }
        let links: Vec<Link> = match r {
            Ok(v) => parse(v["links"].clone()).unwrap_or_default(),
            Err(e) if asked => return self.fail("Couldn't look for addresses", e),
            Err(_) => return,
        };
        if asked {
            let (before, now) = (detected(&self.links), detected(&links));
            let found = now.iter().filter(|o| !before.contains(o)).count();
            let lost = before.iter().filter(|o| !now.contains(o)).count();
            let title = match (found, lost) {
                (0, 0) => "Nothing changed".to_string(),
                (f, 0) => format!("Found {}", addresses(f)),
                (0, l) => format!("{} not detected any more", addresses(l)),
                (f, l) => format!("Found {}, {l} not detected any more", addresses(f)),
            };
            self.tell(title, None);
        }
        self.links = links;
    }

    pub(crate) fn forget_reply(&mut self, r: Result<Value, String>, ctl: &mut Ctl<Msg>) {
        let gone = self.address.forgetting.take();
        let was_busy = std::mem::take(&mut self.domain.busy);
        match r {
            Ok(v) => {
                self.links.retain(|l| Some(&l.origin) != gone.as_ref());
                let disconnected = v["disconnected"] == true;
                if disconnected {
                    self.domain.notes.clear();
                    self.domain.error.clear();
                    self.restart_needed = false;
                }
                self.tell("Address deleted", disconnected.then(|| "Remote Server is on this computer only.".into()));
                ctl.focus(Some("links-refresh"));
            }
            Err(e) => self.fail("The address wasn't deleted", e),
        }
        if was_busy {
            self.st.reset_on_config = true;
            self.refresh_config();
            self.refresh_status();
            self.run_checks();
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

/// An address with what it is below, and its buttons, which go under it where both don't fit.
fn entry(cx: &mut Cx<Msg>, origin: &str, about: &str, actions: Vec<Node>) -> Node {
    let key = format!("about-{origin}");
    cx.tooltip(&key, about);
    div()
        .class("flex min-h-12 flex-wrap items-center gap-x-4 gap-y-2 border-t border-kumo-hairline px-4 py-2.5 first:border-t-0")
        .child(
            div()
                .class("grid min-w-64 flex-1 gap-0.5 text-sm")
                .child(address_text(origin))
                .child(span().attr("role", "status").attr("data-key", key).class("text-kumo-subtle").text(about)),
        )
        .child(div().class("ml-auto flex items-center gap-2").children(actions))
        .into()
}

fn trash(v: &ServerView, cx: &mut Cx<Msg>, origin: &str) -> Node {
    let key = format!("forget-{origin}");
    let busy = v.address.forgetting.as_deref() == Some(origin);
    let off = v.domain.busy || v.address.forgetting.is_some();
    if !off {
        cx.on_click(&key, Msg::Address(Do::ForgetAsk(origin.into())));
    }
    cx.tooltip(&key, "Delete");
    btn(&key, ghost_icon(remote_ui::kumo::node::icon("trash"), &format!("Delete {}", host(origin))).loading(busy).disabled(off))
}

fn host(origin: &str) -> &str {
    origin.trim_start_matches("https://")
}

/// What the section is waiting for or found wrong, above it.
fn notices(v: &ServerView, cx: &mut Cx<Msg>, broken: Option<String>) -> Vec<Node> {
    let d = &v.domain;
    let mut out = vec![];
    if let Some((by, url)) = d.sign_in.as_ref().filter(|_| d.busy) {
        cx.on_click("domain-open", Msg::OpenDashboard(url.clone()));
        cx.on_click("domain-cancel", Msg::DomainCancel);
        out.push(banner(
            Tone::Alert,
            "sign-in",
            &format!("Sign in to {by} to finish"),
            Some(text("Open the link and sign in. Remote Server connects it when the page arrives here.")),
            vec![
                banner_btn("domain-cancel", Tone::Alert, banner_action(Tone::Alert, false, "Cancel", None, false, false)),
                banner_btn("domain-open", Tone::Alert, banner_action(Tone::Alert, true, "Open", Some("arrow-square-out"), false, false)),
            ],
        ));
    }
    for note in &d.notes {
        out.push(banner(Tone::Alert, "warning-circle", "Your passkeys don't work at the new address", Some(text(note.clone())), vec![]));
    }
    out.extend(broken.map(|w| banner(Tone::Error, "warning-circle", "This link doesn't reach Remote Server", Some(text(w)), vec![])));
    out
}

pub fn view(v: &ServerView, cx: &mut Cx<Msg>, s: &Status, c: &ConfigInfo) -> Vec<Node> {
    let d = &v.domain;
    let connected = c.settings.mode == "proxy";
    let unreached = v.checks.iter().flatten().find(|k| connected && k.id == "public-url" && k.status == "fail").map(|k| format!("{}.", k.detail.trim_end_matches('.')));
    let wrong = if d.error.is_empty() { unreached } else { Some(d.error.clone()) };
    let failed = wrong.is_some();
    let mut out = notices(v, cx, wrong);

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
    let about = if warned { "This computer only. Browsers warn until Windows trusts it" } else { "This computer only" };
    let mut rows = vec![entry(cx, &own, about, actions)];

    if connected {
        let url = &c.settings.public_url;
        let mut actions = vec![];
        if failed {
            cx.on_click("domain-connect", Msg::DomainConnect);
            actions.push(btn("domain-connect", primary("Try again").loading(d.busy && d.value == *url).disabled(d.busy)));
        }
        cx.on_click("domain-off", Msg::DomainOff);
        actions.push(btn("domain-off", button("Disconnect").disabled(d.busy)));
        actions.push(copy_button(v, cx, "origin", url));
        actions.push(trash(v, cx, url));
        rows.push(entry(cx, url, if failed { "Not working" } else { "In use" }, actions));
    } else if !s.origin.is_empty() && s.origin != own && s.origin != s.local.plain {
        let copy = copy_button(v, cx, "origin", &s.origin);
        rows.push(entry(cx, &s.origin, if s.mode == "lan" { "Devices on your home network" } else { "In use" }, vec![copy]));
    }

    let found = v.other_links();
    for l in &found {
        let key = format!("use-{}", l.origin);
        cx.on_click(&key, Msg::DomainUse(l.origin.clone()));
        let from = match l {
            Link { detected: false, .. } => "Not detected now".to_string(),
            Link { sure: true, by, .. } => format!("Found in {by}"),
            _ => "A request came through it. Use it only if it's yours".into(),
        };
        let bin = trash(v, cx, &l.origin);
        rows.push(entry(cx, &l.origin, &from, vec![btn(&key, button("Use").loading(d.busy && d.value == l.origin).disabled(d.busy)), bin]));
    }
    if !connected && found.is_empty() {
        rows.push(row(vec![span().class("min-w-0 flex-1 text-sm text-kumo-subtle").text(format!("{} The link shows up here.", anywhere(&target(c)))).into()]));
    }
    // A link already decides who reaches the server.
    if !connected {
        rows.push(setting_row(cx, "lan-mode", "Let devices on my home network connect directly", v.st.draft.mode == "lan", Msg::Address(Do::Lan)));
    }

    if !v.address.refreshing {
        cx.on_click("links-refresh", Msg::Address(Do::Refresh));
    }
    cx.tooltip("links-refresh", "Look for addresses again");
    let refresh = btn("links-refresh", action_button("arrow-clockwise", "Look for addresses again").loading(v.address.refreshing));
    out.push(section("Address", Some(refresh), rows));
    out
}

pub fn dialogs(v: &ServerView, cx: &mut Cx<Msg>) -> Vec<Node> {
    let mut out = vec![];
    if let Some(origin) = &v.address.forget {
        let name = host(origin);
        let back = "It comes back when you refresh the list, if a tunnel or proxy still leads here.";
        let what = if v.in_use(origin) {
            format!("{name} is in use. Remote Server disconnects it and is then on this computer only, so devices added at this address go offline. {back}")
        } else {
            format!("{name} is removed from the list. {back}")
        };
        let confirm = if v.in_use(origin) { "Disconnect and delete" } else { "Delete" };
        out.push(confirm_dialog(cx, "forget-dialog", "Delete this address?", Some(what), confirm, true, Msg::Address(Do::ForgetConfirm), Msg::Address(Do::ForgetCancel), None));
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
