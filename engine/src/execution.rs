//! What is left of managed execution: the shared finalization deadline, worker
//! joins, the workspace scope and the partial checkpoint record.
use crate::{protocol::OwnerEpoch, vfs::rpc::ObservationBinding};
use anyhow::Result;
use serde::{Deserialize, Serialize};

pub mod finalization_budget;
#[cfg(target_os = "linux")]
pub mod handoff;
mod record;
pub use record::QuiescedPartialCheckpointV1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StopAndCheckpoint {
    pub request_id: String,
    pub execution_id: String,
    pub operation_id: String,
    pub view_id: String,
    pub run_id: String,
    pub run_epoch: u64,
    pub owner: OwnerEpoch,
}

pub fn workspace_scope(binding: &ObservationBinding) -> Result<String> {
    use sha2::{Digest, Sha256};
    binding.validate()?;
    Ok(format!(
        "workspace:{}",
        hex::encode(Sha256::digest(crate::protocol::canonical_json(binding)?))
    ))
}

