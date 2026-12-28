//! Authenticate release metadata before advertising a Windows installer. Only the
//! trusted Rust process handles asset URLs, hashes, and executable paths.
//!
//! Remote Connect and Remote Server share this, and each names itself with a [`Product`]. Each app has its own repository
//! and releases, tagged `v<version>`, whose only file is the installer. Its name is the same in every release, so only the
//! signed manifest says which version a file is. That manifest is in the release's signed record, one line in its notes
//! ([`record_in`]), with both signatures. Its `product` field keeps one app's manifest from standing for the other's: tags
//! and signing keys don't tell the apps apart.
use aws_lc_rs::signature::{ML_DSA_65, UnparsedPublicKey};
use base64::{Engine, engine::general_purpose::STANDARD};
use ed25519_dalek::{VerifyingKey, Signature};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{path::PathBuf, sync::Arc, time::Duration};
use rustls::ClientConfig;

pub mod channel;
use channel::Channel;

/// Why a build that nobody published finds no updates: it has no release channel, or no key to check a release with.
pub const TEST_BUILD: &str = "This is a test build, so it can't check for updates. Install a released version to get them.";

/// What tells the two apps' releases apart (`releases.products` in protocol/protocol.json).
pub struct Product {
    /// The manifest's `product`.
    id: &'static str,
    /// The installer's file name, the same in every release.
    installer: &'static str,
    temp_prefix: &'static str,
    agent: &'static str,
}

pub const CONNECT: Product = Product {
    id: "remote",
    installer: "Remote-Connect-Setup-x64.exe",
    temp_prefix: "remote-update-",
    agent: "Remote-host",
};

pub const SERVER: Product = Product {
    id: "remote-server",
    installer: "Remote-Server-Setup-x64.exe",
    temp_prefix: "remote-server-update-",
    agent: "Remote-server",
};

/// The version `tag` names, when it is exactly `v` and a canonical version.
pub fn version_of(tag: &str) -> Option<&str> {
    tag.strip_prefix('v').filter(|v| channel::canonical_version(v))
}

/// A release as GitHub describes it.
pub struct Release<'a> {
    pub tag_name: &'a str,
    pub html_url: &'a str,
    pub prerelease: bool,
    /// The release notes, which hold the signed record.
    pub body: Option<&'a str>,
    pub assets: &'a [Asset],
}

/// Windows' certificate checks with AWS-LC, which offers the hybrid post-quantum key exchange first.
pub fn system_tls() -> Result<Arc<ClientConfig>, String> {
    use rustls_platform_verifier::BuilderVerifierExt;
    ClientConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_platform_verifier()
        .map(|b| Arc::new(b.with_no_client_auth()))
        .map_err(|e| format!("Couldn't set up certificate checks: {e}"))
}

#[derive(Clone, Deserialize)]
pub struct Asset {
    name: String,
    size: usize,
    url: String,
    digest: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    schema: u32,
    product: String,
    channel: String,
    version: String,
    engine_commit: String,
    commit: String,
    /// The bridge protocol the release speaks (BRIDGE_PROTOCOL). Manifests from before the field speak 1.
    #[serde(default = "first_protocol")]
    protocol: u32,
    /// The newest data schema the release reads (datadir.rs). Manifests from before the field read 1.
    #[serde(default = "first_protocol")]
    data_schema: u32,
    files: Vec<File>,
}

fn first_protocol() -> u32 { 1 }

/// A release's signed record: the manifest's exact text, and the base64 signatures over it.
#[derive(Deserialize)]
struct Record {
    manifest: String,
    ed25519: String,
    mldsa65: Option<String>,
}

/// The largest record read. One with a manifest of one file and both signatures is about 6 KB.
const MAX_RECORD: usize = 64 * 1024;

/// The line of the release notes that holds the record: base64 between these two.
const RECORD_PREFIX: &str = "<!-- remote-release-record:";
const RECORD_SUFFIX: &str = " -->";
/// May appear in release notes only once, in that line. Case doesn't matter.
const RECORD_MARK: &str = "remote-release-record";

const NO_RECORD: &str = "The release notes have no signed record.";
const MORE_RECORDS: &str = "The release notes have more than one signed record.";
const BAD_RECORD: &str = "The signed record in the release notes is damaged.";
const LARGE_RECORD: &str = "The signed record in the release notes is too large.";

/// The signed record's bytes in a release's notes, before any signature check. There must be exactly one, alone on its
/// line and in full. Markdown means nothing here: a record in a code block counts like any other.
/// protocol/release-notes.json has examples.
fn record_in(notes: &str) -> Result<Vec<u8>, &'static str> {
    match notes.to_ascii_lowercase().matches(RECORD_MARK).count() {
        0 => return Err(NO_RECORD),
        1 => {}
        _ => return Err(MORE_RECORDS),
    }
    let text = notes.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line))
        .find_map(|line| line.strip_prefix(RECORD_PREFIX)?.strip_suffix(RECORD_SUFFIX)).ok_or(BAD_RECORD)?;
    if text.len() > MAX_RECORD.div_ceil(3) * 4 { return Err(LARGE_RECORD); }
    // STANDARD requires canonical padding and trailing bits.
    let bytes = STANDARD.decode(text).ok().filter(|b| !b.is_empty()).ok_or(BAD_RECORD)?;
    if bytes.len() > MAX_RECORD { return Err(LARGE_RECORD); }
    Ok(bytes)
}

#[derive(Clone, Deserialize)]
struct File { name: String, size: usize, sha256: String }

#[derive(Clone)]
pub struct Installer {
    pub version: String,
    pub page: String,
    /// From the signed manifest. The update check offers only releases whose protocol the dashboard speaks.
    pub protocol: u32,
    /// From the signed manifest, and agreeing with the version's suffix.
    pub channel: Channel,
    /// From the signed manifest: an older release is offered only when it reads this computer's data.
    pub data_schema: u32,
    asset: String,
    file: File,
    product: &'static Product,
    tls: Arc<ClientConfig>,
}

/// The public pins of one release key set: base64 of the raw Ed25519 key, and of the ML-DSA-65 key when it is pinned.
#[derive(Clone, Copy, Debug)]
pub struct KeySet<'a> {
    pub ed: &'a str,
    pub ml: Option<&'a str>,
}

/// The key sets this build trusts. The stable set signs stable releases only (from main, in the `release` environment),
/// the pre-release set signs Dev releases only (from dev, in `release-prerelease`). A
/// manifest verifies only against the set of its own channel, so a pre-release key can never make a stable release,
/// and a build without pre-release keys never accepts a Dev release.
#[derive(Clone, Copy, Debug, Default)]
pub struct Trust<'a> {
    pub stable: Option<KeySet<'a>>,
    pub prerelease: Option<KeySet<'a>>,
}

impl<'a> Trust<'a> {
    /// A set from build-time pins. An empty Ed25519 pin leaves the set out; an empty ML-DSA pin means Ed25519 only.
    pub fn pins(ed: Option<&'a str>, ml: Option<&'a str>) -> Option<KeySet<'a>> {
        ed.filter(|s| !s.is_empty()).map(|ed| KeySet { ed, ml: ml.filter(|s| !s.is_empty()) })
    }

    /// The set that signs `channel`'s releases, when this build has it.
    pub fn for_channel(&self, channel: Channel) -> Option<KeySet<'a>> {
        if channel == Channel::Stable { self.stable } else { self.prerelease }
    }

    pub fn any(&self) -> bool { self.stable.is_some() || self.prerelease.is_some() }
}

fn decode(signature: &str, length: usize) -> Option<Vec<u8>> {
    // STANDARD requires canonical padding and trailing bits.
    let decoded = STANDARD.decode(signature).ok()?;
    (decoded.len() == length).then_some(decoded)
}

/// Only the embedded pins determine which signatures are required.
fn signed(bytes: &[u8], signature: &str, key: &str, ml: Option<(&str, &str)>) -> Option<()> {
    let key = VerifyingKey::from_bytes(&STANDARD.decode(key).ok()?.try_into().ok()?).ok()?;
    let sig = Signature::from_slice(&decode(signature, 64)?).ok()?;
    let message = [b"remote-release-manifest-v1\n".as_slice(), bytes].concat();
    key.verify_strict(&message, &sig).ok()?;
    if let Some((pin, signature)) = ml {
        let raw = STANDARD.decode(pin).ok()?;
        if raw.len() != 1952 { return None; }
        let sig = decode(signature, 3309)?;
        UnparsedPublicKey::new(&ML_DSA_65, raw).verify(&message, &sig).ok()?;
    }
    Some(())
}

/// The signed manifest for `version`, when its signature and every signed field check out. The channel must agree
/// with the version's suffix, and with GitHub's pre-release flag when `prerelease` gives it, so a signed dev can't be
/// relabelled stable.
fn authenticate(product: &Product, bytes: &[u8], signature: &str, key: &str, ml: Option<(&str, &str)>, version: &str, prerelease: Option<bool>) -> Option<(Manifest, Channel)> {
    signed(bytes, signature, key, ml)?;
    let m: Manifest = serde_json::from_slice(bytes).ok()?;
    let hash = |s: &str| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
    let pre = version.split_once('-').map_or("", |(_, pre)| pre);
    let channel = channel::agrees(&m.channel, pre, prerelease)?;
    (m.schema == 1 && m.product == product.id && m.version == version && m.protocol >= 1 && m.data_schema >= 1 &&
        hash(&m.engine_commit) && hash(&m.commit) && m.files.len() == 1).then_some((m, channel))
}

async fn read(product: &Product, tls: &ClientConfig, url: &str, accept: &str, token: Option<&str>, max: usize) -> Result<Vec<u8>, String> {
    let client = reqwest::Client::builder().tls_backend_preconfigured(tls.clone()).https_only(true).user_agent(product.agent)
        .timeout(Duration::from_secs(90)).build().map_err(|_| "Cannot initialize HTTPS.")?;
    let mut request = client.get(url).header("Accept", accept);
    if let Some(token) = token { request = request.bearer_auth(token); }
    let mut response = request.send().await.and_then(|r| r.error_for_status()).map_err(|_| "Release asset unavailable.")?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "Download interrupted.")? {
        if bytes.len() + chunk.len() > max { return Err("Release asset too large.".into()); }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn check(file: &File, bytes: &[u8]) -> bool {
    file.size == bytes.len() && format!("{:x}", Sha256::digest(bytes)) == file.sha256
}

/// The installer of `release`, once its signed manifest checks out and GitHub lists the same installer. Everything it needs
/// is in `release`, so it makes no request.
pub fn verify(product: &'static Product, tls: Arc<ClientConfig>, repo: &str, release: &Release<'_>, version: &str,
    trust: &Trust<'_>) -> Result<Installer, String> {
    // The key set comes from the channel the version names. authenticate then requires the signed manifest to name
    // that same channel, so the set that verified it is always the set of the manifest's own channel.
    if version_of(release.tag_name) != Some(version) { return Err("Invalid release version.".into()); }
    let version_channel = channel::of_version(version.split_once('-').map_or("", |(_, pre)| pre)).ok_or("Invalid release version.")?;
    let set = trust.for_channel(version_channel).ok_or("No trusted key for this channel.")?;
    let page = format!("https://github.com/{repo}/releases/tag/{}", release.tag_name);
    if release.html_url != page { return Err("Invalid release origin.".into()); }
    let prefix = format!("https://api.github.com/repos/{repo}/releases/assets/");
    let mut matches = release.assets.iter().filter(|a| a.name == product.installer);
    let exe = matches.next().ok_or("Invalid release asset.")?;
    if matches.next().is_some() || !exe.url.strip_prefix(&prefix).is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())) {
        return Err("Invalid release asset.".into());
    }
    let record: Record = serde_json::from_slice(&record_in(release.body.unwrap_or_default())?).map_err(|_| BAD_RECORD)?;
    let ml = match set.ml {
        Some(pin) => Some((pin, record.mldsa65.as_deref().ok_or("Untrusted release.")?)),
        None => None,
    };
    let (m, channel) = authenticate(product, record.manifest.as_bytes(), &record.ed25519, set.ed, ml, version, Some(release.prerelease)).ok_or("Untrusted release.")?;
    if channel != version_channel { return Err("Untrusted release.".into()); }
    let file = m.files.into_iter().next().filter(|f| f.name == product.installer).ok_or("Missing signed file.")?;
    if exe.size == 0 || exe.size != file.size || exe.digest.as_deref() != Some(&format!("sha256:{}", file.sha256)) {
        return Err("Release metadata mismatch.".into());
    }
    if exe.size > 256 * 1024 * 1024 { return Err("Installer too large.".into()); }
    Ok(Installer { version: version.to_owned(), page, protocol: m.protocol, channel, data_schema: m.data_schema, asset: exe.url.clone(), file, product, tls })
}

impl Installer {
    pub async fn download(&self, token: Option<&str>) -> Result<(tempfile::TempDir, PathBuf), String> {
        use std::io::Write;
        let bytes = read(self.product, &self.tls, &self.asset, "application/octet-stream", token, self.file.size).await?;
        if !check(&self.file, &bytes) { return Err("Installer integrity check failed.".into()); }
        let dir = tempfile::Builder::new().prefix(self.product.temp_prefix).tempdir().map_err(|_| "Cannot prepare update.")?;
        let path = dir.path().join("Remote-setup.exe");
        std::fs::File::create_new(&path).and_then(|mut f| f.write_all(&bytes)).map_err(|_| "Cannot save update.")?;
        Ok((dir, path))
    }
}

#[derive(Deserialize)]
struct Listed {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    body: Option<String>,
    #[serde(default)]
    assets: Vec<Asset>,
}

/// A version's place in line: a full release sits after its own Dev builds, which count up.
fn order(version: &str) -> Option<(u64, u64, u64, bool, u64)> {
    if !channel::canonical_version(version) { return None; }
    let (core, pre) = version.split_once('-').unwrap_or((version, ""));
    channel::of_version(pre)?;
    let mut parts = core.split('.').map(|p| p.parse::<u64>().ok());
    let number = pre.split_once('.').map_or(Some(0), |(_, n)| n.parse().ok())?;
    Some((parts.next()??, parts.next()??, parts.next()??, pre.is_empty(), number))
}

/// The published releases newer than `current` that `following` takes, newest first, with their versions.
fn newer_than(current: &str, following: Channel, list: Vec<Listed>) -> Vec<(String, Listed)> {
    let Some(now) = order(current) else { return Vec::new() };
    let mut found: Vec<_> = list.into_iter().filter_map(|r| {
        let version = version_of(&r.tag_name)?.to_owned();
        let at = order(&version)?;
        let channel = channel::of_version(version.split_once('-').map_or("", |(_, pre)| pre))?;
        (!r.draft && at > now && following.accepts(channel) && r.prerelease == (channel != Channel::Stable)).then_some((at, version, r))
    }).collect();
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().map(|(_, version, r)| (version, r)).collect()
}

/// The newest verified release after `current`, or None when `current` is the newest. An error means a newer release
/// exists and none could be verified, or the list couldn't be read.
pub async fn newer(product: &'static Product, tls: Arc<ClientConfig>, repo: &str, current: &str, following: Channel,
    trust: &Trust<'_>, token: Option<&str>) -> Result<Option<Installer>, String> {
    let url = format!("https://api.github.com/repos/{repo}/releases?per_page=100");
    let bytes = read(product, &tls, &url, "application/vnd.github+json", token, 4 * 1024 * 1024).await
        .map_err(|_| "Couldn't check for updates. Check the internet connection and try again.")?;
    let list: Vec<Listed> = serde_json::from_slice(&bytes).map_err(|_| "GitHub sent an answer that couldn't be read.")?;
    let mut failed = None;
    for (version, r) in newer_than(current, following, list).into_iter().take(3) {
        let release = Release { tag_name: &r.tag_name, html_url: &r.html_url, prerelease: r.prerelease, body: r.body.as_deref(), assets: &r.assets };
        match verify(product, tls.clone(), repo, &release, &version, trust) {
            Ok(installer) => return Ok(Some(installer)),
            Err(e) => failed = failed.or(Some(e)),
        }
    }
    failed.map_or(Ok(None), Err)
}

/// Removes update folders that earlier runs left behind (the installer needs its folder after the app exits).
/// Only real directories with the app's own prefix directly inside `temp` are touched; links and junctions are skipped
/// and never followed. Errors, such as an installer that is still running, are ignored.
fn clean_stale_in(temp: &std::path::Path, prefix: &str) {
    let Ok(entries) = std::fs::read_dir(temp) else { return };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(prefix) { continue; }
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        #[cfg(windows)]
        let link = { use std::os::windows::fs::MetadataExt; meta.file_attributes() & 0x400 != 0 }; // REPARSE_POINT
        #[cfg(not(windows))]
        let link = meta.file_type().is_symlink();
        if !meta.is_dir() || link { continue; }
        // A directory prefix alone is not proof that every file inside it belongs to us.
        let Ok(entries) = std::fs::read_dir(&path) else { continue };
        let mut entries = entries.take(2);
        let Some(Ok(file)) = entries.next() else { continue };
        if entries.next().is_some() || file.file_name() != "Remote-setup.exe" ||
            !file.file_type().is_ok_and(|kind| kind.is_file()) { continue; }
        if std::fs::remove_file(file.path()).is_ok() { let _ = std::fs::remove_dir(&path); }
    }
}

pub fn clean_stale(product: &Product) { clean_stale_in(&std::env::temp_dir(), product.temp_prefix); }

#[test]
fn stale_update_folders_are_removed_safely() {
    const TEMP_PREFIX: &str = CONNECT.temp_prefix;
    let root = tempfile::tempdir().unwrap();
    let servers = root.path().join(format!("{}abc", SERVER.temp_prefix));
    std::fs::create_dir(&servers).unwrap();
    std::fs::write(servers.join("Remote-setup.exe"), b"x").unwrap();
    let stale = root.path().join(format!("{TEMP_PREFIX}abc"));
    std::fs::create_dir(&stale).unwrap();
    std::fs::write(stale.join("Remote-setup.exe"), b"x").unwrap();
    let shared = root.path().join(format!("{TEMP_PREFIX}unrelated"));
    std::fs::create_dir(&shared).unwrap();
    std::fs::write(shared.join("keep"), b"x").unwrap();
    let other = root.path().join("someone-else");
    std::fs::create_dir(&other).unwrap();
    let lookalike = root.path().join(format!("{TEMP_PREFIX}file"));
    std::fs::write(&lookalike, b"x").unwrap();
    let target = root.path().join("target");
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("keep"), b"x").unwrap();
    let link = root.path().join(format!("{TEMP_PREFIX}link"));
    let linked = if cfg!(windows) {
        std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(&target)
            .stdout(std::process::Stdio::null()).status().map(|s| s.success()).unwrap_or(false)
    } else { false };
    clean_stale_in(root.path(), TEMP_PREFIX);
    assert!(!stale.exists(), "stale update folder removed");
    assert!(servers.exists(), "the other app's download is left alone");
    assert!(shared.join("keep").exists());
    assert!(other.exists() && lookalike.exists(), "unrelated entries stay");
    assert!(target.join("keep").exists(), "a junction is never followed");
    if linked { assert!(link.exists(), "the junction itself is left alone"); }
}

#[test]
fn each_channel_has_its_own_key_set() {
    let trust = Trust { stable: Trust::pins(Some("s"), Some("sm")), prerelease: Trust::pins(Some("p"), Some("pm")) };
    assert_eq!(trust.for_channel(Channel::Stable).map(|k| (k.ed, k.ml)), Some(("s", Some("sm"))));
    assert_eq!(trust.for_channel(Channel::Dev).map(|k| (k.ed, k.ml)), Some(("p", Some("pm"))));
    // Without pre-release keys, Dev releases have no key set at all.
    let stable_only = Trust { stable: Trust::pins(Some("s"), None), prerelease: Trust::pins(None, Some("pm")) };
    assert!(stable_only.any() && stable_only.for_channel(Channel::Dev).is_none());
    assert!(Trust::pins(Some(""), Some("m")).is_none(), "an ML-DSA pin alone trusts nothing");
    assert_eq!(Trust::pins(Some("e"), Some("")).map(|k| k.ml), Some(None), "an empty ML-DSA pin means Ed25519 only");
    assert!(!Trust::default().any());
}

#[test]
fn signed_metadata_and_file_integrity() {
    use ed25519_dalek::{Signer, SigningKey};
    let signing = SigningKey::from_bytes(&[42; 32]);
    let key = STANDARD.encode(signing.verifying_key().as_bytes());
    let bytes = serde_json::to_vec(&serde_json::json!({
        "schema":1,"product":"remote","version":"1.2.3","channel":"stable",
        "engineCommit":"a".repeat(40),"commit":"b".repeat(40),
        "files":[{"name":"Remote-Connect-Setup-x64.exe","size":1,"sha256":"b"}]
    })).unwrap();
    let signature = STANDARD.encode(signing.sign(&[b"remote-release-manifest-v1\n".as_slice(), &bytes].concat()).to_bytes());
    assert_eq!(authenticate(&CONNECT, &bytes, &signature, &key, None, "1.2.3", None).map(|(m, _)| (m.protocol, m.data_schema)), Some((1, 1)), "older manifests speak protocol 1 and read data schema 1");
    assert!(authenticate(&CONNECT, &bytes, &signature, &key, None, "1.2.4", None).is_none());
    assert!(authenticate(&CONNECT, b"{}", &signature, &key, None, "1.2.3", None).is_none());
    let sign = |value: serde_json::Value| {
        let bytes = serde_json::to_vec(&value).unwrap();
        let signature = STANDARD.encode(signing.sign(&[b"remote-release-manifest-v1\n".as_slice(), &bytes].concat()).to_bytes());
        authenticate(&CONNECT, &bytes, &signature, &key, None, "1.2.3", None).map(|(m, _)| m.protocol)
    };
    let mut manifest: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    manifest["protocol"] = 2.into();
    assert_eq!(sign(manifest.clone()), Some(2));
    manifest["protocol"] = 0.into();
    assert_eq!(sign(manifest), None);
    // A validly signed manifest is still rejected when any signed field is wrong.
    let tamper = |edit: &dyn Fn(&mut serde_json::Value)| {
        let mut m: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        edit(&mut m);
        sign(m)
    };
    assert_eq!(tamper(&|_| {}), Some(1), "the untouched manifest is accepted");
    assert_eq!(tamper(&|m| m["channel"] = "development".into()), None, "channel");
    assert_eq!(tamper(&|m| m["channel"] = "dev".into()), None, "a stable version relabelled dev");
    assert_eq!(tamper(&|m| m["dataSchema"] = 0.into()), None, "data schema");
    assert_eq!(tamper(&|m| m["product"] = "other".into()), None, "product");
    assert_eq!(tamper(&|m| m["product"] = "remote-server".into()), None, "the server's manifest never stands for the host's");
    assert_eq!(tamper(&|m| m["schema"] = 2.into()), None, "schema");
    assert_eq!(tamper(&|m| { m["files"].as_array_mut().unwrap().pop(); }), None, "fewer files");
    assert_eq!(tamper(&|m| { let f = m["files"][0].clone(); m["files"].as_array_mut().unwrap().push(f); }), None, "more files");
    let other_key = STANDARD.encode(SigningKey::from_bytes(&[7; 32]).verifying_key().as_bytes());
    assert!(authenticate(&CONNECT, &bytes, &signature, &other_key, None, "1.2.3", None).is_none(), "signing key");
    // Channel and version suffix must agree, and GitHub's pre-release flag with them.
    let release = |channel: &str, version: &str, prerelease: Option<bool>| {
        let mut m: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        m["channel"] = channel.into();
        m["version"] = version.into();
        m["dataSchema"] = 3.into();
        let bytes = serde_json::to_vec(&m).unwrap();
        let signature = STANDARD.encode(signing.sign(&[b"remote-release-manifest-v1\n".as_slice(), &bytes].concat()).to_bytes());
        authenticate(&CONNECT, &bytes, &signature, &key, None, version, prerelease).map(|(m, c)| (c, m.data_schema))
    };
    assert_eq!(release("dev", "1.3.0-dev.2", Some(true)), Some((Channel::Dev, 3)));
    assert_eq!(release("experimental", "1.3.0-experimental.9", Some(true)), None);
    assert_eq!(release("stable", "1.3.0-dev.2", Some(true)), None, "a signed dev relabelled stable");
    assert_eq!(release("stable", "1.3.0-experimental.1", None), None);
    assert_eq!(release("dev", "1.3.0-experimental.1", Some(true)), None);
    assert_eq!(release("dev", "1.3.0-dev.2", Some(false)), None, "dev published as a full release");
    assert_eq!(release("stable", "1.3.0", Some(true)), None, "stable published as a pre-release");
    assert_eq!(release("dev", "1.3.0-rc.1", Some(true)), None, "a suffix of no channel");
    let file = File {name:"setup".into(),size:2,sha256:format!("{:x}",Sha256::digest(b"ok"))};
    assert!(check(&file,b"ok") && !check(&file,b"no"));
}

/// A manifest and signature made by the release flow itself (release-manifest.mjs: buildManifest, then
/// signManifest with Node's Ed25519) for the PKCS #8 key whose seed is 32 bytes of 0x11.
#[test]
fn node_signed_manifest_verifies_strictly() {
    use ed25519_dalek::{Signer, SigningKey, Verifier};
    const KEY: &str = "0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc=";
    const SIG: &str = "b6gzCCqob4uniS/w4F1qzs/aUe2PpFzFhfs1HZ1iZ3G9PHMwjstUDLzo+ZMZQcKvSVmPDb18G+FeRjDJfhfvBw==";
    let bytes = concat!(
        "{\n",
        "  \"schema\": 1,\n",
        "  \"product\": \"remote\",\n",
        "  \"channel\": \"stable\",\n",
        "  \"version\": \"1.2.3\",\n",
        "  \"commit\": \"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\n",
        "  \"engineCommit\": \"cccccccccccccccccccccccccccccccccccccccc\",\n",
        "  \"protocol\": 1,\n",
        "  \"files\": [\n",
        "    {\n",
        "      \"name\": \"Remote-Connect-Setup-x64.exe\",\n",
        "      \"size\": 9,\n",
        "      \"sha256\": \"9c0d294c05fc1d88d698034609bb81c0c69196327594e4c69d2915c80fd9850c\"\n",
        "    }\n",
        "  ]\n",
        "}\n",
    ).as_bytes();
    let accept = |bytes: &[u8], sig: &str, key: &str| authenticate(&CONNECT, bytes, sig, key, None, "1.2.3", Some(false)).map(|(m, _)| (m.protocol, m.files.len()));
    assert_eq!(accept(bytes, SIG, KEY), Some((1, 1)), "Node's signature verifies");
    assert_eq!(accept(bytes, &format!(" {SIG}"), KEY), None);
    assert_eq!(accept(bytes, &format!("{SIG}\n"), KEY), None);
    assert!(signed(bytes, SIG, KEY, Some((&STANDARD.encode([0; 1952]), "AA=="))).is_none());
    // Ed25519 is deterministic: the same seed gives the same key and the same signature here.
    let signing = SigningKey::from_bytes(&[0x11; 32]);
    let context = |bytes: &[u8]| [b"remote-release-manifest-v1\n".as_slice(), bytes].concat();
    assert_eq!(STANDARD.encode(signing.verifying_key().as_bytes()), KEY);
    assert_eq!(STANDARD.encode(signing.sign(&context(bytes)).to_bytes()), SIG);
    // Any flipped signature bit, or one more signed byte that still parses as the same JSON, is rejected.
    let raw = STANDARD.decode(SIG).unwrap();
    for i in [0, 31, 32, 63] {
        let mut s = raw.clone();
        s[i] ^= 1;
        assert_eq!(accept(bytes, &STANDARD.encode(&s), KEY), None, "signature byte {i}");
    }
    let spaced = [bytes, b" "].concat();
    assert!(serde_json::from_slice::<serde_json::Value>(&spaced).is_ok());
    assert_eq!(accept(&spaced, SIG, KEY), None, "signed bytes");
    // The signature covers the context prefix: one over the bare manifest is not accepted.
    assert_eq!(accept(bytes, &STANDARD.encode(signing.sign(bytes).to_bytes()), KEY), None, "context");
    // Non-canonical s (s + l, the group order added) is rejected.
    const L: [u8; 32] = [0xed, 0xd3, 0xf5, 0x5c, 0x1a, 0x63, 0x12, 0x58, 0xd6, 0x9c, 0xf7, 0xa2, 0xde, 0xf9, 0xde, 0x14,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10];
    let mut high = raw.clone();
    let mut carry = 0u16;
    for (b, l) in high[32..].iter_mut().zip(L) { let v = *b as u16 + l as u16 + carry; *b = v as u8; carry = v >> 8; }
    assert_eq!(carry, 0);
    assert_eq!(accept(bytes, &STANDARD.encode(&high), KEY), None, "non-canonical s");
    // A small-order (weak) key: the identity point with R = identity and s = 0 passes the lax check for any
    // message, and the strict check refuses it.
    let mut weak = [0u8; 32];
    weak[0] = 1;
    let forged = [weak, [0; 32]].concat();
    assert!(VerifyingKey::from_bytes(&weak).unwrap().verify(&context(bytes), &Signature::from_slice(&forged).unwrap()).is_ok());
    assert_eq!(accept(bytes, &STANDARD.encode(&forged), &STANDARD.encode(weak)), None, "weak key");
    // Keys that are not 32 bytes, or not a curve point, are rejected.
    assert_eq!(accept(bytes, SIG, &STANDARD.encode(&STANDARD.decode(KEY).unwrap()[..31])), None, "short key");
    let off_curve = (2u8..).map(|y| { let mut k = [0u8; 32]; k[0] = y; k }).find(|k| VerifyingKey::from_bytes(k).is_err()).unwrap();
    assert_eq!(accept(bytes, SIG, &STANDARD.encode(off_curve)), None, "off-curve key");
}

#[test]
fn only_newer_releases_of_the_followed_channel_are_offered() {
    let release = |tag: &str, draft: bool, prerelease: bool| Listed { tag_name: tag.into(), html_url: String::new(), draft, prerelease, body: None, assets: Vec::new() };
    let list = || vec![
        release("v0.1.0", false, false), release("v0.2.0", false, false), release("v0.3.0", true, false),
        release("v0.2.1-dev.3", false, true), release("v0.2.1-dev.10", false, true), release("v0.9.0-dev.1", false, false),
        release("v1.0.0-rc.1", false, true), release("connect-v3.0.0", false, false), release("server-v3.0.0", false, false), release("2.0.0", false, false),
    ];
    let versions = |current: &str, following| newer_than(current, following, list()).into_iter().map(|(v, _)| v).collect::<Vec<_>>();
    assert_eq!(versions("0.1.0", Channel::Stable), ["0.2.0"], "no drafts, pre-releases, mislabelled or unknown tags");
    assert_eq!(versions("0.1.0", Channel::Dev), ["0.2.1-dev.10", "0.2.1-dev.3", "0.2.0"]);
    assert_eq!(versions("0.2.1-dev.3", Channel::Dev), ["0.2.1-dev.10"]);
    assert!(versions("0.2.0", Channel::Stable).is_empty());
    assert!(order("0.2.1") > order("0.2.1-dev.10"), "a full release follows its Dev builds");
}

/// protocol/ is the same in both repositories, and the dashboard's own copy of these rules is tested against it too.
#[test]
fn releases_match_the_protocol_folder() {
    let shared: serde_json::Value = serde_json::from_str(include_str!("../../../protocol/protocol.json")).unwrap();
    let releases = &shared["releases"];
    for (name, product) in [("connect", &CONNECT), ("server", &SERVER)] {
        assert_eq!(releases["products"][name]["product"], product.id);
        assert_eq!(releases["products"][name]["installer"], product.installer);
    }
    assert_eq!(releases["signatureContext"], "remote-release-manifest-v1\n");
    assert_eq!(releases["recordPrefix"], RECORD_PREFIX);
    assert_eq!(releases["recordSuffix"], RECORD_SUFFIX);
    assert_eq!(releases["recordMark"], RECORD_MARK);
    assert_eq!(releases["recordMaxBytes"], MAX_RECORD);
    let list = |name: &str| releases[name].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect::<Vec<_>>();
    for version in list("versions") {
        assert_eq!(version_of(&format!("v{version}")), Some(version.as_str()));
        assert_eq!(version_of(&version), None, "{version} without the v");
    }
    for version in list("notVersions") { assert_eq!(version_of(&format!("v{version}")), None, "{version}"); }
}

#[test]
fn release_notes_hold_exactly_one_record() {
    let shared: serde_json::Value = serde_json::from_str(include_str!("../../../protocol/release-notes.json")).unwrap();
    for case in shared.as_array().unwrap() {
        let got = record_in(case["notes"].as_str().unwrap()).map(|b| String::from_utf8(b).unwrap());
        assert_eq!(got.as_deref().map_err(|e| *e), case["record"].as_str().ok_or_else(|| case["error"].as_str().unwrap()), "{}", case["name"]);
    }
    // The limit is on the record itself, to the byte.
    let line = |size: usize| format!("Notes\n\n{RECORD_PREFIX}{}{RECORD_SUFFIX}\n", STANDARD.encode(vec![b'a'; size]));
    assert_eq!(record_in(&line(MAX_RECORD)).map(|b| b.len()), Ok(MAX_RECORD));
    for size in [MAX_RECORD + 1, MAX_RECORD + 2, MAX_RECORD + 3, MAX_RECORD * 2] { assert_eq!(record_in(&line(size)), Err(LARGE_RECORD), "{size}"); }
}
