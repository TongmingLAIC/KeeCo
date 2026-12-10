import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
/**
 * R05 management lifecycle closure over migration 0148: intent-digest
 * bound idempotency, heartbeat liveness, adoption CAS, fenced settlement,
 * and liveness-aware recovery classification. WRITTEN, NOT RUN — the
 * unified verification phase executes these against a throwaway schema.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { Pool } from 'pg';
import { createPool, postgresEngine } from '@keeco/storage';
import { LifecycleCoordinator, managementIntentDigest } from '@keeco/harness';
import { HarnessInstallationService, SqlControlGate } from '@keeco/plugin-platform';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function freshSchema(): Promise<Pool> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `mgmt_closure_${randomBytes(8).toString('hex')}`;
  const database = { ...config.database, schema };
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrateTestSchema(pool, schema);
  return pool;
}

/** A package + installation row at control_version 1; returns its id. */
async function seedInstallation(pool: Pool, id: string): Promise<string> {
  await pool.query(
    `INSERT INTO plugin_packages (id, tenant_id, source_namespace, package_key, version, digest, kind, trust)
     VALUES ($1, 't', 'keeco', $2, '1.0.0', 'sha256:${'a'.repeat(64)}', 'tool', 'trusted')`,
    [`${id}-pkg`, id]
  );
  await pool.query(
    `INSERT INTO plugin_installations
       (id, tenant_id, package_id, scope_kind, scope_id, desired_state, observed_state, control_version, idempotency_key)
     VALUES ($1, 't', $2, 'tenant', 't', 'disabled', 'installed_disabled', 1, $3)`,
    [id, `${id}-pkg`, `${id}-install-key`]
  );
  return id;
}

async function beginOp(
  pool: Pool,
  fence: string,
  input: { operationId: string; installationId: string; digest?: string; key?: string }
): Promise<{ controlVersion: number }> {
  const gate = new SqlControlGate({
    engine: postgresEngine(pool, { detached: true }),
    ownerId: fence,
    fence,
    actor: fence
  });
  return gate.begin({
    installationId: input.installationId,
    operationId: input.operationId,
    kind: 'enable',
    expectedControlVersion: 1,
    idempotencyKey: input.key ?? `${input.operationId}-key`,
    intentDigest: input.digest ?? 'intent-a'
  });
}

async function settleApplied(pool: Pool, fence: string, operationId: string): Promise<unknown> {
  const gate = new SqlControlGate({
    engine: postgresEngine(pool, { detached: true }),
    ownerId: fence,
    fence,
    actor: fence
  });
  return gate.commit(operationId, {
    kind: 'applied',
    operationId,
    effectiveVersion: 'x',
    effectivePublicationId: 'x'
  });
}

describePg('R05.1 — the idempotency key binds the full intent', () => {
  it('an identical retry replays; a different digest under the same key refuses', async () => {
    const pool = await freshSchema();
    const installationId = await seedInstallation(pool, 'r05-digest');
    const begin = await beginOp(pool, 'fence-a', {
      operationId: 'op-digest',
      installationId,
      digest: 'intent-a'
    });
    expect(begin.controlVersion).toBe(2);
    await settleApplied(pool, 'fence-a', 'op-digest');
    // Identical intent (same digest) replays the settled outcome. An
    // identical retry presents the SAME idempotency key — the key is the
    // operation's durable identity, not the operationId it happened to
    // suggest.
    const replay = await beginOp(pool, 'fence-a', {
      operationId: 'op-digest-retry',
      installationId,
      digest: 'intent-a',
      key: 'op-digest-key'
    });
    expect(replay).toMatchObject({ replayed: { kind: 'applied' } });
    // Same key, different content — a different intent wearing a taken key.
    await expect(
      beginOp(pool, 'fence-a', {
        operationId: 'op-digest-other',
        installationId,
        digest: 'intent-b',
        key: 'op-digest-key'
      })
    ).rejects.toThrow(/digest mismatch/);
  });

  it('a fresh fence cannot continue a foreign unsettled operation', async () => {
    const pool = await freshSchema();
    const installationId = await seedInstallation(pool, 'r05-fence');
    await beginOp(pool, 'fence-a', { operationId: 'op-fence', installationId });
    // A restarted process (new fence) replaying the same key and digest is
    // refused: recovery must adopt the row first, never resume it directly.
    await expect(
      beginOp(pool, 'fence-b', {
        operationId: 'op-fence-retry',
        installationId,
        digest: 'intent-a',
        key: 'op-fence-key'
      })
    ).rejects.toThrow(/owned by fence fence-a/);
    // The original owner still can — continuing under the original
    // reservation (and its idempotency key).
    const resumed = await beginOp(pool, 'fence-a', {
      operationId: 'op-fence-again',
      installationId,
      digest: 'intent-a',
      key: 'op-fence-key'
    });
    expect(resumed.controlVersion).toBe(2);
  });

  it('the coordinator digest covers the sealed configuration asset', () => {
    const base = {
      installationId: 'i',
      kind: 'enable' as const,
      expectedControlVersion: 3,
      idempotencyKey: 'k'
    };
    expect(managementIntentDigest(base)).toBe(managementIntentDigest({ ...base }));
    expect(managementIntentDigest(base)).not.toBe(
      managementIntentDigest({ ...base, configurationAssetHash: 'other-asset' })
    );
    expect(managementIntentDigest(base)).not.toBe(
      managementIntentDigest({ ...base, expectedControlVersion: 4 })
    );
  });
});

describePg('R05.2 — heartbeat liveness and the adoption CAS', () => {
  it('progress refreshes the heartbeat; a fresh row is not claimable', async () => {
    const pool = await freshSchema();
    const installationId = await seedInstallation(pool, 'r05-live');
    await beginOp(pool, 'fence-a', { operationId: 'op-live', installationId });
    const owner = new SqlControlGate({
      engine: postgresEngine(pool, { detached: true }),
      ownerId: 'a',
      fence: 'fence-a',
      actor: 'a'
    });
    await owner.progress('op-live', 'prepare', [{ key: 'generation:g1' }]);
    const heartbeat = await pool.query<{ last_progress_at: Date }>(
      'SELECT last_progress_at FROM plugin_management_operations WHERE operation_id = $1',
      ['op-live']
    );
    expect(Date.now() - heartbeat.rows[0]!.last_progress_at.getTime()).toBeLessThan(5_000);
    // Fresh heartbeat: another process's claim attempt loses the CAS.
    const claimant = new SqlControlGate({
      engine: postgresEngine(pool, { detached: true }),
      ownerId: 'b',
      fence: 'fence-b',
      actor: 'b'
    });
    await expect(claimant.adoptStale('op-live', { claimAfterMs: 60_000 })).resolves.toBe(false);
  });

  it('a stale heartbeat is adoptable; the old fence can no longer advance it', async () => {
    const pool = await freshSchema();
    const installationId = await seedInstallation(pool, 'r05-adopt');
    await beginOp(pool, 'fence-a', { operationId: 'op-adopt', installationId });
    const owner = new SqlControlGate({
      engine: postgresEngine(pool, { detached: true }),
      ownerId: 'a',
      fence: 'fence-a',
      actor: 'a'
    });
    await owner.progress('op-adopt', 'prepare', [{ key: 'generation:g2' }]);
    // Force the heartbeat past the claim window (simulates a crashed holder).
    await pool.query(
      `UPDATE plugin_management_operations SET last_progress_at = now() - interval '10 minutes'
       WHERE operation_id = $1`,
      ['op-adopt']
    );
    const claimant = new SqlControlGate({
      engine: postgresEngine(pool, { detached: true }),
      ownerId: 'b',
      fence: 'fence-b',
      actor: 'b'
    });
    await expect(claimant.adoptStale('op-adopt', { claimAfterMs: 60_000 })).resolves.toBe(true);
    const row = await pool.query<{ owner_fence: string; adopted: boolean }>(
      'SELECT owner_fence, adopted FROM plugin_management_operations WHERE operation_id = $1',
      ['op-adopt']
    );
    expect(row.rows[0]).toMatchObject({ owner_fence: 'fence-b', adopted: true });
    // The dispossessed holder can neither advance nor steal it back.
    await expect(owner.progress('op-adopt', 'commit')).rejects.toThrow(/not live under this fence/);
    await expect(owner.adoptStale('op-adopt', { claimAfterMs: 0 })).resolves.toBe(false);
  });
});

describePg('R05.3 — fenced settlement with the version CAS', () => {
  it('an applied outcome is refused when the live control version moved', async () => {
    const pool = await freshSchema();
    const installationId = await seedInstallation(pool, 'r05-commit');
    await beginOp(pool, 'fence-a', { operationId: 'op-commit', installationId });
    // Another management action advanced the installation past this
    // operation's start version while the body was running.
    await pool.query('UPDATE plugin_installations SET control_version = 9 WHERE id = $1', [
      installationId
    ]);
    await expect(settleApplied(pool, 'fence-a', 'op-commit')).rejects.toThrow(
      /control version moved/
    );
    const unsettled = await pool.query<{ settled_at: Date | null }>(
      'SELECT settled_at FROM plugin_management_operations WHERE operation_id = $1',
      ['op-commit']
    );
    expect(unsettled.rows[0]!.settled_at).toBeNull();
    // A failure outcome settles under ownership even with the version moved —
    // failed intents never stay unsettled forever.
    const gate = new SqlControlGate({
      engine: postgresEngine(pool, { detached: true }),
      ownerId: 'a',
      fence: 'fence-a',
      actor: 'a'
    });
    await gate.commit('op-commit', {
      kind: 'failed',
      operationId: 'op-commit',
      fact: {
        code: 'dependency-missing',
        phase: 'prepare',
        operationId: 'op-commit',
        reason: 'test',
        retryable: false
      }
    });
    const settled = await pool.query<{ result_kind: string }>(
      'SELECT result_kind FROM plugin_management_operations WHERE operation_id = $1',
      ['op-commit']
    );
    expect(settled.rows[0]!.result_kind).toBe('failed');
  });

  it('a foreign fence cannot settle; assertCurrent reads the durable version', async () => {
    const pool = await freshSchema();
    const installationId = await seedInstallation(pool, 'r05-foreign');
    await beginOp(pool, 'fence-a', { operationId: 'op-foreign', installationId });
    await expect(settleApplied(pool, 'fence-b', 'op-foreign')).rejects.toThrow(
      /not live under this fence/
    );
    const gate = new SqlControlGate({
      engine: postgresEngine(pool, { detached: true }),
      ownerId: 'a',
      fence: 'fence-a',
      actor: 'a'
    });
    await expect(gate.assertCurrent(installationId, 2)).resolves.toBeUndefined();
    await expect(gate.assertCurrent(installationId, 1)).rejects.toThrow(/expected 1/);
  });
});

describePg('R05.4 — liveness-aware recovery', () => {
  it('reconcile classifies fresh foreign rows live-elsewhere and stale ones claimable', async () => {
    const pool = await freshSchema();
    const live = await seedInstallation(pool, 'r05-rec-live');
    const dead = await seedInstallation(pool, 'r05-rec-dead');
    await beginOp(pool, 'fence-a', { operationId: 'op-rec-live', installationId: live });
    await beginOp(pool, 'fence-a', { operationId: 'op-rec-dead', installationId: dead });
    await pool.query(
      `UPDATE plugin_management_operations SET last_progress_at = now() - interval '10 minutes'
       WHERE operation_id = $1`,
      ['op-rec-dead']
    );
    const gate = new SqlControlGate({
      engine: postgresEngine(pool, { detached: true }),
      ownerId: 'b',
      fence: 'fence-b',
      actor: 'b'
    });
    const plan = await new LifecycleCoordinator(gate).reconcile({
      current: 'fence-b',
      claimAfterMs: 60_000,
      adopt: () => {}
    });
    const byId = new Map(plan.map((action) => [action.operation.operationId, action.action]));
    expect(byId.get('op-rec-live')).toBe('live-elsewhere');
    expect(byId.get('op-rec-dead')).toBe('release-then-resume');
  });

  it('recoverUnsettledOperations adopts stale rows, records cleanup, and leaves live ones alone', async () => {
    const pool = await freshSchema();
    const dead = await seedInstallation(pool, 'r05-svc-dead');
    const live = await seedInstallation(pool, 'r05-svc-live');
    await beginOp(pool, 'fence-a', { operationId: 'op-svc-dead', installationId: dead });
    await beginOp(pool, 'fence-a', { operationId: 'op-svc-live', installationId: live });
    await pool.query(
      `INSERT INTO plugin_operation_resources (operation_id, resource_key)
       VALUES ('op-svc-dead', 'generation:g-dead')`
    );
    await pool.query(
      `UPDATE plugin_management_operations SET last_progress_at = now() - interval '10 minutes'
       WHERE operation_id = 'op-svc-dead'`
    );
    const service = new HarnessInstallationService(
      {
        pool,
        store: null as never,
        packageStore: null as never,
        bootstrap: {
          ownerId: 'svc',
          activeGeneration: undefined,
          mount: async () => {
            throw new Error('mount is not part of recovery');
          },
          releaseInstallation: async () => null,
          acquire: async () => {
            throw new Error('acquire is not part of recovery');
          }
        } as never,
        ownerId: 'svc',
        fence: 'svc-fence',
        actor: 'svc',
        role: 'api'
      },
      'release'
    );
    const results = await service.recoverUnsettledOperations();
    const byId = new Map(results.map((item) => [item.operationId, item.action]));
    expect(byId.get('op-svc-dead')).toBe('reclaimed');
    expect(byId.get('op-svc-live')).toBe('live-elsewhere');
    const settled = await pool.query<{ result_kind: string; reason: string }>(
      `SELECT result_kind, outcome->'fact'->>'reason' AS reason
       FROM plugin_management_operations WHERE operation_id = 'op-svc-dead'`
    );
    expect(settled.rows[0]!.result_kind).toBe('failed');
    expect(settled.rows[0]!.reason).toMatch(/re-submit the intent/);
    const tasks = await pool.query<{ resource_key: string }>(
      `SELECT resource_key FROM plugin_cleanup_tasks WHERE resource_key = 'generation:g-dead'`
    );
    expect(tasks.rows).toHaveLength(1);
    const stillLive = await pool.query<{ settled_at: Date | null }>(
      'SELECT settled_at FROM plugin_management_operations WHERE operation_id = $1',
      ['op-svc-live']
    );
    expect(stillLive.rows[0]!.settled_at).toBeNull();
  });
});
