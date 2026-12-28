//! What the Settings page promises: every setting has an info button that opens a popup and changes nothing, and
//! updates are looked for only when the person lets the app.

mod fixtures;
use fixtures::Harness;
use remote_server_view::{info, Msg, Page, Update};
use remote_ui::kumo::layout::{Kind, Laid};
use remote_ui::kumo::Mode;
use remote_ui::kumo_native::ui::{Button, Input, Key, KeyPress};

fn press(h: &mut Harness, key: Key) {
    h.ui.input(Input::Key(KeyPress { key, ctrl: false, shift: false, alt: false }));
    h.settle();
}

fn key(n: &Laid) -> Option<&str> {
    match &n.kind {
        Kind::Box(b) => b.key.as_deref(),
        _ => None,
    }
}

fn find<'a>(n: &'a Laid, want: &str) -> Option<&'a Laid> {
    if key(n) == Some(want) { Some(n) } else { n.children.iter().find_map(|c| find(c, want)) }
}

fn click(h: &mut Harness, want: &str) {
    let r = find(h.ui.laid().unwrap(), want).unwrap_or_else(|| panic!("no {want}")).rect;
    let (x, y) = (r.x + r.w / 2.0, r.y + r.h / 2.0);
    h.ui.input(Input::Move(x, y));
    h.ui.input(Input::Down(Button::Left, x, y));
    h.ui.input(Input::Up(Button::Left, x, y));
    h.settle();
}

/// Everything drawn in it.
fn words(n: &Laid, out: &mut String) {
    if let Kind::Para(p) = &n.kind {
        p.pieces.iter().for_each(|p| out.push_str(&p.text));
        out.push('\n');
    }
    n.children.iter().for_each(|c| words(c, out));
}

/// Settings with the advanced ones open, in a window that shows them all.
fn all(flags: &str) -> Harness {
    let mut h = Harness::new("settings", flags);
    h.send(Msg::Advanced);
    h.ui.resize((960.0, 4000.0), 1.0);
    h
}

fn focused(h: &mut Harness) -> String {
    let tree = h.ui.accessibility("Settings");
    tree.nodes.iter().find(|(id, _)| *id == tree.focus).and_then(|(_, n)| n.label().map(String::from)).unwrap_or_default()
}

/// The rows of the page: as wide as its column and tall enough for a control, with nothing as wide inside. The gap for
/// the heading of each section is lower.
fn rows<'a>(n: &'a Laid, out: &mut Vec<&'a Laid>) {
    let wide = |n: &Laid| n.rect.w >= 760.0 && n.rect.h >= 40.0;
    let before = out.len();
    n.children.iter().for_each(|c| rows(c, out));
    if out.len() == before && wide(n) && matches!(n.kind, Kind::Box(_)) {
        out.push(n);
    }
}

fn infos(n: &Laid, out: &mut Vec<String>) {
    out.extend(key(n).and_then(|k| k.strip_prefix("info-")).map(String::from));
    n.children.iter().for_each(|c| infos(c, out));
}

#[test]
fn every_setting_has_an_info_named_after_it() {
    let mut shown = std::collections::BTreeSet::new();
    for flags in ["", "custom+two"] {
        let mut h = all(flags);
        let tree = h.ui.accessibility("Settings");
        let mut found = vec![];
        rows(find(h.ui.laid().unwrap(), "main-settings").unwrap(), &mut found);
        let mut settings = 0;
        for row in found {
            let (mut text, mut keys) = (String::new(), vec![]);
            words(row, &mut text);
            infos(row, &mut keys);
            // The page's own heading, and the button for the advanced settings.
            if text.starts_with("Settings\n") || find(row, "advanced").is_some() {
                continue;
            }
            settings += 1;
            assert_eq!(keys.len(), 1, "{flags}: not one info button in {text:?}");
            let i = info::find(&keys[0]).unwrap();
            assert!(text.starts_with(i.name), "{flags}: {:?} is not how {text:?} starts", i.name);
            let name = format!("About {}", i.name);
            assert_eq!(tree.nodes.iter().filter(|(_, n)| n.label() == Some(name.as_str())).count(), 1, "{flags}: {name}");
            shown.insert(keys.remove(0));
        }
        assert!(settings >= 8, "{flags}: only {settings} rows were looked at");
    }
    let known: std::collections::BTreeSet<_> = info::INFO.iter().map(|i| i.key.to_string()).collect();
    assert_eq!(shown, known, "every text belongs to a setting");
    for i in info::INFO {
        let sentences = i.text.matches(['.', '!', '?']).count();
        assert!(i.text.ends_with('.') && (1..=4).contains(&sentences) && !i.text.contains(['\u{2014}', '\u{2013}', '\u{b7}']), "{}", i.text);
    }
}

#[test]
fn an_info_opens_over_the_page_and_changes_nothing() {
    let mut h = all("custom");
    let sent = h.server.calls.lock().unwrap().len();
    for i in info::INFO.iter().filter(|i| ["startup", "keep-days", "port", "data-folder"].contains(&i.key)) {
        let button = format!("info-{}", i.key);
        for close in ["escape", "close"] {
            click(&mut h, &button);
            assert_eq!(h.ui.app.info, Some(i.key));
            assert_eq!(focused(&mut h), "Close");
            let mut text = String::new();
            words(find(h.ui.laid().unwrap(), "info-dialog").unwrap(), &mut text);
            let plain = |s: &str| s.split_whitespace().collect::<String>();
            assert!(plain(&text).contains(&plain(i.name)) && plain(&text).contains(&plain(i.text)), "{text}");
            match close {
                "escape" => press(&mut h, Key::Escape),
                _ => press(&mut h, Key::Enter),
            }
            assert_eq!(h.ui.app.info, None, "{close}");
            assert_eq!(focused(&mut h), format!("About {}", i.name), "{close}: the focus goes back");
            assert!(h.ui.app.page == Page::Settings, "{close}: Settings stays open");
        }
    }
    assert_eq!(h.server.calls.lock().unwrap().len(), sent, "nothing was changed or asked");
}

#[test]
fn the_version_and_updates_are_in_settings_only() {
    let mut h = all("");
    let mut text = String::new();
    words(h.ui.laid().unwrap(), &mut text);
    assert_eq!(text.matches("Updates\n").count(), 1);
    assert!(text.contains("Version\n") && text.contains("Automatically check for updates\n") && !text.contains("channel"), "{text}");
}

#[test]
fn updates_are_looked_for_only_when_allowed_or_asked() {
    let count = |h: &Harness, cmd: &str| h.server.calls.lock().unwrap().iter().filter(|(c, _)| c == cmd).count();
    let mut h = Harness::new("overview", "update");
    assert_eq!(count(&h, "check_update"), 1, "at start");
    let mut text = String::new();
    words(h.ui.laid().unwrap(), &mut text);
    assert!(text.contains("Remote Server 0.2.0 is available"), "{text}");
    h.send(Msg::UpdateTick);
    assert_eq!((count(&h, "check_update"), count(&h, "install_update")), (1, 0), "then not before the next day, and nothing installs");

    h.send(Msg::AutoUpdate);
    let calls: Vec<_> = h.server.calls.lock().unwrap().iter().filter(|(c, _)| c == "set_auto_update").map(|(_, a)| a["on"].clone()).collect();
    assert_eq!(calls, [false]);
    h.send(Msg::CheckUpdate);
    assert_eq!(count(&h, "check_update"), 2, "asked for");

    // Not saved: back to what it was.
    *h.server.refuse.lock().unwrap() = Some("The disk is full.".into());
    h.send(Msg::AutoUpdate);
    assert!(!h.ui.app.auto_update);
}

#[test]
fn a_check_that_fails_keeps_the_version_found_before() {
    let mut h = Harness::new("settings", "update");
    let answer = |r: Result<serde_json::Value, String>| Msg::Reply(remote_server_view::Op::CheckUpdate, r);
    h.send(answer(Err("No connection.".into())));
    assert_eq!(h.ui.app.update, Update::Ready("0.2.0".into()));
    let mut h = Harness::new("settings", "");
    assert_eq!(h.ui.app.update, Update::Newest);
    h.send(answer(Err("No connection.".into())));
    let mut text = String::new();
    words(h.ui.laid().unwrap(), &mut text);
    assert!(text.contains("No connection.") && !text.contains("Up to date"), "{text}");
}

/// A port that can't be used is said beside the field, also when the advanced settings were closed again.
#[test]
fn a_wrong_port_opens_the_advanced_settings() {
    let mut h = Harness::new("settings", "");
    h.send(Msg::DraftPort("99999".into()));
    h.send(Msg::SaveSettings);
    let mut text = String::new();
    words(h.ui.laid().unwrap(), &mut text);
    if let Some(out) = std::env::var_os("REMOTE_PARITY_OUT") {
        h.png_at(560, 420);
        h.ui.scroll_to("main-settings", 5000.0);
        std::fs::write(std::path::Path::new(&out).join("settings-wrong-port.png"), h.png_at(560, 420)).unwrap();
    }
    assert!(h.ui.app.advanced && text.contains("Enter a port from 1 to 65535."), "{text}");
}


/// Both pages at each size and theme, to look at. Draws only when REMOTE_PARITY_OUT names a folder.
#[test]
fn settings_draws_to_look_at() {
    let Some(out) = std::env::var_os("REMOTE_PARITY_OUT").map(std::path::PathBuf::from) else { return };
    let out = out.join("settings");
    std::fs::create_dir_all(&out).unwrap();
    for (theme, mode) in [("dark", Mode::Dark), ("light", Mode::Light)] {
        for (size, w, h_) in [("small", 560, 420), ("normal", 960, 680), ("tall", 960, 1900), ("small-tall", 560, 2100)] {
            for state in ["closed", "advanced", "info"] {
                let mut h = Harness::new("settings", "custom+two");
                h.ui.set_mode(mode);
                if state != "closed" {
                    h.send(Msg::Advanced);
                }
                h.png_at(w, h_);
                if state == "advanced" && !size.contains("tall") {
                    h.ui.scroll_to("main-settings", 5000.0);
                }
                if state == "info" {
                    h.send(Msg::Info(Some("startup")));
                }
                std::fs::write(out.join(format!("{theme}-{size}-{state}.png")), h.png_at(w, h_)).unwrap();
            }
        }
    }
}
