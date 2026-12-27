//! PTY-backed terminal pane abstraction for the native Rudder app.
//!
//! `TerminalPane` intentionally keeps the process/PTY plumbing separate from
//! the rest of the app. It currently uses `portable-pty` for cross-platform PTY
//! creation and `vt100` for a plain-text terminal screen buffer. The public API
//! is small enough that the buffer backend can be replaced with
//! `alacritty_terminal` later without forcing app layout code to change.

use std::borrow::Cow;
use std::fmt;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use crate::term_colors::{colors_generation, theme_change_report, QueryScanner};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const EXIT_OUTPUT_GRACE: Duration = Duration::from_secs(2);
const MAX_OWNED_PTY_CHILDREN: usize = 512;
const REAP_POLL_INTERVAL: Duration = Duration::from_millis(10);
const PTY_READ_CHUNK_BYTES: usize = 8192;
// Backpressure reaches the child through the PTY instead of retaining an
// unbounded stream in the dashboard. One reader can additionally hold one chunk.
const MAX_PTY_QUEUED_CHUNKS: usize = 32;
const MAX_PTY_DRAIN_BYTES: usize = 64 * 1024;
const PTY_DRAIN_BUDGET: Duration = Duration::from_millis(4);
const OUTPUT_BACKPRESSURE_POLL: Duration = Duration::from_millis(5);
/// How long input waits before it is offered again to a program that is not
/// reading: the first wait, doubled up to the last while nothing is taken.
const INPUT_RETRY: Duration = Duration::from_micros(100);
const INPUT_RETRY_MAX: Duration = Duration::from_millis(50);
/// Answers to a program's terminal queries are dropped while this much input
/// waits: a program that asks without reading would grow the queue forever.
const MAX_WAITING_REPLY_BYTES: usize = 64 * 1024;

fn enqueue_output(
    sender: &SyncSender<Vec<u8>>,
    mut chunk: Vec<u8>,
    stopped: &AtomicBool,
    queued: &AtomicUsize,
) -> bool {
    loop {
        if stopped.load(Ordering::Acquire) {
            return false;
        }
        let length = chunk.len();
        // Publish the scheduling hint before the receiver can consume bytes.
        queued.fetch_add(length, Ordering::AcqRel);
        match sender.try_send(chunk) {
            Ok(()) => return true,
            Err(TrySendError::Disconnected(_)) => {
                queued.fetch_sub(length, Ordering::AcqRel);
                return false;
            }
            Err(TrySendError::Full(pending)) => {
                queued.fetch_sub(length, Ordering::AcqRel);
                chunk = pending;
                // No UI thread waits here. Teardown stays bounded even when
                // the consumer retains its screen without draining the queue.
                thread::sleep(OUTPUT_BACKPRESSURE_POLL);
            }
        }
    }
}

/// A pane's input. The PTY holds only so much for a program that is not
/// reading (about 10 KB on Linux), and a blocking write would then stop the
/// main loop and every pane with it, for good if that program itself waits for
/// its output to be read. So the PTY is nonblocking: what fits is written at
/// once, and the rest waits here, in order, for a thread that lives only until
/// the program has taken it or the pane is gone.
struct PtyInput {
    writer: Box<dyn Write + Send>,
    waiting: Vec<u8>,
    /// When the program last took everything that waited.
    taken_at: Instant,
    /// Waiting input could not be written: the program closed its terminal.
    failed: bool,
    stopped: Arc<AtomicBool>,
}

/// Whether the program has taken what was written to its pane. Anything timed
/// from an input (the Enter behind a paste) counts from `Taken`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputState {
    Taken(Instant),
    Waiting,
    Failed,
}

impl PtyInput {
    fn send(input: &Arc<Mutex<Self>>, bytes: &[u8]) -> std::io::Result<()> {
        let mut this = input.lock().map_err(|_| std::io::Error::other("PTY writer lock poisoned"))?;
        if this.failed {
            return Err(std::io::ErrorKind::BrokenPipe.into());
        }
        if !this.waiting.is_empty() {
            this.waiting.extend_from_slice(bytes);
            return Ok(());
        }
        let written = this.write_some(bytes)?;
        if written == bytes.len() {
            return Ok(());
        }
        this.waiting = bytes[written..].to_vec();
        let rest = Arc::clone(input);
        let started = thread::Builder::new()
            .name("rudder-pty-input".to_string())
            .spawn(move || Self::send_waiting(&rest));
        if started.is_err() {
            this.waiting = Vec::new();
        }
        started.map(drop)
    }

    /// Write until everything is taken or the PTY is full.
    fn write_some(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let mut written = 0;
        while written < bytes.len() {
            match self.writer.write(&bytes[written..]) {
                Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
                Ok(n) => written += n,
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(err) => return Err(err),
            }
        }
        Ok(written)
    }

    fn send_waiting(input: &Mutex<Self>) {
        let mut wait = INPUT_RETRY;
        loop {
            thread::sleep(wait);
            let Ok(mut this) = input.lock() else { return };
            let waiting = std::mem::take(&mut this.waiting);
            if this.stopped.load(Ordering::Acquire) {
                return;
            }
            let Ok(written) = this.write_some(&waiting) else {
                this.failed = true;
                return;
            };
            if written == waiting.len() {
                this.taken_at = Instant::now();
                return;
            }
            this.waiting = waiting[written..].to_vec();
            wait = if written > 0 { INPUT_RETRY } else { (wait * 2).min(INPUT_RETRY_MAX) };
        }
    }
}

#[cfg(unix)]
fn set_nonblocking(fd: std::os::fd::RawFd) -> std::io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

// The legacy and retaining paths use exactly the same reader behavior. The
// retaining path stages this input outside the spawn closure until OS success.
struct PtyReaderWork {
    reader: Box<dyn Read + Send>,
    #[cfg(unix)] reader_readiness: PtyReadiness,
    input: Arc<Mutex<PtyInput>>,
    reader_wants_theme_reports: Arc<AtomicBool>,
    output_tx: SyncSender<Vec<u8>>,
    reader_queued_output: Arc<AtomicUsize>,
    reader_waker: Arc<Mutex<Option<PtyOutputWaker>>>,
    stopped: Arc<AtomicBool>,
}
impl PtyReaderWork {
    fn run(self) {
        let Self { mut reader, #[cfg(unix)] reader_readiness, input,
            reader_wants_theme_reports, output_tx, reader_queued_output, reader_waker, stopped } = self;
        let mut buf = [0_u8; PTY_READ_CHUNK_BYTES];
        // Answered here, not on the main loop: an unfocused pane is only
        // drained every 500ms, and an agent asking for the terminal's
        // colors at startup gives up long before that.
        let mut queries = QueryScanner::default();
        loop {
            if stopped.load(Ordering::Acquire) {
                break;
            }
            #[cfg(unix)]
            {
                let ready = reader_readiness.wait();
                if stopped.load(Ordering::Acquire) {
                    break;
                }
                match ready {
                    Ok(true) => {}
                    // The stop pipe fired: a stop, or the pane is gone.
                    Ok(false) => break,
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let replies = queries.scan(&buf[..n]);
                    reader_wants_theme_reports
                        .store(queries.wants_theme_reports, Ordering::Relaxed);
                    if !replies.is_empty() {
                        let room = input.lock()
                            .is_ok_and(|input| input.waiting.len() < MAX_WAITING_REPLY_BYTES);
                        if room {
                            let _ = PtyInput::send(&input, &replies);
                        }
                    }
                    if !enqueue_output(
                        &output_tx,
                        buf[..n].to_vec(),
                        &stopped,
                        &reader_queued_output,
                    ) {
                        break;
                    }
                    // Nudge the main event loop so freshly-arrived bytes are
                    // drained and drawn immediately, instead of waiting up to a
                    // full tick. The waker itself coalesces, so firing per read
                    // burst is cheap; a poisoned lock just skips the wake and
                    // falls back to the tick cadence.
                    if let Ok(guard) = reader_waker.lock() {
                        if let Some(waker) = guard.as_ref() {
                            waker();
                        }
                    }
                }
                // A transient interruption (e.g. EINTR from a signal) is NOT
                // end-of-stream: retry rather than tearing down the reader, or a
                // still-running agent's output would freeze and completion would
                // hang on the scrape fallback. Only a real EOF/error ends the loop.
                // The PTY is nonblocking for its input's sake (PtyInput).
                Err(err) if matches!(err.kind(), std::io::ErrorKind::Interrupted
                    | std::io::ErrorKind::WouldBlock) => continue,
                Err(_) => break,
            }
        }
        // Publish EOF only after the final chunk, then wake the actor
        // even when the last read produced no bytes.
        drop(output_tx);
        let waker = reader_waker.lock().ok().and_then(|guard| guard.clone());
        if let Some(waker) = waker { waker(); }
    }
}

#[derive(Default)]
struct ReapObservation {
    status: Option<portable_pty::ExitStatus>,
    error: Option<String>,
}

/// Initialized before any child is created. Admission includes live children
/// and queued teardown; an uninterruptible child cannot grow this queue forever.
/// The worker owns every queued handle until a nonblocking wait proves reaping.
struct ChildReaper {
    jobs: Mutex<Vec<ReapJob>>,
    wake: Condvar,
    admitted: AtomicUsize,
    limit: usize,
    closing: AtomicBool,
}
struct ChildReservation {
    reaper: Arc<ChildReaper>,
}
impl Drop for ChildReservation {
    fn drop(&mut self) {
        self.reaper.admitted.fetch_sub(1, Ordering::AcqRel);
    }
}
struct ReapJob {
    child: Box<dyn Child + Send + Sync>,
    observation: Arc<Mutex<ReapObservation>>,
    _reservation: ChildReservation,
}
impl ChildReaper {
    fn start(limit: usize) -> std::io::Result<Arc<Self>> {
        let mut jobs = Vec::new();
        jobs.try_reserve_exact(limit)
            .map_err(std::io::Error::other)?;
        let reaper = Arc::new(Self {
            jobs: Mutex::new(jobs),
            wake: Condvar::new(),
            admitted: AtomicUsize::new(0),
            limit,
            closing: AtomicBool::new(false),
        });
        let worker = reaper.clone();
        // The worker has no App reference, scheduler, credentials or callbacks.
        // Its handle is deliberately detached; no UI path joins it.
        thread::Builder::new()
            .name("rudder-pty-reaper".into())
            .spawn(move || worker.run())?;
        Ok(reaper)
    }
    fn reserve(self: &Arc<Self>) -> Result<ChildReservation> {
        self.admitted
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                (count < self.limit).then(|| count + 1)
            })
            .map_err(|_| {
                anyhow!("PTY child limit reached; waiting for owned children to be reaped")
            })?;
        Ok(ChildReservation {
            reaper: self.clone(),
        })
    }
    fn run(&self) {
        loop {
            let mut jobs = self
                .jobs
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            while jobs.is_empty() {
                if self.closing.load(Ordering::Acquire) {
                    return;
                }
                jobs = self
                    .wake
                    .wait(jobs)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
            }
            let mut index = 0;
            while index < jobs.len() {
                // A bad child cannot take down the owner of other child handles.
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    jobs[index].child.try_wait()
                }));
                match result {
                    Ok(Ok(Some(status))) => {
                        let job = jobs.swap_remove(index);
                        drop(job.child);
                        drop(job._reservation);
                        let mut observed =
                            job.observation.lock().unwrap_or_else(|p| p.into_inner());
                        observed.status = Some(status);
                        observed.error = None;
                        drop(observed);
                        continue;
                    }
                    Ok(Ok(None)) => {}
                    Ok(Err(error)) if error.kind() == std::io::ErrorKind::Interrupted => {}
                    error => {
                        let message = match error {
                            Ok(Err(error)) => error.to_string(),
                            _ => "PTY child status polling failed".to_string(),
                        };
                        jobs[index]
                            .observation
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .error = Some(message);
                        // Keep ownership and admission; an error is not reaping.
                    }
                }
                index += 1;
            }
            drop(jobs);
            thread::sleep(REAP_POLL_INTERVAL);
        }
    }
}
fn child_reaper() -> Result<&'static Arc<ChildReaper>> {
    static REAPER: OnceLock<std::result::Result<Arc<ChildReaper>, String>> = OnceLock::new();
    REAPER
        .get_or_init(|| {
            ChildReaper::start(MAX_OWNED_PTY_CHILDREN).map_err(|error| error.to_string())
        })
        .as_ref()
        .map_err(|error| anyhow!("cannot initialize PTY child reaper: {error}"))
}

/// Own the child even if a later PTY initialization step fails. Normal polls
/// remain direct WNOHANG calls; only explicit/implicit teardown queues a handle.
struct OwnedPtyChild {
    #[cfg(target_os = "linux")]
    identity: Arc<()>,
    child: Option<Box<dyn Child + Send + Sync>>,
    reservation: Option<ChildReservation>,
    pending: Option<Arc<Mutex<ReapObservation>>>,
    pid: Option<u32>,
    status: Option<portable_pty::ExitStatus>,
}
impl OwnedPtyChild {
    fn new(child: Box<dyn Child + Send + Sync>, reservation: ChildReservation) -> Self {
        Self {
            #[cfg(target_os = "linux")]
            identity: Arc::new(()),
            pid: child.process_id(),
            child: Some(child),
            reservation: Some(reservation),
            pending: None,
            status: None,
        }
    }
    fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
        if let Some(status) = &self.status {
            return Ok(Some(status.clone()));
        }
        let status = if let Some(child) = self.child.as_mut() {
            child.try_wait()?
        } else if let Some(pending) = &self.pending {
            let observed = pending.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(error) = &observed.error {
                return Err(std::io::Error::other(error.clone()));
            }
            observed.status.clone()
        } else {
            None
        };
        if let Some(status) = &status {
            self.status = Some(status.clone());
            self.reservation.take();
        }
        Ok(status)
    }
    fn process_id(&self) -> Option<u32> {
        if self.status.is_some()
            || self.pending.as_ref().is_some_and(|pending| {
                pending
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .status
                    .is_some()
            })
        {
            None
        } else {
            self.pid
        }
    }
    fn request_termination(&mut self) {
        if self.child.is_none() {
            return;
        }
        if matches!(self.try_wait(), Ok(Some(_))) {
            self.child.take();
            return;
        }
        let child = self.child.take().expect("owned PTY child");
        #[cfg(unix)]
        if let Some(pid) = self.pid.filter(|pid| *pid > 1) {
            // The unreaped child still reserves its PID. Invalidate controls
            // before this method; never signal an already reaped/reused PID.
            unsafe {
                libc::kill(-(pid as libc::pid_t), libc::SIGTERM);
                libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
                libc::kill(pid as libc::pid_t, libc::SIGKILL);
            }
        }
        // portable-pty Child::kill sleeps/polls through a Unix SIGHUP grace
        // period. Direct Unix signals above reserve no actor-side wait. The
        // split non-Unix killer uses the owned platform handle directly.
        #[cfg(not(unix))]
        let _ = child.clone_killer().kill();
        let reservation = self.reservation.take().expect("live child admission");
        let reaper = reservation.reaper.clone();
        let observation = Arc::new(Mutex::new(ReapObservation::default()));
        self.pending = Some(observation.clone());
        reaper
            .jobs
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(ReapJob {
                child,
                observation,
                _reservation: reservation,
            });
        reaper.wake.notify_one();
    }
}
impl Drop for OwnedPtyChild {
    fn drop(&mut self) {
        self.request_termination();
    }
}

/// Stops a pane's reader thread: sets the flag the reader checks and writes
/// to the pipe its readiness wait watches, so that wait needs no timeout. An
/// idle pane's reader sleeps until output or stop; it used to wake every
/// 50 ms to look at the flag.
struct ReaderStop {
    flag: Arc<AtomicBool>,
    #[cfg(unix)]
    wake: std::os::fd::OwnedFd,
}

impl ReaderStop {
    fn stop(&self) {
        self.flag.store(true, Ordering::Release);
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            // Nonblocking, and one byte per stop: it cannot fill the pipe. A
            // failed write means the reader has already exited and closed its
            // end, which is what stop asks for.
            let byte = 1_u8;
            unsafe { libc::write(self.wake.as_raw_fd(), (&raw const byte).cast(), 1) };
        }
    }
}

/// The pipe a `ReaderStop` writes and its reader's `PtyReadiness` watches:
/// (read end, write end). Both close on exec so no agent inherits them.
#[cfg(unix)]
fn reader_stop_pipe() -> std::io::Result<(std::os::fd::OwnedFd, std::os::fd::OwnedFd)> {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    let mut fds = [0 as libc::c_int; 2];
    #[cfg(target_os = "macos")]
    let created = unsafe { libc::pipe(fds.as_mut_ptr()) };
    #[cfg(not(target_os = "macos"))]
    let created = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) };
    if created < 0 {
        return Err(std::io::Error::last_os_error());
    }
    let (read, write) = unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) };
    #[cfg(target_os = "macos")]
    for fd in [&read, &write] {
        if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    if unsafe { libc::fcntl(write.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) } < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((read, write))
}

/// Wait only on the reader thread, for PTY output or its `ReaderStop`, so an
/// inherited slave cannot keep a stopped pane's reader alive. Darwin's poll
/// does not reliably support terminal devices; kqueue also avoids select's
/// FD_SETSIZE limit.
#[cfg(unix)]
struct PtyReadiness {
    stop: std::os::fd::OwnedFd,
    #[cfg(not(target_os = "macos"))]
    fd: Option<std::os::fd::RawFd>,
    #[cfg(target_os = "macos")]
    queue: Option<std::os::fd::OwnedFd>,
}

#[cfg(unix)]
impl PtyReadiness {
    fn new(fd: Option<std::os::fd::RawFd>, stop: std::os::fd::OwnedFd) -> std::io::Result<Self> {
        #[cfg(target_os = "macos")]
        {
            use std::os::fd::{AsRawFd, FromRawFd};

            let queue = if let Some(fd) = fd {
                let raw_queue = unsafe { libc::kqueue() };
                if raw_queue < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                // Own the queue immediately so every initialization error closes it.
                let queue = unsafe { std::os::fd::OwnedFd::from_raw_fd(raw_queue) };
                if unsafe { libc::fcntl(queue.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                let changes = [fd, stop.as_raw_fd()].map(|ident| libc::kevent {
                    ident: ident as _,
                    filter: libc::EVFILT_READ,
                    flags: libc::EV_ADD | libc::EV_ENABLE,
                    fflags: 0,
                    data: 0,
                    udata: std::ptr::null_mut(),
                });
                let timeout = libc::timespec {
                    tv_sec: 0,
                    tv_nsec: 0,
                };
                if unsafe {
                    libc::kevent(
                        queue.as_raw_fd(),
                        changes.as_ptr(),
                        changes.len() as libc::c_int,
                        std::ptr::null_mut(),
                        0,
                        &timeout,
                    )
                } < 0
                {
                    return Err(std::io::Error::last_os_error());
                }
                Some(queue)
            } else {
                None
            };
            Ok(Self { stop, queue })
        }
        #[cfg(not(target_os = "macos"))]
        Ok(Self { stop, fd })
    }

    /// True once the PTY has output (or EOF) to read; false once the pane's
    /// `ReaderStop` fired or the pane itself is gone (its end of the pipe closed).
    fn wait(&self) -> std::io::Result<bool> {
        use std::os::fd::AsRawFd;
        #[cfg(target_os = "macos")]
        {
            let Some(queue) = self.queue.as_ref() else {
                return Ok(true);
            };
            let mut event = std::mem::MaybeUninit::<libc::kevent>::uninit();
            let ready = unsafe {
                libc::kevent(
                    queue.as_raw_fd(),
                    std::ptr::null(),
                    0,
                    event.as_mut_ptr(),
                    1,
                    std::ptr::null(),
                )
            };
            if ready < 0 {
                return Err(std::io::Error::last_os_error());
            }
            // kevent initialized one event. EV_EOF still permits reading buffered
            // tail bytes; only an actual registration/runtime error ends the reader.
            let event = unsafe { event.assume_init() };
            if event.ident == self.stop.as_raw_fd() as libc::uintptr_t {
                return Ok(false);
            }
            if event.flags & libc::EV_ERROR != 0 && event.data != 0 {
                return Err(std::io::Error::from_raw_os_error(event.data as i32));
            }
            Ok(true)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let Some(fd) = self.fd else {
                return Ok(true);
            };
            let mut polls = [
                libc::pollfd { fd, events: libc::POLLIN, revents: 0 },
                libc::pollfd { fd: self.stop.as_raw_fd(), events: libc::POLLIN, revents: 0 },
            ];
            if unsafe { libc::poll(polls.as_mut_ptr(), polls.len() as libc::nfds_t, -1) } < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(polls[1].revents == 0)
        }
    }
}

use anyhow::{anyhow, Context, Result};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize};

const DEFAULT_ROWS: u16 = 24;
const DEFAULT_COLS: u16 = 80;
/// Rows of history a pane keeps. 2,000 was too few for message navigation:
/// one Claude exchange in a real worker ran 1,674 rows, so ⌥v reached the
/// previous question and then hit the end of what was kept. Each retained
/// row costs ~36 bytes per column (styled cells), so 10,000 rows at 120
/// columns is ~43MB, paid only by a pane that actually fills it.
const DEFAULT_SCROLLBACK_LINES: usize = 10_000;

/// Callback invoked by a pane's reader thread each time it hands fresh PTY bytes
/// to the output channel, so the main event loop can wake and drain/redraw them
/// immediately instead of waiting for its next poll tick. The closure is expected
/// to coalesce (cheap, idempotent) — it may fire once per 8KB read burst.
pub type PtyOutputWaker = Arc<dyn Fn() + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminalSize {
    pub rows: u16,
    pub cols: u16,
}

impl TerminalSize {
    pub fn new(rows: u16, cols: u16) -> Result<Self> {
        if rows == 0 || cols == 0 {
            return Err(anyhow!("terminal size must be non-zero"));
        }

        Ok(Self { rows, cols })
    }

    fn pty_size(self) -> PtySize {
        PtySize {
            rows: self.rows,
            cols: self.cols,
            pixel_width: 0,
            pixel_height: 0,
        }
    }
}

impl Default for TerminalSize {
    fn default() -> Self {
        Self {
            rows: DEFAULT_ROWS,
            cols: DEFAULT_COLS,
        }
    }
}

/// Set to `1` on an agent's launch when it starts without its Remote Control
/// flag and the app types `/remote-control` into it later (Antigravity, see
/// the native signals module).
pub const TYPED_REMOTE_CONTROL_ENV: &str = "RUDDER_TYPED_REMOTE_CONTROL";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalCommand {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

impl TerminalCommand {
    pub fn new(program: impl Into<String>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            env: Vec::new(),
        }
    }

    pub fn with_args(
        program: impl Into<String>,
        args: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        Self {
            program: program.into(),
            args: args.into_iter().map(Into::into).collect(),
            env: Vec::new(),
        }
    }

    pub fn with_env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.push((key.into(), value.into()));
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalPaneOptions {
    pub size: TerminalSize,
    pub cwd: Option<PathBuf>,
    pub scrollback_lines: usize,
    pub term: String,
    /// Render ONLY the live screen (the current vt100 grid), never accumulated
    /// scrollback. Set for the interactive plan-mode front-end: agent TUIs render
    /// inline (no alt-screen), so its startup welcome + redraw frames otherwise pile
    /// up in region_scrollback and the pane shows stacked duplicate banners. The
    /// model redraws its full visible UI each turn, so the live screen alone is the
    /// correct view; we trade PageUp history (irrelevant here) for a clean pane.
    pub live_screen_only: bool,
}

impl Default for TerminalPaneOptions {
    fn default() -> Self {
        Self {
            size: TerminalSize::default(),
            cwd: None,
            scrollback_lines: DEFAULT_SCROLLBACK_LINES,
            term: "xterm-256color".to_string(),
            live_screen_only: false,
        }
    }
}

pub struct TerminalPane {
    /// Stable for this process attempt. A resumed pane gets a fresh identity,
    /// even if the OS reuses a PID or the backend resumes the same conversation.
    instance_id: String,
    input_sequence: u64,
    /// When the process spawned (Unix ms). Claude's background tasks die with
    /// their process, so only transcript lines written since count (background.rs).
    spawned_at_ms: u64,
    /// When the process was started: a CLI drawing its first screen is not
    /// ready for typed input yet (`App::agent_is_starting`).
    spawned_at: Instant,
    execution_profile: Option<String>,
    agent_link_launch_json: Option<String>,
    /// Launched with `TYPED_REMOTE_CONTROL_ENV`: the app still has to type
    /// `/remote-control` into this agent.
    remote_control_to_type: bool,
    before_terminate: Option<Arc<dyn Fn() + Send + Sync>>,
    master: Box<dyn MasterPty + Send>,
    child: OwnedPtyChild,
    /// Shared with the reader thread, which answers the agent's color queries.
    input: Arc<Mutex<PtyInput>>,
    /// The agent asked for mode 2031 (appearance-change reports).
    wants_theme_reports: Arc<AtomicBool>,
    /// The terminal-colors generation this agent was last told about.
    theme_generation: u64,
    output_rx: Receiver<Vec<u8>>,
    queued_output_bytes: Arc<AtomicUsize>,
    output_eof: bool,
    exit_observed: Option<(portable_pty::ExitStatus, Instant)>,
    output_only: bool,
    terminated: bool,
    reader_thread: Option<JoinHandle<()>>,
    reader_stop: ReaderStop,
    parser: vt100::Parser,
    pub(crate) screen_exporter: crate::terminal_stream::ScreenExporter,
    size: TerminalSize,
    alternate_history: Vec<Vec<String>>,
    alternate_history_offset: usize,
    last_alternate_snapshot: Vec<String>,
    alternate_history_limit: usize,
    region_scrollback: Vec<Vec<StyledTerminalCell>>,
    region_scrollback_offset: usize,
    region_scrollback_limit: usize,
    /// Bumped whenever what the pane shows may have changed (every cache
    /// invalidation). An attached terminal compares it to skip re-rendering
    /// a pane that has not moved.
    render_generation: u64,
    tracked_scroll_region: Option<(u16, u16)>,
    ansi_state: AnsiTrackState,
    notification_scanner: OscNotificationScanner,
    /// The OSC 8 link currently open: its uri and where the cursor stood.
    open_hyperlink: Option<(String, (u16, u16))>,
    /// Text the agent wrapped in OSC 8 links, newest last. `vt100` drops the
    /// escapes, so this is the only record of where a link points.
    hyperlinks: std::collections::VecDeque<TerminalHyperlink>,
    styled_lines_cache: Option<Vec<Vec<StyledTerminalCell>>>,
    output_log: String,
    output_log_limit: usize,
    live_screen_only: bool,
    /// Optional waker shared with the reader thread. Kept behind a mutex so the
    /// app can install it after the pane is spawned (see [`set_output_waker`]).
    output_waker: Arc<Mutex<Option<PtyOutputWaker>>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum AnsiTrackState {
    Ground,
    Escape,
    Csi(Vec<u8>),
}

/// A desktop-notification escape captured from worker output: OSC 777
/// (`ESC ] 777 ; notify ; title ; body`) or OSC 9 (`ESC ] 9 ; body`).
///
/// Claude Code emits these itself ("Claude needs your permission", "Claude is
/// waiting for your input"), but `vt100` consumes and silently drops OSCs it
/// does not model — so the backend's own notifications died inside the embedded
/// terminal and never reached the real emulator. The scanner below lifts them
/// out of the byte stream so the app can re-emit them to the outer terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalNotification {
    pub title: String,
    pub body: String,
}

/// Parse one OSC payload (the bytes between `ESC ]` and its terminator) as a
/// desktop notification. Returns `None` for every other OSC (titles, clipboard,
/// hyperlinks, ...).
pub fn parse_osc_notification(payload: &str) -> Option<TerminalNotification> {
    let (title, body) = if let Some(rest) = payload.strip_prefix("777;notify;") {
        // urxvt format is title;body — a lone field with no separator is a
        // bare message, not a title.
        match rest.split_once(';') {
            Some((title, body)) => (title, body),
            None => ("", rest),
        }
    } else if let Some(rest) = payload.strip_prefix("9;") {
        ("", rest)
    } else {
        return None;
    };
    if title.trim().is_empty() && body.trim().is_empty() {
        return None;
    }
    Some(TerminalNotification {
        title: title.trim().to_string(),
        body: body.trim().to_string(),
    })
}

/// The status Antigravity's CLI reports over OSC 7501 (`AGY_CLI_OSC7501=on`):
/// `ESC ] 7501 ; state=blocked:kind=auth:app=antigravity:msg=<base64> ST`.
/// `state` is what the agent is doing (`working`, `blocked` when it waits for
/// you, `done`, `failed`), `kind` what a block waits on, and `message` the
/// decoded detail (the pending command or question).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentTerminalStatus {
    pub state: String,
    pub kind: String,
    pub message: String,
}

/// Parse one OSC payload as an OSC 7501 status. `None` for every other OSC,
/// including agy's support query (`7501;?`).
pub fn parse_osc_agent_status(payload: &str) -> Option<AgentTerminalStatus> {
    let fields = payload.strip_prefix("7501;")?;
    let mut status = AgentTerminalStatus { state: String::new(), kind: String::new(), message: String::new() };
    for field in fields.split(':') {
        match field.split_once('=') {
            Some(("state", value)) => status.state = value.to_string(),
            Some(("kind", value)) => status.kind = value.to_string(),
            Some(("msg", value)) => status.message = decode_base64(value).unwrap_or_default(),
            _ => {}
        }
    }
    (!status.state.is_empty()).then_some(status)
}

/// Standard base64 (padding optional) to UTF-8 text.
fn decode_base64(text: &str) -> Option<String> {
    let mut bits: u32 = 0;
    let mut count = 0;
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    for byte in text.bytes().filter(|byte| *byte != b'=') {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        };
        bits = (bits << 6) | u32::from(value);
        count += 6;
        if count >= 8 {
            count -= 8;
            out.push((bits >> count) as u8);
            bits &= (1 << count) - 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Longest OSC payload the scanner accumulates. Anything larger (an OSC 52
/// clipboard blob, a runaway unterminated sequence) is truncated in place; the
/// scanner still tracks the sequence to its terminator so stream state stays
/// aligned with the real parser.
const OSC_SCAN_MAX_BYTES: usize = 4096;
/// Undrained notifications kept per pane; older ones are dropped first. A pane
/// is drained every tick while its process lives, so this only bounds panes
/// nobody is sweeping.
const MAX_PENDING_NOTIFICATIONS: usize = 16;

#[derive(Debug, Default)]
enum OscScanState {
    #[default]
    Ground,
    Escape,
    Osc(Vec<u8>),
    /// Saw ESC inside an OSC: either the start of the ST terminator (`ESC \`)
    /// or a malformed sequence.
    OscEscape(Vec<u8>),
}

/// Byte-at-a-time scanner that runs alongside `vt100`, capturing notification
/// OSCs the parser would drop. Chunk boundaries are irrelevant: state carries
/// across calls, so a sequence split anywhere still parses.
#[derive(Debug, Default)]
pub struct OscNotificationScanner {
    state: OscScanState,
    pending: Vec<TerminalNotification>,
    /// The OSC 8 hyperlink edge completed by the most recent byte, handed back
    /// by `scan` so the pane can read the cursor at exactly that point.
    hyperlink: Option<OscHyperlink>,
    /// The newest OSC 7501 status not yet taken. Only the latest matters: it
    /// replaces whatever the agent reported before.
    status: Option<AgentTerminalStatus>,
}

/// One edge of an OSC 8 hyperlink (`ESC ] 8 ; params ; uri ST`): a non-empty
/// uri opens a link, an empty one closes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OscHyperlink {
    Open(String),
    Close,
}

/// Parse one OSC payload as a hyperlink edge. `None` for every other OSC.
pub fn parse_osc_hyperlink(payload: &str) -> Option<OscHyperlink> {
    let rest = payload.strip_prefix("8;")?;
    let (_params, uri) = rest.split_once(';')?;
    let uri = uri.trim();
    if uri.is_empty() {
        Some(OscHyperlink::Close)
    } else {
        Some(OscHyperlink::Open(uri.to_string()))
    }
}

/// A run of on-screen text an agent marked as a hyperlink. Held as text rather
/// than cell coordinates because the cells move (scrolling, scrollback, Ink
/// repaints) while the text the user clicks on does not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalHyperlink {
    pub text: String,
    pub url: String,
}

/// Recent hyperlinks kept per pane. Older ones fall off first; a link that has
/// scrolled this far away is no longer on screen to be clicked.
const MAX_TERMINAL_HYPERLINKS: usize = 512;

impl OscNotificationScanner {
    /// Advance one byte. Returns the hyperlink edge this byte completed, if any.
    pub fn scan(&mut self, byte: u8) -> Option<OscHyperlink> {
        self.state = match std::mem::take(&mut self.state) {
            OscScanState::Ground if byte == 0x1b => OscScanState::Escape,
            OscScanState::Ground => OscScanState::Ground,
            OscScanState::Escape if byte == b']' => OscScanState::Osc(Vec::new()),
            OscScanState::Escape if byte == 0x1b => OscScanState::Escape,
            OscScanState::Escape => OscScanState::Ground,
            OscScanState::Osc(bytes) if byte == 0x07 => {
                self.complete(bytes);
                OscScanState::Ground
            }
            OscScanState::Osc(bytes) if byte == 0x1b => OscScanState::OscEscape(bytes),
            OscScanState::Osc(mut bytes) => {
                if bytes.len() < OSC_SCAN_MAX_BYTES {
                    bytes.push(byte);
                }
                OscScanState::Osc(bytes)
            }
            OscScanState::OscEscape(bytes) if byte == b'\\' => {
                self.complete(bytes);
                OscScanState::Ground
            }
            OscScanState::OscEscape(_) if byte == 0x1b => OscScanState::Escape,
            OscScanState::OscEscape(_) => OscScanState::Ground,
        };
        self.hyperlink.take()
    }

    fn complete(&mut self, bytes: Vec<u8>) {
        let payload = String::from_utf8_lossy(&bytes);
        if let Some(edge) = parse_osc_hyperlink(&payload) {
            self.hyperlink = Some(edge);
            return;
        }
        if let Some(status) = parse_osc_agent_status(&payload) {
            // Antigravity emits OSC 7501 `failed` (with the quota/error text) and
            // `idle` back-to-back in the same drain chunk. Preserve an unread
            // failure so the trailing `idle` cannot erase it before the poll reads it.
            let keep_failure = status.state == "idle"
                && self
                    .status
                    .as_ref()
                    .is_some_and(|prev| matches!(prev.state.as_str(), "failed" | "error"));
            if !keep_failure {
                self.status = Some(status);
            }
            return;
        }
        if let Some(note) = parse_osc_notification(&payload) {
            if self.pending.len() >= MAX_PENDING_NOTIFICATIONS {
                self.pending.remove(0);
            }
            self.pending.push(note);
        }
    }

    pub fn take(&mut self) -> Vec<TerminalNotification> {
        std::mem::take(&mut self.pending)
    }

    pub fn take_status(&mut self) -> Option<AgentTerminalStatus> {
        self.status.take()
    }
}

/// The url under char column `col` of `line`. Agent-marked links win, `links`
/// newest first; otherwise a bare `http(s)://` or `file://` url in the text
/// itself, which is how most CLI output prints links.
///
/// Among agent links the longest text under the click wins, then the newest
/// (the same text can point somewhere new later). Codex redraws a link while
/// its url is still streaming in, so shorter pieces of the same text are on
/// record with the url cut short.
pub fn hyperlink_at<'a>(
    line: &str,
    col: usize,
    links: impl Iterator<Item = &'a TerminalHyperlink>,
) -> Option<String> {
    let chars: Vec<char> = line.chars().collect();
    if col >= chars.len() {
        return None;
    }
    let mut best: Option<(usize, &TerminalHyperlink)> = None;
    for link in links {
        let needle: Vec<char> = link.text.chars().collect();
        if needle.is_empty()
            || needle.len() > chars.len()
            || best.is_some_and(|(len, _)| needle.len() <= len)
        {
            continue;
        }
        let first = col.saturating_sub(needle.len() - 1);
        let last = col.min(chars.len() - needle.len());
        if (first..=last).any(|start| chars[start..start + needle.len()] == needle[..]) {
            best = Some((needle.len(), link));
        }
    }
    match best {
        Some((_, link)) => Some(link.url.clone()),
        None => bare_url_at(&chars, col),
    }
}

fn bare_url_at(chars: &[char], col: usize) -> Option<String> {
    let is_break = |c: char| c.is_whitespace() || matches!(c, '<' | '>' | '"' | '`' | '│' | '|');
    if is_break(chars[col]) {
        return None;
    }
    let mut start = col;
    while start > 0 && !is_break(chars[start - 1]) {
        start -= 1;
    }
    let mut end = col + 1;
    while end < chars.len() && !is_break(chars[end]) {
        end += 1;
    }
    let token: String = chars[start..end].iter().collect();
    // The url may sit inside punctuation: "(see https://x.y/z)." or "[1]:https://…".
    let offset = ["https://", "http://", "file://"]
        .iter()
        .filter_map(|scheme| token.find(scheme))
        .min()?;
    let url_start = start + token[..offset].chars().count();
    if col < url_start {
        return None;
    }
    let mut url = token[offset..].to_string();
    // Trailing sentence punctuation is not part of the url; a closing paren is,
    // only when the url opened one (wikipedia-style links).
    loop {
        let Some(last) = url.chars().last() else {
            break;
        };
        let unbalanced_paren = last == ')' && url.matches('(').count() < url.matches(')').count();
        if matches!(last, '.' | ',' | ';' | ':' | '!' | '?' | '\'' | ']' | '}') || unbalanced_paren
        {
            url.pop();
        } else {
            break;
        }
    }
    if url.ends_with("://") {
        return None;
    }
    if col >= url_start + url.chars().count() {
        return None;
    }
    Some(url)
}

/// The number of bytes a single cell's grapheme cluster can occupy.
///
/// This mirrors `vt100`'s own fixed-size cell storage (`CONTENT_BYTES = 22`).
/// Because the parser physically cannot hand us more than that, inline storage
/// of the same width is lossless: there is no heap-fallback case to get wrong.
const CELL_CONTENT_BYTES: usize = 22;

/// One cell's text, stored inline instead of in a `String`.
///
/// The grid is re-materialized from the parser on every frame that follows new
/// output, so a `String` here meant one heap allocation per cell — roughly 9,300
/// mallocs per frame for a full-screen pane, which profiling showed dominating
/// render time. Inline storage makes the whole cell `Copy`, so rebuilding a row
/// and cloning the visible window are both plain memory copies.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct CellContents {
    bytes: [u8; CELL_CONTENT_BYTES],
    len: u8,
}

impl CellContents {
    pub const SPACE: Self = Self::from_ascii(b' ');

    const fn from_ascii(byte: u8) -> Self {
        let mut bytes = [0u8; CELL_CONTENT_BYTES];
        bytes[0] = byte;
        Self { bytes, len: 1 }
    }

    /// Copies `text` inline. Anything that would not fit is truncated on a char
    /// boundary rather than panicking or corrupting UTF-8; vt100 cannot produce
    /// such a value, so this only guards future callers.
    pub fn new(text: &str) -> Self {
        let mut end = text.len().min(CELL_CONTENT_BYTES);
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        let mut bytes = [0u8; CELL_CONTENT_BYTES];
        bytes[..end].copy_from_slice(&text.as_bytes()[..end]);
        Self {
            bytes,
            len: end as u8,
        }
    }

    pub fn from_char(value: char) -> Self {
        let mut buffer = [0u8; 4];
        Self::new(value.encode_utf8(&mut buffer))
    }

    pub fn as_str(&self) -> &str {
        // Always valid: every constructor copies from an existing `&str` and
        // only ever cuts on a char boundary.
        str::from_utf8(&self.bytes[..self.len as usize]).unwrap_or_default()
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Text for a ratatui `Span`, which wants `Cow<'static, str>`.
    ///
    /// The overwhelmingly common cell is a single ASCII byte, and those are
    /// served from a static table — so the render path allocates nothing at all
    /// for ordinary text, and only pays for wide characters and emoji.
    pub fn span_text(&self) -> Cow<'static, str> {
        if self.len == 1 {
            if let Some(text) = ascii_str(self.bytes[0]) {
                return Cow::Borrowed(text);
            }
        }
        Cow::Owned(self.as_str().to_string())
    }
}

/// `[0, 1, 2, ..., 127]`, so any single ASCII byte can be handed out as a
/// `&'static str` slice of length one without allocating.
static ASCII_BYTES: [u8; 128] = {
    let mut table = [0u8; 128];
    let mut index = 0;
    while index < 128 {
        table[index] = index as u8;
        index += 1;
    }
    table
};

fn ascii_str(byte: u8) -> Option<&'static str> {
    let index = byte as usize;
    let slice = ASCII_BYTES.get(index..index.checked_add(1)?)?;
    str::from_utf8(slice).ok()
}

impl std::ops::Deref for CellContents {
    type Target = str;

    fn deref(&self) -> &str {
        self.as_str()
    }
}

impl fmt::Debug for CellContents {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(self.as_str(), formatter)
    }
}

impl PartialEq<str> for CellContents {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}

impl PartialEq<&str> for CellContents {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

impl From<&str> for CellContents {
    fn from(value: &str) -> Self {
        Self::new(value)
    }
}

/// A `Copy` cell with no heap tail: rebuilding a row and cloning the visible
/// window are both memory copies, and a scrollback row costs exactly its cells.
/// The assertion is here so a future field cannot quietly reintroduce a pointer
/// (and with it, a per-cell allocation) without someone noticing.
const _: () = assert!(std::mem::size_of::<StyledTerminalCell>() == 36);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StyledTerminalCell {
    pub contents: CellContents,
    pub fg: vt100::Color,
    pub bg: vt100::Color,
    pub bold: bool,
    pub dim: bool,
    pub italic: bool,
    pub underline: bool,
    pub inverse: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TerminalCursor {
    pub row: u16,
    pub col: u16,
    pub visible: bool,
}

impl TerminalPane {
    /// Spawn the user's shell when `command` is `None`, or spawn the supplied
    /// program and arguments when it is `Some`.
    ///
    /// Output is collected by a background reader thread. Call
    /// [`drain_output`](Self::drain_output) to feed pending bytes into the
    /// terminal buffer, then [`visible_lines_snapshot`](Self::visible_lines_snapshot)
    /// to render the current screen as plain text without draining again.
    pub fn spawn_shell_or_command(
        command: Option<TerminalCommand>,
        options: TerminalPaneOptions,
    ) -> Result<Self> {
        // A Kimi or GLM agent (Claude Code routed to OpenRouter) gets its key
        // here, in its own environment only, or is refused before anything
        // starts. Every agent launch passes through this spawn.
        let mut command = command;
        if let Some(command) = command.as_mut() {
            crate::openrouter::attach_credentials(command)?;
            require_agent_program(command)?;
        }
        // Reserve ownership and start the reaper before a fallible spawn can
        // leave a real child behind. Teardown never needs to spawn a thread.
        let child_reservation = child_reaper()?.reserve()?;
        let instance_id = command
            .as_ref()
            .and_then(|cmd| {
                cmd.env
                    .iter()
                    .rev()
                    .find(|(key, _)| key == "RUDDER_FABRIC_ATTEMPT_ID")
            })
            .and_then(|(_, value)| uuid::Uuid::parse_str(value).ok())
            .unwrap_or_else(uuid::Uuid::new_v4)
            .to_string();
        let launch_env = |name: &str| {
            command
                .as_ref()
                .and_then(|cmd| cmd.env.iter().rev().find(|(key, _)| key == name))
                .map(|(_, value)| value.clone())
        };
        let execution_profile = launch_env("RUDDER_EXECUTION_PROFILE");
        let agent_link_launch_json = launch_env("RUDDER_AGENT_LINK_LAUNCH");
        let remote_control_to_type = launch_env(TYPED_REMOTE_CONTROL_ENV).as_deref() == Some("1");
        let pty_system = portable_pty::native_pty_system();
        let pair = pty_system
            .openpty(options.size.pty_size())
            .context("failed to open PTY")?;
        #[cfg(unix)]
        let (stop_read, stop_write) =
            reader_stop_pipe().context("failed to create the PTY reader stop pipe")?;
        #[cfg(unix)]
        let reader_readiness = PtyReadiness::new(pair.master.as_raw_fd(), stop_read)
            .context("failed to initialize PTY reader readiness")?;

        // Answer Claude's and Codex's folder-trust prompt before it appears:
        // each agent starts in a fresh workspace nobody is watching. A Claude
        // worker also skips the main checkout's copy of the project memory.
        #[cfg(unix)]
        if let (Some(command), Some(cwd)) = (&command, &options.cwd) {
            crate::agent_trust::prepare_for_launch(command, cwd);
            crate::claude_memory::exclude_outer_memory(&command.args, cwd);
        }
        // After trust: trust keys on the agent program, and the fork's
        // workspace path is the agent's cwd inside its namespace too.
        let command = enter_fork(
            with_tool_cache_env(
                command,
                agent_tool_env(),
                options.cwd.as_deref(),
            ),
            options.cwd.as_deref(),
        );
        let mut builder = command_builder(command, &options.term)?;
        if let Some(cwd) = &options.cwd {
            builder.cwd(cwd);
        }

        let spawned_at_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis() as u64);
        let child = pair
            .slave
            .spawn_command(builder)
            .context("failed to spawn command in PTY")?;
        let child = OwnedPtyChild::new(child, child_reservation);
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .context("failed to clone PTY reader")?;
        #[cfg(unix)]
        if let Some(fd) = pair.master.as_raw_fd() {
            set_nonblocking(fd).context("failed to make the PTY nonblocking")?;
        }
        let stopped = Arc::new(AtomicBool::new(false));
        let input = Arc::new(Mutex::new(PtyInput {
            writer: pair.master.take_writer().context("failed to open PTY writer")?,
            waiting: Vec::new(),
            taken_at: Instant::now(),
            failed: false,
            stopped: Arc::clone(&stopped),
        }));
        let reader_input = Arc::clone(&input);
        let wants_theme_reports = Arc::new(AtomicBool::new(false));
        let reader_wants_theme_reports = Arc::clone(&wants_theme_reports);
        let (output_tx, output_rx) = mpsc::sync_channel(MAX_PTY_QUEUED_CHUNKS);
        let queued_output_bytes = Arc::new(AtomicUsize::new(0));
        let reader_queued_output = queued_output_bytes.clone();
        let output_waker: Arc<Mutex<Option<PtyOutputWaker>>> = Arc::new(Mutex::new(None));
        let reader_waker = Arc::clone(&output_waker);
        let reader_stop = ReaderStop {
            flag: Arc::clone(&stopped),
            #[cfg(unix)]
            wake: stop_write,
        };
        let reader_work = PtyReaderWork { reader, #[cfg(unix)] reader_readiness, input: reader_input,
            reader_wants_theme_reports, output_tx, reader_queued_output, reader_waker, stopped };
        let reader_thread = thread::Builder::new().name("rudder-pty-reader".to_string())
            .spawn(move || reader_work.run())
            .context("failed to start PTY reader thread")?;

        Ok(Self {
            instance_id,
            input_sequence: 0,
            spawned_at_ms,
            spawned_at: Instant::now(),
            execution_profile,
            agent_link_launch_json,
            remote_control_to_type,
            before_terminate: None,
            master: pair.master,
            child,
            input,
            wants_theme_reports,
            theme_generation: colors_generation(),
            output_rx,
            queued_output_bytes,
            output_eof: false,
            exit_observed: None,
            output_only: false,
            terminated: false,
            reader_thread: Some(reader_thread),
            reader_stop,
            screen_exporter: crate::terminal_stream::ScreenExporter::new(1, 16 * 1024, 128, 40_000),
            parser: vt100::Parser::new(
                options.size.rows,
                options.size.cols,
                options.scrollback_lines,
            ),
            size: options.size,
            alternate_history: Vec::new(),
            alternate_history_offset: 0,
            last_alternate_snapshot: Vec::new(),
            alternate_history_limit: options.scrollback_lines.max(DEFAULT_ROWS as usize),
            region_scrollback: Vec::new(),
            region_scrollback_offset: 0,
            region_scrollback_limit: options.scrollback_lines,
            render_generation: 0,
            tracked_scroll_region: None,
            ansi_state: AnsiTrackState::Ground,
            notification_scanner: OscNotificationScanner::default(),
            open_hyperlink: None,
            hyperlinks: std::collections::VecDeque::new(),
            styled_lines_cache: None,
            output_log: String::new(),
            output_log_limit: 200_000,
            live_screen_only: options.live_screen_only,
            output_waker,
        })
    }

    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    /// Any intervening write (even a partial one) invalidates deferred input.
    pub fn input_sequence(&self) -> u64 {
        self.input_sequence
    }

    pub fn spawned_at_ms(&self) -> u64 {
        self.spawned_at_ms
    }

    /// How long ago the process was started.
    pub fn age(&self) -> Duration {
        self.spawned_at.elapsed()
    }
    pub fn execution_profile(&self) -> Option<&str> {
        self.execution_profile.as_deref()
    }

    pub fn agent_link_launch_json(&self) -> Option<&str> {
        self.agent_link_launch_json.as_deref()
    }

    /// True until [`remote_control_typed`](Self::remote_control_typed) for
    /// a pane launched with `TYPED_REMOTE_CONTROL_ENV=1`.
    pub fn remote_control_to_type(&self) -> bool {
        self.remote_control_to_type
    }

    pub fn remote_control_typed(&mut self) {
        self.remote_control_to_type = false;
    }

    /// Invalidate control capabilities before any PTY process-tree teardown,
    /// including implicit drop during replacement or deletion.
    pub fn set_before_terminate(&mut self, callback: Arc<dyn Fn() + Send + Sync>) {
        self.before_terminate = Some(callback);
    }

    /// Install (or replace) the waker the reader thread fires after each output
    /// send. Called by the app right after spawning a pane so PTY output wakes the
    /// main loop; panes never given a waker simply fall back to the tick cadence.
    pub fn set_output_waker(&self, waker: PtyOutputWaker) {
        if let Ok(mut guard) = self.output_waker.lock() {
            *guard = Some(waker);
        }
    }

    /// Never waits for the program: see `PtyInput`.
    pub fn write_input(&mut self, bytes: &[u8]) -> Result<()> {
        if self.output_only {
            return Err(anyhow!("command finished; retained output is read-only"));
        }
        if self.terminated {
            return Err(anyhow!("process teardown requested; input unavailable"));
        }
        self.input_sequence += 1;
        match PtyInput::send(&self.input, bytes) {
            Ok(()) => Ok(()),
            Err(err) => {
                if let Some(reason) = self.child_exit_summary() {
                    Err(anyhow!("agent process exited ({reason})"))
                } else {
                    Err(anyhow::Error::new(err).context("failed to write input to PTY"))
                }
            }
        }
    }

    pub fn input_state(&self) -> InputState {
        match self.input.lock() {
            Ok(input) if input.failed => InputState::Failed,
            Ok(input) if !input.waiting.is_empty() => InputState::Waiting,
            Ok(input) => InputState::Taken(input.taken_at),
            Err(_) => InputState::Failed,
        }
    }

    fn child_exit_summary(&mut self) -> Option<String> {
        match self.try_wait() {
            Ok(Some(status)) => {
                let code = status.exit_code();
                if status.success() {
                    Some("exit 0".to_string())
                } else {
                    Some(describe_exit_code(code))
                }
            }
            _ => None,
        }
    }

    pub fn is_alive(&mut self) -> bool {
        match self.try_wait() {
            Ok(None) => true,
            Ok(Some(_)) => false,
            Err(_) => self.child.process_id().is_some(),
        }
    }

    pub fn resize(&mut self, size: TerminalSize) -> Result<()> {
        self.master
            .resize(size.pty_size())
            .context("failed to resize PTY")?;
        self.parser.screen_mut().set_size(size.rows, size.cols);
        self.screen_exporter.mark_changed();
        self.size = size;
        self.last_alternate_snapshot.clear();
        self.tracked_scroll_region = None;
        // Region scrollback rows were captured at the old column width; rendering
        // them under the new geometry splices mismatched-width rows. Drop the
        // captured history and offset so the post-resize view is consistent.
        self.region_scrollback.clear();
        self.region_scrollback_offset = 0;
        self.invalidate_render_cache();
        Ok(())
    }

    /// A scheduling hint only; EOF and exit are independently observed.
    pub fn has_pending_output(&self) -> bool {
        self.queued_output_bytes.load(Ordering::Acquire) != 0
    }

    /// Drain a bounded batch of process output into the terminal buffer.
    ///
    /// The returned bytes are raw terminal output for logging/debugging, at
    /// most MAX_PTY_DRAIN_BYTES plus part of one read. The
    /// in-memory buffer is updated before this method returns. Remaining bytes
    /// stay queued in order; bounded reads let input and other panes progress
    /// even while a command continuously writes output.
    pub fn drain_output(&mut self) -> Vec<u8> {
        self.report_theme_change();
        let mut drained = Vec::new();
        let started = Instant::now();
        while drained.len() < MAX_PTY_DRAIN_BYTES
            && (drained.is_empty() || started.elapsed() < PTY_DRAIN_BUDGET)
        {
            match self.output_rx.try_recv() {
                Ok(chunk) => {
                    // Saturation also supports test-only receiver replacement;
                    // this hint grants no status or completion authority.
                    let _ = self.queued_output_bytes.fetch_update(
                        Ordering::AcqRel,
                        Ordering::Acquire,
                        |queued| Some(queued.saturating_sub(chunk.len())),
                    );
                    self.process_output_chunk(&chunk);
                    self.append_output_log(&chunk);
                    drained.extend_from_slice(&chunk);
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    self.output_eof = true;
                    break;
                }
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }
        if !drained.is_empty() {
            self.invalidate_render_cache();
        }
        drained
    }

    /// Drain batches until the queue is empty or `budget` has passed. For the
    /// pane on screen: an agent that was not selected has a backlog of up to a
    /// full queue, and one bounded batch per frame showed it catching up over
    /// a dozen frames (100-300ms) after the selection moved to it.
    pub fn drain_output_within(&mut self, budget: Duration) -> Vec<u8> {
        let started = Instant::now();
        let mut drained = self.drain_output();
        while !drained.is_empty() && started.elapsed() < budget {
            let more = self.drain_output();
            if more.is_empty() {
                break;
            }
            drained.extend_from_slice(&more);
        }
        drained
    }

    /// The terminal's colors changed (light/dark): tell an agent that asked.
    fn report_theme_change(&mut self) {
        let generation = colors_generation();
        if generation == self.theme_generation {
            return;
        }
        self.theme_generation = generation;
        if !self.wants_theme_reports.load(Ordering::Relaxed) {
            return;
        }
        if let Some(report) = theme_change_report() {
            let _ = self.write_input(&report);
        }
    }

    /// Return the current visible terminal rows as plain text.
    ///
    /// This omits attributes, cursor shape, selection state, and image/graphics
    /// protocols. Those are the main reasons the interface is isolated: a later
    /// `alacritty_terminal` backend can preserve richer cell metadata while
    /// keeping callers on this app-facing API.
    pub fn visible_lines(&mut self) -> Vec<String> {
        self.drain_output();
        self.visible_lines_snapshot()
    }

    /// Whether `needle` appears on the child's live screen right now — the
    /// current rows, regardless of any scrollback offset Rudder's own viewport
    /// is showing. Drains pending output first so the answer reflects the
    /// latest repaint. Used to read a TUI's mode off its own chrome (e.g. the
    /// footer Claude Code shows while its transcript view is open).
    pub fn live_screen_contains(&mut self, needle: &str) -> bool {
        self.live_screen_lines()
            .iter()
            .any(|line| line.contains(needle))
    }

    /// The child's live screen rows right now (see `live_screen_contains`),
    /// after draining its pending output.
    pub fn live_screen_lines(&mut self) -> Vec<String> {
        self.drain_output();
        self.live_lines_snapshot()
    }

    /// The child's screen as drained so far, wherever the user has scrolled the
    /// view. What the pane is doing (a prompt, a spinner, its composer) is read
    /// from these rows; `visible_lines_snapshot` is what the user is looking
    /// at. vt100 reads rows through its scrollback offset, so a pane scrolled
    /// back answered with old rows (an old prompt, or a message about one).
    pub fn live_lines_snapshot(&mut self) -> Vec<String> {
        let view = self.parser.screen().scrollback();
        self.parser.screen_mut().set_scrollback(0);
        let lines = self.current_visible_lines_snapshot();
        self.parser.screen_mut().set_scrollback(view);
        lines
    }

    /// The live screen's cells (see `live_lines_snapshot`), after draining
    /// pending output: what the pane shows now, styles included.
    pub fn live_styled_rows(&mut self) -> Vec<Vec<StyledTerminalCell>> {
        self.drain_output();
        self.live_styled_snapshot()
    }

    /// Styles from the same parser frame as live_lines_snapshot, without
    /// consuming more output between the two reads.
    pub fn live_styled_snapshot(&mut self) -> Vec<Vec<StyledTerminalCell>> {
        let view = self.parser.screen().scrollback();
        self.parser.screen_mut().set_scrollback(0);
        let rows = self.current_styled_screen_rows();
        self.parser.screen_mut().set_scrollback(view);
        rows
    }

    pub fn visible_lines_snapshot(&self) -> Vec<String> {
        // Plan-mode front-end: always the live screen, no scrollback (see the field doc).
        if self.live_screen_only {
            return self.current_visible_lines_snapshot();
        }
        if let Some(snapshot) = self.alternate_history_snapshot() {
            return snapshot.clone();
        }

        if self.region_scrollback_offset == 0 {
            return self.current_visible_lines_snapshot();
        }

        self.region_scrollback_view(self.current_visible_lines_snapshot(), |cells| {
            styled_cells_to_plain(cells)
        })
    }

    pub fn output_log_snapshot(&self) -> &str {
        &self.output_log
    }

    fn current_visible_lines_snapshot(&self) -> Vec<String> {
        self.parser
            .screen()
            .rows(0, self.size.cols)
            .map(|line| line.trim_end_matches(' ').to_string())
            .collect()
    }

    pub fn styled_lines(&mut self) -> Vec<Vec<StyledTerminalCell>> {
        self.drain_output();
        self.styled_lines_snapshot()
    }

    pub fn styled_lines_snapshot(&mut self) -> Vec<Vec<StyledTerminalCell>> {
        if self.styled_lines_cache.is_none() {
            self.styled_lines_cache = Some(self.compute_styled_lines_snapshot());
        }
        self.styled_lines_cache.clone().unwrap_or_default()
    }

    pub fn styled_line_window_snapshot(
        &mut self,
        height: usize,
    ) -> (usize, Vec<Vec<StyledTerminalCell>>) {
        if self.styled_lines_cache.is_none() {
            self.styled_lines_cache = Some(self.compute_styled_lines_snapshot());
        }
        let Some(rows) = self.styled_lines_cache.as_ref() else {
            return (0, Vec::new());
        };
        let start = rows.len().saturating_sub(height);
        (start, rows[start..].iter().take(height).cloned().collect())
    }

    /// The last `height` rows that have anything on them, ending at the
    /// lowest non-blank row (or the cursor row, whichever is lower), for a
    /// thumbnail of the pane. A screen taller than its content keeps its
    /// output and composer at the top, so the plain bottom window would be
    /// blank. Reuses the render cache; cells are `Copy`, nothing per cell
    /// allocates.
    pub fn styled_tail_window_snapshot(&mut self, height: usize) -> Vec<Vec<StyledTerminalCell>> {
        if self.styled_lines_cache.is_none() {
            self.styled_lines_cache = Some(self.compute_styled_lines_snapshot());
        }
        let Some(rows) = self.styled_lines_cache.as_ref() else {
            return Vec::new();
        };
        let content_end = rows
            .iter()
            .rposition(|row| row.iter().any(|cell| cell.contents.as_str().trim() != ""))
            .map(|last| last + 1)
            .unwrap_or(0);
        // The cursor row counts as content only on the live screen (no
        // scrollback offset), where screen rows and cache rows line up.
        let cursor_end = if rows.len() == self.size.rows as usize {
            (self.parser.screen().cursor_position().0 as usize + 1).min(rows.len())
        } else {
            0
        };
        let end = content_end.max(cursor_end);
        let start = end.saturating_sub(height);
        rows[start..end].to_vec()
    }

    fn compute_styled_lines_snapshot(&self) -> Vec<Vec<StyledTerminalCell>> {
        // Plan-mode front-end: always the live screen, no scrollback (see the field doc).
        if self.live_screen_only {
            return self.current_styled_screen_rows();
        }
        if let Some(snapshot) = self.alternate_history_snapshot() {
            return snapshot
                .iter()
                .map(|line| {
                    line.chars()
                        .map(|ch| StyledTerminalCell::plain(CellContents::from_char(ch)))
                        .collect()
                })
                .collect();
        }

        let current = self.current_styled_screen_rows();
        if self.region_scrollback_offset > 0 {
            return self.region_scrollback_view(current, Clone::clone);
        }

        current
    }

    fn current_styled_screen_rows(&self) -> Vec<Vec<StyledTerminalCell>> {
        let mut rows = Vec::with_capacity(self.size.rows as usize);

        for row in 0..self.size.rows {
            rows.push(self.styled_screen_row(row));
        }

        rows
    }

    fn styled_screen_row(&self, row: u16) -> Vec<StyledTerminalCell> {
        let screen = self.parser.screen();
        let mut cells = Vec::with_capacity(self.size.cols as usize);
        for col in 0..self.size.cols {
            let Some(cell) = screen.cell(row, col) else {
                continue;
            };
            if cell.is_wide_continuation() {
                continue;
            }
            let contents = if cell.has_contents() {
                CellContents::new(cell.contents())
            } else {
                CellContents::SPACE
            };
            cells.push(StyledTerminalCell {
                contents,
                fg: cell.fgcolor(),
                bg: cell.bgcolor(),
                bold: cell.bold(),
                dim: cell.dim(),
                italic: cell.italic(),
                underline: cell.underline(),
                inverse: cell.inverse(),
            });
        }

        trim_styled_cells(&mut cells);
        cells
    }

    fn region_scrollback_view<T, F>(&self, current: Vec<T>, map_history: F) -> Vec<T>
    where
        T: Clone,
        F: Fn(&Vec<StyledTerminalCell>) -> T,
    {
        let height = self.size.rows as usize;
        let total = self.region_scrollback.len() + current.len();
        let end = total.saturating_sub(self.region_scrollback_offset);
        let start = end.saturating_sub(height);
        let mut rows = Vec::with_capacity(height);

        for index in start..end {
            if index < self.region_scrollback.len() {
                rows.push(map_history(&self.region_scrollback[index]));
            } else if let Some(row) = current.get(index - self.region_scrollback.len()) {
                rows.push(row.clone());
            }
        }

        rows
    }

    pub fn size(&self) -> TerminalSize {
        self.size
    }

    /// How many rows of history this pane retains before the oldest fall off.
    pub fn scrollback_limit(&self) -> usize {
        self.region_scrollback_limit
    }

    pub fn scrollback(&self) -> usize {
        if self.parser.screen().alternate_screen() {
            return self.alternate_history_offset;
        }
        self.parser.screen().scrollback() + self.region_scrollback_offset
    }

    pub fn wants_sgr_mouse_events(&mut self) -> bool {
        self.drain_output();
        self.wants_sgr_mouse_events_snapshot()
    }

    pub fn wants_sgr_mouse_events_snapshot(&self) -> bool {
        if self.output_only {
            return false;
        }
        let screen = self.parser.screen();
        screen.mouse_protocol_mode() != vt100::MouseProtocolMode::None
            && screen.mouse_protocol_encoding() == vt100::MouseProtocolEncoding::Sgr
    }

    pub fn uses_alternate_screen(&mut self) -> bool {
        self.drain_output();
        self.uses_alternate_screen_snapshot()
    }

    pub fn uses_alternate_screen_snapshot(&self) -> bool {
        self.parser.screen().alternate_screen()
    }

    pub fn scrollback_by(&mut self, rows: isize) {
        if self.parser.screen().alternate_screen() {
            self.capture_alternate_snapshot();
            let max_offset = self.alternate_history.len().saturating_sub(1);
            let before = self.alternate_history_offset;
            self.alternate_history_offset = if rows.is_negative() {
                self.alternate_history_offset
                    .saturating_sub(rows.unsigned_abs())
            } else {
                self.alternate_history_offset.saturating_add(rows as usize)
            }
            .min(max_offset);
            if self.alternate_history_offset != before {
                self.invalidate_render_cache();
            }
            return;
        }

        let before = self.scrollback();
        if rows.is_negative() {
            let mut remaining = rows.unsigned_abs();
            if self.region_scrollback_offset > 0 {
                let consumed = remaining.min(self.region_scrollback_offset);
                self.region_scrollback_offset -= consumed;
                remaining -= consumed;
            }
            if remaining > 0 {
                let parser_before = self.parser.screen().scrollback();
                self.parser
                    .screen_mut()
                    .set_scrollback(parser_before.saturating_sub(remaining));
            }
        } else if rows > 0 {
            let mut remaining = rows as usize;
            if self.region_scrollback_offset == 0 {
                let parser_before = self.parser.screen().scrollback();
                self.parser
                    .screen_mut()
                    .set_scrollback(parser_before.saturating_add(remaining));
                let parser_after = self.parser.screen().scrollback();
                remaining = remaining.saturating_sub(parser_after.saturating_sub(parser_before));
            }
            if remaining > 0 && !self.region_scrollback.is_empty() {
                self.region_scrollback_offset = self
                    .region_scrollback_offset
                    .saturating_add(remaining)
                    .min(self.region_scrollback.len());
            }
        }

        if self.scrollback() != before {
            self.invalidate_render_cache();
        }
    }

    pub fn reset_scrollback(&mut self) {
        if self.alternate_history_offset != 0
            || self.region_scrollback_offset != 0
            || self.parser.screen().scrollback() != 0
        {
            self.alternate_history_offset = 0;
            self.region_scrollback_offset = 0;
            self.parser.screen_mut().set_scrollback(0);
            self.invalidate_render_cache();
        }
    }

    /// Where the view's first row sits in the pane's whole history, counted
    /// from the oldest line kept: region scrollback, then the parser's own
    /// scrollback, then the live screen (the same order `scrollback_by` walks).
    ///
    /// A mouse selection is anchored to these line numbers, not to screen
    /// rows, so it stays on the same text while the view scrolls under it (a
    /// drag past the pane's edge, the wheel, new output while scrolled back)
    /// and can reach rows that are no longer on screen. Counting from the top
    /// keeps a line's number fixed as output arrives below it.
    ///
    /// The alternate screen keeps whole-frame history instead of lines, and a
    /// live-only pane has none, so both answer 0: there the screen rows ARE
    /// the line numbers.
    pub fn view_top_line(&mut self) -> usize {
        if self.live_screen_only || self.parser.screen().alternate_screen() {
            return 0;
        }
        let history = self.region_scrollback.len() + self.parser_scrollback_len();
        history.saturating_sub(self.scrollback())
    }

    /// Plain text of history lines `start..=end` (see `view_top_line`), one
    /// entry per line; a line that is gone (trimmed off the far end of the
    /// history) comes back empty. The parser's scrollback is only readable
    /// through its view, so the view is moved to each stretch and put back.
    pub fn history_lines(&mut self, start: usize, end: usize) -> Vec<String> {
        if end < start {
            return Vec::new();
        }
        if self.live_screen_only || self.parser.screen().alternate_screen() {
            let visible = self.visible_lines_snapshot();
            return (start..=end)
                .map(|index| visible.get(index).cloned().unwrap_or_default())
                .collect();
        }
        let region = self.region_scrollback.len();
        let history = self.parser_scrollback_len();
        let rows = self.size.rows as usize;
        let saved = self.parser.screen().scrollback();
        let mut lines = Vec::with_capacity(end - start + 1);
        let mut index = start;
        while index <= end {
            if index < region {
                lines.push(styled_cells_to_plain(&self.region_scrollback[index]));
                index += 1;
                continue;
            }
            let line = index - region;
            if line >= history + rows {
                break;
            }
            // Put `line` at the top of the view (or as high as it can go).
            let offset = history.saturating_sub(line);
            self.parser.screen_mut().set_scrollback(offset);
            let top = history - offset;
            for text in self
                .current_visible_lines_snapshot()
                .into_iter()
                .skip(line - top)
            {
                if index > end {
                    break;
                }
                lines.push(text);
                index += 1;
            }
        }
        self.parser.screen_mut().set_scrollback(saved);
        lines.resize(end - start + 1, String::new());
        lines
    }

    /// How many lines the parser holds above its screen. vt100 has no getter
    /// for it, but clamps an over-large offset to exactly that.
    fn parser_scrollback_len(&mut self) -> usize {
        let screen = self.parser.screen_mut();
        let saved = screen.scrollback();
        screen.set_scrollback(usize::MAX);
        let len = screen.scrollback();
        screen.set_scrollback(saved);
        len
    }

    pub fn cursor(&self) -> TerminalCursor {
        let (row, col) = self.parser.screen().cursor_position();
        TerminalCursor {
            row,
            col,
            visible: !self.output_only && !self.parser.screen().hide_cursor(),
        }
    }

    pub fn child_process_id(&self) -> Option<u32> {
        if self.exit_observed.is_some() {
            None
        } else {
            self.child.process_id()
        }
    }

    pub fn try_wait(&mut self) -> Result<Option<portable_pty::ExitStatus>> {
        if let Some((status, _)) = &self.exit_observed {
            return Ok(Some(status.clone()));
        }
        let status = self
            .child
            .try_wait()
            .context("failed to poll child status")?;
        if let Some(status) = &status {
            self.exit_observed = Some((status.clone(), Instant::now()));
        }
        Ok(status)
    }

    pub fn exit_observed(&self) -> bool {
        self.exit_observed.is_some()
    }

    pub fn is_output_only(&self) -> bool {
        self.output_only
    }

    /// Process exit and reader completion are independent. Never block the App
    /// or consume bytes here: planners must receive every drained raw chunk.
    /// A descendant holding the slave cannot delay exit finalization forever.
    pub fn try_wait_after_output(&mut self) -> Result<Option<portable_pty::ExitStatus>> {
        let status = self.try_wait()?;
        if status.is_some()
            && !self.output_eof
            && self
                .exit_observed
                .as_ref()
                .is_some_and(|(_, at)| at.elapsed() < EXIT_OUTPUT_GRACE)
        {
            return Ok(None);
        }
        Ok(status)
    }

    /// Retain the emulator of an exited plain command, never a writable child
    /// or an old process ID that Drop might later signal after PID reuse.
    pub fn retain_output_after_exit(&mut self) {
        if self.exit_observed.is_none() {
            return;
        }
        self.terminate_child();
        self.output_only = true;
        self.drain_output();
    }

    /// Invalidate controls and request process-group teardown without waiting
    /// on the actor. `try_wait`/`child_process_id` report actual reaping, which
    /// can remain pending while the OS finishes draining a terminal.
    pub fn request_termination(&mut self) {
        self.terminate_child();
    }
}

impl StyledTerminalCell {
    pub fn plain(contents: CellContents) -> Self {
        Self {
            contents,
            fg: vt100::Color::Default,
            bg: vt100::Color::Default,
            bold: false,
            dim: false,
            italic: false,
            underline: false,
            inverse: false,
        }
    }
}

fn trim_styled_cells(cells: &mut Vec<StyledTerminalCell>) {
    while cells
        .last()
        .is_some_and(|cell| cell.contents == " " && cell.bg == vt100::Color::Default)
    {
        cells.pop();
    }
}

fn styled_cells_to_plain(cells: &[StyledTerminalCell]) -> String {
    let mut text = String::new();
    for cell in cells {
        text.push_str(cell.contents.as_str());
    }
    text
}

impl TerminalPane {
    fn process_output_chunk(&mut self, chunk: &[u8]) {
        for byte in chunk {
            self.capture_top_origin_scroll_region_line_before(*byte);
            self.parser.process(&[*byte]);
            self.track_ansi_byte(*byte);
            if let Some(edge) = self.notification_scanner.scan(*byte) {
                self.on_hyperlink_edge(edge);
            }
        }
        self.screen_exporter.observe(chunk);
        self.capture_alternate_snapshot();
    }

    /// A complete canonical snapshot. App-owned parsing, no byte-tail replay or IO.
    pub fn canonical_screen(&mut self) -> Result<serde_json::Value> {
        let snapshot = if self.output_eof {
            self.screen_exporter.capture_final(self.parser.screen_mut())
        } else {
            self.screen_exporter.capture(self.parser.screen_mut(), true, true)
        }.map_err(|error| anyhow::anyhow!("terminal screen is unavailable: {error:?}"))?;
        let scrollback = self.parser.screen().scrollback();
        self.parser.screen_mut().set_scrollback(0);
        let text = self.parser.screen().contents();
        self.parser.screen_mut().set_scrollback(scrollback);
        Ok(serde_json::json!({"version":1,"type":"terminal-screen",
            "generation": self.instance_id, "sequence":snapshot.cursor.sequence,
            "reset":snapshot.reset,"gap":snapshot.gap,"screen":snapshot.wire_screen()?,
            "text":text}))
    }

    /// An OSC 8 edge has just been parsed, so the cursor sits exactly where the
    /// linked text starts (open) or ends (close).
    fn on_hyperlink_edge(&mut self, edge: OscHyperlink) {
        let cursor = self.parser.screen().cursor_position();
        // An open while another is open implicitly closes the first.
        if let Some((url, start)) = self.open_hyperlink.take() {
            self.record_hyperlink(url, start, cursor);
        }
        if let OscHyperlink::Open(url) = edge {
            self.open_hyperlink = Some((url, cursor));
        }
    }

    fn record_hyperlink(&mut self, url: String, start: (u16, u16), end: (u16, u16)) {
        if end < start {
            return;
        }
        // The cursor is in live-grid coordinates; read the live grid even if the
        // user is scrolled back right now.
        let scrolled = self.parser.screen().scrollback();
        if scrolled != 0 {
            self.parser.screen_mut().set_scrollback(0);
        }
        let screen = self.parser.screen();
        let (_, cols) = screen.size();
        let mut texts = Vec::new();
        // One entry per screen row: a link that wrapped is clicked one row at a time.
        for row in start.0..=end.0 {
            let from = if row == start.0 { start.1 } else { 0 };
            let to = if row == end.0 { end.1 } else { cols };
            if to <= from {
                continue;
            }
            let text = screen
                .contents_between(row, from, row, to)
                .trim()
                .to_string();
            if !text.is_empty() {
                texts.push(text);
            }
        }
        if scrolled != 0 {
            self.parser.screen_mut().set_scrollback(scrolled);
        }
        for text in texts {
            let link = TerminalHyperlink {
                text,
                url: url.clone(),
            };
            self.hyperlinks.retain(|existing| existing != &link);
            if self.hyperlinks.len() >= MAX_TERMINAL_HYPERLINKS {
                self.hyperlinks.pop_front();
            }
            self.hyperlinks.push_back(link);
        }
    }

    /// The url under column `col` (a char index) of `line`, a row of this pane
    /// as shown: an OSC 8 link the agent emitted, else a bare url in the text.
    pub fn hyperlink_at(&self, line: &str, col: usize) -> Option<String> {
        hyperlink_at(line, col, self.hyperlinks.iter().rev())
    }

    /// Drain desktop-notification OSCs (777/9) the worker emitted since the
    /// last call. The sweep re-emits these to the outer terminal — the only way
    /// a backend's own "needs your permission" notification survives the
    /// embedded parser.
    pub fn take_notifications(&mut self) -> Vec<TerminalNotification> {
        self.notification_scanner.take()
    }

    /// The newest OSC 7501 status the agent reported since the last call
    /// (Antigravity; see `AgentTerminalStatus`).
    pub fn take_agent_status(&mut self) -> Option<AgentTerminalStatus> {
        self.notification_scanner.take_status()
    }

    fn capture_top_origin_scroll_region_line_before(&mut self, byte: u8) {
        if byte != b'\n' {
            return;
        }

        let Some((top, bottom)) = self.tracked_scroll_region else {
            return;
        };
        if top != 0 || bottom >= self.size.rows.saturating_sub(1) {
            return;
        }

        let (cursor_row, _) = self.parser.screen().cursor_position();
        if cursor_row != bottom {
            return;
        }

        let cells = self.styled_screen_row(top);
        if cells.is_empty() {
            return;
        }
        self.push_region_scrollback(cells);
    }

    fn push_region_scrollback(&mut self, cells: Vec<StyledTerminalCell>) {
        self.region_scrollback.push(cells);
        if self.region_scrollback_offset > 0 {
            self.region_scrollback_offset = self
                .region_scrollback_offset
                .saturating_add(1)
                .min(self.region_scrollback.len());
        }

        if self.region_scrollback.len() > self.region_scrollback_limit {
            let overflow = self.region_scrollback.len() - self.region_scrollback_limit;
            self.region_scrollback.drain(0..overflow);
            self.region_scrollback_offset = self.region_scrollback_offset.saturating_sub(overflow);
        }
        self.invalidate_render_cache();
    }

    fn track_ansi_byte(&mut self, byte: u8) {
        let state = std::mem::replace(&mut self.ansi_state, AnsiTrackState::Ground);
        self.ansi_state = match state {
            AnsiTrackState::Ground if byte == 0x1b => AnsiTrackState::Escape,
            AnsiTrackState::Ground => AnsiTrackState::Ground,
            AnsiTrackState::Escape if byte == b'[' => AnsiTrackState::Csi(Vec::new()),
            AnsiTrackState::Escape if byte == 0x1b => AnsiTrackState::Escape,
            AnsiTrackState::Escape => {
                // ESC c (full reset) clears the parser's region too.
                if byte == b'c' {
                    self.tracked_scroll_region = None;
                }
                AnsiTrackState::Ground
            }
            AnsiTrackState::Csi(mut bytes) => {
                bytes.push(byte);
                if (0x40..=0x7e).contains(&byte) {
                    self.apply_tracked_csi(&bytes);
                    AnsiTrackState::Ground
                } else {
                    AnsiTrackState::Csi(bytes)
                }
            }
        };
    }

    fn apply_tracked_csi(&mut self, bytes: &[u8]) {
        if bytes.last() != Some(&b'r') {
            return;
        }
        let params = &bytes[..bytes.len().saturating_sub(1)];
        if params
            .iter()
            .any(|byte| !byte.is_ascii_digit() && *byte != b';')
        {
            return;
        }

        // Exactly vt100's DECSTBM: a missing or zero top is row 1, a missing or
        // zero bottom is the last row, and a region of fewer than two rows
        // resets to the full screen. Any other reading captures rows the parser
        // never scrolled (Codex's `ESC[1;1r` stacked copies of the top row).
        let text = String::from_utf8_lossy(params);
        let mut parts = text.split(';');
        let mut param = || parts.next().and_then(|part| part.parse::<u16>().ok()).unwrap_or(0);
        let (top, bottom) = (param(), param());
        let top = top.max(1) - 1;
        let bottom = if bottom == 0 { self.size.rows } else { bottom };
        let bottom = (bottom - 1).min(self.size.rows.saturating_sub(1));
        self.tracked_scroll_region = (top < bottom).then_some((top, bottom));
    }

    fn capture_alternate_snapshot(&mut self) {
        if !self.parser.screen().alternate_screen() {
            self.alternate_history_offset = 0;
            self.last_alternate_snapshot.clear();
            return;
        }

        let snapshot = self.current_visible_lines_snapshot();
        if snapshot == self.last_alternate_snapshot {
            return;
        }

        self.last_alternate_snapshot = snapshot.clone();
        self.alternate_history.push(snapshot);
        self.invalidate_render_cache();
        if self.alternate_history.len() > self.alternate_history_limit {
            let overflow = self.alternate_history.len() - self.alternate_history_limit;
            self.alternate_history.drain(0..overflow);
            self.alternate_history_offset = self.alternate_history_offset.saturating_sub(overflow);
            self.invalidate_render_cache();
        }
    }

    fn alternate_history_snapshot(&self) -> Option<&Vec<String>> {
        if !self.parser.screen().alternate_screen() || self.alternate_history_offset == 0 {
            return None;
        }
        let index = self
            .alternate_history
            .len()
            .checked_sub(1 + self.alternate_history_offset)?;
        self.alternate_history.get(index)
    }

    /// Drop the materialized styled-cell grid so the next snapshot rebuilds it.
    /// Called on every path that changes what the screen shows; also public so
    /// benchmarks can measure a cold rebuild without faking terminal output.
    pub fn invalidate_render_cache(&mut self) {
        self.styled_lines_cache = None;
        self.render_generation = self.render_generation.wrapping_add(1);
    }

    /// See the field: changes whenever the visible content may have.
    pub fn render_generation(&self) -> u64 {
        self.render_generation
    }

    fn append_output_log(&mut self, chunk: &[u8]) {
        self.output_log.push_str(&String::from_utf8_lossy(chunk));
        if self.output_log.len() > self.output_log_limit {
            let overflow = self.output_log.len() - self.output_log_limit;
            let drain_to = self
                .output_log
                .char_indices()
                .map(|(index, _)| index)
                .find(|index| *index >= overflow)
                .unwrap_or(overflow);
            self.output_log.drain(..drain_to);
        }
    }
}

impl Drop for TerminalPane {
    fn drop(&mut self) {
        self.terminate_child();
        self.reader_stop.stop();
        // An inherited slave can delay EOF. Never join a reader on the App
        // actor. The stop ends its readiness wait, which closes the remaining master handles;
        // Darwin can then finish ttywait and the reserved reaper proves exit.
        self.reader_thread.take();
    }
}

/// A shell reports a signal death as 128 + signal number, so an agent killed by
/// SIGTERM surfaces as the bare number 143 — which tells the reader nothing about
/// what happened, and in particular does not say that the agent was KILLED rather
/// than that its work failed. Name the signal so the death note is diagnosable.
pub fn describe_exit_code(code: u32) -> String {
    let signal = match code {
        130 => Some("SIGINT"),
        137 => Some("SIGKILL"),
        139 => Some("SIGSEGV"),
        143 => Some("SIGTERM"),
        _ => None,
    };
    match signal {
        // SIGKILL is overwhelmingly the OOM killer on a dev machine; SIGTERM is a
        // deliberate stop, from Rudder's own teardown, a system shutdown/sleep, or
        // a manual kill. Both mean the work was interrupted, not that it errored.
        Some("SIGKILL") => "killed (SIGKILL) - usually the OS out-of-memory killer".to_string(),
        Some("SIGTERM") => {
            "terminated (SIGTERM) - stopped by Rudder, a system shutdown, or a manual kill"
                .to_string()
        }
        Some(name) => format!("killed by {name}"),
        None => format!("exit {code}"),
    }
}

impl TerminalPane {
    /// Invalidate controls and request teardown; never wait on the actor.
    ///
    /// `portable-pty` runs `setsid()` in the child's `pre_exec`, so the child
    /// is a session/process-group leader and its pgid equals its pid. Signaling
    /// the group is safe while the unreaped leader reserves its PID. After
    /// leader reaping we do not signal its numeric PID again. Closing the PTY
    /// supplies hangup, but does not prove stubborn/detached descendants stopped.
    /// The reserved reaper owns the direct child until actual wait proof; that
    /// proof alone is never sufficient for checkpoint/writer quiescence.
    fn terminate_child(&mut self) {
        if let Some(callback) = self.before_terminate.take() {
            callback();
        }
        if self.terminated {
            return;
        }
        self.terminated = true;
        self.child.request_termination();
    }
}

/// Vite's own setting for a host its dev server answers besides localhost.
const VITE_ALLOWED_HOST: &str = "__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS";

/// What every agent's commands get: `RUDDER_AGENT_TOOL_ENV` and, on a Cloud
/// home, the home's tailnet name for Vite. Previews reach a dev server under
/// that name, and Vite refuses names it does not know. The name is read at
/// each launch: Tailscale often connects after the dashboard has started.
pub fn agent_tool_env() -> Option<std::collections::BTreeMap<String, String>> {
    let mut vars: std::collections::BTreeMap<String, String> =
        serde_json::from_str(&std::env::var("RUDDER_AGENT_TOOL_ENV").ok()?).ok()?;
    if std::env::var_os(VITE_ALLOWED_HOST).is_none() {
        let file = std::env::var_os("RUDDER_TAILNET_NAME_FILE");
        // No file until this home has joined a tailnet.
        if let Some(name) = file.and_then(|file| std::fs::read_to_string(file).ok()) {
            vars.insert(VITE_ALLOWED_HOST.to_string(), name);
        }
    }
    Some(vars)
}

/// Adds the shared tool cache env (src/tool-cache.ts `toolCacheEnv("agent")`,
/// read by `agent_tool_env`) to an agent command. Keys the command already
/// sets win. With sccache in the env, the agent's workspace becomes
/// `SCCACHE_BASEDIRS` (sccache keys hold absolute target paths; stripping the
/// workspace lets one agent's crates hit in another's), in the PTY env and, for
/// Codex, next to the other shell policy values so Codex's own commands get it
/// too.
pub(crate) fn with_tool_cache_env(
    command: Option<TerminalCommand>,
    vars: Option<std::collections::BTreeMap<String, String>>,
    workspace: Option<&std::path::Path>,
) -> Option<TerminalCommand> {
    let mut command = command?;
    let Some(map) = vars else {
        return Some(command);
    };
    let sccache = map.contains_key("SCCACHE_DIR");
    for (key, value) in map {
        if !command.env.iter().any(|(existing, _)| *existing == key) {
            command.env.push((key, value));
        }
    }
    let Some(workspace) = workspace.filter(|_| sccache).and_then(|path| path.to_str()) else {
        return Some(command);
    };
    if !command.env.iter().any(|(existing, _)| existing == "SCCACHE_BASEDIRS") {
        command.env.push(("SCCACHE_BASEDIRS".into(), workspace.to_string()));
    }
    const POLICY_DIR: &str = "shell_environment_policy.set.SCCACHE_DIR=";
    const POLICY_BASEDIRS: &str = "shell_environment_policy.set.SCCACHE_BASEDIRS=";
    if !command.args.iter().any(|arg| arg.starts_with(POLICY_BASEDIRS)) {
        if let Some(at) = command.args.iter().position(|arg| arg.starts_with(POLICY_DIR)) {
            let value = serde_json::to_string(workspace).unwrap_or_default();
            command.args.insert(at + 1, "-c".into());
            command.args.insert(at + 2, format!("{POLICY_BASEDIRS}{value}"));
        }
    }
    Some(command)
}

/// An agent workspace that is an overlay fork of the warm snapshot (see
/// src/warm-snapshot.ts) has `<workspace>.fork/enter`; its files exist only
/// inside the fork's mount namespace, so the command runs through it.
fn enter_fork(command: Option<TerminalCommand>, cwd: Option<&std::path::Path>) -> Option<TerminalCommand> {
    let command = command?;
    let Some(cwd) = cwd else { return Some(command) };
    let mut state = cwd.as_os_str().to_owned();
    state.push(".fork");
    let enter = std::path::PathBuf::from(state).join("enter");
    if !cfg!(target_os = "linux") || !enter.is_file() {
        return Some(command);
    }
    let mut args = vec![command.program];
    args.extend(command.args);
    Some(TerminalCommand {
        program: enter.to_string_lossy().into_owned(),
        args,
        env: command.env,
    })
}

/// The agent CLIs Rudder starts, each with the command that installs it.
const AGENT_PROGRAMS: &[(&str, &str)] = &[
    ("claude", "npm install -g @anthropic-ai/claude-code"),
    ("codex", "npm install -g @openai/codex"),
    ("opencode", "npm install -g opencode-ai"),
    ("agy", "curl -fsSL https://antigravity.google/cli/install.sh | bash"),
];

/// An agent CLI that is not on PATH. Rudder never installs or downloads one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissingAgentProgram {
    pub program: &'static str,
    pub install: &'static str,
}

impl MissingAgentProgram {
    /// The same reason for the backend new work starts on, which `/model`
    /// can switch away from.
    pub fn with_switch_hint(&self) -> String {
        format!(
            "{} is not installed or not on PATH. Install it with `{}`, or switch with /model.",
            self.program, self.install
        )
    }
}

impl fmt::Display for MissingAgentProgram {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{} is not installed or not on PATH. Install it with `{}`.",
            self.program, self.install
        )
    }
}

impl std::error::Error for MissingAgentProgram {}

/// An agent launch (`claude`, `codex`, `opencode`, as launch.rs names them)
/// fails here, before anything starts, when its CLI is not on the PATH it
/// runs with, naming the install command. Without this the only reason was
/// "failed to spawn command in PTY". Shells and other programs pass.
pub fn require_agent_program(command: &TerminalCommand) -> Result<()> {
    let Some(&(program, install)) = AGENT_PROGRAMS.iter().find(|(name, _)| *name == command.program) else {
        return Ok(());
    };
    let path = command
        .env
        .iter()
        .rev()
        .find(|(key, _)| key == "PATH")
        .map(|(_, value)| std::ffi::OsString::from(value))
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default();
    if std::env::split_paths(&path).any(|dir| dir.join(program).is_file()) {
        return Ok(());
    }
    Err(MissingAgentProgram { program, install }.into())
}

fn command_builder(command: Option<TerminalCommand>, term: &str) -> Result<CommandBuilder> {
    match command {
        Some(command) => {
            if command.program.is_empty() {
                return Err(anyhow!("command program must not be empty"));
            }

            let mut builder = CommandBuilder::new(command.program);
            builder.args(command.args);
            // The pane reads OSC 8 links itself (click to open), so tell
            // `supports-hyperlinks` callers like Claude Code to emit them
            // whatever the outer terminal is. A command can still override it.
            builder.env("FORCE_HYPERLINK", "1");
            // Every agent Rudder starts is its own top-level session, even when
            // Rudder itself runs inside a Claude Code session. Claude reads
            // these as "a child of another session": it turns transcript saving
            // off and writes no session file, so resume and edit find nothing.
            builder.env_remove("CLAUDE_CODE_CHILD_SESSION");
            builder.env_remove("CLAUDECODE");
            for (key, value) in command.env {
                if is_term_env_key(&key) {
                    continue;
                }
                builder.env(key, value);
            }
            builder.env("TERM", term);
            Ok(builder)
        }
        None => {
            let shell = default_shell();
            if shell.is_empty() {
                return Err(anyhow!("could not determine default shell"));
            }
            let mut builder = CommandBuilder::new(shell);
            builder.env("TERM", term);
            Ok(builder)
        }
    }
}

#[cfg(windows)]
fn is_term_env_key(key: &str) -> bool {
    key.eq_ignore_ascii_case("TERM")
}

#[cfg(not(windows))]
fn is_term_env_key(key: &str) -> bool {
    key == "TERM"
}

#[cfg(windows)]
fn default_shell() -> String {
    std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string())
}

#[cfg(not(windows))]
fn default_shell() -> String {
    std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_agent_launch_without_its_cli_on_path_names_the_install_command() {
        let empty = std::env::temp_dir().join(format!("rudder-no-agent-{}", std::process::id()));
        std::fs::create_dir_all(&empty).unwrap();
        let path = empty.display().to_string();
        for (program, install) in AGENT_PROGRAMS {
            let command = TerminalCommand::with_args(*program, ["--x"]).with_env("PATH", &path);
            let error = TerminalPane::spawn_shell_or_command(Some(command), TerminalPaneOptions::default())
                .err()
                .expect("the CLI is missing");
            assert_eq!(
                error.to_string(),
                format!("{program} is not installed or not on PATH. Install it with `{install}`.")
            );
            let missing = error.downcast_ref::<MissingAgentProgram>().expect("typed");
            assert!(missing.with_switch_hint().ends_with(&format!("`{install}`, or switch with /model.")));
        }
        std::fs::write(empty.join("codex"), "#!/bin/sh\n").unwrap();
        let codex = TerminalCommand::new("codex").with_env("PATH", &path);
        assert!(require_agent_program(&codex).is_ok());
        let shell = TerminalCommand::new("sh").with_env("PATH", &path);
        assert!(require_agent_program(&shell).is_ok(), "not an agent CLI");
        std::fs::remove_dir_all(&empty).unwrap();
    }

    #[test]
    fn agent_commands_get_the_shared_tool_cache_env() {
        let mut command = TerminalCommand::with_args("claude", ["--x"]);
        command.env.push(("CARGO_HOME".into(), "/mine".into()));
        let json = r#"{"SCCACHE_DIR":"/c/sccache","CARGO_HOME":"/c/cargo"}"#;
        let workspace = std::path::Path::new("/w/agent-1");
        let out = with_tool_cache_env(Some(command), serde_json::from_str(json).ok(), Some(workspace)).unwrap();
        assert!(out.env.contains(&("SCCACHE_DIR".into(), "/c/sccache".into())));
        assert!(out.env.contains(&("SCCACHE_BASEDIRS".into(), "/w/agent-1".into())));
        assert!(out.env.contains(&("CARGO_HOME".into(), "/mine".into())));
        assert!(!out.env.contains(&("CARGO_HOME".into(), "/c/cargo".into())));
        assert_eq!(out.args, vec!["--x".to_string()], "no Codex policy to extend");
        assert!(with_tool_cache_env(None, serde_json::from_str(json).ok(), Some(workspace)).is_none());
        let no_sccache = with_tool_cache_env(Some(TerminalCommand::with_args("claude", ["--x"])), serde_json::from_str(r#"{"CARGO_HOME":"/c/cargo"}"#).ok(), Some(workspace)).unwrap();
        assert!(!no_sccache.env.iter().any(|(key, _)| key == "SCCACHE_BASEDIRS"));
    }

    #[test]
    fn a_codex_agent_gets_its_workspace_as_sccache_basedirs_in_the_shell_policy() {
        let command = TerminalCommand::with_args(
            "codex",
            ["-c", r#"shell_environment_policy.set.SCCACHE_DIR="/c/sccache""#, "--cd", "/w/agent-2", "task"],
        );
        let json = r#"{"SCCACHE_DIR":"/c/sccache"}"#;
        let out = with_tool_cache_env(Some(command), serde_json::from_str(json).ok(), Some(std::path::Path::new("/w/agent-2"))).unwrap();
        assert_eq!(
            out.args,
            vec![
                "-c".to_string(),
                r#"shell_environment_policy.set.SCCACHE_DIR="/c/sccache""#.to_string(),
                "-c".to_string(),
                r#"shell_environment_policy.set.SCCACHE_BASEDIRS="/w/agent-2""#.to_string(),
                "--cd".to_string(),
                "/w/agent-2".to_string(),
                "task".to_string(),
            ]
        );
    }

    #[test]
    fn full_output_queue_stops_the_producer_and_teardown_releases_it() {
        let (sender, receiver) = mpsc::sync_channel(MAX_PTY_QUEUED_CHUNKS);
        let stopped = Arc::new(AtomicBool::new(false));
        let accepted = Arc::new(AtomicUsize::new(0));
        let stop = stopped.clone();
        let count = accepted.clone();
        let queued = Arc::new(AtomicUsize::new(0));
        let producer_queued = queued.clone();
        let producer = thread::spawn(move || {
            while enqueue_output(
                &sender,
                vec![b'x'; PTY_READ_CHUNK_BYTES],
                &stop,
                &producer_queued,
            ) {
                count.fetch_add(1, Ordering::Release);
            }
        });
        let deadline = Instant::now() + Duration::from_secs(2);
        while accepted.load(Ordering::Acquire) < MAX_PTY_QUEUED_CHUNKS {
            assert!(Instant::now() < deadline, "producer did not fill queue");
            thread::sleep(Duration::from_millis(1));
        }
        thread::sleep(Duration::from_millis(30));
        assert_eq!(accepted.load(Ordering::Acquire), MAX_PTY_QUEUED_CHUNKS);
        stopped.store(true, Ordering::Release);
        let deadline = Instant::now() + Duration::from_secs(1);
        while !producer.is_finished() {
            assert!(
                Instant::now() < deadline,
                "full queue blocked reader teardown"
            );
            thread::sleep(Duration::from_millis(1));
        }
        producer.join().unwrap();
        assert_eq!(
            queued.load(Ordering::Acquire),
            MAX_PTY_QUEUED_CHUNKS * PTY_READ_CHUNK_BYTES
        );
        assert_eq!(receiver.try_iter().count(), MAX_PTY_QUEUED_CHUNKS);
    }

    #[cfg(unix)]
    #[test]
    fn slow_output_consumer_preserves_every_byte_and_final_unicode_tail() {
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(TerminalCommand::with_args("/bin/sh", ["-c",
                "dd if=/dev/zero bs=8192 count=128 2>/dev/null | tr '\\000' x; printf '\\342\\230\\203-final-tail\\n'",
            ])),
            TerminalPaneOptions { scrollback_lines: 16, ..Default::default() },
        ).unwrap();
        // Let the real PTY producer encounter a temporarily undrained consumer.
        thread::sleep(Duration::from_millis(80));
        let mut raw = Vec::new();
        let mut batches = 0;
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let batch = pane.drain_output();
            // The budget is checked before each read is taken, and reads
            // come in whatever sizes the kernel hands back (Linux 7 splits
            // them unevenly), so a drain may pass it by less than one read.
            assert!(
                batch.len() < MAX_PTY_DRAIN_BYTES + PTY_READ_CHUNK_BYTES,
                "one drain exceeded its byte budget"
            );
            if !batch.is_empty() {
                batches += 1;
            }
            raw.extend_from_slice(&batch);
            if let Some(status) = pane.try_wait_after_output().unwrap() {
                assert!(status.success());
                assert!(pane.output_eof, "exit skipped forwarded output");
                break;
            }
            assert!(
                Instant::now() < deadline,
                "bounded drains failed to make progress"
            );
            thread::sleep(Duration::from_millis(1));
        }
        assert!(batches > 1);
        assert_eq!(&raw[..1024 * 1024], vec![b'x'; 1024 * 1024]);
        assert_eq!(&raw[1024 * 1024..], "☃-final-tail\r\n".as_bytes());
    }

    struct TestReaper(Arc<ChildReaper>);
    impl Drop for TestReaper {
        fn drop(&mut self) {
            self.0.closing.store(true, Ordering::Release);
            self.0.wake.notify_all();
        }
    }
    #[derive(Debug)]
    struct FakeChild {
        ready: Arc<AtomicBool>,
        polls: Arc<AtomicUsize>,
        kills: Arc<AtomicUsize>,
        fail_poll: Option<usize>,
    }
    impl portable_pty::ChildKiller for FakeChild {
        fn kill(&mut self) -> std::io::Result<()> {
            panic!("portable child kill may sleep and must never run on the actor");
        }
        fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
            Box::new(FakeSplitKiller(self.kills.clone()))
        }
    }
    #[derive(Debug)]
    struct FakeSplitKiller(Arc<AtomicUsize>);
    impl portable_pty::ChildKiller for FakeSplitKiller {
        fn kill(&mut self) -> std::io::Result<()> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn clone_killer(&self) -> Box<dyn portable_pty::ChildKiller + Send + Sync> {
            Box::new(Self(self.0.clone()))
        }
    }
    impl Child for FakeChild {
        fn try_wait(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
            let poll = self.polls.fetch_add(1, Ordering::SeqCst);
            if self.fail_poll == Some(poll) {
                return Err(std::io::Error::other("fixture wait failure"));
            }
            Ok(self
                .ready
                .load(Ordering::SeqCst)
                .then(|| portable_pty::ExitStatus::with_exit_code(17)))
        }
        fn wait(&mut self) -> std::io::Result<portable_pty::ExitStatus> {
            panic!("blocking child wait is forbidden");
        }
        // Zero is an observation-only fixture ID; never signal a real process.
        fn process_id(&self) -> Option<u32> {
            Some(0)
        }
        #[cfg(windows)]
        fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
            None
        }
    }
    fn fake_child(
        reaper: &Arc<ChildReaper>,
        fail_poll: Option<usize>,
    ) -> (OwnedPtyChild, Arc<AtomicBool>, Arc<AtomicUsize>) {
        let ready = Arc::new(AtomicBool::new(false));
        let kills = Arc::new(AtomicUsize::new(0));
        let child = FakeChild {
            ready: ready.clone(),
            polls: Arc::new(AtomicUsize::new(0)),
            kills: kills.clone(),
            fail_poll,
        };
        (
            OwnedPtyChild::new(Box::new(child), reaper.reserve().unwrap()),
            ready,
            kills,
        )
    }

    #[test]
    fn reaper_admission_includes_live_and_pending_children_and_releases_only_on_proof() {
        let reaper = TestReaper(ChildReaper::start(2).unwrap());
        let (mut child, ready, kills) = fake_child(&reaper.0, None);
        let unused = reaper.0.reserve().unwrap();
        assert!(reaper.0.reserve().is_err());
        let started = Instant::now();
        child.request_termination();
        assert!(started.elapsed() < Duration::from_millis(200));
        assert_eq!(child.process_id(), Some(0), "a kill request is not reaping");
        assert!(child.try_wait().unwrap().is_none());
        assert!(
            reaper.0.reserve().is_err(),
            "pending child retains its slot"
        );
        let original = child.pending.clone().unwrap();
        child.request_termination();
        assert!(
            Arc::ptr_eq(&original, child.pending.as_ref().unwrap()),
            "teardown must retain the original receipt without another effect"
        );
        #[cfg(unix)]
        assert_eq!(
            kills.load(Ordering::SeqCst),
            0,
            "Unix must use direct signals rather than portable kill grace"
        );
        #[cfg(not(unix))]
        assert_eq!(
            kills.load(Ordering::SeqCst),
            1,
            "teardown cannot signal twice"
        );
        drop(unused);
        ready.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(2);
        while child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(child.try_wait().unwrap().unwrap().exit_code(), 17);
        assert!(child.process_id().is_none());
        assert_eq!(reaper.0.admitted.load(Ordering::Acquire), 0);
        let _first = reaper.0.reserve().unwrap();
        let _second = reaper.0.reserve().unwrap();
    }

    #[test]
    fn reaper_keeps_a_faulted_child_owned_without_blocking_other_reaping() {
        let reaper = TestReaper(ChildReaper::start(2).unwrap());
        let (mut faulted, ready_faulted, _) = fake_child(&reaper.0, Some(1));
        let (mut other, ready_other, _) = fake_child(&reaper.0, None);
        faulted.request_termination();
        other.request_termination();
        ready_other.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(2);
        while other.try_wait().unwrap().is_none() || faulted.try_wait().is_ok() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(faulted.process_id(), Some(0));
        assert_eq!(reaper.0.admitted.load(Ordering::Acquire), 1);
        ready_faulted.store(true, Ordering::SeqCst);
        while !matches!(faulted.try_wait(), Ok(Some(_))) {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(reaper.0.admitted.load(Ordering::Acquire), 0);
    }

    #[test]
    fn dropping_a_stopped_reader_with_undrained_exit_output_never_waits_on_the_actor() {
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(TerminalCommand::with_args("/bin/sh", ["-c", "printf 'reader-ready\\n'; read -r value; printf 'undrained final proof\\n'; exit 7"])),
            TerminalPaneOptions::default(),
        ).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !pane.output_log.contains("reader-ready") {
            pane.drain_output();
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        }
        pane.reader_stop.stop();
        while !pane.reader_thread.as_ref().unwrap().is_finished() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        }
        pane.write_input(b"finish\n").unwrap();
        thread::sleep(Duration::from_millis(30));
        let started = Instant::now();
        pane.request_termination();
        let pending = pane.child.pending.clone();
        let already_reaped = pane.child.status.is_some();
        drop(pane);
        assert!(
            started.elapsed() < Duration::from_millis(250),
            "teardown blocked on undrained slave output elapsed_ms={}",
            started.elapsed().as_millis()
        );
        if let Some(pending) = pending {
            let deadline = Instant::now() + Duration::from_secs(5);
            while pending.lock().unwrap().status.is_none() {
                assert!(
                    Instant::now() < deadline,
                    "closed PTY did not permit actual child reaping"
                );
                thread::sleep(Duration::from_millis(5));
            }
        } else {
            assert!(already_reaped);
        }
    }

    #[test]
    fn real_pty_readiness_delivers_output_and_eof_before_exit_grace() {
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(TerminalCommand::with_args(
                "/bin/sh",
                [
                    "-c",
                    "printf 'readiness-start\\n'; sleep 0.05; printf 'readiness-tail\\n'; exit 7",
                ],
            )),
            TerminalPaneOptions::default(),
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let status = loop {
            pane.drain_output();
            if let Some(status) = pane.try_wait_after_output().unwrap() {
                break status;
            }
            assert!(
                Instant::now() < deadline,
                "real PTY output/exit did not finish"
            );
            thread::sleep(Duration::from_millis(5));
        };
        assert_eq!(status.exit_code(), 7);
        assert!(
            pane.output_eof,
            "reader must observe actual EOF, not the exit timeout"
        );
        assert!(pane.output_log.contains("readiness-start"));
        assert!(pane.output_log.contains("readiness-tail"));
    }

    #[test]
    fn stopped_pty_reader_finishes_while_live_child_keeps_slave_open() {
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(TerminalCommand::with_args(
                "/bin/sh",
                ["-c", "stty raw -echo; printf 'reader-ready\\n'; exec sleep 60"],
            )),
            TerminalPaneOptions::default(),
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !pane.output_log.contains("reader-ready") {
            pane.drain_output();
            assert!(
                Instant::now() < deadline,
                "reader did not receive live PTY output"
            );
            thread::sleep(Duration::from_millis(5));
        }
        // The child never reads: a megabyte of input still returns at once,
        // and what waits for it stops with the pane.
        let started = Instant::now();
        pane.write_input(&b"never read\n".repeat(100_000)).unwrap();
        assert!(started.elapsed() < Duration::from_secs(1), "input waited for the program");
        let input = pane.input.clone();
        assert!(!input.lock().unwrap().waiting.is_empty());
        pane.reader_stop.stop();
        let reader = pane.reader_thread.take().unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while !reader.is_finished() {
            assert!(
                Instant::now() < deadline,
                "stopped reader remained blocked on an open slave"
            );
            thread::sleep(Duration::from_millis(5));
        }
        reader.join().unwrap();
        // This test and the pane; the reader and the input thread let go.
        while Arc::strong_count(&input) > 2 {
            assert!(Instant::now() < deadline, "input still waits on a stopped pane");
            thread::sleep(Duration::from_millis(5));
        }
        assert!(
            pane.try_wait().unwrap().is_none(),
            "reader shutdown must not require child exit"
        );
        // Dropping the pane still invalidates controls and terminates/reaps its child.
    }

    #[test]
    fn exit_output_waits_for_forwarded_tail_and_reader_eof() {
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(TerminalCommand::with_args("/bin/sh", ["-c", "exit 0"])),
            TerminalPaneOptions::default(),
        )
        .unwrap();
        while pane.try_wait().unwrap().is_none() {
            std::thread::sleep(Duration::from_millis(5));
        }
        let (sender, receiver) = mpsc::channel();
        pane.output_rx = receiver;
        pane.output_eof = false;
        sender.send(b"final command proof\r\n".to_vec()).unwrap();
        assert!(
            pane.try_wait_after_output().unwrap().is_none(),
            "process exit cannot skip undrained output"
        );
        assert!(String::from_utf8(pane.drain_output())
            .unwrap()
            .contains("final command proof"));
        assert!(
            pane.try_wait_after_output().unwrap().is_none(),
            "a temporarily empty queue is not EOF"
        );
        drop(sender);
        pane.drain_output();
        assert!(pane.try_wait_after_output().unwrap().unwrap().success());
    }

    #[test]
    fn selected_pane_drains_a_full_backlog_in_one_call() {
        // An agent that printed while another row was selected has up to a
        // full queue waiting. One bounded batch per frame replayed it over
        // several frames after the selection moved; the selected pane's drain
        // takes all of it so the next frame shows its current screen.
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(TerminalCommand::with_args("/bin/sh", ["-c", "sleep 30"])),
            TerminalPaneOptions::default(),
        )
        .unwrap();
        let (sender, receiver) = mpsc::channel();
        pane.output_rx = receiver;
        let line = b"0123456789abcdefghijklmnopqrstuvwxyz\r\n";
        let chunk: Vec<u8> = line.iter().copied().cycle().take(PTY_READ_CHUNK_BYTES).collect();
        for _ in 0..MAX_PTY_QUEUED_CHUNKS {
            sender.send(chunk.clone()).unwrap();
        }
        sender.send(b"BACKLOG-END".to_vec()).unwrap();
        let total = MAX_PTY_QUEUED_CHUNKS * PTY_READ_CHUNK_BYTES + b"BACKLOG-END".len();

        let batch = pane.drain_output();
        assert!(batch.len() <= MAX_PTY_DRAIN_BYTES, "one batch is bounded");
        let rest = pane.drain_output_within(Duration::from_secs(10));

        assert_eq!(batch.len() + rest.len(), total);
        assert!(pane.visible_lines_snapshot().join("\n").contains("BACKLOG-END"));
    }

    #[test]
    fn exit_output_bound_keeps_eof_honest_and_retained_pane_has_no_live_pid() {
        use std::sync::atomic::AtomicUsize;
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(TerminalCommand::with_args("/bin/sh", ["-c", "exit 0"])),
            TerminalPaneOptions::default(),
        )
        .unwrap();
        while pane.try_wait().unwrap().is_none() {
            std::thread::sleep(Duration::from_millis(5));
        }
        let (sender, receiver) = mpsc::channel();
        pane.output_rx = receiver;
        pane.output_eof = false;
        pane.exit_observed.as_mut().unwrap().1 =
            Instant::now() - EXIT_OUTPUT_GRACE - Duration::from_millis(1);
        assert!(pane.try_wait_after_output().unwrap().unwrap().success());
        assert!(!pane.output_eof, "timeout does not invent EOF");
        let called = Arc::new(AtomicUsize::new(0));
        let callback = called.clone();
        pane.set_before_terminate(Arc::new(move || {
            callback.fetch_add(1, Ordering::SeqCst);
        }));
        pane.retain_output_after_exit();
        assert!(pane.is_output_only());
        assert!(pane.child_process_id().is_none());
        assert!(pane.write_input(b"must not execute").is_err());
        drop(pane);
        assert_eq!(
            called.load(Ordering::SeqCst),
            1,
            "retired output cannot later signal a reused PID or repeat teardown"
        );
        drop(sender);
    }

    #[test]
    fn control_invalidation_precedes_every_explicit_or_implicit_pty_teardown() {
        use std::sync::atomic::AtomicUsize;
        for implicit_drop in [false, true] {
            let attempt = uuid::Uuid::new_v4().to_string();
            let command = TerminalCommand::with_args("/bin/sh", ["-c", "sleep 60"])
                .with_env("RUDDER_FABRIC_ATTEMPT_ID", &attempt)
                .with_env("RUDDER_EXECUTION_PROFILE", "claude-sdk")
                .with_env("RUDDER_AGENT_LINK_LAUNCH", "{\"format_version\":1}");
            let mut pane =
                TerminalPane::spawn_shell_or_command(Some(command), TerminalPaneOptions::default())
                    .unwrap();
            assert_eq!(pane.instance_id(), attempt);
            assert_eq!(pane.execution_profile(), Some("claude-sdk"));
            assert!(pane.agent_link_launch_json().is_some());
            let pid = pane.child_process_id().unwrap() as libc::pid_t;
            let calls = Arc::new(AtomicUsize::new(0));
            let captured = calls.clone();
            pane.set_before_terminate(Arc::new(move || {
                assert_eq!(
                    unsafe { libc::kill(pid, 0) },
                    0,
                    "controls must close while the owned process still exists"
                );
                captured.fetch_add(1, Ordering::SeqCst);
            }));
            if !implicit_drop {
                pane.request_termination();
                assert!(pane.write_input(b"must not revive teardown\n").is_err());
            }
            drop(pane);
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            let deadline = Instant::now() + Duration::from_secs(5);
            while unsafe { libc::kill(pid, 0) } == 0 {
                assert!(Instant::now() < deadline, "owned child was not reaped");
                thread::sleep(Duration::from_millis(5));
            }
            assert_eq!(unsafe { libc::kill(pid, 0) }, -1, "owned child was reaped");
        }
    }

    #[test]
    fn osc_notification_parsing_recognizes_777_and_9_only() {
        assert_eq!(
            parse_osc_notification("777;notify;Claude Code;Claude needs your permission"),
            Some(TerminalNotification {
                title: "Claude Code".to_string(),
                body: "Claude needs your permission".to_string(),
            })
        );
        // A 777 with no body separator is a bare message, not a title.
        assert_eq!(
            parse_osc_notification("777;notify;Claude is waiting for your input"),
            Some(TerminalNotification {
                title: String::new(),
                body: "Claude is waiting for your input".to_string(),
            })
        );
        // iTerm2-style OSC 9.
        assert_eq!(
            parse_osc_notification("9;Task complete"),
            Some(TerminalNotification {
                title: String::new(),
                body: "Task complete".to_string(),
            })
        );
        // Window titles, clipboard, hyperlinks: not notifications.
        assert_eq!(parse_osc_notification("0;some title"), None);
        assert_eq!(parse_osc_notification("52;c;YWJj"), None);
        assert_eq!(parse_osc_notification("8;;https://x"), None);
        assert_eq!(parse_osc_notification("777;notify;;"), None);
    }

    #[test]
    fn notification_scanner_survives_chunk_splits_and_both_terminators() {
        let mut scanner = OscNotificationScanner::default();
        // BEL-terminated, split mid-sequence across "chunks" (scan is per-byte,
        // so any split point is exercised by feeding byte-at-a-time).
        let stream = b"hello \x1b]777;notify;Claude Code;needs you\x07 world \x1b]9;done\x1b\\ tail \x1b]0;title\x07";
        for byte in stream.iter() {
            scanner.scan(*byte);
        }
        let notes = scanner.take();
        assert_eq!(notes.len(), 2, "777 and 9 captured, title OSC ignored");
        assert_eq!(notes[0].title, "Claude Code");
        assert_eq!(notes[0].body, "needs you");
        assert_eq!(notes[1].body, "done");
        assert!(scanner.take().is_empty(), "take drains");
    }

    #[test]
    fn antigravity_osc_7501_status_is_captured_latest_first() {
        // agy 1.5.0 at its sign-in screen, captured from a real pane.
        assert_eq!(
            parse_osc_agent_status("7501;state=blocked:kind=auth:app=antigravity:msg=U2lnbiBpbiByZXF1aXJlZA=="),
            Some(AgentTerminalStatus {
                state: "blocked".into(),
                kind: "auth".into(),
                message: "Sign in required".into(),
            })
        );
        assert_eq!(parse_osc_agent_status("7501;?"), None, "the support query is not a status");
        let mut scanner = OscNotificationScanner::default();
        let stream = b"x\x1b]7501;state=working:app=antigravity\x07y\x1b]7501;state=done:app=antigravity\x1b\\z";
        for byte in stream.iter() {
            scanner.scan(*byte);
        }
        assert_eq!(scanner.take_status().map(|status| status.state), Some("done".into()));
        assert_eq!(scanner.take_status(), None, "taken once");
        assert!(scanner.take().is_empty(), "a status is not a desktop notification");
    }

    #[test]
    fn notification_scanner_caps_runaway_payloads_without_desyncing() {
        let mut scanner = OscNotificationScanner::default();
        scanner.scan(0x1b);
        scanner.scan(b']');
        for _ in 0..(OSC_SCAN_MAX_BYTES * 2) {
            scanner.scan(b'x');
        }
        scanner.scan(0x07);
        // Not a notification prefix, so nothing pending — but the stream is
        // back in ground state and a following notification still parses.
        for byte in b"\x1b]9;after\x07".iter() {
            scanner.scan(*byte);
        }
        let notes = scanner.take();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].body, "after");
    }

    #[test]
    fn terminal_size_rejects_zero_dimensions() {
        assert!(TerminalSize::new(0, 80).is_err());
        assert!(TerminalSize::new(24, 0).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn canonical_screen_uses_owned_parser_and_refuses_partial_escape() {
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(TerminalCommand::with_args("/bin/sh", ["-c", "exit 0"])),
            TerminalPaneOptions { size: TerminalSize { rows: 3, cols: 20 }, scrollback_lines: 10, ..Default::default() }
        ).unwrap();
        pane.process_output_chunk(b"first\r\n\x1b[31mred\x1b[0m");
        let frame = pane.canonical_screen().unwrap();
        assert_eq!(frame["screen"]["format"], "vt100-ansi-v1");
        assert_eq!(frame["generation"], pane.instance_id());
        let mut restored = vt100::Parser::new(3, 20, 10);
        restored.process(frame["screen"]["screen"].as_str().unwrap().as_bytes());
        assert_eq!(restored.screen().contents(), pane.parser.screen().contents());
        pane.process_output_chunk(b"\x1b[");
        assert!(pane.canonical_screen().is_err());
        pane.process_output_chunk(b"0m final");
        assert!(pane.canonical_screen().unwrap()["sequence"].as_u64().unwrap() > frame["sequence"].as_u64().unwrap());
        pane.process_output_chunk(b"\x1b[");
        pane.output_eof = true;
        assert!(pane.canonical_screen().unwrap()["text"].as_str().unwrap().contains("final"));
    }

    #[cfg(not(windows))]
    #[test]
    fn output_waker_fires_when_child_produces_output() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let woken = Arc::new(AtomicBool::new(false));
        // Delay the child's first output so the waker is reliably installed before
        // any bytes arrive (otherwise a fast `echo` could send + check the waker
        // slot while it is still None, and the test would flake).
        let pane = TerminalPane::spawn_shell_or_command(
            Some(TerminalCommand::with_args(
                "/bin/sh",
                ["-lc", "sleep 0.2; echo hi"],
            )),
            TerminalPaneOptions::default(),
        )
        .expect("spawn test pty");

        let woken_for_waker = Arc::clone(&woken);
        let waker: PtyOutputWaker = Arc::new(move || {
            woken_for_waker.store(true, Ordering::SeqCst);
        });
        pane.set_output_waker(waker);

        // The reader thread should fire the waker once the child's output arrives.
        let mut fired = false;
        for _ in 0..100 {
            if woken.load(Ordering::SeqCst) {
                fired = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(fired, "waker was not invoked after child produced output");
    }

    #[test]
    fn term_env_key_matching_uses_platform_case_rules() {
        assert!(is_term_env_key("TERM"));

        #[cfg(windows)]
        {
            assert!(is_term_env_key("term"));
            assert!(is_term_env_key("Term"));
        }

        #[cfg(not(windows))]
        {
            assert!(!is_term_env_key("term"));
            assert!(!is_term_env_key("Term"));
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn top_origin_scroll_region_history_scrolls_like_terminal_scrollback() {
        let command = TerminalCommand::with_args(
            "/bin/sh",
            [
                "-lc",
                "printf '\\033[1;3r\\033[3;1H\\r\\nhistory001\\r\\nhistory002\\r\\nhistory003\\r\\nhistory004\\r\\nhistory005\\033[r'; sleep 1",
            ],
        );
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(command),
            TerminalPaneOptions {
                size: TerminalSize { rows: 5, cols: 20 },
                scrollback_lines: 100,
                ..Default::default()
            },
        )
        .expect("spawn test pty");

        for _ in 0..20 {
            std::thread::sleep(std::time::Duration::from_millis(25));
            pane.drain_output();
            if pane
                .visible_lines_snapshot()
                .join("\n")
                .contains("history005")
            {
                break;
            }
        }

        assert_eq!(pane.scrollback(), 0);
        pane.scrollback_by(2);
        let output = pane.visible_lines_snapshot().join("\n");
        assert!(output.contains("history001"), "output was {output:?}");
        assert!(output.contains("history005"), "output was {output:?}");
    }

    /// Codex inserts history with `ESC[1;<viewport top>r`. With its viewport on
    /// row 1 that is a one-row region, which the parser refuses, so nothing
    /// scrolls; capturing anyway stacked copies of the stale top row.
    #[cfg(unix)]
    #[test]
    fn region_scrollback_follows_the_parsers_scroll_region() {
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(TerminalCommand::with_args("/bin/sh", ["-c", "exit 0"])),
            TerminalPaneOptions { size: TerminalSize { rows: 6, cols: 20 }, scrollback_lines: 100, ..Default::default() },
        )
        .unwrap();
        let history = |pane: &TerminalPane| -> Vec<String> {
            pane.region_scrollback
                .iter()
                .map(|row| row.iter().map(|cell| cell.contents.as_str()).collect::<String>().trim_end().to_string())
                .collect()
        };

        pane.process_output_chunk(b"\x1b[1;1Hstale top");
        for line in ["one", "two", "three"] {
            pane.process_output_chunk(format!("\x1b[1;1r\x1b[1;1H\r\n{line}\x1b[r").as_bytes());
        }
        assert_eq!(history(&pane), Vec::<String>::new());

        // A zero top margin means row 1, so this region is real and scrolls
        // (blank rows are not kept as history).
        pane.process_output_chunk(b"\x1b[0;3r\x1b[3;1H\r\nh1\r\nh2\r\nh3\r\nh4\x1b[r");
        assert_eq!(history(&pane), ["stale top", "three", "h1"]);

        // A full reset drops the region too.
        pane.process_output_chunk(b"\x1b[1;3r\x1bcafter reset\x1b[3;1H\r\nx");
        assert_eq!(history(&pane).len(), 3);
    }

    #[test]
    fn osc_hyperlink_parsing_reads_open_and_close() {
        assert_eq!(
            parse_osc_hyperlink("8;;https://example.com/a"),
            Some(OscHyperlink::Open("https://example.com/a".to_string()))
        );
        assert_eq!(
            parse_osc_hyperlink("8;id=7;file:///tmp/x.rs"),
            Some(OscHyperlink::Open("file:///tmp/x.rs".to_string()))
        );
        assert_eq!(parse_osc_hyperlink("8;;"), Some(OscHyperlink::Close));
        assert_eq!(parse_osc_hyperlink("0;title"), None);
        assert_eq!(parse_osc_hyperlink("9;done"), None);
    }

    #[test]
    fn hyperlink_at_prefers_agent_links_then_bare_urls() {
        let links = [TerminalHyperlink {
            text: "src/main.rs".to_string(),
            url: "file:///repo/src/main.rs".to_string(),
        }];
        let line = "  Edited src/main.rs, see https://github.com/o/r/pull/12.";
        let col = line.find("main.rs").unwrap();
        assert_eq!(
            hyperlink_at(line, col, links.iter()).as_deref(),
            Some("file:///repo/src/main.rs")
        );
        let col = line.find("pull").unwrap();
        assert_eq!(
            hyperlink_at(line, col, links.iter()).as_deref(),
            Some("https://github.com/o/r/pull/12"),
            "trailing period is not part of the url"
        );
        assert_eq!(
            hyperlink_at(line, line.find("see").unwrap(), links.iter()),
            None
        );
        assert_eq!(hyperlink_at(line, 0, links.iter()), None);
        assert_eq!(hyperlink_at(line, 500, links.iter()), None);
    }

    #[test]
    fn a_link_codex_redrew_while_streaming_opens_its_full_url() {
        // Codex 0.166 wraps links in OSC 8 and redraws them as the reply
        // streams in, so a shorter piece of the same text was recorded later
        // with the url cut short. The full piece under the click wins.
        let full = "https://github.com/openai/codex/blob/main/codex-rs/tui/src/history_cell.rs?plain=1&q=abcdefghijklmnopqrstuvwxyz";
        let cut = "https://github.com/openai/codex/blob/main/codex-rs/tui/src/history_cell.rs?plain=1&q=abc";
        let links = [
            TerminalHyperlink {
                text: "cell.rs?plain=1&q=abcdefghijklmnopqrstuvwxyz".to_string(),
                url: full.to_string(),
            },
            TerminalHyperlink {
                text: "l.rs?plain=1&q=abc".to_string(),
                url: cut.to_string(),
            },
        ];
        let line = "  cell.rs?plain=1&q=abcdefghijklmnopqrstuvwxyz";
        let col = line.find("q=").unwrap();
        // The pane hands them over newest first.
        assert_eq!(
            hyperlink_at(line, col, links.iter().rev()).as_deref(),
            Some(full)
        );
        // Text that later points somewhere new: the newest still wins.
        let relinked = [
            TerminalHyperlink {
                text: "PR #1".to_string(),
                url: "https://x.dev/old".to_string(),
            },
            TerminalHyperlink {
                text: "PR #1".to_string(),
                url: "https://x.dev/new".to_string(),
            },
        ];
        assert_eq!(
            hyperlink_at("see PR #1 now", 5, relinked.iter().rev()).as_deref(),
            Some("https://x.dev/new")
        );
    }

    #[test]
    fn bare_urls_inside_punctuation_and_parens() {
        let none = std::iter::empty();
        let line = "(docs: https://en.wikipedia.org/wiki/Rust_(language))";
        assert_eq!(
            hyperlink_at(line, line.find("wiki/").unwrap(), none).as_deref(),
            Some("https://en.wikipedia.org/wiki/Rust_(language)")
        );
        let line = "[link](https://x.dev/a)";
        assert_eq!(
            hyperlink_at(line, line.find("x.dev").unwrap(), std::iter::empty()).as_deref(),
            Some("https://x.dev/a")
        );
        // Clicking the "[link](" part of the token is not the url.
        assert_eq!(hyperlink_at(line, 1, std::iter::empty()), None);
        assert_eq!(
            hyperlink_at("https:// nothing", 2, std::iter::empty()),
            None
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn osc8_links_are_captured_with_their_on_screen_text() {
        let command = TerminalCommand::with_args(
            "/bin/sh",
            [
                "-lc",
                "printf 'see \\033]8;;https://example.com/pr/1\\033\\\\PR #1\\033]8;;\\033\\\\ now\\r\\n'; sleep 1",
            ],
        );
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(command),
            TerminalPaneOptions {
                size: TerminalSize { rows: 5, cols: 40 },
                scrollback_lines: 100,
                ..Default::default()
            },
        )
        .expect("spawn test pty");
        for _ in 0..40 {
            std::thread::sleep(std::time::Duration::from_millis(25));
            pane.drain_output();
            if pane.visible_lines_snapshot().join("\n").contains("now") {
                break;
            }
        }
        let lines = pane.visible_lines_snapshot();
        let line = lines
            .iter()
            .find(|l| l.contains("PR #1"))
            .expect("link row");
        let col = line.find("#1").unwrap();
        assert_eq!(
            pane.hyperlink_at(line, col).as_deref(),
            Some("https://example.com/pr/1")
        );
        assert_eq!(pane.hyperlink_at(line, line.find("now").unwrap()), None);
    }

    #[cfg(not(windows))]
    #[test]
    fn live_screen_only_renders_just_the_current_screen_no_scrollback() {
        // Emulate Claude Code's inline redraws: print far more lines than the screen
        // holds. A normal pane accumulates them in region_scrollback (which is what
        // stacked the duplicate welcome banners); a live_screen_only pane shows ONLY
        // the current screen, so the pane stays clean.
        let command = TerminalCommand::with_args(
            "/bin/sh",
            [
                "-lc",
                "for i in $(seq 1 40); do printf 'line%02d\\r\\n' \"$i\"; done; printf 'TAIL'; sleep 1",
            ],
        );
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(command),
            TerminalPaneOptions {
                size: TerminalSize { rows: 5, cols: 20 },
                scrollback_lines: 100,
                live_screen_only: true,
                ..Default::default()
            },
        )
        .expect("spawn test pty");

        for _ in 0..20 {
            std::thread::sleep(std::time::Duration::from_millis(25));
            pane.drain_output();
            if pane.visible_lines_snapshot().join("\n").contains("TAIL") {
                break;
            }
        }

        // Only the live screen: exactly `rows` lines, no accumulated history.
        let lines = pane.visible_lines_snapshot();
        assert_eq!(
            lines.len(),
            5,
            "live screen is exactly the row count: {lines:?}"
        );
        let joined = lines.join("\n");
        assert!(
            joined.contains("TAIL"),
            "shows the latest screen: {joined:?}"
        );
        assert!(
            !joined.contains("line01"),
            "early lines scrolled off, not stacked: {joined:?}"
        );
        // Scrolling back is a no-op: there is no captured history to reveal.
        assert_eq!(pane.scrollback(), 0);
        pane.scrollback_by(10);
        assert!(
            !pane.visible_lines_snapshot().join("\n").contains("line01"),
            "live_screen_only never exposes scrollback history"
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn pty_child_normalizes_term_without_dropping_case_distinct_env_on_unix() {
        let command = TerminalCommand::with_args(
            "/bin/sh",
            [
                "-lc",
                "printf 'term=%s\\r\\nTerm=%s\\r\\nTERM=%s\\r\\n' \"$term\" \"$Term\" \"$TERM\"; sleep 1",
            ],
        )
        .with_env("term", "lowercase")
        .with_env("Term", "mixedcase")
        .with_env("TERM", "xterm-kitty");
        let mut pane = TerminalPane::spawn_shell_or_command(
            Some(command),
            TerminalPaneOptions {
                size: TerminalSize { rows: 5, cols: 40 },
                scrollback_lines: 100,
                ..Default::default()
            },
        )
        .expect("spawn test pty");

        for _ in 0..20 {
            std::thread::sleep(std::time::Duration::from_millis(25));
            pane.drain_output();
            if pane
                .visible_lines_snapshot()
                .join("\n")
                .contains("TERM=xterm-256color")
            {
                break;
            }
        }

        let output = pane.visible_lines_snapshot().join("\n");
        assert!(output.contains("term=lowercase"), "output was {output:?}");
        assert!(output.contains("Term=mixedcase"), "output was {output:?}");
        assert!(
            output.contains("TERM=xterm-256color"),
            "output was {output:?}"
        );
        assert!(
            !output.contains("term=xterm-kitty"),
            "output was {output:?}"
        );
    }
}
