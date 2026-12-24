use remote_ui::kumo::layout::{Kind, Laid};
use remote_ui::kumo::prelude::*;
use remote_ui::kumo::Theme;
use remote_ui::kumo_native::tiny_skia::Pixmap;
use remote_ui::kumo_native::ui::{keyed, App, Button as MouseButton, Ctl, Cx, Input, Ui};
use remote_ui::{dialog, title_bar, DialogSize, TitleMsgs};

struct Chrome {
    badge: Option<&'static str>,
    name: String,
    open: bool,
}

#[derive(Clone)]
enum Msg {
    Noop,
    Dismiss,
    Name(String),
}

impl App for Chrome {
    type Msg = Msg;

    fn view(&self, cx: &mut Cx<Msg>) -> Node {
        let title = title_bar(cx, "Remote Connect", self.badge, false, "Close", TitleMsgs { minimize: Msg::Noop, maximize: Msg::Noop, close: Msg::Noop });
        let mut root = div()
            .class("relative flex h-full flex-col bg-black")
            .child(title)
            .child(div().class("w-24 flex-1 bg-white"));
        if self.open {
            cx.on_input("name", &self.name, Msg::Name);
            root = root.child(dialog(cx, "edit", DialogSize::Lg, "p-6", Some(Msg::Dismiss), vec![
                keyed("name", el("input").class("h-9 w-full bg-black text-white").attr("value", self.name.clone())),
            ]));
        }
        root.into()
    }

    fn update(&mut self, msg: Msg, _: &mut Ctl<Msg>) {
        match msg {
            Msg::Noop => {}
            Msg::Dismiss => self.open = false,
            Msg::Name(name) => self.name = name,
        }
    }
}

fn window(badge: Option<&'static str>, open: bool, width: f32) -> Ui<Chrome> {
    remote_ui::init();
    let mut ui = Ui::new(Chrome { badge, name: "Study computer".into(), open }, Mode::Dark, (width, 400.0), 1.0);
    ui.set_reduced_motion(true);
    ui.set_keyboard_mode(false);
    ui
}

fn find<'a>(l: &'a Laid, key: &str) -> Option<&'a Laid> {
    if matches!(&l.kind, Kind::Box(b) if b.key.as_deref() == Some(key)) {
        return Some(l);
    }
    l.children.iter().find_map(|c| find(c, key))
}

#[test]
fn the_title_bar_divider_requires_a_badge() {
    for badge in [None, Some("Paired")] {
        let mut ui = window(badge, false, 960.0);
        let title = find(ui.laid().unwrap(), "titlebar").unwrap();
        let divider = title.children.iter().any(|node| node.rect.w == 1.0 && node.rect.h == 16.0);
        assert_eq!(divider, badge.is_some());
    }
}

#[test]
fn the_dialog_selection_and_pointer_share_the_painted_position() {
    for width in [500.0, 960.0] {
        let mut ui = window(None, true, width);
        let mut png = Pixmap::new(width as u32, 400).unwrap();
        ui.render(&mut png);
        let laid = ui.laid().unwrap();
        let popup = find(laid, "edit").unwrap().rect;
        let input = find(laid, "name").unwrap().rect;
        assert!((popup.x + popup.w / 2.0 - width / 2.0).abs() <= 0.5);
        let y = (input.y + input.h / 2.0) as u32;
        let selected = |x| {
            let pixel = png.pixel(x, y).unwrap();
            pixel.blue() > pixel.red().saturating_add(30)
        };
        let x = input.x as u32;
        assert!((x + 2..x + 40).any(selected), "selection starts over the first part of the name");
        assert!(!(x + 240..x + 280).any(selected), "selection does not extend into the empty field");
        let (x, y) = (input.x + 1.0, y as f32);
        ui.input(Input::Down(MouseButton::Left, x, y));
        ui.input(Input::Up(MouseButton::Left, x, y));
        ui.input(Input::Text("A".into()));
        assert_eq!(ui.app.name, "AStudy computer");
    }
}

#[test]
fn the_dialog_backdrop_dims_without_blurring_the_edge_under_it() {
    let mut ui = window(None, true, 960.0);
    let mut png = Pixmap::new(960, 400).unwrap();
    ui.render(&mut png);
    let recessed = Theme::get(Mode::Dark).utility_color("bg", "kumo-recessed").unwrap();
    for (x, underneath) in [(94, 255.0_f32), (97, 0.0_f32)] {
        let pixel = png.pixel(x, 250).unwrap();
        let expected = (0.8 * recessed.r * 255.0 + 0.2 * underneath).round() as u8;
        assert!(pixel.red().abs_diff(expected) <= 1, "wrong overlay near the background edge at x={x}");
    }
}
