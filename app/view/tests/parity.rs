//! Each scenario drawn by the native window, compared pixel by pixel with the earlier web window's screenshot of
//! the same state. The references come from a harness outside the repository (REMOTE_PARITY_REF names its folder);
//! without it the test only draws, into REMOTE_PARITY_OUT when set.

mod fixtures;
use fixtures::Harness;
use remote_server_view::address::Do;
use remote_server_view::{Check, Msg};
use remote_ui::kumo::Mode;

const SCENARIOS: &[(&str, &str)] = &[
    ("overview", "overview"),
    ("overview-update", "overview+update"),
    ("settings-advanced", "settings+two"),
    ("overview-long-address", "overview+long"),
    ("overview-owner", "overview+owner"),
    ("overview-stopped", "overview+stopped+crash+gaveup"),
    ("overview-off", "overview+local+stopped+passed"),
    ("overview-stopping", "overview+passed"),
    ("overview-switching", "overview+local+found+passed"),
    ("overview-no-network", "overview+nonet"),
    ("overview-banners", "overview+settingserror+crash"),
    ("overview-moved", "overview+moved"),
    ("setup", "overview+setup"),
    ("overview-found", "overview+local+found"),
    ("setup-done", "overview+setup"),
    ("help", "help"),
    ("help-passed", "help+passed"),
    ("backups", "backups"),
    ("backups-empty", "backups+nobackups+nodb"),
    ("backups-schedule", "backups"),
    ("backups-custom", "backups+custom"),
    ("dialog-delete-backup", "backups"),
    ("settings", "settings"),
    ("settings-bottom", "settings+custom"),
    ("settings-proxy", "settings+proxy"),
    ("address-local", "overview+local"),
    ("address-untrusted", "overview+local+untrusted"),
    ("address-found", "overview+local+found"),
    ("address-gone", "overview+gone"),
    ("address-refused", "overview+local+found+refused"),
    ("address-proxy", "overview+proxy+found+untrusted"),
    ("address-broken", "overview+proxy+broken"),
    ("address-broken-closed", "overview+proxy+broken+second"),
    ("address-guarded", "overview+proxy+guarded"),
    ("address-stopped", "overview+proxy+second+stopped"),
    ("address-passkeys", "overview+local+found+passkeys"),
    ("dialog-switch", "overview+found"),
    ("dialog-switch-guarded", "overview+found+guarded+passkeys"),
    ("dialog-stop-using", "overview+proxy"),
    ("dialog-fix-address", "overview+proxy+broken"),
    ("dialog-away", "overview+local"),
    ("dialog-forget", "overview+local+found"),
    ("dialog-trust", "overview+local+untrusted+owner"),
    ("settings-two", "settings+two"),
    ("settings-unsaved", "settings"),
    ("dialog-stop", "overview"),
    ("dialog-fix", "help"),
    ("dialog-report", "help"),
    ("dialog-test-log", "help"),
    ("dialog-fix-reset", "help"),
    ("dialog-restore", "backups"),
    ("dialog-restore-file", "backups"),
    ("dialog-apply", "settings"),
    ("dialog-apply-lan", "overview+local"),
    ("dialog-apply-lan-off", "overview"),
    ("settings-update", "settings+update"),
    ("dialog-update", "settings+update"),
];

fn firewall() -> Check {
    serde_json::from_value(serde_json::json!({
        "id": "firewall", "area": "network", "title": "Windows Firewall", "status": "warn", "detail": "Your other devices are blocked from port 5173",
        "fix": { "id": "allow-firewall", "label": "Allow", "needsConfirmation": true, "needsAdmin": true }
    }))
    .unwrap()
}

fn harness(name: &str, hash: &str) -> Harness {
    let (page, flags) = hash.split_once('+').unwrap_or((hash, ""));
    let steps: Vec<Msg> = match name {
        "address-refused" | "address-passkeys" => vec![Msg::Address(Do::SwitchAsk("https://remote.example.com".into())), Msg::Address(Do::SwitchConfirm)],
        "address-broken-closed" => vec![Msg::Hide("address-down".into())],
        "dialog-switch" | "dialog-switch-guarded" => vec![Msg::Address(Do::SwitchAsk("https://remote.example.com".into()))],
        "dialog-stop-using" => vec![Msg::Address(Do::StopAsk)],
        "dialog-fix-address" => vec![Msg::Address(Do::Fix("https://remote.example.com".into()))],
        "dialog-away" => vec![Msg::Address(Do::Away)],
        "dialog-forget" => vec![Msg::Address(Do::ForgetAsk("https://remote.example.com".into()))],
        "dialog-trust" => vec![Msg::OpenDashboard("https://localhost:5173/#setup=1".into())],
        "overview-switching" => vec![Msg::Address(Do::SwitchAsk("https://remote.example.com".into()))],
        "setup-done" => vec![Msg::SetupGo, Msg::Tick],
        "settings-advanced" => vec![Msg::Advanced],
        "settings-unsaved" => vec![Msg::Advanced, Msg::DraftPort("5200".into())],
        "dialog-report" => vec![Msg::CopyReport],
        "dialog-test-log" => vec![Msg::TestLog(true)],
        "settings-update" => vec![Msg::CheckUpdate],
        "dialog-update" => vec![Msg::CheckUpdate, Msg::InstallAsk],
        "dialog-stop" => vec![Msg::StopAsk],
        "dialog-fix" => vec![Msg::FixAsk(vec![firewall()])],
        "dialog-fix-reset" => vec![Msg::FixAsk(vec![serde_json::from_value(serde_json::json!({
            "id": "settings", "area": "server", "title": "Settings file", "status": "fail", "detail": "server.json line 4: port must be a number",
            "fix": { "id": "reset-settings", "label": "Reset settings", "needsConfirmation": true, "needsAdmin": false }
        }))
        .unwrap()])],
        "dialog-restore-file" => vec![Msg::RestoreFile],
        "dialog-apply" => vec![Msg::Advanced, Msg::DraftPort("5200".into()), Msg::SaveSettings],
        "dialog-apply-lan" | "dialog-apply-lan-off" => vec![Msg::Address(Do::Lan)],
        "dialog-restore" => vec![Msg::RestoreAsk(Some("remote-20261218-030012-automatic".into()), "the backup from today at 11:24 AM".into())],
        "backups-schedule" => vec![Msg::BackupScheduleEdit(true), Msg::BackupPreset("custom"), Msg::BackupEvery("2".into()), Msg::BackupUnit("weeks")],
        "dialog-delete-backup" => vec![Msg::BackupDeleteAsk("remote-20261218-030012-automatic".into(), "today at 11:24 AM".into())],
        _ => vec![],
    };
    let mut h = Harness::new(page, flags);
    // The reference clicked with the mouse.
    h.ui.set_keyboard_mode(steps.is_empty());
    for m in steps {
        h.send(m);
    }
    match name {
        "settings-bottom" | "settings-update" => h.ui.scroll_to("main-settings", 5000.0),
        // Under way: the answer isn't in yet.
        "overview-stopping" => h.ui.send(Msg::StopConfirm),
        "overview-switching" => h.ui.send(Msg::Address(Do::SwitchConfirm)),
        _ => {}
    }
    h
}

/// Share of pixels whose channels differ by more than `tol`.
fn diff(a: &[u8], b: &[u8], tol: u8) -> f64 {
    let mut bad = 0usize;
    for (pa, pb) in a.chunks(4).zip(b.chunks(4)) {
        if pa.iter().zip(pb).take(3).any(|(x, y)| x.abs_diff(*y) > tol) {
            bad += 1;
        }
    }
    bad as f64 / (a.len() / 4) as f64
}

/// Every screen in both themes, at the window's first and smallest size.
#[test]
fn every_screen_draws_in_both_themes() {
    let out = std::env::var_os("REMOTE_PARITY_OUT").map(std::path::PathBuf::from);
    for (mode, theme) in [(Mode::Dark, ""), (Mode::Light, "light")] {
        for (size, w, h) in [("", 960, 680), ("small", 560, 420)] {
            for &(name, hash) in SCENARIOS {
                let mut screen = harness(name, hash);
                screen.ui.set_mode(mode);
                let mut png = screen.png_at(w, h);
                // Laid out at this size once, so the scroll area knows its length.
                if matches!(name, "settings-bottom" | "settings-update") {
                    screen.ui.scroll_to("main-settings", 5000.0);
                    png = screen.png_at(w, h);
                }
                if name.starts_with("address-") && size == "small" {
                    // The ones about other addresses are further down.
                    let below = matches!(name, "address-found" | "address-refused" | "address-gone");
                    screen.ui.scroll_to("main-overview", if below { 440.0 } else { 170.0 });
                    png = screen.png_at(w, h);
                }
                assert!(png.len() > 3000, "{name} drew next to nothing at {w}x{h}");
                if let Some(o) = &out {
                    let dir = o.join(theme).join(size);
                    std::fs::create_dir_all(&dir).unwrap();
                    std::fs::write(dir.join(format!("{name}.png")), &png).unwrap();
                }
            }
        }
    }
}

/// Home in windows that show all of it, to look at. Draws only when REMOTE_PARITY_OUT names a folder.
#[test]
fn home_draws_whole_to_look_at() {
    let Some(out) = std::env::var_os("REMOTE_PARITY_OUT").map(std::path::PathBuf::from) else { return };
    for (theme, mode) in [("dark", Mode::Dark), ("light", Mode::Light)] {
        for (size, w, h) in [("wide", 960, 1080), ("narrow", 560, 1240)] {
            let dir = out.join("whole").join(format!("{theme}-{size}"));
            std::fs::create_dir_all(&dir).unwrap();
            for &(name, hash) in SCENARIOS.iter().filter(|(name, _)| ["overview", "address", "backups", "help"].iter().any(|p| name.starts_with(p))) {
                let mut screen = harness(name, hash);
                screen.ui.set_mode(mode);
                std::fs::write(dir.join(format!("{name}.png")), screen.png_at(w, h)).unwrap();
            }
        }
    }
}

#[test]
fn scenarios_match_the_web_window() {
    let out = std::env::var_os("REMOTE_PARITY_OUT").map(std::path::PathBuf::from);
    let reference = std::env::var_os("REMOTE_PARITY_REF").map(std::path::PathBuf::from);
    let mut report = vec![];
    for &(name, hash) in SCENARIOS {
        let mut h = harness(name, hash);
        let png = h.png();
        if let Some(o) = &out {
            std::fs::create_dir_all(o).unwrap();
            std::fs::write(o.join(format!("{name}.png")), &png).unwrap();
        }
        let Some(r) = &reference else { continue };
        let Ok(want) = std::fs::read(r.join(format!("{name}.png"))) else { continue };
        use remote_ui::kumo_native::tiny_skia::{Pixmap, PixmapPaint, Transform};
        let a = Pixmap::decode_png(&png).unwrap();
        let b = Pixmap::decode_png(&want).unwrap();
        let share = diff(a.data(), b.data(), 24);
        if let Some(o) = &out {
            // Reference on the left, native on the right, differing pixels in red below.
            let mut cmp = Pixmap::new(1920, 1360).unwrap();
            cmp.draw_pixmap(0, 0, b.as_ref(), &PixmapPaint::default(), Transform::identity(), None);
            cmp.draw_pixmap(960, 0, a.as_ref(), &PixmapPaint::default(), Transform::identity(), None);
            let mut d = a.clone();
            for (i, (pa, pb)) in a.data().chunks(4).zip(b.data().chunks(4)).enumerate() {
                let bad = pa.iter().zip(pb).take(3).any(|(x, y)| x.abs_diff(*y) > 24);
                let px = &mut d.data_mut()[i * 4..i * 4 + 4];
                if bad {
                    px.copy_from_slice(&[255, 0, 0, 255]);
                } else {
                    for c in &mut px[..3] {
                        *c /= 3;
                    }
                }
            }
            cmp.draw_pixmap(0, 680, b.as_ref(), &PixmapPaint { opacity: 0.35, ..Default::default() }, Transform::identity(), None);
            cmp.draw_pixmap(960, 680, d.as_ref(), &PixmapPaint::default(), Transform::identity(), None);
            cmp.save_png(o.join(format!("{name}-cmp.png"))).unwrap();
        }
        report.push((name, share));
    }
    for (n, s) in &report {
        println!("{n:24} {:6.2}% of pixels differ", s * 100.0);
    }
    if let Ok(limit) = std::env::var("REMOTE_PARITY_LIMIT") {
        let limit: f64 = limit.parse().unwrap();
        for (n, s) in &report {
            assert!(*s * 100.0 <= limit, "{n} differs in {:.2}% of pixels", s * 100.0);
        }
    }
}
