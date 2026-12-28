mod fixtures;
use fixtures::{find, words, Harness};
use remote_server_view::{Msg, Op, Page, Power, Update};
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
        let mut h = Harness::new("backups", flags);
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
    let mut h = Harness::new("backups", "custom");
    h.send(Msg::CustomInput("22".into()));
    h.send(Msg::Keep("custom"));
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
fn backup_delete_waits_for_confirmation() {
    let mut h = Harness::new("backups", "");
    let id = h.ui.app.backups[0].id.clone();
    h.png_at(560, 420);
    h.ui.scroll_to("main-backups", 5000.0);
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

/// Opening the page reads the list again, and so does a minute on it. Other pages leave it alone.
#[test]
fn backups_are_read_when_they_are_looked_at() {
    let reads = |h: &Harness| h.server.calls.lock().unwrap().iter().filter(|(_, a)| a["args"] == serde_json::json!(["backup", "list"])).count();
    let mut h = Harness::new("overview", "");
    assert_eq!(reads(&h), 1, "Home says when the last one was made");
    (0..20).for_each(|_| h.send(Msg::Tick));
    assert_eq!(reads(&h), 1);
    h.send(Msg::Go(Page::Backups));
    assert_eq!(reads(&h), 2);
    (0..20).for_each(|_| h.send(Msg::Tick));
    assert_eq!(reads(&h), 3);
}

#[test]
fn a_backup_file_is_chosen_before_the_question() {
    let sent = |h: &Harness| -> Vec<String> { h.server.calls.lock().unwrap().iter().filter(|(c, _)| c.ends_with("_backup_file")).map(|(c, _)| c.clone()).collect() };
    let mut h = Harness::new("backups", "");
    h.png();
    click_backup_control(&mut h, "restore-file");
    h.settle();
    assert_eq!(sent(&h), ["pick_backup_file"]);
    h.png();
    let mut text = String::new();
    words(find(h.ui.laid().unwrap(), "restore-dialog").unwrap(), &mut text);
    assert!(text.split_whitespace().collect::<String>().contains("remote-20261216-141530-manual.rsbak"), "{text}");
    h.send(Msg::RestoreConfirm);
    assert_eq!(sent(&h), ["pick_backup_file", "restore_backup_file"]);

    // Cancel in Windows' dialog: nothing is asked.
    let mut h = Harness::new("backups", "cancelled");
    h.send(Msg::RestoreFile);
    assert!(h.ui.app.bk.restoring.is_none());
}

#[test]
fn a_new_port_restarts_by_itself_or_asks_who_is_connected() {
    let changed = |flags: &str| {
        let mut h = Harness::new("settings", flags);
        h.send(Msg::Advanced);
        h.send(Msg::DraftPort("5200".into()));
        h
    };
    let count = |h: &Harness, args: serde_json::Value| h.server.calls.lock().unwrap().iter().filter(|(_, a)| a["args"] == args).count();
    let set = serde_json::json!(["config", "set", "port", "5200"]);

    // Open to the home network: Windows may ask about the new port, so this asks first.
    let mut h = changed("nobody");
    h.send(Msg::SaveSettings);
    assert_eq!(sent(&h, "restart") + count(&h, set.clone()), 0);
    h.send(Msg::ApplyConfirm);
    assert_eq!((count(&h, set.clone()), count(&h, serde_json::json!(["restart", "--firewall"]))), (1, 1));

    let mut h = changed("nobody+local");
    let tests = sent(&h, "diagnose");
    h.send(Msg::SaveSettings);
    assert_eq!((count(&h, set.clone()), count(&h, serde_json::json!(["restart"]))), (1, 1), "nobody is cut off, and Windows has nothing to ask");
    assert_eq!(sent(&h, "diagnose"), tests + 1, "the firewall may block the new port");
    assert!(!h.ui.app.restart_needed && h.ui.app.power.is_none());

    let mut h = changed("");
    h.send(Msg::SaveSettings);
    assert_eq!(sent(&h, "restart") + count(&h, set.clone()), 0, "asked first");
    h.send(Msg::ApplyCancel);
    assert!(h.ui.app.dirty(), "what was typed stays");
    h.send(Msg::ApplyConfirm);
    assert_eq!(count(&h, set.clone()), 0, "only an open question can be answered");
    h.send(Msg::SaveSettings);
    h.send(Msg::ApplyConfirm);
    assert_eq!((count(&h, set.clone()), count(&h, serde_json::json!(["restart", "--firewall"]))), (1, 1));

    // Stopped: it uses the new port when it starts.
    let mut h = changed("stopped");
    h.send(Msg::SaveSettings);
    assert_eq!((count(&h, set), sent(&h, "restart")), (1, 0));

    // It didn't restart: the banner still offers it.
    let mut h = changed("nobody+local");
    *h.server.refuse.lock().unwrap() = Some("Port 5200 is in use.".into());
    h.send(Msg::SaveSettings);
    assert_eq!(h.ui.app.toasts.last().unwrap().title, "The server didn't restart");
    assert!(h.ui.app.closable().contains(&"restart".to_string()));
}

#[test]
fn one_fix_says_what_it_does_on_a_button_of_its_own() {
    for (id, label, says) in [
        ("reset-settings", "Reset settings", "A copy of the old file is kept."),
        ("clear-stale-lock", "Clear", "It stopped while it was starting"),
        ("restart-server", "Restart", "Connected devices disconnect for a moment."),
        ("use-current-address", "Use new address", "pair your devices again"),
    ] {
        let check: remote_server_view::Check = serde_json::from_value(serde_json::json!({ "id": "x", "area": "server", "title": "A test", "status": "fail", "detail": "",
            "fix": { "id": id, "label": label, "needsConfirmation": true, "needsAdmin": false } })).unwrap();
        let mut h = Harness::new("help", "");
        h.send(Msg::FixAsk(vec![check]));
        h.png();
        let (mut text, mut button) = (String::new(), String::new());
        words(find(h.ui.laid().unwrap(), "fix-dialog").unwrap(), &mut text);
        words(find(h.ui.laid().unwrap(), "fix-dialog-ok").unwrap(), &mut button);
        assert_eq!(button.trim(), label);
        let plain = |s: &str| s.split_whitespace().collect::<String>();
        assert!(plain(&text).contains(&plain(says)) && !text.contains("A test"), "{text}");
    }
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
fn the_test_log_shows_what_it_copies() {
    let mut h = Harness::new("help", "");
    let found = h.ui.app.checks.take();
    h.send(Msg::None);
    let (x, y) = center(h.ui.laid().unwrap(), "view-log").unwrap();
    h.ui.input(Input::Down(Button::Left, x, y));
    h.ui.input(Input::Up(Button::Left, x, y));
    assert!(!h.ui.app.test_log, "off before the first run");
    h.ui.app.checks = found;
    h.send(Msg::None);
    let (x, y) = center(h.ui.laid().unwrap(), "view-log").unwrap();
    for end in ["test-log-copy", "escape"] {
        h.ui.input(Input::Move(x, y));
        h.ui.input(Input::Down(Button::Left, x, y));
        h.ui.input(Input::Up(Button::Left, x, y));
        assert!(h.ui.app.test_log);
        if end == "escape" {
            press(&mut h, Key::Escape);
            assert!(!h.ui.app.test_log);
            break;
        }
        let mut shown = String::new();
        words(h.ui.laid().unwrap(), &mut shown);
        let bare = |s: &str| s.split_whitespace().collect::<String>();
        let shown = bare(&shown);
        h.ui.take_effects();
        click_backup_control(&mut h, end);
        let copied = h.ui.take_effects().into_iter().find_map(|e| if let Effect::Copy(t) = e { Some(t) } else { None }).expect("copied");
        assert!(copied.starts_with("Remote Server 0.1.0, tests at "), "{copied}");
        assert!(copied.contains("\nWindows Firewall: Needs attention\n  Read server.json: 317 bytes\n  $ powershell.exe"), "{copied}");
        assert!(copied.find("Windows Firewall: ").unwrap() < copied.find("Settings file: Passed").unwrap(), "failures first");
        for line in copied.lines().skip(1).filter(|l| l.starts_with("  ")) {
            assert!(shown.contains(&bare(line)), "{line} isn't shown");
        }
        assert_eq!(h.ui.app.toasts.last().unwrap().title, "Log copied");
        assert!(!h.ui.app.test_log);
    }
    // Focus is back on the button, so Enter opens it again.
    press(&mut h, Key::Enter);
    assert!(h.ui.app.test_log);
    // In the smallest window Copy can be reached, and no line runs out of the dialog.
    h.png_at(560, 420);
    h.ui.input(Input::Move(280.0, 80.0));
    h.ui.scroll_to("test-log-dialog", 5000.0);
    let (_, y) = center(h.ui.laid().unwrap(), "test-log-copy").unwrap();
    assert!(y < 400.0, "Copy is out of reach at {y}");
}

#[test]
fn unrelated_messages_do_not_rearm_toast_timers() {
    let mut h = Harness::new("overview", "");
    h.send(Msg::Reply(Op::ExportBackup, Ok(serde_json::json!(true))));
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

    for (flags, address) in [("", "https://192.168.1.20:5173"), ("long", fixtures::LONG)] {
        let mut h = Harness::new("overview", flags);
        h.ui.resize((560.0, 420.0), 1.0);
        let (mut text, mut right) = (String::new(), 0.0);
        drawn(h.ui.laid().unwrap(), &mut text, &mut right);
        assert!(text.contains(address), "{address} is cut: {text}");
        assert!(right <= 560.0 - 32.0, "{address} runs out of the card: {right}");
    }
}

#[test]
fn a_closed_banner_stays_closed_until_it_comes_up_again() {
    let mut h = Harness::new("overview", "");
    h.png();
    let shown = |h: &mut Harness, key: &str| { h.png(); center(h.ui.laid().unwrap(), key).is_some() };
    assert!(shown(&mut h, "close-firewall"));
    h.send(Msg::Hide("firewall".into()));
    assert!(!shown(&mut h, "close-firewall"));
    // Fixed, then blocked again.
    let checks = h.ui.app.checks.take();
    h.send(Msg::None);
    h.ui.app.checks = checks;
    h.send(Msg::None);
    assert!(shown(&mut h, "close-firewall"));
}

#[test]
fn a_server_that_does_not_work_keeps_its_banner() {
    let mut h = Harness::new("overview", "settingserror+stopped+crash+gaveup");
    h.png();
    assert!(center(h.ui.laid().unwrap(), "close-settings-error").is_none());
    assert!(h.ui.app.closable().iter().all(|c| c == "firewall"), "{:?}", h.ui.app.closable());
}

/// What the status on Home says.
fn says(h: &mut Harness) -> String {
    h.png();
    let mut out = String::new();
    words(find(h.ui.laid().unwrap(), "status").unwrap(), &mut out);
    out.trim().into()
}

/// A read of the status that was asked for before the server stopped answers after it. It must not bring Running back.
#[test]
fn an_old_status_never_replaces_a_newer_one() {
    let mut h = Harness::new("overview", "nobody");
    h.ui.send(Msg::Tick);
    let old: Vec<Msg> = std::mem::take(&mut *h.queue.borrow_mut());
    assert!(old.iter().any(|m| matches!(m, Msg::Reply(Op::Status(_), _))));
    h.send(Msg::StopAsk);
    assert_eq!(says(&mut h), "Stopped");
    for m in old {
        h.send(m);
        assert_eq!(says(&mut h), "Stopped");
    }
}

/// The command is done before the window knows what it did. Until then the button doesn't offer the old thing again.
#[test]
fn stopping_goes_on_until_the_window_knows_it_stopped() {
    let mut h = Harness::new("overview", "nobody");
    h.ui.send(Msg::StopAsk);
    let done = h.queue.borrow_mut().remove(0);
    h.ui.send(done);
    assert_eq!((h.ui.app.power, says(&mut h).as_str()), (Some(Power::Stopping), "Stopping"));
    h.settle();
    assert_eq!((h.ui.app.power, says(&mut h).as_str()), (None, "Stopped"));
    h.send(Msg::StartServer);
    assert_eq!((h.ui.app.power, says(&mut h).as_str()), (None, "Running"));
    assert!(h.ui.app.toasts.is_empty(), "the status says it");
}

#[test]
fn a_dialog_asks_only_where_devices_are_cut_off() {
    for (flags, asks) in [("update", true), ("update+nobody", false)] {
        let mut h = Harness::new("overview", flags);
        h.send(Msg::InstallAsk);
        assert_eq!(h.ui.app.install_open, asks, "{flags}");
        h.send(Msg::InstallCancel);
        h.send(Msg::StopAsk);
        assert_eq!(h.ui.app.stop_open, asks, "{flags}");
    }
}

#[test]
fn a_failure_stays_until_it_is_closed() {
    let mut h = Harness::new("overview", "stopped");
    *h.server.refuse.lock().unwrap() = Some("Port 5173 is in use.".into());
    h.send(Msg::StartServer);
    let t = h.ui.app.toasts.last().unwrap();
    assert!(t.error && t.until.is_none() && t.description.as_deref() == Some("Port 5173 is in use."));
    let id = t.id;
    h.send(Msg::CloseToast(id));
    assert!(h.ui.app.toasts.is_empty());
}

#[test]
fn the_address_change_stays_closed_once_seen() {
    let mut h = Harness::new("overview", "moved");
    let shown = |h: &mut Harness| { h.png(); find(h.ui.laid().unwrap(), "address-seen").is_some() };
    assert!(shown(&mut h));
    h.send(Msg::AddressSeen);
    h.send(Msg::Tick); // The status still says so for a moment.
    assert!(!shown(&mut h));
    assert_eq!(sent(&h, "address"), 1);
}

/// Every box with a key that starts with one of `names`.
fn boxes<'a>(n: &'a Laid, names: &[&str], out: &mut Vec<(&'a str, &'a Laid)>) {
    if let Some(k) = fixtures::key(n)
        && names.iter().any(|name| k.starts_with(name)) && !k.ends_with("-why") && !k.contains("-https://remote.example.com-")
    {
        out.push((k, n));
    }
    n.children.iter().for_each(|c| boxes(c, names, out));
}

/// Row buttons are one size and end at one line, on every page and at both widths.
#[test]
fn row_buttons_have_one_size_and_end_at_one_line() {
    const ICONS: &[&str] = &["copy-", "open-local", "open-origin", "stop-using", "forget-", "export-", "delete-", "data-folder", "db-"];
    const WORDS: &[&str] = &["trust", "use-", "check-https", "fix-", "away", "restore-remote", "backup-schedule-edit", "power"];
    for (page, flags) in [("overview", "proxy+found+second+untrusted"), ("overview", "local+found+owner"), ("overview", ""), ("backups", ""), ("settings", ""), ("help", "dbfail")] {
        for width in [960.0, 560.0] {
            let mut h = Harness::new(page, flags);
            if page == "settings" {
                h.send(Msg::Advanced);
            }
            h.ui.resize((width, 3000.0), 1.0);
            let (mut icons, mut texts) = (vec![], vec![]);
            let page_ = h.ui.laid().unwrap();
            boxes(page_, ICONS, &mut icons);
            boxes(page_, WORDS, &mut texts);
            icons.retain(|(k, _)| *k != "copy-report");
            texts.retain(|(k, _)| *k != "fix-all");
            assert!(!icons.is_empty() || !texts.is_empty(), "{page} {flags}");
            for (k, n) in &icons {
                assert_eq!((n.rect.w, n.rect.h), (36.0, 36.0), "{page} {flags} {width}: {k}");
            }
            for (k, n) in &texts {
                assert_eq!(n.rect.h, 36.0, "{page} {flags} {width}: {k}");
            }
            let end = icons.iter().map(|(_, n)| n.rect.x + n.rect.w).fold(0.0, f32::max);
            for y in icons.iter().map(|(_, n)| n.rect.y).collect::<Vec<_>>() {
                let last = icons.iter().filter(|(_, n)| n.rect.y == y).map(|(_, n)| n.rect.x + n.rect.w).fold(0.0, f32::max);
                assert_eq!(last, end, "{page} {flags} {width}: a row ends somewhere else");
            }
        }
    }
}
