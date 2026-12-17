/**
 * P09 (dev-plan §P09; K05) verification cases: the runtime identity
 * migration (0154) — physical renames, the execution_kind target value, the
 * cutover gate, unknown-kind isolation, and the old-data decode rules.
 * WRITTEN, NOT RUN — the unified verification phase executes these after the
 * development checklist completes (development never touches a database).
 *
 * - P09.1 (shape): on a schema migrated to head, the physical identity is
 *   the runtime vocabulary — runtime_session_id on the three session tables,
 *   runtime_call_id on agent_call_correlations, no dsh_session_id/
 *   dsh_call_id anywhere, the 0147 reverse-lookup unique index under its
 *   runtime name, the bridge adoption index rebuilt with the 'harness'
 *   predicate, and the versioned keeco.runtime metadata row.
 * - P09.2 (gate): an established schema at 0153 refuses the head migration
 *   without the explicit cutover flag (same rule as the UUID v7 rewrites);
 *   with allowRuntimeIdentityRename it applies and renames. This is the
 *   operation order (stop writers → backup → migrate → new build) made
 *   mechanical.
 * - P09.3 (isolation): a row whose execution_kind is neither NULL, 'legacy'
 *   nor 'harness' — e.g. 'dsh' written by an un-upgraded binary against a
 *   migrated schema, or a future value — is claimable by NEITHER loop: the
 *   legacy SQL exclusion matches 'legacy' exactly (not "not 'harness'"),
 *   the bridge scan matches 'harness' exactly, and the decode surfaces the
 *   value verbatim instead of silently reinterpreting it as legacy.
 * - P09.4 (established semantics): NULL and 'legacy' keep their 0151
 *   meaning — NULL reads as 'legacy' and the legacy loop still claims it.
 * - P09.5 (old-data decode): stored headers decode by their own
 *   formatVersion (SESSION_FORMAT_VERSION passes assertVersion; a newer
 *   version refuses with the direction-aware message); stored events with an
 *   unknown type fail closed unless marked ignorable. The decode depends on
 *   the LOCAL session contract only — no retired module classes — and no
 *   JSON key was renamed (values keep their bytes; only physical columns and
 *   the control vocabulary changed).
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import {
  AgentRunService,
  LocalTrustedTarget,
  PgRunStore,
  ScriptedModelAdapter,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import { scanBridgeRecoverableRuns } from '@keeco/execution-plane';
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  assertVersion,
  sessionFormatVersionRefusal,
  validateStoredEvents
} from '@keeco/harness/runtime/session';
import type { SessionHeader } from '@keeco/harness/runtime/session';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;

interface PoolAndName {
  pool: Pool;
  schema: string;
}

async function freshSchema(options?: {
  throughVersion?: string;
  allowRuntimeIdentityRename?: boolean;
}): Promise<PoolAndName> {
  const loaded = await loadConfig(configPath);
  if (!loaded.database) throw new Error('Integration database is not configured');
  const schema = `p09id_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const pool = createPool({ ...loaded.database, schema, maxConnections: 3 }, () => undefined);
  await migrate(pool, resolve('migrations'), schema, {
    ...(options?.throughVersion ? { throughVersion: options.throughVersion } : {}),
    ...(options?.allowRuntimeIdentityRename ? { allowRuntimeIdentityRename: true } : {})
  });
  return { pool, schema };
}

const dropSchema = async ({ pool, schema }: PoolAndName): Promise<void> => {
  await dropTestSchema(pool, schema).catch(() => undefined);
  await pool.end().catch(() => undefined);
};

const columnsOf = async (pool: Pool, schema: string, table: string): Promise<string[]> => {
  const result = await pool.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2`,
    [schema, table]
  );
  return result.rows.map((row) => row.column_name);
};

describePg('P09.1/P09.2 — runtime identity migration shape and cutover gate', () => {
  let head: PoolAndName;

  beforeAll(async () => {
    head = await freshSchema();
  });

  afterAll(async () => {
    await dropSchema(head);
  });

  it('P09.1: the head schema speaks the runtime vocabulary and records it in versioned metadata', async () => {
    const { pool, schema } = head;
    // The three session tables carry runtime_session_id; no dsh column of
    // the old vocabulary survives anywhere in the schema.
    for (const table of ['agent_session_mappings', 'agent_session_logs', 'agent_session_events']) {
      const columns = await columnsOf(pool, schema, table);
      expect(columns).toContain('runtime_session_id');
      expect(columns).not.toContain('dsh_session_id');
    }
    const correlations = await columnsOf(pool, schema, 'agent_call_correlations');
    expect(correlations).toContain('runtime_call_id');
    expect(correlations).not.toContain('dsh_call_id');
    const legacyColumns = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns
       WHERE table_schema = $1 AND column_name IN ('dsh_session_id', 'dsh_call_id')`,
      [schema]
    );
    expect(legacyColumns.rows).toEqual([]);
    // The 0147 reverse-lookup guarantee keeps its uniqueness under the
    // runtime name (one session belongs to exactly one run).
    const indexes = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = $1 AND tablename = 'agent_session_mappings'`,
      [schema]
    );
    const runtimeSessionIndex = indexes.rows.find(
      (row) => row.indexname === 'agent_session_mappings_runtime_session'
    );
    expect(runtimeSessionIndex).toBeDefined();
    expect(runtimeSessionIndex!.indexdef).toMatch(/UNIQUE/);
    // The bridge adoption index was REBUILT with the 'harness' predicate —
    // the old 'dsh' predicate did not survive the value migration.
    const adoptable = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
       WHERE schemaname = $1 AND indexname = 'agent_runs_bridge_adoptable'`,
      [schema]
    );
    expect(adoptable.rows).toHaveLength(1);
    expect(adoptable.rows[0]!.indexdef).toMatch(/harness/);
    expect(adoptable.rows[0]!.indexdef).not.toMatch(/dsh/);
    // Versioned keeco.runtime metadata records the identity format.
    const metadata = await pool.query<{ value: { identityVersion?: number } }>(
      `SELECT value FROM keeco_metadata WHERE key = 'keeco.runtime'`
    );
    expect(metadata.rows).toHaveLength(1);
    expect(metadata.rows[0]!.value.identityVersion).toBe(1);
  });

  it('P09.2: an established schema refuses the rename without the explicit cutover flag, then applies it', async () => {
    // The pre-0154 state: a schema pinned at 0153 (the safe prefix the CLI
    // offers during a rolling upgrade window).
    const pinned = await freshSchema({ throughVersion: '0153' });
    try {
      const pinnedColumns = await columnsOf(pinned.pool, pinned.schema, 'agent_session_mappings');
      expect(pinnedColumns).toContain('dsh_session_id');
      // The head migration without the flag is blocked — old binaries' SQL
      // depends on the old names, so the rename is a cutover, never an
      // ordinary upgrade step.
      await expect(migrate(pinned.pool, resolve('migrations'), pinned.schema)).rejects.toThrow(
        /identity rename|cutover/i
      );
      // Nothing was applied by the refused attempt.
      const stillPinned = await columnsOf(pinned.pool, pinned.schema, 'agent_session_mappings');
      expect(stillPinned).toContain('dsh_session_id');
      // The explicit cutover flag applies it; the pin then speaks the new
      // vocabulary, and re-running is a no-op (idempotent head).
      const applied = await migrate(pinned.pool, resolve('migrations'), pinned.schema, {
        allowRuntimeIdentityRename: true
      });
      expect(applied).toContain('0154_runtime_identity_renames.sql');
      const renamed = await columnsOf(pinned.pool, pinned.schema, 'agent_session_mappings');
      expect(renamed).toContain('runtime_session_id');
      expect(renamed).not.toContain('dsh_session_id');
      // A repeated run reports problems by rejecting; it returns nothing.
      await expect(migrateTestSchema(pinned.pool, pinned.schema)).resolves.toBeUndefined();
    } finally {
      await dropSchema(pinned);
    }
  });
});

describePg(
  'P09.3/P09.4 — unknown execution_kind isolation and established NULL/legacy semantics',
  () => {
    let pool: Pool;
    let schema: string;
    let store: PgRunStore;

    beforeAll(async () => {
      const created = await freshSchema();
      pool = created.pool;
      schema = created.schema;
      store = new PgRunStore(pool);
    });

    afterAll(async () => {
      await dropSchema({ pool, schema });
    });

    const submitRun = async (
      key: string,
      kind: 'harness' | 'legacy' = 'legacy'
    ): Promise<string> => {
      const service = new AgentRunService({
        store,
        targets: [
          new LocalTrustedTarget(
            new ScriptedModelAdapter([{ content: 'p09-reply', toolCalls: [] }]),
            builtinTestCapabilities()
          )
        ],
        authority: 'p09-test',
        scope: { tenantId: 'tenant-p09', workspaceId: 'ws-p09' },
        workerId: 'w-p09',
        leaseTtlMs: 60_000,
        ...(kind === 'harness' ? { defaultExecutionKind: () => 'harness' as const } : {})
      });
      const submitted = await service.submit({ prompt: `p09 ${key}`, idempotencyKey: key });
      if (submitted.outcome !== 'created') throw new Error('p09: submit failed');
      return submitted.run.id;
    };

    it("P09.3: an un-upgraded writer's dsh row (or any unknown kind) is claimed by no loop and decoded verbatim", async () => {
      // Three pending runs; two get hand-sealed kinds an un-upgraded or future
      // binary would write. initializeRun already ran for all three (legacy
      // submissions), so the outbox rows exist — the question is only who may
      // claim them.
      const plainId = await submitRun('p09-plain');
      const staleDshId = await submitRun('p09-stale-dsh');
      const futureId = await submitRun('p09-future');
      // A real harness-sealed submission: stays pending for the bridge's atomic
      // claim (the value the current code writes).
      const harnessId = await submitRun('p09-harness', 'harness');
      await pool.query(`UPDATE agent_runs SET execution_kind = 'dsh' WHERE id = $1`, [staleDshId]);
      await pool.query(`UPDATE agent_runs SET execution_kind = 'future-kind' WHERE id = $1`, [
        futureId
      ]);

      // Decode is verbatim: unknown values never masquerade as legacy.
      expect((await store.getRun(staleDshId))?.executionKind).toBe('dsh');
      expect((await store.getRun(futureId))?.executionKind).toBe('future-kind');
      expect((await store.getRun(harnessId))?.executionKind).toBe('harness');

      // The legacy loop's restart scan sees ONLY the legacy row.
      const active = await store.listActiveRunIds(100);
      expect(active).toContain(plainId);
      expect(active).not.toContain(staleDshId);
      expect(active).not.toContain(futureId);
      expect(active).not.toContain(harnessId);

      // The legacy loop's dispatch claim never pulls the unknown rows even
      // though their outbox rows exist and are claimable in every other way —
      // drain every claimable row and check the collected set.
      const claimedRunIds: string[] = [];
      for (;;) {
        const claim = await store.claimDispatch({
          workerId: 'w-p09-claim',
          leaseTtlMs: 60_000,
          now: new Date()
        });
        if (!claim) break;
        claimedRunIds.push(claim.run.id);
        await store
          .applyReceipt({
            attemptId: claim.attempt.id,
            receipt: {
              attemptId: claim.attempt.id,
              leaseGeneration: claim.attempt.generation,
              outcome: 'succeeded',
              output: { drained: 'p09' }
            },
            now: new Date()
          })
          .catch(() => undefined);
      }
      expect(claimedRunIds).toContain(plainId);
      expect(claimedRunIds).not.toContain(staleDshId);
      expect(claimedRunIds).not.toContain(futureId);
      expect(claimedRunIds).not.toContain(harnessId);

      // The bridge adoption scan picks ONLY the 'harness' row — the stale 'dsh'
      // row is stranded (isolated) until an operator resolves it, which is the
      // fail-closed answer to a mixed-version writer.
      const recoverable = await scanBridgeRecoverableRuns(pool, 'sha256:' + 'a'.repeat(64));
      const recoverableIds = recoverable.map((row) => row.runId);
      expect(recoverableIds).toContain(harnessId);
      expect(recoverableIds).not.toContain(staleDshId);
      expect(recoverableIds).not.toContain(futureId);
      expect(recoverableIds).not.toContain(plainId);
    });

    it('P09.4: NULL keeps the 0151 meaning — it reads as legacy and the legacy loop claims it', async () => {
      const nullId = await submitRun('p09-null');
      await pool.query(`UPDATE agent_runs SET execution_kind = NULL WHERE id = $1`, [nullId]);
      expect((await store.getRun(nullId))?.executionKind).toBe('legacy');
      const active = await store.listActiveRunIds(100);
      expect(active).toContain(nullId);
      const claim = await store.claimDispatch({
        workerId: 'w-p09-null',
        leaseTtlMs: 60_000,
        now: new Date()
      });
      expect(claim?.run.id).toBe(nullId);
    });
  }
);

describe('P09.5 — old-data decode rules (local contract only, no retired classes)', () => {
  it('a stored header decodes by its own formatVersion; a newer version refuses with the direction-aware message', () => {
    const id = SessionId('p09-decode');
    // The version every stored log carries today decodes cleanly.
    expect(() => assertVersion({ id, version: SESSION_FORMAT_VERSION })).not.toThrow();
    // A NEWER stored version (written by a future harness) refuses — the
    // local decode never guesses at an unknown format.
    const future = SESSION_FORMAT_VERSION + 1;
    try {
      assertVersion({ id, version: future });
      throw new Error('p09: future format version must refuse');
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain(sessionFormatVersionRefusal(id, future));
    }
  });

  it('stored events with an unknown type fail closed unless explicitly ignorable', () => {
    const meta: SessionHeader = {
      id: SessionId('p09-events'),
      version: SESSION_FORMAT_VERSION,
      createdAt: Date.parse('2026-09-28T00:00:00Z'),
      isSeeded: false
    };
    // An event type this harness does not know refuses the whole log —
    // controlled decode, never a silent reinterpretation.
    expect(() =>
      validateStoredEvents(meta, [
        { type: 'some-future-event', seq: 0, at: '2026-09-28T00:00:00.000Z' } as never
      ])
    ).toThrow(/unknown to this harness/);
    // ignorable: true is the only escape hatch, and it keeps the event
    // skipped-but-visible instead of interpreted.
    expect(() =>
      validateStoredEvents(meta, [
        {
          type: 'some-future-event',
          seq: 0,
          at: '2026-09-28T00:00:00.000Z',
          ignorable: true
        } as never
      ])
    ).not.toThrow();
  });
});
