use super::*;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DecisionRequest {
    pub idempotency_key: String,
    pub topic: String,
    /// Zero represents a topic with no accepted decision yet.
    pub expected_version: u64,
    pub scope: String,
    pub statement: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AcceptedDecision {
    pub decision_id: String,
    pub project_id: String,
    pub topic: String,
    pub version: u64,
    pub author: String,
    pub scope: String,
    pub statement: Value,
    pub supersedes: Option<String>,
    pub sequence: u64,
}

/// Immutable evidence references must already have been verified/pinned by the
/// content store and the canonical gate runner. This journal validates their
/// shape, kinds and tested head; it cannot prove a test ran from JSON alone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IntegrationEvidence {
    pub tested_head: String,
    pub tested_source_root: ObjectRef,
    pub tested_environment_root: ObjectRef,
    pub action_results: Vec<ObjectRef>,
    pub checks: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IntegrationRequest {
    pub idempotency_key: String,
    pub expected_head: String,
    pub new_head: String,
    pub proposed_source_root: ObjectRef,
    pub proposed_environment_root: ObjectRef,
    /// Complete relevant decision AND build-policy version vector. Computing
    /// this dependency closure is the gate planner's job, not inferred here.
    pub versions: TopicVersions,
    pub evidence: IntegrationEvidence,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IntegrationReceipt {
    pub integration_id: String,
    pub project_id: String,
    pub previous_head: String,
    pub new_head: String,
    pub owner_epoch: u64,
    pub proposed_source_root: ObjectRef,
    pub proposed_environment_root: ObjectRef,
    pub versions: TopicVersions,
    pub evidence: IntegrationEvidence,
    pub sequence: u64,
}

impl Journal {

    /// Trusted authority projection; agent-facing readers require separate
    /// capability-based filtering rather than this raw project-wide accessor.
    pub fn current_decision(&self, project: &str, topic: &str) -> Result<Option<AcceptedDecision>> {
        let id: Option<String> = self
            .conn
            .query_row(
                "SELECT decision_id FROM topics WHERE project_id=?1 AND topic=?2",
                params![project, topic],
                |r| r.get(0),
            )
            .optional()?;
        id.map(|id| decision(&self.conn, &id)).transpose()
    }

    pub fn read_topics(
        &self,
        token: &str,
        topics: &BTreeSet<String>,
        now_ms: i64,
    ) -> Result<BTreeMap<String, Option<AcceptedDecision>>> {
        let tx = self.conn.unchecked_transaction()?;
        let auth = authenticate(&tx, token, now_ms)?;
        authorize(&tx, &auth, "topics:read")?;
        ensure!(
            topics.iter().all(|topic| auth.grant.topics.contains(topic)),
            "topic is outside capability"
        );
        let mut result = BTreeMap::new();
        for topic in topics {
            let id: Option<String> = tx
                .query_row(
                    "SELECT decision_id FROM topics WHERE project_id=?1 AND topic=?2",
                    params![auth.project, topic],
                    |row| row.get(0),
                )
                .optional()?;
            result.insert(topic.clone(), id.map(|id| decision(&tx, &id)).transpose()?);
        }
        tx.commit()?;
        Ok(result)
    }

}

fn decision(conn: &Connection, id: &str) -> Result<AcceptedDecision> {
    let(project_id,topic,version,author,scope,statement,supersedes,sequence):(String,String,u64,String,String,String,Option<String>,u64)=conn.query_row("SELECT project_id,topic,version,principal,scope,statement_json,previous_id,sequence FROM decisions WHERE decision_id=?1",[id],|r|Ok((r.get(0)?,r.get(1)?,db_u64(r,2)?,r.get(3)?,r.get(4)?,r.get(5)?,r.get(6)?,db_u64(r,7)?)))?;
    Ok(AcceptedDecision {
        decision_id: id.into(),
        project_id,
        topic,
        version,
        author,
        scope,
        statement: serde_json::from_str(&statement)?,
        supersedes,
        sequence,
    })
}
