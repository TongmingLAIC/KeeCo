import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { ArtifactService, InMemoryBlobStore, SqlArtifactMetaStore } from '@keeco/artifacts';
import { AgentRunService, PgRunStore, RunCompositionAdmissionError } from '@keeco/agent-runtime';
import {
  assertUnpublishedComposition,
  compositionArtifactVerifier,
  cordisHost,
  executionCompositionScope,
  lockProfile,
  SqlCompositionPublicationStore,
  prepareOwnedPublishedComposition,
  preparePublishedComposition,
  resolveProfile,
  type CompositionOwnerClaim,
  type PreparedCompositionOwner
} from '@keeco/plugins';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');
let pool: Pool | null = null;
afterAll(async () => {
  await pool?.end();
});

it.skipIf(!existsSync(configPath))(
  'publishes exact-code revisions with cross-process CAS and retains rollback targets',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Test database is not configured');
    const schema = `plugin_pub_${randomUUID().replaceAll('-', '')}`;
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
    const tenant = `test-${randomUUID()}`;
    const scope = executionCompositionScope(tenant, 'workspace');
    const foreignTenant = `foreign-${randomUUID()}`;
    const foreignScope = executionCompositionScope(foreignTenant, 'workspace');
    const artifacts = new ArtifactService(
      new SqlArtifactMetaStore(postgresEngine(pool), postgresIsolatedEngine(pool)),
      new InMemoryBlobStore()
    );
    const stage = async (content: string) => {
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
      return { artifactId: record.id, digest };
    };
    const artifact1 = await stage('version-one');
    const artifact2 = await stage('version-two');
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
    const deployable = {
      ...profile,
      deployment: { apiEntryIds: ['test-plugin'], workerEntryIds: ['test-plugin'] }
    };
    const revision1 = lockProfile(deployable, [
      {
        name: '@test/plugin',
        version: '1.0.0',
        tenantId: scope,
        ...artifact1
      }
    ]);
    const revision2 = lockProfile(deployable, [
      {
        name: '@test/plugin',
        version: '1.0.1',
        tenantId: scope,
        ...artifact2
      }
    ]);
    const firstProcess = new SqlCompositionPublicationStore(
      postgresEngine(pool, { detached: true })
    );
    const secondProcess = new SqlCompositionPublicationStore(
      postgresEngine(pool, { detached: true })
    );
    const apiOwners: CompositionOwnerClaim[] = [];
    const prepareApiOwner = async (ownerScope: string, publicationId: string) => {
      const claim = await firstProcess.claim(
        ownerScope,
        publicationId,
        randomUUID(),
        new Date(),
        60_000,
        'api'
      );
      apiOwners.push(claim);
      expect(await firstProcess.ready(claim, new Date())).toBe(true);
      return claim;
    };
    const verifyArtifact = compositionArtifactVerifier(artifacts);
    const root = new Context();
    let activeFibers = 0;
    let oldCandidate: Awaited<ReturnType<typeof preparePublishedComposition>> | null = null;
    let newCandidate: Awaited<ReturnType<typeof preparePublishedComposition>> | null = null;
    let replacementSession: PreparedCompositionOwner | null = null;
    let oldOwner: CompositionOwnerClaim | null = null;
    let newOwner: CompositionOwnerClaim | null = null;
    let foreignOwner: CompositionOwnerClaim | null = null;
    const localModule = (version: string, digest: string, content: string) => ({
      name: '@test/plugin',
      version,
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
    });
    const staticRuns = new PgRunStore(pool, { scope, localPublicationId: null });
    const submit = (
      store: PgRunStore,
      idempotencyKey: string,
      tenantId = tenant,
      workspaceId = 'workspace',
      idempotencyDigest = `digest-${idempotencyKey}`
    ) =>
      store.submitRun({
        runId: randomUUID(),
        taskId: randomUUID(),
        tenantId,
        workspaceId,
        authority: 'test',
        idempotencyKey,
        idempotencyDigest,
        prompt: 'composition admission',
        tools: [],
        budget: { maxCalls: 1, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
        binding: null,
        principal: null,
        history: null,
        now: new Date()
      });
    const queueCall = async (store: PgRunStore, runId: string, callId: string) => {
      const run = await store.getRun(runId);
      if (!run) throw new Error('Run is missing');
      const decision = await store.commitDriver({
        runId,
        expectedVersion: run.driverVersion,
        expectedGeneration: run.leaseGeneration,
        now: new Date(),
        patch: { status: 'running', driverState: { queued: callId } },
        calls: [
          {
            callId,
            kind: 'tool',
            capabilityId: 'test.echo',
            capabilityVersion: '1.0.0',
            input: {},
            idempotencyKey: callId,
            sideEffect: 'none',
            deadlineAt: null
          }
        ]
      });
      expect(decision.outcome).toBe('committed');
    };
    try {
      await expect(assertUnpublishedComposition(secondProcess, scope)).resolves.toBeUndefined();
      const dynamicStaticRuns = new PgRunStore(pool, {
        scope,
        localPublicationId: null,
        scopeFor: executionCompositionScope
      });
      const otherTenant = `other-${randomUUID()}`;
      const otherScope = executionCompositionScope(otherTenant, 'workspace');
      const otherBefore = await submit(dynamicStaticRuns, 'other-before', otherTenant, 'workspace');
      expect(
        (
          await pool.query<{ composition_scope: string }>(
            'SELECT composition_scope FROM agent_runs WHERE id = $1',
            [otherBefore.run.id]
          )
        ).rows[0]?.composition_scope
      ).toBe(otherScope);
      const staticRun = await submit(staticRuns, 'before-publish');
      expect(staticRun.run.composition).toEqual({
        publicationId: null,
        generation: 0
      });
      expect(
        (
          await pool.query<{ composition_scope: string }>(
            'SELECT composition_scope FROM agent_runs WHERE id = $1',
            [staticRun.run.id]
          )
        ).rows[0]?.composition_scope
      ).toBe(scope);
      await firstProcess.save(revision1);
      await firstProcess.save(revision2);
      const oldApiOwner = await prepareApiOwner(scope, revision1.publicationId);
      const newApiOwner = await prepareApiOwner(scope, revision2.publicationId);
      const foreignApiOwner = await prepareApiOwner(foreignScope, revision2.publicationId);
      const staleOwner = await firstProcess.claim(
        scope,
        revision1.publicationId,
        'crashed-node',
        new Date(),
        60_000
      );
      await pool.query(
        `UPDATE plugin_composition_owners SET lease_expires_at = clock_timestamp() - interval '1 second'
           WHERE scope = $1 AND publication_id = $2 AND owner_id = $3`,
        [scope, revision1.publicationId, staleOwner.ownerId]
      );
      expect(await secondProcess.unconfirmed(scope, new Date('2000-01-01T00:00:00.000Z'))).toEqual([
        expect.objectContaining({ ownerId: staleOwner.ownerId, fence: staleOwner.fence })
      ]);
      await expect(
        secondProcess.claim(scope, revision1.publicationId, staleOwner.ownerId, new Date(), 60_000)
      ).rejects.toThrow('still holds resources');
      const crashReplacementOwner = await secondProcess.claim(
        scope,
        revision1.publicationId,
        'replacement-for-crash',
        new Date(),
        60_000
      );
      expect(await secondProcess.ready(crashReplacementOwner, new Date())).toBe(true);
      expect(await secondProcess.unconfirmed(scope, new Date())).toEqual([
        expect.objectContaining({ ownerId: staleOwner.ownerId, state: 'preparing' })
      ]);
      expect(await firstProcess.beginRelease(staleOwner, new Date())).toBe(true);
      expect(await firstProcess.released(staleOwner, new Date())).toBe(true);
      expect(await secondProcess.beginRelease(crashReplacementOwner, new Date())).toBe(true);
      expect(await secondProcess.released(crashReplacementOwner, new Date())).toBe(true);
      const storedFirst = await firstProcess.get(revision1.publicationId);
      if (!storedFirst) throw new Error('First publication was not retained');
      oldOwner = await firstProcess.claim(
        scope,
        revision1.publicationId,
        'old-node',
        new Date('2000-01-01T00:00:00.000Z'),
        60_000
      );
      oldCandidate = await preparePublishedComposition(
        root,
        storedFirst,
        [localModule('1.0.0', artifact1.digest, 'version-one')],
        verifyArtifact
      );
      expect(activeFibers).toBe(1);
      await expect(
        firstProcess.publish(scope, 0, revision1.publicationId, verifyArtifact, oldApiOwner)
      ).rejects.toThrow('no ready execution owner');
      // Cross-node wall clock skew must not expire or resurrect a DB lease.
      const skewedClock = new Date('2099-01-01T00:00:00.000Z');
      expect(await firstProcess.ready(oldOwner, skewedClock)).toBe(true);
      expect(await firstProcess.renew(oldOwner, skewedClock, 60_000)).toBe(true);
      expect(await firstProcess.isReady(oldOwner, skewedClock)).toBe(true);
      await expect(artifacts.remove(scope, artifact1.artifactId)).rejects.toThrow(
        'published plugin artifact'
      );
      await expect(
        firstProcess.publish(
          scope,
          0,
          revision1.publicationId,
          async () => {
            throw new Error('Executable artifact bytes are unavailable');
          },
          oldApiOwner
        )
      ).rejects.toThrow('unavailable');
      expect((await firstProcess.head(scope)).generation).toBe(0);
      expect(
        (await firstProcess.publish(scope, 0, revision1.publicationId, verifyArtifact, oldApiOwner))
          ?.generation
      ).toBe(1);
      expect((await secondProcess.head(scope)).publicationId).toBe(revision1.publicationId);
      expect(await submit(staticRuns, 'before-publish')).toMatchObject({
        outcome: 'duplicate',
        run: { id: staticRun.run.id }
      });
      expect(
        await submit(staticRuns, 'before-publish', tenant, 'workspace', 'changed')
      ).toMatchObject({
        outcome: 'conflict',
        run: { id: staticRun.run.id }
      });
      await expect(
        submit(dynamicStaticRuns, 'published-static-denied', tenant, 'workspace')
      ).rejects.toBeInstanceOf(RunCompositionAdmissionError);
      const otherAfter = await submit(
        dynamicStaticRuns,
        'other-after-publication',
        otherTenant,
        'workspace'
      );
      expect(otherAfter.run.composition).toEqual({ publicationId: null, generation: 0 });
      expect(await dynamicStaticRuns.listActiveRunIds(10)).toContain(otherAfter.run.id);
      await queueCall(dynamicStaticRuns, otherAfter.run.id, 'other-static-call');
      expect(
        (
          await dynamicStaticRuns.claimDispatch({
            workerId: 'static-worker',
            leaseTtlMs: 1000,
            now: new Date()
          })
        )?.call.id
      ).toBe('other-static-call');
      await expect(submit(staticRuns, 'static-after-publish')).rejects.toBeInstanceOf(
        RunCompositionAdmissionError
      );
      const submission = new AgentRunService({
        store: staticRuns,
        scope: { tenantId: tenant, workspaceId: 'workspace' },
        authority: 'test',
        targets: []
      });
      await expect(
        submission.submit({ idempotencyKey: 'service-after-publish', prompt: 'hello' })
      ).resolves.toMatchObject({ outcome: 'refused', reason: 'missing_service' });
      expect(
        await staticRuns.getRunByIdempotency(
          { tenantId: tenant, workspaceId: 'workspace' },
          'service-after-publish'
        )
      ).toBeNull();
      await expect(
        submit(
          new PgRunStore(pool, {
            scope,
            localPublicationId: revision1.publicationId,
            scopeFor: executionCompositionScope
          }),
          'unowned-revision-one'
        )
      ).rejects.toBeInstanceOf(RunCompositionAdmissionError);
      const firstRuns = new PgRunStore(pool, {
        scope,
        localPublicationId: revision1.publicationId,
        scopeFor: executionCompositionScope,
        owner: { ownerId: oldOwner.ownerId, fence: oldOwner.fence }
      });
      await expect(
        submit(
          new PgRunStore(pool, {
            scope,
            localPublicationId: revision1.publicationId,
            scopeFor: executionCompositionScope,
            owner: { ownerId: oldApiOwner.ownerId, fence: oldApiOwner.fence }
          }),
          'api-owner-cannot-execute'
        )
      ).rejects.toBeInstanceOf(RunCompositionAdmissionError);
      await expect(
        submit(firstRuns, 'wrong-workspace', tenant, 'other-workspace')
      ).rejects.toBeInstanceOf(RunCompositionAdmissionError);
      await expect(
        submit(firstRuns, 'wrong-tenant', foreignTenant, 'workspace')
      ).rejects.toBeInstanceOf(RunCompositionAdmissionError);
      const firstRun = await submit(firstRuns, 'revision-one');
      expect(firstRun.run.composition).toEqual({
        publicationId: revision1.publicationId,
        generation: 1
      });
      expect(
        (
          await pool.query<{ composition_scope: string }>(
            'SELECT composition_scope FROM agent_runs WHERE id = $1',
            [firstRun.run.id]
          )
        ).rows[0]?.composition_scope
      ).toBe(scope);
      expect(await firstProcess.beginRelease(oldOwner, new Date())).toBe(false);
      await queueCall(firstRuns, firstRun.run.id, 'old-call');
      await expect(assertUnpublishedComposition(secondProcess, scope)).rejects.toThrow(
        'not prepared on this execution node'
      );
      const storedSecond = await secondProcess.get(revision2.publicationId);
      if (!storedSecond) throw new Error('Second publication was not retained');
      newOwner = await secondProcess.claim(
        scope,
        revision2.publicationId,
        'new-node',
        new Date(),
        60_000
      );
      newCandidate = await preparePublishedComposition(
        root,
        storedSecond,
        [localModule('1.0.1', artifact2.digest, 'version-two')],
        verifyArtifact
      );
      expect(activeFibers).toBe(2);
      expect(await secondProcess.ready(newOwner, new Date())).toBe(true);
      expect(
        await secondProcess.publish(scope, 0, revision2.publicationId, verifyArtifact, newApiOwner)
      ).toBeNull();
      expect(
        (
          await secondProcess.publish(
            scope,
            1,
            revision2.publicationId,
            verifyArtifact,
            newApiOwner
          )
        )?.generation
      ).toBe(2);
      // The same immutable code revision may be published in another composition
      // scope. Its earlier outbox entry must not block this scope's dispatch.
      foreignOwner = await secondProcess.claim(
        foreignScope,
        revision2.publicationId,
        'foreign-node',
        new Date(),
        60_000
      );
      expect(await secondProcess.ready(foreignOwner, new Date())).toBe(true);
      expect(
        (
          await secondProcess.publish(
            foreignScope,
            0,
            revision2.publicationId,
            verifyArtifact,
            foreignApiOwner
          )
        )?.generation
      ).toBe(1);
      const foreignRuns = new PgRunStore(pool, {
        scope: foreignScope,
        localPublicationId: revision2.publicationId,
        scopeFor: executionCompositionScope,
        owner: { ownerId: foreignOwner.ownerId, fence: foreignOwner.fence }
      });
      const foreignRun = await submit(foreignRuns, 'foreign-revision-two', foreignTenant);
      await queueCall(foreignRuns, foreignRun.run.id, 'foreign-call');
      expect(await submit(firstRuns, 'revision-one')).toMatchObject({
        outcome: 'duplicate',
        run: { id: firstRun.run.id }
      });
      await expect(submit(firstRuns, 'old-node-after-switch')).rejects.toBeInstanceOf(
        RunCompositionAdmissionError
      );
      const secondRuns = new PgRunStore(pool, {
        scope,
        localPublicationId: revision2.publicationId,
        scopeFor: executionCompositionScope,
        owner: { ownerId: newOwner.ownerId, fence: newOwner.fence }
      });
      const secondRun = await submit(secondRuns, 'revision-two');
      expect(secondRun.run.composition).toEqual({
        publicationId: revision2.publicationId,
        generation: 2
      });
      await expect(
        firstRuns.advanceDriver(secondRun.run.id, secondRun.run.driverVersion, {}, new Date())
      ).rejects.toBeInstanceOf(RunCompositionAdmissionError);
      expect(await firstProcess.beginRelease(oldOwner, new Date())).toBe(false);
      expect(await secondProcess.beginRelease(newOwner, new Date())).toBe(false);
      expect(await secondProcess.drain(newOwner, new Date())).toBe(true);
      expect(await secondProcess.isReady(newOwner, new Date())).toBe(false);
      expect(await submit(secondRuns, 'revision-two')).toMatchObject({
        outcome: 'duplicate',
        run: { id: secondRun.run.id }
      });
      await expect(
        secondProcess.publish(scope, 2, revision2.publicationId, verifyArtifact, newApiOwner)
      ).rejects.toThrow('no ready execution owner');
      await expect(submit(secondRuns, 'draining-node')).rejects.toBeInstanceOf(
        RunCompositionAdmissionError
      );
      expect(await secondRuns.listActiveRunIds(10)).toContain(secondRun.run.id);
      await queueCall(secondRuns, secondRun.run.id, 'new-call');
      const staleOwnerRuns = new PgRunStore(pool, {
        scope,
        localPublicationId: revision2.publicationId,
        scopeFor: executionCompositionScope,
        owner: { ownerId: newOwner.ownerId, fence: newOwner.fence + 1 }
      });
      await expect(submit(staleOwnerRuns, 'stale-owner')).rejects.toBeInstanceOf(
        RunCompositionAdmissionError
      );
      await expect(staleOwnerRuns.listActiveRunIds(10)).rejects.toBeInstanceOf(
        RunCompositionAdmissionError
      );
      await expect(
        staleOwnerRuns.claimDispatch({ workerId: 'stale', leaseTtlMs: 1000, now: new Date() })
      ).rejects.toBeInstanceOf(RunCompositionAdmissionError);
      expect(await firstRuns.listActiveRunIds(10)).toContain(firstRun.run.id);
      expect(await firstRuns.listActiveRunIds(10)).not.toContain(secondRun.run.id);
      expect(await secondRuns.listActiveRunIds(10)).toContain(secondRun.run.id);
      expect(await secondRuns.listActiveRunIds(10)).not.toContain(foreignRun.run.id);
      await expect(
        secondRuns.advanceDriver(foreignRun.run.id, foreignRun.run.driverVersion, {}, new Date())
      ).rejects.toBeInstanceOf(RunCompositionAdmissionError);
      expect(
        (
          await secondRuns.claimDispatch({
            workerId: 'new-worker',
            leaseTtlMs: 1000,
            now: new Date()
          })
        )?.call.id
      ).toBe('new-call');
      expect(
        (
          await foreignRuns.claimDispatch({
            workerId: 'foreign-worker',
            leaseTtlMs: 1000,
            now: new Date('2000-01-01T00:00:00.000Z')
          })
        )?.call.id
      ).toBe('foreign-call');
      expect(await secondRuns.recoverExpired({ now: new Date(), limit: 10 })).toEqual([]);
      expect((await foreignRuns.recoverExpired({ now: new Date(), limit: 10 })).length).toBe(1);
      expect(
        (
          await firstRuns.claimDispatch({
            workerId: 'old-worker',
            leaseTtlMs: 1000,
            now: new Date()
          })
        )?.call.id
      ).toBe('old-call');
      expect((await firstRuns.getRun(firstRun.run.id))?.composition).toEqual({
        publicationId: revision1.publicationId,
        generation: 1
      });
      expect((await firstProcess.get(revision1.publicationId))?.artifacts).toEqual(
        revision1.artifacts
      );
      expect(
        (await firstProcess.publish(scope, 2, revision1.publicationId, verifyArtifact, oldApiOwner))
          ?.generation
      ).toBe(3);
      expect((await secondProcess.head(scope)).publicationId).toBe(revision1.publicationId);
      expect((await submit(firstRuns, 'revision-one-rollback')).run.composition).toEqual({
        publicationId: revision1.publicationId,
        generation: 3
      });
      expect(await firstProcess.drain(oldOwner, new Date())).toBe(true);
      const unreadyOwner = await secondProcess.claim(
        scope,
        revision1.publicationId,
        'failed-candidate-node',
        new Date(),
        60_000
      );
      // This claim never served a Run. It can be compensated even though the
      // draining old owner still has bound Runs and no active replacement.
      expect(await secondProcess.beginRelease(unreadyOwner, new Date())).toBe(true);
      expect(await secondProcess.released(unreadyOwner, new Date())).toBe(true);
      expect(await secondProcess.beginRelease(newOwner, new Date())).toBe(false);
      expect(activeFibers).toBe(2);
      replacementSession = await prepareOwnedPublishedComposition({
        store: firstProcess,
        context: root,
        scope,
        publicationId: revision2.publicationId,
        ownerId: 'replacement-node',
        leaseTtlMs: 60_000,
        modules: [localModule('1.0.1', artifact2.digest, 'version-two')],
        verifyArtifact
      });
      const replacementOwner = replacementSession.claim;
      expect(await firstProcess.isReady(replacementOwner, new Date())).toBe(false);
      expect(await replacementSession.acknowledgeReady()).toBe(true);
      expect(await firstProcess.isReady(replacementOwner, new Date())).toBe(true);
      expect(activeFibers).toBe(3);
      expect(await secondProcess.beginRelease(newOwner, new Date())).toBe(true);
      expect(await secondProcess.renew(newOwner, new Date(), 60_000)).toBe(false);
      expect(
        (
          await pool.query<{ state: string }>(
            `SELECT state FROM plugin_composition_owners
              WHERE scope = $1 AND publication_id = $2 AND owner_id = $3`,
            [scope, newOwner.publicationId, newOwner.ownerId]
          )
        ).rows[0]?.state
      ).toBe('releasing');
      await expect(submit(secondRuns, 'releasing-node')).rejects.toBeInstanceOf(
        RunCompositionAdmissionError
      );
      await newCandidate.composition.dispose();
      newCandidate = null;
      expect(await secondProcess.released(newOwner, new Date())).toBe(true);
      newOwner = null;
      const replacementRuns = new PgRunStore(pool, {
        scope,
        localPublicationId: revision2.publicationId,
        scopeFor: executionCompositionScope,
        owner: { ownerId: replacementOwner.ownerId, fence: replacementOwner.fence }
      });
      expect(await replacementRuns.listActiveRunIds(10)).toContain(secondRun.run.id);
      await expect(secondRuns.listActiveRunIds(10)).rejects.toBeInstanceOf(
        RunCompositionAdmissionError
      );
      expect(activeFibers).toBe(2);
    } finally {
      await pool.query('DELETE FROM agent_attempts');
      await pool.query('DELETE FROM agent_outbox');
      await pool.query('DELETE FROM agent_calls');
      await pool.query('DELETE FROM agent_run_events');
      await pool.query('DELETE FROM agent_tasks');
      await pool.query('DELETE FROM agent_runs');
      for (const apiOwner of apiOwners.reverse()) {
        expect(await firstProcess.beginRelease(apiOwner, new Date())).toBe(true);
        expect(await firstProcess.released(apiOwner, new Date())).toBe(true);
      }
      if (newOwner) {
        expect(await secondProcess.beginRelease(newOwner, new Date())).toBe(true);
      }
      await newCandidate?.composition.dispose();
      if (newOwner) {
        expect(await secondProcess.released(newOwner, new Date())).toBe(true);
      }
      if (replacementSession) expect(await replacementSession.dispose()).toBe(true);
      if (oldOwner) {
        expect(await firstProcess.beginRelease(oldOwner, new Date())).toBe(true);
      }
      await oldCandidate?.composition.dispose();
      if (oldOwner) {
        expect(await firstProcess.released(oldOwner, new Date())).toBe(true);
      }
      if (foreignOwner) {
        expect(await secondProcess.beginRelease(foreignOwner, new Date())).toBe(true);
        expect(await secondProcess.released(foreignOwner, new Date())).toBe(true);
      }
      expect(activeFibers).toBe(0);
      await pool.query('DELETE FROM plugin_composition_heads WHERE scope IN ($1, $2)', [
        scope,
        foreignScope
      ]);
      await pool.query('DELETE FROM plugin_composition_owners WHERE scope IN ($1, $2)', [
        scope,
        foreignScope
      ]);
      await pool.query(
        'DELETE FROM plugin_composition_artifact_pins WHERE publication_id IN ($1, $2)',
        [revision1.publicationId, revision2.publicationId]
      );
      await pool.query(
        'DELETE FROM plugin_composition_publications WHERE publication_id IN ($1, $2)',
        [revision1.publicationId, revision2.publicationId]
      );
      await artifacts.remove(scope, artifact1.artifactId);
      await artifacts.remove(scope, artifact2.artifactId);
      await dropTestSchema(pool, schema);
    }
  }
);
