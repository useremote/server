//! What the Settings pages of Remote Connect and Remote Server share: the info button beside a setting's name and the
//! popup it opens, the Updates section, the button that shows the advanced settings, and when to look for updates.

use crate::*;

// ------------------------------------------------------------------ info

/// What the info button of a setting says. Each app keeps its own in one table (`info.rs` in its view).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Info {
    /// Its row, and `info-<key>` its button.
    pub key: &'static str,
    /// The setting's name, as its row shows it.
    pub name: &'static str,
    /// One to three sentences: what it does, and what it affects.
    pub text: &'static str,
}

/// Puts an info button right after the label of `row`: the first child of anything [`row`] or [`control_row`] made, so
/// of every row here. `open` shows [`info_dialog`]. The button is on its own, so it works while the setting is
/// disabled and never changes it.
pub fn with_info<M: Clone>(cx: &mut Cx<M>, row: Node, info: &Info, open: M) -> Node {
    let Node::El(mut row) = row else { return row };
    if row.children.is_empty() {
        return row.into();
    }
    let mut label = row.children.remove(0);
    // The label's share of the row goes to the label and its button together.
    let mut room = String::from("flex min-w-0 items-center gap-1");
    if let Node::El(l) = &mut label {
        let (outer, inner): (Vec<_>, Vec<_>) = l.class.split_whitespace().partition(|c| matches!(*c, "flex-1" | "shrink-0") || c.starts_with("w-") || c.starts_with("min-w-") && *c != "min-w-0");
        for c in outer {
            room.push(' ');
            room.push_str(c);
        }
        l.class = inner.join(" ");
    }
    let key = format!("info-{}", info.key);
    cx.on_click(&key, open);
    let about = Button { variant: ButtonVariant::Ghost, size: Size::Xs, shape: ButtonShape::Square, aria_label: Some(format!("About {}", info.name)), ..Default::default() }
        .icon_el(icon("info").class("size-4 text-kumo-subtle"));
    row.children.insert(0, div().class(room).child(label).child(div().class("flex shrink-0").child(btn(&key, about))).into());
    row.into()
}

/// The popup of an info button. Escape and Close send `close`, and the focus goes back to the button.
/// Focus [`INFO_CLOSE`] when it opens.
pub fn info_dialog<M: Clone>(cx: &mut Cx<M>, info: &Info, close: M) -> Node {
    cx.on_click(INFO_CLOSE, close.clone());
    let heading = div()
        .class("grid gap-1.5")
        .child(el("h2").class("pr-6 text-pretty text-lg font-semibold").text(info.name))
        .child(el("p").class("m-0 text-base text-kumo-subtle").text(info.text));
    dialog(
        cx,
        "info-dialog",
        DialogSize::Base,
        "max-h-[calc(100dvh-4rem)] overflow-y-auto grid gap-6 p-8",
        Some(close),
        vec![heading.into(), dialog_actions(vec![btn(INFO_CLOSE, button("Close"))])],
    )
}

pub const INFO_CLOSE: &str = "info-close";

/// A setting with a wide control, such as a segmented one, which goes under the name where both don't fit.
pub fn choice_row(label: &str, control: Node) -> Node {
    div()
        .class("flex min-h-[49px] flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-kumo-hairline px-4 py-1.5 first:min-h-12 first:border-t-0")
        .child(span().class("min-w-0 text-sm").text(label))
        .child(control)
        .into()
}

// ------------------------------------------------------------------ advanced

/// The button under the everyday settings that shows or hides the rest, keyed `advanced`.
pub fn advanced_button<M: Clone>(cx: &mut Cx<M>, open: bool, toggle: M) -> Node {
    cx.on_click("advanced", toggle);
    let (label, caret) = if open { ("Hide advanced settings", "caret-up") } else { ("Show advanced settings", "caret-down") };
    div().child(btn("advanced", button(label).icon(caret))).into()
}

// ------------------------------------------------------------------ updates

/// How looking for a newer version stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpdateState<'a> {
    Unchecked,
    Checking,
    Newest,
    Available(&'a str),
    Installing(&'a str),
    /// Why there is no answer, or none that can be installed.
    Problem(&'a str),
}

/// The Updates section. Its rows are keyed `version`, `update-status` and `auto-update`, which are also the infos it
/// asks `about` for, and its buttons `check-updates` and `update-action`.
pub struct Updates<'a, M> {
    pub version: &'a str,
    /// What the build was made as, when that isn't Stable.
    pub badge: Option<&'a str>,
    pub state: UpdateState<'a>,
    /// When the last check finished, such as "6:24 PM", and how long ago that is.
    pub checked_at: Option<(String, Duration)>,
    /// A check the person asked for, or any other, is running.
    pub checking: bool,
    pub check: M,
    /// The button for a version that is available.
    pub action: (&'a str, M),
    pub automatic: bool,
    pub toggle: M,
    /// Why the switch can't be used now.
    pub stopped: Option<&'a str>,
}

pub fn updates_section<M: Clone>(cx: &mut Cx<M>, u: Updates<M>, about: impl Fn(&mut Cx<M>, &str, Node) -> Node) -> Node {
    let version = if u.version.is_empty() { "Unknown" } else { u.version };
    // A version that says so itself doesn't need it twice.
    let badge = u.badge.filter(|b| !version.to_lowercase().contains(&format!("-{}", b.to_lowercase()))).map(|b| Badge::new(b).variant(BadgeVariant::Orange).render());
    let mut rows = vec![about(cx, "version", fact("Version", vec![span().class("tabular-nums").text(version).into()].into_iter().chain(badge).collect(), None))];

    let (mark, says) = match u.state {
        UpdateState::Unchecked => (None, "Not checked yet".to_string()),
        UpdateState::Checking => (None, "Checking".into()),
        UpdateState::Newest => (Some(icon("check-circle").class("text-kumo-success")), "Up to date".into()),
        UpdateState::Available(v) => (Some(icon("arrow-circle-up").class("text-kumo-brand")), format!("Version {v} is available")),
        UpdateState::Installing(v) => (None, format!("Installing version {v}")),
        UpdateState::Problem(why) => (Some(icon("warning-circle").class("text-kumo-warning")), why.into()),
    };
    let when = u.checked_at.filter(|_| u.state != UpdateState::Checking).map(|(t, ago)| checked(&t, ago));
    let mut says = div()
        .class("flex min-w-0 items-start gap-2 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand")
        .child_opt(mark.map(|i| span().class("flex h-lh shrink-0 items-center").child(i)))
        .child(span().attr("role", "status").class("min-w-0").text(says));
    if let Some(when) = when {
        cx.tooltip("update-checked", when);
        cx.focusable("update-checked");
        says = says.attr("data-key", "update-checked");
    }
    // It wraps beside the buttons, which go under it only where it would get too narrow to read.
    let long = matches!(u.state, UpdateState::Available(_) | UpdateState::Installing(_) | UpdateState::Problem(_));
    let state = div().class("flex flex-1 text-sm").class(if long { "min-w-48" } else { "min-w-28" }).child(says);
    let mut buttons = vec![];
    match u.state {
        UpdateState::Available(_) => {
            cx.on_click("update-action", u.action.1);
            buttons.push(btn("update-action", primary(u.action.0)));
        }
        UpdateState::Installing(_) => buttons.push(btn("update-action", primary(u.action.0).loading(true).disabled(true))),
        _ => {}
    }
    let busy = u.checking || matches!(u.state, UpdateState::Installing(_));
    if !busy {
        cx.on_click("check-updates", u.check);
    }
    buttons.push(btn("check-updates", button("Check for updates").loading(u.checking).disabled(busy)));
    let status = control_row(vec![
        span().class(LABEL).class("py-1").text("Status").into(),
        div()
            .class("flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-2 py-1")
            .child(state)
            .child(div().class("ml-auto flex shrink-0 items-center gap-2").children(buttons))
            .into(),
    ]);
    rows.push(about(cx, "update-status", status));

    let auto = setting_row(cx, "auto-update", "Automatically check for updates", None, u.automatic, u.stopped, u.toggle);
    rows.push(about(cx, "auto-update", auto));
    section("Updates", None, rows)
}

/// The clock alone says enough only on the same day.
fn checked(at: &str, ago: Duration) -> String {
    match ago.as_secs() / 3600 {
        0..12 => format!("Checked at {at}"),
        hours @ 12..48 => format!("Checked {hours} hours ago"),
        hours => format!("Checked {} days ago", hours / 24),
    }
}

/// When to look for updates by itself: at start and once a day, sooner after a check that failed.
#[derive(Clone, Copy, Debug, Default)]
pub struct UpdateClock {
    last: Option<Instant>,
    failed: bool,
}

impl UpdateClock {
    const DAILY: Duration = Duration::from_secs(24 * 60 * 60);
    const RETRY: Duration = Duration::from_secs(30 * 60);
    /// How often to ask [`Self::due`].
    pub const LOOK: Duration = Duration::from_secs(15 * 60);

    pub fn due(&self, now: Instant) -> bool {
        self.last.is_none_or(|at| now.saturating_duration_since(at) >= if self.failed { Self::RETRY } else { Self::DAILY })
    }
    /// A check starts, by itself or because someone asked.
    pub fn started(&mut self, now: Instant) {
        *self = UpdateClock { last: Some(now), failed: false };
    }
    pub fn failed(&mut self) {
        self.failed = true;
    }
}

#[test]
fn an_old_check_says_how_old_it_is() {
    let at = |hours: u64| checked("6:24 PM", Duration::from_secs(hours * 3600));
    assert_eq!([at(0), at(11), at(12), at(47), at(48)], ["Checked at 6:24 PM", "Checked at 6:24 PM", "Checked 12 hours ago", "Checked 47 hours ago", "Checked 2 days ago"]);
}

#[test]
fn updates_are_looked_for_at_start_then_daily_and_sooner_after_a_failure() {
    let now = Instant::now();
    let later = |minutes: u64| now + Duration::from_secs(minutes * 60);
    let mut clock = UpdateClock::default();
    assert!(clock.due(now), "at start");
    clock.started(now);
    assert!(!clock.due(now) && !clock.due(later(23 * 60)) && clock.due(later(24 * 60)));
    clock.failed();
    assert!(!clock.due(later(29)) && clock.due(later(30)));
    clock.started(later(30));
    assert!(!clock.due(later(60)), "a new check starts the day again");
}
