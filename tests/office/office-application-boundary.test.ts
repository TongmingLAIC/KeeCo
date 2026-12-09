import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { InMemoryDocumentStore } from '@keeco/document';
import { ComputeHost, OfficeService } from '@keeco/office';
import { officeThemePackage } from '@keeco/office-kernel';
import { firstPartyOfficeAuthorizer } from '@keeco/plugins/documents';
import {
  memoryOfficeTemplateCatalog,
  localTemplateBlobs
} from '../../packages/plugins/src/modules/office/template-catalog.js';
import { sqliteOfficeTemplateCatalog } from '../helpers/local-stores.js';

const computations: ComputeHost[] = [];
afterEach(async () => {
  await Promise.all(computations.splice(0).map((host) => host.dispose()));
});

it('refuses model template confirmation while preserving the pending revision for human confirmation', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const templates = memoryOfficeTemplateCatalog();
  const pending = await templates.save({
    actor,
    key: 'review',
    name: '待确认主题',
    format: 'pptx',
    kind: 'theme',
    bytes: officeThemePackage('plain')
  });
  const compute = new ComputeHost();
  computations.push(compute);
  const service = new OfficeService({
    store: new InMemoryDocumentStore(),
    templates,
    attachments: {
      read: async () => {
        throw new Error('attachment not requested');
      },
      publish: async () => {
        throw new Error('publication not requested');
      }
    },
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    compute: (job, signal) => compute.run(job, signal)
  });
  const context = {
    actor,
    installationId: 'local',
    callId: 'confirm-template',
    turnId: 'turn',
    source: 'model' as const
  };
  const body = JSON.stringify({ revisionId: pending.revisionId, purposes: [] });
  await expect(
    service.invokeWithContext(context, 'confirmtemplate', body, 'model-confirm')
  ).rejects.toMatchObject({ code: 'permission_denied' });
  expect((await templates.list(actor, {}))[0]?.manifestStatus).toBe('pending');
  await expect(
    service.invokeWithContext(
      { ...context, source: 'human' },
      'confirmtemplate',
      body,
      'human-confirm'
    )
  ).resolves.toMatchObject({
    templates: [{ revisionId: pending.revisionId, manifestStatus: 'confirmed' }]
  });
});

it('replays a template save without creating another revision and rejects changed input under its key', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const templates = memoryOfficeTemplateCatalog();
  const compute = new ComputeHost();
  computations.push(compute);
  const bytes = officeThemePackage('plain');
  const service = new OfficeService({
    store: new InMemoryDocumentStore(),
    templates,
    attachments: {
      read: async () => ({ name: 'plain.pptx', content: bytes }),
      publish: async () => {
        throw new Error('publication not requested');
      }
    },
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    compute: (job, signal) => compute.run(job, signal)
  });
  const args = {
    attachmentId: newEntityId(),
    name: '主题',
    key: 'saved.theme',
    format: 'pptx',
    kind: 'theme'
  };
  const first = await service.invoke(actor, 'savetemplate', JSON.stringify(args), 'save-once');
  expect(await service.invoke(actor, 'savetemplate', JSON.stringify(args), 'save-once')).toEqual(
    first
  );
  await expect(
    service.invoke(
      actor,
      'savetemplate',
      JSON.stringify({ ...args, name: '其他名称' }),
      'save-once'
    )
  ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  expect((await templates.list(actor, {}))[0]?.revisionNumber).toBe(1);
});

it('keeps SQLite template revisions and receipts atomic across denial, retry and reopen', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-office-application-'));
  let db = await SqliteDatabase.open(join(directory, 'documents.sqlite'));
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const bytes = officeThemePackage('plain');
  const compute = new ComputeHost();
  computations.push(compute);
  let live = true;
  let revokeAfterCompute = true;
  const authorizer = firstPartyOfficeAuthorizer({ installations: ['local'], isLive: () => live });
  const make = async () =>
    new OfficeService({
      store: new InMemoryDocumentStore(),
      templates: await sqliteOfficeTemplateCatalog(db, localTemplateBlobs(db)),
      attachments: {
        read: async () => ({ name: 'plain.pptx', content: bytes }),
        publish: async () => {
          throw new Error('publication not requested');
        }
      },
      installationAuthorizer: authorizer,
      compute: async (job, signal) => {
        const result = await compute.run<{ document: Uint8Array; metadata: unknown }>(job, signal);
        if (revokeAfterCompute) live = false;
        return result;
      }
    });
  try {
    let service = await make();
    const body = JSON.stringify({
      attachmentId: newEntityId(),
      name: '主题',
      key: 'saved.theme',
      format: 'pptx',
      kind: 'theme'
    });
    await expect(service.invoke(actor, 'savetemplate', body, 'save-once')).rejects.toMatchObject({
      code: 'permission_denied'
    });
    expect((await db.query('SELECT * FROM office_templates')).rows).toHaveLength(0);
    expect((await db.query('SELECT * FROM office_template_revisions')).rows).toHaveLength(0);
    expect((await db.query('SELECT * FROM office_template_receipts')).rows).toHaveLength(0);
    expect((await db.query('SELECT * FROM office_template_pins')).rows).toHaveLength(0);
    live = true;
    revokeAfterCompute = false;
    const saved = await service.invoke(actor, 'savetemplate', body, 'save-once');
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'documents.sqlite'));
    service = await make();
    expect(await service.invoke(actor, 'savetemplate', body, 'save-once')).toEqual(saved);
    expect((await db.query('SELECT * FROM office_template_revisions')).rows).toHaveLength(1);
    live = false;
    await expect(service.invoke(actor, 'savetemplate', body, 'save-once')).rejects.toMatchObject({
      code: 'permission_denied'
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('requires current application admission before a document read or cached receipt', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const compute = new ComputeHost();
  computations.push(compute);
  let permitted = true;
  const options = {
    store: new InMemoryDocumentStore(),
    attachments: {
      read: async () => {
        throw new Error('attachment not requested');
      },
      publish: async () => {
        throw new Error('publication not requested');
      }
    },
    installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
    compute: (job: import('@keeco/office').ComputeJob, signal?: AbortSignal) =>
      compute.run<{ document: Uint8Array; metadata: unknown }>(job, signal),
    invocationGuard: async <T>(
      _context: unknown,
      _operation: unknown,
      _args: unknown,
      action: () => Promise<T>
    ): Promise<T> => {
      if (!permitted) throw new Error('application_denied');
      return action();
    }
  };
  const service = new OfficeService(options);
  const body = JSON.stringify({ format: 'text', title: 'private' });
  const created = (await service.invoke(actor, 'create', body, 'create-note')) as {
    documentId: string;
  };
  permitted = false;
  await expect(
    service.invoke(actor, 'inspect', JSON.stringify({ documentId: created.documentId }), '')
  ).rejects.toThrow();
  await expect(service.invoke(actor, 'create', body, 'create-note')).rejects.toThrow();
});

it('refuses a document mutation when the original Office installation stops during computation', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const store = new InMemoryDocumentStore();
  const compute = new ComputeHost();
  computations.push(compute);
  let live = true;
  const service = new OfficeService({
    store,
    attachments: {
      read: async () => {
        throw new Error('attachment not requested');
      },
      publish: async () => {
        throw new Error('publication not requested');
      }
    },
    installationAuthorizer: firstPartyOfficeAuthorizer({
      installations: ['local'],
      isLive: () => live
    }),
    compute: async (job, signal) => {
      const result = await compute.run<{ document: Uint8Array; metadata: unknown }>(job, signal);
      live = false;
      return result;
    }
  });
  await expect(
    service.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'text', title: 'private' }),
      'stopped-create'
    )
  ).rejects.toMatchObject({ code: 'permission_denied' });
});

it('saves a shipped theme default on a cold SQLite catalog and consumes it on create', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-office-defaults-'));
  const db = await SqliteDatabase.open(join(directory, 'documents.sqlite'));
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const compute = new ComputeHost();
  computations.push(compute);
  try {
    const catalog = await sqliteOfficeTemplateCatalog(db, localTemplateBlobs(db));
    const service = new OfficeService({
      store: new InMemoryDocumentStore(),
      templates: catalog,
      attachments: {
        read: async () => {
          throw new Error('attachment not requested');
        },
        publish: async () => {
          throw new Error('publication not requested');
        }
      },
      installationAuthorizer: firstPartyOfficeAuthorizer({ installations: ['local'] }),
      compute: (job, signal) => compute.run(job, signal)
    });
    const defaults = (await service.invoke(
      actor,
      'setdefaults',
      JSON.stringify({ themeId: 'plain', format: 'pptx' }),
      'theme-default'
    )) as { themeId: string };
    expect(defaults.themeId).toBeTruthy();
    expect(await service.invoke(actor, 'getdefaults', '{}', '')).toEqual(defaults);
    const created = (await service.invoke(
      actor,
      'create',
      JSON.stringify({ format: 'pptx', title: '使用默认主题' }),
      'from-default'
    )) as { template: { templateId: string } };
    expect(created.template.templateId).toBe(defaults.themeId);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('rolls back page confirmation, brand, defaults and pins together, then reopens the exact committed revisions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-template-atomic-'));
  let db = await SqliteDatabase.open(join(directory, 'documents.sqlite'));
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  try {
    let catalog = await sqliteOfficeTemplateCatalog(db, localTemplateBlobs(db));
    const saved = await catalog.save({
      actor,
      key: 'pages',
      name: '页面',
      format: 'pptx',
      kind: 'theme',
      bytes: officeThemePackage('plain'),
      manifest: JSON.stringify({ pages: [{ order: 1, purpose: '' }] })
    });
    let live = true;
    const request = {
      actor,
      key: 'all',
      digest: 'same-request',
      assertCommit: async () => {
        if (!live) throw new Error('cancelled');
      }
    };
    const work = async (
      scope: Parameters<typeof catalog.mutate>[1] extends (value: infer T) => Promise<unknown>
        ? T
        : never
    ) => {
      const confirmed = await scope.confirmTemplate(actor, saved.revisionId, [
        { order: 1, purpose: '封面' }
      ]);
      const brand = await scope.saveBrand({
        actor,
        key: 'brand',
        name: '品牌',
        colors: { accent: '#112233' },
        logo: new Uint8Array([1, 2, 3])
      });
      const defaults = await scope.saveDefaults(actor, {
        themeId: saved.templateId,
        brandId: brand.brandId
      });
      return { confirmed, brand, defaults };
    };
    await expect(
      catalog.mutate(request, async (scope) => {
        const result = await work(scope);
        live = false;
        return result;
      })
    ).rejects.toThrow('cancelled');
    expect((await db.query('SELECT * FROM office_template_revisions')).rows).toHaveLength(1);
    expect((await db.query('SELECT * FROM office_brand_kits')).rows).toHaveLength(0);
    expect((await db.query('SELECT * FROM office_template_receipts')).rows).toHaveLength(0);
    live = true;
    const committed = await catalog.mutate(request, work);
    const results = await Promise.allSettled([
      catalog.mutate({ ...request, key: 'concurrent', digest: 'a' }, (scope) =>
        scope.saveBrand({ actor, key: 'once', name: 'A', colors: { accent: '#123456' } })
      ),
      catalog.mutate({ ...request, key: 'concurrent', digest: 'b' }, (scope) =>
        scope.saveBrand({ actor, key: 'once', name: 'B', colors: { accent: '#654321' } })
      )
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'documents.sqlite'));
    catalog = await sqliteOfficeTemplateCatalog(db, localTemplateBlobs(db));
    expect(await catalog.mutate(request, work)).toEqual(committed);
    expect((await db.query('SELECT * FROM office_template_revisions')).rows).toHaveLength(2);
    expect(
      (
        await db.query(
          'SELECT manifest FROM office_template_revisions WHERE template_id=? ORDER BY revision_number DESC LIMIT 1',
          [saved.templateId]
        )
      ).rows[0]?.manifest
    ).toContain('封面');
    const current = (await catalog.list(actor, {})).find(
      (item) => item.templateId === saved.templateId
    )!;
    await catalog.mutate({ ...request, key: 'revoke' }, async (scope) => {
      await scope.revoke(actor, current.revisionId);
      return {};
    });
    await expect(catalog.resolve(actor, { templateId: saved.templateId })).rejects.toMatchObject({
      code: 'not_found'
    });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
