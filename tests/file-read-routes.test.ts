import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { SqliteDocumentStore, documentDigest } from '@keeco/document';
import { SqliteDatabase } from '@keeco/storage';
import { testDocumentContent } from './helpers/document-content.js';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { mobileFilesPayloads } from '@keeco/contracts/mobile-native-bridge';
import {
  FileError,
  SqliteFileCatalog,
  fileBrowseSchema,
  fileEntrySchema,
  fileToolDefinitions,
  fileVersionRoute,
  withFileReadPolicy
} from '@keeco/files';
import { registerFileRoutes } from '../apps/api/src/files.js';

const actor = { tenantId: 'tenant', userId: 'owner' };

it('keeps library searches distinct from folder browsing on files.list', () => {
  const schema = fileToolDefinitions.find((tool) => tool.id === 'files.list')!.schema;
  const search = { view: 'library', query: '周报' };
  expect(schema.parse(search)).toEqual(search);
  expect(schema.safeParse({ ...search, parentId: 'folder' }).success).toBe(false);
  expect(schema.parse({ parentId: 'folder' })).toEqual({ parentId: 'folder' });
});

it.each(['files.read', 'files.list'])(
  'withholds a directory if %s is revoked during the read',
  async (permission) => {
    let revoked = false;
    const read = vi.fn(async () => {
      revoked = true;
      return ['private.txt'];
    });
    await expect(
      withFileReadPolicy(
        'files.list',
        async (capability, task) => {
          if (revoked && capability === permission) throw new FileError(403, 'Access denied');
          return task();
        },
        read
      )
    ).rejects.toMatchObject({ status: 403 });
    expect(read).toHaveBeenCalledTimes(1);
  }
);

it('reads the authenticated catalog version under list permission and preserves refusals', async () => {
  const app = Fastify();
  const version = vi.fn(async () => 'a'.repeat(64));
  let allowed = false;
  registerFileRoutes(app, {
    catalog: null,
    resolveActor: () => actor,
    commandsForRequest: () => ({ version, command: vi.fn(), lookupReceipt: vi.fn() }),
    withRead: async (_request, subject, capability, read) => {
      expect(subject).toEqual(actor);
      expect(capability).toBe('files.list');
      if (!allowed) throw new FileError(403, 'Access denied');
      return read();
    }
  });
  try {
    const denied = await app.inject({ url: '/api/v1/files/version' });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toMatchObject({
      code: 'file_operation_failed',
      message: 'Access denied'
    });
    expect(version).not.toHaveBeenCalled();
    allowed = true;
    const result = await app.inject({ url: '/api/v1/files/version?userId=other' });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ version: 'a'.repeat(64) });
    expect(version).toHaveBeenCalledWith(actor);
  } finally {
    await app.close();
  }
});

it('omits the version route without the command catalog', async () => {
  const app = Fastify();
  registerFileRoutes(app, { catalog: null, resolveActor: () => actor });
  try {
    expect((await app.inject({ url: '/api/v1/files/version' })).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});

it('shares file fields while keeping HTTP coercion and strict native payloads', () => {
  const list = mobileFilesPayloads['files.list'];
  const get = mobileFilesPayloads['files.get'];
  const version = mobileFilesPayloads[fileVersionRoute.operation];
  expect(fileBrowseSchema.parse({})).toEqual(list.parse({}));
  expect(fileBrowseSchema.parse({ offset: '12', extra: true })).toEqual(list.parse({ offset: 12 }));
  expect(list.safeParse({ offset: '12' }).success).toBe(false);
  expect(list.safeParse({ offset: 100_001 }).success).toBe(false);
  const entry = { kind: 'document', id: ' doc ' };
  expect(fileEntrySchema.parse({ ...entry, extra: true })).toEqual(get.parse(entry));
  expect(get.safeParse({ ...entry, userId: 'other' }).success).toBe(false);
  expect(version.parse({})).toEqual({});
  expect(version.safeParse({ tenantId: 'other' }).success).toBe(false);
});

it('searches only visible names without opening document bytes when content is not admitted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-file-search-'));
  const db = await SqliteDatabase.open(join(root, 'catalog.sqlite3'));
  try {
    const documents = new SqliteDocumentStore(db, testDocumentContent(db));
    await documents.initialize();
    await openSqliteArtifactMetaStore(db);
    const catalog = await SqliteFileCatalog.open(db, documents);
    const content = Buffer.from('restricted-text');
    const digest = documentDigest(content);
    await documents.commitBatch(actor, 'doc', {
      expectedVersion: 0,
      revision: { id: 'doc', version: 1, content, digest, format: 'text', sourceName: 'notes.txt' },
      proposals: [],
      receipt: { key: 'create-doc', digest, response: { created: 'doc' } }
    });
    const read = vi.spyOn(documents, 'readDocument');
    const input = { query: 'restricted', take: 5 };
    expect(await catalog.search(actor, { ...input, titlesOnly: true })).toEqual([]);
    expect(
      await catalog.search(actor, { ...input, query: 'notes', titlesOnly: true })
    ).toMatchObject([{ matchedField: 'title', excerpt: '' }]);
    expect(read).not.toHaveBeenCalled();
    expect(await catalog.search(actor, input)).toMatchObject([
      { matchedField: 'content', excerpt: 'restricted-text' }
    ]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
