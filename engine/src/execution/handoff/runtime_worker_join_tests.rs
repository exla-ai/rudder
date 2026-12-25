//! Actual threads and TLS destructors. No helper/backend exit is fabricated.
use super::*;
use std::{cell::RefCell, sync::{atomic::{AtomicUsize, Ordering}, mpsc, Arc}, time::{Duration, Instant}};

struct ExitGate {
    entered: mpsc::SyncSender<()>,
    release: mpsc::Receiver<()>,
    dropped: Arc<AtomicUsize>,
}
impl Drop for ExitGate {
    fn drop(&mut self) {
        let _ = self.entered.send(());
        let _ = self.release.recv_timeout(Duration::from_secs(5));
        self.dropped.fetch_add(1, Ordering::AcqRel);
    }
}
thread_local! { static EXIT_GATE: RefCell<Option<ExitGate>> = const { RefCell::new(None) }; }

fn held_worker(body: impl FnOnce() + Send + 'static) ->
    (std::thread::JoinHandle<()>, mpsc::Receiver<()>, mpsc::SyncSender<()>, Arc<AtomicUsize>) {
    let (entered, entered_rx) = mpsc::sync_channel(1);
    let (release, release_rx) = mpsc::sync_channel(1);
    let dropped = Arc::new(AtomicUsize::new(0)); let worker_dropped = dropped.clone();
    let worker = std::thread::spawn(move || {
        EXIT_GATE.with(|slot| *slot.borrow_mut() = Some(ExitGate { entered, release: release_rx, dropped: worker_dropped }));
        body();
    });
    (worker, entered_rx, release, dropped)
}

#[test]
fn message_completion_and_deadline_do_not_replace_actual_thread_tls_join() {
    let (sent, received) = mpsc::sync_channel(1);
    let (worker, entered, release, dropped) = held_worker(move || { sent.send(()).unwrap(); });
    let owner = OwnedWorkerJoin::new(worker);
    received.recv_timeout(Duration::from_secs(1)).unwrap();
    entered.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(owner.try_joined().unwrap().is_none()); // Pure query does not start a join.
    assert!(owner.await_joined(Duration::from_millis(20)).is_err());
    assert_eq!(dropped.load(Ordering::Acquire), 0);
    assert!(owner.try_joined().unwrap().is_none());
    release.send(()).unwrap();
    let joined = owner.await_joined(Duration::from_secs(1)).unwrap();
    assert_eq!(dropped.load(Ordering::Acquire), 1);
    let cached = owner.await_joined(Duration::from_secs(1)).unwrap();
    assert!(joined.same_worker(&cached));
    assert!(joined.same_worker(&owner.try_joined().unwrap().unwrap()));
}

struct PanicPayload(Arc<AtomicUsize>);
impl Drop for PanicPayload { fn drop(&mut self) { self.0.fetch_add(1, Ordering::AcqRel); } }

#[test]
fn original_panic_is_joined_through_tls_and_retained_as_one_cached_failure() {
    let payload_drops = Arc::new(AtomicUsize::new(0)); let payload = payload_drops.clone();
    let (worker, entered, release, tls_drops) = held_worker(move || std::panic::panic_any(PanicPayload(payload)));
    let owner = OwnedWorkerJoin::new(worker); let alias = owner.clone();
    entered.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(owner.await_joined(Duration::from_millis(20)).is_err());
    assert_eq!(tls_drops.load(Ordering::Acquire), 0);
    release.send(()).unwrap();
    assert!(owner.await_joined(Duration::from_secs(1)).is_err());
    assert_eq!(tls_drops.load(Ordering::Acquire), 1);
    assert!(alias.await_joined(Duration::from_secs(1)).is_err());
    assert!(owner.try_joined().is_err());
    assert_eq!(payload_drops.load(Ordering::Acquire), 0, "panic payload remains privately owned");
    drop(owner); drop(alias);
    let until = Instant::now() + Duration::from_secs(1);
    while payload_drops.load(Ordering::Acquire) == 0 && Instant::now() < until { std::thread::sleep(Duration::from_millis(1)); }
    assert_eq!(payload_drops.load(Ordering::Acquire), 1);
}

