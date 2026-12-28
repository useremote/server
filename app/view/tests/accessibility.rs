//! What a screen reader finds on each screen of the Remote Server window.

mod fixtures;
use fixtures::Harness;
use remote_server_view::address::Do;
use remote_server_view::Msg;
use remote_ui::kumo_native::accesskit::{Node, NodeId, Role, TreeUpdate};

fn tree(page: &str, flags: &str, steps: Vec<Msg>) -> TreeUpdate {
    let mut h = Harness::new(page, flags);
    for m in steps {
        h.send(m);
    }
    h.png();
    h.ui.accessibility("Remote Server")
}

#[test]
fn home_says_whether_the_server_runs() {
    let says = |h: &mut Harness, state: &str| {
        let tree = h.ui.accessibility("Remote Server");
        tree.nodes.iter().any(|(_, node)| node.value() == Some(state))
    };
    let mut h = Harness::new("overview", "stopped");
    assert!(says(&mut h, "Stopped") && !says(&mut h, "Running"));
    let mut h = Harness::new("overview", "");
    assert!(says(&mut h, "Running") && !says(&mut h, "Stopped"));
}

/// Every test is listed, with what needs attention first.
#[test]
fn diagnostics_lists_every_test_with_failures_first() {
    let tree = tree("help", "dbfail", vec![]);
    let texts: Vec<_> = tree.nodes.iter().filter_map(|(_, n)| n.value().or(n.label())).collect();
    let at = |text: &str| texts.iter().position(|t| t.starts_with(text)).unwrap_or_else(|| panic!("{text} is missing: {texts:?}"));
    let order = ["Needs attention", "Database: ", "Windows Firewall: ", "Passed", "Settings file", "Server process", "Not tested", "Public address"].map(at);
    assert!(order.is_sorted(), "{order:?}");
}

fn controls(tree: &TreeUpdate) -> impl Iterator<Item = &(NodeId, Node)> {
    tree.nodes.iter().filter(|(_, n)| {
        matches!(n.role(), Role::Button | Role::Link | Role::Switch | Role::CheckBox | Role::RadioButton | Role::Tab | Role::TextInput | Role::MultilineTextInput)
    })
}

#[test]
fn every_control_on_every_screen_has_a_name() {
    let screens: [(&str, &str, Vec<Msg>); 26] = [
        ("overview", "", vec![]),
        ("overview", "stopped+crash+gaveup", vec![]),
        ("overview", "settingserror+crash", vec![]),
        ("overview", "setup", vec![]),
        ("overview", "local+found+untrusted", vec![]),
        ("overview", "proxy+broken", vec![]),
        ("overview", "proxy+broken", vec![Msg::Address(Do::Fix("https://remote.example.com".into()))]),
        ("overview", "proxy+guarded+second+gone", vec![]),
        ("overview", "proxy+second+stopped", vec![]),
        ("overview", "found", vec![Msg::Address(Do::SwitchAsk("https://remote.example.com".into()))]),
        ("overview", "local+owner+update", vec![]),
        ("overview", "local", vec![Msg::Address(Do::Away)]),
        ("overview", "local+untrusted", vec![Msg::OpenDashboard("https://localhost:5173".into())]),
        ("help", "", vec![]),
        ("backups", "", vec![]),
        ("backups", "custom+nobackups", vec![Msg::BackupScheduleEdit(true)]),
        ("settings", "", vec![]),
        ("settings", "nodb", vec![Msg::Advanced]),
        ("settings", "proxy", vec![]),
        ("settings", "custom+two", vec![Msg::Advanced]),
        ("settings", "update", vec![Msg::Info(Some("port"))]),
        ("settings", "", vec![Msg::DraftPort("5200".into()), Msg::SaveSettings]),
        ("backups", "", vec![Msg::RestoreFile]),
        ("overview", "", vec![Msg::StopAsk]),
        ("help", "", vec![Msg::CopyReport]),
        ("help", "", vec![Msg::TestLog(true)]),
    ];
    for (page, flags, steps) in screens {
        let tree = tree(page, flags, steps);
        for (_, node) in controls(&tree) {
            assert!(node.label().is_some_and(|l| !l.trim().is_empty()), "{page} {flags}: a {:?} has no name", node.role());
        }
        assert!(controls(&tree).count() > 0, "{page} {flags}: nothing to work");
    }
}

#[test]
fn the_stop_confirmation_is_a_named_modal_dialog() {
    let tree = tree("overview", "", vec![Msg::StopAsk]);
    let dialog = &tree.nodes.iter().find(|(_, n)| n.role() == Role::Dialog).expect("a dialog").1;
    assert!(dialog.is_modal());
    assert!(dialog.label().is_some_and(|l| !l.is_empty()));
}
