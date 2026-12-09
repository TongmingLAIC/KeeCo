import '../../packages/plugins/src/modules/office/service/src/node-platform.js';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { InMemoryDocumentStore } from '@keeco/document';
import { SqliteDatabase } from '@keeco/storage';
import { builtinTemplateManifest, ComputeHost, OfficeService } from '@keeco/office';
import {
  memoryOfficeTemplateCatalog,
  localTemplateBlobs
} from '../../packages/plugins/src/modules/office/template-catalog.js';
import { sqliteOfficeTemplateCatalog } from '../helpers/local-stores.js';

it('protects explicit Word template structure atomically while allowing text edits and human restructuring', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const catalog = memoryOfficeTemplateCatalog();
  const saved = await catalog.save({
    actor,
    key: 'minutes',
    name: '会议纪要',
    format: 'docx',
    kind: 'template',
    bytes: readFileSync(
      new URL(
        '../../packages/plugins/src/modules/office/kernel/templates/project-minutes.docx',
        import.meta.url
      )
    ),
    manifestStatus: 'confirmed'
  });
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const reviewed: unknown[] = [];
  const service = new OfficeService({
    store,
    templates: catalog,
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: { authorize: async () => true },
    attachments: {
      read: async () => {
        throw new Error('unexpected read');
      },
      publish: async () => ({ id: newEntityId(), name: 'reviewed.docx' })
    },
    reviewPublication: async (_ctx, document) => {
      reviewed.push(document.templateFields);
    }
  });
  const invoke = (
    source: 'human' | 'model',
    operation: string,
    args: unknown,
    key = newEntityId()
  ) =>
    service.invokeWithContext(
      { actor, source, installationId: 'test', callId: key, turnId: 'writing' },
      operation,
      JSON.stringify(args),
      key
    );
  try {
    const created = (await invoke('model', 'create', {
      format: 'docx',
      title: '验收会议纪要',
      template: { templateId: saved.templateId }
    })) as { documentId: string; version: number; digest: string };
    const contract = (await catalog.readUse(actor, created.documentId))!.editingContract!;
    expect(contract.preserveStructure).toBe(true);
    expect(contract.fields.length).toBeGreaterThan(0);
    const field =
      contract.fields.find((item) => item.labels.some((label) => label.includes('会议'))) ??
      contract.fields[0]!;
    const edit = (await invoke('model', 'transact', {
      documentId: created.documentId,
      baseVersion: created.version,
      baseDigest: created.digest,
      commands: [
        {
          type: 'setTextBody',
          blockId: field.blockId,
          text: '11月13日：完成12项，剩余8项待确认负责人。'
        }
      ]
    })) as { version: number; digest: string };
    expect(edit.version).toBe(2);
    const before = await store.readDocument(actor, created.documentId, 0);
    await expect(
      invoke('model', 'transact', {
        documentId: created.documentId,
        baseVersion: edit.version,
        baseDigest: edit.digest,
        commands: [
          { type: 'setTextBody', blockId: field.blockId, text: '不应留下的部分修改' },
          { type: 'insertParagraph', text: '多出来的一段' }
        ]
      })
    ).rejects.toThrow('保留模板结构');
    expect(await store.readDocument(actor, created.documentId, 0)).toMatchObject({
      version: before.version,
      digest: before.digest,
      content: before.content
    });
    await expect(
      invoke('model', 'compose', {
        documentId: created.documentId,
        baseVersion: edit.version,
        baseDigest: edit.digest,
        plan: {
          kind: 'docx',
          replaceExisting: true,
          title: '重建',
          blocks: [{ type: 'paragraph', text: '丢弃原表格' }]
        }
      })
    ).rejects.toThrow('保留模板结构');
    expect((await store.readDocument(actor, created.documentId, 0)).version).toBe(2);
    await invoke('model', 'export', { documentId: created.documentId });
    expect(reviewed[0]).toEqual(contract.fields);
    await invoke('human', 'transact', {
      documentId: created.documentId,
      baseVersion: edit.version,
      baseDigest: edit.digest,
      commands: [{ type: 'insertParagraph', text: '用户明确添加的段落' }]
    });
    await invoke('model', 'export', { documentId: created.documentId });
    expect(reviewed[1]).toBeUndefined();
    const flexible = (await invoke('model', 'create', {
      format: 'docx',
      title: '改编',
      template: { templateId: saved.templateId, preserveStructure: false },
      plan: {
        kind: 'docx',
        title: '改编',
        blocks: [{ type: 'paragraph', text: '用户要求重组正文' }]
      }
    })) as { documentId: string };
    expect((await catalog.readUse(actor, flexible.documentId))?.editingContract).toBeUndefined();
  } finally {
    await compute.dispose();
  }
}, 60_000);

it('lets a model extend a document started from a shipped blank template unless the template is locked', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const catalog = memoryOfficeTemplateCatalog({ manifestOf: builtinTemplateManifest });
  const shipped = (await catalog.list(actor, { format: 'docx', kind: 'template' })).find(
    (item) => item.key === 'builtin.office.template.project-minutes.docx'
  )!;
  const resolved = await catalog.resolve(actor, { templateId: shipped.templateId });
  expect(resolved.preserveStructure).toBe(false);
  // A template someone saved keeps its structure until the caller releases it.
  const own = await catalog.save({
    actor,
    key: 'own-minutes',
    name: '本单位纪要',
    format: 'docx',
    kind: 'template',
    bytes: resolved.bytes
  });
  expect(
    (await catalog.resolve(actor, { templateId: own.templateId })).preserveStructure
  ).toBeUndefined();
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  const service = new OfficeService({
    store,
    templates: catalog,
    compute: (job, signal) => compute.run(job, signal),
    installationAuthorizer: { authorize: async () => true },
    attachments: {
      read: async () => {
        throw new Error('unexpected read');
      },
      publish: async () => ({ id: newEntityId(), name: 'minutes.docx' })
    }
  });
  let call = 0;
  const invoke = (operation: string, args: unknown) =>
    service.invokeWithContext(
      { actor, source: 'model', installationId: 'test', callId: `call-${++call}`, turnId: 'run' },
      operation,
      JSON.stringify(args),
      `call-${call}`
    );
  const start = async (templateId: string, preserveStructure?: boolean) =>
    (await invoke('create', {
      format: 'docx',
      title: '项目周会',
      template: { templateId, ...(preserveStructure === undefined ? {} : { preserveStructure }) }
    })) as Promise<{ documentId: string; version: number; digest: string }>;
  const extend = (document: { documentId: string; version: number; digest: string }) =>
    invoke('transact', {
      documentId: document.documentId,
      baseVersion: document.version,
      baseDigest: document.digest,
      commands: [{ type: 'insertParagraph', text: '多出来的一条待办' }]
    });
  try {
    const blank = await start(shipped.templateId);
    await extend(blank);
    expect((await catalog.readUse(actor, blank.documentId))?.editingContract).toBeUndefined();
    expect((await store.readDocument(actor, blank.documentId, 0)).version).toBe(2);
    const locked = await start(shipped.templateId, true);
    await expect(extend(locked)).rejects.toThrow('保留模板结构');
    const saved = await start(own.templateId);
    await expect(extend(saved)).rejects.toThrow('保留模板结构');
  } finally {
    await compute.dispose();
  }
}, 60_000);

it('retains the editing contract across SQLite reopen without requiring access to revoked template bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'office-contract-'));
  const path = join(root, 'data.sqlite');
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  let db = await SqliteDatabase.open(path);
  try {
    let catalog = await sqliteOfficeTemplateCatalog(db, localTemplateBlobs(db));
    const saved = await catalog.save({
      actor,
      key: 'contract',
      name: '合同',
      format: 'docx',
      kind: 'template',
      bytes: new Uint8Array([1, 2, 3]),
      manifestStatus: 'confirmed'
    });
    const source = (await catalog.resolve(actor, { templateId: saved.templateId })).source;
    const editingContract = {
      preserveStructure: true as const,
      structureFingerprint: 'shape-digest',
      fields: [{ blockId: 'p2', labels: ['[作者]'] }]
    };
    const documentId = newEntityId();
    await catalog.recordUse(actor, documentId, { ...source, editingContract });
    await catalog.revoke(actor, saved.revisionId);
    await db.close();
    db = await SqliteDatabase.open(path);
    catalog = await sqliteOfficeTemplateCatalog(db, localTemplateBlobs(db));
    expect((await catalog.readUse(actor, documentId))?.editingContract).toEqual(editingContract);
    expect(await catalog.readUse({ ...actor, userId: newEntityId() }, documentId)).toBeNull();
    await expect(catalog.resolve(actor, { templateId: saved.templateId })).rejects.toThrow();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
