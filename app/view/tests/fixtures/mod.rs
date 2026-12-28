//! A server with fixed answers, one scenario per set of flags, the same as the reference harness for the web window
//! (2026-12-18 18:24 UTC, shown in UTC).

#![allow(dead_code)]

use remote_server_view::{Msg, Page, Server, ServerView, Spawn};
use remote_ui::kumo::theme::Mode;
use remote_ui::kumo_native::ui::Ui;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// 2026-12-18 18:24:00 UTC.
pub const NOW: f64 = 1_797_618_240.0;

pub struct Fixture {
    flags: Vec<String>,
    started: AtomicBool,
    pub calls: Mutex<Vec<(String, Value)>>,
    /// When set, starting, stopping and saving the appearance fail with this.
    pub refuse: Mutex<Option<String>>,
}

fn iso(ago: f64) -> String {
    let t = NOW - ago;
    let days = (t / 86400.0).floor() as i64;
    let (y, m, d) = remote_server_view::fmt::civil_from_days(days);
    let s = (t - days as f64 * 86400.0) as i64;
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z", s / 3600, s % 3600 / 60, s % 60)
}

impl Fixture {
    pub fn new(flags: &str) -> Self {
        Fixture { flags: flags.split('+').map(String::from).collect(), started: AtomicBool::new(false), calls: Mutex::new(vec![]), refuse: Mutex::new(None) }
    }
    fn has(&self, f: &str) -> bool {
        self.flags.iter().any(|x| x == f)
    }
    fn settings(&self) -> Value {
        let mode = if self.has("proxy") { "proxy" } else if self.has("local") { "local" } else { "lan" };
        json!({
            "schema": 1, "mode": mode, "port": 5173, "publicUrl": if self.has("proxy") { "https://remote.example.com" } else { "" },
            "lanAddress": "192.168.1.20", "trustProxy": false, "discovery": true,
            "startup": { "atSignIn": true, "minimized": true, "keepRunningWhenClosed": true },
            "backups": { "daily": true, "hour": 3, "keepDays": if self.has("custom") { 21 } else { 14 } },
        })
    }
    fn backups(&self) -> Value {
        if self.has("nobackups") {
            return json!([]);
        }
        json!([
            { "id": "remote-20261218-030012-automatic", "file": "", "createdAt": iso(7.0 * 3600.0), "kind": "automatic", "size": 2_412_000 },
            { "id": "remote-20261217-030009-automatic", "file": "", "createdAt": iso(31.0 * 3600.0), "kind": "automatic", "size": 2_398_000 },
            { "id": "remote-20261216-141530-manual", "file": "", "createdAt": iso(48.0 * 3600.0), "kind": "manual", "size": 2_380_000 },
        ])
    }
    fn checks(&self) -> Value {
        json!([
            { "id": "settings", "area": "server", "title": "Settings file", "status": "pass", "detail": "server.json is valid" },
            { "id": "process", "area": "server", "title": "Server process", "status": "pass", "detail": "Process 8124, running since 9:12 AM" },
            { "id": "lock", "area": "server", "title": "Data folder lock", "status": "pass", "detail": "Held by the running server" },
            { "id": "disk", "area": "server", "title": "Disk space", "status": "pass", "detail": "182.4 GB free" },
            { "id": "port", "area": "network", "title": "Port 5173", "status": "pass", "detail": "Remote Server is listening on 192.168.1.20:5173" },
            { "id": "origin", "area": "network", "title": "Dashboard address", "status": "pass", "detail": "https://192.168.1.20:5173" },
            { "id": "firewall", "area": "network", "title": "Windows Firewall", "status": if self.has("passed") { "pass" } else { "warn" }, "detail": "Other devices may be blocked from port 5173",
              "fix": { "id": "allow-firewall", "label": "Allow", "needsConfirmation": true, "needsAdmin": true } },
            { "id": "public-url", "area": "network", "title": "Public address", "status": if self.has("broken") { "fail" } else { "skip" }, "detail": if self.has("broken") { "remote.example.com opens something else, not this Remote Server" } else { "Not used" } },
            { "id": "certificate", "area": "security", "title": "HTTPS certificate", "status": "pass", "detail": "Valid until 12/17/2028, self-signed, pinned by paired devices" },
            { "id": "data-folder", "area": "data", "title": "Data folder", "status": "pass", "detail": "C:\\Users\\you\\AppData\\Local\\Remote\\dashboard" },
            { "id": "auth-file", "area": "data", "title": "Account data", "status": "pass", "detail": "auth.json, data schema 4 of 4" },
            { "id": "database", "area": "data", "title": "Database", "status": if self.has("dbfail") { "fail" } else { "pass" }, "detail": "1.2 MB, no problems found" },
            { "id": "backups", "area": "data", "title": "Backups", "status": "pass", "detail": "Last backup today at 3:00 AM" },
            { "id": "owner", "area": "security", "title": "Owner account", "status": "pass", "detail": "Created" },
        ])
    }
    fn status(&self) -> Value {
        let stopped = self.has("stopped") || (self.has("setup") && !self.started.load(Ordering::Relaxed));
        let owner = self.has("owner");
        let code = "7K2M-QX4T-9RHV-B3NP-W8CJ-5FZD-YA6G-1EKS";
        json!({
            "name": "LIVING-ROOM-PC", "state": if stopped { "stopped" } else { "running" },
            
            "mode": self.settings()["mode"], "origin": if self.has("proxy") { "https://remote.example.com" } else if self.has("long") { "https://living-room-pc-basement.tail1234ab.ts.net" } else if self.has("local") { "https://localhost:5173" } else { "https://192.168.1.20:5173" },
            "local": { "url": "https://localhost:5173", "plain": "http://localhost:5173", "trusted": !self.has("untrusted"), "canTrust": true },
            "uptimeSeconds": if stopped { Value::Null } else { json!(273_900) },
            "connected": if self.has("setup") { 0 } else if self.has("one") { 1 } else { 3 },
            "stoppedUnexpectedly": self.has("crash"), "addressChangedFrom": self.has("moved").then_some("192.168.1.9"), "cpuPercent": if stopped { Value::Null } else { json!(12) },
            "memoryPercent": if stopped { Value::Null } else { json!(34) }, "diskPercent": 58, "version": "0.1.0",
            "dataDir": "C:\\Users\\you\\AppData\\Local\\Remote\\dashboard",
            "database": { "path": "C:\\Users\\you\\AppData\\Local\\Remote\\dashboard\\auth.json.activity.sqlite", "bytes": if self.has("nodb") { 0 } else { 1_245_184 } },
            "settingsError": if self.has("settingserror") { json!("server.json line 4: port must be a number") } else { Value::Null },
            "setupCode": if owner { json!(code) } else { Value::Null },
            "setupUrl": if owner { json!(format!("https://192.168.1.20:5173/#setup={code}")) } else { Value::Null },
        })
    }
}

impl Server for Fixture {
    fn invoke(&self, cmd: &str, args: Value) -> Result<Value, String> {
        self.calls.lock().unwrap().push((cmd.to_string(), args.clone()));
        if cmd == "set_appearance" || cmd == "set_auto_update" || matches!(args["args"][0].as_str(), Some("start" | "stop")) {
            if let Some(why) = &*self.refuse.lock().unwrap() {
                return Err(why.clone());
            }
        }
        if cmd == "recovery_status" {
            return Ok(json!({ "problem": self.has("gaveup").then_some("Port 5173 is in use by another program. Close that program, or choose another port in Settings."), "retrying": false }));
        }
        if cmd == "status" {
            return Ok(self.status());
        }
        if cmd == "check_update" {
            return Ok(json!({ "version": self.has("update").then_some("0.2.0") }));
        }
        if cmd != "cli" {
            return Ok(Value::Null);
        }
        let a: Vec<String> = serde_json::from_value(args["args"].clone()).unwrap_or_default();
        let joined = a.join(" ");
        Ok(match joined.as_str() {
            "config get" => json!({
                "settings": self.settings(), "exists": !self.has("setup"), "error": null, "file": "server.json",
                "addresses": if self.has("two") { json!(["192.168.1.20", "10.0.0.5"]) } else { json!(["192.168.1.20"]) },
                "primaryAddress": if self.has("nonet") { Value::Null } else { json!("192.168.1.20") },
            }),
            "diagnose" => json!({ "checks": self.checks() }),
            "diagnose report" => json!({ "markdown": "# Remote Server report\n\nWhat I was trying to do: \n\n- Version: 0.1.0 (stable)\n- Server: running\n- Reached by: other devices at home, port 5173, https://[address]:5173\n\n## Tests that didn't pass\n\n- Windows Firewall (warn): Other devices may be blocked from port 5173\n" }),
            "backup list" => json!({ "backups": self.backups(), "dir": "backups" }),
            _ if a.first().is_some_and(|arg| arg == "setup") => {
                self.started.store(a.iter().any(|arg| arg == "--start"), Ordering::Relaxed);
                json!({ "origin": "https://192.168.1.20:5173", "pin": null, "setupCode": "7K2M-QX4T-9RHV-B3NP-W8CJ-5FZD-YA6G-1EKS", "setupUrl": null })
            }
            "domain connect https://remote.example.com" if self.has("refused") => return Err("remote.example.com opens something else, not this Remote Server. Point your tunnel or proxy for remote.example.com at http://localhost:5173, then try again.".into()),
            "domain connect https://remote.example.com" if self.has("guarded") => json!({ "state": "sign-in", "by": "Cloudflare Access", "url": "https://remote.example.com/.well-known/remote-server/1" }),
            "domain find" if self.has("found") => json!({ "links": [
                { "origin": "https://old.example.com", "by": "", "sure": false, "detected": true },
                { "origin": "https://remote.example.com", "by": "Cloudflare Tunnel", "sure": true, "detected": true },
            ] }),
            "domain find" | "domain find --refresh" if self.has("gone") => json!({ "links": [
                { "origin": "https://living-room-pc-basement.tail1234ab.ts.net", "by": "Tailscale", "sure": false, "detected": false },
                { "origin": "https://new.example.com", "by": "Cloudflare Tunnel", "sure": true, "detected": joined.ends_with("--refresh") },
            ] }),
            "domain forget https://remote.example.com --yes" => json!({ "origin": "https://remote.example.com", "disconnected": self.has("proxy") }),
            "certificate trust" if self.has("declined") => return Err("Windows doesn't trust the certificate yet. Try again and choose Yes when Windows asks.".into()),
            "domain find" | "domain find --refresh" => json!({ "links": [] }),
            _ if joined.starts_with("domain connect") => json!({ "state": "connected", "origin": "https://remote.example.com", "notes": [] }),
            _ => json!({ "ok": true }),
        })
    }
    fn now(&self) -> f64 {
        NOW
    }
    fn utc_offset(&self, _unix: f64) -> f64 {
        0.0
    }
    fn windows(&self) -> bool {
        true
    }
}

pub struct Inline(pub Rc<RefCell<Vec<Msg>>>);

impl Spawn for Inline {
    fn spawn(&self, job: Box<dyn FnOnce() -> Msg + Send>) {
        self.0.borrow_mut().push(job());
    }
}

pub struct Harness {
    pub ui: Ui<ServerView>,
    pub queue: Rc<RefCell<Vec<Msg>>>,
    pub server: Arc<Fixture>,
}

impl Harness {
    pub fn new(page: &str, flags: &str) -> Self {
        remote_ui::init_server();
        let server = Arc::new(Fixture::new(flags));
        let queue = Rc::new(RefCell::new(vec![]));
        let view = ServerView::new(server.clone(), Box::new(Inline(queue.clone()))).with_page(Page::parse(page));
        let mut h = Harness { ui: Ui::new(view, Mode::Dark, (960.0, 680.0), 1.0), queue, server };
        h.ui.set_reduced_motion(true);
        h.send(Msg::Start);
        h
    }
    /// Deliver a message and every answer it leads to.
    pub fn send(&mut self, msg: Msg) {
        self.ui.send(msg);
        self.settle();
    }
    pub fn settle(&mut self) {
        for _ in 0..50 {
            let next: Vec<Msg> = std::mem::take(&mut *self.queue.borrow_mut());
            if next.is_empty() {
                break;
            }
            for m in next {
                self.ui.send(m);
            }
        }
    }
    pub fn png(&mut self) -> Vec<u8> {
        self.png_at(960, 680)
    }
    pub fn png_at(&mut self, w: u32, h: u32) -> Vec<u8> {
        self.ui.resize((w as f32, h as f32), 1.0);
        let mut pm = remote_ui::kumo_native::tiny_skia::Pixmap::new(w, h).unwrap();
        self.ui.render(&mut pm);
        pm.encode_png().unwrap()
    }
}
