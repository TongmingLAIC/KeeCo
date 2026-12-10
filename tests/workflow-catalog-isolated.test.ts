import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { SqliteDatabase, createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  type AgentPlatformStore,
  SqlAgentPlatformStore,
  openSqliteAgentPlatformStore
} from '@keeco/agent-platform';
import { registerWorkflowCatalogRoutes } from '../apps/api/src/workflow-catalog.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

// Storage and publication metadata only. No workflow execution or model substitute.
const databaseConfig = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
for (const driver of ['sqlite', 'postgres'] as const) {
  const test = driver === 'postgres' && !existsSync(databaseConfig) ? it.skip : it;
  test(`${driver}: real catalog pages, owner isolation, publication and revocation`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-workflow-catalog-'));
    const cleanup: (() => Promise<unknown>)[] = [() => rm(root, { recursive: true, force: true })];
    try {
      let store: AgentPlatformStore;
      if (driver === 'sqlite') {
        const db = await SqliteDatabase.open(join(root, 'catalog.sqlite'));
        cleanup.push(() => db.close());
        store = await openSqliteAgentPlatformStore(db);
      } else {
        const config = await loadConfig(databaseConfig);
        if (!config.database) throw new Error('Isolated test database required');
        const schema = `workflow_catalog_${randomBytes(6).toString('hex')}`;
        const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
        cleanup.push(async () => {
          await dropTestSchema(pool, schema);
          await pool.end();
        });
        await migrate(pool, resolve('migrations'), schema);
        store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
          personalDataOwner: 'accountId'
        });
      }
      const service = new WorkflowAuthoringService(store);
      const lifecycle = new WorkflowLifecycleService(store);
      const actor = { tenantId: newEntityId(), userId: newEntityId() };
      const other = newEntityId();
      const ids: string[] = [];
      const spec = {
        apiVersion: 'workflow.tlaic.io/v1alpha1',
        kind: 'Workflow',
        metadata: { key: 'catalog-record', name: 'Catalog record', tags: ['catalog'] },
        graph: { nodes: [{ id: 'extract', kind: 'tool', name: 'Extract' }], controlEdges: [] },
        triggerContract: { triggers: [{ id: 'manual', kind: 'manual' }] }
      };
      for (let index = 0; index < 205; index++) {
        const { workflow } = await service.createWorkflow({
          tenantId: actor.tenantId,
          actor: actor.userId,
          name: `Workflow ${index}`,
          spec
        });
        ids.push(workflow.id);
      }
      const { workflow: peer } = await service.createWorkflow({
        tenantId: actor.tenantId,
        actor: other,
        name: 'Other owner'
      });
      await service.createWorkflow({
        tenantId: newEntityId(),
        actor: actor.userId,
        name: 'Foreign tenant'
      });
      const app = Fastify();
      cleanup.push(() => app.close());
      let signedIn = true,
        manager = false;
      registerWorkflowCatalogRoutes(app, {
        service,
        lifecycle,
        resolveActor: () => (signedIn ? actor : null),
        canManage: async () => manager
      });
      const found: string[] = [];
      let cursor: string | null = null;
      do {
        const response = await app.inject({
          url: '/api/self/v1/workflows?pageSize=80' + (cursor ? '&cursor=' + cursor : '')
        });
        expect(response.statusCode).toBe(200);
        const page: { data: { id: string }[]; nextCursor: string | null } = response.json();
        found.push(...page.data.map((row: { id: string }) => row.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(new Set(found).size).toBe(205);
      expect(found).toEqual([...ids].sort().reverse());
      expect(found).not.toContain(peer.id);
      manager = true;
      const managed = (await app.inject({ url: '/api/self/v1/workflows?pageSize=1' })).json();
      expect(managed.data[0].id).toBe(peer.id);
      manager = false;
      const afterRevocation = (
        await app.inject({ url: '/api/self/v1/workflows?pageSize=80&cursor=' + managed.nextCursor })
      ).json();
      expect(
        afterRevocation.data.every((row: { createdBy: string }) => row.createdBy === actor.userId)
      ).toBe(true);
      const scoped = (
        await app.inject({ url: '/api/self/v1/workflows?tid=foreign&pageSize=1' })
      ).json();
      expect(scoped.data[0].createdBy).toBe(actor.userId);
      expect(scoped.data[0].graph).toEqual({ nodeCount: 1, kinds: [{ kind: 'tool', count: 1 }] });
      expect(scoped.data[0].releaseStatus).toBe('not_released');
      const workflowId = ids.at(-1)!;
      const { candidate } = await lifecycle.createCandidate({
        tenantId: actor.tenantId,
        workflowId,
        actor: actor.userId
      });
      await lifecycle.recordValidation({
        tenantId: actor.tenantId,
        workflowId,
        candidateId: candidate.id,
        actor: actor.userId
      });
      const admission = await lifecycle.admitCandidate({
        tenantId: actor.tenantId,
        workflowId,
        candidateId: candidate.id,
        actor: actor.userId
      });
      expect(admission.decision.outcome).toBe('approved');
      const publication = await lifecycle.publishRelease({
        tenantId: actor.tenantId,
        workflowId,
        revisionId: admission.revision!.id,
        channel: 'stable',
        environmentId: newEntityId(),
        actor: actor.userId
      });
      expect(
        (await app.inject({ url: '/api/self/v1/workflows?pageSize=1' })).json().data[0]
          .releaseStatus
      ).toBe('stable');
      expect(
        (await app.inject({ url: '/api/self/v1/workflows?pageSize=1' })).json().data[0]
      ).toMatchObject({
        installable: true,
        latestRelease: { id: publication.release.id, channel: 'stable' }
      });
      await lifecycle.revokeRelease({
        tenantId: actor.tenantId,
        workflowId,
        releaseId: publication.release.id,
        reasonCode: 'withdrawn',
        actor: actor.userId
      });
      expect(
        (await app.inject({ url: '/api/self/v1/workflows?pageSize=1' })).json().data[0]
          .releaseStatus
      ).toBe('revoked');
      expect(
        (await app.inject({ url: '/api/self/v1/workflows?pageSize=1' })).json().data[0]
      ).toMatchObject({ installable: false, latestRelease: null });
      expect((await app.inject({ url: '/api/self/v1/workflows?cursor=invalid' })).statusCode).toBe(
        400
      );
      signedIn = false;
      expect(
        (await app.inject({ url: '/api/self/v1/workflows?cursor=' + managed.nextCursor }))
          .statusCode
      ).toBe(401);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  }, 180000);
}

it('does not present an unmounted workflow authority as an empty catalog', async () => {
  const app = Fastify();
  registerWorkflowCatalogRoutes(app, {
    resolveActor: () => ({ tenantId: newEntityId(), userId: newEntityId() }),
    canManage: async () => false
  });
  try {
    expect((await app.inject({ url: '/api/self/v1/workflows' })).statusCode).toBe(501);
  } finally {
    await app.close();
  }
});
