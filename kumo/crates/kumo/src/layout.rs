//! Lays out a [`Node`] tree with CSS flexbox/grid semantics (via taffy) and
//! produces an absolutely positioned, fully resolved paint tree.

use crate::color::Color;
use crate::node::{El, IconWeight, Node, States};
use crate::text::{self, FontId, TextStyle};
use crate::theme::{Mode, Theme};
use crate::tw::{self, Align, Ctx, Display, Gradient, Len, LineHeight, Paint, Shadow, Style, Track};
use taffy::prelude::*;
use taffy::style_helpers;

/// Options for rendering a tree.
#[derive(Clone, Copy, Debug)]
pub struct Opts {
    pub mode: Mode,
    /// Width available to the root. `None` sizes the root to its content.
    pub width: Option<f32>,
    /// Viewport width used for responsive (`sm:`, `md:` ...) variants.
    pub viewport: f32,
    /// Base font size of the root, in px.
    pub font_size: f32,
    /// Height of the root, for a window: `h-full` children fill it. `None` sizes it to its content.
    pub height: Option<f32>,
    /// Viewport height that `vh`, `dvh` and `h-screen` resolve against.
    pub viewport_h: f32,
}

impl Default for Opts {
    fn default() -> Self {
        Opts { mode: Mode::Light, width: None, viewport: 1280.0, font_size: 14.0, height: None, viewport_h: 800.0 }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// A run of text with one style.
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub text: String,
    pub ts: TextStyle,
    pub color: Color,
    pub underline: bool,
}

/// A positioned piece of a line.
#[derive(Clone, Debug, PartialEq)]
pub struct Piece {
    pub x: f32,
    pub baseline: f32,
    pub text: String,
    pub run: usize,
    pub width: f32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Para {
    pub runs: Vec<Run>,
    pub align: Option<Align>,
    pub nowrap: bool,
    /// Break a word that is wider than the box.
    pub break_long: bool,
    pub truncate: bool,
    pub line_height: f32,
    pub pieces: Vec<Piece>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BoxPaint {
    pub tag: String,
    /// The element's `data-key` attribute: how an interactive renderer finds it again.
    pub key: Option<String>,
    pub label: Option<String>,
    pub component: Option<String>,
    /// The attributes that say what the element is and does: `role`, `aria-*`, `type`, `placeholder`, `disabled`.
    pub semantics: Vec<(String, String)>,
    pub states: States,
    pub bg: Option<Color>,
    pub gradient: Option<(f32, Vec<Color>)>,
    pub border: [f32; 4],
    pub border_color: Color,
    pub border_dashed: bool,
    pub ring: f32,
    pub ring_color: Color,
    pub ring_inset: bool,
    pub outline: f32,
    pub outline_color: Color,
    pub outline_offset: f32,
    pub radius: [f32; 4],
    pub shadows: Vec<Shadow>,
    pub opacity: f32,
    /// Blur radius for what is painted behind the box (`backdrop-blur-*`), in px.
    pub backdrop_blur: f32,
    pub clip: bool,
    pub visible: bool,
    pub positioned: bool,
    pub z: i32,
    pub translate: (f32, f32),
    /// Percent translate, relative to the box's own size (0-100).
    pub translate_pct: (f32, f32),
    pub rotate: f32,
    pub color: Color,
}

impl BoxPaint {
    /// Whether an outer shadow would be seen inside the box: it has one and no solid fill over it.
    pub fn shadow_shows_through(&self) -> bool {
        let solid = |c: &Color| c.a >= 0.999;
        let filled = self.bg.as_ref().is_some_and(solid) || self.gradient.as_ref().is_some_and(|(_, stops)| stops.iter().all(solid));
        !filled && self.shadows.iter().any(|s| !s.inset && !s.color.is_transparent())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Kind {
    Box(Box<BoxPaint>),
    Para(Para),
    Icon { name: String, weight: IconWeight, color: Color },
    Vector { view_box: (f32, f32, f32, f32), body: String, color: Color },
}

#[derive(Clone, Debug, PartialEq)]
pub struct Laid {
    pub rect: Rect,
    /// How far its content can scroll (x, y): more than zero when a clipping box overflows.
    pub scroll: (f32, f32),
    pub kind: Kind,
    pub children: Vec<Laid>,
}

/// Inherited properties flowing down the tree.
#[derive(Clone)]
struct Inherit {
    color: Color,
    font_size: f32,
    line_height: LineHeight,
    weight: u16,
    mono: bool,
    nowrap: bool,
    break_long: bool,
    align: Option<Align>,
    tabular: bool,
    underline: bool,
    uppercase: bool,
    group: States,
    vars: Vec<(String, String)>,
    rules: Vec<crate::tw::DescRule>,
    fill: Option<Color>,
    radius: [f32; 4],
}

impl Inherit {
    fn lh_px(&self) -> f32 {
        match self.line_height {
            LineHeight::Px(p) => p,
            LineHeight::Ratio(r) => r * self.font_size,
        }
    }
    fn ts(&self) -> TextStyle {
        TextStyle { size: self.font_size, line_height: self.lh_px(), font: FontId::pick(self.weight, self.mono), tabular: self.tabular }
    }
}

/// Intermediate styled tree.
enum SNode {
    El { el: ElInfo, style: Style, inh: Inherit, children: Vec<SNode> },
    Text { text: String, inh: Inherit },
    Icon { name: String, weight: IconWeight, size: (Len, Len), color: Color, style: Style, inh: Inherit },
    Vector { w: f32, h: f32, view_box: (f32, f32, f32, f32), body: String, color: Color, style: Style, inh: Inherit },
}

struct ElInfo {
    /// Room a classic scrollbar takes at the start and end (`data-kumo-gutter="left right"`), in px.
    gutter: (f32, f32),
    tag: String,
    key: Option<String>,
    label: Option<String>,
    component: Option<String>,
    semantics: Vec<(String, String)>,
    states: States,
    inline_w: Option<Len>,
    inline_h: Option<Len>,
    inline_left: Option<Len>,
    inline_top: Option<Len>,
    inline_rotate: Option<f32>,
    /// `table-fixed`: columns without a fixed width share what is left equally.
    fixed_table: bool,
}

fn default_display(tag: &str) -> Display {
    match tag {
        "span" | "a" | "strong" | "em" | "b" | "i" | "code" | "small" | "label" | "abbr" | "kbd" | "mark" | "s" | "u" | "sup" | "sub" | "time" => Display::Inline,
        "button" | "input" | "select" | "textarea" | "img" | "svg" | "meter" | "progress" => Display::InlineBlock,
        "table" => Display::Grid,
        "thead" | "tbody" | "tfoot" | "tr" | "colgroup" => Display::Contents,
        _ => Display::Block,
    }
}

fn descendant_states(el: &El) -> States {
    let mut s = States::NONE;
    for c in &el.children {
        if let Node::El(e) = c {
            s |= e.states | descendant_states(e);
        }
    }
    s
}

fn parse_inline_len(v: Option<&str>) -> Option<Len> {
    v.and_then(tw::css_len)
}

fn style_tree(node: &Node, parent: &Inherit, theme: &Theme, opts: &Opts, first: bool, last: bool) -> Option<SNode> {
    match node {
        Node::Text(t) => {
            if t.is_empty() {
                return None;
            }
            Some(SNode::Text { text: t.clone(), inh: parent.clone() })
        }
        Node::Icon(ic) => {
            let mut utils = rules_for(&parent.rules, "svg");
            if !ic.class.is_empty() {
                utils.push(' ');
                utils.push_str(&ic.class);
            }
            let st = resolve_style(&utils, theme, opts, States::NONE, parent, States::NONE, first, last, "svg");
            let color = st.color.map(|p| p.resolve(parent.color)).or(st.fill.map(|p| p.resolve(parent.color))).or(parent.fill).unwrap_or(parent.color);
            let em = Len::Px(st.font_size.and_then(|l| l.resolve(parent.font_size, parent.lh_px()).px()).unwrap_or(parent.font_size));
            let w = st.width.unwrap_or(em);
            let h = st.height.unwrap_or(em);
            if st.display == Display::None {
                return None;
            }
            Some(SNode::Icon { name: ic.name.clone(), weight: ic.weight, size: (w, h), color, style: st, inh: parent.clone() })
        }
        Node::Vector(v) => {
            let st = resolve_style(&format!("{} {}", rules_for(&parent.rules, "svg"), v.class), theme, opts, States::NONE, parent, States::NONE, first, last, "svg");
            let color = st.color.map(|p| p.resolve(parent.color)).unwrap_or(parent.color);
            let w = st.width.and_then(|l| l.resolve(parent.font_size, parent.lh_px()).px()).unwrap_or(v.width);
            let h = st.height.and_then(|l| l.resolve(parent.font_size, parent.lh_px()).px()).unwrap_or(v.height);
            Some(SNode::Vector { w, h, view_box: v.view_box, body: v.body.clone(), color, style: st, inh: parent.clone() })
        }
        Node::El(el) if (el.tag == "input" || el.tag == "textarea") && el.children.is_empty() && !matches!(el.get_attr("type"), Some("checkbox" | "radio" | "hidden")) => {
            // Form controls draw their value or placeholder as text content.
            let mut e = el.clone();
            let (txt, placeholder) = match (el.get_attr("value"), el.get_attr("placeholder")) {
                (Some(v), _) if !v.is_empty() => (Some(v.to_string()), false),
                (_, Some(p)) => (Some(p.to_string()), true),
                _ => (None, false),
            };
            let masked = el.get_attr("type") == Some("password");
            // Being typed in: the whole value on one line, clipped, so a renderer can scroll it to the caret.
            let editing = el.get_attr("data-kumo-editing").is_some();
            if let Some(t) = txt {
                let t = if masked && !placeholder { "•".repeat(t.chars().count()) } else { t };
                let c = crate::node::span().class(match (placeholder, editing) {
                    (true, true) => "min-w-0 shrink-0 whitespace-nowrap text-kumo-placeholder",
                    (true, false) => "min-w-0 truncate text-kumo-placeholder",
                    (false, true) => "min-w-0 shrink-0 whitespace-nowrap",
                    (false, false) => "min-w-0 truncate",
                });
                e.children.push(c.text(t).into());
            }
            if editing {
                e.class.push_str(" overflow-hidden");
            }
            let multiline = el.tag == "textarea";
            e.tag = if multiline { "x-textarea".into() } else { "x-input".into() };
            let mut cls = String::from(if multiline { "flex items-start " } else { "flex items-center " });
            cls.push_str(&e.class);
            if !e.class.split_whitespace().any(|c| c.starts_with("w-") || c.starts_with("min-w-") || c.starts_with("flex-1") || c.starts_with("size-")) {
                cls.push_str(" w-50");
            }
            if multiline {
                let rows: f32 = el.get_attr("rows").and_then(|r| r.parse().ok()).unwrap_or(2.0);
                cls.push_str(&format!(" min-h-[{}px]", rows * 21.0 + 16.0));
            }
            e.class = cls;
            style_tree(&Node::El(e), parent, theme, opts, first, last)
        }
        Node::El(el) => {
            let mut scoped = parent.clone();
            scoped.vars.extend(el.vars.iter().cloned());
            let desc = descendant_states(el);
            let inherited = rules_for(&parent.rules, &el.tag);
            let class = if inherited.is_empty() { el.class.clone() } else { format!("{inherited} {}", el.class) };
            let mut st = resolve_style(&class, theme, opts, el.states, &scoped, desc, first, last, &el.tag);
            if !class.split_whitespace().any(|c| tw::split_variants(c).0.is_empty() && is_display(tw::split_variants(c).1)) {
                st.display = default_display(&el.tag);
            }
            if st.display == Display::None || st.sr_only {
                return None;
            }
            if el.tag == "input" || el.tag == "textarea" {
                // Form controls do not inherit text styles in CSS; Kumo sets them explicitly.
            }
            let mut inh = scoped;
            if let Some(p) = st.color {
                inh.color = p.resolve(parent.color);
            }
            if let Some(fs) = st.font_size {
                inh.font_size = fs.resolve(parent.font_size, parent.lh_px()).px().unwrap_or(parent.font_size);
            }
            if let Some(lh) = st.line_height {
                inh.line_height = lh;
            } else if st.font_size.is_some() {
                // `text-[0.9em]` without leading keeps the inherited ratio.
            }
            if let Some(w) = st.weight {
                inh.weight = w;
            }
            if let Some(m) = st.mono {
                inh.mono = m;
            }
            if let Some(n) = st.nowrap {
                inh.nowrap = n;
            }
            if let Some(b) = st.break_long {
                inh.break_long = b;
            }
            if st.text_align.is_some() {
                inh.align = st.text_align;
            }
            if let Some(t) = st.tabular {
                inh.tabular = t;
            }
            if let Some(u) = st.underline {
                inh.underline = u;
            }
            if let Some(u) = st.uppercase {
                inh.uppercase = u;
            }
            if let Some(f) = st.fill {
                inh.fill = Some(f.resolve(inh.color));
            }
            if el.class.split_whitespace().any(|c| c == "group" || c.starts_with("group/")) {
                inh.group = el.states;
            }
            // Child-only rules stop here; descendant rules keep flowing down.
            if st.display != Display::Contents {
                inh.rules.retain(|r| !r.child_only);
            }
            inh.rules.extend(st.desc_rules.iter().cloned());
            if st.radius_inherit {
                st.radius = parent.radius;
            }
            inh.radius = st.radius;
            let n = el.children.len();
            let children = el
                .children
                .iter()
                .enumerate()
                .filter_map(|(i, c)| style_tree(c, &inh, theme, opts, i == 0, i + 1 == n))
                .collect();
            let info = ElInfo {
                gutter: el.get_attr("data-kumo-gutter").map(|g| {
                    let mut it = g.split_whitespace().filter_map(|v| v.parse::<f32>().ok());
                    (it.next().unwrap_or(0.0), it.next().unwrap_or(0.0))
                }).unwrap_or(match el.get_attr("data-kumo-scrollbar") {
                    // `scrollbar-gutter: stable both-edges`: the room is kept whether or not it scrolls.
                    Some("stable-both") => (10.0, 10.0),
                    _ => (0.0, 0.0),
                }),
                fixed_table: el.tag == "table" && el.class.split_whitespace().any(|c| c == "table-fixed"),
                tag: el.tag.clone(),
                key: el.get_attr("data-key").map(String::from),
                label: el.get_attr("aria-label").map(String::from),
                component: el.get_attr("data-kumo-component").map(String::from),
                semantics: el.attrs.iter().filter(|(k, _)| k.starts_with("aria-") || matches!(k.as_str(), "role" | "type" | "placeholder" | "disabled")).cloned().collect(),
                states: el.states,
                inline_w: parse_inline_len(el.get_style("width")),
                inline_h: parse_inline_len(el.get_style("height")),
                inline_left: parse_inline_len(el.get_style("left")),
                inline_top: parse_inline_len(el.get_style("top")),
                inline_rotate: el.get_style("transform").and_then(|t| t.strip_prefix("rotate(")).and_then(|t| t.trim_end_matches(')').trim_end_matches("deg").parse().ok()),
            };
            Some(SNode::El { el: info, style: st, inh, children })
        }
    }
}

fn rules_for(rules: &[crate::tw::DescRule], tag: &str) -> String {
    rules.iter().filter(|r| r.tags.iter().any(|t| t == tag || t == "*")).map(|r| r.util.as_str()).collect::<Vec<_>>().join(" ")
}

fn is_display(u: &str) -> bool {
    let u = u.trim_start_matches('!');
    matches!(u, "flex" | "inline-flex" | "grid" | "inline-grid" | "block" | "inline" | "inline-block" | "contents" | "hidden")
}

#[allow(clippy::too_many_arguments)]
fn resolve_style(class: &str, theme: &Theme, opts: &Opts, states: States, inh: &Inherit, desc: States, first: bool, last: bool, tag: &str) -> Style {
    let vars = |n: &str| inh.vars.iter().rev().find(|(k, _)| k == n).map(|(_, v)| v.clone());
    let cx = Ctx { theme, states, group: inh.group, descendants: desc, first, last, tag, viewport: opts.viewport, vars: &vars };
    tw::resolve(class, &cx)
}

// ---------------------------------------------------------------- taffy

enum Leaf {
    Para(usize),
    Fixed(f32, f32),
}

struct Builder {
    tree: TaffyTree<Leaf>,
    paras: Vec<Para>,
    /// For each open flex or grid container: whether it lays children out along columns (flex-col) or grid cells,
    /// where a `w-max` / `w-fit` child keeps its content width instead of stretching.
    cross_stretch: Vec<bool>,
}

/// What each taffy node paints.
enum Payload {
    Box(Box<BoxPaint>),
    Para(usize),
    Icon(String, IconWeight, Color),
    Vector((f32, f32, f32, f32), String, Color),
}

struct Built {
    id: Option<NodeId>,
    payload: Payload,
    children: Vec<Built>,
}

fn layout_ids(nodes: &[Built], ids: &mut Vec<NodeId>) {
    for node in nodes {
        if let Some(id) = node.id {
            ids.push(id);
        } else {
            layout_ids(&node.children, ids);
        }
    }
}

fn lp(l: Len) -> LengthPercentage {
    match l {
        Len::Px(v) => LengthPercentage::length(v),
        Len::Pct(p) => LengthPercentage::percent(p / 100.0),
        _ => LengthPercentage::length(0.0),
    }
}
fn lpa(l: Len) -> LengthPercentageAuto {
    match l {
        Len::Px(v) => LengthPercentageAuto::length(v),
        Len::Pct(p) => LengthPercentageAuto::percent(p / 100.0),
        _ => LengthPercentageAuto::auto(),
    }
}
fn lpa_opt(l: Option<Len>) -> LengthPercentageAuto {
    l.map(lpa).unwrap_or(LengthPercentageAuto::auto())
}
fn dim(l: Option<Len>) -> Dimension {
    match l {
        Some(Len::Px(v)) => Dimension::length(v),
        Some(Len::Pct(p)) => Dimension::percent(p / 100.0),
        _ => Dimension::auto(),
    }
}

fn track(t: &Track) -> TrackSizingFunction {
    match t {
        Track::Px(v) => style_helpers::length(*v),
        Track::Fr(f) => style_helpers::fr(*f),
        Track::Auto => style_helpers::auto(),
        Track::MinMax0Fr(f) => style_helpers::minmax(style_helpers::length(0.0), style_helpers::fr(*f)),
        Track::MinMax0Px(px) => style_helpers::minmax(style_helpers::length(0.0), style_helpers::length(*px)),
        Track::MaxContent => style_helpers::max_content(),
        Track::MinContent => style_helpers::min_content(),
    }
}

fn map_align(a: Option<Align>) -> Option<AlignItems> {
    a.map(|a| match a {
        Align::Start => AlignItems::FLEX_START,
        Align::End => AlignItems::FLEX_END,
        Align::Center => AlignItems::CENTER,
        Align::Stretch => AlignItems::STRETCH,
        Align::Baseline => AlignItems::BASELINE,
        _ => AlignItems::STRETCH,
    })
}
fn map_justify(a: Option<Align>) -> Option<JustifyContent> {
    a.map(|a| match a {
        Align::Start => JustifyContent::FLEX_START,
        Align::End => JustifyContent::FLEX_END,
        Align::Center => JustifyContent::CENTER,
        Align::Between => JustifyContent::SPACE_BETWEEN,
        Align::Around => JustifyContent::SPACE_AROUND,
        Align::Evenly => JustifyContent::SPACE_EVENLY,
        Align::Stretch => JustifyContent::STRETCH,
        Align::Baseline => JustifyContent::FLEX_START,
    })
}

fn is_inline_content(n: &SNode) -> bool {
    match n {
        SNode::Text { .. } => true,
        SNode::El { style, children, .. } => {
            (style.display == Display::Inline || style.display == Display::Contents) && !has_box_decoration(style) && children.iter().all(is_inline_content)
        }
        _ => false,
    }
}

fn has_box_decoration(s: &Style) -> bool {
    s.bg.is_some() || s.ring > 0.0 || s.border.iter().any(|b| *b > 0.0) || s.padding.iter().any(|p| *p != Len::Px(0.0)) || s.absolute || !s.shadows.is_empty() || s.gradient.is_some()
}

fn collect_runs(n: &SNode, runs: &mut Vec<Run>) {
    match n {
        SNode::Text { text, inh } => {
            let t = if inh.uppercase { text.to_uppercase() } else { text.clone() };
            runs.push(Run { text: t, ts: inh.ts(), color: inh.color, underline: inh.underline })
        }
        SNode::El { children, .. } => {
            for c in children {
                collect_runs(c, runs)
            }
        }
        _ => {}
    }
}

fn box_paint(info: &ElInfo, st: &Style, inh: &Inherit) -> BoxPaint {
    let cur = inh.color;
    let res = |p: Option<Paint>, d: Color| p.map(|p| p.resolve(cur)).unwrap_or(d);
    let gradient = st.gradient.as_ref().and_then(|g: &Gradient| {
        let mut stops = Vec::new();
        let from = g.from?;
        stops.push(from);
        if let Some(v) = g.via {
            stops.push(v);
        }
        stops.push(g.to.unwrap_or(Color { a: 0.0, ..from }));
        Some((g.angle, stops))
    });
    // Forced colors are flat: a gradient becomes its end color, and depth effects go.
    let forced = crate::theme::forced_colors();
    let flat = gradient.as_ref().filter(|_| forced).and_then(|g| g.1.last().copied()).filter(|c| !c.is_transparent());
    let gradient = gradient.filter(|_| !forced);
    BoxPaint {
        tag: info.tag.clone(),
        key: info.key.clone(),
        label: info.label.clone(),
        component: info.component.clone(),
        semantics: info.semantics.clone(),
        states: info.states,
        bg: flat.or_else(|| st.bg.map(|p| p.resolve(cur)).filter(|c| !c.is_transparent())),
        gradient,
        border: st.border,
        // Tailwind v4 preflight: border color defaults to currentColor.
        border_color: res(st.border_color, cur),
        border_dashed: st.border_dashed,
        ring: st.ring,
        ring_color: res(st.ring_color, cur),
        ring_inset: st.ring_inset,
        outline: st.outline,
        outline_color: res(st.outline_color, cur),
        outline_offset: st.outline_offset,
        radius: st.radius,
        shadows: if forced { Vec::new() } else { st.shadows.clone() },
        opacity: st.opacity,
        backdrop_blur: st.backdrop_blur,
        clip: st.clip,
        visible: st.visible,
        positioned: st.absolute || st.relative,
        z: st.z,
        translate: (
            st.translate.0.resolve(inh.font_size, inh.lh_px()).px().unwrap_or(0.0),
            st.translate.1.resolve(inh.font_size, inh.lh_px()).px().unwrap_or(0.0),
        ),
        translate_pct: (
            if let Len::Pct(p) = st.translate.0 { p } else { 0.0 },
            if let Len::Pct(p) = st.translate.1 { p } else { 0.0 },
        ),
        rotate: info.inline_rotate.unwrap_or(st.rotate),
        color: cur,
    }
}

impl Builder {
    fn taffy_style(&self, st: &Style, inh: &Inherit, parent_display: Display, info: Option<&ElInfo>) -> taffy::Style {
        let r = |l: Len| l.resolve(inh.font_size, inh.lh_px());
        let ro = |l: Option<Len>| l.map(r);
        let mut s = taffy::Style::default();
        let flexish = matches!(st.display, Display::Flex | Display::InlineFlex);
        let gridish = matches!(st.display, Display::Grid | Display::InlineGrid);
        if gridish {
            s.display = taffy::Display::Grid;
            if let Some(cols) = &st.grid_cols {
                s.grid_template_columns = cols.iter().map(|t| GridTemplateComponent::Single(track(t))).collect();
            }
            if let Some(rows) = &st.grid_rows {
                s.grid_template_rows = rows.iter().map(|t| GridTemplateComponent::Single(track(t))).collect();
            }
            s.align_items = map_align(st.align_items).unwrap_or(s.align_items);
            s.justify_items = map_align(st.justify_items).unwrap_or(s.justify_items);
        } else {
            s.display = taffy::Display::Flex;
            if flexish {
                s.flex_direction = match (st.flex_row, st.flex_reverse) {
                    (true, false) => FlexDirection::Row,
                    (true, true) => FlexDirection::RowReverse,
                    (false, false) => FlexDirection::Column,
                    (false, true) => FlexDirection::ColumnReverse,
                };
                s.flex_wrap = if st.wrap { FlexWrap::Wrap } else { FlexWrap::NoWrap };
                s.align_items = map_align(st.align_items).unwrap_or(s.align_items);
            } else {
                // Block flow modeled as a stretching column.
                s.flex_direction = FlexDirection::Column;
                s.align_items = AlignItems::STRETCH;
            }
        }
        s.justify_content = map_justify(st.justify).unwrap_or(s.justify_content);
        s.align_content = st.align_content.map(|a| match a {
            Align::Center => AlignContent::CENTER,
            Align::End => AlignContent::FLEX_END,
            Align::Between => AlignContent::SPACE_BETWEEN,
            Align::Start => AlignContent::FLEX_START,
            _ => AlignContent::STRETCH,
        }).unwrap_or(s.align_content);
        s.gap = taffy::Size { width: lp(r(st.gap.0)), height: lp(r(st.gap.1)) };
        s.padding = taffy::Rect { top: lp(r(st.padding[0])), right: lp(r(st.padding[1])), bottom: lp(r(st.padding[2])), left: lp(r(st.padding[3])) };
        if let Some(&ElInfo { gutter: (gl, gr), .. }) = info.filter(|i| i.gutter != (0.0, 0.0)) {
            let px = |l: Len| r(l).px().unwrap_or(0.0);
            s.padding.left = lp(Len::Px(px(st.padding[3]) + gl));
            s.padding.right = lp(Len::Px(px(st.padding[1]) + gr));
        }
        s.margin = taffy::Rect { top: lpa(r(st.margin[0])), right: lpa(r(st.margin[1])), bottom: lpa(r(st.margin[2])), left: lpa(r(st.margin[3])) };
        s.border = taffy::Rect {
            top: LengthPercentage::length(st.border[0]),
            right: LengthPercentage::length(st.border[1]),
            bottom: LengthPercentage::length(st.border[2]),
            left: LengthPercentage::length(st.border[3]),
        };
        let w = info.and_then(|i| i.inline_w).or(st.width);
        let h = info.and_then(|i| i.inline_h).or(st.height);
        s.size = taffy::Size { width: dim(ro(w)), height: dim(ro(h)) };
        s.min_size = taffy::Size { width: lpa_opt(ro(st.min_w)), height: lpa_opt(ro(st.min_h)) };
        s.max_size = taffy::Size { width: lpa_opt(ro(st.max_w)), height: lpa_opt(ro(st.max_h)) };
        s.aspect_ratio = st.aspect;
        s.flex_grow = st.grow;
        s.flex_shrink = st.shrink;
        if let Some(b) = st.basis {
            s.flex_basis = dim(Some(r(b)));
        }
        s.align_self = map_align(st.align_self);
        let parent_is_block = matches!(parent_display, Display::Block | Display::InlineBlock | Display::Inline);
        let fit = matches!(w, Some(Len::FitContent | Len::MaxContent | Len::MinContent));
        if s.align_self.is_none() && parent_is_block && (st.display.is_inline_level() || fit) {
            s.align_self = Some(AlignItems::FLEX_START);
        }
        // An explicit content width wins over stretching in a column or a grid cell, as in CSS.
        if fit && s.align_self.is_none() && !parent_is_block && self.cross_stretch.last().copied().unwrap_or(false) {
            if matches!(parent_display, Display::Grid | Display::InlineGrid) {
                s.justify_self = Some(AlignItems::START);
            } else {
                s.align_self = Some(AlignItems::FLEX_START);
            }
        }
        if st.clip {
            // A clipping box that doesn't scroll keeps its content height as its minimum, as Chromium sizes it in
            // practice (taffy would let grid and flex tracks squeeze it to nothing when space runs out).
            let y = if st.scroll_y { taffy::Overflow::Hidden } else { taffy::Overflow::Clip };
            s.overflow = taffy::Point { x: taffy::Overflow::Hidden, y };
        }
        if st.absolute {
            s.position = Position::Absolute;
            let left = info.and_then(|i| i.inline_left).or(st.inset[3]);
            let top = info.and_then(|i| i.inline_top).or(st.inset[0]);
            s.inset = taffy::Rect {
                top: top.map(|l| lpa(r(l))).unwrap_or(LengthPercentageAuto::auto()),
                right: st.inset[1].map(|l| lpa(r(l))).unwrap_or(LengthPercentageAuto::auto()),
                bottom: st.inset[2].map(|l| lpa(r(l))).unwrap_or(LengthPercentageAuto::auto()),
                left: left.map(|l| lpa(r(l))).unwrap_or(LengthPercentageAuto::auto()),
            };
        } else if st.relative {
            s.position = Position::Relative;
        }
        if let Some(span) = st.col_span {
            s.grid_column = if span == u16::MAX {
                taffy::Line { start: style_helpers::line(1), end: style_helpers::line(-1) }
            } else {
                style_helpers::span(span)
            };
        }
        if let Some(span) = st.row_span {
            s.grid_row = style_helpers::span(span);
        }
        s
    }

    fn para_leaf(&mut self, runs: Vec<Run>, inh: &Inherit, truncate: bool, extra: taffy::Style) -> Built {
        let idx = self.paras.len();
        self.paras.push(Para { runs, align: inh.align, nowrap: inh.nowrap || truncate, break_long: inh.break_long, truncate, line_height: inh.lh_px(), pieces: vec![] });
        let id = self.tree.new_leaf_with_context(extra, Leaf::Para(idx)).unwrap();
        Built { id: Some(id), payload: Payload::Para(idx), children: vec![] }
    }

    fn build(&mut self, n: &SNode, parent_display: Display) -> Vec<Built> {
        match n {
            SNode::Text { text, inh } => {
                let mut runs = Vec::new();
                collect_runs(&SNode::Text { text: text.clone(), inh: inh.clone() }, &mut runs);
                let mut st = taffy::Style::default();
                st.flex_shrink = 1.0;
                if matches!(parent_display, Display::Block | Display::InlineBlock | Display::Inline) {
                    st.align_self = None;
                }
                vec![self.para_leaf(runs, inh, false, st)]
            }
            SNode::Icon { name, weight, size, color, style, inh } => {
                let (w, h) = (size.0.resolve(inh.font_size, inh.lh_px()).px().unwrap_or(16.0), size.1.resolve(inh.font_size, inh.lh_px()).px().unwrap_or(16.0));
                let mut s = self.taffy_style(style, inh, parent_display, None);
                s.size = taffy::Size { width: Dimension::length(w), height: Dimension::length(h) };
                s.flex_shrink = 0.0;
                let id = self.tree.new_leaf_with_context(s, Leaf::Fixed(w, h)).unwrap();
                vec![Built { id: Some(id), payload: Payload::Icon(name.clone(), *weight, *color), children: vec![] }]
            }
            SNode::Vector { w, h, view_box, body, color, style, inh } => {
                let mut s = self.taffy_style(style, inh, parent_display, None);
                s.size = taffy::Size { width: Dimension::length(*w), height: Dimension::length(*h) };
                s.flex_shrink = 0.0;
                let id = self.tree.new_leaf_with_context(s, Leaf::Fixed(*w, *h)).unwrap();
                vec![Built { id: Some(id), payload: Payload::Vector(*view_box, body.clone(), *color), children: vec![] }]
            }
            SNode::El { el, style, inh, children } => {
                if style.display == Display::Contents {
                    let children = children.iter().flat_map(|c| self.build(c, parent_display)).collect();
                    // Cells remain direct grid items in Taffy. Keep the row in the output tree for its semantics.
                    if el.tag == "tr" {
                        let row = Style { visible: style.visible, ..Style::default() };
                        return vec![Built { id: None, payload: Payload::Box(Box::new(box_paint(el, &row, inh))), children }];
                    }
                    return children;
                }
                // A pure inline element (span with text) becomes one paragraph.
                if style.display == Display::Inline && !has_box_decoration(style) && children.iter().all(is_inline_content) {
                    let mut runs = Vec::new();
                    collect_runs(n, &mut runs);
                    if runs.is_empty() {
                        return vec![];
                    }
                    let ts = self.taffy_style(style, inh, parent_display, Some(el));
                    return vec![self.para_leaf(runs, inh, style.truncate, ts)];
                }
                let mut ts = self.taffy_style(style, inh, parent_display, Some(el));
                let block_flow = !matches!(style.display, Display::Flex | Display::InlineFlex | Display::Grid | Display::InlineGrid);
                self.cross_stretch.push(match style.display {
                    Display::Grid | Display::InlineGrid => true,
                    Display::Flex | Display::InlineFlex => !style.flex_row,
                    _ => false,
                });
                let mut kids: Vec<Built> = Vec::new();
                if block_flow {
                    // Group consecutive inline content into anonymous paragraphs.
                    let mut pending: Vec<&SNode> = Vec::new();
                    let flush = |b: &mut Builder, pending: &mut Vec<&SNode>, kids: &mut Vec<Built>| {
                        if pending.is_empty() {
                            return;
                        }
                        let mut runs = Vec::new();
                        for p in pending.iter() {
                            collect_runs(p, &mut runs);
                        }
                        pending.clear();
                        if runs.iter().all(|r| r.text.trim().is_empty()) {
                            return;
                        }
                        kids.push(b.para_leaf(runs, inh, style.truncate, taffy::Style::default()));
                    };
                    let has_non_inline = children.iter().any(|c| !is_inline_content(c));
                    if has_non_inline && children.iter().any(is_inline_content) && children.iter().all(|c| match c {
                        SNode::El { style, .. } => style.display.is_inline_level(),
                        _ => true,
                    }) {
                        // Mixed inline atoms (icons, inline-flex) and text on one line: lay out as a wrapping row.
                        ts.flex_direction = FlexDirection::Row;
                        ts.flex_wrap = if inh.nowrap { FlexWrap::NoWrap } else { FlexWrap::Wrap };
                        ts.align_items = AlignItems::CENTER;
                        for c in children {
                            kids.extend(self.build(c, Display::Flex));
                        }
                    } else {
                        for c in children {
                            if is_inline_content(c) {
                                pending.push(c);
                            } else {
                                flush(self, &mut pending, &mut kids);
                                kids.extend(self.build(c, style.display));
                            }
                        }
                        flush(self, &mut pending, &mut kids);
                    }
                } else {
                    for c in children {
                        if let SNode::Text { text, .. } = c {
                            if text.trim().is_empty() {
                                continue;
                            }
                        }
                        kids.extend(self.build(c, style.display));
                    }
                }
                if el.tag == "table" && style.grid_cols.is_none() {
                    let cols = count_table_cols(children).max(1);
                    // A cell with a fixed width fixes its column, as in CSS table layout.
                    let mut fixed = vec![None; cols as usize];
                    table_fixed_widths(children, &mut fixed);
                    // `table-fixed` shares what the fixed columns leave equally, whatever the content.
                    let fixed_layout = el.fixed_table;
                    ts.grid_template_columns = fixed
                        .iter()
                        .map(|w| GridTemplateComponent::Single(match w {
                            Some(px) => style_helpers::length(*px),
                            None if fixed_layout => style_helpers::minmax(style_helpers::length(0.0), style_helpers::fr(1.0)),
                            None => style_helpers::auto(),
                        }))
                        .collect();
                }
                if style.truncate {
                    if let Some(k) = kids.first() {
                        if let Payload::Para(i) = k.payload {
                            self.paras[i].truncate = true;
                            self.paras[i].nowrap = true;
                        }
                    }
                }
                self.cross_stretch.pop();
                let mut ids = Vec::new();
                layout_ids(&kids, &mut ids);
                let id = self.tree.new_with_children(ts, &ids).unwrap();
                vec![Built { id: Some(id), payload: Payload::Box(Box::new(box_paint(el, style, inh))), children: kids }]
            }
        }
    }
}

fn table_fixed_widths(children: &[SNode], out: &mut [Option<f32>]) {
    for c in children {
        if let SNode::El { el, children: kids, .. } = c {
            if el.tag == "tr" {
                let cells = kids.iter().filter(|k| matches!(k, SNode::El { el, .. } if el.tag == "td" || el.tag == "th"));
                for (i, cell) in cells.enumerate() {
                    if let (SNode::El { style, .. }, Some(slot)) = (cell, out.get_mut(i)) {
                        if let Some(Len::Px(w)) = style.width {
                            *slot = Some(slot.map_or(w, |o: f32| o.max(w)));
                        }
                    }
                }
            } else {
                table_fixed_widths(kids, out);
            }
        }
    }
}

fn count_table_cols(children: &[SNode]) -> u16 {
    let mut best = 0;
    for c in children {
        if let SNode::El { el, children: kids, .. } = c {
            if el.tag == "tr" {
                let n = kids.iter().filter(|k| matches!(k, SNode::El { el, .. } if el.tag == "td" || el.tag == "th")).count() as u16;
                best = best.max(n);
            } else {
                best = best.max(count_table_cols(kids));
            }
        }
    }
    best
}

fn measure_para(p: &Para, known: taffy::Size<Option<f32>>, avail: taffy::Size<AvailableSpace>) -> taffy::Size<f32> {
    let full: f32 = runs_width(&p.runs);
    let max_w = match (known.width, avail.width) {
        (Some(w), _) => Some(w),
        (None, AvailableSpace::Definite(w)) => Some(w),
        (None, AvailableSpace::MinContent) => Some(0.0),
        (None, AvailableSpace::MaxContent) => None,
    };
    if p.truncate {
        let w = known.width.unwrap_or(match avail.width {
            AvailableSpace::MinContent => 0.0,
            AvailableSpace::Definite(w) => full.min(w),
            AvailableSpace::MaxContent => full,
        });
        return taffy::Size { width: w, height: known.height.unwrap_or(p.line_height) };
    }
    if p.nowrap {
        return taffy::Size { width: known.width.unwrap_or(full), height: known.height.unwrap_or(p.line_height) };
    }
    // As in CSS, a word that may break still counts whole towards the smallest width.
    let break_long = p.break_long && (known.width.is_some() || avail.width != AvailableSpace::MinContent);
    let lines = break_lines(&p.runs, max_w, break_long);
    let w = lines.iter().map(|l| l.iter().map(|(_, _, w)| *w).sum::<f32>()).fold(0.0, f32::max);
    taffy::Size { width: known.width.unwrap_or(w.min(full)), height: known.height.unwrap_or(lines.len().max(1) as f32 * p.line_height) }
}

fn runs_width(runs: &[Run]) -> f32 {
    runs.iter().map(|r| text::measure(&r.text, &r.ts)).sum()
}

/// How many bytes of `word` fit in `max_w`: at least one character.
fn fitting(word: &str, ts: &TextStyle, max_w: f32) -> usize {
    let ends: Vec<usize> = word.char_indices().map(|(i, c)| i + c.len_utf8()).collect();
    let n = ends.partition_point(|&e| text::measure(&word[..e], ts) <= max_w);
    ends.get(n.saturating_sub(1)).copied().unwrap_or(word.len())
}

/// Break runs into lines; each line is a list of (run index, text, width). `break_long` also breaks inside a word that
/// is wider than a whole line.
fn break_lines(runs: &[Run], max_w: Option<f32>, break_long: bool) -> Vec<Vec<(usize, String, f32)>> {
    let mut lines: Vec<Vec<(usize, String, f32)>> = vec![vec![]];
    let mut line_w = 0.0f32;
    for (ri, r) in runs.iter().enumerate() {
        // Tokens keep their trailing space so widths add up.
        let mut tokens: Vec<String> = Vec::new();
        let mut cur = String::new();
        for ch in r.text.chars() {
            if ch == '\n' {
                tokens.push(std::mem::take(&mut cur));
                tokens.push("\n".into());
                continue;
            }
            // Chinese and Japanese break between characters; they write no spaces.
            if matches!(ch, '\u{3040}'..='\u{30ff}' | '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{3ffff}') && !cur.is_empty() {
                tokens.push(std::mem::take(&mut cur));
            }
            cur.push(ch);
            if ch == ' ' {
                tokens.push(std::mem::take(&mut cur));
            }
        }
        if !cur.is_empty() {
            tokens.push(cur);
        }
        for mut t in tokens {
            if t == "\n" {
                lines.push(vec![]);
                line_w = 0.0;
                continue;
            }
            let mut tw = text::measure(&t, &r.ts);
            let mut trimmed_w = text::measure(t.trim_end(), &r.ts);
            if let Some(m) = max_w.filter(|_| break_long) {
                while trimmed_w > m + 0.5 {
                    let at = fitting(t.trim_end(), &r.ts, m);
                    if at >= t.trim_end().len() {
                        break;
                    }
                    let rest = t.split_off(at);
                    if line_w > 0.0 {
                        lines.push(vec![]);
                    }
                    let w = text::measure(&t, &r.ts);
                    lines.last_mut().unwrap().push((ri, t, w));
                    lines.push(vec![]);
                    line_w = 0.0;
                    t = rest;
                    tw = text::measure(&t, &r.ts);
                    trimmed_w = text::measure(t.trim_end(), &r.ts);
                }
            }
            if let Some(m) = max_w {
                if line_w > 0.0 && line_w + trimmed_w > m + 0.5 {
                    lines.push(vec![]);
                    line_w = 0.0;
                }
            }
            let line = lines.last_mut().unwrap();
            match line.last_mut() {
                Some((i, s, w)) if *i == ri => {
                    s.push_str(&t);
                    *w += tw;
                }
                _ => line.push((ri, t, tw)),
            }
            line_w += tw;
        }
    }
    // Trim trailing spaces from each line's last piece.
    for l in lines.iter_mut() {
        if let Some((ri, s, w)) = l.last_mut() {
            let t = s.trim_end().to_string();
            if t.len() != s.len() {
                *w = text::measure(&t, &runs[*ri].ts);
                *s = t;
            }
        }
    }
    lines
}

fn place_para(p: &mut Para, rect: Rect, content_w: f32) {
    let mut pieces = Vec::new();
    let lines = if p.nowrap { break_lines(&p.runs, None, false) } else { break_lines(&p.runs, Some(content_w), p.break_long) };
    for (li, line) in lines.iter().enumerate() {
        let lw: f32 = line.iter().map(|(_, _, w)| *w).sum();
        let mut x = rect.x
            + match p.align {
                Some(Align::Center) => (content_w - lw) / 2.0,
                Some(Align::End) => content_w - lw,
                _ => 0.0,
            };
        let top = rect.y + li as f32 * p.line_height;
        for (ri, s, w) in line {
            let mut ts = p.runs[*ri].ts;
            ts.line_height = p.line_height;
            let baseline = top + text::baseline_in_line(&ts);
            let mut s = s.clone();
            let mut w = *w;
            if p.truncate && x + w > rect.x + content_w + 0.5 {
                s = text::ellipsize(&s, &ts, (rect.x + content_w - x).max(0.0));
                w = text::measure(&s, &ts);
            }
            pieces.push(Piece { x, baseline, text: s, run: *ri, width: w });
            x += w;
        }
    }
    p.pieces = pieces;
}

fn collect(b: &Builder, built: Built, ox: f32, oy: f32, paras: &mut Vec<Para>) -> Laid {
    let Some(id) = built.id else {
        let children: Vec<_> = built.children.into_iter().map(|c| collect(b, c, ox, oy, paras)).collect();
        let rect = children.iter().map(|c| c.rect).reduce(|a, b| {
            let x = a.x.min(b.x);
            let y = a.y.min(b.y);
            Rect { x, y, w: (a.x + a.w).max(b.x + b.w) - x, h: (a.y + a.h).max(b.y + b.h) - y }
        }).unwrap_or(Rect { x: ox, y: oy, ..Rect::default() });
        let Payload::Box(row) = built.payload else { unreachable!("only a box can have no layout node") };
        return Laid { rect, scroll: (0.0, 0.0), kind: Kind::Box(row), children };
    };
    let l = b.tree.layout(id).unwrap();
    let rect = Rect { x: ox + l.location.x, y: oy + l.location.y, w: l.size.width, h: l.size.height };
    let children = built.children.into_iter().map(|c| collect(b, c, rect.x, rect.y, paras)).collect();
    let kind = match built.payload {
        Payload::Box(bp) => Kind::Box(bp),
        Payload::Para(i) => {
            let mut p = paras[i].clone();
            let content = Rect {
                x: rect.x + l.padding.left + l.border.left,
                y: rect.y + l.padding.top + l.border.top,
                w: rect.w - l.padding.left - l.padding.right - l.border.left - l.border.right,
                h: rect.h,
            };
            place_para(&mut p, content, content.w);
            Kind::Para(p)
        }
        Payload::Icon(n, w, c) => Kind::Icon { name: n, weight: w, color: c },
        Payload::Vector(vb, body, c) => Kind::Vector { view_box: vb, body, color: c },
    };
    Laid { rect, scroll: (l.scroll_width(), l.scroll_height()), kind, children }
}

/// Lay out a node tree. Returns the root paint tree.
pub fn layout(node: &Node, opts: &Opts) -> Laid {
    let theme = Theme::get(opts.mode);
    tw::set_viewport(opts.viewport, opts.viewport_h);
    let root_inh = Inherit {
        color: theme.utility_color("text", "kumo-default").unwrap_or(Color::BLACK),
        font_size: opts.font_size,
        line_height: LineHeight::Ratio(1.5),
        weight: 400,
        mono: false,
        nowrap: false,
        break_long: false,
        align: None,
        tabular: false,
        underline: false,
        uppercase: false,
        group: States::NONE,
        vars: vec![],
        rules: vec![],
        fill: None,
        radius: [0.0; 4],
    };
    let styled = style_tree(node, &root_inh, theme, opts, true, true);
    let mut b = Builder { tree: TaffyTree::new(), paras: vec![], cross_stretch: vec![] };
    let Some(styled) = styled else {
        return Laid { rect: Rect::default(), scroll: (0.0, 0.0), kind: Kind::Para(Para { runs: vec![], align: None, nowrap: true, break_long: false, truncate: false, line_height: 0.0, pieces: vec![] }), children: vec![] };
    };
    // Wrap in a root container so the component sizes like it would inside a page.
    let mut built = b.build(&styled, Display::Block);
    let mut ids = Vec::new();
    layout_ids(&built, &mut ids);
    let root_style = taffy::Style {
        display: taffy::Display::Flex,
        flex_direction: FlexDirection::Column,
        position: Position::Relative,
        align_items: if opts.width.is_some() { AlignItems::STRETCH } else { AlignItems::FLEX_START },
        size: taffy::Size {
            width: opts.width.map(Dimension::length).unwrap_or(Dimension::auto()),
            height: opts.height.map(Dimension::length).unwrap_or(Dimension::auto()),
        },
        ..Default::default()
    };
    let root = b.tree.new_with_children(root_style, &ids).unwrap();
    let paras = std::mem::take(&mut b.paras);
    let avail = taffy::Size {
        width: opts.width.map(AvailableSpace::Definite).unwrap_or(AvailableSpace::MaxContent),
        height: opts.height.map(AvailableSpace::Definite).unwrap_or(AvailableSpace::MaxContent),
    };
    b.tree
        .compute_layout_with_measure(root, avail, |inputs, _id, ctx, style| {
            taffy::compute_leaf_layout(inputs, style, |_, _| 0.0, |known, avail| match ctx {
                Some(Leaf::Para(i)) => measure_para(&paras[*i], known, avail),
                Some(Leaf::Fixed(w, h)) => taffy::Size { width: known.width.unwrap_or(*w), height: known.height.unwrap_or(*h) },
                None => taffy::Size::ZERO,
            })
        })
        .unwrap();
    let mut paras = paras;
    let root_layout = *b.tree.layout(root).unwrap();
    let children: Vec<Laid> = built.drain(..).map(|c| collect(&b, c, 0.0, 0.0, &mut paras)).collect();
    Laid {
        rect: Rect { x: 0.0, y: 0.0, w: root_layout.size.width, h: root_layout.size.height },
        scroll: (root_layout.scroll_width(), root_layout.scroll_height()),
        kind: Kind::Box(Box::new(BoxPaint {
            tag: "root".into(),
            key: None,
            label: None,
            component: None,
            semantics: Vec::new(),
            states: States::NONE,
            bg: None,
            gradient: None,
            border: [0.0; 4],
            border_color: Color::TRANSPARENT,
            border_dashed: false,
            ring: 0.0,
            ring_color: Color::TRANSPARENT,
            ring_inset: false,
            outline: 0.0,
            outline_color: Color::TRANSPARENT,
            outline_offset: 0.0,
            radius: [0.0; 4],
            shadows: vec![],
            opacity: 1.0,
            backdrop_blur: 0.0,
            clip: false,
            visible: true,
            positioned: false,
            z: 0,
            translate: (0.0, 0.0),
            translate_pct: (0.0, 0.0),
            rotate: 0.0,
            color: root_inh.color,
        })),
        children,
    }
}
