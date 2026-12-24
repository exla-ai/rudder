//! Joins of worker threads that outlive a timed-out wait.

#[cfg(test)]
#[path = "handoff/runtime_worker_join_tests.rs"]
mod runtime_worker_join_tests;

// This observer owns the original JoinHandle while an off-App caller waits with
// a deadline. Its result is written ONLY after actual join, including TLS drops.
// The observer itself stays owned by every returned token and remaining alias.
mod worker_join {
    use anyhow::{ensure, Context, Result};
    use std::{sync::{Arc, Mutex, TryLockError}, thread::JoinHandle, time::{Duration, Instant}};

    struct State {
        worker: Option<JoinHandle<()>>,
        observer: Option<JoinHandle<()>>,
        // Keep an actual panic payload privately owned; never format or discard
        // it merely because a waiter timed out or another alias observed it.
        result: Option<std::thread::Result<()>>,
    }
    /// Aliases retain ONE physical worker and one cached actual join result.
    /// Drop never joins. Keep this owner through explicit off-App settlement.
    #[derive(Clone)]
    #[must_use = "retain until explicit actual worker join; dropping is not drain"]
    pub struct OwnedWorkerJoin { state: Arc<Mutex<State>>, thread_id:std::thread::ThreadId }
    /// Proves the original worker was actually joined, including its TLS.
    /// Holds the fixed join observer; proves no helper/backend process exit.
    #[must_use = "retain with the resources whose worker was joined"]
    #[derive(Clone)]
    pub struct WorkerJoined { owner: OwnedWorkerJoin }
    impl WorkerJoined {
        /// Original actual JoinHandle identity, never a caller assertion. The
        /// opaque token exists only after actual join including that TLS.
        pub fn original_thread_id_data(&self)->std::thread::ThreadId{self.owner.thread_id.clone()}
        pub fn same_worker(&self, other: &Self) -> bool { Arc::ptr_eq(&self.owner.state, &other.owner.state) }
    }
    impl OwnedWorkerJoin {
        /// Infallible custody transfer from the actual successful spawn.
        pub fn new(worker: JoinHandle<()>) -> Self {
            let thread_id=worker.thread().id();
            Self { thread_id,state: Arc::new(Mutex::new(State { worker: Some(worker), observer: None, result: None })) }
        }
        /// OFF App. Spawn at most one fixed observer. On spawn failure the actual
        /// worker remains in this same owner, available for explicit retry.
        pub fn start_join_observer(&self) -> Result<()> {
            let mut state = self.state.lock().map_err(|_| anyhow::anyhow!("worker join ownership poisoned"))?;
            if state.observer.is_some() || state.result.is_some() { return Ok(()); }
            ensure!(state.worker.is_some(), "original worker join owner absent");
            let owned = Arc::clone(&self.state);
            // Hold the state lock until the newly spawned observer is recorded.
            // It cannot take the original handle before spawn success is owned.
            let observer = std::thread::Builder::new().name("rudder-worker-join".into()).spawn(move || {
                let original = owned.lock().unwrap_or_else(|p| p.into_inner()).worker.take();
                if let Some(original) = original {
                    let result = original.join();
                    owned.lock().unwrap_or_else(|p| p.into_inner()).result = Some(result);
                }
            }).context("spawn owned worker join observer")?;
            state.observer = Some(observer);
            Ok(())
        }
        /// App-pure observation: never spawn, join, block for the mutex or treat
        /// a worker message/is_finished flag as physical thread settlement.
        pub fn try_joined(&self) -> Result<Option<WorkerJoined>> {
            let state = match self.state.try_lock() {
                Ok(state) => state,
                Err(TryLockError::WouldBlock) => return Ok(None),
                Err(TryLockError::Poisoned(_)) => anyhow::bail!("worker join ownership poisoned"),
            };
            match state.result.as_ref() {
                Some(Ok(())) => Ok(Some(WorkerJoined { owner: self.clone() })),
                Some(Err(_)) => anyhow::bail!("original worker panicked; actual join result retained"),
                None if state.observer.as_ref().is_some_and(JoinHandle::is_finished) =>
                    anyhow::bail!("worker join observer ended without an actual join result"),
                None => Ok(None),
            }
        }
        /// OFF App, retryable and borrowed. Caller passes time remaining from
        /// its ORIGINAL drain budget and retains this owner on every error.
        /// Timeout never drops/detaches either original worker or join observer.
        pub fn await_joined(&self, timeout: Duration) -> Result<WorkerJoined> {
            let end = Instant::now().checked_add(timeout).context("worker join deadline overflow")?;
            ensure!(!timeout.is_zero(), "worker join deadline expired; original owner retained");
            self.start_join_observer()?;
            loop {
                let remaining = end.saturating_duration_since(Instant::now());
                ensure!(!remaining.is_zero(), "worker join deadline expired; original owner retained");
                if let Some(joined) = self.try_joined()? {
                    ensure!(Instant::now() < end, "worker join deadline expired; original owner retained");
                    return Ok(joined);
                }
                std::thread::sleep(remaining.min(Duration::from_millis(2)));
            }
        }
    }
}
pub use worker_join::{OwnedWorkerJoin, WorkerJoined};
