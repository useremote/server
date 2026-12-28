//! What the window draws for the current state. Class strings follow what Kumo 2.20 rendered for the earlier web
//! window, so both look the same.

use crate::address;
use crate::info::about;
use crate::*;
use remote_ui::kumo::components::{input_classes, Button, ButtonVariant, Radio, RadioAppearance, RadioItem, Size};
use remote_ui::kumo::node::{div, el, icon, span, El, Node};
use remote_ui::kumo_native::ui::Cx;
use remote_ui::{
    appearance_row, banner, banner_action, banner_btn, btn, button, card, closable_banner, control_row, destructive, dialog, dialog_actions, dialog_heading, dot, format_uptime,
    ghost_icon, icon_button, nav_row, primary, row, section, title_bar_with, DialogSize, TitleMsgs, Tone, UpdateState, Updates,
};

pub(crate) const DIALOG: &str = "max-h-[calc(100dvh-4rem)] overflow-y-auto grid gap-6 p-8";
/// Characters of an address that fit beside its label in the smallest window.
const ADDRESS_LINE: usize = 34;
const MAIN: &str = "grid min-h-0 flex-1 grid-cols-1 content-start gap-6 overflow-y-auto px-8 pt-6 pb-8";
/// `.settings-width`: one column of at most 800px, centered, with the scrollbar's room on both sides.
const NARROW: &str = "grid-cols-[minmax(0,800px)] justify-center";

pub(crate) fn text(t: impl Into<String>) -> Node {
    Node::Text(t.into())
}

fn sm(b: Button) -> Button {
    b.size(Size::Sm)
}

fn kind_label(kind: &str) -> &'static str {
    match kind {
        "manual" => "Manual",
        "before-restore" => "Before restore",
        _ => "Automatic",
    }
}

// ------------------------------------------------------------------ pieces

/// A label and a value, with an optional action at the end.
fn fact(label: &str, value: Vec<Node>, action: Option<Node>) -> Node {
    let mut c = vec![
        span().class("w-32 shrink-0 text-sm text-kumo-subtle").text(label).into(),
        div().class("flex min-w-0 flex-1 items-center gap-2 text-sm").children(value).into(),
    ];
    c.extend(action);
    control_row(c)
}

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

fn action_row(cx: &mut Cx<Msg>, label: &str, value: Option<String>, actions: Vec<Node>) -> Node {
    let mut c = vec![span()
        .class("grid min-w-0 flex-1 gap-0.5 text-sm")
        .child(span().text(label))
        .child_opt(value.filter(|v| !v.is_empty()).map(|v| {
            let key = format!("status-{label}");
            cx.tooltip(&key, &v);
            span().attr("role", "status").attr("data-key", key).class("block truncate text-kumo-subtle").text(v)
        }))
        .into()];
    c.extend(actions);
    row(c)
}

pub(crate) fn setting_row(cx: &mut Cx<Msg>, key: &str, label: &str, checked: bool, toggle: Msg) -> Node {
    remote_ui::setting_row(cx, key, label, None, checked, None, toggle)
}

fn page_heading(cx: &mut Cx<Msg>, title: &str, meta: Option<String>, back: bool, actions: Vec<Node>) -> Node {
    remote_ui::page_heading(cx, title, meta, back.then_some(Msg::Back), actions)
}

/// A quiet square button with an icon, the same size as the copy button.
pub(crate) fn action_button(name: &str, label: &str) -> Button {
    ghost_icon(icon(name), label)
}

pub(crate) fn copy_button(v: &ServerView, cx: &mut Cx<Msg>, key: &str, copy: &str) -> Node {
    let k = format!("copy-{key}");
    let copied = v.copied.as_deref() == Some(key);
    cx.on_click(&k, Msg::Copy(key.into(), copy.into()));
    cx.tooltip(&k, if copied { "Copied" } else { "Copy" });
    let i = if copied { icon("check").class("text-kumo-success") } else { icon("copy") };
    btn(&k, ghost_icon(i, if copied { "Copied" } else { "Copy address" }))
}

fn setup_code(v: &ServerView, cx: &mut Cx<Msg>, code: &str) -> Node {
    // In two halves, so a narrow window shows it on two lines instead of cutting it.
    let half = code.match_indices('-').nth(3).map_or(code.len(), |(i, _)| i + 1);
    let halves = [&code[..half], &code[half..]].into_iter().filter(|h| !h.is_empty()).map(|h| span().text(h).into()).collect::<Vec<Node>>();
    fact("Setup code", vec![div().class("flex min-w-0 flex-wrap font-mono text-sm tabular-nums").children(halves).into()], Some(copy_button(v, cx, "setup-code", code)))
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
        "text-kumo-brand",
        v.name,
        None,
        v.maximized,
        if keep { "Close to the notification area" } else { "Close" },
        TitleMsgs { minimize: Msg::Minimize, maximize: Msg::Maximize, close: Msg::Close },
    );
    let mut body = div().class("flex min-h-0 flex-1 flex-col");
    let mut overlays: Vec<Node> = vec![];
    match (&v.status, &v.config) {
        (None, _) if !v.load_error.is_empty() => {
            cx.scroll("main-error");
            let heading = page_heading(cx, "Remote Server", None, false, vec![]);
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
                    Page::Overview => {
                        let home = overview(v, cx, s);
                        with_update(v, cx, home)
                    }
                    Page::Help => help(v, cx),
                    Page::Backups => backups(v, cx, s),
                    Page::Settings => vec![],
                };
                body = body.child(main_el(&key, items));
            }
            if v.stop_open {
                let n = s.connected;
                overlays.push(confirm_dialog(
                    cx,
                    "stop-dialog",
                    "Stop the server?",
                    Some(format!(
                        "{} and the dashboard goes offline until you start the server again.",
                        if n == 1 { "1 device disconnects".to_string() } else { format!("{n} devices disconnect") }
                    )),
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
                    &format!("Install version {version}?"),
                    Some("Your data is backed up first. Remote Server then stops for about a minute while it updates, and devices reconnect.".into()),
                    "Install update",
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

/// Home with the update that was found below its heading.
fn with_update(v: &ServerView, cx: &mut Cx<Msg>, mut home: Vec<Node>) -> Vec<Node> {
    if let Update::Ready(version) = &v.update {
        cx.on_click("home-update", Msg::InstallAsk);
        let label = span().class("min-w-0 flex-1 text-sm").text(format!("Remote Server {version} is available"));
        home.insert(1.min(home.len()), card(vec![row(vec![label.into(), btn("home-update", button("Install update"))])]));
    }
    home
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
            vec![banner_btn("apply-now", Tone::Alert, banner_action(Tone::Alert, false, "Apply now", Some("arrow-clockwise"), false, false))],
        )
    })
}

fn overview(v: &ServerView, cx: &mut Cx<Msg>, s: &Status) -> Vec<Node> {
    let running = v.running();
    let start_stop = if v.busy() {
        btn("power", button(v.power.map_or("Starting", |p| p.label())).loading(true).disabled(true))
    } else if running {
        cx.on_click("power", Msg::StopAsk);
        btn("power", destructive("Stop").icon("stop-circle"))
    } else {
        cx.on_click("power", Msg::StartServer);
        btn("power", primary("Start").icon("play"))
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
    // A tunnel someone already set up. Addresses only seen in a request wait in the list below.
    let idle = !v.domain.busy && !v.busy() && v.address.attempt.is_none();
    if let Some(l) = v.ready_link().filter(|_| idle && v.shows("address-ready")) {
        cx.on_click("use-ready", Msg::Address(address::Do::SwitchAsk(l.origin.clone())));
        out.push(closable_banner(
            cx,
            "close-address-ready",
            Msg::Hide("address-ready".into()),
            Tone::Info,
            "link",
            "You can open the dashboard on your other devices",
            Some(text(format!("{} is ready to use.", address::host(&l.origin)))),
            vec![banner_btn("use-ready", Tone::Info, banner_action(Tone::Info, false, "Use this address", None, false, false))],
        ));
    }
    if s.address_changed_from.is_some() {
        cx.on_click("address-seen", Msg::AddressSeen);
        out.push(banner(
            Tone::Alert,
            "warning-circle",
            "This server's address changed",
            Some(text("Pair your devices with the new address below.")),
            vec![banner_btn("address-seen", Tone::Alert, banner_action(Tone::Alert, false, "OK", None, false, false))],
        ));
    }
    if v.shows("no-network") {
        out.push(closable_banner(cx, "close-no-network", Msg::Hide("no-network".into()), Tone::Alert, "warning-circle", "This computer isn't connected to a network", None, vec![]));
    }

    let target = s.setup_url.clone().unwrap_or_else(|| s.origin.clone());
    if running {
        cx.on_click("open-dashboard", Msg::OpenDashboard(target));
    } else {
        cx.tooltip("open-dashboard", "Start the server first");
    }
    let state = match v.power {
        Some(p) => format!("{}.", p.label()),
        None if running => "Running.".into(),
        None if s.state == "starting" => "Starting.".into(),
        None => "Stopped. Nobody can open the dashboard.".into(),
    };
    let mut status = vec![];
    if running || v.busy() {
        status.push(dot(running && v.power.is_none()).into());
    }
    status.push(span().attr("role", "status").text(state).into());
    let open = btn("open-dashboard", button("Open dashboard").icon("arrow-square-out").disabled(!running));
    let mut dash = vec![fact("Status", status, Some(open))];
    if let Some(code) = &s.setup_code {
        dash.push(setup_code(v, cx, code));
    }
    out.push(section("Connection", None, dash));
    if let Some(c) = &v.config {
        out.extend(address::view(v, cx, s, c));
    }

    let tests = match problems(v) {
        _ if v.checking => "Testing".to_string(),
        None => "Not tested yet".into(),
        Some(0) => "All tests passed".into(),
        Some(1) => "1 issue".into(),
        Some(n) => format!("{n} issues"),
    };
    let last_backup = v.backups.first().map_or_else(|| "No backups yet".to_string(), |b| format!("Last backup {}", fmt::lower_first(&v.day(&b.created_at))));
    out.push(section(
        "This computer",
        None,
        vec![
            fact("Connected devices", vec![text(if running { s.connected.to_string() } else { "0".into() })], None),
            fact("Uptime", vec![text(if running {
                s.uptime_seconds.map_or_else(|| "Unknown".into(), |n| {
                    if n < 60 { "Less than a minute".into() } else { format_uptime(n) }
                })
            } else if s.state == "starting" { "Starting".into() } else { "Stopped".into() })], None),
            nav_row(cx, "nav-backups", "Backups", &last_backup, None, Msg::Go(Page::Backups)),
            nav_row(cx, "nav-help", "Diagnostics", &tests, problems(v).map(|n| n == 0), Msg::Go(Page::Help)),
        ],
    ));
    out
}

// ------------------------------------------------------------------ first run

fn setup(v: &ServerView, cx: &mut Cx<Msg>, c: &ConfigInfo) -> Node {
    cx.scroll("main-setup");
    let mut items = vec![page_heading(cx, &format!("Set up {}", remote_ui::split_dev(v.name).0), None, false, vec![])];
    if let Some(r) = &v.setup.result {
        cx.on_click("setup-open", Msg::OpenDashboard(r.setup_url.clone().unwrap_or_else(|| r.origin.clone())));
        cx.on_click("setup-done", Msg::SetupDone);
        let mut rows = vec![row(vec![
            span()
                .class("flex min-w-0 flex-1 items-center gap-1")
                .child(address_text(&r.origin))
                .child(copy_button(v, cx, "setup-origin", &r.origin))
                .into(),
            btn("setup-open", primary("Open dashboard").icon("arrow-square-out")),
        ])];
        if let Some(code) = &r.setup_code {
            rows.push(setup_code(v, cx, code));
        }
        rows.push(action_row(cx, "Create the owner account in the dashboard, then add your devices there.", None, vec![btn("setup-done", button("Done"))]));
        if r.firewall.as_ref().is_some_and(|f| f.state == "blocked") {
            items.push(banner(
                Tone::Alert,
                "warning-circle",
                "Windows Firewall is blocking your other devices",
                Some(text("Choose Done, then Allow to try again.")),
                vec![],
            ));
        }
        items.push(section("Remote Server is running", None, rows));
    } else {
        let local = format!("https://localhost:{}", c.settings.port);
        let sign_in = if v.windows() { "Start with Windows" } else { "Start when I sign in" };
        items.push(card(vec![
            action_row(cx, "Runs on this computer at", Some(local), vec![]),
            setting_row(cx, "setup-startup", sign_in, !v.setup.manual_start, Msg::SetupAtSignIn),
        ]));
        items.push(el("p").class("m-0 text-sm text-kumo-subtle").text("You can also open it on your phone and away from home. Set that up later, under Address.").into());
        cx.on_click("setup-go", Msg::SetupGo);
        items.push(
            div()
                .class("flex justify-end")
                .child(btn("setup-go", primary("Start Remote Server").icon("play").loading(v.setup.working)))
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

/// What was tested and how it went: what needs attention first, then the rest.
fn help(v: &ServerView, cx: &mut Cx<Msg>) -> Vec<Node> {
    let checks = v.checks.as_deref();
    let fixes: Vec<Check> = checks.unwrap_or_default().iter().filter(|c| fixable(c)).cloned().collect();
    let fixing = v.fixing.is_some();
    let idle = !v.checking && !fixing;
    cx.on_click("copy-report", Msg::CopyReport);
    let mut actions = vec![btn("copy-report", button("Copy report").icon("copy").loading(v.reporting))];
    if !fixes.is_empty() {
        if idle {
            cx.on_click("fix-all", Msg::FixAsk(fixes));
        }
        actions.push(btn("fix-all", button("Fix issues").icon("wrench").disabled(!idle).loading(fixing)));
    }
    if idle {
        cx.on_click("run-checks", Msg::RunChecks);
    }
    actions.push(btn("run-checks", primary("Run tests").icon("arrow-clockwise").loading(v.checking).disabled(!idle)));
    let meta = v.checked_at.map(|t| format!("Tested at {}", fmt::time(v.local(t))));
    let mut out = vec![page_heading(cx, "Diagnostics", meta, true, actions)];
    let Some(checks) = checks else {
        out.push(card(vec![row(vec![span().class("text-sm").text(if v.checking { "Testing" } else { "The tests couldn't run" }).into()])]));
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
                btn(&k, sm(button(&f.label)).loading(v.fixing.as_deref() == Some(f.id.as_str())).disabled(!idle))
            });
            remote_ui::Test { status: &c.status, title: &c.title, detail: &c.detail, fix }
        })
        .collect();
    out.extend(remote_ui::tests(tests));
    out
}

fn fix_dialog(cx: &mut Cx<Msg>, list: &[Check]) -> Node {
    if list.len() == 1 && list[0].id == "firewall" {
        let why = Some(FIREWALL_NOTE.to_string());
        return confirm_dialog(cx, "fix-dialog", "Let your other devices in?", why, "Continue", false, Msg::FixConfirm, Msg::FixCancel, None);
    }
    let title = if list.len() == 1 { format!("{}?", list[0].fix.as_ref().map_or("", |f| f.label.as_str())) } else { "Fix these issues?".into() };
    let admin = list.iter().any(|c| c.fix.as_ref().is_some_and(|f| f.needs_admin));
    let ul = el("ul").class("m-0 grid list-none gap-1 p-0 text-sm").children(
        list.iter()
            .map(|c| el("li").text(format!("{}: {}", c.title, c.fix.as_ref().map_or("", |f| f.label.as_str()))).into())
            .collect::<Vec<Node>>(),
    );
    confirm_dialog(
        cx,
        "fix-dialog",
        &title,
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
    let Some(config) = &v.config else { return card(vec![fact("Automatic backups", vec![text("Loading settings")], None)]) };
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
        rows.push(control_row(vec![
            span().class("min-w-0 flex-1 text-sm text-kumo-subtle").text(summary).into(),
            btn("backup-schedule-edit", button("Edit schedule")),
        ]));
        let interval_hours = every * match unit { "hours" => 1, "weeks" => 168, _ => 24 };
        if interval_hours > saved.keep_days * 24 {
            rows.push(row(vec![span().class("text-sm text-kumo-subtle").text(format!(
                "Remote Server keeps the latest automatic backup even after {} days.", saved.keep_days
            )).into()]));
        }
    }
    if saved.daily && v.bk.schedule_open {
        let options = |items: &[(&str, &str)]| items.iter().map(|(key, label)| (key.to_string(), label.to_string())).collect::<Vec<_>>();
        let presets = options(&[("six", "6 hours"), ("day", "1 day"), ("week", "1 week"), ("custom", "Custom")]);
        let mut fields = vec![segmented(cx, "backup-preset", Some("Interval"), &presets, d.choice, |key| {
            Msg::BackupPreset(match key { "six" => "six", "day" => "day", "week" => "week", _ => "custom" })
        })];
        if d.choice == "custom" {
            let units = options(&[("hours", "Hours"), ("days", "Days"), ("weeks", "Weeks")]);
            fields.push(div().class("flex flex-wrap items-start gap-3")
                .child(div().class("w-36").child(field(cx, "backup-every", Some("Repeat every"), &d.every, None, d.interval_error, Msg::BackupEvery)))
                .child(segmented(cx, "backup-unit", Some("Unit"), &units, d.unit, |key| {
                    Msg::BackupUnit(match key { "hours" => "hours", "weeks" => "weeks", _ => "days" })
                })).into());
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
            .child(btn("backup-schedule-save", button("Save schedule").loading(saving))).into());
        rows.push(div().class("grid gap-3 px-4 py-3").children(fields).into());
    }
    card(rows)
}

fn backups(v: &ServerView, cx: &mut Cx<Msg>, s: &Status) -> Vec<Node> {
    let busy = v.busy() || v.bk.creating || v.bk.deleting;
    if !busy {
        cx.on_click("restore-file", Msg::RestoreAsk(None, "the backup file you choose next".into()));
    }
    if !busy { cx.on_click("backup-create", Msg::BackupCreate); }
    if !v.bk.refreshing && !v.bk.deleting { cx.on_click("backups-refresh", Msg::BackupsRefresh); }
    cx.tooltip("backups-refresh", "Refresh backups");
    let mut out = vec![page_heading(
        cx,
        "Backups",
        None,
        true,
        vec![
            btn("backups-refresh", ghost_icon(icon("arrow-clockwise"), "Refresh backups")
                .disabled(v.bk.deleting).loading(v.bk.refreshing)),
            btn("restore-file", button("Open a backup").icon("file-arrow-up").disabled(busy)),
            btn("backup-create", primary("Back up now").icon("download-simple").disabled(busy).loading(v.bk.creating)),
        ],
    )];

    out.push(backup_schedule(v, cx));

    cx.on_click("backups-folder", Msg::OpenBackupsFolder);
    let rows = if v.backups.is_empty() {
        vec![row(vec![span().class("text-sm text-kumo-subtle").text("No backups yet").into()])]
    } else {
        v.backups
            .iter()
            .map(|bk| {
                let day = v.day(&bk.created_at);
                let (ek, rk) = (format!("export-{}", bk.id), format!("restore-{}", bk.id));
                let dk = format!("delete-{}", bk.id);
                cx.tooltip(&dk, "Delete backup");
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
                    btn(&ek, button("Save a copy").icon("download-simple")),
                    btn(&rk, button("Restore").icon("arrow-counter-clockwise").disabled(busy)),
                    btn(&dk, ghost_icon(icon("trash"), &format!("Delete backup from {}", fmt::lower_first(&day))).disabled(busy)),
                ])
            })
            .collect()
    };
    out.push(section("Saved backups", Some(btn("backups-folder", sm(button("Open folder").variant(ButtonVariant::Ghost)).icon("folder-open"))), rows));

    let none = s.database.bytes <= 0.0;
    if !none {
        cx.on_click("db-show", Msg::DbShow);
        cx.on_click("db-open", Msg::DbOpen);
    }
    let size = if none { "Not created yet".to_string() } else { fmt::size(s.database.bytes) };
    out.push(card(
        vec![row(vec![
            span()
                .class("grid min-w-0 flex-1 gap-0.5 text-sm")
                .child(span().text("Activity database"))
                .child(span().class("text-kumo-subtle tabular-nums").text(size))
                .into(),
            btn("db-show", button("Show in folder").icon("folder-open").disabled(none)),
            btn("db-open", button("Open file").icon("arrow-square-out").disabled(none)),
        ])],
    ));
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
        action: ("Install update", Msg::InstallAsk),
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
    let mut items = vec![page_heading(cx, "Settings", None, true, vec![])];
    items.extend(restart_banner(v, cx));

    let at_sign_in = c.settings.startup.at_sign_in;
    let sign_in = if v.windows() { "Start with Windows" } else { "Start when I sign in" };
    let sign_in = setting_row(cx, "startup", sign_in, at_sign_in, Msg::SignIn);
    let appearance = appearance_row(cx, v.appearance, Msg::Appearance);
    items.push(section("General", None, vec![about(cx, "startup", sign_in), about(cx, "appearance", appearance)]));

    let keep_opts: Vec<(String, String)> =
        [("7", "7 days"), ("14", "14 days"), ("30", "30 days"), ("custom", "Custom")].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
    let keep = segmented(cx, "keep", None, &keep_opts, &v.bk.keep, |k| {
        Msg::Keep(match k {
            "7" => "7",
            "30" => "30",
            "custom" => "custom",
            _ => "14",
        })
    });
    let mut kept = vec![about(cx, "keep", remote_ui::choice_row("Keep automatic backups for", keep))];
    if v.bk.keep == "custom" {
        cx.on_blur("keep-days", Msg::CustomBlur);
        cx.on_submit("keep-days", Msg::CustomBlur);
        kept.push(number_row(cx, "keep-days", "Days to keep", &v.bk.custom, &v.bk.custom_error, Msg::CustomInput));
    }
    items.push(section("Backups", None, kept));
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
                .child(btn("save", primary("Save changes").loading(v.st.saving))),
        )
    });
    let mut out: Vec<Node> = vec![main_el("main-settings", items).into()];
    out.extend(footer.map(Node::from));
    out
}

/// What few people need. The network settings are saved together, as they need a restart.
fn advanced(v: &ServerView, cx: &mut Cx<Msg>, s: &Status, c: &ConfigInfo) -> Vec<Node> {
    let d = &v.st.draft;
    let mut network = vec![number_row(cx, "port", "Port", &d.port, &v.st.port_error, Msg::DraftPort)];
    // Automatic unless there is more than one network to choose from, or one was chosen before.
    if d.mode == "lan" && (c.addresses.len() > 1 || !d.lan_address.is_empty()) {
        let automatic = [(String::new(), "Automatic".to_string())];
        let chosen = (!d.lan_address.is_empty() && !c.addresses.contains(&d.lan_address)).then(|| d.lan_address.clone());
        let opts: Vec<(String, String)> = automatic.into_iter().chain(c.addresses.iter().cloned().chain(chosen).map(|a| (a.clone(), a))).collect();
        let pick = segmented(cx, "lan", None, &opts, &d.lan_address, |a| Msg::DraftLan(a.into()));
        network.push(about(cx, "lan", remote_ui::choice_row("This computer's address", pick)));
    }

    cx.on_click("data-folder", Msg::OpenDataFolder);
    cx.tooltip("status-Data folder", &s.data_dir);
    let folder = fact(
        "Data folder",
        vec![span().attr("data-key", "status-Data folder").class("block min-w-0 truncate").text(s.data_dir.clone()).into()],
        Some(btn("data-folder", button("Open folder"))),
    );
    vec![section("Network", None, network), section("This computer", None, vec![about(cx, "data-folder", folder)])]
}
