//! Stamps the version, app id and product name, and embeds the icon and Windows manifest.
//!
//! The installer bundler (scripts/bundle.mjs) reads tauri.conf.json and merges TAURI_CONFIG over it, so this reads
//! the same two, and the app and its installer always agree.
fn main() {
    println!("cargo:rerun-if-env-changed=TAURI_CONFIG");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=app.rc");
    println!("cargo:rerun-if-changed=version.rc");
    println!("cargo:rerun-if-changed=app.manifest");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    let mut config: serde_json::Value = serde_json::from_str(&std::fs::read_to_string("tauri.conf.json").expect("tauri.conf.json")).expect("tauri.conf.json is JSON");
    if let Ok(raw) = std::env::var("TAURI_CONFIG") {
        if let Ok(serde_json::Value::Object(stamp)) = serde_json::from_str(&raw) {
            for (key, value) in stamp {
                config[key] = value;
            }
        }
    }
    let text = |key: &str| config[key].as_str().unwrap_or_else(|| panic!("tauri.conf.json has no {key}")).to_owned();
    println!("cargo:rustc-env=REMOTE_VERSION={}", text("version"));
    println!("cargo:rustc-env=REMOTE_APP_ID={}", text("identifier"));
    println!("cargo:rustc-env=REMOTE_PRODUCT_NAME={}", text("productName"));
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        embed_resource::compile("app.rc", version_info(&text("version"), "Remote Server", "Remote Server.exe")).manifest_required().expect("app.rc");
    }
}

/// What version.rc says about the program. 1.0.1-dev.289 is 1.0.1.289 in the numbers, which take no text.
fn version_info(version: &str, description: &str, file: &str) -> Vec<String> {
    let (release, build) = version.split_once('-').unwrap_or((version, "0"));
    let build: u16 = build.rsplit('.').next().and_then(|n| n.parse().ok()).unwrap_or(0);
    let text = |name: &str, value: &str| format!("{name}=\"{value}\"");
    vec![
        format!("APP_VERSION_NUMBERS={},{build}", release.replace('.', ",")),
        text("APP_VERSION", version),
        text("APP_DESCRIPTION", description),
        text("APP_PRODUCT", "Remote Server"),
        text("APP_FILE", file),
    ]
}
