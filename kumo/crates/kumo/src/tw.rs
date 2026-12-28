//! Tailwind v4 class resolver for the subset of utilities Kumo uses.
//!
//! Classes are applied in order (Kumo merges them with tailwind-merge, so the
//! last conflicting class wins). Matching variant classes apply after base
//! classes, and `!important` classes after both, mirroring CSS precedence.

use crate::color::{parse_css_color, split_fn, split_top, Color};
use crate::node::States;
use crate::theme::{type_scale, Mode, Theme};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Len {
    Px(f32),
    Pct(f32),
    Em(f32),
    /// Multiples of the computed line height (`h-lh`).
    Lh(f32),
    Auto,
    FitContent,
    MinContent,
    MaxContent,
}

impl Len {
    pub fn resolve(self, font_size: f32, line_height: f32) -> Len {
        match self {
            Len::Em(v) => Len::Px(v * font_size),
            Len::Lh(v) => Len::Px(v * line_height),
            o => o,
        }
    }
    pub fn px(self) -> Option<f32> {
        match self {
            Len::Px(v) => Some(v),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub enum Display {
    #[default]
    Block,
    Flex,
    InlineFlex,
    Grid,
    InlineGrid,
    Inline,
    InlineBlock,
    Contents,
    None,
}

impl Display {
    pub fn is_inline_level(self) -> bool {
        matches!(self, Display::Inline | Display::InlineBlock | Display::InlineFlex | Display::InlineGrid)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Align {
    Start,
    End,
    Center,
    Stretch,
    Baseline,
    Between,
    Around,
    Evenly,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Paint {
    Color(Color),
    CurrentColor,
}

impl Paint {
    pub fn resolve(self, current: Color) -> Color {
        match self {
            Paint::Color(c) => c,
            Paint::CurrentColor => current,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Shadow {
    pub x: f32,
    pub y: f32,
    pub blur: f32,
    pub spread: f32,
    pub color: Color,
    pub inset: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Track {
    Px(f32),
    Fr(f32),
    Auto,
    MinMax0Fr(f32),
    /// `minmax(0, <length>)`.
    MinMax0Px(f32),
    MaxContent,
    MinContent,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Gradient {
    /// Direction in CSS degrees (180 = to bottom, 90 = to right).
    pub angle: f32,
    pub from: Option<Color>,
    pub via: Option<Color>,
    pub to: Option<Color>,
}

/// The resolved style of one element. Text properties are `Option` so they
/// can inherit from the parent.
#[derive(Clone, Debug)]
pub struct Style {
    pub display: Display,
    pub visible: bool,
    pub sr_only: bool,
    pub absolute: bool,
    pub relative: bool,
    pub inset: [Option<Len>; 4], // top right bottom left
    pub flex_row: bool,
    pub flex_reverse: bool,
    pub wrap: bool,
    pub align_items: Option<Align>,
    pub align_self: Option<Align>,
    pub justify: Option<Align>,
    pub justify_items: Option<Align>,
    pub align_content: Option<Align>,
    pub grow: f32,
    pub shrink: f32,
    pub basis: Option<Len>,
    pub gap: (Len, Len), // column, row
    pub padding: [Len; 4],
    pub margin: [Len; 4],
    pub width: Option<Len>,
    pub height: Option<Len>,
    pub min_w: Option<Len>,
    pub min_h: Option<Len>,
    pub max_w: Option<Len>,
    pub max_h: Option<Len>,
    pub aspect: Option<f32>,
    pub grid_cols: Option<Vec<Track>>,
    pub grid_rows: Option<Vec<Track>>,
    pub col_span: Option<u16>,
    pub row_span: Option<u16>,
    pub col_start: Option<i16>,
    pub bg: Option<Paint>,
    pub gradient: Option<Gradient>,
    pub border: [f32; 4],
    pub border_color: Option<Paint>,
    pub border_dashed: bool,
    pub ring: f32,
    pub ring_color: Option<Paint>,
    pub ring_inset: bool,
    pub outline: f32,
    pub outline_color: Option<Paint>,
    pub outline_offset: f32,
    pub radius: [f32; 4], // tl tr br bl
    pub radius_inherit: bool,
    pub shadows: Vec<Shadow>,
    pub opacity: f32,
    /// `backdrop-blur-*`: the blur radius applied to what is behind the box, in px.
    pub backdrop_blur: f32,
    pub clip: bool,
    /// Scrolls vertically (`overflow-auto`, `overflow-y-auto`): its height may shrink below its content.
    pub scroll_y: bool,
    pub z: i32,
    pub translate: (Len, Len),
    pub rotate: f32,
    pub scale: f32,
    // Inheritable text properties.
    pub color: Option<Paint>,
    pub font_size: Option<Len>,
    pub line_height: Option<LineHeight>,
    pub weight: Option<u16>,
    pub mono: Option<bool>,
    pub nowrap: Option<bool>,
    /// Break a word that is wider than its box.
    pub break_long: Option<bool>,
    pub text_align: Option<Align>,
    pub tabular: Option<bool>,
    pub underline: Option<bool>,
    pub uppercase: Option<bool>,
    pub truncate: bool,
    pub fill: Option<Paint>,
    pub stroke: Option<Paint>,
    /// Utilities for descendants matched by tag: `[&_td]:p-3`, `[&>svg]:size-3`.
    pub desc_rules: Vec<DescRule>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum LineHeight {
    Px(f32),
    Ratio(f32),
}

impl Default for Style {
    fn default() -> Self {
        Style {
            display: Display::Block,
            visible: true,
            sr_only: false,
            absolute: false,
            relative: false,
            inset: [None; 4],
            flex_row: true,
            flex_reverse: false,
            wrap: false,
            align_items: None,
            align_self: None,
            justify: None,
            justify_items: None,
            align_content: None,
            grow: 0.0,
            shrink: 1.0,
            basis: None,
            gap: (Len::Px(0.0), Len::Px(0.0)),
            padding: [Len::Px(0.0); 4],
            margin: [Len::Px(0.0); 4],
            width: None,
            height: None,
            min_w: None,
            min_h: None,
            max_w: None,
            max_h: None,
            aspect: None,
            grid_cols: None,
            grid_rows: None,
            col_span: None,
            row_span: None,
            col_start: None,
            bg: None,
            gradient: None,
            border: [0.0; 4],
            border_color: None,
            border_dashed: false,
            ring: 0.0,
            ring_color: None,
            ring_inset: false,
            outline: 0.0,
            outline_color: None,
            outline_offset: 0.0,
            radius: [0.0; 4],
            radius_inherit: false,
            shadows: Vec::new(),
            opacity: 1.0,
            backdrop_blur: 0.0,
            clip: false,
            scroll_y: false,
            z: 0,
            translate: (Len::Px(0.0), Len::Px(0.0)),
            rotate: 0.0,
            scale: 1.0,
            color: None,
            font_size: None,
            line_height: None,
            weight: None,
            mono: None,
            nowrap: None,
            break_long: None,
            text_align: None,
            tabular: None,
            underline: None,
            uppercase: None,
            truncate: false,
            fill: None,
            stroke: None,
            desc_rules: Vec::new(),
        }
    }
}

/// A utility applied to descendants (or direct children) with one of `tags`.
#[derive(Clone, Debug, PartialEq)]
pub struct DescRule {
    pub tags: Vec<String>,
    pub child_only: bool,
    pub util: String,
}

/// Parse `[&_td]`, `[&>svg]`, `[&_:is(th,td)]`, `*` into (tags, child_only).
fn tag_rule(v: &str) -> Option<(Vec<String>, bool)> {
    if v == "*" {
        return Some((vec!["*".into()], true));
    }
    let inner = v.strip_prefix("[&")?.strip_suffix(']')?;
    let (child, rest) = if let Some(r) = inner.strip_prefix('>') { (true, r) } else if let Some(r) = inner.strip_prefix('_') { (false, r) } else { return None };
    let rest = rest.split(":not(").next()?;
    let tags: Vec<String> = if let Some(list) = rest.strip_prefix(":is(").and_then(|x| x.strip_suffix(')')) {
        list.split(',').map(|t| t.trim().to_string()).collect()
    } else {
        vec![rest.to_string()]
    };
    if tags.iter().all(|t| !t.is_empty() && t.chars().all(|c| c.is_ascii_alphanumeric())) {
        Some((tags, child))
    } else {
        None
    }
}

/// Context needed to decide which variants match.
pub struct Ctx<'a> {
    pub theme: &'a Theme,
    pub states: States,
    /// States of the nearest ancestor with the `group` class.
    pub group: States,
    /// Union of descendant states, for `has-[[data-*]]`.
    pub descendants: States,
    pub first: bool,
    pub last: bool,
    pub tag: &'a str,
    pub viewport: f32,
    /// Custom properties in scope (inline vars on this element and ancestors).
    pub vars: &'a dyn Fn(&str) -> Option<String>,
}

impl Ctx<'_> {
    fn lookup(&self, name: &str) -> Option<Color> {
        if let Some(v) = (self.vars)(name) {
            return parse_css_color(&v, &|n| self.lookup(n));
        }
        self.theme.var(name)
    }
    fn color(&self, css: &str) -> Option<Color> {
        if css.contains("light-dark(") {
            let resolved = crate::render::svg::resolve_vector_css(css, self.theme.mode);
            return parse_css_color(&resolved, &|n| self.lookup(n));
        }
        parse_css_color(css, &|n| self.lookup(n))
    }
}

/// Split a class into variants and the utility, respecting brackets.
pub fn split_variants(class: &str) -> (Vec<&str>, &str) {
    let mut parts = Vec::new();
    let (mut depth, mut start) = (0i32, 0usize);
    for (i, c) in class.char_indices() {
        match c {
            '[' | '(' => depth += 1,
            ']' | ')' => depth -= 1,
            ':' if depth == 0 => {
                parts.push(&class[start..i]);
                start = i + 1;
            }
            _ => {}
        }
    }
    (parts, &class[start..])
}

fn data_state(v: &str) -> Option<States> {
    let v = v.trim_matches(|c| c == '[' || c == ']');
    Some(match v {
        "checked" | "state=checked" | "state=on" => States::CHECKED,
        "unchecked" | "state=unchecked" => return None,
        "indeterminate" => States::INDETERMINATE,
        "open" | "state=open" | "popup-open" | "expanded" | "panel-open" => States::OPEN,
        "selected" | "state=active" | "active" => States::SELECTED,
        "highlighted" => States::HIGHLIGHTED,
        "disabled" => States::DISABLED,
        "pressed" => States::PRESSED,
        "invalid" => States::INVALID,
        "current" => States::CURRENT,
        "placeholder" => States::PLACEHOLDER,
        _ => return None,
    })
}

fn variant_matches(v: &str, cx: &Ctx) -> bool {
    let s = cx.states;
    let neg = |b: bool| !b;
    match v {
        "hover" => s.contains(States::HOVER),
        "focus" => s.contains(States::FOCUS) || s.contains(States::FOCUS_VISIBLE),
        "focus-visible" => s.contains(States::FOCUS_VISIBLE),
        "focus-within" | "has-focus-visible" => s.contains(States::FOCUS_VISIBLE) || cx.descendants.contains(States::FOCUS_VISIBLE),
        "active" => s.contains(States::ACTIVE),
        "disabled" | "aria-disabled" | "data-disabled" | "data-[disabled]" => s.contains(States::DISABLED),
        "enabled" | "not-disabled" => neg(s.contains(States::DISABLED)),
        "checked" | "aria-checked" | "data-checked" | "aria-pressed" => s.contains(States::CHECKED),
        "aria-selected" | "data-selected" => s.contains(States::SELECTED),
        "aria-expanded" | "data-open" | "data-popup-open" | "data-panel-open" => s.contains(States::OPEN),
        "aria-current" | "aria-[current=page]" | "aria-[current=true]" => s.contains(States::CURRENT),
        "data-highlighted" => s.contains(States::HIGHLIGHTED),
        "data-pressed" => s.contains(States::PRESSED),
        "data-active" => s.contains(States::SELECTED),
        "invalid" | "aria-invalid" | "data-invalid" | "user-invalid" => s.contains(States::INVALID),
        "data-unchecked" | "data-[unchecked]" => !s.contains(States::CHECKED) && !s.contains(States::INDETERMINATE),
        "data-indeterminate" => s.contains(States::INDETERMINATE),
        "placeholder-shown" => s.contains(States::PLACEHOLDER),
        "dark" => cx.theme.mode == Mode::Dark,
        "light" => cx.theme.mode == Mode::Light,
        "first" => cx.first,
        "last" => cx.last,
        "not-first" => !cx.first,
        "not-last" => !cx.last,
        "ltr" | "motion-safe" | "pointer-fine" | "any-pointer-fine" => true,
        "rtl" | "motion-reduce" | "print" | "pointer-coarse" => false,
        "sm" => cx.viewport >= 640.0,
        "md" => cx.viewport >= 768.0,
        "lg" => cx.viewport >= 1024.0,
        "xl" => cx.viewport >= 1280.0,
        "2xl" => cx.viewport >= 1536.0,
        "max-sm" => cx.viewport < 640.0,
        "max-md" => cx.viewport < 768.0,
        "max-lg" => cx.viewport < 1024.0,
        _ => {
            if let Some(rest) = v.strip_prefix("data-") {
                return data_state(rest).map(|st| s.contains(st)).unwrap_or(rest == "[unchecked]" && !s.contains(States::CHECKED));
            }
            if let Some(rest) = v.strip_prefix("aria-") {
                return match rest.trim_matches(|c| c == '[' || c == ']') {
                    "checked=true" | "pressed=true" => s.contains(States::CHECKED),
                    "selected=true" => s.contains(States::SELECTED),
                    "expanded=true" => s.contains(States::OPEN),
                    "current=page" => s.contains(States::CURRENT),
                    "invalid=true" => s.contains(States::INVALID),
                    "disabled=true" => s.contains(States::DISABLED),
                    _ => false,
                };
            }
            if let Some(rest) = v.strip_prefix("group-") {
                let gcx = Ctx { states: cx.group, ..*cx };
                return variant_matches(rest, &gcx);
            }
            if let Some(rest) = v.strip_prefix("not-has-") {
                return !has_matches(rest, cx);
            }
            if let Some(rest) = v.strip_prefix("has-") {
                return has_matches(rest, cx);
            }
            if let Some(rest) = v.strip_prefix("not-") {
                return !variant_matches(rest, cx);
            }
            false
        }
    }
}

fn has_matches(rest: &str, cx: &Ctx) -> bool {
    let inner = rest.trim_start_matches('[').trim_end_matches(']');
    let inner = inner.trim_start_matches('[').trim_end_matches(']');
    if let Some(attr) = inner.strip_prefix("data-") {
        if let Some(st) = data_state(attr) {
            return cx.descendants.contains(st);
        }
    }
    match inner {
        "aria-checked=true" => cx.descendants.contains(States::CHECKED),
        "aria-disabled=true" | "disabled" | ":disabled" => cx.descendants.contains(States::DISABLED),
        "aria-invalid=true" => cx.descendants.contains(States::INVALID),
        _ => {
            if let Some(sub) = rest.strip_prefix("[") {
                let _ = sub;
            }
            variant_matches(rest, &Ctx { states: cx.descendants, ..*cx })
        }
    }
}

/// Resolve a full class string into a [`Style`].
pub fn resolve(class: &str, cx: &Ctx) -> Style {
    let mut st = Style::default();
    let mut deferred: Vec<(bool, &str)> = Vec::new();
    let mut important: Vec<&str> = Vec::new();
    for c in class.split_whitespace() {
        let (vars, util) = split_variants(c);
        // Descendant/child tag rules: [&_td]:p-3, [&>svg]:size-3, [&_th]:bg-kumo-base
        if let Some(first) = vars.first() {
            if let Some(rule) = tag_rule(first) {
                if vars[1..].iter().all(|v| variant_matches(v, cx)) {
                    st.desc_rules.push(DescRule { tags: rule.0, child_only: rule.1, util: util.to_string() });
                }
                continue;
            }
        }
        if !vars.iter().all(|v| variant_matches(v, cx)) {
            continue;
        }
        let (imp, u) = if let Some(u) = util.strip_prefix('!') {
            (true, u)
        } else if let Some(u) = util.strip_suffix('!') {
            (true, u)
        } else {
            (false, util)
        };
        if imp {
            important.push(u);
        } else if vars.is_empty() {
            apply(&mut st, u, cx);
        } else {
            deferred.push((false, u));
        }
    }
    for (_, u) in deferred {
        apply(&mut st, u, cx);
    }
    for u in important {
        apply(&mut st, u, cx);
    }
    st
}

/// Spacing scale: `1.5` -> 6px, `px` -> 1px, `[5px]`, `[1.375em]`, `1/2`, `full`.
pub fn spacing(v: &str) -> Option<Len> {
    if v == "px" {
        return Some(Len::Px(1.0));
    }
    if v == "full" {
        return Some(Len::Pct(100.0));
    }
    if v == "auto" {
        return Some(Len::Auto);
    }
    if v == "lh" {
        return Some(Len::Lh(1.0));
    }
    if let Some(a) = v.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
        return css_len(&a.replace('_', " "));
    }
    if let Some((a, b)) = v.split_once('/') {
        let (a, b): (f32, f32) = (a.parse().ok()?, b.parse().ok()?);
        return Some(Len::Pct(a / b * 100.0));
    }
    v.parse::<f32>().ok().map(|n| Len::Px(n * 4.0))
}

thread_local! {
    /// The viewport `vw`, `vh` and `dvh` resolve against, set by [`crate::layout::layout`].
    static VIEWPORT: std::cell::Cell<(f32, f32)> = const { std::cell::Cell::new((1280.0, 800.0)) };
}

/// Set the viewport size viewport units resolve against on this thread.
pub fn set_viewport(w: f32, h: f32) {
    VIEWPORT.with(|v| v.set((w, h)));
}

fn viewport() -> (f32, f32) {
    VIEWPORT.with(|v| v.get())
}

pub fn css_len(v: &str) -> Option<Len> {
    let v = v.trim();
    for unit in ["dvh", "svh", "lvh", "vh"] {
        if let Some(n) = v.strip_suffix(unit) {
            return n.trim().parse::<f32>().ok().map(|x| Len::Px(x / 100.0 * viewport().1));
        }
    }
    if let Some(n) = v.strip_suffix("vw") {
        return n.trim().parse::<f32>().ok().map(|x| Len::Px(x / 100.0 * viewport().0));
    }
    if let Some(n) = v.strip_suffix("px") {
        return n.trim().parse().ok().map(Len::Px);
    }
    if let Some(n) = v.strip_suffix("rem") {
        return n.trim().parse::<f32>().ok().map(|x| Len::Px(x * 16.0));
    }
    if let Some(n) = v.strip_suffix("em") {
        return n.trim().parse().ok().map(Len::Em);
    }
    if let Some(n) = v.strip_suffix('%') {
        return n.trim().parse().ok().map(Len::Pct);
    }
    if let Some(n) = v.strip_suffix("lh") {
        return n.trim().parse().ok().map(Len::Lh);
    }
    match v {
        "0" => Some(Len::Px(0.0)),
        "auto" => Some(Len::Auto),
        "fit-content" => Some(Len::FitContent),
        "max-content" => Some(Len::MaxContent),
        "min-content" => Some(Len::MinContent),
        "inherit" => None,
        _ => {
            if let Some(inner) = v.strip_prefix("calc(").and_then(|x| x.strip_suffix(')')) {
                // Only `A + B` / `A - B` of px values.
                let spaced = spaced_calc(inner);
                let toks: Vec<&str> = spaced.split_whitespace().collect();
                if toks.len() == 3 {
                    let a = css_len(toks[0])?.px()?;
                    let b = css_len(toks[2])?.px()?;
                    return Some(Len::Px(if toks[1] == "-" { a - b } else { a + b }));
                }
            }
            v.parse::<f32>().ok().map(Len::Px)
        }
    }
}

/// `100dvh-2rem` as `100dvh - 2rem`: Tailwind writes arbitrary calc() without spaces.
fn spaced_calc(inner: &str) -> String {
    if inner.contains(' ') {
        return inner.to_string();
    }
    let b = inner.as_bytes();
    for (i, c) in inner.char_indices().skip(1) {
        if (c == '-' || c == '+') && (b[i - 1].is_ascii_alphabetic() || b[i - 1] == b'%') {
            return format!("{} {} {}", &inner[..i], c, &inner[i + 1..]);
        }
    }
    inner.to_string()
}

fn size_value(v: &str, axis_w: bool) -> Option<Len> {
    Some(match v {
        "fit" => Len::FitContent,
        "max" => Len::MaxContent,
        "min" => Len::MinContent,
        "screen" => Len::Px(if axis_w { viewport().0 } else { viewport().1 }),
        "dvh" | "svh" | "lvh" => Len::Px(viewport().1),
        "none" => return None,
        _ => {
            if let Some(px) = container(v) {
                return Some(Len::Px(px));
            }
            spacing(v)?
        }
    })
}

fn container(v: &str) -> Option<f32> {
    Some(16.0 * match v {
        "3xs" => 16.0,
        "2xs" => 18.0,
        "xs" => 20.0,
        "sm" => 24.0,
        "md" => 28.0,
        "lg" => 32.0,
        "xl" => 36.0,
        "2xl" => 42.0,
        "3xl" => 48.0,
        "4xl" => 56.0,
        "5xl" => 64.0,
        "6xl" => 72.0,
        "7xl" => 80.0,
        "prose" => 40.0,
        _ => return None,
    })
}

fn radius_value(v: &str) -> Option<f32> {
    Some(match v {
        "" => 4.0,
        "none" => 0.0,
        "xs" => 2.0,
        "sm" => 4.0,
        "md" => 6.0,
        "lg" => 8.0,
        "xl" => 12.0,
        "2xl" => 16.0,
        "3xl" => 24.0,
        "4xl" => 32.0,
        "full" => 9999.0,
        _ => {
            let a = v.strip_prefix('[')?.strip_suffix(']')?;
            css_len(a)?.px()?
        }
    })
}

fn parse_shadow_list(s: &str, cx: &Ctx) -> Vec<Shadow> {
    let s = s.replace('_', " ");
    split_top(&s, ',')
        .into_iter()
        .filter_map(|part| {
            let mut inset = false;
            let mut nums = Vec::new();
            let mut color = None;
            let mut rest = part.trim().to_string();
            if let Some(r) = rest.strip_prefix("inset ") {
                inset = true;
                rest = r.to_string();
            }
            // Tokens split at depth 0 on whitespace.
            let mut toks = Vec::new();
            let (mut depth, mut start) = (0i32, 0usize);
            for (i, c) in rest.char_indices() {
                match c {
                    '(' => depth += 1,
                    ')' => depth -= 1,
                    ' ' if depth == 0 => {
                        toks.push(rest[start..i].to_string());
                        start = i + 1;
                    }
                    _ => {}
                }
            }
            toks.push(rest[start..].to_string());
            for t in toks.iter().filter(|t| !t.is_empty()) {
                if let Some(Len::Px(v)) = css_len(t) {
                    nums.push(v);
                } else if let Some(c) = cx.color(t) {
                    color = Some(c);
                }
            }
            if nums.len() < 2 {
                return None;
            }
            Some(Shadow {
                x: nums[0],
                y: nums[1],
                blur: *nums.get(2).unwrap_or(&0.0),
                spread: *nums.get(3).unwrap_or(&0.0),
                color: color.unwrap_or(Color::rgba(0.0, 0.0, 0.0, 0.1)),
                inset,
            })
        })
        .collect()
}

fn tw_shadow(name: &str) -> Option<Vec<Shadow>> {
    let sh = |x, y, blur, spread, a| Shadow { x, y, blur, spread, color: Color::rgba(0.0, 0.0, 0.0, a), inset: false };
    Some(match name {
        "2xs" => vec![sh(0.0, 1.0, 0.0, 0.0, 0.05)],
        "xs" => vec![sh(0.0, 1.0, 2.0, 0.0, 0.05)],
        "sm" | "" => vec![sh(0.0, 1.0, 3.0, 0.0, 0.1), sh(0.0, 1.0, 2.0, -1.0, 0.1)],
        "md" => vec![sh(0.0, 4.0, 6.0, -1.0, 0.1), sh(0.0, 2.0, 4.0, -2.0, 0.1)],
        "lg" => vec![sh(0.0, 10.0, 15.0, -3.0, 0.1), sh(0.0, 4.0, 6.0, -4.0, 0.1)],
        "xl" => vec![sh(0.0, 20.0, 25.0, -5.0, 0.1), sh(0.0, 8.0, 10.0, -6.0, 0.1)],
        "2xl" => vec![sh(0.0, 25.0, 50.0, -12.0, 0.25)],
        "none" => vec![],
        _ => return None,
    })
}

/// Parse a color utility value: `kumo-base`, `kumo-base/50`, `(--var)`, `[#fff]`, `current`.
fn color_value(kind: &str, v: &str, cx: &Ctx) -> Option<Paint> {
    // The opacity modifier follows the closing bracket for arbitrary values.
    let search_from = if v.starts_with('[') || v.starts_with('(') { v.rfind([']', ')']).unwrap_or(0) } else { 0 };
    let (name, alpha) = match v[search_from..].rfind('/') {
        Some(i) => {
            let i = i + search_from;
            let a: f32 = v[i + 1..].parse().ok()?;
            (&v[..i], Some(a / 100.0))
        }
        None => (v, None),
    };
    let c = if name == "current" || name == "currentColor" {
        return Some(Paint::CurrentColor);
    } else if name == "inherit" {
        return None;
    } else if let Some(var) = name.strip_prefix('(').and_then(|x| x.strip_suffix(')')) {
        cx.lookup(var.trim_start_matches("--"))?
    } else if let Some(arb) = name.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
        cx.color(&arb.trim_start_matches("color:").replace('_', " "))?
    } else {
        cx.theme.utility_color(kind, name)?
    };
    Some(Paint::Color(match alpha {
        Some(a) => c.with_alpha_mul(a),
        None => c,
    }))
}

fn set4(arr: &mut [Len; 4], sides: &str, v: Len) {
    let idx: &[usize] = match sides {
        "" => &[0, 1, 2, 3],
        "x" => &[1, 3],
        "y" => &[0, 2],
        "t" => &[0],
        "r" | "e" => &[1],
        "b" => &[2],
        "l" | "s" => &[3],
        _ => &[],
    };
    for &i in idx {
        arr[i] = v;
    }
}

fn neg(v: Len) -> Len {
    match v {
        Len::Px(x) => Len::Px(-x),
        Len::Pct(x) => Len::Pct(-x),
        Len::Em(x) => Len::Em(-x),
        Len::Lh(x) => Len::Lh(-x),
        o => o,
    }
}

fn parse_tracks(v: &str) -> Option<Vec<Track>> {
    if let Ok(n) = v.parse::<usize>() {
        return Some(vec![Track::MinMax0Fr(1.0); n]);
    }
    if v == "none" || v == "subgrid" {
        return None;
    }
    let inner = v.strip_prefix('[')?.strip_suffix(']')?;
    let mut out = Vec::new();
    for t in inner.split('_') {
        let t = t.trim();
        if let Some(rep) = t.strip_prefix("repeat(") {
            let rep = rep.trim_end_matches(')');
            let (n, tr) = rep.split_once(',')?;
            let n: usize = n.trim().parse().ok()?;
            let one = parse_track(tr.trim())?;
            out.extend(std::iter::repeat(one).take(n));
        } else {
            out.push(parse_track(t)?);
        }
    }
    Some(out)
}

fn parse_track(t: &str) -> Option<Track> {
    Some(if let Some(f) = t.strip_suffix("fr") {
        Track::Fr(f.parse().ok()?)
    } else if t == "auto" {
        Track::Auto
    } else if t == "max-content" {
        Track::MaxContent
    } else if t == "min-content" {
        Track::MinContent
    } else if t.starts_with("minmax(0,") {
        let max = t.trim_start_matches("minmax(0,").trim_end_matches(')').trim();
        match max.strip_suffix("fr") {
            Some(f) => Track::MinMax0Fr(f.parse().ok()?),
            None => Track::MinMax0Px(css_len(max)?.px()?),
        }
    } else {
        Track::Px(css_len(t)?.px()?)
    })
}

fn align(v: &str) -> Option<Align> {
    Some(match v {
        "start" | "flex-start" => Align::Start,
        "end" | "flex-end" => Align::End,
        "center" => Align::Center,
        "stretch" => Align::Stretch,
        "baseline" | "baseline-last" => Align::Baseline,
        "between" => Align::Between,
        "around" => Align::Around,
        "evenly" => Align::Evenly,
        _ => return None,
    })
}

fn weight(v: &str) -> Option<u16> {
    Some(match v {
        "thin" => 100,
        "extralight" => 200,
        "light" => 300,
        "normal" => 400,
        "medium" => 500,
        "semibold" => 600,
        "bold" => 700,
        "extrabold" => 800,
        "black" => 900,
        _ => return None,
    })
}

fn leading(v: &str) -> Option<LineHeight> {
    Some(match v {
        "none" => LineHeight::Ratio(1.0),
        "tight" => LineHeight::Ratio(1.25),
        "snug" => LineHeight::Ratio(1.375),
        "normal" => LineHeight::Ratio(1.5),
        "relaxed" => LineHeight::Ratio(1.625),
        "loose" => LineHeight::Ratio(2.0),
        _ => {
            if let Some(a) = v.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
                return match css_len(a)? {
                    Len::Px(p) => Some(LineHeight::Px(p)),
                    Len::Em(e) => Some(LineHeight::Ratio(e)),
                    _ => a.parse().ok().map(LineHeight::Ratio),
                };
            }
            LineHeight::Px(v.parse::<f32>().ok()? * 4.0)
        }
    })
}

/// Apply one utility (variants already stripped).
pub fn apply(st: &mut Style, u: &str, cx: &Ctx) {
    let (negative, u) = match u.strip_prefix('-') {
        Some(r) => (true, r),
        None => (false, u),
    };
    let sp = |v: &str| spacing(v).map(|l| if negative { neg(l) } else { l });
    match u {
        "flex" => st.display = Display::Flex,
        "inline-flex" => st.display = Display::InlineFlex,
        "grid" => st.display = Display::Grid,
        "inline-grid" => st.display = Display::InlineGrid,
        "block" => st.display = Display::Block,
        "inline" => st.display = Display::Inline,
        "inline-block" => st.display = Display::InlineBlock,
        "contents" => st.display = Display::Contents,
        "hidden" => st.display = Display::None,
        "table" | "table-row" | "table-cell" | "table-row-group" | "table-header-group" | "table-footer-group" => {}
        "invisible" => st.visible = false,
        "visible" => st.visible = true,
        "sr-only" => st.sr_only = true,
        "not-sr-only" => st.sr_only = false,
        "absolute" | "fixed" => {
            st.absolute = true;
            st.relative = false
        }
        "relative" | "sticky" => {
            st.relative = true;
            st.absolute = false
        }
        "static" => {
            st.relative = false;
            st.absolute = false
        }
        "flex-row" => {
            st.flex_row = true;
            st.flex_reverse = false
        }
        "flex-row-reverse" => {
            st.flex_row = true;
            st.flex_reverse = true
        }
        "flex-col" => {
            st.flex_row = false;
            st.flex_reverse = false
        }
        "flex-col-reverse" => {
            st.flex_row = false;
            st.flex_reverse = true
        }
        "flex-wrap" => st.wrap = true,
        "flex-nowrap" => st.wrap = false,
        "flex-1" => {
            st.grow = 1.0;
            st.shrink = 1.0;
            st.basis = Some(Len::Pct(0.0))
        }
        "flex-auto" => {
            st.grow = 1.0;
            st.shrink = 1.0;
            st.basis = Some(Len::Auto)
        }
        "flex-none" => {
            st.grow = 0.0;
            st.shrink = 0.0;
            st.basis = Some(Len::Auto)
        }
        "flex-initial" => {
            st.grow = 0.0;
            st.shrink = 1.0
        }
        "grow" => st.grow = 1.0,
        "grow-0" => st.grow = 0.0,
        "shrink" => st.shrink = 1.0,
        "shrink-0" => st.shrink = 0.0,
        "overflow-hidden" | "overflow-clip" | "overflow-x-hidden" | "overflow-y-hidden" | "overflow-auto" | "overflow-y-auto" | "overflow-x-auto" | "overflow-scroll" | "bg-clip-padding" => {
            if u != "bg-clip-padding" {
                st.clip = true
            }
            if matches!(u, "overflow-auto" | "overflow-y-auto" | "overflow-scroll") {
                st.scroll_y = true
            }
        }
        "overflow-visible" => st.clip = false,
        "truncate" => {
            st.truncate = true;
            st.nowrap = Some(true);
            st.clip = true
        }
        "whitespace-nowrap" | "text-nowrap" => st.nowrap = Some(true),
        "whitespace-normal" | "text-wrap" | "text-pretty" | "text-balance" | "whitespace-pre-wrap" => st.nowrap = Some(false),
        "break-words" | "break-all" => {
            st.nowrap = Some(false);
            st.break_long = Some(true)
        }
        "whitespace-pre" => st.nowrap = Some(true),
        "font-mono" => st.mono = Some(!crate::text::mono_is_sans()),
        // Always monospace, also where the app draws `font-mono` in its sans face: for a log or a command.
        "font-terminal" => st.mono = Some(true),
        "font-sans" => st.mono = Some(false),
        "tabular-nums" => st.tabular = Some(true),
        "underline" => st.underline = Some(true),
        "no-underline" => st.underline = Some(false),
        "uppercase" => st.uppercase = Some(true),
        "normal-case" => st.uppercase = Some(false),
        "text-left" | "text-start" => st.text_align = Some(Align::Start),
        "text-center" => st.text_align = Some(Align::Center),
        "text-right" | "text-end" => st.text_align = Some(Align::End),
        "ring" => {
            st.ring = 1.0;
        }
        "ring-inset" => st.ring_inset = true,
        "backdrop-blur-none" => st.backdrop_blur = 0.0,
        c if c.starts_with("backdrop-blur") => {
            let v = c.trim_start_matches("backdrop-blur").trim_start_matches('-');
            st.backdrop_blur = match v {
                "" => 8.0,
                "xs" => 4.0,
                "sm" => 8.0,
                "md" => 12.0,
                "lg" => 16.0,
                "xl" => 24.0,
                "2xl" => 40.0,
                "3xl" => 64.0,
                v => v.trim_start_matches('[').trim_end_matches(']').trim_end_matches("px").parse().unwrap_or(0.0),
            };
        }
        "border" => st.border = [1.0; 4],
        "border-dashed" => st.border_dashed = true,
        "border-solid" => st.border_dashed = false,
        "border-none" => st.border = [0.0; 4],
        "outline-none" | "outline-hidden" => st.outline = 0.0,
        "outline" => st.outline = 1.0,
        "shadow" => st.shadows = tw_shadow("sm").unwrap(),
        "rounded" => st.radius = [4.0; 4],
        "italic" | "not-italic" | "antialiased" | "subpixel-antialiased" | "select-none" | "select-text" | "select-all" | "cursor-pointer"
        | "cursor-default" | "cursor-not-allowed" | "pointer-events-none" | "pointer-events-auto" | "group" | "peer" | "isolate" | "transition"
        | "transition-colors" | "transition-all" | "transition-opacity" | "transition-transform" | "ease-out" | "ease-in" | "ease-in-out"
        | "resize-none" | "appearance-none" | "outline-offset-2" | "touch-none" | "will-change-transform" | "box-border" | "box-content"
        | "transform" | "origin-center" | "origin-top" | "origin-(--transform-origin)" | "scroll-smooth" | "list-none"
        | "field-sizing-content" | "no-scrollbar" | "bg-transparent!" | "decoration-1" | "underline-offset-2" | "underline-offset-4" => {}
        "text-inherit!" | "text-inherit" => st.color = None,
        "w-max" => st.width = Some(Len::MaxContent),
        "w-fit" => st.width = Some(Len::FitContent),
        "w-min" => st.width = Some(Len::MinContent),
        "h-fit" => st.height = Some(Len::FitContent),
        "inset-0" => st.inset = [Some(Len::Px(0.0)); 4],
        "mx-auto" => {
            st.margin[1] = Len::Auto;
            st.margin[3] = Len::Auto
        }
        "ml-auto" | "ms-auto" => st.margin[3] = Len::Auto,
        "mr-auto" | "me-auto" => st.margin[1] = Len::Auto,
        "mt-auto" => st.margin[0] = Len::Auto,
        "my-auto" => {
            st.margin[0] = Len::Auto;
            st.margin[2] = Len::Auto
        }
        "aspect-square" => st.aspect = Some(1.0),
        "aspect-video" => st.aspect = Some(16.0 / 9.0),
        "bg-none" => st.gradient = None,
        _ => apply_prefixed(st, u, negative, &sp, cx),
    }
}

fn apply_prefixed(st: &mut Style, u: &str, negative: bool, sp: &dyn Fn(&str) -> Option<Len>, cx: &Ctx) {
    let (head, v) = match u.find('-') {
        Some(i) => (&u[..i], &u[i + 1..]),
        None => (u, ""),
    };
    match head {
        "p" | "px" | "py" | "pt" | "pr" | "pb" | "pl" | "ps" | "pe" => {
            if let Some(l) = sp(v) {
                set4(&mut st.padding, &head[1..], l)
            }
        }
        "m" | "mx" | "my" | "mt" | "mr" | "mb" | "ml" | "ms" | "me" => {
            if let Some(l) = sp(v) {
                set4(&mut st.margin, &head[1..], l)
            }
        }
        "gap" => {
            if let Some(r) = v.strip_prefix("x-") {
                if let Some(l) = sp(r) {
                    st.gap.0 = l
                }
            } else if let Some(r) = v.strip_prefix("y-") {
                if let Some(l) = sp(r) {
                    st.gap.1 = l
                }
            } else if let Some(l) = sp(v) {
                st.gap = (l, l)
            }
        }
        "space" => {
            // space-y-* approximated as gap on flex/grid containers; block children handled by layout.
            if let Some(r) = v.strip_prefix("y-") {
                if let Some(l) = sp(r) {
                    st.gap.1 = l
                }
            } else if let Some(r) = v.strip_prefix("x-") {
                if let Some(l) = sp(r) {
                    st.gap.0 = l
                }
            }
        }
        "w" => st.width = size_value(v, true),
        "h" => st.height = size_value(v, false),
        "size" => {
            let l = size_value(v, true);
            st.width = l;
            st.height = l
        }
        "min" => {
            if let Some(r) = v.strip_prefix("w-") {
                st.min_w = size_value(r, true)
            } else if let Some(r) = v.strip_prefix("h-") {
                st.min_h = size_value(r, false)
            }
        }
        "max" => {
            if let Some(r) = v.strip_prefix("w-") {
                st.max_w = size_value(r, true)
            } else if let Some(r) = v.strip_prefix("h-") {
                st.max_h = size_value(r, false)
            }
        }
        "top" => st.inset[0] = sp(v),
        "right" | "end" => st.inset[1] = sp(v),
        "bottom" => st.inset[2] = sp(v),
        "left" | "start" => st.inset[3] = sp(v),
        "inset" => {
            if let Some(r) = v.strip_prefix("x-") {
                let l = sp(r);
                st.inset[1] = l;
                st.inset[3] = l
            } else if let Some(r) = v.strip_prefix("y-") {
                let l = sp(r);
                st.inset[0] = l;
                st.inset[2] = l
            } else {
                st.inset = [sp(v); 4]
            }
        }
        "translate" => {
            if let Some(r) = v.strip_prefix("x-") {
                if let Some(l) = sp(r) {
                    st.translate.0 = l
                }
            } else if let Some(r) = v.strip_prefix("y-") {
                if let Some(l) = sp(r) {
                    st.translate.1 = l
                }
            }
        }
        "rotate" => {
            if let Ok(d) = v.parse::<f32>() {
                st.rotate = if negative { -d } else { d }
            }
        }
        "scale" => {
            if let Ok(d) = v.parse::<f32>() {
                st.scale = d / 100.0
            }
        }
        "z" => st.z = v.parse().unwrap_or(0),
        "opacity" => {
            if let Ok(o) = v.parse::<f32>() {
                st.opacity = o / 100.0
            }
        }
        "items" => st.align_items = align(v),
        "self" => st.align_self = align(v),
        "justify" => {
            if let Some(r) = v.strip_prefix("items-") {
                st.justify_items = align(r)
            } else if let Some(r) = v.strip_prefix("self-") {
                let _ = r;
            } else {
                st.justify = align(v)
            }
        }
        "content" => st.align_content = align(v),
        "place" => {
            if let Some(r) = v.strip_prefix("items-") {
                st.align_items = align(r);
                st.justify_items = align(r)
            } else if let Some(r) = v.strip_prefix("content-") {
                st.align_content = align(r);
                st.justify = align(r)
            }
        }
        "grow" => st.grow = v.parse().unwrap_or(1.0),
        "shrink" => st.shrink = v.parse().unwrap_or(1.0),
        "basis" => st.basis = size_value(v, true),
        "flex" => {
            if let Some(a) = v.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
                let p: Vec<&str> = a.split('_').collect();
                st.grow = p.first().and_then(|x| x.parse().ok()).unwrap_or(0.0);
                st.shrink = p.get(1).and_then(|x| x.parse().ok()).unwrap_or(1.0);
                st.basis = p.get(2).and_then(|x| css_len(x));
            } else if let Ok(n) = v.parse::<f32>() {
                st.grow = n;
                st.basis = Some(Len::Pct(0.0));
            }
        }
        "grid" => {
            if let Some(r) = v.strip_prefix("cols-") {
                st.grid_cols = parse_tracks(r)
            } else if let Some(r) = v.strip_prefix("rows-") {
                st.grid_rows = parse_tracks(r)
            }
        }
        "col" => {
            if let Some(r) = v.strip_prefix("span-") {
                st.col_span = if r == "full" { Some(u16::MAX) } else { r.parse().ok() }
            } else if let Some(r) = v.strip_prefix("start-") {
                st.col_start = r.parse().ok()
            }
        }
        "row" => {
            if let Some(r) = v.strip_prefix("span-") {
                st.row_span = r.parse().ok()
            }
        }
        "aspect" => {
            if let Some(a) = v.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
                if let Some((x, y)) = a.split_once('/') {
                    st.aspect = Some(x.trim().parse::<f32>().unwrap_or(1.0) / y.trim().parse::<f32>().unwrap_or(1.0))
                }
            }
        }
        "rounded" => apply_radius(st, v),
        "border" => apply_border(st, v, cx),
        "ring" => {
            if let Ok(n) = v.parse::<f32>() {
                st.ring = n;
            } else if v == "inset" {
                st.ring_inset = true;
            } else if let Some(a) = v.strip_prefix('[').and_then(|x| x.strip_suffix(']')).and_then(|a| css_len(a)).and_then(|l| l.px()) {
                st.ring = a;
            } else if v.starts_with("offset") {
            } else if let Some(p) = color_value("ring", v, cx) {
                st.ring_color = Some(p);
            }
        }
        "outline" => {
            if let Some(r) = v.strip_prefix("offset-") {
                st.outline_offset = r.parse().unwrap_or(0.0)
            } else if let Ok(n) = v.parse::<f32>() {
                st.outline = n
            } else if let Some(p) = color_value("outline", v, cx) {
                st.outline_color = Some(p)
            }
        }
        "shadow" => {
            if let Some(list) = tw_shadow(v) {
                st.shadows = list
            } else if let Some(a) = v.strip_prefix('[').and_then(|x| x.strip_suffix(']')) {
                st.shadows = parse_shadow_list(a, cx)
            }
        }
        "bg" => {
            if let Some(dir) = v.strip_prefix("linear-to-").or_else(|| v.strip_prefix("gradient-to-")) {
                let angle = match dir {
                    "t" => 0.0,
                    "tr" => 45.0,
                    "r" => 90.0,
                    "br" => 135.0,
                    "b" => 180.0,
                    "bl" => 225.0,
                    "l" => 270.0,
                    "tl" => 315.0,
                    _ => 180.0,
                };
                st.gradient.get_or_insert_with(Gradient::default).angle = angle;
            } else if let Some(p) = color_value("bg", v, cx) {
                st.bg = Some(p)
            }
        }
        "from" | "via" | "to" => {
            if let Some(Paint::Color(c)) = color_value("bg", v, cx) {
                let g = st.gradient.get_or_insert_with(|| Gradient { angle: 180.0, ..Default::default() });
                match head {
                    "from" => g.from = Some(c),
                    "via" => g.via = Some(c),
                    _ => g.to = Some(c),
                }
            }
        }
        "text" => {
            let (size_part, lh_part) = match v.split_once('/') {
                Some((a, b)) if type_scale(a).is_some() => (a, Some(b)),
                _ => (v, None),
            };
            if let Some((fs, lh)) = type_scale(size_part) {
                st.font_size = Some(Len::Px(fs));
                st.line_height = Some(match lh_part.and_then(leading) {
                    Some(l) => l,
                    None => LineHeight::Px(lh),
                });
            } else if let Some(a) = v.strip_prefix('[').and_then(|x| x.strip_suffix(']')).filter(|a| css_len(a).is_some()) {
                st.font_size = css_len(a);
            } else if let Some(p) = color_value("text", v, cx) {
                st.color = Some(p)
            }
        }
        "font" => {
            if let Some(w) = weight(v) {
                st.weight = Some(w)
            }
        }
        "leading" => st.line_height = leading(v).or(st.line_height),
        "fill" => st.fill = color_value("fill", v, cx),
        "stroke" => {
            if v.parse::<f32>().is_err() {
                st.stroke = color_value("stroke", v, cx)
            }
        }
        _ => {}
    }
}

fn apply_radius(st: &mut Style, v: &str) {
    if v == "[inherit]" {
        st.radius_inherit = true;
        return;
    }
    let (sides, val) = match v.split_once('-') {
        Some((s, r)) if matches!(s, "t" | "r" | "b" | "l" | "tl" | "tr" | "br" | "bl" | "s" | "e" | "ss" | "se" | "es" | "ee") => (s, r),
        _ => {
            if matches!(v, "t" | "r" | "b" | "l" | "tl" | "tr" | "br" | "bl") {
                (v, "")
            } else {
                ("", v)
            }
        }
    };
    let Some(r) = radius_value(val) else { return };
    let idx: &[usize] = match sides {
        "" => &[0, 1, 2, 3],
        "t" => &[0, 1],
        "r" | "e" => &[1, 2],
        "b" => &[2, 3],
        "l" | "s" => &[0, 3],
        "tl" | "ss" => &[0],
        "tr" | "se" => &[1],
        "br" | "ee" => &[2],
        "bl" | "es" => &[3],
        _ => &[],
    };
    for &i in idx {
        st.radius[i] = r;
    }
}

fn apply_border(st: &mut Style, v: &str, cx: &Ctx) {
    let sides: &[usize];
    let rest;
    match v.split_once('-') {
        Some((s @ ("t" | "r" | "b" | "l" | "x" | "y" | "s" | "e"), r)) => {
            sides = side_idx(s);
            rest = r;
        }
        _ if matches!(v, "t" | "r" | "b" | "l" | "x" | "y" | "s" | "e") => {
            for &i in side_idx(v) {
                st.border[i] = 1.0;
            }
            return;
        }
        _ => {
            sides = &[0, 1, 2, 3];
            rest = v;
        }
    }
    if let Ok(n) = rest.parse::<f32>() {
        for &i in sides {
            st.border[i] = n;
        }
    } else if rest == "dashed" {
        st.border_dashed = true;
    } else if rest == "solid" {
        st.border_dashed = false;
    } else if rest == "none" {
        st.border = [0.0; 4];
    } else if let Some(p) = color_value("border", rest, cx) {
        st.border_color = Some(p);
    }
}

fn side_idx(s: &str) -> &'static [usize] {
    match s {
        "t" => &[0],
        "r" | "e" => &[1],
        "b" => &[2],
        "l" | "s" => &[3],
        "x" => &[1, 3],
        "y" => &[0, 2],
        _ => &[],
    }
}

/// Parse a CSS function name and args (re-exported for layout helpers).
pub fn css_fn(s: &str) -> Option<(String, &str)> {
    split_fn(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn cx(states: States) -> (Style, Style) {
        let t = Theme::get(Mode::Light);
        let none = |_: &str| None;
        let c = Ctx { theme: t, states, group: States::NONE, descendants: States::NONE, first: false, last: false, tag: "div", viewport: 1280.0, vars: &none };
        let a = resolve("flex h-9 gap-1.5 rounded-lg px-3 text-base bg-kumo-base ring ring-kumo-line not-disabled:hover:bg-kumo-tint disabled:opacity-50", &c);
        let b = resolve("p-4 px-2 !text-white text-kumo-default size-[1.375em] shadow-[0_0_1px_0.5px_var(--color-kumo-shadow-edge),0_1px_2px_var(--color-kumo-shadow-drop)]", &c);
        (a, b)
    }
    #[test]
    fn button_classes() {
        let (a, _) = cx(States::NONE);
        assert_eq!(a.display, Display::Flex);
        assert_eq!(a.height, Some(Len::Px(36.0)));
        assert_eq!(a.padding[1], Len::Px(12.0));
        assert_eq!(a.radius, [8.0; 4]);
        assert_eq!(a.ring, 1.0);
        assert_eq!(a.bg, Some(Paint::Color(Color::WHITE)));
        let (h, _) = cx(States::HOVER);
        assert_ne!(h.bg, a.bg);
        let (d, _) = cx(States::DISABLED | States::HOVER);
        assert_eq!(d.bg, a.bg);
        assert_eq!(d.opacity, 0.5);
    }
    #[test]
    fn important_and_arbitrary() {
        let (_, b) = cx(States::NONE);
        assert_eq!(b.padding, [Len::Px(16.0), Len::Px(8.0), Len::Px(16.0), Len::Px(8.0)]);
        assert_eq!(b.color, Some(Paint::Color(Color::WHITE)));
        assert_eq!(b.width, Some(Len::Em(1.375)));
        assert_eq!(b.shadows.len(), 2);
        assert_eq!(b.shadows[0].spread, 0.5);
    }
}

// ---------------------------------------------------------------- merging

/// The style paths (`padding[1]`, `bg`, ...) a utility changes, from the
/// pretty `Debug` form of a default `Style` with the utility applied.
fn touched_paths(util: &str) -> Vec<String> {
    use std::cell::RefCell;
    use std::collections::HashMap;
    // A utility that sets a value equal to the default (`p-0`, `rounded-none`)
    // shows no change against the default style, so it is also applied to a
    // second baseline where those properties are non-zero.
    const SENTINEL: &str = "p-[3.21px] m-[3.21px] rounded-[3.21px] border-[3.21px] gap-[3.21px] inset-[3.21px] opacity-[0.321] translate-x-[3.21px] translate-y-[3.21px] ring-[3.21px] w-[3.21px] h-[3.21px] min-w-[3.21px] min-h-[3.21px] max-w-[3.21px] max-h-[3.21px] z-[321] grow shrink-0 basis-[3.21px] rotate-[3.21deg] scale-[3.21] shadow-lg bg-[#123456] text-[#123456] border-[#123456] ring-[#123456]";
    fn cx_with<'a>(none: &'a dyn Fn(&str) -> Option<String>) -> Ctx<'a> {
        Ctx { theme: Theme::get(Mode::Light), states: States::NONE, group: States::NONE, descendants: States::NONE, first: false, last: false, tag: "div", viewport: 1280.0, vars: none }
    }
    fn styled(classes: &str) -> Style {
        let none = |_: &str| None;
        let cx = cx_with(&none);
        let mut st = Style::default();
        for c in classes.split_whitespace() {
            apply(&mut st, c, &cx);
        }
        st
    }
    thread_local! {
        static CACHE: RefCell<HashMap<String, Vec<String>>> = RefCell::new(HashMap::new());
        static BASES: [Vec<(String, String)>; 2] = [leaf_lines(&format!("{:#?}", Style::default())), leaf_lines(&format!("{:#?}", styled(SENTINEL)))];
    }
    if let Some(v) = CACHE.with(|c| c.borrow().get(util).cloned()) {
        return v;
    }
    let afters = [leaf_lines(&format!("{:#?}", styled(util))), leaf_lines(&format!("{:#?}", styled(&format!("{SENTINEL} {util}"))))];
    let mut changed: Vec<String> = BASES.with(|bases| {
        let mut out = vec![];
        for (base, after) in bases.iter().zip(&afters) {
            let base: HashMap<&str, &str> = base.iter().map(|(p, v)| (p.as_str(), v.as_str())).collect();
            out.extend(after.iter().filter(|(p, v)| base.get(p.as_str()) != Some(&v.as_str())).map(|(p, _)| p.clone()));
        }
        out
    });
    changed.sort();
    changed.dedup();
    CACHE.with(|c| c.borrow_mut().insert(util.to_string(), changed.clone()));
    changed
}

/// Flatten pretty `Debug` output into (path, value) leaves.
fn leaf_lines(dbg: &str) -> Vec<(String, String)> {
    let mut out = vec![];
    let mut stack: Vec<(usize, String)> = vec![];
    let mut index: Vec<usize> = vec![];
    for line in dbg.lines() {
        let indent = line.len() - line.trim_start().len();
        let t = line.trim().trim_end_matches(',');
        while stack.last().is_some_and(|(i, _)| *i >= indent) {
            stack.pop();
            index.pop();
        }
        if t.is_empty() || t == "}" || t == "]" || t == ")" || t.starts_with("Style {") {
            continue;
        }
        let prefix: String = stack.iter().map(|(_, n)| n.as_str()).collect::<Vec<_>>().join(".");
        let (name, value) = match t.split_once(": ") {
            Some((n, v)) if !n.contains(['(', '[', ' ']) => (n.to_string(), v.to_string()),
            _ => {
                // An element of an array or tuple: name it by position.
                let i = index.last_mut().map(|i| {
                    *i += 1;
                    *i - 1
                });
                (format!("{}", i.unwrap_or(0)), t.to_string())
            }
        };
        let path = if prefix.is_empty() { name.clone() } else { format!("{prefix}.{name}") };
        if value.ends_with('{') || value.ends_with('[') || value.ends_with('(') {
            out.push((path.clone(), value.trim_end_matches(['{', '[', '(']).trim().to_string()));
            stack.push((indent, name));
            index.push(0);
        } else {
            out.push((path, value));
        }
    }
    out
}

/// Remove classes overridden by a later class, as Kumo's `cn` (tailwind-merge)
/// does before the DOM sees them. Two classes conflict when they share the same
/// variants and importance and the later one sets every style property the
/// earlier one sets. Classes the resolver does not know are always kept.
pub fn merge(class: &str) -> String {
    let parts: Vec<&str> = class.split_whitespace().collect();
    let key = |c: &str| -> Option<(String, Vec<String>)> {
        let (vars, util) = split_variants(c);
        if vars.first().is_some_and(|v| tag_rule(v).is_some()) {
            return None;
        }
        let (imp, u) = match (util.strip_prefix('!'), util.strip_suffix('!')) {
            (Some(u), _) | (_, Some(u)) => (true, u),
            _ => (false, util),
        };
        let paths = touched_paths(u);
        if paths.is_empty() {
            return None;
        }
        Some((format!("{}|{imp}", vars.join(":")), paths))
    };
    let keys: Vec<Option<(String, Vec<String>)>> = parts.iter().map(|c| key(c)).collect();
    let mut keep = vec![true; parts.len()];
    for i in 0..parts.len() {
        let Some((vi, pi)) = &keys[i] else { continue };
        for j in i + 1..parts.len() {
            if let Some((vj, pj)) = &keys[j] {
                if vi == vj && pi.iter().all(|p| pj.contains(p)) {
                    keep[i] = false;
                    break;
                }
            }
        }
    }
    // Drop exact duplicates too, keeping the last.
    for i in 0..parts.len() {
        if keep[i] && parts[i + 1..].contains(&parts[i]) {
            keep[i] = false;
        }
    }
    parts.iter().zip(keep).filter(|(_, k)| *k).map(|(c, _)| *c).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod merge_tests {
    use super::merge;

    #[test]
    fn merges_like_tailwind_merge() {
        assert_eq!(merge("ring ring-kumo-line ring-[0.3px] ring-kumo-success"), "ring-[0.3px] ring-kumo-success");
        assert_eq!(merge("px-2 p-3"), "p-3");
        assert_eq!(merge("p-3 px-2"), "p-3 px-2");
        assert_eq!(merge("text-base text-kumo-default text-sm"), "text-kumo-default text-sm");
        assert_eq!(merge("bg-transparent hover:bg-kumo-tint bg-kumo-contrast"), "hover:bg-kumo-tint bg-kumo-contrast");
        assert_eq!(merge("flex group kumo-tooltip-popup flex"), "group kumo-tooltip-popup flex");
        assert_eq!(merge("rounded-md rounded-l-none"), "rounded-md rounded-l-none");
        assert_eq!(merge("rounded-l-none rounded-md"), "rounded-md");
    }
}
