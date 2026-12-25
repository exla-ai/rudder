//! Writes RUDDER.md to every agent workspace off the App loop. One update asks
//! Git for the push status and then reads and rewrites a file per workspace,
//! which held up typing whenever any agent changed state.
//!
//! The App renders each update from its rows and queues it here. One thread
//! writes them in order, and skips an update a newer one already replaces.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

enum Job {
    Write(ContextUpdate),
    /// Answers with the last write's result once everything before it is on disk.
    Flush(mpsc::Sender<Result<()>>),
}

pub(crate) struct ContextWriter {
    /// Set by the first update, so an App that never publishes has no thread.
    jobs: Option<mpsc::Sender<Job>>,
    fenced: Arc<AtomicBool>,
    notices: mpsc::Sender<String>,
}

impl ContextWriter {
    pub(crate) fn new(notices: mpsc::Sender<String>) -> Self {
        Self { jobs: None, fenced: Arc::default(), notices }
    }

    pub(crate) fn queue(&mut self, update: ContextUpdate) -> Result<()> {
        if self.jobs.is_none() {
            let (tx, rx) = mpsc::channel();
            let (fenced, notices) = (self.fenced.clone(), self.notices.clone());
            thread::Builder::new()
                .name("rudder-context".to_string())
                .spawn(move || write_updates(&rx, &fenced, &notices))?;
            self.jobs = Some(tx);
        }
        self.send(Job::Write(update))
    }

    /// Wait until every queued update is on disk.
    pub(crate) fn flush(&self) -> Result<()> {
        if self.jobs.is_none() {
            return Ok(());
        }
        let (tx, rx) = mpsc::channel();
        self.send(Job::Flush(tx))?;
        rx.recv().map_err(|_| anyhow::anyhow!("the RUDDER.md writer stopped"))?
    }

    /// Another dashboard owns the project now: write nothing more once this returns.
    pub(crate) fn fence(&self) {
        self.fenced.store(true, Ordering::SeqCst);
        wait_for_context_write();
    }

    fn send(&self, job: Job) -> Result<()> {
        self.jobs
            .as_ref()
            .and_then(|jobs| jobs.send(job).ok())
            .ok_or_else(|| anyhow::anyhow!("the RUDDER.md writer stopped"))
    }
}

fn write_updates(jobs: &mpsc::Receiver<Job>, fenced: &AtomicBool, notices: &mpsc::Sender<String>) {
    let mut next = None;
    let mut result = Ok(());
    while let Some(job) = next.take().or_else(|| jobs.recv().ok()) {
        match job {
            Job::Flush(done) => {
                let _ = done.send(std::mem::replace(&mut result, Ok(())));
            }
            Job::Write(update) => {
                next = jobs.try_recv().ok();
                if matches!(&next, Some(Job::Write(newer)) if newer.replaces(&update)) {
                    continue;
                }
                let launch = update.is_launch();
                result = update.write(fenced);
                if let (true, Err(error)) = (launch, &result) {
                    let _ = notices.send(format!("context warning: {error}"));
                }
            }
        }
    }
}
