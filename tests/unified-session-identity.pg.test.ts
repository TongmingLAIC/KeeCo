import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
/**
 * US02 (docs/runtime/UNIFIED-SESSION-CONTRACTS.md §3): SqlSessionStore against a
 * throwaway schema with migration 0164 applied. Identity, alias resolution,
 * revision/stop-epoch CAS, membership policy bumps, constructive one-live-root
 * binding on agent_runs, and transactional seq allocation with source-id
 * dedupe.
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these
 * against a throwaway schema; the suite skips silently without
 * .local/test-database.yaml.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import {
  applyCurrentSessionColumns,
  dropCurrentSessionColumns
} from './helpers/legacy-session-schema.js';
import type { Pool } from 'pg';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { pgSessionStore, type SqlSessionStore } from '@keeco/session';
import { seedHistoricalSession } from './helpers/retired-execution/historical-schema.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(throughVersion?: string): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `session_identity_${randomBytes(8).toString('hex')}`;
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
  // The current session store selects columns a pinned schema predates.
  if (throughVersion) await applyCurrentSessionColumns(pool);
  return pool;
}

/** Minimal agent_runs ledger row (schema from 0002 + later ALTERs). */
async function insertRun(
  pool: Pool,
  runId: string,
  status: string,
  tenantId = 'tenant-a',
  workspaceId = 'ws-1'
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
                             idempotency_digest, status, input, budget, usage,
                             lease_generation, barrier, driver_state, created_at, updated_at)
     VALUES ($1, $2, $3, 'test', $4, $5, $6, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
             1, 'null'::jsonb, 'null'::jsonb, now(), now())`,
    [runId, tenantId, workspaceId, `key-${runId}`, `digest-${runId}`, status]
  );
}

const scope = { tenantId: 'tenant-a', workspaceId: 'ws-1' };
const now = new Date();

describePg('SqlSessionStore (US02 unified session identity)', () => {
  it('creates a session idempotently with alias and owner membership', async () => {
    const pool = await freshSchema();
    const store = pgSessionStore(pool);
    const sessionId = newEntityId();
    const input = {
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human' as const,
      ownerId: 'u1',
      title: '需求梳理',
      aliases: [{ sourceKind: 'channel' as const, sourceId: 'channel-1' }],
      now
    };
    const first = await store.createSession(input);
    const second = await store.createSession(input);
    expect(second.id).toBe(first.id);
    expect(second.revision).toBe(0);
    const fetched = await store.getSession(scope, sessionId);
    expect(fetched?.lifecycle).toBe('open');
    expect(fetched?.ownerId).toBe('u1');
    const alias = await store.resolveAlias(scope.tenantId, 'channel', 'channel-1');
    expect(alias?.sessionId).toBe(sessionId);
    const members = await store.listMemberships(scope, sessionId);
    expect(members).toHaveLength(1);
    expect(members[0]?.role).toBe('owner');
    expect(members[0]?.historyGrant).toBe(true);
  });

  it('preserves historical aliases while refusing a new writer or rebinding in PostgreSQL', async () => {
    const pool = await freshSchema('0179');
    const sessionId = newEntityId();
    const base = {
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human' as const,
      ownerId: 'u1',
      title: '历史来源',
      now
    };
    await seedHistoricalSession(pool, base);
    await pool.query(
      `INSERT INTO session_aliases (tenant_id,source_kind,source_id,session_id)
      VALUES ($1,'assistant','old-source',$2)`,
      [scope.tenantId, sessionId]
    );
    const schema = (await pool.query<{ schema: string }>('SELECT current_schema() AS schema'))
      .rows[0]!.schema;
    await dropCurrentSessionColumns(pool);
    await migrateTestSchema(pool, schema);
    const store = pgSessionStore(pool);
    expect((await store.resolveAlias(scope.tenantId, 'assistant', 'old-source'))?.sessionId).toBe(
      sessionId
    );
    expect(
      (
        await pool.query(
          `INSERT INTO session_aliases (tenant_id,source_kind,source_id,session_id)
      VALUES ($1,'assistant','old-source',$2) ON CONFLICT DO NOTHING`,
          [scope.tenantId, sessionId]
        )
      ).rowCount
    ).toBe(0);
    const invalid = {
      ...base,
      sessionId: newEntityId(),
      aliases: [{ sourceKind: 'assistant', sourceId: 'new-source' }]
    };
    await expect(
      store.createSession(invalid as unknown as Parameters<SqlSessionStore['createSession']>[0])
    ).rejects.toMatchObject({ code: 'retired_alias_source' });
    await expect(
      pool.query(
        `INSERT INTO session_aliases (tenant_id,source_kind,source_id,session_id)
      VALUES ($1,'assistant','new-source',$2)`,
        [scope.tenantId, sessionId]
      )
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      pool.query(
        `UPDATE session_aliases SET source_id='rebound' WHERE source_kind='assistant' AND source_id='old-source'`
      )
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      pool.query(
        `DELETE FROM session_aliases WHERE source_kind='assistant' AND source_id='old-source'`
      )
    ).rejects.toMatchObject({ code: '55000' });
    expect((await store.resolveAlias(scope.tenantId, 'assistant', 'old-source'))?.sessionId).toBe(
      sessionId
    );
  });

  it('lists sessions by active membership, hides tombstoned, paginates', async () => {
    const pool = await freshSchema();
    const store = pgSessionStore(pool);
    const ids = [newEntityId(), newEntityId(), newEntityId()];
    for (const id of ids) {
      await store.createSession({
        sessionId: id,
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        ownerType: 'human',
        ownerId: 'u1',
        title: 't',
        now
      });
    }
    const other = await store.listSessions(scope, 'someone-else');
    expect(other.sessions).toHaveLength(0);
    const page1 = await store.listSessions(scope, 'u1', { limit: 2 });
    expect(page1.sessions).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await store.listSessions(scope, 'u1', { limit: 2, cursor: page1.nextCursor! });
    expect(page2.sessions).toHaveLength(1);
    const all = [...page1.sessions, ...page2.sessions].map((s) => s.id).sort();
    expect(all).toEqual([...ids].sort());
    const created = await store.getSession(scope, ids[2]!);
    const archived = await store.setLifecycle(scope, ids[2]!, 'tombstoned', created!.revision, now);
    expect(archived.outcome).toBe('updated');
    const visible = await store.listSessions(scope, 'u1');
    expect(visible.sessions.map((s) => s.id)).not.toContain(ids[2]);
  });

  it('enforces revision CAS on rename and lifecycle', async () => {
    const pool = await freshSchema();
    const store = pgSessionStore(pool);
    const sessionId = newEntityId();
    await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    const renamed = await store.renameSession(scope, sessionId, '新标题', 0, now);
    expect(renamed.outcome).toBe('renamed');
    expect(renamed.outcome === 'renamed' ? renamed.session.title : '').toBe('新标题');
    const stale = await store.renameSession(scope, sessionId, '旧提交', 0, now);
    expect(stale.outcome).toBe('revision_conflict');
    const archived = await store.setLifecycle(scope, sessionId, 'archived', 1, now);
    expect(archived.outcome).toBe('updated');
    expect(archived.outcome === 'updated' ? archived.session.lifecycle : '').toBe('archived');
  });

  it('bumps stop epoch via CAS together with control revision', async () => {
    const pool = await freshSchema();
    const store = pgSessionStore(pool);
    const sessionId = newEntityId();
    await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    const bumped = await store.bumpStopEpoch(scope, sessionId, 0, now);
    expect(bumped.outcome).toBe('bumped');
    const session = bumped.outcome === 'bumped' ? bumped.session : null;
    expect(session?.stopEpoch).toBe(1);
    expect(session?.controlRevision).toBe(1);
    const stale = await store.bumpStopEpoch(scope, sessionId, 0, now);
    expect(stale.outcome).toBe('stop_epoch_conflict');
  });

  it('guards membership changes and bumps policy revision', async () => {
    const pool = await freshSchema();
    const store = pgSessionStore(pool);
    const sessionId = newEntityId();
    await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    const before = (await store.getSession(scope, sessionId))?.policyRevision ?? 0;
    const added = await store.addMembership({
      sessionId,
      tenantId: scope.tenantId,
      principalType: 'human',
      principalId: 'u2',
      role: 'reviewer',
      historyGrant: true,
      historyFromInputSeq: 7,
      now
    });
    expect(added.outcome).toBe('added');
    const duplicate = await store.addMembership({
      sessionId,
      tenantId: scope.tenantId,
      principalType: 'human',
      principalId: 'u2',
      role: 'reviewer',
      historyGrant: true,
      now
    });
    expect(duplicate.outcome).toBe('duplicate');
    const after = (await store.getSession(scope, sessionId))?.policyRevision ?? 0;
    expect(after).toBe(before + 1);
    const lastOwner = await store.removeMembership(scope, sessionId, 'human', 'u1', now);
    expect(lastOwner.outcome).toBe('last_owner');
    const removed = await store.removeMembership(scope, sessionId, 'human', 'u2', now);
    expect(removed.outcome).toBe('removed');
  });

  it('enforces the constructive one-live-root rule on agent_runs', async () => {
    const pool = await freshSchema();
    const store = pgSessionStore(pool);
    const sessionId = newEntityId();
    await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    const run1 = newEntityId();
    const run2 = newEntityId();
    const run3 = newEntityId();
    await insertRun(pool, run1, 'running');
    await insertRun(pool, run2, 'pending');
    await insertRun(pool, run3, 'pending');
    const first = await store.bindRun(scope, { sessionId, runId: run1, runRole: 'root' }, now);
    expect(first.outcome).toBe('bound');
    // A second live root is rejected by the partial unique index.
    const second = await store.bindRun(scope, { sessionId, runId: run2, runRole: 'root' }, now);
    expect(second.outcome).toBe('live_root_exists');
    // Children never compete for the slot.
    const child = await store.bindRun(
      scope,
      { sessionId, runId: run2, runRole: 'child', parentRunId: run1 },
      now
    );
    expect(child.outcome).toBe('bound');
    // Terminal root frees the slot for a continuation.
    await pool.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [run1]);
    const next = await store.bindRun(
      scope,
      { sessionId, runId: run3, runRole: 'continuation' },
      now
    );
    expect(next.outcome).toBe('bound');
    // Cross-session rebinding of an already-bound run is refused.
    const otherSession = newEntityId();
    await store.createSession({
      sessionId: otherSession,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't2',
      now
    });
    await expect(
      store.bindRun(scope, { sessionId: otherSession, runId: run3, runRole: 'root' }, now)
    ).rejects.toMatchObject({ code: 'run_already_bound' });
  });

  it('allocates consecutive event seqs transactionally and dedupes by source id', async () => {
    const pool = await freshSchema();
    const store = pgSessionStore(pool);
    const sessionId = newEntityId();
    await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    const makeEvent = (n: number) => ({
      eventId: `evt-${n}`,
      type: 'input.accepted',
      source: { kind: 'session', id: sessionId, eventId: `src-${n}` },
      actor: { type: 'human' as const, id: 'u1' },
      itemId: `item-${n}`,
      itemRevision: 1,
      payload: { n },
      occurredAt: now
    });
    const appended = await store.appendEvents(scope, sessionId, [makeEvent(1), makeEvent(2)]);
    expect(appended.map((e) => e.seq)).toEqual([0, 1]);
    const replay = await store.appendEvents(scope, sessionId, [makeEvent(2), makeEvent(3)]);
    expect(replay.map((e) => e.seq)).toEqual([1, 2]);
    expect(await store.eventHead(scope, sessionId)).toBe(2);
    const page = await store.listEvents(scope, sessionId, { afterSeq: 0 });
    expect(page.events).toHaveLength(2);
    expect(page.events.map((e) => e.itemId)).toEqual(['item-2', 'item-3']);
    // Unknown sessions never silently create events.
    await expect(store.eventHead(scope, newEntityId())).rejects.toMatchObject({
      code: 'session_not_found'
    });
  });

  it('keeps the migration SQL re-runnable (idempotent DDL + backfill)', async () => {
    const pool = await freshSchema('0164');
    const sql = await readFile(resolve('migrations/0164_unified_sessions.sql'), 'utf8');
    // The migration already ran inside freshSchema; applying the same file
    // again must not fail (IF NOT EXISTS / ON CONFLICT DO NOTHING).
    await pool.query(sql);
    // Later migrations retire the source tables used by this backfill.
    // Verify its rerun at its own schema version, then upgrade normally.
    const schema = (await pool.query<{ schema: string }>('SELECT current_schema() AS schema'))
      .rows[0]!.schema;
    await dropCurrentSessionColumns(pool);
    await migrateTestSchema(pool, schema);
    const store = pgSessionStore(pool);
    const sessionId = newEntityId();
    await store.createSession({
      sessionId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      ownerType: 'human',
      ownerId: 'u1',
      title: 't',
      now
    });
    expect((await store.getSession(scope, sessionId))?.id).toBe(sessionId);
  });
});
