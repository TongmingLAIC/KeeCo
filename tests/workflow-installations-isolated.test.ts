import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import Fastify from 'fastify';
import { loadConfig } from '@keeco/config';
import { SqliteDatabase, createPool, migrate, postgresEngine } from '@keeco/storage';
import { personalDataOwnerId } from '@keeco/identity/portable';
import { isEntityId, newEntityId } from '@keeco/ids';
import {
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  WorkflowInstallationService,
  InMemoryAgentPlatformStore,
  type AgentPlatformStore,
  SqlAgentPlatformStore,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { definition, start, end, literal, edge } from './helpers/graph-driver-fixtures.js';
import { registerWorkflowInstallationRoutes } from '../apps/api/src/workflow-installations.js';

// Real persistence and publication metadata, not execution or a model substitute.
for (const driver of ['sqlite', 'postgres'] as const) {
  const test = driver === 'postgres' && !existsSync('.local/test-database.yaml') ? it.skip : it;
  test(`${driver}: owner-scoped workflow release selection, CAS, removal, revocation and reopen`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-installation-'));
    const cleanup: (() => Promise<unknown>)[] = [() => rm(root, { recursive: true, force: true })];
    const failures: unknown[] = [];
    try {
      let store: AgentPlatformStore;
      let reopen: () => Promise<AgentPlatformStore>;
      if (driver === 'sqlite') {
        let db = await SqliteDatabase.open(join(root, 'installations.sqlite'));
        cleanup.push(() => db.close());
        store = await openSqliteAgentPlatformStore(db);
        reopen = async () => {
          await db.close();
          db = await SqliteDatabase.open(join(root, 'installations.sqlite'));
          return openSqliteAgentPlatformStore(db);
        };
      } else {
        const config = await loadConfig('.local/test-database.yaml');
        if (!config.database) throw new Error('Isolated database required');
        const schema = `workflow_installations_${randomBytes(6).toString('hex')}`;
        const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
        cleanup.push(async () => {
          await dropTestSchema(pool, schema);
          await pool.end();
        });
        await migrate(pool, resolve('migrations'), schema);
        store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        });
        reopen = async () =>
          new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
            personalDataOwner: 'accountId'
          });
      }
      const tenantId = newEntityId();
      const createActor = () => ({
        ...(driver === 'sqlite' ? { ownerId: newEntityId() } : { accountId: newEntityId() }),
        tenantId,
        subjectId: newEntityId()
      });
      const actor = createActor();
      const peer = createActor();
      const actorId = personalDataOwnerId(actor);
      const peerId = personalDataOwnerId(peer);
      let authorized = true;
      const seen: string[] = [];
      const authority = {
        authorize: async (current: typeof actor, target: { operation: string }) => {
          seen.push(`${personalDataOwnerId(current)}:${current.subjectId}:${target.operation}`);
          return authorized;
        }
      };
      let service = new WorkflowInstallationService(store, authority);
      const authoring = new WorkflowAuthoringService(store);
      let lifecycle = new WorkflowLifecycleService(store);
      const source = (value: string) =>
        definition([start(), end(literal(value))], [edge('start', 'end')]);
      const { workflow } = await authoring.createWorkflow({
        tenantId: actor.tenantId,
        actor: actor.subjectId,
        name: 'Account workflow',
        spec: source('first')
      });
      const publish = async (tenantId: string, workflowId: string) => {
        const identity = { tenantId, workflowId, actor: actor.subjectId };
        const { candidate } = await lifecycle.createCandidate(identity);
        await lifecycle.recordValidation({ ...identity, candidateId: candidate.id });
        const admission = await lifecycle.admitCandidate({
          ...identity,
          candidateId: candidate.id
        });
        expect(admission.decision.outcome).toBe('approved');
        return lifecycle.publishRelease({
          ...identity,
          revisionId: admission.revision!.id,
          channel: 'stable',
          environmentId: newEntityId()
        });
      };
      const first = await publish(actor.tenantId, workflow.id);
      authorized = false;
      await expect(service.install(actor, workflow.id, first.release.id)).rejects.toMatchObject({
        code: 'workflow_installation_not_authorized'
      });
      expect(await service.list(actorId)).toEqual([]);
      authorized = true;
      const races = await Promise.allSettled([
        service.install(actor, workflow.id, first.release.id),
        service.install(actor, workflow.id, first.release.id)
      ]);
      expect(races.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
      expect(races.find((row) => row.status === 'rejected')).toMatchObject({
        reason: { code: 'workflow_installation_conflict' }
      });
      const initial = (await service.list(actorId))[0]!;
      expect(isEntityId(initial.id)).toBe(true);
      const peerInstall = await service.install(peer, workflow.id, first.release.id);
      expect(peerInstall.id).not.toBe(initial.id);
      // Transport boundary with explicit test identity adapter; actual local identity
      // and execution are covered by local-workflow-plugin-isolated.test.ts.
      const app = Fastify();
      cleanup.push(() => app.close());
      registerWorkflowInstallationRoutes(app, {
        service,
        resolveActor: async (request) =>
          request.headers['x-test-subject'] === actorId
            ? actor
            : request.headers['x-test-subject'] === peerId
              ? peer
              : null
      });
      const path = '/api/self/v1/workflow-installations';
      const request = async (url: string, payload?: Record<string, unknown>, accountId = actorId) =>
        app.inject({
          method: payload ? 'POST' : 'GET',
          url,
          headers: { 'x-test-subject': accountId },
          ...(payload ? { payload } : {})
        });
      expect((await app.inject({ method: 'GET', url: path })).statusCode).toBe(401);
      expect(
        (
          await request(path, {
            workflowId: workflow.id,
            releaseId: first.release.id,
            accountId: peerId
          })
        ).statusCode
      ).toBe(400);
      expect((await request(`${path}?accountId=${peerId}`)).statusCode).toBe(400);
      expect((await request(`${path}?cursor=not-a-uuid`)).statusCode).toBe(400);
      expect((await request(`${path}/${initial.id}`, undefined, peerId)).statusCode).toBe(404);
      expect(
        (await request(`${path}/${initial.id}/remove`, { expectedVersion: 1 }, peerId)).statusCode
      ).toBe(404);
      expect(
        (await request(`${path}/${initial.id}/remove`, { expectedVersion: 0 })).statusCode
      ).toBe(400);
      expect(
        (
          await request(`${path}/${initial.id}/update`, {
            expectedVersion: 9,
            releaseId: first.release.id
          })
        ).statusCode
      ).toBe(409);
      expect((await request(path)).json().data.map((item: { id: string }) => item.id)).toEqual([
        initial.id
      ]);
      await expect(service.get(peerId, initial.id)).rejects.toMatchObject({
        code: 'workflow_installation_not_found'
      });
      await expect(service.remove(peerId, initial.id, 1)).rejects.toMatchObject({
        code: 'workflow_installation_not_found'
      });
      const priorPin = await service.resolve(actor, initial.id, 1);
      const draft = await authoring.getDraft(actor.tenantId, workflow.id);
      await authoring.saveDraft({
        tenantId: actor.tenantId,
        workflowId: workflow.id,
        actor: actor.subjectId,
        expectedVersion: draft.version,
        spec: source('second')
      });
      const second = await publish(actor.tenantId, workflow.id);
      expect(second.runtimeRevision.id).not.toBe(first.runtimeRevision.id);
      expect((await service.resolve(actor, initial.id, 1)).runtime.id).toBe(
        first.runtimeRevision.id
      );
      const updates = await Promise.allSettled([
        service.update(actor, initial.id, 1, second.release.id),
        service.update(actor, initial.id, 1, second.release.id)
      ]);
      expect(updates.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
      expect(updates.find((row) => row.status === 'rejected')).toMatchObject({
        reason: { code: 'workflow_installation_conflict' }
      });
      const updated = await service.get(actorId, initial.id);
      expect(updated.version).toBe(2);
      expect(updated.id).toBe(initial.id);
      expect((await service.resolve(actor, initial.id, 2)).runtime.id).toBe(
        second.runtimeRevision.id
      );
      expect(priorPin.runtime.id).toBe(first.runtimeRevision.id);
      expect(
        (await store.getWorkflowRuntimeRevision(actor.tenantId, priorPin.runtime.id))
          ?.runtimeRevisionDigest
      ).toBe(priorPin.runtime.runtimeRevisionDigest);
      await expect(service.resolve(actor, initial.id, 1)).rejects.toMatchObject({
        code: 'workflow_installation_conflict'
      });
      await expect(
        store.putWorkflowInstallation({ ...updated, id: newEntityId(), version: 3 }, 2)
      ).rejects.toMatchObject({ code: 'workflow_installation_conflict' });
      const otherTenant = newEntityId();
      const { workflow: otherWorkflow } = await authoring.createWorkflow({
        tenantId: otherTenant,
        actor: actor.subjectId,
        name: 'Other resource scope',
        spec: source('other')
      });
      const otherRelease = await publish(otherTenant, otherWorkflow.id);
      const otherInstallation = await service.install(
        { ...actor, tenantId: otherTenant },
        otherWorkflow.id,
        otherRelease.release.id
      );
      const page = await service.list(actorId, { limit: 1 });
      const next = await service.list(actorId, { limit: 1, beforeId: page[0]!.id });
      expect(new Set([...page, ...next].map((row) => row.id))).toEqual(
        new Set([initial.id, otherInstallation.id])
      );
      await expect(
        service.update(actor, initial.id, 2, otherRelease.release.id)
      ).rejects.toMatchObject({ code: 'workflow_release_not_found' });
      authorized = false;
      await expect(service.resolve(actor, initial.id, 2)).rejects.toMatchObject({
        code: 'workflow_installation_not_authorized'
      });
      const removed = await service.remove(actorId, initial.id, 2);
      expect(removed.status).toBe('removed');
      expect((await service.list(actorId)).map((row) => row.id)).toEqual([otherInstallation.id]);
      expect(await service.list(actorId, { includeRemoved: true })).toHaveLength(2);
      await expect(service.resolve(actor, initial.id, 3)).rejects.toMatchObject({
        code: 'workflow_installation_removed'
      });
      store = await reopen();
      service = new WorkflowInstallationService(store, authority);
      lifecycle = new WorkflowLifecycleService(store);
      expect(await service.get(actorId, initial.id)).toEqual(removed);
      authorized = true;
      const reinstalled = await service.update(actor, initial.id, 3, second.release.id);
      expect(reinstalled.id).toBe(initial.id);
      expect(reinstalled.version).toBe(4);
      await lifecycle.revokeRelease({
        tenantId: actor.tenantId,
        workflowId: workflow.id,
        releaseId: second.release.id,
        reasonCode: 'withdrawn',
        actor: actor.subjectId
      });
      await expect(service.resolve(actor, initial.id, 4)).rejects.toMatchObject({
        code: 'agent_release_revoked'
      });
      await expect(service.update(actor, initial.id, 4, second.release.id)).rejects.toMatchObject({
        code: 'agent_release_revoked'
      });
      expect((await service.resolve(peer, peerInstall.id, 1)).runtime.id).toBe(
        first.runtimeRevision.id
      );
      expect(seen).toContain(`${actorId}:${actor.subjectId}:run`);
    } catch (error) {
      failures.push(error);
    } finally {
      for (const close of cleanup.reverse()) {
        try {
          await close();
        } catch (error) {
          failures.push(error);
        }
      }
    }
    if (failures.length)
      throw new AggregateError(failures, 'Workflow installation isolation check failed');
  }, 90_000);
}

it('reads schema 1 checkpoints without installations and writes the current checkpoint without losing prior resources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-installation-upgrade-'));
  const db = await SqliteDatabase.open(join(root, 'state.sqlite'));
  try {
    const memory = new InMemoryAgentPlatformStore();
    const actor = { ownerId: newEntityId(), tenantId: newEntityId(), subjectId: newEntityId() };
    const { workflow } = await new WorkflowAuthoringService(memory).createWorkflow({
      tenantId: actor.tenantId,
      actor: actor.subjectId,
      name: 'Existing workflow',
      spec: definition([start(), end(literal('existing'))], [edge('start', 'end')])
    });
    const maps = memory.snapshot();
    delete maps.workflowInstallations;
    const snapshotId = newEntityId();
    const old = deflateRawSync(serialize({ schema: 1, maps })).toString('base64');
    await openSqliteAgentPlatformStore(db);
    await db.query('INSERT INTO agent_platform_state_chunks VALUES(?,?,?)', [snapshotId, 0, old]);
    await db.query('INSERT INTO agent_platform_state VALUES(1,1,?)', [`ref:${snapshotId}`]);
    // Opening moves the checkpoint's workflows into their table.
    const store = await openSqliteAgentPlatformStore(db);
    const stored = { i18n: { defaultLocale: 'zh-CN', translations: {} }, ...workflow };
    expect(await store.getWorkflow(actor.tenantId, workflow.id)).toEqual(stored);
    expect(await store.listWorkflowInstallations(actor.ownerId)).toEqual([]);
    const record = {
      id: newEntityId(),
      ownerId: actor.ownerId,
      tenantId: actor.tenantId,
      workflowId: workflow.id,
      releaseId: newEntityId(),
      runtimeRevisionId: newEntityId(),
      runtimeRevisionDigest: `sha256:${'a'.repeat(64)}`,
      status: 'installed' as const,
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date()
    };
    // Storage-format check only. Publication/permission validity is tested above
    // through WorkflowInstallationService, not inferred from this raw store write.
    const { ownerId, ...withoutOwner } = record;
    await expect(
      store.putWorkflowInstallation({ ...withoutOwner, accountId: ownerId }, null)
    ).rejects.toMatchObject({ code: 'agent_invalid' });
    await store.putWorkflowInstallation(record, null);
    const head = (await db.query('SELECT state FROM agent_platform_state')).rows[0]!;
    const chunks = (
      await db.query(
        'SELECT bytes FROM agent_platform_state_chunks WHERE snapshot_id=? ORDER BY ordinal',
        [String(head.state).slice(4)]
      )
    ).rows;
    const saved = deserialize(
      inflateRawSync(Buffer.from(chunks.map((row) => row.bytes).join(''), 'base64'))
    );
    expect(saved.schema).toBe(13);
    const reopened = await openSqliteAgentPlatformStore(db);
    expect(await reopened.getWorkflow(actor.tenantId, workflow.id)).toEqual(stored);
    expect(await reopened.getWorkflowInstallation(actor.ownerId, record.id)).toEqual(record);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
