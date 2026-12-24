//! Force Quit: stops the server, then ends the app, whatever hangs.
//!
//! The server is stopped by the CLI as Stop does, so it closes its files itself. The app waits [`LIMIT`] for that and
//! then ends. The CLI is a process of its own: it goes on after the app has ended, and ends a server that doesn't
//! close within its own limit, once it has checked that the process is the server (lifecycle.ts `stopServer`). Nothing
//! else is ended here, so a restore or a backup in progress always finishes. A command still running then doesn't start
//! the server again (monitor.rs `note_quit`).
use std::{
    process::{Child, Stdio},
    sync::atomic::Ordering,
    time::{Duration, Instant},
};

/// How long the app waits for the server.
const LIMIT: Duration = Duration::from_secs(6);
/// The app is gone by then, even when a thread hangs.
const LAST: Duration = Duration::from_secs(10);

/// What Force Quit sees and does. Tests have their own.
trait World {
    /// The server's process, if it runs. An error while the app doesn't know yet where the server keeps its files.
    fn server(&self) -> Result<Option<u32>, ()>;
    /// A command that may still start or stop the server.
    fn busy(&self) -> bool;
    /// Runs `remote-server stop` without waiting for it.
    fn ask(&mut self);
    fn asking(&mut self) -> bool;
}

struct Real(Vec<Child>);

impl World for Real {
    fn server(&self) -> Result<Option<u32>, ()> {
        crate::monitor::server_process().ok_or(())
    }

    fn busy(&self) -> bool {
        crate::monitor::working()
    }

    fn ask(&mut self) {
        let args = ["stop".to_string(), "--json".into()];
        // Its answer goes nowhere: a pipe would break when the app ends first.
        let stop = crate::cli_command(&args).and_then(|mut c| c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().map_err(|e| e.to_string()));
        self.0.extend(stop);
    }

    fn asking(&mut self) -> bool {
        self.0.iter_mut().any(|c| matches!(c.try_wait(), Ok(None)))
    }
}

/// Stops the server and waits until it is down. False when it wasn't within the limit.
fn end_server(world: &mut impl World, limit: Duration, pause: Duration) -> bool {
    let end = Instant::now() + limit;
    let mut asked = vec![];
    loop {
        let server = world.server();
        // Each process once: a restart in progress can bring up another.
        if server != Ok(None) && !asked.contains(&server) {
            world.ask();
            asked.push(server);
        }
        let down = match server {
            Ok(pid) => pid.is_none(),
            Err(()) => !world.asking(),
        };
        if down && !world.busy() {
            return true;
        }
        if Instant::now() >= end {
            return false;
        }
        std::thread::sleep(pause);
    }
}

/// Force Quit was chosen. Returns at once; on the window's thread.
pub fn force() {
    // The keeper and new commands stop here. A second click changes nothing.
    if crate::QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(|| {
        std::thread::sleep(LAST);
        hard_exit();
    });
    crate::shell::hide();
    std::thread::spawn(|| {
        crate::monitor::with_keeper(|k| k.stopped_on_request());
        crate::monitor::note_quit();
        end_server(&mut Real(vec![]), LIMIT, Duration::from_millis(100));
        // The normal way first, which takes the icon out of the notification area.
        crate::shell::exit();
        std::thread::sleep(Duration::from_secs(1));
        hard_exit();
    });
}

/// Ends this process with no cleanup that could keep it alive.
fn hard_exit() -> ! {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
        // SAFETY: the pseudo handle for this process; the call does not return.
        unsafe { TerminateProcess(GetCurrentProcess(), 0) };
    }
    std::process::exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    /// Looks at the server, one after another; the last one stays.
    struct Fake {
        looks: Vec<(Result<Option<u32>, ()>, bool)>,
        at: Cell<usize>,
        asked: usize,
        /// Looks a stop takes to answer.
        answers_after: usize,
    }

    impl Fake {
        fn new(looks: &[(Result<Option<u32>, ()>, bool)]) -> Self {
            Fake { looks: looks.to_vec(), at: Cell::new(0), asked: 0, answers_after: 0 }
        }
        fn end(&mut self) -> bool {
            end_server(self, Duration::from_millis(60), Duration::from_millis(1))
        }
        fn look(&self) -> (Result<Option<u32>, ()>, bool) {
            self.looks[(self.at.get() - 1).min(self.looks.len() - 1)]
        }
    }

    impl World for Fake {
        fn server(&self) -> Result<Option<u32>, ()> {
            self.at.set(self.at.get() + 1);
            self.look().0
        }
        fn busy(&self) -> bool {
            self.look().1
        }
        fn ask(&mut self) {
            self.asked += 1;
        }
        fn asking(&mut self) -> bool {
            self.answers_after = self.answers_after.saturating_sub(1);
            self.answers_after > 0
        }
    }

    #[test]
    fn a_running_server_is_asked_once_and_waited_for() {
        let up = (Ok(Some(7)), false);
        let mut w = Fake::new(&[up, up, up, (Ok(None), false)]);
        assert!(w.end());
        assert_eq!(w.asked, 1);
    }

    #[test]
    fn a_stopped_server_needs_nothing() {
        let mut w = Fake::new(&[(Ok(None), false)]);
        assert!(w.end());
        assert_eq!((w.asked, w.at.get()), (0, 1));
    }

    #[test]
    fn a_server_that_hangs_is_waited_for_only_so_long() {
        let mut w = Fake::new(&[(Ok(Some(7)), false)]);
        let start = Instant::now();
        assert!(!w.end());
        assert_eq!(w.asked, 1);
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_start_or_restart_in_progress_is_stopped_too() {
        let mut w = Fake::new(&[(Ok(None), true), (Ok(None), true), (Ok(Some(9)), true), (Ok(Some(9)), false), (Ok(None), false)]);
        assert!(w.end());
        assert_eq!(w.asked, 1);
        let mut w = Fake::new(&[(Ok(Some(7)), true), (Ok(None), true), (Ok(Some(9)), false), (Ok(None), false)]);
        assert!(w.end());
        assert_eq!(w.asked, 2, "the one the restart brought up");
    }

    #[test]
    fn before_the_first_status_the_cli_is_asked_and_waited_for() {
        let mut w = Fake::new(&[(Err(()), false)]);
        w.answers_after = 4;
        assert!(w.end());
        assert_eq!(w.asked, 1);
    }

    #[test]
    fn the_limits_leave_time_to_close_normally() {
        assert!(LIMIT + Duration::from_secs(1) < LAST);
    }
}
