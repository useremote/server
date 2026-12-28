//! The Address section: looking again, deleting, trusting localhost and the home network switch.

mod fixtures;
use fixtures::{Harness, SECOND};
use remote_server_view::address::Do;
use remote_server_view::Msg;
use fixtures::{find, words};
use serde_json::{json, Value};

const DOMAIN: &str = "https://remote.example.com";

fn act(h: &mut Harness, what: Do) {
    h.send(Msg::Address(what));
}
fn sent(h: &Harness, args: Value) -> usize {
    h.server.calls.lock().unwrap().iter().filter(|(_, a)| a["args"] == args).count()
}
fn opened(h: &Harness) -> Vec<String> {
    h.server.calls.lock().unwrap().iter().filter(|(c, _)| c == "open_url").map(|(_, a)| a["url"].as_str().unwrap().to_string()).collect()
}
/// Clicks in a window that shows the whole page.
fn click(h: &mut Harness, key: &str) {
    h.ui.resize((960.0, 2000.0), 1.0);
    fixtures::click(h, key);
}
/// The switch dialog's answer.
fn switch(h: &mut Harness, origin: &str) {
    act(h, Do::SwitchAsk(origin.into()));
    act(h, Do::SwitchConfirm);
}
fn toast(h: &Harness) -> &str {
    &h.ui.app.toasts.last().unwrap().title
}

#[test]
fn refresh_is_busy_then_says_what_changed() {
    let mut h = Harness::new("overview", "local+gone");
    assert!(h.ui.app.links.iter().all(|l| !l.detected) && h.ui.app.links.len() == 2, "old ones stay listed");
    h.ui.send(Msg::Address(Do::Refresh));
    h.ui.send(Msg::Address(Do::Refresh));
    assert!(h.ui.app.address.refreshing);
    h.settle();
    assert!(!h.ui.app.address.refreshing);
    assert_eq!(sent(&h, json!(["domain", "find", "--refresh"])), 1);
    assert_eq!(toast(&h), "Found 1 address");
    assert_eq!(h.ui.app.other_links()[0].origin, "https://new.example.com", "what leads here now comes first");
    act(&mut h, Do::Refresh);
    assert_eq!(toast(&h), "No new addresses");
}

#[test]
fn an_address_is_deleted_only_after_it_is_confirmed() {
    let forget = json!(["domain", "forget", DOMAIN, "--yes"]);
    let mut h = Harness::new("overview", "local+found");
    act(&mut h, Do::ForgetAsk(DOMAIN.into()));
    act(&mut h, Do::ForgetCancel);
    act(&mut h, Do::ForgetConfirm);
    assert_eq!(sent(&h, forget.clone()), 0);
    act(&mut h, Do::ForgetAsk(DOMAIN.into()));
    act(&mut h, Do::ForgetConfirm);
    assert_eq!(sent(&h, forget.clone()), 1);
    assert!(h.ui.app.links.iter().all(|l| l.origin != DOMAIN));
    assert!(h.ui.app.toasts.is_empty(), "the list shows it");

    // The one in use is stopped first, so nobody is cut off by tidying up a list.
    let mut h = Harness::new("overview", "proxy");
    act(&mut h, Do::ForgetAsk(DOMAIN.into()));
    assert!(h.ui.app.address.forget.is_none());
}

#[test]
fn nobody_is_sent_to_a_browser_warning() {
    const HTTPS: &str = "https://localhost:5173/#setup=1";
    let mut h = Harness::new("overview", "local");
    h.send(Msg::OpenDashboard(HTTPS.into()));
    assert_eq!(opened(&h), [HTTPS], "trusted");

    // Not trusted: asked once, and http stays the answer.
    let mut h = Harness::new("overview", "local+untrusted");
    h.send(Msg::OpenDashboard(HTTPS.into()));
    assert!(opened(&h).is_empty() && h.ui.app.address.waiting.is_some());
    act(&mut h, Do::OpenPlain);
    h.send(Msg::OpenDashboard("https://localhost:5173".into()));
    assert_eq!(opened(&h), ["http://localhost:5173/#setup=1", "http://localhost:5173"]);
    // Other addresses have their own certificate.
    h.send(Msg::OpenDashboard("https://192.168.1.20:5173".into()));
    assert_eq!(opened(&h).len(), 3);

    let mut h = Harness::new("overview", "local+untrusted");
    h.send(Msg::OpenDashboard(HTTPS.into()));
    act(&mut h, Do::Trust(Some(HTTPS.into())));
    assert_eq!((sent(&h, json!(["certificate", "trust"])), opened(&h)), (1, vec![HTTPS.to_string()]));

    let mut h = Harness::new("overview", "local+untrusted+declined");
    act(&mut h, Do::Trust(Some(HTTPS.into())));
    assert!(opened(&h).is_empty(), "Windows was told no");
    assert_eq!(toast(&h), "The address isn't trusted yet");
}

#[test]
fn the_home_network_switch_applies_at_once() {
    let mut h = Harness::new("overview", "nobody");
    act(&mut h, Do::Lan);
    assert_eq!((sent(&h, json!(["config", "set", "mode", "local"])), sent(&h, json!(["restart"]))), (1, 1));
    assert!(!h.ui.app.dirty() && !h.ui.app.restart_needed, "nothing left to do");
}

/// Nobody is cut off, but Windows asks to let the home network in. Someone is told first, and the server's own narrow
/// rule is there when it starts to listen.
#[test]
fn turning_the_home_network_on_says_that_windows_asks() {
    let mut h = Harness::new("overview", "nobody+local");
    act(&mut h, Do::Lan);
    assert_eq!(sent(&h, json!(["config", "set", "mode", "lan"])), 0);
    assert!(says(&mut h).iter().any(|t| t.contains("Windows asks once to let your other devices")));
    h.send(Msg::ApplyConfirm);
    assert_eq!((sent(&h, json!(["config", "set", "mode", "lan"])), sent(&h, json!(["restart", "--firewall"]))), (1, 1));
    assert_eq!(sent(&h, json!(["restart"])), 0);
}

/// Someone is connected: the switch stays as it is until they agree to the restart.
#[test]
fn the_home_network_switch_asks_before_it_cuts_someone_off() {
    for (flags, mode, words) in [("local", "lan", "Windows may ask to let your other devices through."), ("", "local", "Devices on your home network can't open the dashboard any more.")] {
        let mut h = Harness::new("overview", flags);
        let was = h.ui.app.st.draft.mode.clone();
        act(&mut h, Do::Lan);
        assert_eq!((sent(&h, json!(["config", "set", "mode", mode])), &h.ui.app.st.draft.mode), (0, &was));
        let dialog = says(&mut h).into_iter().find(|t| t.contains("3 devices disconnect")).expect("who is cut off");
        assert!(dialog.contains(words), "{dialog}");
        h.send(Msg::ApplyConfirm);
        let restart = if mode == "lan" { json!(["restart", "--firewall"]) } else { json!(["restart"]) };
        assert_eq!((sent(&h, json!(["config", "set", "mode", mode])), sent(&h, restart)), (1, 1));
    }
}

/// Everything the window says, as a screen reader finds it.
fn says(h: &mut Harness) -> Vec<String> {
    h.png();
    let tree = h.ui.accessibility("Remote Server");
    tree.nodes.iter().filter_map(|(_, n)| n.value().or(n.label()).map(String::from)).collect()
}
#[track_caller]
fn shows(h: &mut Harness, what: &str) {
    let all = says(h);
    assert!(all.iter().any(|t| t == what), "{what:?} is missing: {all:#?}");
}
#[track_caller]
fn hides(h: &mut Harness, what: &str) {
    let all = says(h);
    assert!(!all.iter().any(|t| t.contains(what)), "{what:?} shows: {all:#?}");
}
/// How many buttons lead to the steps. Each names its address for screen readers.
fn fixes(h: &mut Harness) -> usize {
    says(h).iter().filter(|t| t.starts_with("How to fix")).count()
}
/// The words after the dot of the row with this key.
#[track_caller]
fn state(h: &mut Harness, key: &str) -> String {
    h.png();
    let mut out = String::new();
    words(find(h.ui.laid().unwrap(), key).unwrap_or_else(|| panic!("no {key}")), &mut out);
    out.trim().into()
}
fn changes(h: &Harness) -> usize {
    let changing = |a: &Value| a["args"][0] == "domain" && !matches!(a["args"][1].as_str(), Some("find" | "check"));
    h.server.calls.lock().unwrap().iter().filter(|(_, a)| changing(a) || a["args"][1] == "set").count()
}

#[test]
fn an_address_is_used_only_after_it_worked_and_someone_confirmed() {
    let mut h = Harness::new("overview", "local+found");
    let offered: Vec<&str> = h.ui.app.other_links().iter().map(|l| l.origin.as_str()).collect();
    assert_eq!(offered, [DOMAIN, "https://old.example.com"], "what a tunnel names comes first");
    let row = |h: &mut Harness, origin: &str| state(h, &format!("about-{origin}"));
    assert_eq!((sent(&h, json!(["domain", "check", DOMAIN])), changes(&h)), (1, 0), "it is looked at by itself");
    assert_eq!(sent(&h, json!(["domain", "check", "https://old.example.com"])), 0, "anyone can make up a name");
    assert_eq!(row(&mut h, DOMAIN), "Ready");
    assert_eq!(row(&mut h, "https://old.example.com"), "Not checked");
    act(&mut h, Do::SwitchAsk("https://old.example.com".into()));
    assert!(h.ui.app.address.ask.is_none(), "not before it worked");

    act(&mut h, Do::SwitchAsk(DOMAIN.into()));
    act(&mut h, Do::SwitchCancel);
    act(&mut h, Do::SwitchConfirm);
    assert_eq!(changes(&h), 0);
    act(&mut h, Do::SwitchAsk(DOMAIN.into()));
    act(&mut h, Do::SwitchConfirm);
    assert_eq!(sent(&h, json!(["domain", "connect", DOMAIN])), 1);
    assert_eq!(h.ui.app.used(), Some(DOMAIN));
    assert_eq!(state(&mut h, "about-used"), "Working");
    assert!(h.ui.app.toasts.is_empty(), "the list shows it");
    hides(&mut h, "Away from home");
}

#[test]
fn a_failed_switch_leaves_the_working_address_shown_as_working() {
    for close in [false, true] {
        // The second address works and is in use, and the switch to the other one fails.
        let mut h = Harness::new("overview", "local+found+second+refused");
        h.server.put_in_use(SECOND);
        h.send(Msg::SetupDone);
        assert_eq!(state(&mut h, "about-used"), "Working");
        switch(&mut h, DOMAIN);
        assert_eq!(h.ui.app.used(), Some(SECOND));
        shows(&mut h, "Didn't switch to remote.example.com");
        assert_eq!(state(&mut h, "about-used"), "Working");
        hides(&mut h, "Not working");
        shows(&mut h, "It opens something else, not this Remote Server. home.example.com is still in use.");
        assert_eq!(state(&mut h, &format!("about-{DOMAIN}")), "Not ready");
        assert_eq!(fixes(&mut h), 1, "the banner has the way out, so the row doesn't");
        if close {
            h.send(Msg::Hide("switch-failed".into()));
            hides(&mut h, "Didn't switch");
            assert_eq!(state(&mut h, &format!("about-{DOMAIN}")), "Not ready");
            assert_eq!(fixes(&mut h), 1, "now the row has it");
            // It comes up again only with another try.
            h.send(Msg::Tick);
            hides(&mut h, "Didn't switch");
        }
    }
}

#[test]
fn check_again_never_changes_anything() {
    for (flags, origin, row, found) in [
        ("proxy+broken", DOMAIN, "about-used", "Not working"),
        ("local+found+broken", DOMAIN, "about-https://remote.example.com", "Not ready"),
        ("local+found", "https://old.example.com", "about-https://old.example.com", "Ready"),
    ] {
        let args = json!(["domain", "check", origin]);
        let mut h = Harness::new("overview", flags);
        let before = sent(&h, args.clone());
        h.ui.send(Msg::Address(Do::Check(origin.into())));
        shows(&mut h, "Checking");
        h.settle();
        assert_eq!((sent(&h, args.clone()) - before, changes(&h)), (1, 0), "{flags}");
        assert_eq!(opened(&h), [""; 0], "{flags}: no sign-in page opens");
        assert_eq!(state(&mut h, row), found, "{flags}: it says what it found");
    }
}

#[test]
fn an_address_that_stops_working_says_so_and_stays_in_use() {
    let mut h = Harness::new("overview", "proxy+broken");
    shows(&mut h, "remote.example.com doesn't work now");
    assert_eq!((state(&mut h, "about-used").as_str(), fixes(&mut h)), ("Not working", 1));
    h.send(Msg::Hide("address-down".into()));
    hides(&mut h, "doesn't work now");
    assert_eq!((state(&mut h, "about-used").as_str(), fixes(&mut h)), ("Not working", 1));
    assert_eq!((h.ui.app.used(), changes(&h)), (Some(DOMAIN), 0));

    // It is looked at again every minute while it fails, and answers that are old say nothing.
    let looks = |h: &Harness| sent(h, json!(["domain", "check", DOMAIN]));
    let before = looks(&h);
    h.send(Msg::Tick);
    assert_eq!(looks(&h), before);
    *h.server.later.lock().unwrap() = 61.0;
    h.send(Msg::Tick);
    assert_eq!(looks(&h), before + 1);
    hides(&mut h, "doesn't work now");
    h.send(Msg::Go(remote_server_view::Page::Settings));
    *h.server.later.lock().unwrap() = 1000.0;
    h.send(Msg::None);
    assert_eq!(looks(&h), before + 1, "only while Home shows it");
    assert!(h.ui.app.seen(DOMAIN).is_none());
}

#[test]
fn an_answer_from_while_the_server_restarts_says_nothing() {
    let mut h = Harness::new("overview", "proxy");
    let looks = |h: &Harness| sent(h, json!(["domain", "check", DOMAIN]));
    let before = looks(&h);
    h.ui.send(Msg::Address(Do::Check(DOMAIN.into())));
    let answer = h.queue.borrow_mut().remove(0);
    h.ui.send(Msg::RestartServer);
    assert!(matches!(answer, Msg::Reply(..)));
    let Msg::Reply(op, _) = answer else { unreachable!() };
    let toasts = h.ui.app.toasts.len();
    h.ui.send(Msg::Reply(op, Ok(json!({ "state": "failed", "detail": "It didn't answer." }))));
    assert_eq!(h.ui.app.toasts.len(), toasts);
    assert_eq!(state(&mut h, "about-used"), "Restarting");
    h.settle();
    assert_eq!(looks(&h), before + 2, "it is looked at again once the server runs");
    assert_eq!(state(&mut h, "about-used"), "Working");
}

#[test]
fn a_sign_in_page_opens_in_the_browser_as_the_dialog_said() {
    let page = format!("{DOMAIN}/.well-known/remote-server/1");
    let mut h = Harness::new("overview", "local+found+guarded");
    assert_eq!(state(&mut h, &format!("about-{DOMAIN}")), "Ready");
    act(&mut h, Do::SwitchAsk(DOMAIN.into()));
    assert!(says(&mut h).iter().any(|t| t.contains("your browser opens for that")));
    h.ui.send(Msg::Address(Do::SwitchConfirm));
    let answer = h.queue.borrow_mut().remove(0);
    h.ui.send(answer);
    assert_eq!(opened(&h), [page.clone()]);
    assert!(h.ui.app.domain.busy);
    shows(&mut h, "Sign in to Cloudflare Access to finish");
    assert_eq!(state(&mut h, &format!("about-{DOMAIN}")), "Signing in");
    if let Some(out) = std::env::var_os("REMOTE_PARITY_OUT") {
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(std::path::Path::new(&out).join("address-sign-in.png"), h.png()).unwrap();
    }
    h.settle();
    assert!(!h.ui.app.domain.busy && h.ui.app.domain.sign_in.is_none() && h.ui.app.address.attempt.is_none());
    assert_eq!(state(&mut h, "about-used"), "Working");

    // Cancelled: the person knows, so nothing is said to have failed.
    let mut h = Harness::new("overview", "local+found+guarded+cancelled");
    act(&mut h, Do::SwitchAsk(DOMAIN.into()));
    act(&mut h, Do::SwitchConfirm);
    assert!(h.ui.app.address.attempt.is_none() && h.ui.app.used().is_none());

    // In use, and nobody ever got through: signing in finishes the check, and it stays in use.
    let mut h = Harness::new("overview", "proxy+guarded");
    assert_eq!(state(&mut h, "about-used"), "Not checked");
    click(&mut h, "sign-in-used");
    assert_eq!((opened(&h), h.ui.app.used()), (vec![page], Some(DOMAIN)));
    assert_eq!(state(&mut h, "about-used"), "Working");
}

#[test]
fn stopping_asks_first_and_goes_back_to_this_computer() {
    let mut h = Harness::new("overview", "proxy");
    act(&mut h, Do::StopAsk);
    act(&mut h, Do::StopCancel);
    act(&mut h, Do::StopConfirm);
    assert_eq!(changes(&h), 0);
    act(&mut h, Do::StopAsk);
    act(&mut h, Do::StopConfirm);
    assert_eq!(sent(&h, json!(["domain", "disconnect"])), 1);
    assert!(h.ui.app.used().is_none() && !h.ui.app.domain.busy);
    assert_eq!(state(&mut h, &format!("about-{DOMAIN}")), "Ready", "it stays in the list");
}

#[test]
fn with_the_server_stopped_nothing_is_said_to_work() {
    let mut h = Harness::new("overview", "proxy+second+stopped");
    assert_eq!(["about-local", "about-used"].map(|k| state(&mut h, k)), ["Offline", "Offline"]);
    assert_eq!(state(&mut h, &format!("about-{SECOND}")), "Not checked");
    hides(&mut h, "Working");
    hides(&mut h, "Ready");
    for what in [Do::Check(DOMAIN.into()), Do::StopAsk, Do::SignIn] {
        act(&mut h, what);
    }
    assert!(changes(&h) == 0 && !h.ui.app.address.stop && sent(&h, json!(["domain", "check", DOMAIN])) == 0);
}

#[test]
fn how_to_open_it_away_from_home_is_one_click_away() {
    let mut h = Harness::new("overview", "local");
    shows(&mut h, "Not set up");
    click(&mut h, "away");
    shows(&mut h, "With Cloudflare, at your own domain");
    act(&mut h, Do::Refresh);
    assert!(h.ui.app.address.guide.is_none());
    assert_eq!(sent(&h, json!(["domain", "find", "--refresh"])), 1);
}

#[test]
fn every_address_that_opens_has_a_button_that_opens_it() {
    for (flags, rows) in [
        ("local", vec![("open-local", "https://localhost:5173")]),
        ("", vec![("open-local", "https://localhost:5173"), ("open-origin", "https://192.168.1.20:5173")]),
        ("proxy+second", vec![("open-local", "https://localhost:5173"), ("open-origin", DOMAIN)]),
    ] {
        for (key, url) in rows {
            let mut h = Harness::new("overview", flags);
            click(&mut h, key);
            assert_eq!(opened(&h), [url], "{flags}: {key}");
        }
    }
    // An address that isn't in use turns people away, so there is nothing to open yet.
    let mut h = Harness::new("overview", "local+found");
    h.png();
    assert!(find(h.ui.laid().unwrap(), "open-origin").is_none() && find(h.ui.laid().unwrap(), "copy-origin").is_none());
    // Stopped: the button is off and says why.
    let mut h = Harness::new("overview", "stopped");
    click(&mut h, "open-origin");
    assert!(opened(&h).is_empty());
    h.png();
    assert!(find(h.ui.laid().unwrap(), "open-origin-why").is_some());
}

/// Without the code, another device could only guess it. The code goes in the part of the address that stays in the browser.
#[test]
fn until_there_is_an_owner_every_way_in_brings_the_setup_code() {
    const CODE: &str = "/#setup=7K2M-QX4T-9RHV-B3NP-W8CJ-5FZD-YA6G-1EKS";
    for (key, origin) in [("open-dashboard", "https://192.168.1.20:5173"), ("open-origin", "https://192.168.1.20:5173"), ("open-local", "https://localhost:5173")] {
        let mut h = Harness::new("overview", "owner");
        click(&mut h, key);
        assert_eq!(opened(&h), [format!("{origin}{CODE}")], "{key}");
    }
    let mut h = Harness::new("overview", "owner");
    shows(&mut h, "Create the owner account");
    shows(&mut h, "Setup code");
    let mut h = Harness::new("overview", "");
    hides(&mut h, "Create the owner account");
    hides(&mut h, "Setup code");
}

#[test]
fn the_old_address_does_not_come_back_while_a_change_lands() {
    // Stopped using: the settings from before are read once more, and must not show the address again.
    let mut h = Harness::new("overview", "proxy");
    act(&mut h, Do::StopAsk);
    h.ui.send(Msg::Address(Do::StopConfirm));
    let done = h.queue.borrow_mut().remove(0);
    h.ui.send(done);
    assert!(h.ui.app.domain.busy, "until the settings say so");
    assert_eq!(state(&mut h, "about-used"), "Stopping");
    h.settle();
    assert!(!h.ui.app.domain.busy && h.ui.app.used().is_none());

    let mut h = Harness::new("overview", "local+found");
    act(&mut h, Do::SwitchAsk(DOMAIN.into()));
    h.ui.send(Msg::Address(Do::SwitchConfirm));
    let done = h.queue.borrow_mut().remove(0);
    h.ui.send(done);
    assert_eq!(state(&mut h, &format!("about-{DOMAIN}")), "Switching");
    h.settle();
    assert_eq!(state(&mut h, "about-used"), "Working");
}

/// Both groups are in one card, and what was found is in the second.
#[test]
fn all_addresses_are_in_one_list() {
    let mut h = Harness::new("overview", "proxy+second+found");
    h.ui.resize((960.0, 2000.0), 1.0);
    let mut text = String::new();
    words(h.ui.laid().unwrap(), &mut text);
    let at = |what: &str| text.find(what).unwrap_or_else(|| panic!("{what} is missing: {text}"));
    let order = ["Address\n", "On this computer\n", "https://localhost:5173", "On your other devices\n", DOMAIN, SECOND, "https://old.example.com"].map(at);
    assert!(order.is_sorted(), "{order:?} {text}");
    assert!(!text.contains("Other addresses"));
    let left = ["about-local", "about-used", &format!("about-{SECOND}")].map(|k| find(h.ui.laid().unwrap(), k).unwrap().rect.x);
    assert!(left.iter().all(|x| *x == left[0]), "the states stand under each other: {left:?}");
}
