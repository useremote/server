//! Release channels of Remote Connect and Remote Server. Each app has one installation identity on every channel; the
//! build only stamps what it was made as.
//!
//! | Channel | Branch | Versions                           | Takes          |
//! | ------- | ------ | ---------------------------------- | -------------- |
//! | stable  | main   | 1.2.3                              | stable         |
//! | dev     | dev    | 1.2.3-dev.N, a GitHub pre-release  | dev and stable |
//!
//! The newest version among the accepted channels wins. A build from anywhere else is "development" and is never offered
//! updates. packages/shared/releases.ts keeps the same rules for the dashboard.
use serde::{Deserialize, Serialize};

/// A release channel a person can follow.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    #[default]
    Stable,
    Dev,
}

impl Channel {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "stable" => Some(Self::Stable),
            "dev" => Some(Self::Dev),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Stable => "Stable",
            Self::Dev => "Dev",
        }
    }

    /// Whether following `self` takes releases from `release`: each channel also takes every more stable one.
    pub fn accepts(self, release: Channel) -> bool {
        release <= self
    }
}

/// What this build was made as: REMOTE_BUILD_CHANNEL at compile time (build-host.mjs --channel-stamp). Anything else,
/// including a local build without a stamp, is a development build.
pub fn build() -> Option<Channel> {
    option_env!("REMOTE_BUILD_CHANNEL").and_then(Channel::parse)
}

/// The build's id for the window: stable, dev or development.
pub fn build_id() -> &'static str {
    match build() {
        Some(Channel::Stable) => "stable",
        Some(Channel::Dev) => "dev",
        None => "development",
    }
}

/// The channel followed until the person picks one: the build's own, or stable for a development build.
pub fn default_channel() -> Channel {
    build().unwrap_or_default()
}

/// The channel a release version belongs to: no pre-release part is stable, "dev.N" is Dev.
/// All other suffixes are rejected.
pub fn of_version(pre: &str) -> Option<Channel> {
    if pre.is_empty() {
        return Some(Channel::Stable);
    }
    let (name, n) = pre.split_once('.')?;
    let number = !n.is_empty() && n.len() <= 9 && n.bytes().all(|b| b.is_ascii_digit()) && (n == "0" || !n.starts_with('0'));
    if !number {
        return None;
    }
    match name {
        "dev" => Some(Channel::Dev),
        _ => None,
    }
}

/// Whether `version` (without a leading v) is written in the canonical grammar, the same as isCanonicalVersion in
/// packages/shared/releases.ts: major.minor.patch, each 0 or up to 9 digits without a leading zero, then optionally
/// "-" and dot-separated identifiers. A numeric identifier follows the same rule; any other is ASCII letters, digits
/// and "-" with at least one non-digit.
pub fn canonical_version(version: &str) -> bool {
    let number = |s: &str| !s.is_empty() && s.len() <= 9 && s.bytes().all(|b| b.is_ascii_digit()) && (s == "0" || !s.starts_with('0'));
    let identifier = |s: &str| number(s) || (!s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') && !s.bytes().all(|b| b.is_ascii_digit()));
    let (core, pre) = match version.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (version, None),
    };
    let mut parts = core.split('.');
    let core_ok = (0..3).all(|_| parts.next().is_some_and(number)) && parts.next().is_none();
    core_ok && pre.is_none_or(|pre| pre.split('.').all(identifier))
}

/// Whether a signed manifest's channel agrees with its version's pre-release part, so a signed dev can't be relabelled
/// stable, and with GitHub's pre-release flag (stable never is one, Dev always is).
pub fn agrees(channel: &str, pre: &str, prerelease: Option<bool>) -> Option<Channel> {
    let c = Channel::parse(channel)?;
    (of_version(pre) == Some(c) && prerelease.is_none_or(|p| p == (c != Channel::Stable))).then_some(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_channel_takes_itself_and_the_more_stable_ones() {
        use Channel::*;
        assert!(Stable.accepts(Stable) && !Stable.accepts(Dev));
        assert!(Dev.accepts(Stable) && Dev.accepts(Dev));
    }

    #[test]
    fn versions_name_their_channel() {
        assert_eq!(of_version(""), Some(Channel::Stable));
        assert_eq!(of_version("dev.3"), Some(Channel::Dev));
        for odd in ["dev", "dev.", "dev.01", "rc.1", "beta.1", "dev.1.2", "experimental.1", "dev.1234567890"] {
            assert_eq!(of_version(odd), None, "{odd}");
        }
    }

    #[test]
    fn versions_must_be_canonical() {
        for ok in ["0.0.0", "1.2.3", "10.20.30", "999999999.0.0", "1.2.3-dev.0", "1.2.3-dev.10", "1.2.3-rc-1.x7", "1.2.3-0a"] {
            assert!(canonical_version(ok), "{ok}");
        }
        for bad in ["01.2.3", "1.02.3", "1.2.03", "1.2.3-dev.01", "1.2.3-00", "1000000000.0.0", "1.2.3-dev.1234567890",
            "1.2.3-", "1.2.3-dev..1", "1.2.3-dev.", "1.2", "1.2.3.4", "v1.2.3", " 1.2.3", "1.2.3+x"] {
            assert!(!canonical_version(bad), "{bad}");
        }
    }

    #[test]
    fn manifest_channel_must_match_the_version_suffix() {
        assert_eq!(agrees("stable", "", Some(false)), Some(Channel::Stable));
        assert_eq!(agrees("dev", "dev.2", Some(true)), Some(Channel::Dev));
        assert_eq!(agrees("stable", "dev.2", Some(true)), None, "a dev relabelled stable");
        assert_eq!(agrees("dev", "", Some(false)), None, "a stable relabelled dev");
        assert_eq!(agrees("experimental", "dev.2", None), None);
        assert_eq!(agrees("stable", "", Some(true)), None, "stable marked as a pre-release on GitHub");
        assert_eq!(agrees("dev", "dev.2", Some(false)), None, "dev not marked as a pre-release");
        assert_eq!(agrees("development", "", None), None);
    }

    #[test]
    fn settings_spell_channels_in_lowercase() {
        assert_eq!(serde_json::to_string(&Channel::Dev).unwrap(), "\"dev\"");
        assert_eq!(serde_json::from_str::<Channel>("\"dev\"").unwrap(), Channel::Dev);
        assert!(serde_json::from_str::<Channel>("\"development\"").is_err());
    }
}
