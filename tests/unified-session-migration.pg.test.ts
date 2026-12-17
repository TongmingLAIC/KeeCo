import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
import { applyCurrentSessionColumns } from './helpers/legacy-session-schema.js';
/**
 * US02/M01 (docs/runtime/UNIFIED-SESSION-CONTRACTS.md §3, migration 0164):
 * legacy-root alias backfill. Assistant sessions and collaborations map to
 * unified sessions with ids preserved; a collaboration referenced by an
 * assistant session aliases THAT session (no duplicate identity); history
 * runs bind to their session with run_role NULL so the one-live-root
 * invariant governs the new path only. No similarity merges, no rewrites.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these
 * against a throwaway schema seeded to the pre-0164 state.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { pgSessionStore } from '@keeco/session';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(throughVersion?: string): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `session_migration_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(
    pool,
    resolve('migrations'),
    schema,
    throughVersion ? { throughVersion } : undefined
  );
  return pool;
}

const tenant = 'tenant-a';
const workspace = 'ws-legacy';

async function seedLegacy(pool: Pool): Promise<{
  assistantSessionId: string;
  sharedCollaborationId: string;
  standaloneCollaborationId: string;
  orphanCollaborationId: string;
  archivedAssistantId: string;
  runId: string;
}> {
  const assistantSessionId = newEntityId();
  // U1 shape: assistant session shares its id with the collaboration it owns.
  await pool.query(
    `INSERT INTO collaborations (id, tenant_id, workspace_id, kind, purpose, title,
                                 created_at, updated_at)
     VALUES ($1, $2, $3, 'conversation', 'general', '共享身份协作', now(), now())`,
    [assistantSessionId, tenant, workspace]
  );
  await pool.query(
    `INSERT INTO collaboration_participants (id, collaboration_id, principal_type,
                                             principal_id, role, participant_scope,
                                             status, added_by, created_at, updated_at)
     VALUES ($1, $2, 'human', 'u1', 'owner', 'collaboration', 'active', 'u1', now(), now())`,
    [newEntityId(), assistantSessionId]
  );
  await pool.query(
    `INSERT INTO assistant_sessions (id, tenant_id, owner_user_id, title, archived,
                                    collaboration_id, created_at, updated_at)
     VALUES ($1, $2, 'u1', '旧助手会话', false, $3, now(), now())`,
    [assistantSessionId, tenant, assistantSessionId]
  );

  const archivedAssistantId = newEntityId();
  await pool.query(
    `INSERT INTO assistant_sessions (id, tenant_id, owner_user_id, title, archived,
                                    created_at, updated_at)
     VALUES ($1, $2, 'u1', '已归档', true, now(), now())`,
    [archivedAssistantId, tenant]
  );

  const standaloneCollaborationId = newEntityId();
  await pool.query(
    `INSERT INTO collaborations (id, tenant_id, workspace_id, kind, purpose, title,
                                 created_at, updated_at)
     VALUES ($1, $2, $3, 'group', 'general', '独立协作', now(), now())`,
    [standaloneCollaborationId, tenant, workspace]
  );
  await pool.query(
    `INSERT INTO collaboration_participants (id, collaboration_id, principal_type,
                                             principal_id, role, participant_scope,
                                             status, added_by, created_at, updated_at)
     VALUES ($1, $2, 'human', 'u9', 'owner', 'collaboration', 'active', 'u9', now(), now())`,
    [newEntityId(), standaloneCollaborationId]
  );

  // A collaboration whose owner is an agent (no human owner participant).
  const agentLedCollaborationId = newEntityId();
  await pool.query(
    `INSERT INTO collaborations (id, tenant_id, workspace_id, kind, purpose, title,
                                 created_at, updated_at)
     VALUES ($1, $2, $3, 'task', 'automation', 'Agent负责', now(), now())`,
    [agentLedCollaborationId, tenant, workspace]
  );
  await pool.query(
    `INSERT INTO collaboration_participants (id, collaboration_id, principal_type,
                                             principal_id, role, participant_scope,
                                             status, added_by, created_at, updated_at)
     VALUES ($1, $2, 'agent', 'agent-1', 'owner', 'collaboration', 'active', 'agent-1', now(), now())`,
    [newEntityId(), agentLedCollaborationId]
  );

  // A collaboration with no participant at all: no session, no alias.
  const orphanCollaborationId = newEntityId();
  await pool.query(
    `INSERT INTO collaborations (id, tenant_id, workspace_id, kind, purpose, title,
                                 created_at, updated_at)
     VALUES ($1, $2, $3, 'personal', 'general', '空参与', now(), now())`,
    [orphanCollaborationId, tenant, workspace]
  );

  // A historical ledger run linked through an assistant activity.
  const runId = newEntityId();
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'legacy', $4, $5, 'succeeded', '{}'::jsonb, '{}'::jsonb,
             '{}'::jsonb, 1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [runId, tenant, workspace, `key-${runId}`, `digest-${runId}`]
  );
  await pool.query(
    `INSERT INTO assistant_activities (id, session_id, input_id, sequence, run_id)
     VALUES ($1, $2, $3, 1, $4)`,
    [newEntityId(), assistantSessionId, newEntityId(), runId]
  );

  return {
    assistantSessionId,
    sharedCollaborationId: assistantSessionId,
    standaloneCollaborationId,
    orphanCollaborationId,
    archivedAssistantId,
    runId
  };
}

describePg('migration 0164 unified session backfill', () => {
  it('freezes retired product writes while preserving original rows and their neutral Session aliases', async () => {
    const pool = await freshSchema('0163');
    const legacy = await seedLegacy(pool);
    const before = await pool.query('SELECT * FROM assistant_sessions WHERE id=$1', [
      legacy.assistantSessionId
    ]);
    const schema = (await pool.query<{ schema: string }>('SELECT current_schema() AS schema'))
      .rows[0]!.schema;
    await migrateTestSchema(pool, schema);
    await expect(
      pool.query('UPDATE assistant_sessions SET title=$2 WHERE id=$1', [
        legacy.assistantSessionId,
        'mutated'
      ])
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      pool.query('DELETE FROM assistant_sessions WHERE id=$1', [legacy.assistantSessionId])
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      pool.query(
        "INSERT INTO assistant_drafts(id,tenant_id,user_id,submission_token,expires_at) VALUES($1,$2,'u1',$3,now())",
        [newEntityId(), tenant, 'retired-token']
      )
    ).rejects.toMatchObject({ code: '55000' });
    expect(
      (
        await pool.query('SELECT * FROM assistant_sessions WHERE id=$1', [
          legacy.assistantSessionId
        ])
      ).rows
    ).toEqual(
      before.rows.map(({ collaboration_id, ...original }) => {
        expect(collaboration_id).toBe(legacy.sharedCollaborationId);
        return original;
      })
    );
    expect(
      (await pgSessionStore(pool).resolveAlias(tenant, 'assistant', legacy.assistantSessionId))
        ?.sessionId
    ).toBe(legacy.assistantSessionId);
    const guarded = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_trigger WHERE tgname='retired_product_write_guard' AND tgrelid IN (SELECT oid FROM pg_class WHERE relnamespace=current_schema()::regnamespace)"
    );
    // 0203 also protects retired_product_records, the read-only collaboration archive.
    expect(guarded.rows[0]?.count).toBe('11');
  });
  it('maps legacy roots to unified sessions with ids preserved and shared identity collapsed', async () => {
    const pool = await freshSchema('0163');
    const legacy = await seedLegacy(pool);
    const sql = await readFile(resolve('migrations/0164_unified_sessions.sql'), 'utf8');
    await pool.query(sql);
    // The current session store selects columns 0164 predates.
    await applyCurrentSessionColumns(pool);

    const store = pgSessionStore(pool);
    const scope = { tenantId: tenant, workspaceId: workspace };

    // Assistant session preserved, open, owner membership seeded.
    const assistantSession = await store.getSession(scope, legacy.assistantSessionId);
    expect(assistantSession).not.toBeNull();
    expect(assistantSession?.lifecycle).toBe('open');
    expect(assistantSession?.ownerId).toBe('u1');
    const members = await store.listMemberships(scope, legacy.assistantSessionId);
    expect(members.some((m) => m.role === 'owner' && m.principalId === 'u1')).toBe(true);

    // Archived assistant maps to archived lifecycle.
    const archived = await store.getSession(scope, legacy.archivedAssistantId);
    expect(archived?.lifecycle).toBe('archived');

    // Both aliases for the U1 pair resolve to the SAME unified session.
    const viaAssistant = await store.resolveAlias(tenant, 'assistant', legacy.assistantSessionId);
    const viaCollaboration = await store.resolveAlias(
      tenant,
      'collaboration',
      legacy.sharedCollaborationId
    );
    expect(viaAssistant?.sessionId).toBe(legacy.assistantSessionId);
    expect(viaCollaboration?.sessionId).toBe(legacy.assistantSessionId);

    // Standalone collaboration becomes its own session with its own alias.
    const standalone = await store.resolveAlias(
      tenant,
      'collaboration',
      legacy.standaloneCollaborationId
    );
    expect(standalone?.sessionId).toBe(legacy.standaloneCollaborationId);
    const standaloneSession = await store.getSession(scope, legacy.standaloneCollaborationId);
    expect(standaloneSession?.ownerType).toBe('human');
    expect(standaloneSession?.ownerId).toBe('u9');

    // Orphan collaboration: no session, no alias.
    const orphan = await store.resolveAlias(tenant, 'collaboration', legacy.orphanCollaborationId);
    expect(orphan).toBeNull();
    const orphanCount = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM sessions WHERE id = $1`,
      [legacy.orphanCollaborationId]
    );
    expect(orphanCount.rows[0]?.count).toBe('0');

    // Workspace flows through from the collaboration row.
    expect(assistantSession?.workspaceId).toBe(workspace);
  });

  it('binds historical runs with run_role NULL, outside the one-live-root index', async () => {
    const pool = await freshSchema('0163');
    const legacy = await seedLegacy(pool);
    const sql = await readFile(resolve('migrations/0164_unified_sessions.sql'), 'utf8');
    await pool.query(sql);
    await applyCurrentSessionColumns(pool);

    const run = await pool.query<{
      session_id: string | null;
      run_role: string | null;
      status: string;
    }>(`SELECT session_id, run_role, status FROM agent_runs WHERE id = $1`, [legacy.runId]);
    expect(run.rows[0]?.session_id).toBe(legacy.assistantSessionId);
    expect(run.rows[0]?.run_role).toBeNull();
    expect(run.rows[0]?.status).toBe('succeeded');

    // The constructive index exists and legacy rows do not trip it: bind a
    // fresh root run on the same session directly.
    const store = pgSessionStore(pool);
    const scope = { tenantId: tenant, workspaceId: workspace };
    const newRoot = newEntityId();
    await pool.query(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                               idempotency_digest, status, input, budget, usage,
                               lease_generation, barrier, driver_state, created_at, updated_at)
       VALUES ($1, $2, $3, 'test', $4, $5, 'pending', '{}'::jsonb, '{}'::jsonb,
               '{}'::jsonb, 1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
      [newRoot, tenant, workspace, `key-${newRoot}`, `digest-${newRoot}`]
    );
    const bound = await store.bindRun(
      scope,
      {
        sessionId: legacy.assistantSessionId,
        runId: newRoot,
        runRole: 'root'
      },
      new Date()
    );
    expect(bound.outcome).toBe('bound');
  });

  it('is idempotent when applied twice over seeded legacy data', async () => {
    const pool = await freshSchema('0163');
    const legacy = await seedLegacy(pool);
    const sql = await readFile(resolve('migrations/0164_unified_sessions.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql);

    const counts = await pool.query<{ sessions: string; aliases: string; members: string }>(
      `SELECT
         (SELECT COUNT(*)::text FROM sessions) AS sessions,
         (SELECT COUNT(*)::text FROM session_aliases) AS aliases,
         (SELECT COUNT(*)::text FROM session_memberships) AS members`
    );
    // Four roots: U1 pair, archived assistant, human-led and agent-led collaborations.
    expect(counts.rows[0]?.sessions).toBe('4');
    // Two assistant + three collaboration aliases; participant-free orphan excluded.
    expect(counts.rows[0]?.aliases).toBe('5');
    expect(counts.rows[0]?.members).toBe('4');

    const store = pgSessionStore(pool);
    const viaCollaboration = await store.resolveAlias(
      tenant,
      'collaboration',
      legacy.sharedCollaborationId
    );
    expect(viaCollaboration?.sessionId).toBe(legacy.assistantSessionId);
  });
});
