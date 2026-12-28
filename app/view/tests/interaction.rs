mod fixtures;
use fixtures::Harness;
use remote_server_view::{Msg, Page, Update};
use remote_ui::kumo::layout::{Kind, Laid};
use remote_ui::kumo_native::ui::{Button, Effect, Input, Key, KeyPress};
use remote_ui::Appearance;

fn press(h: &mut Harness, key: Key) {
    h.ui.input(Input::Key(KeyPress { key, ctrl: false, shift: false, alt: false }));
}

fn center(node: &Laid, key: &str) -> Option<(f32, f32)> {
    if matches!(&node.kind, Kind::Box(b) if b.key.as_deref() == Some(key)) {
        let r = node.rect;
        return Some((r.x + r.w / 2.0, r.y + r.h / 2.0));
    }
    node.children.iter().find_map(|child| center(child, key))
}

fn click_backup_control(h: &mut Harness, key: &str) {
    let (x, y) = center(h.ui.laid().unwrap(), key).unwrap_or_else(|| panic!("Missing {key}"));
    h.ui.input(Input::Move(x, y));
    h.ui.input(Input::Down(Button::Left, x, y));
    h.ui.input(Input::Up(Button::Left, x, y));
}

#[test]
fn backups_reopens_with_the_saved_retention() {
    for (flags, keep, days) in [("", "14", "14"), ("custom", "custom", "21")] {
        let mut h = Harness::new("settings", flags);
        h.send(Msg::Keep("custom"));
        h.send(Msg::CustomInput("invalid".into()));
        h.send(Msg::CustomBlur);
        h.send(Msg::Go(Page::Overview));
        h.send(Msg::Back);
        assert_eq!(h.ui.app.bk.keep, keep);
        assert_eq!(h.ui.app.bk.custom, days);
        assert!(h.ui.app.bk.custom_error.is_empty());
    }
}

#[test]
fn custom_enter_then_blur_saves_only_once() {
    let mut h = Harness::new("settings", "custom");
    h.send(Msg::CustomInput("22".into()));
    h.send(Msg::Keep("custom"));
    press(&mut h, Key::Tab); // what it does
    press(&mut h, Key::Tab); // custom days
    press(&mut h, Key::Enter);
    assert_eq!(h.queue.borrow().len(), 1);
    press(&mut h, Key::Tab); // blur before the save reply
    assert_eq!(h.queue.borrow().len(), 1);
    h.settle();
    h.ui.send(Msg::CustomInput("23".into()));
    h.ui.send(Msg::CustomBlur);
    assert_eq!(h.queue.borrow().len(), 1);
}

#[test]
fn the_backup_schedule_validates_before_it_writes_custom_settings() {
    let mut h = Harness::new("backups", "");
    h.png_at(560, 420);
    click_backup_control(&mut h, "backup-schedule-edit");
    assert!(h.ui.app.bk.schedule_open);
    press(&mut h, Key::Escape);
    assert!(!h.ui.app.bk.schedule_open);
    h.send(Msg::BackupScheduleEdit(true));
    h.send(Msg::BackupPreset("custom"));
    h.send(Msg::BackupEvery("0".into()));
    h.send(Msg::BackupScheduleSave);
    assert!(!h.ui.app.bk.schedule.interval_error.is_empty());
    h.send(Msg::BackupEvery("2".into()));
    h.send(Msg::BackupUnit("weeks"));
    h.send(Msg::BackupTime("04:90".into()));
    h.send(Msg::BackupScheduleSave);
    assert!(!h.ui.app.bk.schedule.time_error.is_empty());
    h.send(Msg::BackupTime("04:25".into()));
    h.send(Msg::BackupScheduleSave);
    let calls = h.server.calls.lock().unwrap();
    let writes: Vec<_> = calls.iter().filter(|(_, a)| a["args"][1] == "set").map(|(_, a)| &a["args"]).collect();
    assert_eq!(writes, [&serde_json::json!(["config", "set", "backups.every", "2", "backups.unit", "weeks", "backups.hour", "4", "backups.minute", "25"])]);
}

#[test]
fn backup_delete_waits_for_confirmation_and_refresh_has_a_busy_state() {
    let mut h = Harness::new("backups", "");
    let id = h.ui.app.backups[0].id.clone();
    h.png_at(560, 420);
    click_backup_control(&mut h, "backups-refresh");
    assert!(h.ui.app.bk.refreshing);
    h.settle();
    assert!(!h.ui.app.bk.refreshing);
    click_backup_control(&mut h, &format!("delete-{id}"));
    assert!(h.ui.app.bk.delete_ask.is_some());
    press(&mut h, Key::Escape);
    h.send(Msg::BackupDeleteConfirm);
    assert!(!h.server.calls.lock().unwrap().iter().any(|(_, a)| a["args"][1] == "delete"));
    click_backup_control(&mut h, &format!("delete-{id}"));
    click_backup_control(&mut h, "delete-backup-dialog-ok");
    h.settle();
    assert!(h.server.calls.lock().unwrap().iter().any(|(_, a)| a["args"] == serde_json::json!(["backup", "delete", id, "--yes"])));
}

#[test]
fn successful_save_resets_a_draft_even_if_config_is_unchanged() {
    let mut h = Harness::new("settings", "");
    h.send(Msg::DraftPort(" 5173 ".into()));
    assert!(h.ui.app.dirty());
    h.send(Msg::SaveSettings);
    assert!(!h.ui.app.dirty());
    assert_eq!(h.ui.app.st.draft.port, "5173");
}

#[test]
fn start_with_windows_applies_at_once() {
    let mut h = Harness::new("settings", "");
    h.send(Msg::SignIn);
    let calls = h.server.calls.lock().unwrap();
    let sent = calls.iter().find(|(_, a)| a["args"][1] == "set").expect("a config set");
    assert_eq!(sent.1["args"], serde_json::json!(["config", "set", "startup.atSignIn", "false", "startup.minimized", "true", "startup.keepRunningWhenClosed", "true"]));
    assert!(!h.ui.app.dirty(), "nothing left to save");
}

#[test]
fn the_report_is_shown_before_it_is_copied() {
    let mut h = Harness::new("help", "");
    h.send(Msg::CopyReport);
    assert!(h.ui.app.report.as_deref().is_some_and(|r| r.starts_with("# Remote Server report")));
    h.send(Msg::ReportCopy);
    assert!(h.ui.app.report.is_none());
    assert_eq!(h.ui.app.toasts.last().unwrap().title, "Report copied");
}

#[test]
fn unrelated_messages_do_not_rearm_toast_timers() {
    let mut h = Harness::new("overview", "");
    h.send(Msg::Reply(remote_server_view::Op::ExportBackup, Ok(serde_json::json!(true))));
    let wake = h.ui.next_wake();
    // Make a duplicate timer observable before the existing polling timers.
    h.ui.app.toasts.last_mut().unwrap().until = Some(std::time::Instant::now());
    h.send(Msg::None);
    assert_eq!(h.ui.next_wake(), wake);
}

#[test]
fn truncated_values_are_hover_targets_at_both_window_sizes() {
    {
        let (page, key) = ("settings", "status-Data folder");
        for (width, height) in [(960.0, 680.0), (560.0, 420.0)] {
            let mut h = Harness::new(page, "");
            h.send(Msg::Advanced);
            h.ui.resize((width, height), 1.0);
            h.ui.scroll_to("main-settings", 5000.0);
            let (x, y) = center(h.ui.laid().unwrap(), key).unwrap_or_else(|| panic!("Missing {key}"));
            let poll = h.ui.next_wake().unwrap();
            h.ui.input(Input::Move(x, y));
            assert!(h.ui.next_wake().unwrap() < poll, "No tooltip timer on {key} at {width} ({x}, {y})");
        }
    }
}

#[test]
fn an_update_is_checked_then_confirmed_before_installing() {
    let mut h = Harness::new("settings", "update");
    h.send(Msg::CheckUpdate);
    assert_eq!(h.ui.app.update, Update::Ready("0.2.0".into()));
    h.send(Msg::InstallAsk);
    assert!(h.ui.app.install_open);
    let installs = |h: &Harness| h.server.calls.lock().unwrap().iter().filter(|(c, _)| c == "install_update").count();
    assert_eq!(installs(&h), 0, "nothing installs before it is confirmed");
    h.send(Msg::InstallConfirm);
    assert_eq!(installs(&h), 1);
}

#[test]
fn a_domain_is_connected_only_after_it_reached_the_server() {
    let used = || Msg::DomainUse("https://remote.example.com".into());
    let mut h = Harness::new("overview", "local+found+refused");
    let offered: Vec<&str> = h.ui.app.other_links().iter().map(|l| l.origin.as_str()).collect();
    assert_eq!(offered, ["https://remote.example.com", "https://old.example.com"], "what a tunnel names comes first");
    let connects = |h: &Harness| h.server.calls.lock().unwrap().iter().filter(|(_, a)| a["args"][1] == "connect").count();
    assert_eq!(connects(&h), 0, "a link that was found is only offered");
    h.send(used());
    assert!(h.ui.app.domain.error.contains("not this Remote Server"), "{}", h.ui.app.domain.error);
    assert!(!h.ui.app.domain.busy);

    // A sign-in page in front: the address to open shows at once, while the server waits for it.
    let mut h = Harness::new("overview", "local+found+guarded");
    h.ui.send(used());
    let answer = h.queue.borrow_mut().remove(0);
    h.ui.send(answer);
    assert_eq!(h.ui.app.domain.sign_in.as_ref().map(|s| s.0.as_str()), Some("Cloudflare Access"));
    assert!(h.ui.app.domain.busy);
    if let Some(out) = std::env::var_os("REMOTE_PARITY_OUT") {
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(std::path::Path::new(&out).join("address-sign-in.png"), h.png()).unwrap();
    }
    h.settle();
    assert!(!h.ui.app.domain.busy && h.ui.app.domain.sign_in.is_none() && h.ui.app.domain.error.is_empty());
}

#[test]
fn setup_asks_nothing_and_runs_on_this_computer() {
    let mut h = Harness::new("overview", "setup");
    h.send(Msg::SetupGo);
    let calls = h.server.calls.lock().unwrap();
    let sent = calls.iter().find(|(_, a)| a["args"][0] == "setup").expect("a setup");
    assert_eq!(sent.1["args"], serde_json::json!(["setup", "--mode", "local", "--start", "--at-sign-in", "on"]));
}

fn effects(h: &mut Harness) -> Vec<Effect> {
    h.ui.take_effects().into_iter().filter(|e| matches!(e, Effect::Appearance(_) | Effect::Show)).collect()
}

/// The commands sent that start with `first`.
fn sent(h: &Harness, first: &str) -> usize {
    h.server.calls.lock().unwrap().iter().filter(|(_, a)| a["args"][0] == first).count()
}

#[test]
fn the_appearance_applies_at_once_and_is_saved_by_the_app() {
    let saves = |h: &Harness| -> Vec<String> {
        h.server.calls.lock().unwrap().iter().filter(|(c, _)| c == "set_appearance").map(|(_, a)| a["appearance"].as_str().unwrap().to_string()).collect()
    };
    let mut h = Harness::new("settings", "");
    assert_eq!(h.ui.app.appearance, Appearance::System);
    h.ui.send(Msg::Appearance(Appearance::Light));
    assert_eq!(effects(&mut h), [Effect::Appearance(Appearance::Light)], "before it is saved");
    // Changed again while the first is being saved: the last one wins.
    h.ui.send(Msg::Appearance(Appearance::System));
    h.ui.send(Msg::Appearance(Appearance::Dark));
    h.settle();
    assert_eq!(saves(&h), ["light", "dark"]);
    assert_eq!(h.ui.app.appearance, Appearance::Dark);
    assert_eq!(sent(&h, "config"), 1, "read once; the server's settings aren't changed");
    // Refused: back to the saved one.
    effects(&mut h);
    *h.server.refuse.lock().unwrap() = Some("The disk is full.".into());
    h.send(Msg::Appearance(Appearance::Light));
    assert_eq!(effects(&mut h), [Effect::Appearance(Appearance::Light), Effect::Appearance(Appearance::Dark)]);
    assert_eq!(h.ui.app.toasts.last().unwrap().title, "The appearance wasn't saved");
}

#[test]
fn the_tray_starts_and_stops_as_the_button_does() {
    // The window last saw it running with people connected. The menu knows better.
    let mut h = Harness::new("overview", "");
    h.ui.set_visible(false);
    h.send(Msg::TrayPower(true));
    assert_eq!((sent(&h, "start"), sent(&h, "stop")), (1, 0));
    h.ui.send(Msg::TrayPower(false));
    assert!(h.ui.app.busy() && !h.ui.app.stop_open);
    h.ui.send(Msg::TrayPower(false));
    h.settle();
    assert_eq!((sent(&h, "start"), sent(&h, "stop")), (1, 1), "once, without a dialog in a hidden window");
    assert_eq!(effects(&mut h), [], "it stays hidden");

    *h.server.refuse.lock().unwrap() = Some("Port 5173 is in use.".into());
    h.send(Msg::TrayPower(true));
    assert_eq!(effects(&mut h), [Effect::Show], "the window says why it failed");
    assert_eq!(h.ui.app.toasts.last().unwrap().title, "The server didn't start");
}

#[test]
fn starting_from_the_tray_before_setup_opens_the_window() {
    let mut h = Harness::new("overview", "setup");
    h.ui.set_visible(false);
    h.send(Msg::TrayPower(true));
    assert_eq!(sent(&h, "start") + sent(&h, "setup"), 0);
    assert_eq!(effects(&mut h), [Effect::Show]);
}

#[test]
fn the_whole_dashboard_address_shows_in_the_smallest_window() {
    use remote_ui::kumo::layout::{Kind, Laid};

    /// Everything drawn, joined, and how far right it goes.
    fn drawn(node: &Laid, text: &mut String, right: &mut f32) {
        if let Kind::Para(p) = &node.kind {
            for piece in &p.pieces {
                text.push_str(&piece.text);
                *right = right.max(piece.x + piece.width);
            }
        }
        node.children.iter().for_each(|c| drawn(c, text, right));
    }

    for (flags, address) in [("", "https://192.168.1.20:5173"), ("long", "https://living-room-pc-basement.tail1234ab.ts.net")] {
        let mut h = Harness::new("overview", flags);
        h.ui.resize((560.0, 420.0), 1.0);
        let (mut text, mut right) = (String::new(), 0.0);
        drawn(h.ui.laid().unwrap(), &mut text, &mut right);
        assert!(text.contains(address), "{address} is cut: {text}");
        assert!(right <= 560.0 - 32.0, "{address} runs out of the card: {right}");
    }
}
