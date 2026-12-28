//! What the remote-server CLI answers (`--json`), as cli/ writes it. Fields the window doesn't read are
//! left out; unknown ones are ignored.

use serde::Deserialize;

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Startup {
    pub at_sign_in: bool,
    pub minimized: bool,
    pub keep_running_when_closed: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct BackupSettings {
    pub daily: bool,
    pub hour: u32,
    pub keep_days: u32,
    pub minute: u32,
    pub every: Option<u32>,
    pub unit: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub mode: String,
    pub port: u32,
    pub public_url: String,
    pub lan_address: String,
    pub startup: Startup,
    pub backups: BackupSettings,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Backup {
    pub id: String,
    pub created_at: String,
    pub kind: String,
    pub size: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Database {
    pub path: String,
    pub bytes: f64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
    pub name: String,
    pub state: String,
    pub mode: String,
    pub origin: String,
    pub local: Local,
    pub connected: u32,
    pub uptime_seconds: Option<u64>,
    pub address_changed_from: Option<String>,
    pub stopped_unexpectedly: bool,
    pub version: String,
    pub data_dir: String,
    pub database: Database,
    pub settings_error: Option<String>,
    pub setup_code: Option<String>,
    pub setup_url: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ConfigInfo {
    pub settings: Settings,
    pub exists: bool,
    pub addresses: Vec<String>,
    pub primary_address: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Fix {
    pub id: String,
    pub label: String,
    pub needs_confirmation: bool,
    pub needs_admin: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Check {
    pub id: String,
    pub area: String,
    pub title: String,
    pub status: String,
    pub detail: String,
    pub fix: Option<Fix>,
}

/// A web address that leads to this server.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Link {
    pub origin: String,
    /// The tunnel that says so, or empty when only a request came through it.
    pub by: String,
    pub sure: bool,
    /// It leads here now. Otherwise it did before.
    pub detected: bool,
    /// The plain http address it opens at, when it has no https one yet.
    pub insecure: Option<String>,
    /// What is wrong, where that is known without asking, in words and with what to do.
    pub problem: Option<String>,
    pub detail: String,
    pub help: Help,
}

impl Link {
    /// The address as it opens in a browser.
    pub fn shown(&self) -> String {
        self.insecure.clone().unwrap_or_else(|| self.origin.clone())
    }
}

/// One thing to do. `copy` is something to paste, `open` a page to open.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Step {
    pub text: String,
    pub copy: Option<String>,
    pub open: Option<String>,
}

/// What to do, step by step. `name` is only there for a choice between ways.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Help {
    pub name: String,
    pub title: String,
    pub steps: Vec<Step>,
}

/// What a look at an address found (`domain check`). `state` is ready, sign-in or failed.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Seen {
    pub state: String,
    /// What to do before using it.
    pub notes: Vec<String>,
    /// Who asks for the sign-in, and whether someone passed it before and reached this server.
    pub by: String,
    pub passed: bool,
    pub detail: String,
    pub help: Help,
}

/// The address that works on this computer in every mode.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Local {
    pub url: String,
    /// The same over plain http, for tunnels and for browsers that would warn.
    pub plain: String,
    /// Browsers here accept the certificate.
    pub trusted: bool,
    /// Windows can be asked to.
    pub can_trust: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Firewall {
    pub state: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SetupResult {
    pub firewall: Option<Firewall>,
    pub origin: String,
    pub setup_code: Option<String>,
    pub setup_url: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Recovery {
    pub problem: Option<String>,
    pub retrying: bool,
}
