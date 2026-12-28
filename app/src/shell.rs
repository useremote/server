//! The window and the notification area icon. The window is the Kumo view in view/, drawn natively by kumo-native:
//! one winit window on the main thread, whose message loop also serves the icon. Commands from the view run on
//! threads of their own through [`Commands`].
use std::{
    cell::{Cell, RefCell},
    path::PathBuf,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, AtomicIsize, Ordering},
    },
};

use remote_server_view::{Msg, ServerView};
use remote_ui::kumo_native::{
    ui::{Ctl, Effect},
    window::{self, Proxy, WindowConfig},
};
use remote_ui::Appearance;
use serde_json::Value;
use tray_icon::{
    MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent,
    menu::{Menu, MenuEvent, MenuItem},
};

static PROXY: OnceLock<Proxy<Msg>> = OnceLock::new();
static HWND: AtomicIsize = AtomicIsize::new(0);
static TRAY_PRESENT: AtomicBool = AtomicBool::new(false);

thread_local! {
    // Lives on the window's thread, whose message loop the icon needs.
    static TRAY: RefCell<Option<Tray>> = const { RefCell::new(None) };
}

struct Tray {
    /// Shown for as long as it lives. Its tooltip says how the server is.
    icon: TrayIcon,
    /// Start or Stop, and which one it is now.
    power: MenuItem,
    starts: Cell<bool>,
}

/// The instance listener runs on its own thread. Keep its request here through startup,
/// even when the first window starts hidden. Each proxy event finishes applying its
/// effects before the window thread handles the next event (the acknowledgement).
pub fn show_for_second_instance(answer: Box<dyn FnOnce() + Send>) {
    let proxy = PROXY.wait();
    if proxy.effect(Effect::Show) {
        proxy.send(Msg::Shown);
        proxy.run(answer);
    }
}

/// The window's handle, the owner of the file dialogs. 0 until the window exists.
pub fn hwnd() -> isize {
    HWND.load(Ordering::SeqCst)
}

pub fn show_main() {
    if let Some(p) = PROXY.get() {
        p.effect(Effect::Show);
        p.send(Msg::Shown);
    }
}

/// A Windows notification from this app (its Start menu shortcut carries the same id).
#[cfg(windows)]
pub fn notify(title: &str, body: &str) {
    use windows::{
        Data::Xml::Dom::XmlDocument,
        UI::Notifications::{ToastNotification, ToastNotificationManager},
        core::HSTRING,
    };
    let escape = |s: &str| s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    let xml = format!("<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text></binding></visual></toast>", escape(title), escape(body));
    let show = || -> windows::core::Result<()> {
        let doc = XmlDocument::new()?;
        doc.LoadXml(&HSTRING::from(xml))?;
        let toast = ToastNotification::CreateToastNotification(&doc)?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(crate::APP_ID))?.Show(&toast)
    };
    // Nothing to do when Windows has notifications off: the window says the same.
    let _ = show();
}

#[cfg(not(windows))]
pub fn notify(_: &str, _: &str) {}

/// Hides the window, also while closing the app.
pub fn hide() {
    if let Some(p) = PROXY.get() {
        p.effect(Effect::Hide);
    }
}

/// Ends the app. The server keeps running: it is a separate process.
pub fn exit() {
    crate::QUITTING.store(true, Ordering::SeqCst);
    if let Some(p) = PROXY.get() {
        p.effect(Effect::Exit);
    }
}

/// The view's way to the app: each command by name, with its arguments as the view sends them.
struct Commands;

impl remote_server_view::Server for Commands {
    fn invoke(&self, cmd: &str, args: Value) -> Result<Value, String> {
        crate::dispatch(cmd, args)
    }

    fn now(&self) -> f64 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs_f64()
    }

    fn utc_offset(&self, unix: f64) -> f64 {
        utc_offset(unix)
    }
}

/// This computer's offset from UTC at a moment, daylight saving included.
#[cfg(windows)]
fn utc_offset(unix: f64) -> f64 {
    use windows_sys::Win32::{Foundation::FILETIME, System::Time::{FileTimeToSystemTime, SystemTimeToTzSpecificLocalTime}};
    // FILETIME counts 100 ns from 1601.
    let ticks = ((unix.floor() as i64 + 11_644_473_600) * 10_000_000) as u64;
    let ft = FILETIME { dwLowDateTime: ticks as u32, dwHighDateTime: (ticks >> 32) as u32 };
    // SAFETY: plain structs, filled by the calls.
    unsafe {
        let mut utc = std::mem::zeroed();
        let mut local = std::mem::zeroed();
        if FileTimeToSystemTime(&ft, &mut utc) == 0 || SystemTimeToTzSpecificLocalTime(std::ptr::null(), &utc, &mut local) == 0 {
            return 0.0;
        }
        let secs = |t: &windows_sys::Win32::Foundation::SYSTEMTIME| {
            let days = remote_server_view::fmt::days_from_civil(t.wYear as i64, t.wMonth as i64, t.wDay as i64);
            days * 86400 + t.wHour as i64 * 3600 + t.wMinute as i64 * 60 + t.wSecond as i64
        };
        (secs(&local) - secs(&utc)) as f64
    }
}

#[cfg(not(windows))]
fn utc_offset(_: f64) -> f64 {
    0.0
}

/// Runs each command on a thread of its own and hands its result back to the window.
struct Threads;

impl remote_server_view::Spawn for Threads {
    fn spawn(&self, job: Box<dyn FnOnce() -> Msg + Send>) {
        std::thread::spawn(move || {
            let msg = job();
            if let Some(p) = PROXY.get() {
                p.send(msg);
            }
        });
    }
}

/// Closing hides the window to the notification area while keep running when closed is on.
fn close(ctl: &mut Ctl<Msg>) -> bool {
    if crate::KEEP_RUNNING.load(Ordering::SeqCst) && !crate::QUITTING.load(Ordering::SeqCst) && TRAY_PRESENT.load(Ordering::SeqCst) {
        ctl.effect(Effect::Hide);
        return false;
    }
    true
}

/// What the icon says when the pointer is on it.
fn tooltip(power: crate::monitor::Power) -> String {
    if power.word.is_empty() { crate::NAME.into() } else { format!("{}: {}", crate::NAME, power.word) }
}

/// The menu's first entry and the icon's tooltip follow the server. From any thread; they change on the window's.
pub fn show_power(power: crate::monitor::Power) {
    if let Some(p) = PROXY.get() {
        p.run(move || {
            TRAY.with(|t| {
                if let Some(t) = &*t.borrow() {
                    t.power.set_text(power.label());
                    t.power.set_enabled(power.enabled);
                    t.starts.set(power.starts);
                    let _ = t.icon.set_tooltip(Some(tooltip(power)));
                }
            })
        });
    }
}

/// The whole menu, and its Start or Stop entry.
fn tray_menu() -> Result<(Menu, MenuItem), String> {
    let first = crate::monitor::power("", false);
    let power = MenuItem::with_id("power", first.label(), first.enabled, None);
    let force_quit = MenuItem::with_id("force-quit", "Force Quit", true, None);
    let menu = Menu::with_items(&[&power, &force_quit]).map_err(|e| e.to_string())?;
    Ok((menu, power))
}

#[cfg(test)]
#[test]
fn the_menu_holds_only_start_or_stop_and_force_quit() {
    let (menu, power) = tray_menu().unwrap();
    let texts: Vec<String> = menu.items().iter().map(|i| i.as_menuitem().expect("an entry, not a separator").text()).collect();
    assert_eq!(texts, ["Start", "Force Quit"]);
    assert!(!power.is_enabled(), "until the server's state is known");
}

#[cfg(test)]
#[test]
fn the_icon_says_how_the_server_is() {
    let says = |state| tooltip(crate::monitor::power(state, false)).replacen(crate::NAME, "Remote Server", 1);
    assert_eq!(["running", "starting", "stopped", ""].map(says), ["Remote Server: Running", "Remote Server: Starting", "Remote Server: Stopped", "Remote Server"]);
}

/// The notification area icon and its menu; a click opens the window. On the window's thread.
fn build_tray() -> Result<(), String> {
    let (menu, power) = tray_menu()?;
    MenuEvent::set_event_handler(Some(Arc::new(|event: MenuEvent| match event.id().as_ref() {
        // Through the window, as its own button.
        "power" => {
            let starts = TRAY.with(|t| t.borrow().as_ref().is_some_and(|t| t.starts.get()));
            if let Some(p) = PROXY.get() {
                p.send(Msg::TrayPower(starts));
            }
        }
        "force-quit" => crate::quit::force(),
        _ => {}
    })));
    TrayIconEvent::set_event_handler(Some(|event: TrayIconEvent| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
            show_main();
        }
    }));
    let mut builder = TrayIconBuilder::new().with_id("main").with_tooltip(crate::NAME).with_menu(Box::new(menu)).with_menu_on_left_click(false);
    if let Some(icon) = tray_icon_image() {
        builder = builder.with_icon(icon);
    }
    let icon = builder.build().map_err(|e| e.to_string())?;
    TRAY.with(|t| *t.borrow_mut() = Some(Tray { icon, power, starts: Cell::new(true) }));
    TRAY_PRESENT.store(true, Ordering::SeqCst);
    Ok(())
}

/// The executable's icon (app.rc), at the size Windows draws in the notification area.
#[cfg(windows)]
fn tray_icon_image() -> Option<tray_icon::Icon> {
    tray_icon::Icon::from_resource(1, None).ok()
}

#[cfg(not(windows))]
fn tray_icon_image() -> Option<tray_icon::Icon> {
    let (rgba, w, h) = window_icon()?;
    tray_icon::Icon::from_rgba(rgba, w, h).ok()
}

/// The window's icon, from the same image as the executable's.
fn window_icon() -> Option<(Vec<u8>, u32, u32)> {
    let pixmap = remote_ui::kumo_native::tiny_skia::Pixmap::decode_png(include_bytes!("../icons/icon.png")).ok()?;
    let rgba = pixmap.pixels().iter().flat_map(|p| { let c = p.demultiply(); [c.red(), c.green(), c.blue(), c.alpha()] }).collect();
    Some((rgba, pixmap.width(), pixmap.height()))
}

/// Opens the window and runs until the app ends. `minimized` starts in the notification area when the icon is there.
pub fn run(minimized: bool, appearance: Appearance, on_start: impl FnOnce() + 'static) -> Result<(), String> {
    #[cfg(windows)]
    {
        let id: Vec<u16> = crate::APP_ID.encode_utf16().chain([0]).collect();
        // SAFETY: a NUL-terminated string that lives through the call.
        unsafe { windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID(id.as_ptr()) };
    }
    remote_ui::init_server();
    let tray = build_tray().is_ok();
    let config = WindowConfig {
        title: crate::NAME.into(),
        size: (960.0, 680.0),
        min_size: (560.0, 420.0),
        visible: !(minimized && tray),
        decorated: false,
        appearance,
        icon: window_icon(),
        app_id: Some(crate::APP_ID.into()),
        ..Default::default()
    };
    let view = ServerView::new(Arc::new(Commands), Box::new(Threads)).named(crate::NAME).appearance(appearance).auto_update(crate::look::file().is_none_or(|f| crate::look::auto_update(&f))).on_close(close);
    let mut on_start = Some(on_start);
    window::run(
        config,
        view,
        move |proxy| {
            proxy.send(Msg::Start);
            let _ = PROXY.set(proxy);
            if let Some(f) = on_start.take() {
                f();
            }
        },
        |window| HWND.store(handle(window), Ordering::SeqCst),
    )
}

#[cfg(windows)]
fn handle(window: &remote_ui::kumo_native::winit::window::Window) -> isize {
    use remote_ui::kumo_native::winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
    match window.window_handle().map(|h| h.as_raw()) {
        Ok(RawWindowHandle::Win32(h)) => h.hwnd.get(),
        _ => 0,
    }
}

#[cfg(not(windows))]
fn handle(_: &remote_ui::kumo_native::winit::window::Window) -> isize {
    0
}

// ------------------------------------------------------------------ file dialogs

/// A successful COM initialization belongs to this thread, including S_FALSE.
#[cfg(windows)]
struct ComApartment(std::marker::PhantomData<*mut ()>);

#[cfg(windows)]
impl ComApartment {
    fn enter() -> Result<Self, String> {
        use windows_sys::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};
        // SAFETY: the reserved parameter is null. The guard balances each successful call.
        let result = unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) };
        if result < 0 {
            return Err(format!("Couldn't initialize the file dialog (0x{result:08X})."));
        }
        Ok(Self(std::marker::PhantomData))
    }
}

#[cfg(windows)]
impl Drop for ComApartment {
    fn drop(&mut self) {
        // SAFETY: the guard cannot leave the thread that entered the apartment.
        unsafe { windows_sys::Win32::System::Com::CoUninitialize() };
    }
}

#[cfg(windows)]
fn dialog_failure(code: u32) -> Result<Option<PathBuf>, String> {
    if code == 0 { Ok(None) } else { Err(format!("The file dialog failed (0x{code:04X}).")) }
}

#[cfg(all(test, windows))]
#[test]
fn only_cancel_returns_no_file() {
    assert_eq!(dialog_failure(0), Ok(None));
    assert!(dialog_failure(0x3003).unwrap_err().contains("3003"));
}

/// A filter for the Windows dialogs: "Kind\0*.ext\0\0".
#[cfg(windows)]
fn filter(kind: &str, ext: &str) -> Vec<u16> {
    format!("{kind}\0*.{ext}\0\0").encode_utf16().collect()
}

/// The Windows save dialog, owned by the window. None when the person cancels.
#[cfg(windows)]
pub fn save_dialog(name: &str, kind: &str) -> Result<Option<PathBuf>, String> {
    use windows_sys::Win32::UI::Controls::Dialogs::*;
    let _apartment = ComApartment::enter()?;
    let ext = std::path::Path::new(name).extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default();
    let mut buffer = vec![0u16; 32768];
    for (i, c) in name.encode_utf16().take(buffer.len() - 1).enumerate() {
        buffer[i] = c;
    }
    let filter = filter(kind, &ext);
    let def_ext: Vec<u16> = ext.encode_utf16().chain([0]).collect();
    // SAFETY: the struct points at buffers that live through the call; the lengths are theirs.
    unsafe {
        let mut dialog: OPENFILENAMEW = std::mem::zeroed();
        dialog.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
        dialog.hwndOwner = hwnd() as _;
        dialog.lpstrFile = buffer.as_mut_ptr();
        dialog.nMaxFile = buffer.len() as u32;
        if !ext.is_empty() {
            dialog.lpstrFilter = filter.as_ptr();
            dialog.lpstrDefExt = def_ext.as_ptr();
        }
        dialog.Flags = OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_DONTADDTORECENT;
        if GetSaveFileNameW(&mut dialog) == 0 {
            return dialog_failure(CommDlgExtendedError());
        }
    }
    let len = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    Ok(Some(PathBuf::from(String::from_utf16_lossy(&buffer[..len]))))
}

/// The Windows open dialog for one existing file of a kind, owned by the window. None when the person cancels.
#[cfg(windows)]
pub fn open_dialog(kind: &str, ext: &str) -> Result<Option<PathBuf>, String> {
    use windows_sys::Win32::UI::Controls::Dialogs::*;
    let _apartment = ComApartment::enter()?;
    let mut buffer = vec![0u16; 32768];
    let filter = filter(kind, ext);
    // SAFETY: as in save_dialog.
    unsafe {
        let mut dialog: OPENFILENAMEW = std::mem::zeroed();
        dialog.lStructSize = std::mem::size_of::<OPENFILENAMEW>() as u32;
        dialog.hwndOwner = hwnd() as _;
        dialog.lpstrFile = buffer.as_mut_ptr();
        dialog.nMaxFile = buffer.len() as u32;
        dialog.lpstrFilter = filter.as_ptr();
        dialog.Flags = OFN_FILEMUSTEXIST | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR | OFN_EXPLORER | OFN_DONTADDTORECENT;
        if GetOpenFileNameW(&mut dialog) == 0 {
            return dialog_failure(CommDlgExtendedError());
        }
    }
    let len = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
    Ok(Some(PathBuf::from(String::from_utf16_lossy(&buffer[..len]))))
}

#[cfg(not(windows))]
pub fn save_dialog(_: &str, _: &str) -> Result<Option<PathBuf>, String> {
    Err("File dialogs are available on Windows. Use the remote-server CLI here.".into())
}

#[cfg(not(windows))]
pub fn open_dialog(_: &str, _: &str) -> Result<Option<PathBuf>, String> {
    Err("File dialogs are available on Windows. Use the remote-server CLI here.".into())
}
