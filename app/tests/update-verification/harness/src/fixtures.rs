//! Runs every release that ../run.mjs wrote (REMOTE_UPDATE_FIXTURES) through the real `verify` and, when it
//! passes, `Installer::download` and `clean_stale`, as Remote Server. Each case lists the outcome it expects: "ok" or the
//! exact error the updater returns.
use crate::{Asset, KeySet, Release, SERVER, Trust, clean_stale, verify};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixtures {
    repo: String,
    public_key: String,
    ml_public_key: String,
    prerelease_public_key: String,
    prerelease_ml_public_key: String,
    token: String,
    /// The disposable folder everything lives in. The process temp folder must be inside it.
    root: String,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    version: String,
    release: serde_json::Value,
    /// URL to base64 bytes: what the fake GitHub serves.
    serve: BTreeMap<String, String>,
    #[serde(default)]
    legacy: bool,
    /// A client built without the pre-release key set.
    #[serde(default)]
    no_prerelease: bool,
    verify: String,
    protocol: Option<u32>,
    download: Option<Download>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Download {
    expect: String,
    sha256: Option<String>,
}

/// What the updater reads of a release in GitHub's list.
#[derive(Deserialize)]
struct GitHubRelease {
    #[serde(default)]
    assets: Vec<Asset>,
    tag_name: String,
    html_url: String,
    #[serde(default)]
    prerelease: bool,
}

/// fake-reqwest makes no connections, so this trusts nothing.
fn client_config() -> std::sync::Arc<rustls::ClientConfig> {
    let provider = std::sync::Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    std::sync::Arc::new(rustls::ClientConfig::builder_with_provider(provider).with_safe_default_protocol_versions().unwrap()
        .with_root_certificates(rustls::RootCertStore::empty()).with_no_client_auth())
}

fn staged(temp: &Path) -> Vec<String> {
    std::fs::read_dir(temp).map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with("remote-server-update-")).collect()).unwrap_or_default()
}

fn fail(failures: &mut Vec<String>, case: &str, what: String) { failures.push(format!("{case}: {what}")); }

#[test]
fn signed_release_fixtures() {
    let Ok(path) = std::env::var("REMOTE_UPDATE_FIXTURES") else {
        panic!("REMOTE_UPDATE_FIXTURES is not set. Run: node app/tests/update-verification/run.mjs");
    };
    let f: Fixtures = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    // download() stages in, and clean_stale() deletes from, the process temp folder. Refuse to run unless the runner
    // pointed it inside the disposable root, so this test never touches the real temp folder.
    let root = Path::new(&f.root).canonicalize().unwrap();
    let temp = std::env::temp_dir().canonicalize().unwrap();
    assert!(temp.starts_with(&root) && temp != root, "temp folder {temp:?} is not isolated inside {root:?}");
    std::fs::write(temp.join("unrelated-sentinel"), b"keep").unwrap();

    let rt = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
    let asset_api = format!("https://api.github.com/repos/{}/releases/assets/", f.repo);
    let records = format!("https://api.github.com/repos/{}/contents/", f.repo);
    let mut failures: Vec<String> = Vec::new();
    for case in &f.cases {
        let release: GitHubRelease = serde_json::from_value(case.release.clone()).unwrap();
        let serve = case.serve.iter().map(|(u, b)| (u.clone(), STANDARD.decode(b).unwrap())).collect();
        reqwest::fake::serve(serve);
        let trust = Trust {
            stable: Some(KeySet { ed: &f.public_key, ml: (!case.legacy).then_some(f.ml_public_key.as_str()) }),
            prerelease: (!case.no_prerelease).then_some(KeySet { ed: &f.prerelease_public_key, ml: (!case.legacy).then_some(f.prerelease_ml_public_key.as_str()) }),
        };
        let verified = rt.block_on(async {
            let release = Release { tag_name: &release.tag_name, html_url: &release.html_url, prerelease: release.prerelease, assets: &release.assets };
            verify(&SERVER, client_config(), &f.repo, &release, &case.version, &trust, Some(&f.token)).await
        });
        let outcome = match &verified { Ok(_) => "ok".to_owned(), Err(e) => e.clone() };
        let mut line = format!("{:<34} verify={outcome}", case.name);
        if outcome != case.verify { fail(&mut failures, &case.name, format!("verify gave {outcome:?}, expected {:?}", case.verify)); }
        let accepts = |r: &reqwest::Recorded, kind: &str| r.headers.iter().any(|(k, v)| k == "Accept" && v == kind);
        let check_requests = |stage: &str, failures: &mut Vec<String>| {
            // The log keeps verify's one request, for the record, before the download's.
            for r in reqwest::fake::requests().into_iter().skip(usize::from(stage != "verify")) {
                if !r.https_only || r.user_agent.as_deref() != Some("Remote-server") || r.bearer.as_deref() != Some(f.token.as_str())
                    || !match stage {
                        "verify" => r.url == format!("{records}{}.json?ref=updates", release.tag_name) && accepts(&r, "application/vnd.github.raw+json"),
                        _ => r.url.starts_with(&asset_api) && accepts(&r, "application/octet-stream"),
                    } {
                    failures.push(format!("{}: {stage} made an unexpected request {r:?}", case.name));
                }
            }
        };
        check_requests("verify", &mut failures);
        if let Ok(installer) = verified {
            if Some(installer.protocol) != case.protocol { fail(&mut failures, &case.name, format!("protocol {} expected {:?}", installer.protocol, case.protocol)); }
            if installer.version != case.version || !installer.page.ends_with(&format!("/releases/tag/{}", release.tag_name)) {
                fail(&mut failures, &case.name, "installer version or page is wrong".into());
            }
            if let Some(d) = &case.download {
                let before = staged(&temp);
                let result = rt.block_on(installer.download(Some(&f.token)));
                check_requests("download", &mut failures);
                let got = match result {
                    Ok((dir, file)) => {
                        let name = dir.path().file_name().unwrap().to_string_lossy().into_owned();
                        if dir.path().parent().map(|p| p.canonicalize().unwrap()) != Some(temp.clone()) || !name.starts_with("remote-server-update-") {
                            fail(&mut failures, &case.name, format!("staged outside the temp folder: {:?}", dir.path()));
                        }
                        if file != dir.path().join("Remote-setup.exe") { fail(&mut failures, &case.name, format!("staged as {file:?}")); }
                        let sha = format!("{:x}", Sha256::digest(std::fs::read(&file).unwrap()));
                        if Some(&sha) != d.sha256.as_ref() { fail(&mut failures, &case.name, format!("staged installer sha256 {sha}")); }
                        // What install_update does before exiting: keep the folder for the installer. The next start removes it.
                        let kept = dir.keep();
                        clean_stale(&SERVER);
                        if kept.exists() { fail(&mut failures, &case.name, "clean_stale left the kept update folder".into()); }
                        line += &format!(" download=ok staged={name}\\Remote-setup.exe sha256={}.. cleaned=yes", &sha[..12]);
                        "ok".to_owned()
                    }
                    Err(e) => {
                        if staged(&temp) != before { fail(&mut failures, &case.name, "a failed download left a staged folder".into()); }
                        line += &format!(" download={e}");
                        e
                    }
                };
                if got != d.expect { fail(&mut failures, &case.name, format!("download gave {got:?}, expected {:?}", d.expect)); }
            }
        }
        println!("{line}");
    }
    if !temp.join("unrelated-sentinel").exists() { failures.push("clean_stale removed an unrelated file".into()); }
    if !staged(&temp).is_empty() { failures.push(format!("update folders left behind: {:?}", staged(&temp))); }
    println!("{} cases, {} failures", f.cases.len(), failures.len());
    assert!(failures.is_empty(), "\n{}", failures.join("\n"));
}
