//! Versioned audit data, never reconstructed process or finalization authority.
//! V1 is the original flat record. Its serializer and envelope checksum remain
//! byte-compatible. V2 explicitly distinguishes local and partial artifacts;
//! serialized partial data cannot stand in for a VfsCheckpoint or complete pin.
use super::StopAndCheckpoint;
use crate::{protocol::{ObjectKind, ObjectRef}, store::ObjectSetReceipt, vfs::{rpc::ObservationBinding, ObservationConsistency, PartialCaptureReceipt}};
use anyhow::{ensure, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

/// Durable audit DATA only. A matching cursor, these fields, or deserialization
/// do not prove physical writer drain, a live source grant or successful fsync.
/// Only the executor's actual drain/frozen-view/ACK join may publish this
/// artifact as a finalized result. The two evidence Blobs have their own
/// retention receipt; the artifact never retains or hashes itself.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuiescedPartialCheckpointV1 {
    pub format_version: u32,
    pub capture: PartialCaptureReceipt,
    pub stop: StopAndCheckpoint,
    pub observation: ObservationBinding,
    pub execution_request_digest: String,
    pub freeze_intent: ObjectRef,
    pub drain_record: ObjectRef,
    pub evidence_retention: ObjectSetReceipt,
}

impl QuiescedPartialCheckpointV1 {
    pub fn validate_data(&self) -> Result<()> {
        let capture = &self.capture;
        let attempt = &capture.attempt;
        self.observation.validate()?;
        canonical_uuid(&self.stop.request_id)?;
        canonical_uuid(&capture.request_nonce)?;
        digest(&self.execution_request_digest)?;
        digest(&capture.exclusion_policy_digest)?;
        for value in [
            &attempt.project_id,
            &attempt.run_id,
            &attempt.owner.owner,
            &capture.base.root_id,
        ] {
            bounded_identity(value)?;
        }
        capture
            .base
            .scope
            .digest()
            .map_err(|_| anyhow::anyhow!("invalid partial root scope"))?;
        kind(&capture.base.root, ObjectKind::RunnableRoot)?;
        kind(&capture.retention.plan, ObjectKind::Blob)?;
        kind(&self.freeze_intent, ObjectKind::Blob)?;
        kind(&self.drain_record, ObjectKind::Blob)?;
        self.validate_evidence_receipt()?;
        let local = &capture.retention.local;
        bounded_identity(&local.pin_id)?;
        canonical_uuid(&local.staging_id)?;
        digest(&local.set_digest)?;
        ensure!(
            self.format_version == 1
                && capture.format_version == 1
                && capture.retention.format_version == 1
                && local.format_version == 1
                && local.generation > 0
                && local.generation <= i64::MAX as u64
                && local.object_count > 0
                && capture.head_sequence > 0
                && capture.consistency == ObservationConsistency::LiveBestEffort
                && capture.begin == capture.end
                && capture.view_id == attempt.view_id
                && capture.owner == attempt.owner
                && capture.begin.view_id == capture.view_id
                && capture.begin.owner == capture.owner
                && capture.begin.namespace == self.observation.namespace
                && capture.exclusion_policy_digest == self.observation.exclusion_policy_digest
                && self.observation.view_id == attempt.view_id
                && self.observation.owner == attempt.owner
                && self.observation.attempt.execution_id == attempt.execution_id
                && self.observation.attempt.operation_id == attempt.operation_id
                && self.stop.execution_id == attempt.execution_id
                && self.stop.operation_id == attempt.operation_id
                && self.stop.view_id == attempt.view_id
                && self.stop.owner == attempt.owner
                && self.stop.run_id == attempt.run_id
                && self.stop.run_epoch == attempt.run_epoch
                && capture.request_nonce == self.stop.request_id
                && attempt.run_epoch > 0
                && attempt.run_epoch <= i64::MAX as u64,
            "partial checkpoint audit binding differs"
        );
        if let Some(previous) = &capture.previous_head {
            bounded_identity(previous)?;
        }
        Ok(())
    }
    pub(super) fn evidence_refs(&self) -> Result<Vec<ObjectRef>> {
        kind(&self.freeze_intent, ObjectKind::Blob)?;
        kind(&self.drain_record, ObjectKind::Blob)?;
        ensure!(
            self.freeze_intent != self.drain_record,
            "partial evidence identities overlap"
        );
        let mut refs = vec![self.freeze_intent.clone(), self.drain_record.clone()];
        refs.sort();
        Ok(refs)
    }
    fn validate_evidence_receipt(&self) -> Result<()> {
        let refs = self.evidence_refs()?;
        let receipt = &self.evidence_retention;
        bounded_identity(&receipt.pin_id)?;
        canonical_uuid(&receipt.staging_id)?;
        let total = self
            .freeze_intent
            .size_bytes
            .checked_add(self.drain_record.size_bytes)
            .ok_or_else(|| anyhow::anyhow!("partial evidence byte count overflow"))?;
        ensure!(
            self.freeze_intent.size_bytes <= 64 * 1024
                && self.drain_record.size_bytes <= 32 * 1024
                && receipt.format_version == 1
                && receipt.generation > 0
                && receipt.generation <= i64::MAX as u64
                && receipt.object_count == 2
                && receipt.total_bytes == total
                && receipt.set_digest
                    == hex::encode(Sha256::digest(crate::protocol::canonical_json(&refs)?)),
            "partial evidence receipt differs from the exact two Blobs"
        );
        Ok(())
    }
}

fn kind(reference: &ObjectRef, expected: ObjectKind) -> Result<()> {
    reference.validate()?;
    ensure!(
        reference.kind == expected,
        "execution artifact reference kind differs"
    );
    Ok(())
}
fn canonical_uuid(value: &str) -> Result<()> {
    ensure!(
        Uuid::parse_str(value).is_ok_and(|id| id.to_string() == value),
        "noncanonical execution UUID"
    );
    Ok(())
}
fn digest(value: &str) -> Result<()> {
    ensure!(
        value.len() == 64
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)),
        "invalid execution digest"
    );
    Ok(())
}
fn bounded_identity(value: &str) -> Result<()> {
    ensure!(
        !value.is_empty()
            && value.len() <= 512
            && value.trim() == value
            && !value.chars().any(char::is_control),
        "invalid execution identity"
    );
    Ok(())
}

