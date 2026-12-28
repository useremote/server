//! Text measurement, line breaking and glyph outlines from bundled fonts
//! (Inter for Kumo's sans stack, JetBrains Mono for its mono stack).
//!
//! What those fonts lack (Chinese, Japanese, Korean, Arabic, Hebrew, emoji and so on) comes from the fonts
//! Windows installs, read the first time a character needs one. Such text is put in visual order and shaped.
//! The base direction is always left to right, like the interface around it, and explicit direction controls
//! are ignored: a name cannot reorder the words next to it.

use std::fmt::Write;
use std::sync::OnceLock;
use ttf_parser::{Face, GlyphId, OutlineBuilder};

static INTER_400: &[u8] = include_bytes!("../assets/fonts/Inter-Regular.ttf");
static INTER_500: &[u8] = include_bytes!("../assets/fonts/Inter-Medium.ttf");
static INTER_600: &[u8] = include_bytes!("../assets/fonts/Inter-SemiBold.ttf");
static MONO_400: &[u8] = include_bytes!("../assets/fonts/JetBrainsMono-Regular.ttf");

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum FontId {
    Sans400,
    Sans500,
    Sans600,
    Mono400,
}

static MONO_IS_SANS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Draw Kumo's monospace text in Inter too, for apps whose `--font-mono` is their sans face.
pub fn set_mono_is_sans(on: bool) {
    MONO_IS_SANS.store(on, std::sync::atomic::Ordering::Relaxed);
}

pub(crate) fn mono_is_sans() -> bool {
    MONO_IS_SANS.load(std::sync::atomic::Ordering::Relaxed)
}

impl FontId {
    pub fn pick(weight: u16, mono: bool) -> FontId {
        if mono {
            return FontId::Mono400;
        }
        match weight {
            0..=449 => FontId::Sans400,
            450..=549 => FontId::Sans500,
            _ => FontId::Sans600,
        }
    }
    fn bytes(self) -> &'static [u8] {
        match self {
            FontId::Sans400 => INTER_400,
            FontId::Sans500 => INTER_500,
            FontId::Sans600 => INTER_600,
            FontId::Mono400 => MONO_400,
        }
    }
    pub fn face(self) -> &'static Face<'static> {
        static F: [OnceLock<Face<'static>>; 4] = [OnceLock::new(), OnceLock::new(), OnceLock::new(), OnceLock::new()];
        let i = self as usize;
        F[i].get_or_init(|| Face::parse(self.bytes(), 0).expect("bundled font"))
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextStyle {
    pub size: f32,
    pub line_height: f32,
    pub font: FontId,
    pub tabular: bool,
}

fn glyph(face: &Face, c: char) -> GlyphId {
    face.glyph_index(c).or_else(|| face.glyph_index('?')).unwrap_or(GlyphId(0))
}

/// Pair kerning from GPOS (what browsers apply by default), cached per font and pair.
fn gpos_kern(face: &Face, a: GlyphId, b: GlyphId) -> Option<i16> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use ttf_parser::gpos::{PairAdjustment, PositioningSubtable};
    static CACHE: OnceLock<Mutex<HashMap<(usize, u16, u16), i16>>> = OnceLock::new();
    let id = face as *const Face as usize;
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(v) = cache.lock().unwrap().get(&(id, a.0, b.0)) {
        return Some(*v);
    }
    let gpos = face.tables().gpos?;
    let mut v = 0i16;
    'features: for f in gpos.features {
        if f.tag != ttf_parser::Tag::from_bytes(b"kern") {
            continue;
        }
        for li in f.lookup_indices {
            let Some(lookup) = gpos.lookups.get(li) else { continue };
            for i in 0..lookup.subtables.len() {
                let Some(PositioningSubtable::Pair(pair)) = lookup.subtables.get::<PositioningSubtable>(i) else { continue };
                let found = match pair {
                    PairAdjustment::Format1 { coverage, sets } => {
                        coverage.get(a).and_then(|i| sets.get(i)).and_then(|set| set.get(b)).map(|(r, _)| r.x_advance)
                    }
                    PairAdjustment::Format2 { coverage, classes, matrix } => {
                        if coverage.contains(a) { matrix.get((classes.0.get(a), classes.1.get(b))).map(|(r, _)| r.x_advance) } else { None }
                    }
                };
                if let Some(x) = found {
                    v = x;
                    break 'features;
                }
            }
        }
        break;
    }
    cache.lock().unwrap().insert((id, a.0, b.0), v);
    Some(v)
}

fn kern(face: &Face, a: GlyphId, b: GlyphId) -> i16 {
    if let Some(v) = gpos_kern(face, a, b) {
        return v;
    }
    if let Some(kern) = face.tables().kern {
        for st in kern.subtables {
            if st.horizontal {
                if let Some(v) = st.glyphs_kerning(a, b) {
                    return v;
                }
            }
        }
    }
    0
}

/// Advance width of a string in px.
pub fn measure(text: &str, ts: &TextStyle) -> f32 {
    glyphs(text, ts, 0.0, |_| {})
}

/// Greedy line breaking at spaces. Returns lines (without trailing spaces).
pub fn wrap(text: &str, ts: &TextStyle, max_width: Option<f32>) -> Vec<String> {
    let mut lines = Vec::new();
    for para in text.split('\n') {
        let Some(maxw) = max_width else {
            lines.push(para.to_string());
            continue;
        };
        let mut line = String::new();
        for word in para.split(' ') {
            let candidate = if line.is_empty() { word.to_string() } else { format!("{line} {word}") };
            if !line.is_empty() && measure(&candidate, ts) > maxw + 0.01 {
                lines.push(std::mem::take(&mut line));
                line = word.to_string();
            } else {
                line = candidate;
            }
        }
        lines.push(line);
    }
    lines
}

/// Truncate with an ellipsis to fit `max_width`.
/// Layout sizes are pixel-rounded, so text up to 1px wider than the box still fits
/// (browsers keep it too: the overflow is sub-pixel).
pub fn ellipsize(text: &str, ts: &TextStyle, max_width: f32) -> String {
    if measure(text, ts) <= max_width + 1.0 {
        return text.to_string();
    }
    let mut chars: Vec<char> = text.chars().collect();
    while !chars.is_empty() {
        chars.pop();
        let s: String = chars.iter().collect::<String>().trim_end().to_string() + "…";
        if measure(&s, ts) <= max_width {
            return s;
        }
    }
    "…".into()
}

/// Ascent and descent in px (positive numbers), from hhea metrics.
pub fn ascent_descent(ts: &TextStyle) -> (f32, f32) {
    let face = ts.font.face();
    let scale = ts.size / face.units_per_em() as f32;
    (face.ascender() as f32 * scale, -(face.descender() as f32) * scale)
}

/// Baseline offset from the top of a line box (CSS half-leading model).
pub fn baseline_in_line(ts: &TextStyle) -> f32 {
    let (a, d) = ascent_descent(ts);
    (ts.line_height - (a + d)) / 2.0 + a
}

struct PathBuilder<'a> {
    out: &'a mut String,
    scale: f32,
    x: f32,
    y: f32,
}

impl PathBuilder<'_> {
    fn p(&self, x: f32, y: f32) -> (f32, f32) {
        (self.x + x * self.scale, self.y - y * self.scale)
    }
}

fn num(out: &mut String, v: f32) {
    let r = (v * 100.0).round() / 100.0;
    if r == r.trunc() {
        let _ = write!(out, "{}", r as i64);
    } else {
        let _ = write!(out, "{r}");
    }
}

impl OutlineBuilder for PathBuilder<'_> {
    fn move_to(&mut self, x: f32, y: f32) {
        let (a, b) = self.p(x, y);
        self.out.push('M');
        num(self.out, a);
        self.out.push(' ');
        num(self.out, b);
    }
    fn line_to(&mut self, x: f32, y: f32) {
        let (a, b) = self.p(x, y);
        self.out.push('L');
        num(self.out, a);
        self.out.push(' ');
        num(self.out, b);
    }
    fn quad_to(&mut self, x1: f32, y1: f32, x: f32, y: f32) {
        let (a, b) = self.p(x1, y1);
        let (c, d) = self.p(x, y);
        self.out.push('Q');
        for (i, v) in [a, b, c, d].into_iter().enumerate() {
            if i > 0 {
                self.out.push(' ');
            }
            num(self.out, v);
        }
    }
    fn curve_to(&mut self, x1: f32, y1: f32, x2: f32, y2: f32, x: f32, y: f32) {
        let (a, b) = self.p(x1, y1);
        let (c, d) = self.p(x2, y2);
        let (e, f) = self.p(x, y);
        self.out.push('C');
        for (i, v) in [a, b, c, d, e, f].into_iter().enumerate() {
            if i > 0 {
                self.out.push(' ');
            }
            num(self.out, v);
        }
    }
    fn close(&mut self) {
        self.out.push('Z');
    }
}

/// SVG path data for `text` with its baseline starting at (x, y).
pub fn outline(text: &str, ts: &TextStyle, x: f32, y: f32) -> String {
    let mut out = String::new();
    glyphs(text, ts, x, |g| {
        let mut b = PathBuilder { out: &mut out, scale: g.scale, x: g.x, y: y - g.rise };
        let _ = g.face.outline_glyph(g.id, &mut b);
    });
    out
}

/// One glyph to draw: its font, its outline's scale to px, its pen position and how far above the baseline.
pub struct Glyph {
    pub face: &'static Face<'static>,
    pub id: GlyphId,
    pub scale: f32,
    pub x: f32,
    pub rise: f32,
}

/// Each glyph of `text` from left to right, starting at `x`: what [`outline`] draws. Returns the pen position
/// after the last one.
pub fn glyphs(text: &str, ts: &TextStyle, x: f32, mut each: impl FnMut(Glyph)) -> f32 {
    let face = ts.font.face();
    if text.chars().all(|c| !is_complex(c) && (c.is_ascii() || face.glyph_index(c).is_some())) {
        return simple(text.chars(), ts, x, &mut each);
    }
    // Direction controls take no part, neither in the order nor as glyphs.
    let text: String = text.chars().filter(|c| !is_direction_control(*c)).collect();
    let bidi = unicode_bidi::BidiInfo::new(&text, Some(unicode_bidi::Level::ltr()));
    let kana = text.chars().any(|c| matches!(c, '\u{3040}'..='\u{30ff}'));
    let mut pen = x;
    for para in &bidi.paragraphs {
        let (levels, runs) = bidi.visual_runs(para, para.range.clone());
        for run in runs {
            let rtl = levels[run.start].is_rtl();
            let mut parts = split_by_font(&text[run], face, kana);
            if rtl {
                parts.reverse();
            }
            for (font, part) in parts {
                pen = match font {
                    Some(font) => font.shape(part, rtl, ts.size, pen, &mut each),
                    None if rtl => simple(part.chars().rev().map(mirrored), ts, pen, &mut each),
                    None => simple(part.chars(), ts, pen, &mut each),
                };
            }
        }
    }
    pen
}

/// The bundled font's glyphs one character at a time, with pair kerning.
fn simple(chars: impl Iterator<Item = char>, ts: &TextStyle, x: f32, each: &mut impl FnMut(Glyph)) -> f32 {
    let face = ts.font.face();
    let scale = ts.size / face.units_per_em() as f32;
    let mut pen = x;
    let mut prev: Option<GlyphId> = None;
    let tab_adv = face.glyph_hor_advance(glyph(face, '0')).unwrap_or(0);
    for c in chars {
        if is_joiner(c) {
            continue;
        }
        let g = glyph(face, c);
        if let Some(p) = prev {
            pen += kern(face, p, g) as f32 * scale;
        }
        let adv = if ts.tabular && c.is_ascii_digit() { tab_adv } else { face.glyph_hor_advance(g).unwrap_or(0) };
        let mut xoff = 0.0;
        if ts.tabular && c.is_ascii_digit() {
            let own = face.glyph_hor_advance(g).unwrap_or(0);
            xoff = (tab_adv as f32 - own as f32) / 2.0 * scale;
        }
        each(Glyph { face, id: g, scale, x: pen + xoff, rise: 0.0 });
        pen += adv as f32 * scale;
        prev = Some(g);
    }
    pen
}

/// Brackets face the other way in right-to-left text. The shaper does this for its own runs.
fn mirrored(c: char) -> char {
    match c {
        '(' => ')',
        ')' => '(',
        '[' => ']',
        ']' => '[',
        '{' => '}',
        '}' => '{',
        '<' => '>',
        '>' => '<',
        _ => c,
    }
}

fn is_direction_control(c: char) -> bool {
    matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Invisible characters that shape their neighbors.
fn is_joiner(c: char) -> bool {
    matches!(c, '\u{200b}'..='\u{200d}' | '\u{2060}' | '\u{fe00}'..='\u{fe0f}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
}

/// Needs more than one glyph per character from left to right.
fn is_complex(c: char) -> bool {
    matches!(c, '\u{0300}'..='\u{036f}' | '\u{0590}'..='\u{08ff}' | '\u{fb1d}'..='\u{fdff}' | '\u{fe70}'..='\u{feff}' | '\u{10800}'..='\u{10fff}' | '\u{1e800}'..='\u{1efff}')
        || is_direction_control(c)
        || is_joiner(c)
}

/// Runs of characters that one font draws; `None` is the bundled font.
fn split_by_font<'a>(run: &'a str, primary: &Face, kana: bool) -> Vec<(Option<&'static Fallback>, &'a str)> {
    let mut parts: Vec<(Option<&'static Fallback>, usize)> = Vec::new();
    for (at, c) in run.char_indices() {
        // Marks, joiners and skin tones stay with the character they belong to.
        let follows = is_joiner(c) || matches!(c, '\u{1f3fb}'..='\u{1f3ff}' | '\u{0300}'..='\u{036f}');
        let last = parts.last().map(|p| p.0);
        let font = match last {
            Some(font) if follows || font.is_some_and(|f| f.has(c) && (c == ' ' || primary.glyph_index(c).is_none())) => font,
            _ if primary.glyph_index(c).is_some() => None,
            _ => fallback(c, kana),
        };
        if last.is_none_or(|l| l.map(|f| f as *const Fallback) != font.map(|f| f as *const Fallback)) {
            parts.push((font, at));
        }
    }
    let ends = parts.iter().skip(1).map(|p| p.1).chain([run.len()]).collect::<Vec<_>>();
    parts.into_iter().zip(ends).map(|((font, start), end)| (font, &run[start..end])).collect()
}

/// An installed Windows font.
struct Fallback {
    face: Face<'static>,
    font: harfrust::Font,
}

impl Fallback {
    fn load(file: &str) -> Option<Fallback> {
        let windows = std::env::var_os("SystemRoot")?;
        let data = std::fs::read(std::path::Path::new(&windows).join("Fonts").join(file)).ok()?;
        // Kept for the life of the process: the outlines borrow from it.
        let data: &'static [u8] = Vec::leak(data);
        let face = Face::parse(data, 0).ok()?;
        let font = harfrust::Font::new(data, 0)?;
        Some(Fallback { face, font })
    }

    fn has(&self, c: char) -> bool {
        self.face.glyph_index(c).is_some()
    }

    fn shape(&'static self, text: &str, rtl: bool, size: f32, x: f32, each: &mut impl FnMut(Glyph)) -> f32 {
        let mut buffer = harfrust::Buffer::new();
        buffer.push_str(text);
        buffer.set_direction(if rtl { harfrust::Direction::RightToLeft } else { harfrust::Direction::LeftToRight });
        buffer.guess_segment_properties();
        if harfrust::shape(&harfrust::ShaperFont::new(&self.font), &mut buffer, harfrust::ShapeOptions::new()).is_err() {
            return x;
        }
        let scale = size / self.face.units_per_em() as f32;
        let mut pen = x;
        for (info, at) in buffer.glyph_infos().iter().zip(buffer.glyph_positions()) {
            each(Glyph { face: &self.face, id: GlyphId(info.glyph_id as u16), scale, x: pen + at.x_offset as f32 * scale, rise: at.y_offset as f32 * scale });
            pen += at.x_advance as f32 * scale;
        }
        pen
    }
}

/// The installed fonts tried for missing characters, loaded on first use.
const FONT_FILES: [&str; 22] = [
    "segoeui.ttf", "msyh.ttc", "YuGothR.ttc", "malgun.ttf", "seguiemj.ttf", "seguisym.ttf", "Nirmala.ttc", "LeelawUI.ttf",
    "msjh.ttc", "msgothic.ttc", "simsun.ttc", "simsunb.ttf", "mingliub.ttc", "ebrima.ttf", "gadugi.ttf", "mmrtext.ttf",
    "himalaya.ttf", "monbaiti.ttf", "msyi.ttf", "phagspa.ttf", "tahoma.ttf", "arial.ttf",
];

/// The first installed font with `c`, trying the one made for its script before the rest.
fn fallback(c: char, kana: bool) -> Option<&'static Fallback> {
    static FONTS: [OnceLock<Option<Fallback>>; FONT_FILES.len()] = [const { OnceLock::new() }; FONT_FILES.len()];
    let at = |i: usize| FONTS[i].get_or_init(|| Fallback::load(FONT_FILES[i])).as_ref().filter(|f| f.has(c));
    let first: &[usize] = match c {
        '\u{0590}'..='\u{08ff}' | '\u{fb1d}'..='\u{fdff}' | '\u{fe70}'..='\u{feff}' => &[0],
        '\u{3040}'..='\u{30ff}' => &[2, 9],
        '\u{1100}'..='\u{11ff}' | '\u{3130}'..='\u{318f}' | '\u{ac00}'..='\u{d7af}' => &[3],
        // Japanese writes the shared ideographs its own way.
        '\u{2e80}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{ff00}'..='\u{ffef}' if kana => &[2, 1],
        '\u{2e80}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{ff00}'..='\u{ffef}' => &[1, 8, 2],
        '\u{2600}'..='\u{27bf}' | '\u{1f000}'..='\u{1faff}' => &[4, 5],
        '\u{0900}'..='\u{0dff}' => &[6],
        '\u{0e00}'..='\u{0eff}' | '\u{1780}'..='\u{17ff}' => &[7],
        '\u{20000}'..='\u{3ffff}' => &[11, 12],
        _ => &[],
    };
    first.iter().copied().chain(0..FONT_FILES.len()).find_map(at)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn measures_text() {
        let ts = TextStyle { size: 14.0, line_height: 21.0, font: FontId::Sans500, tabular: false };
        let w = measure("Deploy", &ts);
        assert!(w > 35.0 && w < 55.0, "{w}");
        assert!(!outline("Hi", &ts, 0.0, 14.0).is_empty());
        assert_eq!(wrap("one two three", &ts, Some(40.0)).len(), 3);
    }

    fn style() -> TextStyle {
        TextStyle { size: 14.0, line_height: 21.0, font: FontId::Sans400, tabular: false }
    }

    fn drawn(text: &str) -> Vec<(bool, u16, f32)> {
        let mut out = Vec::new();
        let primary = style().font.face() as *const Face;
        glyphs(text, &style(), 0.0, |g| out.push((std::ptr::eq(g.face, primary), g.id.0, g.x)));
        out
    }

    #[test]
    fn direction_controls_draw_nothing() {
        let plain = drawn("Ada wants to connect");
        assert_eq!(drawn("\u{202e}Ada\u{202c} wants to connect\u{200f}"), plain);
    }

    /// Needs the fonts every Windows installation has.
    #[cfg(windows)]
    #[test]
    fn names_in_other_scripts_have_glyphs() {
        let question = glyph(style().font.face(), '?').0;
        for name in ["\u{674e}\u{5c0f}\u{9f99}", "\u{5c71}\u{7530}\u{305f}\u{308d}\u{3046}", "\u{ae40}\u{bbfc}\u{c218}", "\u{645}\u{62d}\u{645}\u{62f}", "\u{5d3}\u{5d5}\u{5d3}", "\u{1f600}", "\u{920}\u{93e}\u{915}\u{941}\u{930}"] {
            let glyphs = drawn(name);
            assert!(!glyphs.is_empty(), "{name}");
            assert!(glyphs.iter().all(|g| !g.0 && g.1 != 0 || g.1 != question && g.0), "{name}: {glyphs:?}");
            assert!(measure(name, &style()) > 8.0, "{name}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn right_to_left_names_are_ordered_and_joined() {
        // Hebrew dalet, vav, gimel: the first letter is drawn rightmost.
        let logical: Vec<u16> = ["\u{5d3}", "\u{5d5}", "\u{5d2}"].iter().map(|c| drawn(c)[0].1).collect();
        let visual: Vec<u16> = drawn("\u{5d3}\u{5d5}\u{5d2}").iter().map(|g| g.1).collect();
        assert_eq!(visual, logical.iter().rev().copied().collect::<Vec<_>>());
        // Arabic letters take joined forms, unlike the same letters on their own.
        let alone: Vec<u16> = ["\u{628}", "\u{628}", "\u{628}"].iter().map(|c| drawn(c)[0].1).collect();
        let joined: Vec<u16> = drawn("\u{628}\u{628}\u{628}").iter().map(|g| g.1).collect();
        assert_eq!(joined.len(), 3);
        assert_ne!(joined, alone);
        // Inside an English sentence the sentence stays left to right.
        let sentence = drawn("Ada \u{5d3}\u{5d5}\u{5d2} asks");
        assert_eq!(sentence[0].1, drawn("A")[0].1);
        assert_eq!(sentence.last().unwrap().1, drawn("s")[0].1);
        assert!(sentence.windows(2).all(|w| w[0].2 <= w[1].2), "left to right pen positions");
    }
}
