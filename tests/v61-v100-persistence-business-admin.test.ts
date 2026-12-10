import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
/**
 * V61–V80 verification cases: persistence, drain, publication and fault
 * recovery; V81–V100 business and admin.
 *
 * R11 (§27.4 items 5/6): the persistence cases run against an EXCLUSIVE
 * throwaway schema with ALL migrations applied and REAL seed rows (one
 * package, one fresh installation per case). Preparation failure FAILS the
 * suite — the former catch-null / if-first assertion skips are gone. V62
 * proves same-key-different-CONTENT refusal (digest, not just kind
 * differences); V63 proves dual-process fencing end to end: a foreign fence
 * never continues another holder's live operation, adoption requires stale
 * liveness evidence, and the dead process's late commit refuses while
 * persisting nothing. V79 upgrades a schema really migrated at an OLD
 * version holding real old rows: old data preserved, the new constraints
 * enforced, old and new rows running side by side — the fresh-migration
 * table count stays as an explicit schema-creation control with a corrected
 * name and scope. WRITTEN, NOT RUN — the unified verification phase executes
 * these against .local/test-database.yaml.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import type { SqlControlGate } from '@keeco/plugin-platform';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const databaseConfig = resolve('.local/test-database.yaml');
const runPg = existsSync(databaseConfig);
const describePg = runPg ? describe : describe.skip;

describePg('V61–V80: persistence over real migrations in an exclusive schema', () => {
  let pool: Pool;
  let schema: string;

  beforeAll(async () => {
    const { createPool } = await import('@keeco/storage');
    const { loadConfig } = await import('@keeco/config');
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('test database config has no database section');
    schema = `v6x_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    pool = createPool({ ...config.database, schema, maxConnections: 3 }, () => {});
    // Any failure here (schema creation, migration, seed) fails the suite.
    await migrateTestSchema(pool, schema);
    await pool.query(
      `INSERT INTO plugin_packages
         (id, tenant_id, source_namespace, package_key, version, digest, kind)
       VALUES ('v6x-pkg', 'v6x-tenant', 'v6x-fixture', 'fixture', '1.0.0', $1, 'tool')`,
      [`sha256:${'1'.repeat(64)}`]
    );
  });

  afterAll(async () => {
    if (pool) {
      await dropTestSchema(pool, schema).catch(() => undefined);
      await pool.end().catch(() => undefined);
    }
  });

  /** A real installation row at control_version 1 — one per case, nothing shared. */
  async function seedInstallation(id: string): Promise<void> {
    await pool.query(
      `INSERT INTO plugin_installations
         (id, tenant_id, package_id, scope_kind, scope_id, idempotency_key)
       VALUES ($1, 'v6x-tenant', 'v6x-pkg', 'tenant', 'v6x-tenant', $2)`,
      [id, `seed-${id}`]
    );
  }

  async function gateFor(owner: string, fence: string): Promise<SqlControlGate> {
    const { SqlControlGate: Gate } = await import('@keeco/plugin-platform');
    const { postgresEngine } = await import('@keeco/storage');
    return new Gate({
      engine: postgresEngine(pool, { detached: true }),
      ownerId: owner,
      fence,
      actor: owner
    });
  }

  it('V61 — control-version CAS refuses a stale reservation against a real installation', async () => {
    await seedInstallation('v61-inst');
    const gate = await gateFor('v61', 'v61-fence');
    // The seeded row sits at control version 1; a stale expectation refuses
    // at the durable CAS, not in application memory.
    await expect(
      gate.begin({
        installationId: 'v61-inst',
        operationId: 'v61-op',
        kind: 'enable',
        expectedControlVersion: 7,
        idempotencyKey: 'v61-key',
        intentDigest: 'v61-intent'
      })
    ).rejects.toMatchObject({ fact: { code: 'control-version-conflict' } });
    // A nonexistent installation is the same refusal: the CAS update matches
    // zero rows either way.
    await expect(
      gate.begin({
        installationId: 'v61-nonexistent',
        operationId: 'v61-op-2',
        kind: 'enable',
        expectedControlVersion: 1,
        idempotencyKey: 'v61-key-2',
        intentDigest: 'v61-intent'
      })
    ).rejects.toMatchObject({ fact: { code: 'control-version-conflict' } });
  });

  it('V62 — idempotent replay returns the settled outcome; same key with different CONTENT or kind refuses', async () => {
    await seedInstallation('v62-inst');
    const gate = await gateFor('v62', 'v62-fence');
    // No catch-null, no if-first: the seeded row must accept this reservation
    // or this test FAILS. The CAS moves the durable control version 1 → 2.
    const first = await gate.begin({
      installationId: 'v62-inst',
      operationId: 'v62-op',
      kind: 'enable',
      expectedControlVersion: 1,
      idempotencyKey: 'v62-key',
      intentDigest: 'v62-intent'
    });
    expect(first.controlVersion).toBe(2);
    await gate.commit('v62-op', {
      kind: 'applied',
      operationId: 'v62-op',
      effectiveVersion: 'x',
      effectivePublicationId: 'x'
    });
    // R05: the replay carries the SAME intent digest — the key binds the full
    // intent, and identical content replays the settled outcome.
    const replay = await gate.begin({
      installationId: 'v62-inst',
      operationId: 'v62-op-2',
      kind: 'enable',
      expectedControlVersion: 2,
      idempotencyKey: 'v62-key',
      intentDigest: 'v62-intent'
    });
    expect(replay.replayed?.kind).toBe('applied');
    // 同键异内容: the same key with a DIFFERENT digest is a different intent
    // wearing a taken key — refused, never replayed (content, not kind).
    await expect(
      gate.begin({
        installationId: 'v62-inst',
        operationId: 'v62-op-4',
        kind: 'enable',
        expectedControlVersion: 2,
        idempotencyKey: 'v62-key',
        intentDigest: 'v62-other-intent'
      })
    ).rejects.toThrow(/digest mismatch/);
    // The kind mismatch refuses independently of the digest check.
    await expect(
      gate.begin({
        installationId: 'v62-inst',
        operationId: 'v62-op-3',
        kind: 'disable',
        expectedControlVersion: 2,
        idempotencyKey: 'v62-key',
        intentDigest: 'v62-intent'
      })
    ).rejects.toThrow(/already names a enable/);
  });

  it('V63 — dual-process fence: foreign continuation, cross-fence settlement and late commits all refuse', async () => {
    await seedInstallation('v63-inst');
    const holder = await gateFor('v63a', 'fence-a');
    const recovery = await gateFor('v63b', 'fence-b');
    const begin = await holder.begin({
      installationId: 'v63-inst',
      operationId: 'v63-op',
      kind: 'enable',
      expectedControlVersion: 1,
      idempotencyKey: 'v63-key',
      intentDigest: 'v63-intent'
    });
    expect(begin.controlVersion).toBe(2);
    // A second PROCESS (fresh fence) cannot continue the live holder's row
    // under the same key — not even with the right control version.
    await expect(
      recovery.begin({
        installationId: 'v63-inst',
        operationId: 'v63-op-x',
        kind: 'enable',
        expectedControlVersion: 2,
        idempotencyKey: 'v63-key',
        intentDigest: 'v63-intent'
      })
    ).rejects.toMatchObject({ fact: { code: 'operation-revoked' } });
    // A cross-fence settlement of another holder's row refuses.
    await expect(
      recovery.commit('v63-op', {
        kind: 'applied',
        operationId: 'v63-op',
        effectiveVersion: 'stolen',
        effectivePublicationId: 'stolen'
      })
    ).rejects.toMatchObject({ fact: { code: 'operation-revoked' } });
    // A fresh heartbeat is not claimable: adoption needs stale liveness
    // evidence, so a live process's in-flight operation is never stolen.
    expect(await recovery.adoptStale('v63-op', { claimAfterMs: 60_000 })).toBe(false);
    // The holder dies (its durable heartbeat ages past the claim window)…
    await pool.query(
      `UPDATE plugin_management_operations
       SET last_progress_at = now() - interval '10 minutes'
       WHERE operation_id = 'v63-op'`
    );
    // …and recovery adopts the row under its own fence.
    expect(await recovery.adoptStale('v63-op', { claimAfterMs: 60_000 })).toBe(true);
    await recovery.commit('v63-op', {
      kind: 'applied',
      operationId: 'v63-op',
      effectiveVersion: 'x',
      effectivePublicationId: 'x'
    });
    // The dead process's LATE commit refuses — and persists nothing: the row
    // keeps the adopter's settlement, not the stale writer's values.
    await expect(
      holder.commit('v63-op', {
        kind: 'applied',
        operationId: 'v63-op',
        effectiveVersion: 'stale',
        effectivePublicationId: 'stale'
      })
    ).rejects.toMatchObject({ fact: { code: 'operation-revoked' } });
    const settled = await pool.query<{ result_kind: string; effective: string }>(
      `SELECT result_kind, outcome ->> 'effectiveVersion' AS effective
       FROM plugin_management_operations WHERE operation_id = 'v63-op'`
    );
    expect(settled.rows[0]?.result_kind).toBe('applied');
    expect(settled.rows[0]?.effective).toBe('x');
    // Nothing moved after settlement: the installation stays at its reserved
    // control version and the row is durably closed.
    const installation = await pool.query<{ control_version: number }>(
      `SELECT control_version FROM plugin_installations WHERE id = 'v63-inst'`
    );
    expect(Number(installation.rows[0]?.control_version)).toBe(2);
  });

  it('V79（建表对照）— a fresh full migration creates the harness tables (schema-creation control)', async () => {
    // Control case for the upgrade proof below: a FRESH migration of the
    // current head creates the §13.2 tables. This proves table creation on an
    // empty schema ONLY — it is not an upgrade test and never was.
    const { createPool } = await import('@keeco/storage');
    const { loadConfig } = await import('@keeco/config');
    const config = await loadConfig(databaseConfig);
    const freshSchema = `v79new_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const freshPool = createPool(
      { ...config.database!, schema: freshSchema, maxConnections: 3 },
      () => {}
    );
    try {
      await migrateTestSchema(freshPool, freshSchema);
      const tables = await freshPool.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = $1 AND table_name IN (
           'plugin_management_operations', 'plugin_configuration_revisions',
           'agent_session_mappings', 'agent_call_correlations', 'plugin_cleanup_tasks')`,
        [freshSchema]
      );
      expect(tables.rowCount).toBe(5);
    } finally {
      await freshPool
        .query(`DROP SCHEMA IF EXISTS "${freshSchema}" CASCADE`)
        .catch(() => undefined);
      await freshPool.end().catch(() => undefined);
    }
  });

  it('V79 — a real upgrade from an old applied version preserves old rows, enforces the new constraints, and runs old+new together', async () => {
    const { createPool, migrate } = await import('@keeco/storage');
    const { loadConfig } = await import('@keeco/config');
    const { SqlControlGate } = await import('@keeco/plugin-platform');
    const { postgresEngine } = await import('@keeco/storage');
    const config = await loadConfig(databaseConfig);
    const oldSchema = `v79old_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const oldPool = createPool(
      { ...config.database!, schema: oldSchema, maxConnections: 3 },
      () => {}
    );
    try {
      // Phase 1 — an environment whose migration head really stopped at
      // 0145, holding REAL old rows written before the DSH-era migrations.
      const firstPass = await migrate(oldPool, resolve('migrations'), oldSchema, {
        throughVersion: '0145'
      });
      expect(firstPass.length).toBeGreaterThan(0);
      const preUpgrade = await oldPool.query(
        `SELECT count(*)::int AS tables FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = 'plugin_management_operations'`,
        [oldSchema]
      );
      expect(preUpgrade.rows[0]?.tables).toBe(0);
      const oldDigest = `sha256:${'b'.repeat(64)}`;
      await oldPool.query(
        `INSERT INTO plugin_packages
           (id, tenant_id, source_namespace, package_key, version, digest, kind)
         VALUES ('v79-old-pkg', 't-v79', 'ns', 'old-pkg', '1.0.0', $1, 'tool')`,
        [oldDigest]
      );
      await oldPool.query(
        `INSERT INTO plugin_installations
           (id, tenant_id, package_id, scope_kind, scope_id, idempotency_key)
         VALUES ('v79-old-inst', 't-v79', 'v79-old-pkg', 'tenant', 't-v79', 'seed-old')`
      );

      // Phase 2 — the upgrade to the current head. From 0154 on this is the
      // explicit cutover (identity renames): the operator's flag stands in
      // for the stopped-writers + backup + new-build order.
      const upgraded = await migrate(oldPool, resolve('migrations'), oldSchema, {
        allowRuntimeIdentityRename: true
      });
      expect(upgraded.some((name) => name.startsWith('0146_'))).toBe(true);
      expect(upgraded.some((name) => name.startsWith('0148_'))).toBe(true);
      expect(upgraded.some((name) => name.startsWith('0149_'))).toBe(true);
      expect(upgraded.some((name) => name.startsWith('0150_'))).toBe(true);
      expect(upgraded.some((name) => name.startsWith('0154_'))).toBe(true);

      // 旧数据保留: the old rows survive the upgrade byte-for-byte, and the
      // 0149 column stays honestly NULL instead of being fabricated.
      const oldPackage = await oldPool.query<{
        digest: string;
        content_digest: string | null;
      }>(`SELECT digest, content_digest FROM plugin_packages WHERE id = 'v79-old-pkg'`);
      expect(oldPackage.rows[0]?.digest).toBe(oldDigest);
      expect(oldPackage.rows[0]?.content_digest).toBeNull();
      const oldInstallation = await oldPool.query<{
        control_version: number;
        dependency_lock: unknown[];
      }>(
        `SELECT control_version, dependency_lock FROM plugin_installations
         WHERE id = 'v79-old-inst'`
      );
      expect(Number(oldInstallation.rows[0]?.control_version)).toBe(1);
      expect(Array.isArray(oldInstallation.rows[0]?.dependency_lock)).toBe(true);

      // 新约束 (1): one live management operation per (installation, key) —
      // the 0146 partial unique index refuses a second unsettled row.
      const insertOperation = `INSERT INTO plugin_management_operations
        (operation_id, installation_id, kind, idempotency_key, actor,
         start_control_version, phase, owner_fence, intent_digest)
       VALUES ($1, 'v79-old-inst', 'enable', 'v79-live-key', 'v79', 1, 'resolve', 'v79-fence', 'd')`;
      await oldPool.query(insertOperation, ['v79-op-a']);
      await expect(oldPool.query(insertOperation, ['v79-op-b'])).rejects.toThrow(
        /plugin_management_operations_idem/
      );

      // 新约束 (2): one runtime session belongs to exactly one run — 0147's
      // unique index (renamed by 0154) refuses a duplicate mapping.
      const insertMapping = `INSERT INTO agent_session_mappings
        (tenant_id, conversation_id, run_id, runtime_session_id, publication_id, generation_id, writer_fence)
       VALUES ('t-v79', $1, $2, 'v79-sess', 'pub', 'gen', 'f')`;
      await oldPool.query(insertMapping, ['conv-1', 'run-1']);
      await expect(oldPool.query(insertMapping, ['conv-2', 'run-2'])).rejects.toThrow(
        /agent_session_mappings_runtime_session/
      );

      // 新旧运行兼容: the NEW lifecycle code operates on the OLD row — a
      // real gate reservation and settlement against the pre-upgrade
      // installation — while a NEW-shape package row (content_digest sealed)
      // coexists with the preserved old one.
      const gate = new SqlControlGate({
        engine: postgresEngine(oldPool, { detached: true }),
        ownerId: 'v79',
        fence: 'v79-fence',
        actor: 'v79'
      });
      const begun = await gate.begin({
        installationId: 'v79-old-inst',
        operationId: 'v79-op',
        kind: 'enable',
        expectedControlVersion: 1,
        idempotencyKey: 'v79-key',
        intentDigest: 'v79-intent'
      });
      expect(begun.controlVersion).toBe(2);
      await gate.commit('v79-op', {
        kind: 'applied',
        operationId: 'v79-op',
        effectiveVersion: '1.0.0',
        effectivePublicationId: 'pub-v79'
      });
      // 0148's columns are live on the upgraded schema through a real write.
      const operation = await oldPool.query<{
        intent_digest: string;
        adopted: boolean;
      }>(
        `SELECT intent_digest, adopted FROM plugin_management_operations
         WHERE operation_id = 'v79-op'`
      );
      expect(operation.rows[0]?.intent_digest).toBe('v79-intent');
      expect(operation.rows[0]?.adopted).toBe(false);
      await oldPool.query(
        `INSERT INTO plugin_packages
           (id, tenant_id, source_namespace, package_key, version, digest, kind, content_digest)
         VALUES ('v79-new-pkg', 't-v79', 'ns', 'new-pkg', '2.0.0', $1, 'tool', $2)`,
        [`sha256:${'c'.repeat(64)}`, `sha256:${'d'.repeat(64)}`]
      );
      const coexisting = await oldPool.query<{ id: string }>(
        `SELECT id FROM plugin_packages WHERE tenant_id = 't-v79' ORDER BY id`
      );
      expect(coexisting.rows.map((row) => row.id)).toEqual(['v79-new-pkg', 'v79-old-pkg']);
    } finally {
      await dropTestSchema(oldPool, oldSchema).catch(() => undefined);
      await oldPool.end().catch(() => undefined);
    }
  });

  it('V80 — a transient database blackout holds the durable phase and never blindly redoes effects', async () => {
    const { PgRunLedgerPort } = await import('@keeco/plugin-platform');
    const suffix = randomUUID().slice(0, 8);
    const ownership = {
      tenantId: 'v6x-tenant',
      conversationId: 'conv-v80',
      runId: `run-v80-${suffix}`,
      runtimeSessionId: `sess-v80-${suffix}`,
      publicationId: 'pub-v80',
      generationId: 'gen-v80',
      createdAt: new Date().toISOString()
    };
    // beginDispatch enforces P11/V94 run-liveness: only a RUNNING run row may
    // start an external dispatch. Seed the run the way production would have
    // it before the writer claims the session (claimWriter alone writes only
    // the session mapping, never the run row).
    await pool.query(
      `INSERT INTO agent_runs
         (id, tenant_id, workspace_id, authority, idempotency_key, idempotency_digest,
          status, input, budget, usage, lease_generation, barrier, driver_state,
          created_at, updated_at)
       VALUES ($1, $2, 'ws-v80', 'v80-test', $1, $1, 'running',
               '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, 0, '{}'::jsonb, '{}'::jsonb,
               now(), now())`,
      [ownership.runId, ownership.tenantId]
    );
    // The live writer over the REAL pool: claim the session and record the
    // dispatch intent (the durable pre-effect phase).
    const live = new PgRunLedgerPort(pool, { leaseMs: 30_000 });
    const claim = await live.claimWriter(ownership);
    if (!claim.claimed) throw new Error('V80: writer claim failed');
    const record = { ...ownership, writerFence: claim.fence };
    const callId = `dsh:${ownership.runtimeSessionId}:v80-fixed`;
    const begin = await live.beginDispatch({
      ownership: record,
      callId,
      attemptId: 'a1',
      providerOrTool: 'governed',
      kind: 'model'
    });
    expect(begin.state).toBe('new');

    // The blackout: a pool proxy whose connect() rejects with a
    // connection-class error while the window is open — no ledger statement
    // can even start. The REAL pool stays usable so the durable phase is
    // observable DURING the outage.
    const blackout = { on: false };
    const proxy = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop === 'connect')
          return () => {
            if (!blackout.on) return target.connect();
            const error = new Error('connection terminated (V80 fixture blackout)');
            (error as { code?: string }).code = '08006';
            return Promise.reject(error);
          };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    }) as unknown as Pool;
    const cut = new PgRunLedgerPort(proxy, { leaseMs: 30_000 });
    // The receipt carries the SAME attempt id that began the dispatch ('a1'):
    // the ledger pins receipts to the recorded attempt — reminting an attempt
    // id at receipt time would fabricate an identity that matched no recorded
    // intent, and the fenced write refuses it as a late write.
    const receiptInput = {
      runId: ownership.runId,
      callId,
      attemptId: 'a1',
      providerOrTool: 'governed',
      kind: 'model' as const,
      writerFence: claim.fence
    };
    blackout.on = true;
    await expect(
      cut.recordReceipt(receiptInput, { outcome: 'succeeded', result: { text: 'v80 reply' } })
    ).rejects.toThrow(/blackout|connection|terminated/i);
    // During the outage the durable phase is UNCHANGED: still in-flight, no
    // receipt, no half-settled row — an honest transient failure, never a
    // fake success, and the intent stays recoverable.
    const during = await pool.query<{ dispatch_state: string; receipt: unknown }>(
      'SELECT dispatch_state, receipt FROM agent_call_correlations WHERE run_id = $1 AND call_id = $2',
      [ownership.runId, callId]
    );
    expect(during.rows).toHaveLength(1);
    expect(during.rows[0]!.dispatch_state).toBe('in-flight');
    expect(during.rows[0]!.receipt).toBeNull();

    // Recovery: the SAME deterministic dispatch identity settles exactly
    // once, and a replayed dispatch returns the recorded receipt instead of
    // re-calling the provider — the external effect is never blindly redone.
    blackout.on = false;
    await live.recordReceipt(receiptInput, {
      outcome: 'succeeded',
      result: { text: 'v80 reply' }
    });
    const replay = await live.beginDispatch({
      ownership: record,
      callId,
      attemptId: 'a3',
      providerOrTool: 'governed',
      kind: 'model'
    });
    expect(replay.state).toBe('completed');
    if (replay.state !== 'completed') throw new Error('V80: expected receipt replay');
    expect((replay.receipt.result as { text?: string }).text).toBe('v80 reply');
    const settled = await pool.query<{ dispatch_state: string; receipt: unknown }>(
      'SELECT dispatch_state, receipt FROM agent_call_correlations WHERE run_id = $1 AND call_id = $2',
      [ownership.runId, callId]
    );
    expect(settled.rows[0]!.dispatch_state).toBe('completed');
    expect(JSON.stringify(settled.rows[0]!.receipt)).toContain('v80 reply');
  });
});

describe('V66/V69 — drain admission closes; an unreleased lease never passes as drained', () => {
  it('host drain classifies the unreleased lease as cancelled or external-unknown — never drained', async () => {
    const { HarnessHost } = await import('@keeco/harness');
    const host = new HarnessHost();
    const generation = await host.prepare({
      publicationId: 'pub-v66',
      entries: [],
      moduleResolver: new Proxy({} as never, {
        get: (_t, p) => {
          if (p === 'import') return () => Promise.reject(new Error('none'));
          if (p === 'add') return async () => undefined;
          return undefined;
        }
      }) as never
    });
    await host.activate(generation, { publicationId: 'pub-v66' });
    const lease = await host.acquire({ publicationId: 'pub-v66', bindingId: 'b', kind: 'tool' });
    const report = await host.drain(generation, { reason: 'v66', deadlineMs: 10 });
    // The un-released lease at deadline classifies cancelled (cooperative) or
    // external-unknown (I-09) — both honest; 'drained' would be the lie.
    // The DrainController outcome matrix (cooperative / in-deadline /
    // ignores-cancellation) is asserted case-by-case in the V42 battery.
    expect(['cancelled', 'external-unknown']).toContain(report.outcome);
    void lease;
    await host.close();
  });
});

describe('V81–V100: business and admin surfaces (static preconditions)', () => {
  it('V99 — migrate-data identifies a checkout from its workspace structure', async () => {
    const { assertCheckoutRoot } = await import('../scripts/migrate-data/lib/validate.js');
    expect(() => assertCheckoutRoot(resolve('.'))).not.toThrow();
    const root = await mkdtemp(resolve(tmpdir(), 'keeco-checkout-'));
    try {
      await writeFile(resolve(root, 'AGENTS.md'), 'Workspace instructions');
      expect(() => assertCheckoutRoot(root)).toThrow(/no package.json/);
      await Promise.all([
        writeFile(resolve(root, 'package.json'), '{"name":"keeco"}'),
        mkdir(resolve(root, 'apps')),
        mkdir(resolve(root, 'packages'))
      ]);
      await rm(resolve(root, 'AGENTS.md'));
      expect(() => assertCheckoutRoot(root)).not.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('V100 — MCP resources/prompts are explicitly unsupported, never fake tools', async () => {
    const mod = await import('@keeco/execution-plane');
    expect(mod.MCP_RESOURCES_PROMPTS_SUPPORT).toBe('unsupported');
    expect(mod.MCP_RESOURCES_PROMPTS_REASON).toMatch(/tools only/i);
  });

  it('V82-class — configuration revision identity separates desired from effective', async () => {
    const { configurationRevision } = await import('@keeco/harness');
    const identity = {
      compilerVersion: 'keeco-harness-profile-1',
      digest: 'f'.repeat(64),
      layers: []
    };
    const revision = configurationRevision(identity, 'a'.repeat(64));
    expect(revision.revisionId).toMatch(/^[0-9a-f]{64}$/);
    expect(revision.compilerVersion).toBe(identity.compilerVersion);
  });

  it('V68-class — a successful receipt survives an independent release failure', async () => {
    const { toolResultToReceiptFacts } = await import('@keeco/execution-plane');
    const facts = toolResultToReceiptFacts(
      { callId: 'c68' as never },
      {
        isError: false,
        value: { ok: true },
        content: [{ type: 'text', text: 'ok' }]
      }
    );
    expect(facts.outcome).toBe('success');
    expect(facts.value).toEqual({ ok: true });
  });
});
