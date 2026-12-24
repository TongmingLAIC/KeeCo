/**
 * US05 (docs/plans/2026-09-29-unified-session-runtime-implementation.md §US05)
 * — the PostgreSQL half of the multi-process capability/publication/ownership
 * evidence. The registry-level capability-freeze contract (entry-frozen tool
 * definitions, CapabilityView.pin → executePinned) is
 * tests/unified-session-capabilities.test.ts, and the general publication
 * CAS/rollback/fence surface is tests/plugin-publication.pg.test.ts. This
 * suite proves the remaining facts the unified Session dispatch depends on:
 *
 * 1. fixed role vs process incarnation — one owner identity cannot switch
 *    roles, a held identity cannot be silently re-claimed by a restart, a
 *    recorded release is the only way an identity becomes reusable (fence
 *    bump on re-claim), and a fresh incarnation of the same role takes over
 *    (§US05 item 1);
 * 2. readiness is an explicit gate over the claim, and a lease lost behind
 *    the renewal loop fences the prepared owner — no re-ready — while the
 *    release receipt stays recoverable: dispose after lease loss still walks
 *    beginRelease → released (§US05 items 2/3/6);
 * 3. settled run history stays readable across worker incarnations over the
 *    one ledger while new work binds to the new incarnation, and the scope's
 *    trial/unpublished exclusivity protection keeps refusing (§US05 items
 *    1/3).
 *
 * WRITTEN, NOT RUN — the unified verification phase executes these.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { ArtifactService, InMemoryBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { PgRunStore } from '@keeco/agent-runtime';
import {
  assertUnpublishedComposition,
  compositionArtifactVerifier,
  cordisHost,
  executionCompositionScope,
  lockProfile,
  SqlCompositionPublicationStore,
  prepareOwnedPublishedComposition,
  resolveProfile,
  type CompositionOwnerClaim
} from '@keeco/plugins';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
let pool: Pool | null = null;
afterAll(async () => {
  await pool?.end();
});

it.skipIf(!existsSync(configPath))(
  'US05: fixed roles with per-incarnation owner identities, fenced readiness, and cross-incarnation history',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Test database is not configured');
    const schema = `session_cap_${randomUUID().replaceAll('-', '')}`;
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
    const tenant = `test-${randomUUID()}`;
    const scope = executionCompositionScope(tenant, 'workspace');
    const artifacts = new ArtifactService(
      new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
      new InMemoryBlobStore()
    );
    const content = 'us05-capability-module';
    const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
    const { record } = await artifacts.put({
      tenantId: scope,
      name: 'plugin-package',
      mediaType: 'application/octet-stream',
      content: (async function* () {
        yield Buffer.from(content);
      })(),
      createdBy: 'test',
      expectedDigest: digest
    });
    const profile = resolveProfile(
      [
        {
          id: scope,
          version: '1.0.0',
          peers: cordisHost,
          entries: [{ id: 'test-plugin', name: '@test/plugin' }]
        }
      ],
      cordisHost
    );
    const revision = lockProfile(
      {
        ...profile,
        deployment: { apiEntryIds: ['test-plugin'], workerEntryIds: ['test-plugin'] }
      },
      [{ name: '@test/plugin', version: '1.0.0', tenantId: scope, artifactId: record.id, digest }]
    );
    const store = new SqlCompositionPublicationStore(postgresEngine(pool, { detached: true }));
    await store.save(revision);
    const verifyArtifact = compositionArtifactVerifier(artifacts);
    const root = new Context();
    let activeFibers = 0;
    const localModule = {
      name: '@test/plugin',
      version: '1.0.0',
      digest,
      plugin: {
        apply(ctx: Context) {
          ctx.effect(() => {
            activeFibers += 1;
            return () => {
              activeFibers -= 1;
            };
          });
        }
      },
      openCode: async function* () {
        yield Buffer.from(content);
      }
    };
    const claims: CompositionOwnerClaim[] = [];
    const claimOwner = async (ownerId: string, role: 'api' | 'worker', ttlMs = 60_000) => {
      const claim = await store.claim(
        scope,
        revision.publicationId,
        ownerId,
        new Date(),
        ttlMs,
        role
      );
      claims.push(claim);
      return claim;
    };
    const submit = (runStore: PgRunStore, idempotencyKey: string) =>
      runStore.submitRun({
        runId: randomUUID(),
        taskId: randomUUID(),
        tenantId: tenant,
        workspaceId: 'workspace',
        authority: 'test',
        idempotencyKey,
        idempotencyDigest: `digest-${idempotencyKey}`,
        prompt: 'us05 capabilities',
        tools: [],
        budget: { maxCalls: 1, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
        binding: null,
        principal: null,
        history: null,
        now: new Date()
      });
    let prepared: Awaited<ReturnType<typeof prepareOwnedPublishedComposition>> | null = null;
    let lostLeaseFired = 0;
    try {
      // ---- §1 fixed roles vs process incarnation --------------------------
      const workerFirst = await claimOwner('worker-node-a', 'worker');
      expect(await store.ready(workerFirst, new Date())).toBe(true);
      const apiOwner = await claimOwner('api-node', 'api');
      expect(await store.ready(apiOwner, new Date())).toBe(true);
      // The two fixed roles are separate authorities over one publication:
      // both hold active claims without displacing each other.
      expect(await store.isReady(workerFirst, new Date())).toBe(true);
      expect(await store.isReady(apiOwner, new Date())).toBe(true);
      // One identity cannot switch roles while held — the durable owner row
      // keys on (scope, publication, owner) and the re-claim upsert requires
      // the SAME role. The refusal names the role rule and leaves the incumbent
      // untouched, as the SQLite store does.
      await expect(
        store.claim(scope, revision.publicationId, 'worker-node-a', new Date(), 60_000, 'api')
      ).rejects.toThrow('Composition owner role cannot change');
      expect(await store.isReady(workerFirst, new Date())).toBe(true);
      // A restart may not silently resume a held identity: the dead
      // incarnation's claim still fences its own owner id.
      await expect(
        store.claim(scope, revision.publicationId, 'worker-node-a', new Date(), 60_000, 'worker')
      ).rejects.toThrow('Composition owner still holds resources');
      // A recorded release is the only way the identity becomes reusable.
      expect(await store.drain(workerFirst, new Date())).toBe(true);
      expect(await store.isReady(workerFirst, new Date())).toBe(false);
      expect(await store.beginRelease(workerFirst, new Date())).toBe(true);
      expect(await store.released(workerFirst, new Date())).toBe(true);
      // Role is part of the durable identity, not a per-boot choice: even a
      // RELEASED owner cannot be re-claimed under the other role. Both stores
      // judge the role before the state, so the refusal names the role rule.
      await expect(
        store.claim(scope, revision.publicationId, 'worker-node-a', new Date(), 60_000, 'api')
      ).rejects.toThrow('Composition owner role cannot change');
      const workerReclaimed = await claimOwner('worker-node-a', 'worker');
      expect(workerReclaimed.fence).toBe(workerFirst.fence + 1);
      expect(await store.ready(workerReclaimed, new Date())).toBe(true);
      // A fresh incarnation of the same role claims independently — restarts
      // proceed under new identities, never by reviving a held one.
      const workerFresh = await claimOwner('worker-node-b', 'worker');
      expect(await store.ready(workerFresh, new Date())).toBe(true);

      // ---- §2 readiness gate and lost-lease fencing -----------------------
      prepared = await prepareOwnedPublishedComposition({
        store,
        context: root,
        scope,
        publicationId: revision.publicationId,
        ownerId: 'worker-node-lost',
        leaseTtlMs: 1_000,
        modules: [localModule],
        verifyArtifact,
        onLeaseLost: () => {
          lostLeaseFired += 1;
        }
      });
      claims.push(prepared.claim);
      expect(activeFibers).toBe(1);
      expect(prepared.leaseLost).toBe(false);
      expect(await store.isReady(prepared.claim, new Date())).toBe(false);
      expect(await prepared.acknowledgeReady()).toBe(true);
      expect(await store.isReady(prepared.claim, new Date())).toBe(true);
      // Crash the lease behind the renewal loop: the row expires in the
      // database, the next renewal tick refuses, and the prepared owner is
      // fenced for the rest of this session.
      await pool.query(
        `UPDATE plugin_composition_owners SET lease_expires_at = clock_timestamp() - interval '1 second'
           WHERE scope = $1 AND publication_id = $2 AND owner_id = $3`,
        [scope, revision.publicationId, prepared.claim.ownerId]
      );
      const deadline = Date.now() + 4_000;
      while (!prepared.leaseLost && Date.now() < deadline) {
        await new Promise((resolveLost) => setTimeout(resolveLost, 50));
      }
      expect(prepared.leaseLost).toBe(true);
      expect(lostLeaseFired).toBe(1);
      expect(await prepared.acknowledgeReady()).toBe(false);
      expect(await store.isReady(prepared.claim, new Date())).toBe(false);
      // The expired owner is surfaced for recovery, exactly once.
      expect(await store.unconfirmed(scope, new Date())).toEqual([
        expect.objectContaining({ ownerId: prepared.claim.ownerId })
      ]);
      // Recoverable cleanup: even after the lost lease, dispose walks the
      // full beginRelease → released receipt so the identity is reusable.
      expect(await prepared.dispose()).toBe(true);
      expect(activeFibers).toBe(0);
      expect(
        (
          await pool.query<{ state: string }>(
            `SELECT state FROM plugin_composition_owners
              WHERE scope = $1 AND publication_id = $2 AND owner_id = $3`,
            [scope, revision.publicationId, prepared.claim.ownerId]
          )
        ).rows[0]?.state
      ).toBe('released');
      const lostReclaimed = await claimOwner('worker-node-lost', 'worker');
      expect(lostReclaimed.fence).toBe(prepared.claim.fence + 1);
      prepared = null;

      // ---- §3 cross-incarnation history over the one ledger ---------------
      expect(
        (await store.publish(scope, 0, revision.publicationId, verifyArtifact, apiOwner))
          ?.generation
      ).toBe(1);
      const workerRunsA = new PgRunStore(pool, {
        scope,
        localPublicationId: revision.publicationId,
        scopeFor: executionCompositionScope,
        owner: { ownerId: workerReclaimed.ownerId, fence: workerReclaimed.fence }
      });
      const settled = await submit(workerRunsA, 'us05-history-run');
      expect(settled.run.composition).toEqual({
        publicationId: revision.publicationId,
        generation: 1
      });
      // Terminal settlement (the reducer path is US04's evidence; here the
      // fact under test is read durability, so the row settles directly).
      await pool.query(
        `UPDATE agent_runs SET status = 'succeeded', output = 'done' WHERE id = $1`,
        [settled.run.id]
      );
      // The old incarnation records its release; a fresh incarnation takes
      // over the same publication.
      expect(await store.drain(workerReclaimed, new Date())).toBe(true);
      expect(await store.beginRelease(workerReclaimed, new Date())).toBe(true);
      expect(await store.released(workerReclaimed, new Date())).toBe(true);
      const workerNext = await claimOwner('worker-node-c', 'worker');
      expect(await store.ready(workerNext, new Date())).toBe(true);
      const workerRunsB = new PgRunStore(pool, {
        scope,
        localPublicationId: revision.publicationId,
        scopeFor: executionCompositionScope,
        owner: { ownerId: workerNext.ownerId, fence: workerNext.fence }
      });
      // History crosses incarnations: the settled Run keeps its sealed
      // composition and terminal status for the new worker, and leaves the
      // active set; new work binds to the new incarnation.
      const history = await workerRunsB.getRun(settled.run.id);
      expect(history?.status).toBe('succeeded');
      expect(history?.composition).toEqual({
        publicationId: revision.publicationId,
        generation: 1
      });
      expect(await workerRunsB.listActiveRunIds(10)).not.toContain(settled.run.id);
      const nextRun = await submit(workerRunsB, 'us05-next-run');
      expect(nextRun.run.composition).toEqual({
        publicationId: revision.publicationId,
        generation: 1
      });
      // The trial/unpublished exclusivity protection survives the whole
      // exercise: with a published head, the unpublished path still refuses.
      await expect(assertUnpublishedComposition(store, scope)).rejects.toThrow(
        'not prepared on this execution node'
      );
    } finally {
      await pool.query('DELETE FROM agent_attempts');
      await pool.query('DELETE FROM agent_outbox');
      await pool.query('DELETE FROM agent_calls');
      await pool.query('DELETE FROM agent_run_events');
      await pool.query('DELETE FROM agent_tasks');
      await pool.query('DELETE FROM agent_runs');
      try {
        await prepared?.dispose();
      } catch {
        // Best-effort: the section-2 disposal already ran on the happy path.
      }
      for (const claim of claims.reverse()) {
        try {
          await store.beginRelease(claim, new Date());
          await store.released(claim, new Date());
        } catch {
          // Best-effort release; per-section assertions already proved the
          // receipt semantics.
        }
      }
      expect(activeFibers).toBe(0);
      await root.fiber.dispose();
      await pool.query('DELETE FROM plugin_composition_heads WHERE scope = $1', [scope]);
      await pool.query('DELETE FROM plugin_composition_owners WHERE scope = $1', [scope]);
      await pool.query('DELETE FROM plugin_composition_artifact_pins WHERE publication_id = $1', [
        revision.publicationId
      ]);
      await pool.query('DELETE FROM plugin_composition_publications WHERE publication_id = $1', [
        revision.publicationId
      ]);
      await artifacts.remove(scope, record.id);
      await dropTestSchema(pool, schema);
    }
  }
);
