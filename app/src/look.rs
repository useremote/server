//! How the window looks, and whether the app looks for updates by itself. Only this app uses them, so they are kept
//! beside the app's own files (`window.json`) and not in the server's settings, which the dashboard and the CLI share.
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use remote_ui::Appearance;
use serde_json::{Map, Value};

/// `%APPDATA%\<app id>\window.json`. The uninstaller removes the folder with the app's data.
pub fn file() -> Option<PathBuf> {
    let base = if cfg!(windows) { std::env::var_os("APPDATA")? } else { std::env::var_os("XDG_CONFIG_HOME")? };
    Some(PathBuf::from(base).join(crate::APP_ID).join("window.json"))
}

fn read(path: &Path) -> Map<String, Value> {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// The saved appearance. System when nothing was saved, or nothing this version knows.
pub fn load(path: &Path) -> Appearance {
    Appearance::parse(read(path).get("appearance").and_then(Value::as_str).unwrap_or_default())
}

/// Whether the app looks for updates by itself. On until someone switched it off.
pub fn auto_update(path: &Path) -> bool {
    read(path).get("checkForUpdates").and_then(Value::as_bool).unwrap_or(true)
}

pub fn save(path: &Path, appearance: Appearance) -> Result<(), String> {
    put(path, "appearance", appearance.name().into())
}

pub fn save_auto_update(path: &Path, on: bool) -> Result<(), String> {
    put(path, "checkForUpdates", on.into())
}

/// Saves one field, whole or not at all, and keeps what else the file holds.
fn put(path: &Path, key: &str, value: Value) -> Result<(), String> {
    // Commands run on their own threads.
    static WRITING: Mutex<()> = Mutex::new(());
    let _one = WRITING.lock().unwrap_or_else(PoisonError::into_inner);
    let mut all = read(path);
    all.insert(key.into(), value);
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(path.parent().unwrap_or(Path::new(".")))?;
        let new = path.with_extension("json.new");
        std::fs::write(&new, serde_json::to_vec_pretty(&all)?)?;
        std::fs::rename(&new, path)
    };
    write().map_err(|e| format!("Couldn't write {}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_damaged_and_unknown_files_follow_windows() {
        let dir = std::env::temp_dir().join(format!("remote-server-look-{}", std::process::id()));
        let path = dir.join("made").join("window.json");
        assert_eq!(load(&path), Appearance::System);
        for look in Appearance::ALL {
            save(&path, look).unwrap();
            assert_eq!(load(&path), look);
        }
        for text in ["", "{", "[]", "{}", r#"{"appearance":"sepia"}"#, r#"{"appearance":3}"#] {
            std::fs::write(&path, text).unwrap();
            assert_eq!(load(&path), Appearance::System, "{text}");
        }
        std::fs::write(&path, r#"{"appearance":"sepia","later":true}"#).unwrap();
        save(&path, Appearance::Dark).unwrap();
        assert_eq!(load(&path), Appearance::Dark);
        assert_eq!(read(&path)["later"], true, "a newer version's fields stay");
        assert!(auto_update(&path), "on until switched off");
        save_auto_update(&path, false).unwrap();
        assert!(!auto_update(&path) && load(&path) == Appearance::Dark);
        save(&path, Appearance::Light).unwrap();
        assert!(!auto_update(&path), "kept beside the appearance");
        save_auto_update(&path, true).unwrap();
        assert!(auto_update(&path));
        assert_eq!(std::fs::read_dir(path.parent().unwrap()).unwrap().count(), 1, "nothing is left beside it");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
