import { migrateAssetRecord } from '@keeco/contracts';
import { randomBytes } from 'node:crypto';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { openThrowawaySqliteAgentPlatform } from './helpers/sqlite-agent-platform.js';

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  AgentPlatformError,
  InMemoryAgentPlatformStore,
  WorkflowAuthoringService,
  emptyEditorDocument,
  type AgentPlatformStore,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';

/**
 * P12c batch 1 workflow authoring contract: idempotent create triple
 * (workflow + draft + editor document), legacy Rename metadata CAS, draft /
 * editor CAS, and append-only revision pins. Runs identically against the
 * in-memory and PostgreSQL adapters.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const VALID_SPEC = {
  apiVersion: 'workflow.tlaic.io/v1alpha1',
  kind: 'Workflow',
  metadata: {
    key: 'etl-daily',
    name: 'ETL Daily',
    nameZh: '每日提取',
    nameEn: 'Daily extraction',
    descriptionZh: '定时提取数据',
    descriptionEn: 'Extract data on schedule'
  },
  graph: { nodes: [{ id: 'n1', kind: 'tool', name: 'Extract' }], controlEdges: [] },
  triggerContract: {
    triggers: [
      { id: 't1', kind: 'schedule', schedule: { cron: '17 9 * * *', timezone: 'Asia/Shanghai' } }
    ]
  }
};

// Structurally parseable but semantically invalid: metadata.key is empty, so
// canonicalization (and therefore pinning) must refuse it.
const INVALID_SPEC = {
  ...VALID_SPEC,
  metadata: { key: '', name: 'ETL Daily' }
};

interface Harness {
  service: WorkflowAuthoringService;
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

async function createdWorkflow(h: Harness, tenantId = 't1') {
  const { workflow } = await h.service.createWorkflow({
    tenantId,
    name: 'ETL Daily',
    actor: 'author-1',
    spec: VALID_SPEC
  });
  return workflow;
}

function contractSuite(label: string, make: () => Promise<Harness>): void {
  describe(`workflow authoring (${label})`, () => {
    it('creates the workflow + draft + editor document triple', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      expect(workflow.version).toBe(1);
      const draft = await h.service.getDraft('t1', workflow.id);
      expect(draft.workflowId).toBe(workflow.id);
      expect(draft.version).toBe(1);
      expect(draft.spec.metadata).toMatchObject(migrateAssetRecord(VALID_SPEC.metadata));
      const editor = await h.service.getEditorDocument('t1', workflow.id);
      expect(editor.workflowId).toBe(workflow.id);
      expect(editor.draftId).toBe(draft.id);
      expect(editor.viewVersion).toBe(1);
      const listed = await h.service.listWorkflows('t1');
      expect(listed.map((w) => w.id)).toContain(workflow.id);
    });

    it('replays an identical create and rejects a divergent fingerprint', async () => {
      const h = await make();
      const first = await h.service.createWorkflow({
        tenantId: 't1',
        name: 'ETL Daily',
        actor: 'author-1',
        spec: VALID_SPEC,
        idempotencyKey: 'create-1'
      });
      expect(first.replayed).toBe(false);
      const replay = await h.service.createWorkflow({
        tenantId: 't1',
        name: 'ETL Daily',
        actor: 'author-1',
        spec: VALID_SPEC,
        idempotencyKey: 'create-1'
      });
      expect(replay.replayed).toBe(true);
      expect(replay.workflow.id).toBe(first.workflow.id);
      await expectCode(
        h.service.createWorkflow({
          tenantId: 't1',
          name: 'Other',
          actor: 'author-1',
          spec: { ...VALID_SPEC, metadata: { key: 'other', name: 'Other' } },
          idempotencyKey: 'create-1'
        }),
        'agent_idempotency_conflict'
      );
    });

    it('renames with metadata CAS and legacy name hygiene', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      const renamed = await h.service.renameWorkflow({
        tenantId: 't1',
        workflowId: workflow.id,
        expectedVersion: 1,
        name: 'ETL Nightly',
        actor: 'author-2'
      });
      expect(renamed.name).toBe('ETL Nightly');
      expect(renamed.version).toBe(2);
      await expectCode(
        h.service.renameWorkflow({
          tenantId: 't1',
          workflowId: workflow.id,
          expectedVersion: 1,
          name: 'Stale',
          actor: 'author-2'
        }),
        'agent_version_conflict'
      );
      await expectCode(
        h.service.renameWorkflow({
          tenantId: 't1',
          workflowId: workflow.id,
          expectedVersion: 2,
          name: 'x'.repeat(257),
          actor: 'author-2'
        }),
        'agent_invalid'
      );
      await expectCode(
        h.service.renameWorkflow({
          tenantId: 't1',
          workflowId: workflow.id,
          expectedVersion: 2,
          name: 'bad\tname',
          actor: 'author-2'
        }),
        'agent_invalid'
      );
    });

    it('saves drafts under CAS and refuses foreign spec identities', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      const before = await h.service.getDraft('t1', workflow.id);
      const saved = await h.service.saveDraft({
        tenantId: 't1',
        workflowId: workflow.id,
        expectedVersion: 1,
        spec: { ...VALID_SPEC, metadata: { key: 'etl-daily', name: 'ETL Daily v2' } },
        actor: 'author-2'
      });
      expect(saved.version).toBe(2);
      expect(saved.digest).not.toBe(before.digest);
      await expectCode(
        h.service.saveDraft({
          tenantId: 't1',
          workflowId: workflow.id,
          expectedVersion: 1,
          spec: VALID_SPEC,
          actor: 'author-2'
        }),
        'agent_version_conflict'
      );
      await expectCode(
        h.service.saveDraft({
          tenantId: 't1',
          workflowId: workflow.id,
          expectedVersion: 2,
          spec: { ...VALID_SPEC, apiVersion: 'agent.tlaic.io/v1alpha1', kind: 'Agent' },
          actor: 'author-2'
        }),
        'agent_invalid'
      );
    });

    it('saves editor documents under view CAS and enforces zoom hygiene', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      const document = emptyEditorDocument();
      const saved = await h.service.saveEditorDocument({
        tenantId: 't1',
        workflowId: workflow.id,
        expectedViewVersion: 1,
        document: { ...document, viewport: { x: 10, y: -4, zoom: 0.5 } },
        actor: 'author-2'
      });
      expect(saved.viewVersion).toBe(2);
      expect(saved.document.viewport.zoom).toBe(0.5);
      await expectCode(
        h.service.saveEditorDocument({
          tenantId: 't1',
          workflowId: workflow.id,
          expectedViewVersion: 1,
          document,
          actor: 'author-2'
        }),
        'agent_version_conflict'
      );
      await expectCode(
        h.service.saveEditorDocument({
          tenantId: 't1',
          workflowId: workflow.id,
          expectedViewVersion: 2,
          document: { ...document, viewport: { x: 0, y: 0, zoom: 0.001 } },
          actor: 'author-2'
        }),
        'agent_invalid'
      );
    });

    it('pins immutable revisions: invalid drafts refused, same digest idempotent', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h);
      // The factory spec is valid, so the initial pin succeeds.
      const first = await h.service.pinRevision({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      expect(first.workflowId).toBe(workflow.id);
      // Pinning the unchanged draft replays the same revision.
      const replay = await h.service.pinRevision({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      expect(replay.id).toBe(first.id);
      // A semantically invalid draft saves fine but cannot be pinned.
      await h.service.saveDraft({
        tenantId: 't1',
        workflowId: workflow.id,
        expectedVersion: 1,
        spec: INVALID_SPEC,
        actor: 'author-1'
      });
      await expectCode(
        h.service.pinRevision({ tenantId: 't1', workflowId: workflow.id, actor: 'author-1' }),
        'agent_spec_not_valid'
      );
      // The pinned revision snapshot is immutable despite later draft edits.
      const reread = await h.service.getRevision('t1', first.id);
      expect(reread.canonicalSpec.metadata).toMatchObject(migrateAssetRecord(VALID_SPEC.metadata));
      // Back to a valid draft: a new digest pins a new revision.
      await h.service.saveDraft({
        tenantId: 't1',
        workflowId: workflow.id,
        expectedVersion: 2,
        spec: { ...VALID_SPEC, metadata: { key: 'etl-daily', name: 'ETL Daily v2' } },
        actor: 'author-1'
      });
      const second = await h.service.pinRevision({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      expect(second.id).not.toBe(first.id);
      const revisions = await h.service.listRevisions('t1', workflow.id);
      expect(revisions).toHaveLength(2);
    });

    it('closes every read path across tenants', async () => {
      const h = await make();
      const workflow = await createdWorkflow(h, 't1');
      await expectCode(h.service.getWorkflow('t2', workflow.id), 'workflow_not_found');
      await expectCode(h.service.getDraft('t2', workflow.id), 'workflow_not_found');
      await expectCode(h.service.getEditorDocument('t2', workflow.id), 'workflow_not_found');
      const revision = await h.service.pinRevision({
        tenantId: 't1',
        workflowId: workflow.id,
        actor: 'author-1'
      });
      await expectCode(h.service.getRevision('t2', revision.id), 'workflow_revision_not_found');
      expect(await h.service.listWorkflows('t2')).toHaveLength(0);
    });
  });
}

contractSuite('memory', async () => {
  const store = new InMemoryAgentPlatformStore();
  return { service: new WorkflowAuthoringService(store), store };
});

contractSuite('sqlite', async () => {
  const store = await openThrowawaySqliteAgentPlatform(cleanup);
  return { service: new WorkflowAuthoringService(store), store };
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('workflow authoring (PostgreSQL)', () => {
  async function makePg(): Promise<Harness> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    // Private test namespace, never truncate the configured database schema.
    const schema = `wf_authoring_${randomBytes(8).toString('hex')}`;
    const pool = createPool(boundedTestDatabase(fileConfig.database, schema), () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    return { service: new WorkflowAuthoringService(store), store };
  }

  contractSuite('pg', makePg);

  it('enforces idempotency-key uniqueness at the database level', async () => {
    const h = await makePg();
    const { workflow } = await h.service.createWorkflow({
      tenantId: 't1',
      name: 'ETL Daily',
      actor: 'author-1',
      spec: VALID_SPEC,
      idempotencyKey: 'db-unique-1'
    });
    // A direct second insert with the same key violates the unique index even
    // though the service replays identical creates before reaching the store.
    await expect(
      h.store.createWorkflow(
        { ...workflow, id: 'wf_conflict', createFingerprint: workflow.createFingerprint },
        {
          id: 'wdr_conflict',
          tenantId: workflow.tenantId,
          workflowId: 'wf_conflict',
          spec: INVALID_SPEC as never,
          digest: 'sha256:' + '0'.repeat(64),
          version: 1,
          createdBy: 'author-1',
          updatedBy: 'author-1',
          createdAt: new Date(),
          updatedAt: new Date()
        },
        {
          id: 'wed_conflict',
          tenantId: workflow.tenantId,
          workflowId: 'wf_conflict',
          draftId: 'wdr_conflict',
          document: emptyEditorDocument(),
          viewDigest: 'sha256:' + '1'.repeat(64),
          viewVersion: 1,
          createdBy: 'author-1',
          updatedBy: 'author-1',
          createdAt: new Date(),
          updatedAt: new Date()
        }
      )
    ).rejects.toThrow();
  });
});
