//! Explicit Linux/UID0 storage+jJ COMPONENT. Fixture DATA is supplied by the
//! disposable runner; no runtime mount, project, task, PG or SDK grant is made.
#![cfg(all(feature="jj",target_os="linux"))]
mod common;
#[path="environment_dependency_packed_history/fifty_forks.rs"]
mod fifty_forks;
use anyhow::Result;
use rudder_engine::{execution::finalization_budget::FinalizationBudget, store::ImageImportFence};
use std::time::Duration;
struct Clock(FinalizationBudget);
impl Clock{fn new()->Self{Self(FinalizationBudget::begin(Duration::from_secs(30)).unwrap())}}
impl ImageImportFence for Clock{fn remaining(&self)->Result<Duration>{self.0.remaining()}}
