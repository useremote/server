//! A winit window that shows a [`Ui`]: softbuffer presents tiny-skia frames, and window input becomes [`Input`].

pub use crate::system::animations_enabled;

use crate::system;
use crate::ui::{set_clipboard, App, Button, Cursor, Effect, Input, Key, KeyPress, ResizeEdge, Ui};
use kumo::{Appearance, Mode};
use std::num::NonZeroU32;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tiny_skia::Pixmap;
use winit::application::ApplicationHandler;
use winit::dpi::{LogicalSize, PhysicalPosition, PhysicalSize};
use winit::event::{ElementState, Ime, MouseButton, MouseScrollDelta, StartCause, WindowEvent};
use winit::event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy};
use winit::keyboard::{Key as WKey, ModifiersState, NamedKey};
use winit::window::{CursorIcon, ResizeDirection, Window, WindowAttributes, WindowId};

/// How the window starts.
#[derive(Clone, Debug)]
pub struct WindowConfig {
    pub title: String,
    pub size: (f32, f32),
    pub min_size: (f32, f32),
    pub visible: bool,
    /// The system title bar and border. Without them the app draws its own title bar.
    pub decorated: bool,
    /// RGBA pixels, width, height.
    pub icon: Option<(Vec<u8>, u32, u32)>,
    /// Light, dark, or whichever Windows uses for apps, followed while the window runs. A contrast theme wins over it.
    pub appearance: Appearance,
    /// The Windows app id, for notifications and taskbar grouping.
    pub app_id: Option<String>,
}

impl Default for WindowConfig {
    fn default() -> Self {
        WindowConfig { title: String::new(), size: (960.0, 680.0), min_size: (560.0, 420.0), visible: true, decorated: false, icon: None, appearance: Appearance::System, app_id: None }
    }
}

/// Events from outside the window: an app message or a window change.
pub enum Event<M> {
    Msg(M),
    Effect(Effect),
    /// Code that must run on the window's thread, such as Win32 calls that need the thread owning a window.
    Call(Box<dyn FnOnce() + Send>),
}

/// Sends messages and window changes to the window from any thread.
pub struct Proxy<M: 'static>(EventLoopProxy<Event<M>>);

impl<M: 'static> Clone for Proxy<M> {
    fn clone(&self) -> Self {
        Proxy(self.0.clone())
    }
}

impl<M: 'static> Proxy<M> {
    /// Deliver a message to the app. False once the window has closed.
    pub fn send(&self, msg: M) -> bool {
        self.0.send_event(Event::Msg(msg)).is_ok()
    }
    pub fn effect(&self, e: Effect) -> bool {
        self.0.send_event(Event::Effect(e)).is_ok()
    }
    /// Run `f` on the window's thread. False once the window has closed (`f` is then dropped unrun).
    pub fn run(&self, f: impl FnOnce() + Send + 'static) -> bool {
        self.0.send_event(Event::Call(Box::new(f))).is_ok()
    }
}

struct Shell<A: App> {
    config: WindowConfig,
    ui: Ui<A>,
    window: Option<Arc<Window>>,
    surface: Option<softbuffer::Surface<Arc<Window>, Arc<Window>>>,
    pixmap: Option<Pixmap>,
    modifiers: ModifiersState,
    pointer: Option<(f32, f32)>,
    on_window: Option<Box<dyn FnOnce(&Arc<Window>)>>,
    cursor: Cursor,
    /// The caret the input method was last told about; none while it is off.
    ime: Option<(f32, f32, f32, f32)>,
    /// Windows' "Text size", on top of the monitor's scale.
    text_scale: f32,
    /// Wakes the loop when a Windows setting changes, until the window exists to watch.
    wake: Option<Box<dyn Fn()>>,
    accessibility: Option<Accessibility>,
    /// Makes the adapter once the window exists.
    new_accessibility: Option<NewAccessibility>,
}

type NewAccessibility = Box<dyn FnOnce(&ActiveEventLoop, &Window) -> Accessibility>;

/// The AccessKit adapter and what its handlers left for the event loop.
struct Accessibility {
    adapter: accesskit_winit::Adapter,
    pending: Arc<Pending>,
    /// The frame the last tree described.
    sent: Option<u64>,
}

#[derive(Default)]
struct Pending {
    /// Assistive technology asked for the tree.
    wanted: AtomicBool,
    actions: Mutex<Vec<accesskit::ActionRequest>>,
}

/// The adapter's handlers: they note what was asked and wake the loop, which owns the [`Ui`].
struct Ask(Arc<Pending>, Box<dyn Fn() + Send>);

impl accesskit::ActivationHandler for Ask {
    fn request_initial_tree(&mut self) -> Option<accesskit::TreeUpdate> {
        self.0.wanted.store(true, Ordering::SeqCst);
        (self.1)();
        None
    }
}

impl accesskit::ActionHandler for Ask {
    fn do_action(&mut self, request: accesskit::ActionRequest) {
        self.0.actions.lock().expect("actions lock").push(request);
        (self.1)();
    }
}

impl accesskit::DeactivationHandler for Ask {
    fn deactivate_accessibility(&mut self) {}
}

/// Open the window and run until the app exits. `on_window` gets the window once it exists (for native handles).
pub fn run<A>(config: WindowConfig, app: A, on_proxy: impl FnOnce(Proxy<A::Msg>), on_window: impl FnOnce(&Arc<Window>) + 'static) -> Result<(), String>
where
    A: App,
    A::Msg: Send,
{
    let event_loop = EventLoop::<Event<A::Msg>>::with_user_event().build().map_err(|e| e.to_string())?;
    #[cfg(windows)]
    cloak_event_target();
    on_proxy(Proxy(event_loop.create_proxy()));
    let proxy = Proxy::<A::Msg>(event_loop.create_proxy());
    let wake: Box<dyn Fn()> = Box::new(move || {
        proxy.run(|| {});
    });
    let proxy = Proxy::<A::Msg>(event_loop.create_proxy());
    let new_accessibility: NewAccessibility = Box::new(move |event_loop, window| {
        let pending = Arc::new(Pending::default());
        let ask = || {
            let proxy = proxy.clone();
            Ask(pending.clone(), Box::new(move || {
                proxy.run(|| {});
            }))
        };
        let adapter = accesskit_winit::Adapter::with_direct_handlers(event_loop, window, ask(), ask(), ask());
        Accessibility { adapter, pending, sent: None }
    });
    let mut ui = Ui::new(app, config.appearance.mode(system::app_mode()), config.size, 1.0);
    ui.set_visible(config.visible);
    let mut shell = Shell { config, ui, window: None, surface: None, pixmap: None, modifiers: ModifiersState::empty(), pointer: None, on_window: Some(Box::new(on_window)), cursor: Cursor::Default, ime: None, text_scale: 1.0, wake: Some(wake), accessibility: None, new_accessibility: Some(new_accessibility) };
    shell.apply_settings();
    event_loop.run_app(&mut shell).map_err(|e| e.to_string())
}

impl<A: App> Shell<A> {
    fn logical(&self, p: PhysicalPosition<f64>) -> (f32, f32) {
        let s = self.ui.scale();
        (p.x as f32 / s, p.y as f32 / s)
    }

    /// Whether a frame could be seen: not minimized, hidden or zero-sized.
    fn drawable(&self) -> bool {
        self.window.as_ref().is_some_and(|w| {
            let size = w.inner_size();
            size.width > 0 && size.height > 0 && w.is_minimized() != Some(true) && w.is_visible() != Some(false)
        }) && self.surface.is_some()
    }

    /// Ask for a frame when there is something new to show. Never while it could not be seen, so a change that
    /// cannot be painted cannot keep the loop busy.
    fn schedule(&mut self) {
        self.sync_ime();
        let drawable = self.drawable();
        self.ui.set_suspended(!drawable);
        if drawable && self.ui.needs_redraw() && self.ui.prepare() {
            if let Some(w) = &self.window {
                w.request_redraw();
            }
        }
    }

    /// Input methods are on only in a text field, so they do not take shortcuts elsewhere, and show their
    /// candidates at its caret.
    fn sync_ime(&mut self) {
        let area = self.ui.ime_area();
        let Some(w) = &self.window else { return };
        if area == self.ime {
            return;
        }
        if area.is_some() != self.ime.is_some() {
            w.set_ime_allowed(area.is_some());
        }
        if let Some((x, y, width, height)) = area {
            let s = self.ui.scale();
            w.set_ime_cursor_area(PhysicalPosition::new(x * s, y * s), PhysicalSize::new(width * s, height * s));
        }
        self.ime = area;
    }

    /// Draw in the chosen theme, or in Windows' own as it is now.
    fn apply_appearance(&mut self) {
        let mode = self.config.appearance.mode(system::app_mode());
        self.ui.set_mode(mode);
        // Every time: winit sets the edge to the system's theme when a Windows setting changes.
        if let Some(w) = &self.window {
            system::dark_edge(handle(w), mode == Mode::Dark);
        }
    }

    /// Show the window with its current frame. A hidden window can't be painted, and shown it would first flash what it
    /// held before, or nothing, so it is painted while Windows keeps it off the screen.
    fn reveal(&mut self, w: &Window) {
        let hidden = w.is_visible() != Some(true);
        if hidden {
            system::cloak(handle(w), true);
        }
        w.set_visible(true);
        w.set_minimized(false);
        self.ui.set_visible(true);
        self.ui.invalidate();
        self.present();
        if hidden {
            system::cloak(handle(w), false);
        }
        w.focus_window();
    }

    /// Take on the Windows settings as they are now.
    fn apply_settings(&mut self) {
        let contrast = system::high_contrast().map(|c| c.tokens());
        if kumo::theme::set_system_colors(contrast) {
            self.ui.invalidate();
        }
        self.apply_appearance();
        self.ui.set_reduced_motion(!system::animations_enabled());
        let text_scale = system::text_scale();
        if text_scale != self.text_scale {
            self.text_scale = text_scale;
            self.sync_size();
        }
        // A still spinner or a moving one, and whatever else the settings touch.
        self.ui.invalidate();
    }

    fn apply_actions(&mut self) {
        let Some(a) = &self.accessibility else { return };
        let requests = std::mem::take(&mut *a.pending.actions.lock().expect("actions lock"));
        for request in requests {
            self.ui.accessibility_action(&request);
        }
    }

    /// Give assistive technology the tree when it first asks and after each new frame.
    fn sync_accessibility(&mut self) {
        let (Some(a), ui) = (&mut self.accessibility, &mut self.ui) else { return };
        let asked = a.pending.wanted.swap(false, Ordering::SeqCst);
        if asked {
            a.sent = None;
        }
        if a.sent == Some(ui.version()) {
            return;
        }
        let title = &self.config.title;
        let mut sent = None;
        a.adapter.update_if_active(|| {
            let update = ui.accessibility(title);
            sent = Some(ui.version());
            update
        });
        if sent.is_some() {
            a.sent = sent;
        }
    }

    fn sync_size(&mut self) {
        let Some(w) = &self.window else { return };
        let s = w.scale_factor() as f32 * self.text_scale;
        let p = w.inner_size();
        // Minimizing reports no size: keep the last layout.
        if p.width == 0 || p.height == 0 {
            return;
        }
        self.ui.resize((p.width as f32 / s, p.height as f32 / s), s);
        self.ui.set_maximized(w.is_maximized());
        // As often as this monitor shows a frame, up to 144 times a second.
        let hz = w.current_monitor().and_then(|m| m.refresh_rate_millihertz()).map_or(60.0, |r| r as f64 / 1000.0);
        self.ui.set_frame_time(std::time::Duration::from_secs_f64(1.0 / hz.clamp(30.0, 144.0)));
    }

    fn apply_effects(&mut self, event_loop: &ActiveEventLoop) {
        let effects = self.ui.take_effects();
        let Some(w) = self.window.clone() else { return };
        for e in effects {
            match e {
                Effect::DragWindow => {
                    let _ = w.drag_window();
                }
                Effect::Resize(edge) => {
                    let _ = w.drag_resize_window(direction(edge));
                }
                Effect::Minimize => w.set_minimized(true),
                Effect::ToggleMaximize => w.set_maximized(!w.is_maximized()),
                Effect::Close => {
                    if self.ui.close_requested() {
                        event_loop.exit();
                    }
                }
                Effect::Hide => {
                    w.set_visible(false);
                    self.ui.set_visible(false);
                }
                Effect::Show => self.reveal(&w),
                Effect::Exit => event_loop.exit(),
                Effect::Attention(critical) => w.request_user_attention(Some(if critical {
                    winit::window::UserAttentionType::Critical
                } else {
                    winit::window::UserAttentionType::Informational
                })),
                Effect::Title(t) => w.set_title(&t),
                Effect::Copy(t) => set_clipboard(&t),
                Effect::Appearance(a) => {
                    self.config.appearance = a;
                    self.apply_appearance();
                }
            }
        }
    }

    fn present(&mut self) {
        let (Some(w), Some(surface)) = (&self.window, &mut self.surface) else { return };
        let size = w.inner_size();
        let (Some(pw), Some(ph)) = (NonZeroU32::new(size.width), NonZeroU32::new(size.height)) else { return };
        let fresh = self.pixmap.as_ref().is_none_or(|p| p.width() != size.width || p.height() != size.height);
        if fresh {
            self.pixmap = Pixmap::new(size.width, size.height);
        }
        let Some(pixmap) = &mut self.pixmap else { return };
        // The pixmap keeps the last frame: an unchanged view is only copied to the window again.
        if fresh {
            self.ui.render(pixmap);
        } else {
            self.ui.render_if_changed(pixmap);
        }
        if surface.resize(pw, ph).is_err() {
            return;
        }
        let Ok(mut buf) = surface.buffer_mut() else { return };
        for (dst, src) in buf.iter_mut().zip(pixmap.data().chunks_exact(4)) {
            // The canvas is opaque, so premultiplied and straight color agree.
            *dst = (src[0] as u32) << 16 | (src[1] as u32) << 8 | src[2] as u32;
        }
        let _ = buf.present();
    }

    fn feed(&mut self, ev: Input) {
        self.ui.input(ev);
        let c = self.ui.cursor();
        if c != self.cursor {
            self.cursor = c;
            if let Some(w) = &self.window {
                w.set_cursor(icon(c));
            }
        }
    }
}

impl<A: App> ApplicationHandler<Event<A::Msg>> for Shell<A> {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.window.is_some() {
            return;
        }
        let c = &self.config;
        // Larger text gets a window that much larger, as far as the screen allows.
        let room = event_loop.primary_monitor().map(|m| m.size().to_logical::<f64>(m.scale_factor()));
        let scaled = |(w, h): (f32, f32)| {
            let k = self.text_scale as f64;
            let (w, h) = (w as f64 * k, h as f64 * k);
            match room {
                Some(room) if k > 1.0 => LogicalSize::new(w.min(room.width * 0.95), h.min(room.height * 0.9)),
                _ => LogicalSize::new(w, h),
            }
        };
        let mut attrs = WindowAttributes::default()
            .with_title(c.title.clone())
            .with_inner_size(scaled(c.size))
            .with_min_inner_size(scaled(c.min_size))
            .with_decorations(c.decorated)
            .with_visible(false);
        if let Some((rgba, w, h)) = &c.icon {
            attrs = attrs.with_window_icon(winit::window::Icon::from_rgba(rgba.clone(), *w, *h).ok());
        }
        #[cfg(windows)]
        {
            use winit::platform::windows::WindowAttributesExtWindows;
            attrs = attrs.with_undecorated_shadow(true);
            if let Some((rgba, w, h)) = &c.icon {
                attrs = attrs.with_taskbar_icon(winit::window::Icon::from_rgba(rgba.clone(), *w, *h).ok());
            }
        }
        let window = match event_loop.create_window(attrs) {
            Ok(w) => Arc::new(w),
            Err(e) => {
                eprintln!("window: {e}");
                event_loop.exit();
                return;
            }
        };
        // Before the window is first shown, as the adapter requires.
        self.accessibility = self.new_accessibility.take().map(|new| new(event_loop, &window));
        // Centered on its monitor, as Tauri's `center` did.
        if let Some(m) = window.current_monitor() {
            let (ms, mp, ws) = (m.size(), m.position(), window.outer_size());
            window.set_outer_position(PhysicalPosition::new(mp.x + (ms.width as i32 - ws.width as i32) / 2, mp.y + (ms.height as i32 - ws.height as i32) / 2));
        }
        let context = softbuffer::Context::new(window.clone()).ok();
        self.surface = context.and_then(|ctx| softbuffer::Surface::new(&ctx, window.clone()).ok());
        self.window = Some(window.clone());
        if let Some(wake) = self.wake.take() {
            settings::watch(&window, wake);
        }
        self.sync_size();
        if let Some(f) = self.on_window.take() {
            f(&window);
        }
        self.apply_appearance();
        if self.config.visible {
            self.reveal(&window);
        }
    }

    fn new_events(&mut self, _: &ActiveEventLoop, cause: StartCause) {
        if matches!(cause, StartCause::ResumeTimeReached { .. }) {
            self.ui.tick();
        }
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: Event<A::Msg>) {
        match event {
            Event::Msg(m) => self.ui.send(m),
            Event::Effect(Effect::Close) => {
                if self.ui.close_requested() {
                    event_loop.exit();
                }
            }
            Event::Effect(e) => self.ui.push_effect(e),
            Event::Call(f) => f(),
        }
        self.apply_effects(event_loop);
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        if let (Some(a), Some(w)) = (&mut self.accessibility, &self.window) {
            a.adapter.process_event(w, &event);
        }
        match event {
            WindowEvent::CloseRequested => {
                if self.ui.close_requested() {
                    event_loop.exit();
                }
            }
            WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                self.sync_size();
                if let Some(w) = &self.window {
                    w.request_redraw();
                }
            }
            WindowEvent::RedrawRequested => self.present(),
            WindowEvent::Focused(f) => self.feed(Input::Focus(f)),
            WindowEvent::ModifiersChanged(m) => self.modifiers = m.state(),
            WindowEvent::CursorMoved { position, .. } => {
                let p = self.logical(position);
                self.pointer = Some(p);
                self.feed(Input::Move(p.0, p.1));
            }
            WindowEvent::CursorLeft { .. } => {
                self.pointer = None;
                self.feed(Input::Leave);
            }
            WindowEvent::MouseInput { state, button, .. } => {
                let b = match button {
                    MouseButton::Left => Button::Left,
                    MouseButton::Right => Button::Right,
                    MouseButton::Middle => Button::Middle,
                    _ => return,
                };
                let (x, y) = self.pointer.unwrap_or((-1.0, -1.0));
                self.feed(if state == ElementState::Pressed { Input::Down(b, x, y) } else { Input::Up(b, x, y) });
            }
            WindowEvent::MouseWheel { delta, .. } => {
                let (dx, dy) = match delta {
                    // One notch scrolls 100px, as Chromium does on Windows.
                    MouseScrollDelta::LineDelta(x, y) => (-x * 100.0, -y * 100.0),
                    MouseScrollDelta::PixelDelta(p) => (-(p.x as f32) / self.ui.scale(), -(p.y as f32) / self.ui.scale()),
                };
                self.feed(Input::Wheel(dx, dy));
            }
            WindowEvent::KeyboardInput { event, is_synthetic: false, .. } if event.state == ElementState::Pressed => {
                let m = self.modifiers;
                let (ctrl, alt, shift) = (m.control_key(), m.alt_key(), m.shift_key());
                let key = match &event.logical_key {
                    WKey::Named(n) => match n {
                        NamedKey::Tab => Key::Tab,
                        NamedKey::Enter => Key::Enter,
                        NamedKey::Escape => Key::Escape,
                        NamedKey::Space => Key::Space,
                        NamedKey::Backspace => Key::Backspace,
                        NamedKey::Delete => Key::Delete,
                        NamedKey::ArrowLeft => Key::Left,
                        NamedKey::ArrowRight => Key::Right,
                        NamedKey::ArrowUp => Key::Up,
                        NamedKey::ArrowDown => Key::Down,
                        NamedKey::Home => Key::Home,
                        NamedKey::End => Key::End,
                        NamedKey::PageUp => Key::PageUp,
                        NamedKey::PageDown => Key::PageDown,
                        _ => Key::Other,
                    },
                    WKey::Character(c) => Key::Char(c.to_lowercase()),
                    _ => Key::Other,
                };
                self.feed(Input::Key(KeyPress { key, ctrl, shift, alt }));
                // While composing, text arrives from the input method.
                if !ctrl && !alt && !self.ui.composing() {
                    if let Some(t) = &event.text {
                        self.feed(Input::Text(t.to_string()));
                    }
                }
            }
            WindowEvent::Ime(Ime::Preedit(text, cursor)) => self.feed(Input::Preedit(text, cursor)),
            WindowEvent::Ime(Ime::Commit(t)) => self.feed(Input::Text(t)),
            WindowEvent::Ime(Ime::Disabled) => self.feed(Input::Preedit(String::new(), None)),
            _ => {}
        }
        self.apply_effects(event_loop);
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        self.apply_actions();
        self.apply_effects(event_loop);
        if settings::take() {
            self.apply_settings();
        }
        self.schedule();
        self.sync_accessibility();
        event_loop.set_control_flow(match self.ui.next_wake() {
            Some(t) => ControlFlow::WaitUntil(t.max(Instant::now())),
            None => ControlFlow::Wait,
        });
    }
}

/// Keep winit's event target out of capture and privacy covers while preserving
/// the visible style it needs to receive WM_PAINT during resizes.
#[cfg(windows)]
fn cloak_event_target() {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentThreadId() -> u32;
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn EnumThreadWindows(thread: u32, callback: unsafe extern "system" fn(isize, isize) -> i32, data: isize) -> i32;
        fn GetClassNameW(window: isize, name: *mut u16, capacity: i32) -> i32;
    }

    unsafe extern "system" fn cloak_target(window: isize, _: isize) -> i32 {
        let mut name = [0u16; 64];
        // SAFETY: the enumerated window is live and the buffer holds capacity UTF-16 code units.
        let len = unsafe { GetClassNameW(window, name.as_mut_ptr(), name.len() as i32) } as usize;
        if name[..len].iter().copied().eq("Winit Thread Event Target".encode_utf16()) {
            system::cloak(window, true);
            return 0;
        }
        1
    }

    // SAFETY: enumeration invokes the callback synchronously on this thread, with no caller data.
    unsafe { EnumThreadWindows(GetCurrentThreadId(), cloak_target, 0) };
}

#[cfg(windows)]
fn handle(window: &Window) -> isize {
    use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
    match window.window_handle().map(|h| h.as_raw()) {
        Ok(RawWindowHandle::Win32(h)) => h.hwnd.get(),
        _ => 0,
    }
}

#[cfg(not(windows))]
fn handle(_: &Window) -> isize {
    0
}

fn direction(e: ResizeEdge) -> ResizeDirection {
    match e {
        ResizeEdge::N => ResizeDirection::North,
        ResizeEdge::S => ResizeDirection::South,
        ResizeEdge::E => ResizeDirection::East,
        ResizeEdge::W => ResizeDirection::West,
        ResizeEdge::NE => ResizeDirection::NorthEast,
        ResizeEdge::NW => ResizeDirection::NorthWest,
        ResizeEdge::SE => ResizeDirection::SouthEast,
        ResizeEdge::SW => ResizeDirection::SouthWest,
    }
}

fn icon(c: Cursor) -> CursorIcon {
    match c {
        Cursor::Default => CursorIcon::Default,
        Cursor::Pointer => CursorIcon::Pointer,
        Cursor::Text => CursorIcon::Text,
        Cursor::NotAllowed => CursorIcon::NotAllowed,
        Cursor::Resize(e) => match e {
            ResizeEdge::N | ResizeEdge::S => CursorIcon::NsResize,
            ResizeEdge::E | ResizeEdge::W => CursorIcon::EwResize,
            ResizeEdge::NE | ResizeEdge::SW => CursorIcon::NeswResize,
            ResizeEdge::NW | ResizeEdge::SE => CursorIcon::NwseResize,
        },
    }
}

/// Watch the window for Windows settings changing. winit does not report them, and they are sent to the window
/// directly, so this stands in front of its window procedure and wakes the event loop.
#[cfg(windows)]
mod settings {
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};

    static PREVIOUS: AtomicIsize = AtomicIsize::new(0);
    static CHANGED: AtomicBool = AtomicBool::new(false);
    thread_local!(static WAKE: RefCell<Option<Box<dyn Fn()>>> = const { RefCell::new(None) });

    #[link(name = "user32")]
    unsafe extern "system" {
        fn SetWindowLongPtrW(window: isize, index: i32, value: isize) -> isize;
        fn CallWindowProcW(previous: isize, window: isize, message: u32, wparam: usize, lparam: isize) -> isize;
    }

    unsafe extern "system" fn procedure(window: isize, message: u32, wparam: usize, lparam: isize) -> isize {
        const WM_SYSCOLORCHANGE: u32 = 0x15;
        const WM_SETTINGCHANGE: u32 = 0x1a;
        const WM_THEMECHANGED: u32 = 0x31a;
        if matches!(message, WM_SYSCOLORCHANGE | WM_SETTINGCHANGE | WM_THEMECHANGED) && !CHANGED.swap(true, Ordering::SeqCst) {
            WAKE.with(|w| {
                if let Some(wake) = w.borrow().as_ref() {
                    wake();
                }
            });
        }
        // SAFETY: passes the message on to the procedure this one replaced.
        unsafe { CallWindowProcW(PREVIOUS.load(Ordering::SeqCst), window, message, wparam, lparam) }
    }

    /// Call on the window's thread.
    pub fn watch(window: &winit::window::Window, wake: Box<dyn Fn()>) {
        let handle = super::handle(window);
        if handle == 0 {
            return;
        }
        WAKE.with(|w| *w.borrow_mut() = Some(wake));
        const GWLP_WNDPROC: i32 = -4;
        // SAFETY: the handle is this thread's live window, and `procedure` forwards everything to the old one.
        let previous = unsafe { SetWindowLongPtrW(handle, GWLP_WNDPROC, procedure as *const () as isize) };
        PREVIOUS.store(previous, Ordering::SeqCst);
    }

    /// Whether a setting changed since the last call.
    pub fn take() -> bool {
        CHANGED.swap(false, Ordering::SeqCst)
    }
}

#[cfg(not(windows))]
mod settings {
    pub fn watch(_: &winit::window::Window, _: Box<dyn Fn()>) {}
    pub fn take() -> bool {
        false
    }
}
