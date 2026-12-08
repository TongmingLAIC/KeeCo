import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import { newEntityId } from '@keeco/ids';
import { emptyEditorDocument, openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { SqlKnowledgeRepository } from '../packages/plugins/src/modules/knowledge/sql-repository.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('finds the workflows whose drafts reference a knowledge base in the SQLite workflow tables', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-knowledge-usage-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'usage.sqlite'));
  cleanup.push(() => db.close());
  const store = await openSqliteAgentPlatformStore(db);
  const tenantId = newEntityId();
  // LIKE metacharacters in the id must match literally.
  const baseId = `kb_%${newEntityId()}`;
  const create = async (tenant: string, name: string, spec: unknown) => {
    const id = newEntityId();
    const draftId = newEntityId();
    const now = new Date();
    await store.createWorkflow(
      {
        id,
        tenantId: tenant,
        name,
        description: '',
        tags: [],
        version: 1,
        idempotencyKey: null,
        createFingerprint: null,
        createdBy: 'seed',
        updatedBy: 'seed',
        createdAt: now,
        updatedAt: now
      },
      {
        id: draftId,
        tenantId: tenant,
        workflowId: id,
        spec: spec as never,
        digest: `sha256:${'d'.repeat(64)}`,
        version: 1,
        createdBy: 'seed',
        updatedBy: 'seed',
        createdAt: now,
        updatedAt: now
      },
      {
        id: newEntityId(),
        tenantId: tenant,
        workflowId: id,
        draftId,
        document: emptyEditorDocument(),
        viewDigest: `sha256:${'e'.repeat(64)}`,
        viewVersion: 1,
        createdBy: 'seed',
        updatedBy: 'seed',
        createdAt: now,
        updatedAt: now
      }
    );
    return id;
  };
  const used = await create(tenantId, '检索流程', {
    nodes: [{ type: 'KnowledgeRetrieve', input: { knowledgeBaseId: baseId } }]
  });
  // Mentions the id only as text, and lives in another tenant: neither is a reference.
  await create(tenantId, 'Mentions', { nodes: [{ type: 'Note', input: { text: baseId } }] });
  await create(newEntityId(), 'Elsewhere', {
    nodes: [{ type: 'KnowledgeRetrieve', input: { knowledgeBaseId: baseId } }]
  });
  const repository = new SqlKnowledgeRepository(sqliteEngine(db));
  expect(await repository.listWorkflowUsage(tenantId, baseId)).toEqual([
    { workflowId: used, name: '检索流程', version: 1, source: 'input' }
  ]);
  expect(await repository.listWorkflowUsage(tenantId, `kb_x${baseId.slice(4)}`)).toEqual([]);
});
