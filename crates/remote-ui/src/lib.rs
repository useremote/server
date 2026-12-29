//! Remote's look for its native windows, shared by Remote Connect and Remote Server: the dashboard's theme
//! (packages/ui/theme.css in useremote/server) applied to Kumo, and the pieces both windows draw (title bar, sections,
//! rows, dialogs, banners and toasts). Class strings match what `@cloudflare/kumo` 2.20 renders in the web apps,
//! so the native windows look the same.

pub use kumo_native;
pub use kumo_native::kumo;
use kumo_native::kumo::components::{Badge, BadgeVariant, Button, ButtonShape, ButtonVariant, Radio, RadioAppearance, RadioItem, Size};
use kumo_native::kumo::node::{div, el, icon, span, Component, El, Icon, Node, Vector};
use kumo_native::kumo::theme::Mode;
pub use kumo_native::kumo::Appearance;
use kumo_native::ui::{keyed, Cx, Key};
use std::time::{Duration, Instant};

mod settings;
pub use settings::*;

/// Key Kumo's radio labels and give each group one Tab stop. The selection message
/// moves focus to the picked label (`<key>-<value>`) for the next arrow press.
pub fn radio<M: Clone + 'static>(cx: &mut Cx<M>, key: &str, radio: Radio, pick: impl Fn(usize) -> M) -> Node {
    let mut node = radio.render();
    let Node::El(fieldset) = &mut node else { return node };
    let enabled: Vec<_> = radio.items.iter().enumerate().filter_map(|(i, item)| (!item.disabled).then_some(i)).collect();
    let selected = enabled.iter().position(|&i| Some(&radio.items[i].value) == radio.value.as_ref()).unwrap_or(0);
    for child in &mut fieldset.children {
        let Node::El(part) = child else { continue };
        // Kumo 2.20 draws the legend as a plain line above the options.
        if part.tag == "legend" {
            part.tag = "div".into();
        }
        if part.get_attr("data-kumo-part") != Some("items") {
            continue;
        }
        // A segment's own radio is hidden and takes no room, so the segment says what it is to a screen reader.
        if radio.appearance == RadioAppearance::Segmented {
            for (item, child) in radio.items.iter().zip(&mut part.children) {
                let Node::El(label) = child else { continue };
                let checked = radio.value.as_ref() == Some(&item.value);
                label.attrs.push(("role".into(), "radio".into()));
                label.attrs.push(("aria-checked".into(), checked.to_string()));
                if item.disabled {
                    label.attrs.push(("aria-disabled".into(), "true".into()));
                }
            }
        }
        for (at, &i) in enabled.iter().enumerate() {
            let Some(Node::El(label)) = part.children.get_mut(i) else { continue };
            let k = format!("{key}-{}", radio.items[i].value);
            label.attrs.push(("data-key".into(), k.clone()));
            label.class.push_str(" focus-visible:ring-2 focus-visible:ring-kumo-brand");
            cx.on_radio(&k, at == selected, pick(i));
            let prev = pick(enabled[(at + enabled.len() - 1) % enabled.len()]);
            let next = pick(enabled[(at + 1) % enabled.len()]);
            cx.on_key(&k, move |press| match press.key {
                Key::Left | Key::Up => Some(prev.clone()),
                Key::Right | Key::Down => Some(next.clone()),
                _ => None,
            });
        }
    }
    node
}

/// Apply Remote's theme. Call once, before the first frame.
pub fn init() {
    theme(&[]);
}

/// Remote Server's theme: the same with a purple accent instead of blue, to tell its window from Remote Connect's.
pub fn init_server() {
    theme(&[
        (None, "color-kumo-brand", "#7c3aed"),
        (None, "color-kumo-brand-hover", "#6d28d9"),
        // Kumo's switch names its blues directly.
        (None, "color-blue-600", "#7c3aed"),
        (None, "color-blue-500", "#8b5cf6"),
        (None, "color-blue-300", "#ddd6fe"),
        (Some(Mode::Dark), "text-color-kumo-brand", "#c4b5fd"),
        (Some(Mode::Light), "text-color-kumo-brand", "#7c3aed"),
    ]);
}

/// `own` is one app's colors, over the shared ones.
fn theme(own: &[(Option<Mode>, &str, &str)]) {
    let both = |k: &str, v: &str| (None, k.to_string(), v.to_string());
    let dark = |k: &str, v: &str| (Some(Mode::Dark), k.to_string(), v.to_string());
    let light = |k: &str, v: &str| (Some(Mode::Light), k.to_string(), v.to_string());
    let mut set = vec![
        both("color-kumo-muted", "#d4d4d4"),
        both("color-kumo-star", "#facc15"),
        dark("color-kumo-canvas", "#000"),
        dark("color-kumo-base", "#0f0f0f"),
        dark("color-kumo-elevated", "#060606"),
        dark("color-kumo-recessed", "#0b0b0b"),
        dark("color-kumo-control", "#18181b"),
        dark("color-kumo-tint", "#262626"),
        dark("color-kumo-fill", "#262626"),
        dark("color-kumo-hairline", "#262626"),
        dark("color-kumo-line", "#333"),
        dark("color-kumo-brand", "#056dff"),
        dark("text-color-kumo-brand", "#056dff"),
        dark("text-color-kumo-placeholder", "#8f8f8f"),
        light("text-color-kumo-placeholder", "#737373"),
        // As the dashboard's app.css has them.
        light("color-kumo-muted", "#555"),
        light("text-color-kumo-subtle", "#686868"),
        light("text-color-kumo-warning", "#994c00"),
        // Kumo's brand text is Cloudflare's orange. Blue here too, as in the dark theme.
        light("text-color-kumo-brand", "var(--color-kumo-brand)"),
    ];
    // The last one set wins.
    set.extend(own.iter().map(|(mode, k, v)| (*mode, k.to_string(), v.to_string())));
    kumo_native::kumo::theme::set_overrides(set);
    // Inter everywhere, including text Kumo would set in a monospace face.
    kumo_native::kumo::text::set_mono_is_sans(true);
    kumo_native::paint::set_lcd_text(true, 1.6);
}

// ------------------------------------------------------------------ buttons

/// A Kumo button. Square buttons draw their icon at 16px (18px at size-10), as `theme.css` does.
pub fn button(label: &str) -> Button {
    Button::new(label)
}

pub fn primary(label: &str) -> Button {
    Button::new(label).variant(ButtonVariant::Primary)
}

pub fn destructive(label: &str) -> Button {
    Button::new(label).variant(ButtonVariant::Destructive)
}

/// Red words on an ordinary button: it ends something at once that can be started again.
pub fn ends(label: &str) -> Button {
    Button::new(label).variant(ButtonVariant::SecondaryDestructive)
}

/// An icon-only square button with its accessible name.
pub fn icon_button(name: &str, label: &str) -> Button {
    Button::icon_only(name, label).icon_el(icon(name).class("size-4"))
}

/// A square ghost button, small: the title bar's controls, and what stands beside a heading.
pub fn ghost_icon(i: impl Into<Node>, label: &str) -> Button {
    let mut b = Button { variant: ButtonVariant::Ghost, size: Size::Sm, shape: ButtonShape::Square, aria_label: Some(label.into()), ..Default::default() };
    match i.into() {
        Node::Icon(ic) => b.icon = Some(ic.class("size-4")),
        other => b.children.push(other),
    }
    b
}

/// A row's icon button, as high as its text buttons. Put them in [`row_actions`].
pub fn row_icon(i: impl Into<Node>, label: &str) -> Button {
    ghost_icon(i, label).size(Size::Base)
}

/// What stands at the end of a row: its text buttons, then its icon buttons. The last icon ends where the text, switches
/// and buttons of the other rows end.
pub fn row_actions(buttons: Vec<Node>, icons: Vec<Node>) -> Node {
    let icons = (!icons.is_empty()).then(|| div().class("-mr-2.5 flex items-center").children(icons));
    div().class("ml-auto flex shrink-0 items-center gap-2").children(buttons).child_opt(icons).into()
}

/// Draw a button, keyed for its handlers. `busy` shows Kumo's loader and disables it.
pub fn btn(key: &str, b: Button) -> Node {
    keyed(key, one_line(b.render()))
}

/// A button is as high as one line, so its words never break.
fn one_line(mut n: Node) -> Node {
    if let Node::El(e) = &mut n {
        e.class.push_str(" whitespace-nowrap");
    }
    n
}

// ------------------------------------------------------------------ window chrome

/// Window control glyphs on a 12px grid with 1px strokes; `theme.css` draws them at 16px in the square buttons.
fn glyph(body: &str) -> Node {
    Node::Vector(Vector {
        width: 16.0,
        height: 16.0,
        view_box: (0.0, 0.0, 12.0, 12.0),
        body: format!(r#"<g fill="none" stroke="currentColor" stroke-width="1">{body}</g>"#),
        class: String::new(),
    })
}

pub fn minimize_glyph() -> Node {
    glyph(r#"<path d="M1 6.5h10"/>"#)
}
pub fn maximize_glyph() -> Node {
    glyph(r#"<rect x="1.5" y="1.5" width="9" height="9" rx="1"/>"#)
}
pub fn restore_glyph() -> Node {
    glyph(r#"<path d="M3.5 3.5v-1a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1"/><rect x="1.5" y="3.5" width="7" height="7" rx="1"/>"#)
}
pub fn close_glyph() -> Node {
    glyph(r#"<path d="M2 2l8 8M10 2l-8 8" stroke-linecap="round"/>"#)
}

/// Whose logo: the same artwork (docs/assets/logo.svg) in blue, or in purple for Remote Server.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Logo {
    Connect,
    Server,
}

/// The useremote logo in an app's colors, the same as its icon.svg.
pub fn logo(app: Logo) -> Node {
    let (id, from, to) = match app {
        Logo::Connect => ("logo-blue", "#5045F5", "#3478F6"),
        Logo::Server => ("logo-purple", "#7C3AED", "#A855F7"),
    };
    Node::Vector(Vector {
        width: 24.0,
        height: 24.0,
        view_box: (0.0, -10.0, 208.0, 208.0),
        body: format!(
            r##"<defs><linearGradient id="{id}" x1="0%" y1="0%" x2="100%" y2="30%"><stop stop-color="{from}"/><stop offset="1" stop-color="{to}"/></linearGradient></defs><path d="M104 0 C185 0 208 21 208 94 C208 167 185 188 104 188 C23 188 0 167 0 94 C0 21 23 0 104 0 Z" fill="url(#{id})"/><path d="M104 32 C156 32 170 42 170 80 C170 118 156 128 104 128 C52 128 38 118 38 80 C38 42 52 32 104 32Z" fill="white"/><path d="M104 121 V146 M82 146 H126" stroke="white" stroke-width="16" stroke-linecap="round" fill="none"/>"##
        ),
        class: String::new(),
    })
}

/// What the title bar's buttons send.
#[derive(Clone)]
pub struct TitleMsgs<M> {
    pub minimize: M,
    pub maximize: M,
    pub close: M,
}

/// The window has no system title bar: this header drags the window and holds its controls.
/// `title` is the app's name; `badge` the dot badge beside the controls (Paired, Not paired ...).
pub fn title_bar<M: Clone>(cx: &mut Cx<M>, title: &str, badge: Option<&str>, maximized: bool, close_label: &str, msgs: TitleMsgs<M>) -> Node {
    let badge = badge.map(|b| Badge::new(b).variant(BadgeVariant::Neutral).dot().render());
    title_bar_with(cx, Logo::Connect, title, badge, maximized, close_label, msgs)
}

/// An app's name without the "(Dev)" a build from the dev branch carries, and whether it had one.
pub fn split_dev(name: &str) -> (&str, bool) {
    name.strip_suffix(" (Dev)").map_or((name, false), |n| (n, true))
}

/// The title bar with either app's logo and any badge. "(Dev)" in the name shows as a pill.
pub fn title_bar_with<M: Clone>(cx: &mut Cx<M>, app: Logo, title: &str, badge: Option<Node>, maximized: bool, close_label: &str, msgs: TitleMsgs<M>) -> Node {
    cx.drag_region("titlebar");
    cx.on_double_click("titlebar", msgs.maximize.clone());
    cx.on_click("win-min", msgs.minimize);
    cx.on_click("win-max", msgs.maximize);
    cx.on_click("win-close", msgs.close);
    cx.tooltip("win-close", close_label);
    let close_hover = cx.is_hovered("win-close");
    let close = if close_hover {
        // Close turns into Kumo's destructive button while hovered.
        Button { variant: ButtonVariant::Destructive, size: Size::Sm, shape: ButtonShape::Square, aria_label: Some(close_label.into()), ..Default::default() }
            .child(close_glyph())
    } else {
        ghost_icon(close_glyph(), close_label)
    };
    let divider = badge.as_ref().map(|_| span().class("mx-1.5 h-4 w-px bg-kumo-line"));
    keyed(
        "titlebar",
        el("header")
            // Clipped, so its glyphs count as inside it and the page under it can scroll by moving what was drawn.
            .class("flex overflow-hidden h-[58px] shrink-0 items-center gap-2.5 border-b border-kumo-line pr-3 pl-6")
            .child(span().class("inline-flex size-6 shrink-0 items-center justify-center").child(logo(app)))
            .child(span().class("text-base font-semibold text-kumo-default").text(split_dev(title).0))
            .child_opt(split_dev(title).1.then(|| Badge::new("Dev").variant(BadgeVariant::Orange).render()))
            .child(div().class("flex-1 self-stretch"))
            .child_opt(badge)
            .child_opt(divider)
            .child(
                div()
                    .class("flex items-center gap-1")
                    .child(btn("win-min", ghost_icon(minimize_glyph(), "Minimize")))
                    .child(btn(
                        "win-max",
                        ghost_icon(if maximized { restore_glyph() } else { maximize_glyph() }, if maximized { "Restore" } else { "Maximize" }),
                    ))
                    .child(span().class("inline-flex cursor-default").child(btn("win-close", close))),
            ),
    )
}

// ------------------------------------------------------------------ sections and rows

/// A heading over a card of rows. `action` holds small icon buttons, which end where those of the rows end.
pub fn section(title: &str, action: Option<Node>, rows: Vec<Node>) -> Node {
    el("section")
        .class("grid grid-cols-1 gap-2")
        .child(
            div()
                .class("flex min-h-7 items-end justify-between gap-2")
                .child(el("h2").class("text-kumo-default text-lg font-semibold").text(title))
                .child_opt(action.map(|a| div().class("mr-2.5 flex items-center").child(a))),
        )
        .child(card(rows))
        .into()
}

/// A page's title with a back button and actions on the right.
pub fn page_heading<M: Clone>(cx: &mut Cx<M>, title: &str, back: Option<M>, actions: Vec<Node>) -> Node {
    let mut head = div().class("flex min-w-44 flex-1 items-center gap-2");
    if let Some(back) = back {
        cx.on_click("back", back);
        cx.tooltip("back", "Back");
        head = head.child(btn(
            "back",
            Button::icon_only("arrow-left", "Back").variant(ButtonVariant::Ghost).icon_el(icon("arrow-left").class("size-4")).class("-ml-2 text-kumo-subtle"),
        ));
    }
    head = head.child(keyed("page-heading", el("h1").class("text-kumo-default font-semibold min-w-0 truncate rounded-sm text-2xl leading-8 outline-none").text(title)));
    // In a narrow window the actions go under the title instead of cutting it short.
    div()
        .class("flex min-h-9 flex-wrap items-center gap-2")
        .child(head)
        .child_opt((!actions.is_empty()).then(|| div().class("flex shrink-0 items-center gap-2").children(actions)))
        .into()
}

/// A row that opens another page, with how things stand there.
pub fn nav_row<M: Clone>(cx: &mut Cx<M>, key: &str, label: &str, value: &str, mark: Option<Mark>, go: M) -> Node {
    cx.on_click(key, go);
    keyed(
        key,
        el("button")
            .attr("type", "button")
            .class("flex min-h-[49px] w-full cursor-pointer items-center gap-4 border-t border-kumo-hairline px-4 py-2.5 text-left first:min-h-12 first:border-t-0 hover:bg-kumo-tint focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-kumo-brand")
            .child(span().class(LABEL).text(label))
            .child(
                span()
                    .class("flex min-w-0 flex-1 items-center gap-2 text-sm text-kumo-default")
                    .child_opt(mark.map(dot))
                    .child(span().class("truncate").text(value)),
            )
            .child(icon("caret-right").class("size-4 shrink-0 text-kumo-subtle")),
    )
}

/// How something is doing. Words always follow the color.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mark {
    /// It works.
    Good,
    /// Someone should look at it.
    Warn,
    /// It's off or doesn't work.
    Bad,
    /// Not known, or about to change.
    Idle,
}

/// The dot before a status.
pub fn dot(mark: Mark) -> El {
    span().class("size-2 shrink-0 rounded-full").class(match mark {
        Mark::Good => "bg-kumo-success",
        Mark::Warn => "bg-kumo-warning",
        Mark::Bad => "bg-kumo-danger",
        Mark::Idle => "bg-current text-kumo-subtle",
    })
}

/// A status in one or two words behind its dot. `more` is what there is to know beyond that. It shows as a tooltip, also
/// for the keyboard, and `key` names the status.
pub fn state<M: Clone>(cx: &mut Cx<M>, key: &str, mark: Mark, words: &str, more: Option<&str>) -> Node {
    let says = span().attr("role", "status").class("truncate").text(words);
    let both = span().class("inline-flex min-w-0 max-w-full items-center gap-2 text-sm").child(dot(mark)).child(says);
    let Some(more) = more else { return keyed(key, both) };
    cx.tooltip(key, more);
    cx.focusable(key);
    keyed(key, both.class("cursor-default rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand"))
}

/// The column of labels, the same in every section.
const LABEL: &str = "w-32 shrink-0 text-sm text-kumo-subtle";

/// Kumo's LayerCard with no padding, holding rows.
pub fn card(rows: Vec<Node>) -> Node {
    div().class("overflow-hidden rounded-lg bg-kumo-base shadow-xs ring ring-kumo-line p-0").children(rows).into()
}

/// A slim row that names the rows under it, where a card holds more than one group of them.
pub fn group(title: &str) -> Node {
    div()
        .class("flex min-h-8 items-center border-t border-kumo-hairline bg-kumo-recessed px-4 py-1.5 first:border-t-0")
        .child(el("h3").class("m-0 text-sm font-medium text-kumo-subtle").text(title))
        .into()
}

pub fn row(children: Vec<Node>) -> Node {
    div().class("flex min-h-[49px] items-center gap-4 border-t border-kumo-hairline px-4 py-2.5 first:min-h-12 first:border-t-0").children(children).into()
}

/// A label and a value, with what can be done about it (see [`row_actions`]).
pub fn fact(label: &str, value: Vec<Node>, actions: Option<Node>) -> Node {
    let mut c = vec![span().class(LABEL).text(label).into(), div().class("flex min-w-0 flex-1 items-center gap-2 text-sm").children(value).into()];
    c.extend(actions);
    control_row(c)
}

/// A short line in place of what isn't there yet, without a card around it.
pub fn quiet(text: &str) -> Node {
    el("p").attr("role", "status").class("m-0 text-sm text-kumo-subtle").text(text).into()
}

/// A row around a control, as high with a button or a segmented control as with a switch. Its label brings `py-1` of its
/// own, for when it wraps. The line above it comes on top of the 48px, so its text sits on whole pixels.
pub fn control_row(children: Vec<Node>) -> Node {
    div().class("flex min-h-[49px] items-center gap-4 border-t border-kumo-hairline px-4 py-1 first:min-h-12 first:border-t-0").children(children).into()
}

/// A setting with a switch. `state` is a short value or a Badge before the switch. `why` disables the switch and says
/// why (see [`with_reason`]).
pub fn setting_row<M: Clone>(cx: &mut Cx<M>, key: &str, label: &str, state: Option<Node>, checked: bool, why: Option<&str>, toggle: M) -> Node {
    let mut control = switch(key, label, checked, why.is_some());
    match why {
        Some(why) => control = with_reason(cx, key, label, why, control),
        None => cx.on_click(key, toggle),
    }
    let mut c = vec![span().class("min-w-0 flex-1 py-1 text-sm").text(label).into()];
    c.extend(state);
    c.push(control);
    control_row(c)
}

/// A disabled control keyed `key`, with the reason as its tooltip. Tab skips a disabled control, so the space around it
/// takes the focus and shows the same tooltip. A screen reader finds the reason on both.
pub fn with_reason<M: Clone>(cx: &mut Cx<M>, key: &str, label: &str, why: &str, control: Node) -> Node {
    let stop = format!("{key}-why");
    cx.tooltip(key, why);
    cx.tooltip(&stop, why);
    cx.focusable(&stop);
    keyed(
        &stop,
        span()
            .attr("aria-label", label)
            .class("inline-flex shrink-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand")
            .child(control),
    )
}

/// The Appearance setting. Each option is keyed `appearance-<name>`.
pub fn appearance_row<M: Clone + 'static>(cx: &mut Cx<M>, now: Appearance, pick: impl Fn(Appearance) -> M) -> Node {
    let options = Appearance::ALL.map(|a| RadioItem::new(a.label(), a.name())).to_vec();
    let group = Radio::new(options).appearance(RadioAppearance::Segmented).horizontal().value(now.name());
    let mut group = radio(cx, "appearance", group, |i| pick(Appearance::ALL[i]));
    if let Node::El(fieldset) = &mut group {
        for child in &mut fieldset.children {
            if let Node::El(items) = child {
                items.attrs.push(("aria-label".into(), "Appearance".into()));
            }
        }
    }
    action_row("Appearance", None, vec![group])
}

/// A short value on the right of a row.
pub fn value(text: impl Into<String>) -> El {
    span().class("min-w-0 max-w-[60%] truncate text-sm text-kumo-subtle tabular-nums").text(text.into())
}

/// Kumo's switch, keyed: a click toggles it.
pub fn switch(key: &str, label: &str, checked: bool, disabled: bool) -> Node {
    use kumo_native::kumo::components::Switch;
    let mut s = Switch::bare().checked(checked);
    if disabled {
        s = s.disabled();
    }
    let mut n = s.render();
    // The row shows the label; the switch carries it only for assistive tech.
    if let Node::El(e) = &mut n {
        e.attrs.retain(|(k, _)| k != "aria-label");
        e.attrs.push(("aria-label".into(), label.to_string()));
    }
    keyed(key, n)
}

/// A row with a label, an optional value on the right and actions.
pub fn action_row(label: &str, value: Option<Node>, actions: Vec<Node>) -> Node {
    let mut c = vec![span().class("min-w-0 flex-1 py-1 text-sm").text(label).into()];
    c.extend(value);
    c.extend(actions);
    control_row(c)
}

/// A warning line with its icon, for a row.
pub fn warning_line(text: &str) -> Node {
    span()
        .class("flex min-w-0 flex-1 items-start gap-2 text-sm text-kumo-default")
        .child(span().class("flex h-lh items-center").child(icon("warning-circle").class("text-kumo-warning")))
        .text(text)
        .into()
}

/// "3 days 4 hours", in the two largest units. "0 minutes" is left for what doesn't run.
pub fn format_uptime(seconds: u64) -> String {
    let unit = |n: u64, name: &str| format!("{n} {name}{}", if n == 1 { "" } else { "s" });
    let (d, h, m) = (seconds / 86400, seconds / 3600 % 24, seconds / 60 % 60);
    match (d, h) {
        (0, 0) if m == 0 => "Less than a minute".into(),
        (0, 0) => unit(m, "minute"),
        (0, _) => format!("{} {}", unit(h, "hour"), unit(m, "minute")),
        _ => format!("{} {}", unit(d, "day"), unit(h, "hour")),
    }
}

// ------------------------------------------------------------------ diagnostics

/// One test and its result, for [`tests`]. `status` is "pass", "warn", "fail" or anything else for not tested.
pub struct Test<'a> {
    pub status: &'a str,
    pub title: &'a str,
    pub detail: &'a str,
    /// The button that fixes it.
    pub fix: Option<Node>,
}

/// Where a test stands in a list, its group, and the group's color: what needs attention first (failures, then
/// warnings), then the rest.
fn test_group(status: &str) -> (u8, &'static str, &'static str) {
    match status {
        "fail" => (0, "Needs attention", "text-kumo-danger"),
        "warn" => (1, "Needs attention", "text-kumo-warning"),
        "pass" => (2, "Passed", "text-kumo-success"),
        _ => (3, "Not tested", "text-kumo-subtle"),
    }
}

/// Every test in one card, grouped by result.
pub fn tests(mut list: Vec<Test>) -> Node {
    list.sort_by_key(|t| test_group(t.status).0);
    let mut rows = vec![];
    let mut last = "";
    for t in list {
        let title = test_group(t.status).1;
        if title != last {
            rows.push(group(title));
            last = title;
        }
        rows.push(test_row(t));
    }
    card(rows)
}

fn test_row(t: Test) -> Node {
    let ic = match t.status {
        "pass" => icon("check-circle").class("text-kumo-success"),
        "warn" => icon("warning-circle").class("text-kumo-warning"),
        "fail" => icon("x-circle").class("text-kumo-danger"),
        _ => icon("minus-circle").class("text-kumo-subtle"),
    };
    // What is wrong is the result, and so is why a test didn't run. One that passed has nothing to add to its name.
    let says = if t.status != "pass" && !t.detail.is_empty() { format!("{}: {}", t.title, t.detail) } else { t.title.to_string() };
    let mut r = vec![span()
        .class("flex min-w-0 flex-1 items-start gap-2 py-1 text-sm text-kumo-default")
        .child(span().class("flex h-lh items-center").child(ic))
        .child(span().class("min-w-0").text(says))
        .into()];
    r.extend(t.fix);
    control_row(r)
}

/// What one test did, for [`test_log_dialog`]. A line that starts with two spaces answers the one above it.
pub struct TestLog<'a> {
    pub status: &'a str,
    pub title: &'a str,
    pub lines: &'a [String],
}

/// "View log", which is off until there are results. `idle` is whether no test runs now.
pub fn view_log<M: Clone>(cx: &mut Cx<M>, tested: bool, idle: bool, open: M) -> Node {
    if tested {
        cx.on_click("view-log", open);
        return btn("view-log", button("View log"));
    }
    let off = btn("view-log", button("View log").disabled(true));
    if idle { with_reason(cx, "view-log", "View log", "Run the tests first", off) } else { off }
}

/// The log as Copy gives it: what [`test_log_dialog`] shows, under a line with the app, its version and the time.
pub fn test_log_text(app: &str, time: &str, mut list: Vec<TestLog>) -> String {
    list.sort_by_key(|t| test_group(t.status).0);
    let mut out = format!("{app}, tests at {time}\n");
    for t in list {
        out += &format!("\n{}: {}\n", t.title, test_group(t.status).1);
        for line in t.lines {
            out += &format!("  {line}\n");
        }
    }
    out
}

/// What the tests did, in the order of the page. Not a `log` for assistive tech: that is read out whole when it changes.
pub fn test_log_dialog<M: Clone>(cx: &mut Cx<M>, class: &str, time: &str, mut list: Vec<TestLog>, close: M, copy: M) -> Node {
    list.sort_by_key(|t| test_group(t.status).0);
    cx.on_click("test-log-close", close.clone());
    cx.on_click("test-log-copy", copy);
    let tests = list.into_iter().map(|t| {
        let (_, says, color) = test_group(t.status);
        let lines = t.lines.iter().map(|l| match l.strip_prefix("  ") {
            Some(answer) => div().class("pl-8 text-kumo-subtle").text(answer).into(),
            None => div().class("pl-4").text(l.clone()).into(),
        });
        div()
            .class("grid grid-cols-1")
            .child(el("h3").class("m-0 font-sans text-sm font-medium").text(format!("{} ", t.title)).child(span().class(color).text(says)))
            .children(lines.collect::<Vec<Node>>())
            .into()
    });
    let text = div().class("grid grid-cols-1 gap-3 px-4 py-3 font-terminal text-sm break-words text-kumo-default").children(tests.collect::<Vec<Node>>());
    let shown = scroll_box(cx, "test-log-box", vec![text.into()]);
    dialog(
        cx,
        "test-log-dialog",
        DialogSize::Xl,
        class,
        Some(close),
        vec![
            dialog_heading("Test log", Some(Node::Text(format!("Run at {time}. Names, addresses and secrets are replaced.").into()))),
            shown,
            dialog_actions(vec![btn("test-log-close", button("Close")), btn("test-log-copy", primary("Copy"))]),
        ],
    )
}

/// The report as it will be copied, so nothing leaves the computer unseen. None while it is written.
pub fn report_dialog<M: Clone>(cx: &mut Cx<M>, class: &str, report: Option<&str>, cancel: M, copy: M) -> Node {
    cx.on_click("report-cancel", cancel.clone());
    cx.on_click("report-copy", copy);
    cx.selectable("report-text");
    let body: Vec<Node> = match report {
        // A blank line keeps its height.
        Some(t) => t.lines().map(|l| div().class("whitespace-pre-wrap break-words").class_if(l.is_empty(), "h-lh").text(l).into()).collect(),
        None => vec![div().class("text-kumo-subtle").text("Writing the report").into()],
    };
    let shown = scroll_box(cx, "report-box", vec![keyed("report-text", div().class("grid grid-cols-1 px-4 py-3 text-sm text-kumo-default").children(body))]);
    dialog(
        cx,
        "report-dialog",
        DialogSize::Xl,
        class,
        Some(cancel),
        vec![
            dialog_heading("Copy report", Some(Node::Text("Names, addresses and secrets are replaced. Read it before you share it.".into()))),
            shown,
            dialog_actions(vec![btn("report-cancel", button("Cancel")), btn("report-copy", primary("Copy").disabled(report.is_none()))]),
        ],
    )
}

/// A list or text that scrolls inside a dialog.
pub fn scroll_box<M: Clone>(cx: &mut Cx<M>, key: &str, kids: Vec<Node>) -> Node {
    cx.scroll(key);
    div().attr("data-key", key).class("max-h-[min(50vh,380px)] overflow-y-auto rounded-lg bg-kumo-recessed ring ring-kumo-line").children(kids).into()
}

// ------------------------------------------------------------------ banners

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    /// Good or neutral news.
    Info,
    Alert,
    Error,
}

/// Kumo's Banner as 2.20 draws it: tinted, an icon, a title, an optional description and actions.
pub fn banner(tone: Tone, icon_name: &str, title: &str, description: Option<Node>, actions: Vec<Node>) -> Node {
    let tint = match tone {
        Tone::Info => "bg-kumo-info-tint text-kumo-info",
        Tone::Alert => "bg-kumo-warning-tint text-kumo-warning",
        Tone::Error => "bg-kumo-danger-tint text-kumo-danger",
    };
    div()
        .class(format!("flex w-full {tint} flex-wrap items-center gap-y-2 rounded-lg px-4 py-3 text-base"))
        .child(
            // The icon stays on the text's first line, however high the actions are. They go under the text where it
            // would get too narrow to read, in line with it (`ml-7` is the icon and its gap).
            div()
                .class("flex min-w-71 flex-1 items-start gap-3")
                .child(span().class("flex shrink-0 items-center h-[1.375em]").child(icon(icon_name)))
                .child(
                    div()
                        .class("flex min-w-0 flex-1 flex-col gap-0.5")
                        .child(el("p").class("leading-snug font-medium").text(title))
                        .child_opt(description.map(|d| div().class("text-sm leading-snug").child(d))),
                ),
        )
        .child_opt((!actions.is_empty()).then(|| div().class("ml-7 flex shrink-0 items-center gap-2").children(actions)))
        .into()
}

/// A [`banner`] with a close button at its end, keyed `key`. Not for what must be dealt with: closing hides it only here.
#[allow(clippy::too_many_arguments)]
pub fn closable_banner<M: Clone>(cx: &mut Cx<M>, key: &str, close: M, tone: Tone, icon_name: &str, title: &str, description: Option<Node>, actions: Vec<Node>) -> Node {
    // Level with the buttons, or else with the first line of text.
    let x_class = if actions.is_empty() { "-my-0.5 -mr-1.5 flex shrink-0" } else { "-mr-1.5 flex shrink-0" };
    let Node::El(root) = banner(tone, icon_name, title, description, actions) else { unreachable!("a banner is an element") };
    cx.on_click(key, close);
    let mut root = root;
    let kids = std::mem::take(&mut root.children);
    root.class = root.class.replace("flex-wrap items-center gap-y-2 ", "items-start gap-2 ");
    let x = Button { variant: ButtonVariant::Ghost, size: Size::Sm, shape: ButtonShape::Square, aria_label: Some("Close".into()), ..Default::default() }
        .icon_el(icon("x").class("size-4").class(match tone {
            Tone::Info => "text-kumo-info",
            Tone::Alert => "text-kumo-warning",
            Tone::Error => "text-kumo-danger",
        }));
    root.child(div().class("flex min-w-0 flex-1 flex-wrap items-center gap-y-2").children(kids))
        .child(div().class(x_class).child(btn(key, x)))
        .into()
}

/// A banner's action button: secondary is an outline in the banner's colour, primary is filled with it.
pub fn banner_action(tone: Tone, primary: bool, label: &str, icon_name: Option<&str>, busy: bool, disabled: bool) -> Button {
    let tok = match tone {
        Tone::Info => "info",
        Tone::Alert => "warning",
        Tone::Error => "danger",
    };
    let mut b = Button::new(label).size(Size::Sm).loading(busy).disabled(disabled);
    if let Some(i) = icon_name {
        b = b.icon(i);
    }
    if primary {
        b.variant(ButtonVariant::Primary)
    } else {
        b.variant(ButtonVariant::Outline)
            .class(&format!("text-inherit ring-kumo-{tok}/50 fill-kumo-{tok} hover:!text-inherit hover:!ring-kumo-{tok}/50 hover:bg-kumo-{tok}/10"))
    }
}

/// Render a banner action, keyed. Primary banner actions take the banner's colour for their emphasis. Kumo's orange is
/// too light for a white label, so Alert is filled with the light theme's text orange and shades of it: 4.5:1 or more,
/// hovered (`bg` at the top) included.
pub fn banner_btn(key: &str, tone: Tone, b: Button) -> Node {
    let [ring, bg, start, end] = match tone {
        Tone::Info => ["#1e40af", "#2563eb", "#1d4ed8", "#1e40af"].map(String::from),
        Tone::Alert => ["#8a4400", "#b35a00", "#a65300", "#994c00"].map(String::from),
        Tone::Error => {
            let tok = "var(--color-kumo-danger)";
            [format!("color-mix(in oklch, {tok}, black 10%)"), format!("color-mix(in oklch, {tok}, white 30%)"), format!("color-mix(in oklch, {tok}, white 15%)"), tok.into()]
        }
    };
    let primary = b.variant == ButtonVariant::Primary;
    let mut n = one_line(b.render());
    if primary {
        if let Node::El(e) = &mut n {
            e.vars.retain(|(k, _)| !k.starts_with("kumo-button-emphasis"));
            e.vars.push(("kumo-button-emphasis-ring".into(), ring));
            e.vars.push(("kumo-button-emphasis-bg".into(), bg));
            e.vars.push(("kumo-button-emphasis-gradient-start".into(), start));
            e.vars.push(("kumo-button-emphasis-gradient-end".into(), end));
        }
    }
    keyed(key, n)
}

// ------------------------------------------------------------------ dialogs

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum DialogSize {
    Sm,
    Base,
    Lg,
    Xl,
}

/// Kumo's Dialog: a dimmed backdrop and the popup, keyed as a modal. `class` is what the app passes to
/// `<Dialog className>`; `dismiss` is sent by Escape and by a press outside it.
///
/// What can be dismissed also has a close button in the corner, keyed `<key>-x`. It comes last, so Tab reaches what the
/// dialog is about first.
pub fn dialog<M: Clone>(cx: &mut Cx<M>, key: &str, size: DialogSize, class: &str, dismiss: Option<M>, mut children: Vec<Node>) -> Node {
    if let Some(close) = dismiss.clone() {
        let x = format!("{key}-x");
        cx.on_click(&x, close);
        children.push(div().class("absolute top-3 right-3 flex").child(btn(&x, ghost_icon(icon("x"), "Close"))).into());
    }
    cx.modal(key, dismiss);
    cx.scroll(key);
    let w = match size {
        DialogSize::Sm => "sm:w-72",
        DialogSize::Base => "sm:w-96",
        DialogSize::Lg => "sm:w-[32rem]",
        DialogSize::Xl => "sm:w-[48rem]",
    };
    div()
        .class("absolute inset-0 z-10 flex flex-col items-center pt-8 sm:pt-16")
        .child(div().class("absolute inset-0 bg-kumo-recessed opacity-80"))
        .child(keyed(
            key,
            el("div")
                .attr("role", "dialog")
                .attr("data-kumo-scrollbar", "none")
                .class(format!(
                    "overflow-hidden shadow-none ring ring-kumo-line relative shrink-0 w-full max-w-[calc(100vw-2rem)] sm:max-h-[calc(100dvh-6rem)] overflow-x-hidden rounded-xl bg-kumo-base text-kumo-default {w} {class}"
                ))
                .children(children),
        ))
        .into()
}

/// The title and description at the top of a dialog.
pub fn dialog_heading(title: &str, description: Option<Node>) -> Node {
    match description {
        Some(d) => div()
            .class("grid gap-1.5")
            .child(el("h2").class("pr-6 text-pretty text-lg font-semibold").text(title))
            .child(el("p").class("text-sm text-kumo-subtle").child(d))
            .into(),
        None => div().class("grid gap-1.5").child(el("h2").class("pr-6 text-pretty text-lg font-semibold").text(title)).into(),
    }
}

pub fn dialog_title(title: &str) -> Node {
    el("h2").class("pr-6 text-pretty text-lg font-semibold").text(title).into()
}

/// Buttons at the end of a dialog.
pub fn dialog_actions(buttons: Vec<Node>) -> Node {
    div().class("flex justify-end gap-2").children(buttons).into()
}

// ------------------------------------------------------------------ toasts

/// How long an ordinary notice stays.
pub const TOAST_TIME: Duration = Duration::from_secs(5);

/// A notice in the corner. Ordinary ones go after [`TOAST_TIME`]; failures stay until closed.
#[derive(Clone, Debug)]
pub struct Toast {
    pub id: u64,
    pub title: String,
    pub description: Option<String>,
    pub error: bool,
    pub until: Option<Instant>,
}

/// Toasts, newest in front, in Kumo's corner stack. Each has a close button keyed `toast-close-<id>`.
pub fn toasts<M: Clone>(cx: &mut Cx<M>, list: &[Toast], close: impl Fn(u64) -> M) -> Option<Node> {
    if list.is_empty() {
        return None;
    }
    let mut stack = div().class("absolute right-8 bottom-8 z-20 flex w-[340px] flex-col-reverse gap-2");
    for t in list.iter().rev().take(3) {
        let key = format!("toast-close-{}", t.id);
        cx.on_click(&key, close(t.id));
        stack = stack.child(
            div()
                .attr("role", if t.error { "alert" } else { "status" })
                .class("relative flex w-full flex-col gap-1 rounded-xl bg-kumo-base p-4 pr-10 text-sm shadow-lg ring ring-kumo-line")
                .child(
                    div()
                        .class(if t.error { "font-medium text-kumo-danger" } else { "font-medium text-kumo-default" })
                        .text(t.title.clone()),
                )
                .child_opt(t.description.as_ref().map(|d| div().class("text-kumo-subtle break-words").text(d.clone())))
                .child(
                    div().class("absolute top-2 right-2").child(btn(&key, ghost_icon(icon("x"), "Close"))),
                ),
        );
    }
    Some(stack.into())
}

/// Give a list of icons as Kumo icon nodes.
pub fn ic(name: &str) -> Icon {
    icon(name)
}
