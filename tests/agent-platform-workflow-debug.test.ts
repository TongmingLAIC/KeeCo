import { postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';
import { openThrowawaySqliteAgentPlatform } from './helpers/sqlite-agent-platform.js';
import {
  AgentPlatformError,
  InMemoryAgentPlatformStore,
  WorkflowAuthoringService,
  WorkflowDebugService,
  isDebugRevisionExpired,
  WORKFLOW_DEBUG_MANUAL_TRIGGER_ID,
  WORKFLOW_DEBUG_TTL_MS,
  type AgentPlatformStore,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';

/**
 * P12c batch 5 workflow debug contract: debug snapshots pin (behavior, view,
 * canonical spec); compile mints a debug runtime revision bound to the pin
 * with real digests, 24h TTL and manual/http-only triggers. Runs identically
 * against the in-memory and PostgreSQL adapters.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const SPEC = {
  apiVersion: 'workflow.tlaic.io/v1alpha1',
  kind: 'Workflow',
  metadata: { key: 'etl-daily', name: 'ETL Daily' },
  graph: { nodes: [{ id: 'n1', kind: 'tool', name: 'Extract' }], controlEdges: [] },
  triggerContract: {
    triggers: [
      { id: 't1', kind: 'schedule', schedule: { cron: '17 9 * * *', timezone: 'Asia/Shanghai' } }
    ]
  }
};

const SPEC_HTTP = {
  ...SPEC,
  triggerContract: {
    triggers: [{ id: 'web', kind: 'http', http: { method: 'POST', path: '/hooks/etl' } }]
  }
};

const INVALID_SPEC = { ...SPEC, metadata: { key: '', name: 'ETL Daily' } };

interface Harness {
  authoring: WorkflowAuthoringService;
  debug: WorkflowDebugService;
  store: AgentPlatformStore;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(AgentPlatformError);
  expect((error as AgentPlatformError).code).toBe(code);
}

async function createdWorkflow(h: Harness, spec: unknown = SPEC, tenantId = 't1') {
  const { workflow } = await h.authoring.createWorkflow({
    tenantId,
    name: 'ETL Daily',
    actor: 'author-1',
    spec
  });
  return workflow;
}

function contractSuite(label: string, make: () => Promise<Harness>): void {
  describe(`workflow debug (${label})`, () => {
    it('mints and replays debug snapshots', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      const first = await h.debug.createDebugSnapshot({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      expect(first.created).toBe(true);
      expect(first.snapshot.purpose).toBe('debug');
      expect(first.snapshot.canonicalSpec).toBeDefined();
      const replay = await h.debug.createDebugSnapshot({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      expect(replay.created).toBe(false);
      expect(replay.snapshot.id).toBe(first.snapshot.id);
    });

    it('refuses to snapshot a semantically invalid draft', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      await h.authoring.saveDraft({
        tenantId: 't1',
        workflowId: workflow.id,
        expectedVersion: 1,
        spec: INVALID_SPEC,
        actor: 'author-1'
      });
      await expectCode(
        h.debug.createDebugSnapshot({ tenantId: 't1', workflowId: workflow.id, actor: 'a' }),
        'agent_spec_not_valid'
      );
    });

    it('compiles a revision bound to the pinned spec with real digests and TTL', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      const { snapshot } = await h.debug.createDebugSnapshot({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      // Move the draft on after snapshotting — the compile must still bind
      // to the pinned spec, not the moved-on draft.
      await h.authoring.saveDraft({
        tenantId: 't1',
        workflowId: workflow.id,
        expectedVersion: 1,
        spec: { ...SPEC, metadata: { key: 'etl-daily', name: 'ETL Nightly' } },
        actor: 'author-1'
      });
      const compiled = await h.debug.compileDebugRuntimeRevision({
        tenantId: 't1',
        workflowId: workflow.id,
        snapshotId: snapshot.id,
        actor: 'author-1'
      });
      expect(compiled.created).toBe(true);
      expect(compiled.revision.snapshotId).toBe(snapshot.id);
      expect(compiled.revision.behaviorDigest).toBe(snapshot.behaviorDigest);
      expect(compiled.revision.revisionDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(compiled.revision.planDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      // Schedule-only spec → the default manual trigger is synthesized.
      expect(compiled.revision.triggers).toEqual([
        { triggerId: WORKFLOW_DEBUG_MANUAL_TRIGGER_ID, kind: 'manual' }
      ]);
      const ttlMs = compiled.revision.expiresAt.getTime() - compiled.revision.createdAt.getTime();
      expect(ttlMs).toBe(WORKFLOW_DEBUG_TTL_MS);
      expect(isDebugRevisionExpired(compiled.revision, compiled.revision.createdAt)).toBe(false);
      expect(
        isDebugRevisionExpired(
          compiled.revision,
          new Date(compiled.revision.createdAt.getTime() + WORKFLOW_DEBUG_TTL_MS)
        )
      ).toBe(true);

      // Compile replay: unchanged snapshot + environment → same row.
      const replay = await h.debug.compileDebugRuntimeRevision({
        tenantId: 't1',
        workflowId: workflow.id,
        snapshotId: snapshot.id,
        actor: 'author-1'
      });
      expect(replay.created).toBe(false);
      expect(replay.revision.id).toBe(compiled.revision.id);
      // A different environment is a different compile.
      const other = await h.debug.compileDebugRuntimeRevision({
        tenantId: 't1',
        workflowId: workflow.id,
        snapshotId: snapshot.id,
        environmentId: 'env-staging',
        actor: 'author-1'
      });
      expect(other.created).toBe(true);
      expect(other.revision.revisionDigest).not.toBe(compiled.revision.revisionDigest);
    });

    it('projects only manual/http triggers from the pinned spec', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h, SPEC_HTTP);
      const { snapshot } = await h.debug.createDebugSnapshot({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      const compiled = await h.debug.compileDebugRuntimeRevision({
        tenantId: 't1',
        workflowId: workflow.id,
        snapshotId: snapshot.id,
        actor: 'author-1'
      });
      expect(compiled.revision.triggers).toEqual([{ triggerId: 'web', kind: 'http' }]);
    });

    it('closes debug reads across tenants', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      const { snapshot } = await h.debug.createDebugSnapshot({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      const compiled = await h.debug.compileDebugRuntimeRevision({
        tenantId: 't1',
        workflowId: workflow.id,
        snapshotId: snapshot.id,
        actor: 'author-1'
      });
      await expectCode(
        h.debug.createDebugSnapshot({ tenantId: 't2', workflowId: workflow.id, actor: 'a' }),
        'workflow_not_found'
      );
      await expectCode(
        h.debug.compileDebugRuntimeRevision({
          tenantId: 't2',
          workflowId: workflow.id,
          snapshotId: snapshot.id,
          actor: 'a'
        }),
        'workflow_not_found'
      );
      await expectCode(
        h.debug.getDebugRuntimeRevision('t2', compiled.revision.id),
        'workflow_runtime_revision_not_found'
      );
    });
  });
}

contractSuite('memory', async () => {
  const store = new InMemoryAgentPlatformStore();
  return {
    authoring: new WorkflowAuthoringService(store),
    debug: new WorkflowDebugService(store),
    store
  };
});

contractSuite('sqlite', async () => {
  const store = await openThrowawaySqliteAgentPlatform(cleanup);
  return {
    authoring: new WorkflowAuthoringService(store),
    debug: new WorkflowDebugService(store),
    store
  };
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('workflow debug (PostgreSQL)', () => {
  async function makePg(): Promise<Harness> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const pool = await openMigratedTestPool(fileConfig.database, cleanup);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    return {
      authoring: new WorkflowAuthoringService(store),
      debug: new WorkflowDebugService(store),
      store
    };
  }

  contractSuite('pg', makePg);

  it('enforces revision digest uniqueness at the database level', async () => {
    const h = await makePg();
    const workflow = await createdWorkflow(h);
    const { snapshot } = await h.debug.createDebugSnapshot({
      tenantId: 't1',
      workflowId: workflow.id,
      actor: 'author-1'
    });
    const compiled = await h.debug.compileDebugRuntimeRevision({
      tenantId: 't1',
      workflowId: workflow.id,
      snapshotId: snapshot.id,
      actor: 'author-1'
    });
    // The service replays by digest; the store itself stays strict on ids.
    await expect(
      h.store.insertWorkflowDebugRevision({ ...compiled.revision, id: 'wdbg_conflict' })
    ).resolves.toBeNull();
  });
});
