//! What the window draws for the current state. Class strings follow what Kumo 2.20 rendered for the earlier web
//! window, so both look the same.

use crate::address;
use crate::info::about;
use crate::*;
use remote_ui::kumo::components::{input_classes, Radio, RadioAppearance, RadioItem, Size};
use remote_ui::kumo::node::{div, el, icon, span, El, Node};
use remote_ui::kumo_native::ui::Cx;
use remote_ui::{
    appearance_row, banner, banner_action, banner_btn, btn, button, card, closable_banner, control_row, destructive, dialog, dialog_actions, dialog_heading, fact, format_uptime,
    ghost_icon, icon_button, nav_row, primary, quiet, row, row_actions, row_icon, section, title_bar_with, DialogSize, Logo, Mark, TitleMsgs, Tone, UpdateState, Updates,
};

pub(crate) const DIALOG: &str = "max-h-[calc(100dvh-4rem)] overflow-y-auto grid gap-6 p-8";
/// Characters of an address that fit between its state and its buttons in the smallest window.
const ADDRESS_LINE: usize = 26;
const MAIN: &str = "grid min-h-0 flex-1 grid-cols-1 content-start gap-6 overflow-y-auto px-8 pt-6 pb-8";
/// `.settings-width`: one column of at most 800px, centered, with the scrollbar's room on both sides.
const NARROW: &str = "grid-cols-[minmax(0,800px)] justify-center";

pub(crate) fn text(t: impl Into<String>) -> Node {
    Node::Text(t.into())
}

fn kind_label(kind: &str) -> &'static str {
    match kind {
        "manual" => "Manual",
        "before-restore" => "Before restore",
        _ => "Automatic",
    }
}

// ------------------------------------------------------------------ pieces

/// An address in full. The layout breaks lines only at spaces, so a long one is split after a dot, a dash or a slash.
pub(crate) fn address_text(address: &str) -> Node {
    let mut parts: Vec<Node> = vec![];
    let mut rest = address;
    while let Some((limit, _)) = rest.char_indices().nth(ADDRESS_LINE) {
        let cut = rest[..limit].rfind(['.', '-', '/']).map_or(limit, |i| i + 1);
        parts.push(span().text(&rest[..cut]).into());
        rest = &rest[cut..];
    }
    parts.push(span().text(rest).into());
    div().class("flex min-w-0 flex-wrap text-sm tabular-nums").children(parts).into()
}

pub(crate) fn setting_row(cx: &mut Cx<Msg>, key: &str, label: &str, checked: bool, toggle: Msg) -> Node {
    remote_ui::setting_row(cx, key, label, None, checked, None, toggle)
}

fn page_heading(cx: &mut Cx<Msg>, title: &str, back: bool, actions: Vec<Node>) -> Node {
    remote_ui::page_heading(cx, title, back.then_some(Msg::Back), actions)
}

pub(crate) fn copy_button(v: &ServerView, cx: &mut Cx<Msg>, key: &str, copy: &str) -> Node {
    copy_named(v, cx, key, &format!("Copy {}", crate::address::host(copy)), copy)
}

pub(crate) fn copy_named(v: &ServerView, cx: &mut Cx<Msg>, key: &str, name: &str, copy: &str) -> Node {
    let k = format!("copy-{key}");
    let copied = v.copied.as_deref() == Some(key);
    cx.on_click(&k, Msg::Copy(key.into(), copy.into()));
    cx.tooltip(&k, if copied { "Copied" } else { "Copy" });
    let i = if copied { icon("check").class("text-kumo-success") } else { icon("copy") };
    btn(&k, row_icon(i, if copied { "Copied" } else { name }))
}

fn setup_code(v: &ServerView, cx: &mut Cx<Msg>, code: &str) -> Node {
    // In two halves, so a narrow window shows it on two lines instead of cutting it.
    let half = code.match_indices('-').nth(3).map_or(code.len(), |(i, _)| i + 1);
    let halves = [&code[..half], &code[half..]].into_iter().filter(|h| !h.is_empty()).map(|h| span().text(h).into()).collect::<Vec<Node>>();
    let copy = row_actions(vec![], vec![copy_named(v, cx, "setup-code", "Copy setup code", code)]);
    fact("Setup code", vec![div().class("flex min-w-0 flex-wrap py-1 font-mono text-sm tabular-nums").children(halves).into()], Some(copy))
}

/// A text field as Kumo's Input, optionally with a label and an error under it.
#[allow(clippy::too_many_arguments)]
fn field(cx: &mut Cx<Msg>, key: &str, label: Option<&str>, value: &str, placeholder: Option<&str>, error: &str, change: impl Fn(String) -> Msg + 'static) -> Node {
    cx.on_input(key, value, change);
    let mut input = el("input").attr("type", "text").attr("value", value).attr("data-key", key).class(input_classes(Size::Base, !error.is_empty())).class("w-full");
    if let Some(p) = placeholder {
        input = input.attr("placeholder", p);
    }
    let mut root = div().class("grid gap-2");
    if let Some(l) = label {
        input = input.attr("aria-label", l);
        root = root.child(el("label").class("m-0 text-sm font-medium text-kumo-default select-none").child(span().class("inline-flex items-center gap-1").text(l)));
    }
    root = root.child(input);
    if !error.is_empty() {
        root = root.child(div().attr("role", "alert").class("text-sm leading-snug text-kumo-danger col-span-full basis-full").text(error));
    }
    root.into()
}

pub(crate) fn segmented(cx: &mut Cx<Msg>, key: &str, legend: Option<&str>, options: &[(String, String)], value: &str, pick: impl Fn(&str) -> Msg) -> Node {
    let mut r = Radio::new(options.iter().map(|(v, l)| RadioItem::new(l.clone(), v.clone())).collect()).appearance(RadioAppearance::Segmented).horizontal().value(value);
    r.legend = legend.map(String::from);
    remote_ui::radio(cx, key, r, |i| pick(&options[i].0))
}

pub(crate) fn confirm_dialog(cx: &mut Cx<Msg>, key: &str, title: &str, description: Option<String>, confirm: &str, destructive_: bool, ok: Msg, cancel: Msg, body: Option<Node>) -> Node {
    let (c, o) = (format!("{key}-cancel"), format!("{key}-ok"));
    cx.on_click(&c, cancel.clone());
    cx.on_click(&o, ok);
    let mut children = vec![dialog_heading(title, description.map(text))];
    children.extend(body);
    children.push(dialog_actions(vec![btn(&c, button("Cancel")), btn(&o, if destructive_ { destructive(confirm) } else { primary(confirm) })]));
    dialog(cx, key, DialogSize::Base, DIALOG, Some(cancel), children)
}

/// One column of at most 800px, centered, on every page, as in Remote Connect.
fn main_el(key: &str, items: Vec<Node>) -> El {
    let column = div().class("mx-auto grid w-full max-w-[800px] min-w-0 grid-cols-1 content-start gap-6").children(items);
    el("main").attr("data-key", key).class(MAIN).attr("data-kumo-scrollbar", "stable-both").child(column)
}

// ------------------------------------------------------------------ root

pub fn root(v: &ServerView, cx: &mut Cx<Msg>) -> Node {
    let keep = v.config.as_ref().is_some_and(|c| c.settings.startup.keep_running_when_closed) && v.status.is_some();
    let bar = title_bar_with(
        cx,
        Logo::Server,
        v.name,
        None,
        v.maximized,
        if keep { "Close to the notification area" } else { "Close" },
        TitleMsgs { minimize: Msg::Minimize, maximize: Msg::Maximize, close: Msg::Close },
    );
    let mut body = div().class("flex min-h-0 flex-1 flex-col");
    let mut overlays: Vec<Node> = vec![];
    match (&v.status, &v.config) {
        (None, _) | (_, None) if !v.load_error.is_empty() => {
            cx.scroll("main-error");
            let heading = page_heading(cx, "Remote Server", false, vec![]);
            let problem = banner(Tone::Error, "warning-circle", "The remote-server command didn't answer", Some(text(v.load_error.clone())), vec![]);
            body = body.child(main_el("main-error", vec![heading, problem]));
        }
        (Some(s), Some(c)) if !c.exists => {
            let _ = s;
            body = body.child(setup(v, cx, c));
        }
        (Some(s), Some(c)) => {
            if v.page == Page::Settings {
                body = body.children(settings(v, cx, s, c));
            } else {
                let key = format!("main-{:?}", v.page).to_lowercase();
                cx.scroll(&key);
                let items = match v.page {
                    Page::Overview => overview(v, cx, s, c),
                    Page::Help => help(v, cx),
                    Page::Backups => backups(v, cx),
                    Page::Settings => vec![],
                };
                body = body.child(main_el(&key, items));
            }
            if let Some(what) = v.st.apply {
                overlays.push(apply_dialog(v, cx, what, s.connected));
            }
            if v.stop_open {
                overlays.push(confirm_dialog(
                    cx,
                    "stop-dialog",
                    "Stop the server?",
                    Some(format!("{} and the dashboard goes offline until you start the server again.", disconnect(s.connected))),
                    "Stop",
                    true,
                    Msg::StopConfirm,
                    Msg::StopCancel,
                    None,
                ));
            }
            if let Some(report) = &v.report {
                overlays.push(remote_ui::report_dialog(cx, DIALOG, Some(report), Msg::ReportClose, Msg::ReportCopy));
            }
            if let Some((time, list)) = test_log(v).filter(|_| v.test_log) {
                overlays.push(remote_ui::test_log_dialog(cx, DIALOG, &time, list, Msg::TestLog(false), Msg::TestLogCopy));
            }
            if let Some(list) = &v.confirm {
                overlays.push(fix_dialog(cx, list));
            }
            if let Some(info) = v.info.and_then(info::find) {
                overlays.push(remote_ui::info_dialog(cx, info, Msg::Info(None)));
            }
            if v.install_open
                && let Update::Ready(version) = &v.update
            {
                overlays.push(confirm_dialog(
                    cx,
                    "update-dialog",
                    &format!("Update to {version}?"),
                    Some("Your data is backed up first. Remote Server then stops for about a minute while it updates, and devices reconnect.".into()),
                    "Update",
                    false,
                    Msg::InstallConfirm,
                    Msg::InstallCancel,
                    None,
                ));
            }
            if let Some((_, label)) = &v.bk.restoring {
                overlays.push(confirm_dialog(
                    cx,
                    "restore-dialog",
                    "Restore this backup?",
                    Some(format!(
                        "The server's data is replaced with {label}. The current data is backed up first, so you can undo this.{}",
                        if v.running() { " The server stops and starts again, and devices reconnect." } else { "" }
                    )),
                    "Restore",
                    true,
                    Msg::RestoreConfirm,
                    Msg::RestoreCancel,
                    None,
                ));
            }
            if let Some((_, label)) = &v.bk.delete_ask {
                overlays.push(confirm_dialog(
                    cx,
                    "delete-backup-dialog",
                    "Delete this backup?",
                    Some(format!("The backup from {label} will be permanently deleted.")),
                    "Delete backup",
                    true,
                    Msg::BackupDeleteConfirm,
                    Msg::BackupDeleteCancel,
                    None,
                ));
            }
        }
        _ => body = body.child(div().class("flex-1")),
    }
    overlays.extend(address::dialogs(v, cx));
    let shell = div().class("flex h-full flex-col overflow-hidden bg-kumo-canvas").child(bar).child(body);
    if v.page != Page::Overview {
        cx.on_escape(if v.page == Page::Backups && v.bk.schedule_open { Msg::BackupScheduleEdit(false) } else { Msg::Back });
    }
    let mut root = div().class("relative h-full w-full bg-kumo-canvas text-kumo-default").child(shell).children(overlays);
    if let Some(t) = remote_ui::toasts(cx, &v.toasts, Msg::CloseToast) {
        root = root.child(t);
    }
    root.into()
}

/// "3 devices disconnect", to go on with.
fn disconnect(n: u32) -> String {
    if n == 1 { "1 device disconnects".into() } else { format!("{n} devices disconnect") }
}

/// Before a change of the network settings that restarts the server while people are connected, or that Windows may ask
/// about.
fn apply_dialog(v: &ServerView, cx: &mut Cx<Msg>, what: Apply, connected: u32) -> Node {
    let lan = v.st.saved.mode == "lan";
    if connected == 0 && (what == Apply::Settings || !lan) {
        let (title, ok) = if what == Apply::Lan { ("Let your other devices in?", "Continue") } else { ("Restart the server?", "Save and restart") };
        return confirm_dialog(cx, "apply-dialog", title, Some(FIREWALL_NOTE.into()), ok, false, Msg::ApplyConfirm, Msg::ApplyCancel, None);
    }
    let (says, on) = match what {
        Apply::Lan if lan => (format!("{} while it restarts. Devices on your home network can't open the dashboard any more.", disconnect(connected)), false),
        Apply::Lan => (format!("{} for a moment while it restarts.", disconnect(connected)), true),
        Apply::Settings => (format!("{} for a moment while it restarts with the new settings.", disconnect(connected)), lan),
    };
    let says = if on && v.windows() { format!("{says} Windows may ask to let your other devices through. Choose Yes.") } else { says };
    let ok = if what == Apply::Settings { "Save and restart" } else { "Restart" };
    confirm_dialog(cx, "apply-dialog", "Restart the server?", Some(says), ok, false, Msg::ApplyConfirm, Msg::ApplyCancel, None)
}

// ------------------------------------------------------------------ overview

fn restart_banner(v: &ServerView, cx: &mut Cx<Msg>) -> Option<Node> {
    v.shows("restart").then(|| {
        cx.on_click("apply-now", Msg::RestartServer);
        closable_banner(
            cx,
            "close-restart",
            Msg::Hide("restart".into()),
            Tone::Alert,
            "warning-circle",
            "Restart the server to use the new network settings",
            (v.windows() && v.st.saved.mode == "lan").then(|| text("Windows may ask to let your other devices through. Choose Yes.")),
            vec![banner_btn("apply-now", Tone::Alert, banner_action(Tone::Alert, false, "Restart", None, false, false))],
        )
    })
}

/// Running or not, as the dot and the word after it.
fn state(v: &ServerView, s: &Status) -> (Mark, &'static str, Option<&'static str>) {
    match v.power {
        Some(p) => (Mark::Idle, p.label(), None),
        None if v.running() => (Mark::Good, "Running", None),
        None if s.state == "starting" || v.recovery.retrying => (Mark::Idle, "Starting", None),
        None => (Mark::Bad, "Stopped", Some("Nobody can open the dashboard until you choose Start.")),
    }
}

fn overview(v: &ServerView, cx: &mut Cx<Msg>, s: &Status, c: &ConfigInfo) -> Vec<Node> {
    let running = v.running();
    let start_stop = if v.busy() {
        btn("power", button(v.power.map_or("Starting", |p| p.label())).loading(true).disabled(true))
    } else if running {
        cx.on_click("power", Msg::StopAsk);
        btn("power", destructive("Stop"))
    } else {
        cx.on_click("power", Msg::StartServer);
        btn("power", primary("Start"))
    };
    cx.on_click("open-settings", Msg::Go(Page::Settings));
    cx.tooltip("open-settings", "Settings");
    let mut out = vec![div()
        .class("flex min-h-9 items-center gap-2")
        .child(
            div()
                .class("flex min-w-0 flex-1 items-center gap-2.5")
                .child(icon("hard-drives").class("size-6 shrink-0 text-kumo-default"))
                .child(el("h1").class("text-kumo-default font-semibold min-w-0 truncate text-2xl leading-8").text(s.name.clone())),
        )
        .child(start_stop)
        .child(btn("open-settings", icon_button("gear-six", "Settings")))
        .into()];
    if let Some(e) = &s.settings_error {
        cx.on_click("open-help", Msg::Go(Page::Help));
        out.push(banner(
            Tone::Error,
            "warning-circle",
            "The settings file has a problem",
            Some(text(e.clone())),
            vec![banner_btn("open-help", Tone::Error, banner_action(Tone::Error, false, "Diagnostics", None, false, false))],
        ));
    }
    out.extend(restart_banner(v, cx));
    let blocked = v.checks.as_deref().unwrap_or_default().iter().find(|c| c.id == "firewall" && fixable(c));
    if let (Some(check), false) = (blocked.filter(|_| v.shows("firewall")), v.fixing.is_some()) {
        cx.on_click("allow-firewall", Msg::FixAsk(vec![check.clone()]));
        out.push(closable_banner(
            cx,
            "close-firewall",
            Msg::Hide("firewall".into()),
            Tone::Alert,
            "warning-circle",
            "Windows Firewall is blocking your other devices",
            None,
            vec![banner_btn("allow-firewall", Tone::Alert, banner_action(Tone::Alert, false, "Allow", None, false, false))],
        ));
    }
    if let Some(problem) = &v.recovery.problem {
        cx.on_click("retry", Msg::Retry);
        out.push(banner(
            Tone::Error,
            "warning-circle",
            "Remote Server couldn't be started",
            Some(text(problem.clone())),
            vec![banner_btn("retry", Tone::Error, banner_action(Tone::Error, false, "Try again", None, false, false))],
        ));
    } else if v.recovery.retrying && !running {
        out.push(banner(Tone::Alert, "warning-circle", "The server didn't start. Trying again", None, vec![]));
    } else if s.stopped_unexpectedly {
        cx.on_click("crash-help", Msg::Go(Page::Help));
        out.push(banner(
            Tone::Error,
            "warning-circle",
            "The server stopped unexpectedly",
            None,
            vec![banner_btn("crash-help", Tone::Error, banner_action(Tone::Error, false, "Diagnostics", None, false, false))],
        ));
    }
    out.extend(address::down_banner(v, cx));
    if v.shows("address-changed") {
        out.push(closable_banner(
            cx,
            "address-seen",
            Msg::AddressSeen,
            Tone::Alert,
            "warning-circle",
            "This server's address changed",
            Some(text("Pair your devices with the new address below.")),
            vec![],
        ));
    }
    if v.shows("no-network") {
        out.push(closable_banner(cx, "close-no-network", Msg::Hide("no-network".into()), Tone::Alert, "warning-circle", "This computer isn't connected to a network", None, vec![]));
    }

    // The first thing to do in the dashboard. Its address takes the setup code along.
    if let Some(url) = s.setup_url.as_ref().filter(|_| running && !v.busy()) {
        cx.on_click("open-dashboard", Msg::OpenDashboard(url.clone()));
        let open = banner_btn("open-dashboard", Tone::Info, banner_action(Tone::Info, true, "Open dashboard", None, false, false));
        out.push(banner(Tone::Info, "user-plus", "Create the owner account", None, vec![open]));
    }
    if let Update::Ready(version) = &v.update {
        let name = format!("update {version}");
        if v.shows(&name) {
            cx.on_click("home-update", Msg::InstallAsk);
            let install = banner_btn("home-update", Tone::Info, banner_action(Tone::Info, false, "Update", None, false, false));
            let title = format!("Remote Server {version} is available");
            out.push(closable_banner(cx, "close-update", Msg::Hide(name), Tone::Info, "arrow-circle-up", &title, None, vec![install]));
        }
    }

    let (mark, words, more) = state(v, s);
    let mut computer = vec![fact("Status", vec![remote_ui::state(cx, "status", mark, words, more)], None)];
    if let Some(code) = &s.setup_code {
        computer.push(setup_code(v, cx, code));
    }
    let uptime = match s.uptime_seconds.filter(|_| running) {
        Some(n) => format_uptime(n),
        None if running => "Unknown".into(),
        None => "0 minutes".into(),
    };
    let (mark, tests) = match problems(v) {
        _ if v.checking => (Mark::Idle, "Testing".to_string()),
        None => (Mark::Idle, "Not tested".into()),
        Some(0) => (Mark::Good, "No issues".into()),
        Some(1) => (Mark::Warn, "1 issue".into()),
        Some(n) => (Mark::Warn, format!("{n} issues")),
    };
    let last_backup = v.backups.first().map_or_else(|| "No backups yet".to_string(), |b| format!("Last backup {}", fmt::lower_first(&v.day(&b.created_at))));
    computer.extend([
        fact("Connected devices", vec![text(if running { s.connected.to_string() } else { "0".into() })], None),
        fact("Uptime", vec![text(uptime)], None),
        nav_row(cx, "nav-backups", "Backups", &last_backup, None, Msg::Go(Page::Backups)),
        nav_row(cx, "nav-help", "Diagnostics", &tests, Some(mark), Msg::Go(Page::Help)),
    ]);
    out.extend(address::view(v, cx, s, c));
    out.push(section("This computer", None, computer));
    out
}

// ------------------------------------------------------------------ first run

fn setup(v: &ServerView, cx: &mut Cx<Msg>, c: &ConfigInfo) -> Node {
    cx.scroll("main-setup");
    let mut items = vec![page_heading(cx, &format!("Set up {}", remote_ui::split_dev(v.name).0), false, vec![])];
    if let Some(r) = &v.setup.result {
        cx.on_click("setup-open", Msg::OpenDashboard(r.setup_url.clone().unwrap_or_else(|| r.origin.clone())));
        cx.on_click("setup-done", Msg::SetupDone);
        let copy = row_actions(vec![], vec![copy_button(v, cx, "setup-origin", &r.origin)]);
        let mut rows = vec![
            fact("Status", vec![remote_ui::state(cx, "status", Mark::Good, "Running", None)], None),
            fact("Address", vec![address_text(&r.origin)], Some(copy)),
        ];
        if let Some(code) = &r.setup_code {
            rows.push(setup_code(v, cx, code));
        }
        if r.firewall.as_ref().is_some_and(|f| f.state == "blocked") {
            items.push(banner(
                Tone::Alert,
                "warning-circle",
                "Windows Firewall is blocking your other devices",
                Some(text("Choose Done, then Allow to try again.")),
                vec![],
            ));
        }
        items.push(card(rows));
        items.push(
            div()
                .class("flex justify-end gap-2")
                .child(btn("setup-done", button("Done")))
                .child(btn("setup-open", primary("Open dashboard")))
                .into(),
        );
    } else {
        let local = format!("https://localhost:{}", c.settings.port);
        let sign_in = if v.windows() { "Start with Windows" } else { "Start when I sign in" };
        items.push(card(vec![
            fact("Address", vec![address_text(&local)], None),
            setting_row(cx, "setup-startup", sign_in, !v.setup.manual_start, Msg::SetupAtSignIn),
        ]));
        cx.on_click("setup-go", Msg::SetupGo);
        items.push(
            div()
                .class("flex justify-end")
                .child(btn("setup-go", primary("Start Remote Server").loading(v.setup.working)))
                .into(),
        );
    }
    main_el("main-setup", items).into()
}

// ------------------------------------------------------------------ diagnostics

fn problem(c: &Check) -> bool {
    c.status == "warn" || c.status == "fail"
}

pub(crate) fn fixable(c: &Check) -> bool {
    c.fix.is_some() && problem(c)
}

/// How many tests need attention, once they ran.
fn problems(v: &ServerView) -> Option<usize> {
    v.checks.as_ref().map(|c| c.iter().filter(|c| problem(c)).count())
}

/// When the tests ran and what each of them did, once they have run.
fn test_log(v: &ServerView) -> Option<(String, Vec<remote_ui::TestLog<'_>>)> {
    let checks = v.checks.as_ref().filter(|c| !c.is_empty())?;
    let list = checks.iter().map(|c| remote_ui::TestLog { status: &c.status, title: &c.title, lines: &c.log }).collect();
    Some((fmt::time(v.local(v.checked_at?)), list))
}

pub(crate) fn test_log_text(v: &ServerView) -> Option<String> {
    let (time, list) = test_log(v)?;
    let version = v.status.as_ref().map_or("", |s| &s.version);
    Some(remote_ui::test_log_text(format!("Remote Server {version}").trim_end(), &time, list))
}

/// What was tested and how it went: what needs attention first, then the rest.
fn help(v: &ServerView, cx: &mut Cx<Msg>) -> Vec<Node> {
    let checks = v.checks.as_deref();
    let fixes: Vec<Check> = checks.unwrap_or_default().iter().filter(|c| fixable(c)).cloned().collect();
    let fixing = v.fixing.is_some();
    let idle = !v.checking && !fixing;
    cx.on_click("copy-report", Msg::CopyReport);
    let log = remote_ui::view_log(cx, test_log(v).is_some(), idle, Msg::TestLog(true));
    let mut actions = vec![log, btn("copy-report", button("Copy report").loading(v.reporting))];
    // One alone has its own button in the list.
    if fixes.len() > 1 {
        if idle {
            cx.on_click("fix-all", Msg::FixAsk(fixes));
        }
        actions.push(btn("fix-all", button("Fix issues").disabled(!idle)));
    }
    if idle {
        cx.on_click("run-checks", Msg::RunChecks);
    }
    actions.push(btn("run-checks", primary("Run tests").loading(v.checking).disabled(!idle)));
    if let Some(t) = v.checked_at.filter(|_| idle) {
        cx.tooltip("run-checks", format!("Last run at {}", fmt::time(v.local(t))));
    }
    let mut out = vec![page_heading(cx, "Diagnostics", true, actions)];
    let Some(checks) = checks else {
        out.push(quiet(if v.checking { "Testing" } else { "The tests couldn't run" }));
        return out;
    };
    let tests = checks
        .iter()
        .map(|c| {
            let fix = c.fix.as_ref().filter(|_| problem(c)).map(|f| {
                let k = format!("fix-{}", c.id);
                if idle {
                    cx.on_click(&k, Msg::FixAsk(vec![c.clone()]));
                }
                btn(&k, button(&f.label).loading(v.fixing.as_deref() == Some(f.id.as_str())).disabled(!idle))
            });
            remote_ui::Test { status: &c.status, title: &c.title, detail: &c.detail, fix }
        })
        .collect();
    out.push(remote_ui::tests(tests));
    out
}

fn fix_dialog(cx: &mut Cx<Msg>, list: &[Check]) -> Node {
    if list.len() == 1 && list[0].id == "firewall" {
        let why = Some(FIREWALL_NOTE.to_string());
        return confirm_dialog(cx, "fix-dialog", "Let your other devices in?", why, "Continue", false, Msg::FixConfirm, Msg::FixCancel, None);
    }
    if let [Check { fix: Some(fix), .. }] = list {
        let (title, says) = match fix.id.as_str() {
            "reset-settings" => ("Reset settings?", "Address, port, startup and backup settings go back to their defaults. A copy of the old file is kept."),
            "clear-stale-lock" => ("Let the server start again?", "It stopped while it was starting, and what that left behind keeps it from starting."),
            "restart-server" => ("Restart the server?", "It then uses the current settings. Connected devices disconnect for a moment."),
            "use-current-address" => ("Use the new address?", "Restart the server after this, then pair your devices again with the new address."),
            _ => ("Fix this issue?", ""),
        };
        let says = (!says.is_empty()).then(|| says.to_string());
        return confirm_dialog(cx, "fix-dialog", title, says, &fix.label, false, Msg::FixConfirm, Msg::FixCancel, None);
    }
    let admin = list.iter().any(|c| c.fix.as_ref().is_some_and(|f| f.needs_admin));
    let ul = el("ul").class("m-0 grid list-none gap-1 p-0 text-sm").children(
        list.iter()
            .map(|c| el("li").text(format!("{}: {}", c.title, c.fix.as_ref().map_or("", |f| f.label.as_str()))).into())
            .collect::<Vec<Node>>(),
    );
    confirm_dialog(
        cx,
        "fix-dialog",
        "Fix these issues?",
        admin.then(|| "Windows asks for administrator approval to change the firewall.".to_string()),
        "Fix",
        false,
        Msg::FixConfirm,
        Msg::FixCancel,
        Some(ul.into()),
    )
}

// ------------------------------------------------------------------ backups

fn backup_schedule(v: &ServerView, cx: &mut Cx<Msg>) -> Node {
    let Some(config) = &v.config else { return quiet("Loading") };
    let saved = &config.settings.backups;
    let d = &v.bk.schedule;
    let saving = v.bk.pending_schedules != 0;
    let mut rows = vec![setting_row(cx, "daily", "Automatic backups", saved.daily, if saving { Msg::None } else { Msg::Daily })];
    if saved.daily && !v.bk.schedule_open {
        let every = saved.every.unwrap_or(1);
        let unit = saved.unit.as_deref().unwrap_or("days");
        let period = if every == 1 { unit.trim_end_matches('s').into() } else { format!("{every} {unit}") };
        let summary = if unit == "hours" {
            format!("Every {period}")
        } else {
            format!("Every {period} at {}", fmt::hour_minute(saved.hour, saved.minute))
        };
        cx.on_click("backup-schedule-edit", Msg::BackupScheduleEdit(true));
        let edit = btn("backup-schedule-edit", button("Edit").aria_label("Edit schedule"));
        rows.push(fact("Schedule", vec![text(summary)], Some(row_actions(vec![edit], vec![]))));
    }
    if saved.daily && v.bk.schedule_open {
        let options = |items: &[(&str, &str)]| items.iter().map(|(key, label)| (key.to_string(), label.to_string())).collect::<Vec<_>>();
        let presets = options(&[("six", "6 hours"), ("day", "1 day"), ("week", "1 week"), ("custom", "Custom")]);
        let mut fields = vec![segmented(cx, "backup-preset", Some("Interval"), &presets, d.choice, |key| {
            Msg::BackupPreset(match key { "six" => "six", "day" => "day", "week" => "week", _ => "custom" })
        })];
        if d.choice == "custom" {
            let units = options(&[("hours", "Hours"), ("days", "Days"), ("weeks", "Weeks")]);
            // Beside the number it belongs to, which says what it is. A screen reader hears its name.
            let mut unit = segmented(cx, "backup-unit", None, &units, d.unit, |key| {
                Msg::BackupUnit(match key { "hours" => "hours", "weeks" => "weeks", _ => "days" })
            });
            if let Node::El(group) = &mut unit {
                group.attrs.push(("aria-label".into(), "Unit".into()));
            }
            fields.push(div().class("flex flex-wrap items-start gap-3")
                .child(div().class("w-36").child(field(cx, "backup-every", Some("Repeat every"), &d.every, None, d.interval_error, Msg::BackupEvery)))
                .child(div().class("pt-7").child(unit)).into());
        }
        if d.unit != "hours" {
            fields.push(div().class("w-52").child(field(cx, "backup-time", Some("Local time"), &d.time,
                Some("HH:MM"), d.time_error, Msg::BackupTime)).into());
        }
        if !saving {
            cx.on_click("backup-schedule-save", Msg::BackupScheduleSave);
            cx.on_click("backup-schedule-cancel", Msg::BackupScheduleEdit(false));
            cx.on_submit("backup-every", Msg::BackupScheduleSave);
            cx.on_submit("backup-time", Msg::BackupScheduleSave);
        }
        fields.push(div().class("flex justify-end gap-2")
            .child(btn("backup-schedule-cancel", button("Cancel").disabled(saving)))
            .child(btn("backup-schedule-save", button("Save").loading(saving))).into());
        rows.push(div().class("grid gap-3 border-t border-kumo-hairline px-4 py-3").children(fields).into());
    }
    let options = [("7", "7 days"), ("14", "14 days"), ("30", "30 days"), ("custom", "Custom")].map(|(a, b)| (a.to_string(), b.to_string()));
    let keep = segmented(cx, "keep", None, &options, &v.bk.keep, |k| {
        Msg::Keep(match k {
            "7" => "7",
            "30" => "30",
            "custom" => "custom",
            _ => "14",
        })
    });
    rows.push(about(cx, "keep", remote_ui::choice_row("Keep automatic backups for", keep)));
    if v.bk.keep == "custom" {
        cx.on_blur("keep-days", Msg::CustomBlur);
        cx.on_submit("keep-days", Msg::CustomBlur);
        rows.push(number_row(cx, "keep-days", "Days to keep", &v.bk.custom, &v.bk.custom_error, Msg::CustomInput));
    }
    card(rows)
}

fn backups(v: &ServerView, cx: &mut Cx<Msg>) -> Vec<Node> {
    let busy = v.busy() || v.bk.creating || v.bk.deleting;
    if !busy {
        cx.on_click("restore-file", Msg::RestoreFile);
    }
    if !busy { cx.on_click("backup-create", Msg::BackupCreate); }
    let mut out = vec![page_heading(
        cx,
        "Backups",
        true,
        vec![
            btn("restore-file", button("Restore from a file").disabled(busy)),
            btn("backup-create", primary("Back up now").disabled(busy).loading(v.bk.creating)),
        ],
    )];

    out.push(backup_schedule(v, cx));

    cx.on_click("backups-folder", Msg::OpenBackupsFolder);
    cx.tooltip("backups-folder", "Open folder");
    let folder = btn("backups-folder", ghost_icon(icon("folder-open"), "Open the backups folder"));
    let rows = if v.backups.is_empty() {
        vec![row(vec![span().class("text-sm text-kumo-subtle").text("No backups yet").into()])]
    } else {
        v.backups
            .iter()
            .map(|bk| {
                let day = v.day(&bk.created_at);
                let (ek, rk) = (format!("export-{}", bk.id), format!("restore-{}", bk.id));
                let dk = format!("delete-{}", bk.id);
                cx.tooltip(&dk, "Delete");
                cx.tooltip(&ek, "Save a copy");
                cx.on_click(&ek, Msg::ExportBackup(bk.id.clone()));
                if !busy {
                    cx.on_click(&rk, Msg::RestoreAsk(Some(bk.id.clone()), format!("the backup from {}", fmt::lower_first(&day))));
                    cx.on_click(&dk, Msg::BackupDeleteAsk(bk.id.clone(), fmt::lower_first(&day)));
                }
                row(vec![
                    span()
                        .class("grid min-w-0 flex-1 gap-0.5 text-sm")
                        .child(span().text(day.clone()))
                        .child(span().class("text-kumo-subtle tabular-nums").text(format!("{}, {}", kind_label(&bk.kind), fmt::size(bk.size))))
                        .into(),
                    row_actions(
                        vec![btn(&rk, button("Restore").aria_label(&format!("Restore the backup from {}", fmt::lower_first(&day))).disabled(busy))],
                        vec![
                            btn(&ek, row_icon(icon("download-simple"), &format!("Save a copy of the backup from {}", fmt::lower_first(&day)))),
                            btn(&dk, row_icon(icon("trash"), &format!("Delete the backup from {}", fmt::lower_first(&day))).disabled(busy)),
                        ],
                    ),
                ])
            })
            .collect()
    };
    out.push(section("Saved backups", Some(folder), rows));
    out
}

// ------------------------------------------------------------------ settings

/// The section both apps share, with what the last check found.
fn updates(v: &ServerView, cx: &mut Cx<Msg>, version: &str) -> Node {
    let u = &v.updates;
    let state = match (&v.update, &u.error) {
        (Update::Ready(new), _) => UpdateState::Available(new),
        (Update::Installing(new), _) => UpdateState::Installing(new),
        (Update::Newest, None) => UpdateState::Newest,
        (_, Some(why)) => UpdateState::Problem(why),
        _ if u.running => UpdateState::Checking,
        _ => UpdateState::Unchecked,
    };
    let section = Updates {
        version,
        badge: version.contains("-dev.").then_some("Dev"),
        state,
        checked_at: u.at.map(|t| (fmt::time(v.local(t)), std::time::Duration::from_secs_f64((v.now() - t).max(0.0)))),
        checking: u.running,
        check: Msg::CheckUpdate,
        action: ("Update", Msg::InstallAsk),
        automatic: v.auto_update,
        toggle: Msg::AutoUpdate,
        stopped: None,
    };
    remote_ui::updates_section(cx, section, about)
}

/// A row with a number to type. The label names the field.
fn number_row(cx: &mut Cx<Msg>, key: &str, label: &str, value: &str, error: &str, change: impl Fn(String) -> Msg + 'static) -> Node {
    let mut input = field(cx, key, None, value, None, error, change);
    if let Node::El(field) = &mut input
        && let Some(Node::El(input)) = field.children.first_mut()
    {
        input.attrs.push(("aria-label".into(), label.into()));
        input.class.push_str(" w-28");
        field.class.push_str(" justify-items-end");
    }
    let row = control_row(vec![span().class("min-w-0 flex-1 py-1 text-sm").text(label).into(), div().class("py-1").child(input).into()]);
    about(cx, key, row)
}

fn settings(v: &ServerView, cx: &mut Cx<Msg>, s: &Status, c: &ConfigInfo) -> Vec<Node> {
    cx.scroll("main-settings");
    let mut items = vec![page_heading(cx, "Settings", true, vec![])];
    items.extend(restart_banner(v, cx));

    let at_sign_in = c.settings.startup.at_sign_in;
    let sign_in = if v.windows() { "Start with Windows" } else { "Start when I sign in" };
    let sign_in = setting_row(cx, "startup", sign_in, at_sign_in, Msg::SignIn);
    let appearance = appearance_row(cx, v.appearance, Msg::Appearance);
    items.push(section("General", None, vec![sign_in, appearance]));

    items.push(updates(v, cx, &s.version));
    items.push(remote_ui::advanced_button(cx, v.advanced, Msg::Advanced));
    if v.advanced {
        items.extend(advanced(v, cx, s, c));
    }

    let dirty = v.dirty();
    let footer = dirty.then(|| {
        if !v.st.saving {
            cx.on_click("discard", Msg::Discard);
        }
        cx.on_click("save", Msg::SaveSettings);
        el("footer").attr("data-kumo-scrollbar", "stable-both").class("grid shrink-0 overflow-hidden px-8").class(NARROW).child(
            div()
                .class("flex flex-wrap items-center justify-end gap-2 border-t border-kumo-line py-3")
                .child(span().attr("role", "status").class("mr-auto text-sm text-kumo-subtle").text("Unsaved changes"))
                .child(btn("discard", button("Discard").disabled(v.st.saving)))
                .child(btn("save", primary(if v.cuts_off() { "Save and restart" } else { "Save changes" }).loading(v.st.saving))),
        )
    });
    let mut out: Vec<Node> = vec![main_el("main-settings", items).into()];
    out.extend(footer.map(Node::from));
    out
}

/// What few people need. The network settings are saved together, as they need a restart.
fn advanced(v: &ServerView, cx: &mut Cx<Msg>, s: &Status, c: &ConfigInfo) -> Vec<Node> {
    let d = &v.st.draft;
    let mut rows = vec![number_row(cx, "port", "Port", &d.port, &v.st.port_error, Msg::DraftPort)];
    // Automatic unless there is more than one network to choose from, or one was chosen before.
    if d.mode == "lan" && (c.addresses.len() > 1 || !d.lan_address.is_empty()) {
        let automatic = [(String::new(), "Automatic".to_string())];
        let chosen = (!d.lan_address.is_empty() && !c.addresses.contains(&d.lan_address)).then(|| d.lan_address.clone());
        let opts: Vec<(String, String)> = automatic.into_iter().chain(c.addresses.iter().cloned().chain(chosen).map(|a| (a.clone(), a))).collect();
        let pick = segmented(cx, "lan", None, &opts, &d.lan_address, |a| Msg::DraftLan(a.into()));
        rows.push(about(cx, "lan", remote_ui::choice_row("This computer's address", pick)));
    }

    cx.on_click("data-folder", Msg::OpenDataFolder);
    cx.tooltip("data-folder", "Open folder");
    cx.tooltip("status-Data folder", &s.data_dir);
    let folder = fact(
        "Data folder",
        vec![span().attr("data-key", "status-Data folder").class("block min-w-0 truncate").text(s.data_dir.clone()).into()],
        Some(row_actions(vec![], vec![btn("data-folder", row_icon(icon("folder-open"), "Open the data folder"))])),
    );
    rows.push(folder);

    let none = s.database.bytes <= 0.0;
    let mut database = |key: &str, glyph: &str, does: &str, label: &str, msg: Msg| {
        let b = row_icon(icon(glyph), label);
        if none {
            return remote_ui::with_reason(cx, key, label, "There is no activity yet", btn(key, b.disabled(true)));
        }
        cx.on_click(key, msg);
        cx.tooltip(key, does);
        btn(key, b)
    };
    let icons = vec![
        database("db-show", "folder-open", "Show in folder", "Show the activity database in its folder", Msg::DbShow),
        database("db-open", "arrow-square-out", "Open", "Open the activity database", Msg::DbOpen),
    ];
    let size = if none { "Empty".to_string() } else { fmt::size(s.database.bytes) };
    rows.push(about(cx, "database", fact("Activity database", vec![text(size)], Some(row_actions(vec![], icons)))));
    vec![section("Network and data", None, rows)]
}
