import { postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { type AgentPlatformStore, SqlAgentPlatformStore } from '@keeco/agent-platform';

/** Migration fixtures write the historical table shape. Never relax the current product adapter. */
export function historicalAgentStore(pool: Pool): AgentPlatformStore {
  const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  store.createAgent = async (agent, draft, editor) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO agents(id,tenant_id,name,bound_workflow_id,version,idempotency_key,create_fingerprint,created_by,updated_by,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          agent.id,
          agent.tenantId,
          // The store reads agents.name as the JSON text the asset columns keep.
          JSON.stringify(agent.name),
          agent.boundWorkflowId,
          agent.version,
          agent.idempotencyKey,
          agent.createFingerprint,
          agent.createdBy,
          agent.updatedBy,
          agent.createdAt,
          agent.updatedAt
        ]
      );
      await client.query(
        `INSERT INTO agent_drafts(id,tenant_id,agent_id,spec,digest,version,created_by,updated_by,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          draft.id,
          draft.tenantId,
          draft.agentId,
          JSON.stringify(draft.spec),
          draft.digest,
          draft.version,
          draft.createdBy,
          draft.updatedBy,
          draft.createdAt,
          draft.updatedAt
        ]
      );
      await client.query(
        `INSERT INTO agent_editor_documents(id,tenant_id,agent_id,draft_id,document,view_digest,view_version,created_by,updated_by,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          editor.id,
          editor.tenantId,
          editor.agentId,
          editor.draftId,
          JSON.stringify(editor.document),
          editor.viewDigest,
          editor.viewVersion,
          editor.createdBy,
          editor.updatedBy,
          editor.createdAt,
          editor.updatedAt
        ]
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  };
  store.insertRelease = async (release) => {
    await pool.query(
      `INSERT INTO agent_releases(id,tenant_id,agent_id,revision_id,revision_digest,channel,release_notes,rollout_constraints,release_digest,created_by,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        release.id,
        release.tenantId,
        release.agentId,
        release.revisionId,
        release.revisionDigest,
        release.channel,
        release.releaseNotes,
        JSON.stringify(release.rolloutConstraints),
        release.releaseDigest,
        release.createdBy,
        release.createdAt
      ]
    );
    return release;
  };
  return store;
}
