/**
 * F01.5 adoption round on REAL PostgreSQL, at the ledger rows: a run whose
 * stored session log this build cannot read ends at its row with the reason
 * (`recovery_unavailable`) and leaves the next scan, while the run behind it
 * in the same round is adopted. Skips without `.local/test-database.yaml`.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import { Context } from '@keeco/cordis';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import {
  AgentRunService,
  LocalTrustedTarget,
  PgRunStore,
  ScriptedModelAdapter,
  builtinTestCapabilities,
  type ExecutionBinding
} from '@keeco/agent-runtime';
import {
  createSessionPersistencePlugin,
  PgRunLedgerPort,
  SqlSessionPersistence
} from '@keeco/plugin-platform';
import { ModuleResolver } from '@keeco/harness';
import {
  SESSION_FORMAT_VERSION,
  SessionId,
  type SessionEvent
} from '@keeco/harness/runtime/session';
import {
  AgentRunBridge,
  HarnessBootstrap,
  adoptBridgeRecoverableRuns,
  scanBridgeRecoverableRuns,
  type BridgeRecoverableRun
} from '@keeco/execution-plane';
import { dropTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const TENANT = 'tenant-f01pg';
const PUBLICATION = 'sha256:' + 'a'.repeat(64);
const AGENT_OPTIONS = { provider: 'governed', model: 'f01pg-model' };

describe.skipIf(!existsSync(configPath))('F01.5 adoption round (PostgreSQL)', () => {
  let pool: Pool;
  let schema: string;
  let store: PgRunStore;
  let ledger: PgRunLedgerPort;
  let bootstrap: HarnessBootstrap;
  let publicationGenerationId: string;

  /** A dsh-sealing service: submissions stay pending for the bridge to claim. */
  const submit = async (key: string): Promise<string> => {
    const submitted = await new AgentRunService({
      store,
      targets: [
        new LocalTrustedTarget(
          new ScriptedModelAdapter([{ content: 'f01pg-reply', toolCalls: [] }]),
          builtinTestCapabilities()
        )
      ],
      authority: 'f01pg-test',
      scope: { tenantId: TENANT, workspaceId: 'ws-f01pg' },
      workerId: 'w-f01pg',
      leaseTtlMs: 60_000,
      defaultExecutionKind: (_: { binding: ExecutionBinding | null }) => 'harness'
    }).submit({ prompt: `f01pg ${key}`, idempotencyKey: `f01pg-${key}` });
    if (submitted.outcome !== 'created') throw new Error(`f01pg: submit ${key} failed`);
    return submitted.run.id;
  };

  const ownershipFor = (entry: BridgeRecoverableRun) => ({
    tenantId: entry.tenantId,
    conversationId: `api:${entry.runId}`,
    runId: entry.runId,
    runtimeSessionId: `api-${entry.runId}`,
    publicationId: PUBLICATION,
    generationId: publicationGenerationId,
    createdAt: new Date().toISOString()
  });

  beforeAll(async () => {
    const loaded = await loadConfig(configPath);
    if (!loaded.database) throw new Error('Integration database is not configured');
    schema = `f01pg_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
    pool = createPool({ ...loaded.database, schema, maxConnections: 3 }, () => undefined);
    await migrate(pool, resolve('migrations'), schema);
    store = new PgRunStore(pool);
    ledger = new PgRunLedgerPort(pool, { leaseMs: 30_000 });
    bootstrap = new HarnessBootstrap({
      role: 'api',
      ownerId: 'f01pg-owner',
      sessionPersistence: createSessionPersistencePlugin({
        engine: postgresEngine(pool, { detached: true }),
        ownership: 'mapping-lease'
      })
    });
    publicationGenerationId = (
      await bootstrap.mount({
        role: 'api',
        ownerId: 'f01pg-owner',
        publicationId: PUBLICATION,
        entries: [],
        moduleResolver: new ModuleResolver({ mode: 'release' })
      })
    ).id;
  });

  afterAll(async () => {
    await bootstrap?.close();
    if (pool) {
      await dropTestSchema(pool, schema).catch(() => undefined);
      await pool.end().catch(() => undefined);
    }
  });

  it('ends a run whose stored session log cannot be read at its row, and still adopts the run behind it', async () => {
    const doomed = { runId: await submit('doomed'), tenantId: TENANT };
    const healthy = { runId: await submit('healthy'), tenantId: TENANT };
    // A previous holder claimed the older run and its session log was written
    // by a harness this build does not know; then the holder stopped.
    const ownership = ownershipFor(doomed);
    const claim = await ledger.claimQueuedRun(ownership, { leaseMs: 30_000 });
    if (!claim.claimed) throw new Error('f01pg: the previous holder could not claim its run');
    const writer = new Context();
    const backend = new SqlSessionPersistence(writer, {
      engine: postgresEngine(pool, { detached: true }),
      ownership: 'mapping-lease'
    });
    const handle = await backend.create({
      version: SESSION_FORMAT_VERSION,
      id: SessionId(ownership.runtimeSessionId),
      createdAt: Date.now(),
      isSeeded: false
    });
    await handle.append([
      { type: 'future/event', seq: 0, time: Date.now(), data: {} } as unknown as SessionEvent
    ]);
    await handle.close();
    await ledger.releaseWriter({
      runId: doomed.runId,
      runtimeSessionId: ownership.runtimeSessionId,
      writerFence: claim.fence
    });
    // The scan's fixed order puts the older run first.
    await pool.query(
      "UPDATE agent_runs SET created_at = created_at - interval '1 hour' WHERE id = $1",
      [doomed.runId]
    );
    expect(await scanBridgeRecoverableRuns(pool, PUBLICATION)).toEqual([doomed, healthy]);

    const next = new AgentRunBridge(bootstrap.activeGeneration!, ledger);
    const adopted: string[] = [];
    const onFailed = vi.fn();
    try {
      await adoptBridgeRecoverableRuns({
        scan: () => scanBridgeRecoverableRuns(pool, PUBLICATION),
        route: async (entry) => {
          const run = await next.start({
            ownership: ownershipFor(entry),
            agentOptions: AGENT_OPTIONS,
            resume: false
          });
          adopted.push(run.ownership.runId);
          await run.dispose();
        },
        onFailed
      });

      // The older run ended at its row with the reason…
      expect(onFailed).toHaveBeenCalledTimes(1);
      expect(onFailed.mock.calls[0]?.[0]).toEqual(doomed);
      const failed = await store.getRun(doomed.runId);
      expect(failed?.status).toBe('failed');
      expect(failed?.failure?.code).toBe('recovery_unavailable');
      expect(failed?.failure?.message).toContain(
        `session "${ownership.runtimeSessionId}" contains event type "future/event" (seq 0) unknown to this harness`
      );
      // …which cost the run behind it nothing.
      expect(adopted).toEqual([healthy.runId]);
      expect((await store.getRun(healthy.runId))?.status).toBe('running');
      // The ended run left the scan for good; the adopted one is listed again
      // only because its holder released it above.
      expect(await scanBridgeRecoverableRuns(pool, PUBLICATION)).toEqual([healthy]);
    } finally {
      await next.dispose();
      await writer.fiber.dispose();
    }
  }, 60_000);
});
