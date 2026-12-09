import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteDocumentStore } from '@keeco/document';
import { ComputeHost, OfficeService, type OfficeServiceOptions } from '@keeco/office';
import { firstPartyOfficeAuthorizer } from '@keeco/plugins/documents';
import { ensureTestLocalOwner } from '../helpers/local-owner.js';
import { localTemplateBlobs } from '../../packages/plugins/src/modules/office/template-catalog.js';
import { sqliteOfficeTemplateCatalog } from '../helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it.each([
  'closed read',
  'read finalizer',
  'write authorization',
  'write admission',
  'write commit'
] as const)(
  'refuses Office %s after the original service closes',
  async (phase) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-office-lifetime-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
    cleanup.push(() => db.close());
    const owner = await ensureTestLocalOwner(db);
    const actor = { tenantId: owner.tenantId, userId: owner.userId };
    const store = new SqliteDocumentStore(db);
    await store.initialize();
    const templates = await sqliteOfficeTemplateCatalog(db, localTemplateBlobs(db));
    const authority = firstPartyOfficeAuthorizer({ installations: ['local'] });
    let defer = false,
      authorizations = 0;
    let enter!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const wait = async () => {
      enter();
      await gate;
    };
    const open = () => {
      const compute = new ComputeHost();
      const execute: OfficeServiceOptions['compute'] = (job, signal) => compute.run(job, signal);
      Object.assign(execute, { dispose: () => compute.dispose() });
      const service = new OfficeService({
        store,
        templates,
        compute: execute,
        attachments: {
          read: async () => {
            throw new Error('unexpected attachment read');
          },
          publish: async () => {
            throw new Error('unexpected attachment publication');
          }
        },
        installationAuthorizer: {
          authorize: async (request) => {
            const allowed = await authority.authorize(request);
            authorizations++;
            if (
              defer &&
              ((phase === 'write authorization' && authorizations === 1) ||
                (phase === 'write commit' && authorizations === 3))
            )
              await wait();
            return allowed;
          }
        },
        invocationGuard: async (_context, _operation, _args, action) => {
          if (defer && phase === 'write admission') await wait();
          const result = await action();
          if (defer && phase === 'read finalizer') await wait();
          return result;
        }
      });
      cleanup.push(() => service.close());
      return service;
    };
    const service = open();
    await service.invoke(
      actor,
      'savebrand',
      JSON.stringify({
        key: 'retained',
        name: 'Retained private brand',
        colors: { accent: '#123456' }
      }),
      'retained'
    );
    const original = await service.invoke(actor, 'listbrands', '{}', '');
    const receipts = (await db.query('SELECT * FROM office_template_receipts')).rows;
    defer = true;
    authorizations = 0;
    if (phase === 'closed read') await service.close();
    const operation = phase.startsWith('write')
      ? service.invoke(
          actor,
          'savebrand',
          JSON.stringify({
            key: 'rejected',
            name: 'Must not persist',
            colors: { accent: '#654321' }
          }),
          'rejected'
        )
      : service.invoke(actor, 'listbrands', '{}', '');
    const outcome = operation.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    );
    try {
      if (phase !== 'closed read') {
        await ready;
        await service.close();
        release();
      }
      expect(await outcome).toMatchObject({ error: { code: 'unavailable' } });
      expect((await db.query('SELECT * FROM office_template_receipts')).rows).toEqual(receipts);
      defer = false;
      const reopened = open();
      expect(await reopened.invoke(actor, 'listbrands', '{}', '')).toEqual(original);
    } finally {
      release();
      await outcome;
    }
  },
  15000
);
