//! The shared verifier (packages/update) and the Host's adapter (apps/desktop/src/updates.rs), both unchanged and
//! built on their own. `reqwest` here is
//! ../fake-reqwest, so `verify` and `Installer::download` run their real code against fixture bytes and never reach
//! the network. The shared crate's unit tests run here too.

/// Mirrors `GitHubRelease` in apps/desktop/src/main.rs (the fields serde reads from GitHub's release list).
/// updates.rs reaches it as `super::GitHubRelease`.
#[derive(serde::Deserialize)]
#[allow(dead_code)]
pub struct GitHubRelease {
    #[serde(default)]
    assets: Vec<updates::Asset>,
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    html_url: String,
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

// The adapter reaches the shared crate as `remote_update`: compiled here, so its requests go to the fake.
extern crate self as remote_update;
#[path = "../../../../../../packages/update/src/lib.rs"]
#[allow(dead_code)]
mod shared;
pub use shared::*;

#[path = "../../../../src/updates.rs"]
#[allow(dead_code)]
pub mod updates;

/// Stands in for src/tls.rs: fake-reqwest makes no connections, so it needs no TLS configuration.
pub mod tls {
    pub fn client_config() -> Result<std::sync::Arc<rustls::ClientConfig>, String> {
        let provider = std::sync::Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        Ok(std::sync::Arc::new(rustls::ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?.with_root_certificates(rustls::RootCertStore::empty()).with_no_client_auth()))
    }
}

#[cfg(test)]
mod fixtures;
