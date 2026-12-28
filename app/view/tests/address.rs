//! The Address section: looking again, deleting, trusting localhost and the home network switch.

mod fixtures;
use fixtures::Harness;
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
    assert_eq!(toast(&h), "Nothing changed");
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

    // The one in use: nothing else can be done with it meanwhile, and it says where the server is afterwards.
    let mut h = Harness::new("overview", "proxy");
    act(&mut h, Do::ForgetAsk(DOMAIN.into()));
    h.ui.send(Msg::Address(Do::ForgetConfirm));
    assert!(h.ui.app.domain.busy);
    h.settle();
    assert!(!h.ui.app.domain.busy);
    assert_eq!(h.ui.app.toasts.last().unwrap().description.as_deref(), Some("Remote Server is on this computer only."));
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
