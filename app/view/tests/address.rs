//! The Address section: looking again, deleting, trusting localhost and the home network switch.

mod fixtures;
use fixtures::{Harness, PLAIN, TAIL};
use remote_server_view::address::Do;
use remote_server_view::Msg;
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
    assert_eq!(h.ui.app.toasts.last().unwrap().description, None);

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
    let mut h = Harness::new("overview", "local");
    act(&mut h, Do::Lan);
    assert_eq!(sent(&h, json!(["config", "set", "mode", "lan"])), 1);
    let mut h = Harness::new("overview", "");
    act(&mut h, Do::Lan);
    assert_eq!(sent(&h, json!(["config", "set", "mode", "local"])), 1);
    assert!(!h.ui.app.dirty());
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
fn changes(h: &Harness) -> usize {
    let changing = |a: &Value| a["args"][0] == "domain" && !matches!(a["args"][1].as_str(), Some("find" | "check"));
    h.server.calls.lock().unwrap().iter().filter(|(_, a)| changing(a) || a["args"][1] == "set").count()
}

#[test]
fn an_address_is_used_only_after_it_worked_and_someone_confirmed() {
    let mut h = Harness::new("overview", "local+found");
    let offered: Vec<&str> = h.ui.app.other_links().iter().map(|l| l.origin.as_str()).collect();
    assert_eq!(offered, [DOMAIN, "https://old.example.com"], "what a tunnel names comes first");
    assert_eq!((sent(&h, json!(["domain", "check", DOMAIN])), changes(&h)), (1, 0), "it is looked at by itself");
    assert_eq!(sent(&h, json!(["domain", "check", "https://old.example.com"])), 0, "anyone can make up a name");
    shows(&mut h, "Ready to use. It opens from anywhere");
    shows(&mut h, "You can open the dashboard on your other devices");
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
    assert_eq!(toast(&h), "remote.example.com is in use now");
    shows(&mut h, "Working. It opens from anywhere");
    hides(&mut h, "Away from home");
}

#[test]
fn a_failed_switch_leaves_the_working_address_shown_as_working() {
    for close in [false, true] {
        // The tail address works and is in use, and the switch to the other one fails.
        let mut h = Harness::new("overview", "local+found+tail+refused");
        h.server.put_in_use(TAIL);
        h.send(Msg::SetupDone);
        shows(&mut h, "Working. It opens on devices signed in to your Tailscale");
        act(&mut h, Do::SwitchAsk(DOMAIN.into()));
        act(&mut h, Do::SwitchConfirm);
        assert_eq!(h.ui.app.used(), Some(TAIL));
        shows(&mut h, "Didn't switch to remote.example.com");
        shows(&mut h, "Working. It opens on devices signed in to your Tailscale");
        hides(&mut h, "Not working now");
        shows(&mut h, "It opens something else, not this Remote Server. living-room-pc.tail1234ab.ts.net is still in use.");
        shows(&mut h, "Can't be used yet");
        if close {
            h.send(Msg::Hide("switch-failed".into()));
            hides(&mut h, "Didn't switch");
            shows(&mut h, "Can't be used yet. It opens something else, not this Remote Server");
            // It comes up again only with another try.
            h.send(Msg::Tick);
            hides(&mut h, "Didn't switch");
        }
    }
}

#[test]
fn check_again_never_changes_anything() {
    for (flags, origin, args) in [
        ("proxy+broken", DOMAIN, json!(["domain", "check", DOMAIN])),
        ("local+found+broken", DOMAIN, json!(["domain", "check", DOMAIN])),
        ("local+found", "https://old.example.com", json!(["domain", "check", "https://old.example.com"])),
        ("local+plain", PLAIN, json!(["domain", "find"])),
    ] {
        let mut h = Harness::new("overview", flags);
        let before = sent(&h, args.clone());
        h.ui.send(Msg::Address(Do::Check(origin.into())));
        shows(&mut h, "Checking");
        h.settle();
        assert_eq!((sent(&h, args.clone()) - before, changes(&h)), (1, 0), "{flags}");
        assert_eq!(opened(&h), [""; 0], "{flags}: no sign-in page opens");
        assert!(!h.ui.app.toasts.is_empty(), "{flags}: it says what it found");
    }
}

#[test]
fn an_address_that_stops_working_says_so_and_stays_in_use() {
    let mut h = Harness::new("overview", "proxy+broken");
    shows(&mut h, "remote.example.com doesn't work now");
    shows(&mut h, "Not working now");
    h.send(Msg::Hide("address-down".into()));
    hides(&mut h, "doesn't work now");
    shows(&mut h, "Not working now. It opens something else, not this Remote Server");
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
    shows(&mut h, "Waiting for the server");
    h.settle();
    assert_eq!(looks(&h), before + 2, "it is looked at again once the server runs");
    shows(&mut h, "Working. It opens from anywhere");
}

#[test]
fn a_sign_in_page_opens_in_the_browser_as_the_dialog_said() {
    let page = format!("{DOMAIN}/.well-known/remote-server/1");
    let mut h = Harness::new("overview", "local+found+guarded");
    shows(&mut h, "Ready to use. Cloudflare Access asks people to sign in first");
    act(&mut h, Do::SwitchAsk(DOMAIN.into()));
    assert!(says(&mut h).iter().any(|t| t.contains("your browser opens for that")));
    h.ui.send(Msg::Address(Do::SwitchConfirm));
    let answer = h.queue.borrow_mut().remove(0);
    h.ui.send(answer);
    assert_eq!(opened(&h), [page.clone()]);
    assert!(h.ui.app.domain.busy);
    shows(&mut h, "Sign in to Cloudflare Access to finish");
    shows(&mut h, "Waiting for you to sign in");
    if let Some(out) = std::env::var_os("REMOTE_PARITY_OUT") {
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(std::path::Path::new(&out).join("address-sign-in.png"), h.png()).unwrap();
    }
    h.settle();
    assert!(!h.ui.app.domain.busy && h.ui.app.domain.sign_in.is_none() && h.ui.app.address.attempt.is_none());
    shows(&mut h, "In use. Cloudflare Access asks people to sign in first");

    // Cancelled: the person knows, so nothing is said to have failed.
    let mut h = Harness::new("overview", "local+found+guarded+cancelled");
    act(&mut h, Do::SwitchAsk(DOMAIN.into()));
    act(&mut h, Do::SwitchConfirm);
    assert!(h.ui.app.address.attempt.is_none() && h.ui.app.used().is_none());

    // In use, and nobody ever got through: signing in finishes the check, and it stays in use.
    let mut h = Harness::new("overview", "proxy+guarded");
    shows(&mut h, "In use. Not checked yet, because Cloudflare Access asks for a sign-in first");
    act(&mut h, Do::SignIn);
    assert_eq!((opened(&h), h.ui.app.used()), (vec![page], Some(DOMAIN)));
    shows(&mut h, "In use. Cloudflare Access asks people to sign in first");
}

#[test]
fn an_address_without_https_shows_as_it_opens_and_says_what_to_do() {
    let mut h = Harness::new("overview", "local+plain");
    assert_eq!(sent(&h, json!(["domain", "check", PLAIN])), 0, "there is nothing to ask");
    h.ui.resize((960.0, 680.0), 1.0);
    let all = says(&mut h).concat();
    assert!(all.contains("http://living-room-pc.") && !all.contains(PLAIN), "{all}");
    act(&mut h, Do::SwitchAsk(PLAIN.into()));
    assert!(h.ui.app.address.ask.is_none());
    act(&mut h, Do::Fix(PLAIN.into()));
    shows(&mut h, "tailscale serve --bg 5173");
    act(&mut h, Do::Check(PLAIN.into()));
    assert!(h.ui.app.address.guide.is_none());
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
    shows(&mut h, "Ready to use. It opens from anywhere");
}

#[test]
fn with_the_server_stopped_nothing_is_said_to_work() {
    let mut h = Harness::new("overview", "proxy+tail+stopped");
    shows(&mut h, "Offline until you start the server");
    shows(&mut h, "Found in Tailscale. Not checked yet");
    hides(&mut h, "Working");
    hides(&mut h, "Ready to use");
    for what in [Do::Check(DOMAIN.into()), Do::StopAsk, Do::SignIn] {
        act(&mut h, what);
    }
    assert!(changes(&h) == 0 && !h.ui.app.address.stop && sent(&h, json!(["domain", "check", DOMAIN])) == 0);
}

#[test]
fn the_ways_to_open_it_away_from_home_are_one_click_away() {
    let mut h = Harness::new("overview", "local");
    shows(&mut h, "Not set up yet");
    act(&mut h, Do::Away);
    shows(&mut h, "With Tailscale, for your own devices");
    act(&mut h, Do::Way(1));
    shows(&mut h, "With Cloudflare, at your own domain");
    act(&mut h, Do::Refresh);
    assert!(h.ui.app.address.guide.is_none());
    assert_eq!(sent(&h, json!(["domain", "find", "--refresh"])), 1);
}
