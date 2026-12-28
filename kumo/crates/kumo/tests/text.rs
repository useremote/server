//! Long words and the two monospace classes, in what the layout places.

use kumo::layout::{layout, Kind, Laid, Para};
use kumo::node::{div, Node};
use kumo::text::{set_mono_is_sans, FontId};
use kumo::Opts;

fn para(class: &str, text: &str) -> Para {
    fn find(l: &Laid) -> Option<&Para> {
        match &l.kind {
            Kind::Para(p) if !p.runs.is_empty() => Some(p),
            _ => l.children.iter().find_map(find),
        }
    }
    let node: Node = div().class("w-[200px]").child(div().class(class).text(text)).into();
    find(&layout(&node, &Opts { width: Some(200.0), ..Default::default() })).expect("a paragraph").clone()
}

fn lines(p: &Para) -> Vec<String> {
    let mut out: Vec<(f32, String)> = vec![];
    for piece in &p.pieces {
        match out.last_mut() {
            Some((y, s)) if *y == piece.baseline => s.push_str(&piece.text),
            _ => out.push((piece.baseline, piece.text.clone())),
        }
    }
    out.into_iter().map(|l| l.1).collect()
}

#[test]
fn a_long_word_breaks_only_where_the_class_says_so() {
    let word = "a".repeat(200);
    let text = format!("before {word} after");
    let broken = para("break-words", &text);
    assert!(broken.pieces.iter().all(|p| p.x + p.width <= 200.5), "{:?}", broken.pieces);
    let l = lines(&broken);
    // The word starts on its own line and loses nothing.
    assert_eq!(l[0], "before");
    assert_eq!(l.concat().replace(' ', ""), text.replace(' ', ""));
    let whole = lines(&para("", &text));
    assert!(whole.contains(&word), "{whole:?}");
    // Ordinary words still break at the spaces only.
    let plain = "The server answers on this computer and on the network";
    assert_eq!(lines(&para("break-words", plain)), lines(&para("", plain)));
}

#[test]
fn a_terminal_font_stays_monospace_where_mono_is_sans() {
    let font = |class: &str| para(class, "netstat").runs[0].ts.font;
    assert_eq!((font("font-mono"), font("font-terminal")), (FontId::Mono400, FontId::Mono400));
    set_mono_is_sans(true);
    assert_eq!((font("font-mono"), font("font-terminal")), (FontId::Sans400, FontId::Mono400));
    set_mono_is_sans(false);
}
