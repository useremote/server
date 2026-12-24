//! Lets `remote-server` run by name from any terminal: the `bin` folder beside the app in the user's PATH
//! (`Path` in HKCU\Environment). The installer runs the app with [`ADD`] after every install, and the uninstaller with
//! [`REMOVE`] before the files go, because NSIS cuts long values short.
//!
//! [`edit`] decides the new value and touches nothing else in it. [`apply`] writes it only after the old value was read
//! in full, so a PATH that can't be read or isn't understood stays as it is.

/// Hidden arguments of the app. They open no window.
pub const ADD: &str = "--path-add";
pub const REMOVE: &str = "--path-remove";

/// Registry types a PATH can have: REG_SZ and REG_EXPAND_SZ.
const TYPES: [u32; 2] = [1, 2];
const REG_EXPAND_SZ: u32 = 2;
/// The longest environment variable Windows takes, with its end mark.
const MAX_CHARS: usize = 32_767;
const SEPARATOR: u16 = b';' as u16;

/// A registry value as it is stored.
#[derive(Clone, Debug, PartialEq)]
struct Value {
    kind: u32,
    data: Vec<u8>,
}

#[derive(Debug, PartialEq)]
enum Edit {
    /// The value is already right.
    Keep,
    Write(Value),
    /// The folder was all the value held.
    Delete,
}

/// The same folder, however it was typed: any case, with or without quotes and a backslash at the end.
fn same_folder(entry: &[u16], folder: &str) -> bool {
    let plain = |s: &str| s.trim().trim_matches('"').trim_end_matches(['\\', '/']).to_lowercase();
    String::from_utf16(entry).is_ok_and(|entry| plain(&entry) == plain(folder))
}

/// PATH with `folder` in it once (`add`) or without it. Every other entry keeps its exact text and place. `None` is a
/// user without a PATH of their own.
fn edit(current: Option<&Value>, folder: &str, add: bool) -> Result<Edit, &'static str> {
    if folder.is_empty() || folder.contains([';', '"', '\0']) {
        return Err("The folder can't be an entry in PATH.");
    }
    let (kind, text) = match current {
        None => (REG_EXPAND_SZ, Vec::new()),
        Some(v) => {
            if !TYPES.contains(&v.kind) || v.data.len() % 2 != 0 {
                return Err("PATH isn't text.");
            }
            let mut text: Vec<u16> = v.data.chunks_exact(2).map(|b| u16::from_le_bytes([b[0], b[1]])).collect();
            while text.last() == Some(&0) {
                text.pop();
            }
            if text.contains(&0) {
                return Err("PATH has an end mark in the middle.");
            }
            (v.kind, text)
        }
    };
    let mut entries: Vec<&[u16]> = if text.is_empty() { Vec::new() } else { text.split(|c| *c == SEPARATOR).collect() };
    let new: Vec<u16> = folder.encode_utf16().collect();
    let found = entries.iter().any(|e| same_folder(e, folder));
    if found == add {
        return Ok(Edit::Keep);
    }
    if add {
        // Many PATHs end with a separator. It stays the last character.
        let at = if entries.last().is_some_and(|e| e.is_empty()) { entries.len() - 1 } else { entries.len() };
        entries.insert(at, &new);
    } else {
        entries.retain(|e| !same_folder(e, folder));
    }
    let text = entries.join(&SEPARATOR);
    if text.is_empty() {
        return Ok(Edit::Delete);
    }
    if add && text.len() >= MAX_CHARS {
        return Err("PATH is too long for another entry.");
    }
    Ok(Edit::Write(Value { kind, data: text.into_iter().chain([0]).flat_map(u16::to_le_bytes).collect() }))
}

/// Where PATH is kept. Every error is Windows' error number.
trait Store {
    /// `None` only when Windows says the value doesn't exist.
    fn read(&self) -> Result<Option<Value>, u32>;
    fn write(&self, value: &Value) -> Result<(), u32>;
    fn delete(&self) -> Result<(), u32>;
}

/// Adds or removes `folder`. Answers whether PATH changed.
fn apply(store: &impl Store, folder: &str, add: bool) -> Result<bool, String> {
    let current = store.read().map_err(|e| format!("Couldn't read PATH (error {e}), so it wasn't changed."))?;
    let changed = |r: Result<(), u32>| r.map(|_| true).map_err(|e| format!("Couldn't change PATH (error {e})."));
    match edit(current.as_ref(), folder, add)? {
        Edit::Keep => Ok(false),
        Edit::Write(value) => changed(store.write(&value)),
        Edit::Delete => changed(store.delete()),
    }
}

#[cfg(windows)]
mod registry {
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_SUCCESS},
        System::Registry::{HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW},
        UI::WindowsAndMessaging::{HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE},
    };

    use super::{Store, Value};

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain([0]).collect()
    }

    fn ok(code: u32) -> Result<(), u32> {
        if code == ERROR_SUCCESS { Ok(()) } else { Err(code) }
    }

    /// `Path` in an open registry key.
    pub struct Key(pub HKEY);

    impl Key {
        /// The user's own environment variables.
        pub fn environment() -> Result<Self, u32> {
            let mut key: HKEY = null_mut();
            // SAFETY: a NUL-terminated name, and the handle is written only on success.
            ok(unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, wide("Environment").as_ptr(), 0, KEY_QUERY_VALUE | KEY_SET_VALUE, &mut key) })?;
            Ok(Self(key))
        }
    }

    impl Drop for Key {
        fn drop(&mut self) {
            // SAFETY: the handle is open and closed only here.
            unsafe { RegCloseKey(self.0) };
        }
    }

    impl Store for Key {
        fn read(&self) -> Result<Option<Value>, u32> {
            let name = wide("Path");
            let mut data = vec![0u8; 4096];
            loop {
                let (mut kind, mut len) = (0u32, data.len() as u32);
                // SAFETY: the buffer is as long as stated. Windows writes no more, and says how much it needs instead.
                match unsafe { RegQueryValueExW(self.0, name.as_ptr(), null(), &mut kind, data.as_mut_ptr(), &mut len) } {
                    ERROR_SUCCESS => {
                        data.truncate(len as usize);
                        return Ok(Some(Value { kind, data }));
                    }
                    ERROR_FILE_NOT_FOUND => return Ok(None),
                    ERROR_MORE_DATA => data.resize((len as usize).max(data.len() * 2), 0),
                    e => return Err(e),
                }
            }
        }

        fn write(&self, value: &Value) -> Result<(), u32> {
            // SAFETY: the data is as long as stated and ends with a NUL character (edit).
            ok(unsafe { RegSetValueExW(self.0, wide("Path").as_ptr(), 0, value.kind, value.data.as_ptr(), value.data.len() as u32) })
        }

        fn delete(&self) -> Result<(), u32> {
            // SAFETY: a NUL-terminated name.
            ok(unsafe { RegDeleteValueW(self.0, wide("Path").as_ptr()) })
        }
    }

    /// Tells Explorer and other open programs to read the variables again, so new terminals have the new PATH.
    pub fn announce() {
        let what = wide("Environment");
        // SAFETY: the text lives through the call, which gives up on a window that doesn't answer.
        unsafe { SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, 0, what.as_ptr() as isize, SMTO_ABORTIFHUNG, 2000, null_mut()) };
    }
}

/// What the installer (`add`) and the uninstaller run.
#[cfg(windows)]
pub fn change(add: bool) -> Result<(), String> {
    let folder = crate::exe_dir().ok_or("Windows didn't say where the app is.")?.join("bin");
    if add && !folder.join("remote-server.cmd").is_file() {
        return Err(format!("{} has no remote-server.cmd.", folder.display()));
    }
    let folder = folder.to_str().ok_or("The folder can't be an entry in PATH.")?;
    let key = registry::Key::environment().map_err(|e| format!("Couldn't open the environment variables (error {e})."))?;
    if apply(&key, folder, add)? {
        registry::announce();
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn change(_: bool) -> Result<(), String> {
    Err("Only the Windows installer changes PATH.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const BIN: &str = r"C:\Users\Ann Lee\AppData\Local\Remote Server\bin";

    fn value(kind: u32, text: &str) -> Value {
        Value { kind, data: text.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect() }
    }

    fn added(kind: u32, text: &str) -> Edit {
        edit(Some(&value(kind, text)), BIN, true).unwrap()
    }

    #[test]
    fn adding_keeps_the_type_and_every_other_entry() {
        for kind in TYPES {
            for text in [r"C:\a", r"%USERPROFILE%\bin;C:\b", r"C:\a;;C:\a; C:\Spaced ;relative", "C:\\\u{fc}n\u{ef}\u{1f600}", r#""C:\quoted dir";C:\b"#] {
                assert_eq!(added(kind, text), Edit::Write(value(kind, &format!("{text};{BIN}"))), "{text}");
            }
            assert_eq!(added(kind, r"C:\a;"), Edit::Write(value(kind, &format!(r"C:\a;{BIN};"))), "a separator at the end stays there");
            assert_eq!(added(kind, ""), Edit::Write(value(kind, BIN)));
        }
        assert_eq!(edit(None, BIN, true), Ok(Edit::Write(value(REG_EXPAND_SZ, BIN))));
    }

    #[test]
    fn adding_twice_makes_no_duplicate() {
        for text in [BIN.to_string(), format!(r"C:\a;{BIN};C:\b"), format!(r"C:\a;{}\", BIN.to_uppercase()), format!(r#"C:\a; "{BIN}" "#)] {
            assert_eq!(added(2, &text), Edit::Keep, "{text}");
        }
        for near in [format!("{BIN}2"), format!(r"{BIN}\sub"), BIN.trim_end_matches(r"\bin").to_string()] {
            assert_eq!(added(2, &near), Edit::Write(value(2, &format!("{near};{BIN}"))), "{near} is another folder");
        }
    }

    #[test]
    fn removing_undoes_adding_exactly() {
        for kind in TYPES {
            for text in [r"C:\a", r"C:\a;", r"%A%;;C:\b;;", r"C:\a;C:\A;C:\a", ";"] {
                let Edit::Write(with) = added(kind, text) else { panic!("{text}") };
                assert_eq!(edit(Some(&with), BIN, false), Ok(Edit::Write(value(kind, text))), "{text}");
            }
        }
        let middle = format!(r"C:\a;{BIN};C:\b;{}\", BIN.to_lowercase());
        assert_eq!(edit(Some(&value(1, &middle)), BIN, false), Ok(Edit::Write(value(1, r"C:\a;C:\b"))));
    }

    #[test]
    fn removing_never_leaves_an_empty_value_or_touches_a_path_without_the_folder() {
        assert_eq!(edit(Some(&value(2, BIN)), BIN, false), Ok(Edit::Delete));
        for current in [None, Some(value(1, "")), Some(value(2, r"C:\a;C:\b")), Some(value(2, &format!("{BIN}2")))] {
            assert_eq!(edit(current.as_ref(), BIN, false), Ok(Edit::Keep));
        }
    }

    #[test]
    fn unpaired_surrogates_and_long_values_survive() {
        // Not valid Unicode, which Windows allows in a file name.
        let odd: Vec<u16> = [b'C' as u16, b':' as u16, 0xD800, SEPARATOR].into_iter().chain("x".repeat(20_000).encode_utf16()).collect();
        let bytes = |t: &[u16]| t.iter().flat_map(|c| c.to_le_bytes()).collect::<Vec<u8>>();
        // Stored without an end mark, as some programs do.
        let Edit::Write(new) = edit(Some(&Value { kind: 1, data: bytes(&odd) }), BIN, true).unwrap() else { panic!() };
        let expected: Vec<u16> = odd.iter().copied().chain(format!(";{BIN}\0").encode_utf16()).collect();
        assert_eq!(new, Value { kind: 1, data: bytes(&expected) });
    }

    #[test]
    fn a_path_that_isnt_understood_is_left_alone() {
        let text = value(1, r"C:\a");
        for bad in [Value { kind: 7, ..text.clone() }, Value { kind: 3, ..text.clone() }, Value { kind: 1, data: text.data[..5].to_vec() }, value(2, "C:\\a\0;C:\\b")] {
            for add in [true, false] {
                assert!(edit(Some(&bad), BIN, add).is_err(), "{bad:?}");
            }
        }
        let full = value(2, &"x".repeat(MAX_CHARS - BIN.len() - 1));
        assert!(edit(Some(&full), BIN, true).is_err(), "too long with the entry");
        let fits = value(2, &"x".repeat(MAX_CHARS - BIN.len() - 2));
        assert!(matches!(edit(Some(&fits), BIN, true), Ok(Edit::Write(_))));
        for folder in ["", r"C:\a;b\bin", "C:\\a\"b"] {
            assert!(edit(Some(&text), folder, true).is_err(), "{folder}");
        }
    }

    /// PATH in memory, with Windows' answers to each call and what was asked of it.
    struct Fake {
        value: RefCell<Option<Value>>,
        read: Result<(), u32>,
        write: Result<(), u32>,
        writes: RefCell<usize>,
    }

    impl Fake {
        fn new(value: Option<Value>) -> Self {
            Self { value: RefCell::new(value), read: Ok(()), write: Ok(()), writes: RefCell::new(0) }
        }

        fn set(&self, value: Option<Value>) -> Result<(), u32> {
            *self.writes.borrow_mut() += 1;
            self.write.map(|_| *self.value.borrow_mut() = value)
        }
    }

    impl Store for Fake {
        fn read(&self) -> Result<Option<Value>, u32> {
            self.read.map(|_| self.value.borrow().clone())
        }
        fn write(&self, value: &Value) -> Result<(), u32> {
            self.set(Some(value.clone()))
        }
        fn delete(&self) -> Result<(), u32> {
            self.set(None)
        }
    }

    #[test]
    fn install_upgrade_and_uninstall_leave_path_as_it_was() {
        for before in [None, Some(value(1, r"C:\a;C:\b;")), Some(value(2, r"%USERPROFILE%\x"))] {
            let store = Fake::new(before.clone());
            assert_eq!(apply(&store, BIN, true), Ok(true));
            assert_eq!(apply(&store, BIN, true), Ok(false), "an upgrade changes nothing");
            assert_eq!(*store.writes.borrow(), 1);
            assert_eq!(apply(&store, BIN, false), Ok(true));
            assert_eq!(apply(&store, BIN, false), Ok(false));
            assert_eq!(*store.value.borrow(), before);
        }
    }

    #[test]
    fn nothing_is_written_when_reading_fails() {
        for add in [true, false] {
            let store = Fake { read: Err(5), ..Fake::new(Some(value(2, BIN))) };
            assert!(apply(&store, BIN, add).unwrap_err().contains("wasn't changed"));
            let odd = Fake::new(Some(Value { kind: 4, data: vec![0; 4] }));
            assert!(apply(&odd, BIN, add).is_err());
            assert_eq!((*store.writes.borrow(), *odd.writes.borrow()), (0, 0));
        }
        let store = Fake { write: Err(5), ..Fake::new(None) };
        assert!(apply(&store, BIN, true).is_err(), "a refused write is said");
    }

    /// The registry calls against a private hive in a temp file, which no other program and no real key can see.
    #[cfg(windows)]
    #[test]
    fn the_registry_keeps_exactly_what_was_written() {
        use windows_sys::Win32::System::Registry::{KEY_ALL_ACCESS, REG_PROCESS_APPKEY, RegLoadAppKeyW};
        let dir = std::env::temp_dir().join(format!("remote-server-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        {
            let file: Vec<u16> = dir.join("hive").to_str().unwrap().encode_utf16().chain([0]).collect();
            let mut key = std::ptr::null_mut();
            // SAFETY: a NUL-terminated file name; the handle is closed by Key.
            let code = unsafe { RegLoadAppKeyW(file.as_ptr(), &mut key, KEY_ALL_ACCESS, REG_PROCESS_APPKEY, 0) };
            assert_eq!(code, 0);
            let key = registry::Key(key);
            assert_eq!(key.read(), Ok(None));
            assert_eq!(apply(&key, BIN, true), Ok(true));
            assert_eq!(key.read(), Ok(Some(value(REG_EXPAND_SZ, BIN))));
            assert_eq!(apply(&key, BIN, false), Ok(true));
            assert_eq!(key.read(), Ok(None), "the value is deleted, not emptied");
            // Longer than the first read, and than NSIS strings.
            for kind in TYPES {
                let long = value(kind, &format!(r"%USERPROFILE%\bin;{};C:\end;", "x".repeat(9000)));
                key.write(&long).unwrap();
                assert_eq!(apply(&key, BIN, true), Ok(true));
                assert_eq!(apply(&key, BIN, true), Ok(false));
                assert_eq!(apply(&key, BIN, false), Ok(true));
                assert_eq!(key.read(), Ok(Some(long)));
            }
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
