import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
/**
 * F01.5: the startup adoption scan's SELECT semantics on REAL
 * PostgreSQL. WRITTEN, NOT RUN — executed in the unified verification phase
 * (§28.10) against `.local/test-database.yaml` (skips silently without it).
 *
 * What this proves, at the durable rows:
 * - A run is adoptable exactly when its code and session history are
 *   recoverable from the database alone, per its ORIGINAL publication:
 *   `pending` + dsh + (NULL-sealed or sealed to the scanning process's
 *   active publication), and `running` + dsh + a mapping whose writer lease
 *   is dead or released.
 * - A LIVE mapping lease is somebody's active hold — excluded, and any race
 *   between scan and route collapses into claimQueuedRun's atomic refusal.
 * - Legacy runs, foreign-publication seals, mapping-less advancing runs and
 *   terminal runs are never adopted. The scan itself starts nothing.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  AgentRunService,
  LocalTrustedTarget,
  PgRunStore,
  ScriptedModelAdapter,
  builtinTestCapabilities,
  type ExecutionBinding
} from '@keeco/agent-runtime';
import { scanBridgeRecoverableRuns } from '@keeco/execution-plane';

const configPath = resolve('.local/test-database.yaml');

const PUBLICATION = 'sha256:' + 'a'.repeat(64);
const OTHER_PUBLICATION = 'sha256:' + 'b'.repeat(64);

function makeService(store: PgRunStore, kind: 'harness' | 'legacy'): AgentRunService {
  return new AgentRunService({
    store,
    targets: [
      new LocalTrustedTarget(
        new ScriptedModelAdapter([{ content: 'f01scan-reply', toolCalls: [] }]),
        builtinTestCapabilities()
      )
    ],
    authority: 'f01scan-test',
    scope: { tenantId: 'tenant-f01scan', workspaceId: 'ws-f01scan' },
    workerId: 'w-f01scan',
    leaseTtlMs: 60_000,
    defaultExecutionKind: (_: { binding: ExecutionBinding | null }) => kind
  });
}

/** Insert a mapping row with an explicit lease window (the F02/F03 shape). */
function mappingRow(
  pool: Pool,
  runId: string,
  sessionId: string,
  lease: 'live' | 'dead' | 'released'
): Promise<unknown> {
  const leaseSql =
    lease === 'live'
      ? `now() + interval '30 seconds', NULL`
      : lease === 'dead'
        ? `now() - interval '1 second', NULL`
        : `now() - interval '1 second', now() - interval '1 second'`;
  return pool.query(
    `INSERT INTO agent_session_mappings
       (tenant_id, conversation_id, run_id, runtime_session_id, publication_id, generation_id,
        writer_fence, created_at, updated_at, lease_expires_at, released_at)
     VALUES ('tenant-f01scan', 'conv-f01scan', $1, $2, $3, 'gen-f01scan',
             $4, now(), now(), ${leaseSql})`,
    [runId, sessionId, PUBLICATION, `fence:${lease}:${sessionId}`]
  );
}

describe.skipIf(!existsSync(configPath))('F01.5 startup adoption scan (PostgreSQL)', () => {
  let schema: string;
  let pool: Pool;
  let store: PgRunStore;

  const submit = async (key: string, kind: 'harness' | 'legacy'): Promise<string> => {
    const submitted = await makeService(store, kind).submit({
      prompt: `f01scan ${key}`,
      idempotencyKey: key
    });
    if (submitted.outcome !== 'created') throw new Error(`f01scan: submit ${key} failed`);
    return submitted.run.id;
  };

  const scan = (publication = PUBLICATION, limit?: number) =>
    scanBridgeRecoverableRuns(pool, publication, limit === undefined ? {} : { limit });

  beforeEach(async () => {
    schema = `f01scan_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Integration database is not configured');
    pool = createPool({ ...loaded.database, schema, maxConnections: 3 }, () => undefined);
    await migrateTestSchema(pool, schema);
    store = new PgRunStore(pool);
    // The synthetic seals below must reference real publication rows —
    // migration 0131 put an FK on agent_runs.composition_publication_id, and
    // the publications identity CHECK pins profile.publicationId to the id.
    // Same seeding shape as p08-publication-roles-diagnostics.
    for (const publication of [PUBLICATION, OTHER_PUBLICATION]) {
      await pool.query(
        `INSERT INTO plugin_composition_publications (publication_id, profile)
         VALUES ($1::text, jsonb_build_object('publicationId', $1::text))`,
        [publication]
      );
    }
  });

  afterEach(async () => {
    await dropTestSchema(pool, schema).catch(() => undefined);
    await pool.end().catch(() => undefined);
  });

  it('adopts pending dsh runs of its publication or NULL-sealed; excludes foreign seals and legacy', async () => {
    const nullSealed = await submit('pending-null', 'harness');
    const ownSealed = await submit('pending-own', 'harness');
    await pool.query(`UPDATE agent_runs SET composition_publication_id = $2 WHERE id = $1`, [
      ownSealed,
      PUBLICATION
    ]);
    const foreignSealed = await submit('pending-foreign', 'harness');
    await pool.query(`UPDATE agent_runs SET composition_publication_id = $2 WHERE id = $1`, [
      foreignSealed,
      OTHER_PUBLICATION
    ]);
    const legacyPending = await submit('pending-legacy', 'legacy');
    const ids = (await scan()).map((entry) => entry.runId);
    expect(ids).toContain(nullSealed);
    expect(ids).toContain(ownSealed);
    expect(ids).not.toContain(foreignSealed);
    expect(ids).not.toContain(legacyPending);
    // A foreign seal is adoptable by the process that CAN serve it.
    expect((await scan(OTHER_PUBLICATION)).map((entry) => entry.runId)).toContain(foreignSealed);
  });

  it('adopts running dsh runs only when the mapping lease is dead or released', async () => {
    const liveLease = await submit('running-live', 'harness');
    const deadLease = await submit('running-dead', 'harness');
    const releasedLease = await submit('running-released', 'harness');
    const mappingless = await submit('running-mappingless', 'harness');
    for (const [runId, lease] of [
      [liveLease, 'live'],
      [deadLease, 'dead'],
      [releasedLease, 'released']
    ] as const) {
      await pool.query(`UPDATE agent_runs SET status = 'running' WHERE id = $1`, [runId]);
      await mappingRow(pool, runId, `sess-${runId}`, lease);
    }
    await pool.query(`UPDATE agent_runs SET status = 'running' WHERE id = $1`, [mappingless]);
    const ids = (await scan()).map((entry) => entry.runId);
    // A live lease is somebody's active hold — never adopted.
    expect(ids).not.toContain(liveLease);
    expect(ids).toContain(deadLease);
    expect(ids).toContain(releasedLease);
    // A mapping-less advancing run belongs to the legacy dispatch loop (I-12).
    expect(ids).not.toContain(mappingless);
  });

  it('never adopts terminal runs, and orders by created_at with the limit bound', async () => {
    const failed = await submit('terminal-failed', 'harness');
    const succeeded = await submit('terminal-succeeded', 'harness');
    await pool.query(`UPDATE agent_runs SET status = 'failed' WHERE id = $1`, [failed]);
    await pool.query(`UPDATE agent_runs SET status = 'succeeded' WHERE id = $1`, [succeeded]);
    const oldest = await submit('order-oldest', 'harness');
    const newest = await submit('order-newest', 'harness');
    // Deterministic ordering: backdate the oldest, forward-date the newest.
    await pool.query(
      `UPDATE agent_runs SET created_at = now() - interval '2 hours' WHERE id = $1`,
      [oldest]
    );
    await pool.query(
      `UPDATE agent_runs SET created_at = now() + interval '2 hours' WHERE id = $1`,
      [newest]
    );
    const ids = (await scan()).map((entry) => entry.runId);
    expect(ids).not.toContain(failed);
    expect(ids).not.toContain(succeeded);
    expect(ids.indexOf(oldest)).toBeLessThan(ids.indexOf(newest));
    // The limit bound caps adoption per scan (the default is 100).
    expect((await scan(PUBLICATION, 1)).map((entry) => entry.runId)).toEqual([oldest]);
  });
});
