//! Actual accepted-corpus logical CoW COMPONENT, not Root/FUSE/agent capacity.
//! One retained parent and environment, fifty private completed checkpoints,
//! plus two retained negative attempts. No Journal rows or authority fixtures.
use super::Clock;
use anyhow::{ensure, Result};
use rudder_engine::store::{ImageImportFence, LocalStore, StagingLease};
use serde_json::{json, Value};
use std::{fmt::Write as _, fs::{self}};

const DIAGNOSTIC_BYTES: usize = 2048;
const DIAGNOSTIC_FDS: usize = 65_536;

// Error DATA only. Formatting stops at the UTF-8 byte bound without dropping
// the actual error/publication carrier or parsing text into an errno/proof.
#[derive(Default)]
struct DiagnosticText { text: String, truncated: bool }
impl std::fmt::Write for DiagnosticText {
    fn write_str(&mut self, value: &str) -> std::fmt::Result {
        let left = DIAGNOSTIC_BYTES.saturating_sub(self.text.len());
        let mut end = value.len().min(left);
        while !value.is_char_boundary(end) { end -= 1; }
        self.text.push_str(&value[..end]);
        if end != value.len() { self.truncated = true; return Err(std::fmt::Error); }
        Ok(())
    }
}
pub(super) fn error_data(error: &anyhow::Error) -> Value {
    let mut text = DiagnosticText::default();
    let _ = write!(&mut text, "{error:#}");
    let io = error.chain().take(8).find_map(|cause|cause.downcast_ref::<std::io::Error>());
    json!({"detail":text.text,"truncated":text.truncated,"maximumUtf8Bytes":DIAGNOSTIC_BYTES,
        "ioRawOsError":io.and_then(std::io::Error::raw_os_error),
        "ioKind":io.map(|error|format!("{:?}",error.kind())),"diagnosticOnly":true})
}
// Failure-only fixture observations. No CAS/retention access or new clock:
// an unknown publication may retain the original GC lock and expired budget.
fn resource_data(store: &LocalStore, clock: &Clock, stage: Option<&StagingLease>) -> Value {
    // These observations never acquire the CAS lock: a failed publication may
    // still own it. No retention readback, clock renewal, or FD-limit changes.
    let mut data = json!({"diagnosticOnly":true,"fdCountIncludesObservationDirectory":true,
        "maximumFdEntriesObserved":DIAGNOSTIC_FDS,
        "stagingExpiresAtUnixMs":stage.map(|s|s.expires_at_ms)});
    let mut count = 0usize;
    let result = (||->Result<()> {
        data["originalRemainingMs"] = json!(clock.remaining()?.as_millis());
        let mut limit = std::mem::MaybeUninit::<libc::rlimit>::uninit();
        ensure!(unsafe {libc::getrlimit(libc::RLIMIT_NOFILE,limit.as_mut_ptr())} == 0,
            "actual NOFILE observation failed: {}", std::io::Error::last_os_error());
        let limit = unsafe {limit.assume_init()};
        data["rlimitNofile"] = json!({"soft":limit.rlim_cur.to_string(),"hard":limit.rlim_max.to_string(),
            "infinityValue":libc::RLIM_INFINITY.to_string()});
        for entry in fs::read_dir("/proc/self/fd")?.take(DIAGNOSTIC_FDS+1) {
            if count % 128 == 0 { clock.remaining()?; }
            entry?; count += 1;
            ensure!(count <= DIAGNOSTIC_FDS,"FD diagnostic observation bound reached");
        }
        data["fdCountExact"] = json!(true);
        clock.remaining()?;
        let retention = fs::symlink_metadata(store.root().join("retention.json"))?;
        ensure!(retention.is_file()&&!retention.file_type().is_symlink(),"retention diagnostic file type changed");
        data["retentionEnvelopeBytes"] = json!(retention.len());
        data["observedUnixMs"] = json!(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis());
        clock.remaining()?; Ok(())
    })();
    data["fdEntriesObserved"] = json!(count);
    if let Err(error) = result { data["observationError"] = error_data(&error); }
    data
}

#[test]
fn bounded_diagnostic_preserves_utf8_and_only_actual_error_errno() {
    let error=anyhow::Error::new(std::io::Error::from_raw_os_error(libc::EMFILE))
        .context("actual IO error retained by the caller");
    let data=error_data(&error);
    assert_eq!(data["ioRawOsError"],libc::EMFILE);
    assert!(data["detail"].as_str().unwrap().contains("actual IO error retained"));
    assert_eq!(data["truncated"],false);
    let text_only=error_data(&anyhow::anyhow!("Too many open files (os error 24)"));
    assert!(text_only["ioRawOsError"].is_null());
    let large=error_data(&anyhow::anyhow!("é".repeat(DIAGNOSTIC_BYTES+1)));
    let text=large["detail"].as_str().unwrap();
    assert_eq!(text.len(),DIAGNOSTIC_BYTES);
    assert_eq!(text.chars().count(),DIAGNOSTIC_BYTES/2);
    assert_eq!(large["truncated"],true);
}

#[test]
fn cancelled_resource_observation_keeps_original_restriction_and_has_no_new_io_count() {
    let clock=Clock::new();let original=clock.0.constraint();clock.0.cancel();
    // A path is never opened or promoted to custody here: the cancelled
    // original is checked before any descriptor/retention observation.
    let temporary=std::env::temp_dir().join(format!("rudder-uncreated-diagnostic-{}",uuid::Uuid::new_v4()));
    let store=LocalStore::open(&temporary).unwrap();
    let data=resource_data(&store,&clock,None);
    assert_eq!(clock.0.constraint(),original);
    assert!(data.get("observationError").is_some());
    assert_eq!(data["fdEntriesObserved"],0);
    assert!(data.get("fdCountExact").is_none());
    assert!(data.get("retentionEnvelopeBytes").is_none());
    drop(store);fs::remove_dir_all(&temporary).unwrap();
}

