import { readFile } from 'node:fs/promises';
import { postgresEngine } from '@keeco/storage';
import type { Pool } from 'pg';
import { type AgentPlatformStore, SqlAgentPlatformStore } from '@keeco/agent-platform';

/** Migration fixtures write the historical table shape. Never relax the current product adapter. */
export async function historicalAgentStore(pool: Pool): Promise<AgentPlatformStore> {
  for (const migration of [
    '0360_agent_draft_source_evidence',
    '0361_agent_candidate_source_evidence',
    '0721_agent_publication_revisions'
  ]) {
    await pool.query(await readFile(`migrations/${migration}.sql`, 'utf8'));
  }
  const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const currentAgent = store.getAgent.bind(store);
  store.getAgent = async (tenantId, id) => {
    const { rows } = await pool.query('SELECT * FROM agents WHERE tenant_id=$1 AND id=$2', [
      tenantId,
      id
    ]);
    const agent = rows[0];
    if (!agent) return null;
    if ('avatar_ref' in agent) return currentAgent(tenantId, id);
    return {
      id,
      tenantId,
      name: agent.name,
      version: Number(agent.version),
      boundWorkflowId: agent.bound_workflow_id,
      avatarRef: null,
      a2aDisabled: false,
      idempotencyKey: agent.idempotency_key,
      createFingerprint: agent.create_fingerprint,
      createdBy: agent.created_by,
      updatedBy: agent.updated_by,
      createdAt: agent.created_at,
      updatedAt: agent.updated_at
    };
  };
  store.listAgents = async (tenantId, options) => {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
    const createdBy = options?.createdBy ?? null;
    const beforeId = options?.beforeId ?? null;
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM agents WHERE tenant_id = $1
       AND ($2::text IS NULL OR created_by = $2)
       AND ($3::text IS NULL OR id < $3)
       ORDER BY ${options?.order === 'id' ? 'id DESC' : 'updated_at DESC, id DESC'} LIMIT $4`,
      [tenantId, createdBy, beforeId, limit]
    );
    const agents = await Promise.all(rows.map(({ id }) => store.getAgent(tenantId, id)));
    return agents.filter((agent) => agent !== null);
  };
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

// Remove only the forward store columns before rehearsing their actual migrations.
export async function restoreHistoricalAgentSchema(pool: Pool) {
  await pool.query(`
    ALTER TABLE agent_drafts DROP COLUMN source_evidence;
    ALTER TABLE agent_candidates DROP COLUMN source_evidence;
    DROP TABLE agent_publication_revisions;
  `);
}
