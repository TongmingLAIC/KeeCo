import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
import { testDocumentContent } from './helpers/document-content.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { SqlDocumentStore, documentDigest } from '@keeco/document';
import { SqlFileCatalog } from '@keeco/files';
import { createPool, postgresEngine } from '@keeco/storage';
import { registerFileRoutes } from '../apps/api/src/files.js';
const configPath = resolve('.local/test-database.yaml');
const actor = { tenantId: 'tenant-a', userId: 'user-a' };
const suite = existsSync(configPath) ? describe : describe.skip;
const webCatalog = (pool: Pool) =>
  new SqlFileCatalog(
    postgresEngine(pool),
    new SqlDocumentStore(postgresEngine(pool), testDocumentContent(pool)),
    { attachmentIds: 'publication', directoryIndex: false }
  );
suite('independent file catalog over existing document and attachment identities', () => {
  let pool: Pool;
  let server: FastifyInstance;
  const schema = `files_test_${Date.now()}`;
  beforeAll(async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Test database is not configured');
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
    for (const [tenant, user, id, name, key] of [
      ['tenant-a', 'user-a', 'bytes-one', 'notes.txt', 'document-host:user-a:attachment-one'],
      ['tenant-a', 'user-b', 'bytes-other', 'private.txt', 'document-host:user-b:attachment-other'],
      [
        'tenant-b',
        'user-a',
        'bytes-tenant',
        'secret.txt',
        'document-host:user-a:attachment-tenant'
      ],
      [
        'tenant-a',
        'user-a',
        'rendered-svg',
        'preview.svg',
        'document-host:user-a:document-preview-' + 'a'.repeat(40)
      ],
      [
        'tenant-a',
        'user-a',
        'theme-svg',
        'preview.svg',
        'document-host:user-a:theme-preview-' + 'b'.repeat(40)
      ],
      ['tenant-a', 'user-a', 'bundle', 'plugin.zip', 'plugin-bundle:user-a']
    ])
      await pool.query(
        `INSERT INTO artifacts (id,tenant_id,created_by,name,media_type,status,size_bytes,idempotency_key) VALUES ($1,$2,$3,$4,'text/plain','available',5,$5)`,
        [id, tenant, user, name, key]
      );
    for (const version of [1, 2])
      await pool.query(
        `INSERT INTO document_revisions (tenant_id,owner_user_id,document_id,version,content,content_digest,format,source_name) VALUES ($1,$2,'doc-one',$3,$4,$5,'text','draft.txt')`,
        // The store hands out only a revision whose digest and format it can vouch for.
        [
          actor.tenantId,
          actor.userId,
          version,
          Buffer.from('text'),
          documentDigest(Buffer.from('text'))
        ]
      );
    server = Fastify({ logger: { level: 'error' } });
    registerFileRoutes(server, {
      catalog: webCatalog(pool),
      resolveActor: (request) => ({
        tenantId: String(request.headers['x-test-tenant'] || actor.tenantId),
        userId: String(request.headers['x-test-user'] || actor.userId)
      })
    });
    await server.ready();
  }, 60000);
  afterAll(async () => {
    await server?.close();
    if (pool) {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
  it('discovers only owned attachments and latest documents, without raw storage keys or internal packages', async () => {
    const response = await server.inject({ method: 'GET', url: '/api/v1/files' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.data.map((entry: { id: string }) => entry.id).sort()).toEqual([
      'attachment-one',
      'doc-one'
    ]);
    expect(body.data.find((entry: { id: string }) => entry.id === 'doc-one').version).toBe(2);
    expect(
      body.data.find((entry: { id: string }) => entry.id === 'attachment-one').artifactId
    ).toBe('bytes-one');
    expect(response.body).not.toContain('blob_key');
    expect(response.body).not.toContain('idempotency_key');
  });
  it('opens an exact owned file without exposing another user or tenant file', async () => {
    const owned = await server.inject({
      method: 'GET',
      url: '/api/v1/files/entry?kind=document&id=doc-one'
    });
    expect(owned.statusCode).toBe(200);
    expect(owned.json()).toMatchObject({
      id: 'doc-one',
      name: 'draft.txt',
      version: 2,
      preview: 'text'
    });
    const attachment = await server.inject({
      method: 'GET',
      url: '/api/v1/files/entry?kind=attachment&id=attachment-one'
    });
    expect(attachment.json()).toMatchObject({ id: 'attachment-one', artifactId: 'bytes-one' });
    for (const headers of [{ 'x-test-user': 'user-b' }, { 'x-test-tenant': 'tenant-b' }]) {
      const hidden = await server.inject({
        method: 'GET',
        url: '/api/v1/files/entry?kind=document&id=doc-one',
        headers
      });
      expect(hidden.statusCode).toBe(404);
    }
  });
  it('persists nested directories and moves a source reference without moving its bytes or collaboration metadata', async () => {
    const parent = await server.inject({
      method: 'POST',
      url: '/api/v1/files/folders',
      payload: { name: 'Research' }
    });
    expect(parent.statusCode).toBe(200);
    const parentId = parent.json().id;
    const child = await server.inject({
      method: 'POST',
      url: '/api/v1/files/folders',
      payload: { name: 'Notes', parentId }
    });
    const childId = child.json().id;
    const placed = await server.inject({
      method: 'POST',
      url: '/api/v1/files/placement',
      payload: { kind: 'attachment', id: 'attachment-one', parentId: childId }
    });
    expect(placed.statusCode).toBe(200);
    const library = await server.inject({ url: '/api/v1/files?view=library&query=notes.txt' });
    expect(library.statusCode).toBe(200);
    expect(library.json().data.map((entry: { id: string }) => entry.id)).toEqual([
      'attachment-one'
    ]);
    const otherOwner = await server.inject({
      url: '/api/v1/files?view=library&query=notes.txt',
      headers: { 'x-test-user': 'user-b' }
    });
    expect(otherOwner.json().data).toEqual([]);

    const reopened = await webCatalog(pool).list(actor, {
      parentId: childId,
      type: 'all',
      query: '',
      offset: 0
    });
    expect(reopened.ancestors.map((item) => item.name)).toEqual(['Research', 'Notes']);
    expect(reopened.data[0]?.id).toBe('attachment-one');
    const other = await server.inject({
      method: 'GET',
      url: `/api/v1/files?parentId=${childId}`,
      headers: { 'x-test-user': 'user-b' }
    });
    expect(other.statusCode).toBe(404);
    const tenant = await server.inject({
      method: 'GET',
      url: `/api/v1/files?parentId=${childId}`,
      headers: { 'x-test-tenant': 'tenant-b' }
    });
    expect(tenant.statusCode).toBe(404);
    const forged = await server.inject({
      method: 'POST',
      url: '/api/v1/files/placement',
      payload: { kind: 'attachment', id: 'attachment-other', parentId: null }
    });
    expect(forged.statusCode).toBe(404);
  });
  it('rejects invalid names, duplicate folders and unreachable parents', async () => {
    for (const name of ['..', '../escape', 'a/b', 'a\\b', ''])
      expect(
        (await server.inject({ method: 'POST', url: '/api/v1/files/folders', payload: { name } }))
          .statusCode
      ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/files/folders',
          payload: { name: 'Research' }
        })
      ).statusCode
    ).toBe(409);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/files/folders',
          payload: { name: 'Child', parentId: 'missing' }
        })
      ).statusCode
    ).toBe(404);
  });
  it('pages directories without silently truncating and searches literally', async () => {
    for (let index = 0; index < 101; index++)
      await pool.query(
        'INSERT INTO file_directories (tenant_id,owner_user_id,id,name) VALUES ($1,$2,$3,$4)',
        ['tenant-page', 'user-page', `dir-${index}`, `entry-${index}`]
      );
    const catalog = webCatalog(pool);
    const who = { tenantId: 'tenant-page', userId: 'user-page' };
    const first = await catalog.list(who, { type: 'all', query: '', offset: 0 });
    const second = await catalog.list(who, { type: 'all', query: '', offset: 100 });
    expect(first.data).toHaveLength(100);
    expect(first.hasMore).toBe(true);
    expect(second.data).toHaveLength(1);
    expect(second.hasMore).toBe(false);
    expect(new Set([...first.data, ...second.data].map((item) => item.id)).size).toBe(101);
    expect((await catalog.list(who, { type: 'all', query: '%', offset: 0 })).data).toHaveLength(0);
  });
});
it('reports unconfigured storage honestly', async () => {
  const server = Fastify({ logger: { level: 'error' } });
  registerFileRoutes(server, { catalog: null, resolveActor: () => actor });
  const response = await server.inject({ method: 'GET', url: '/api/v1/files' });
  expect(response.statusCode).toBe(503);
  await server.close();
});

suite('file operations are transactional and actor scoped', () => {
  let pool: Pool;
  let catalog: SqlFileCatalog;
  const schema = `file_ops_test_${Date.now()}`;
  beforeAll(async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Dedicated test database required');
    pool = createPool({ ...config.database, schema }, () => {});
    await migrateTestSchema(pool, schema);
    catalog = webCatalog(pool);
  }, 60000);
  afterAll(async () => {
    if (pool) {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
  it('creates, renames, copies and moves files with authoritative v7 identities and independent document bytes', async () => {
    const folder = await catalog.operate(actor, {
      action: 'create-folder',
      parentId: null,
      name: 'Project'
    });
    const created = await catalog.operate(actor, {
      action: 'create-file',
      parentId: folder.id,
      name: 'note.md'
    });
    expect(created.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    const source = { id: created.id, kind: 'document' as const };
    expect((await catalog.get(actor, source)).preview).toBe('\n');
    expect(
      (await pool.query('SELECT format FROM document_revisions WHERE document_id=$1', [created.id]))
        .rows[0].format
    ).toBe('markdown');
    await catalog.operate(actor, { action: 'rename', source, name: 'renamed.md' });
    const copy = await catalog.operate(actor, { action: 'copy', source, parentId: folder.id });
    expect(copy.id).not.toBe(created.id);
    expect((await catalog.get(actor, { id: copy.id, kind: 'document' })).name).toBe(
      'renamed - 副本.md'
    );
    await catalog.operate(actor, { action: 'move', source, parentId: null });
    expect((await catalog.get(actor, source)).parentId).toBeNull();
    expect((await catalog.get(actor, { id: copy.id, kind: 'document' })).parentId).toBe(folder.id);
    await expect(
      catalog.operate(
        { ...actor, userId: 'someone-else' },
        { action: 'copy', source, parentId: null }
      )
    ).rejects.toThrow('文件不存在');
    await expect(
      catalog.operate({ ...actor, tenantId: 'other-tenant' }, { action: 'delete', source })
    ).rejects.toThrow('文件不存在');
    await expect(
      catalog.operate(actor, { action: 'create-file', parentId: null, name: 'renamed.md' })
    ).rejects.toThrow('同名');
  });
  it('recursively copies folders, rejects cycles and deletes catalog entries without destroying historical revisions', async () => {
    const parent = await catalog.operate(actor, {
      action: 'create-folder',
      parentId: null,
      name: 'Tree'
    });
    const child = await catalog.operate(actor, {
      action: 'create-folder',
      parentId: parent.id,
      name: 'Child'
    });
    const file = await catalog.operate(actor, {
      action: 'create-file',
      parentId: child.id,
      name: 'content.txt'
    });
    const source = { kind: 'folder' as const, id: parent.id };
    for (const action of ['copy', 'move'] as const)
      await expect(catalog.operate(actor, { action, source, parentId: child.id })).rejects.toThrow(
        '自身'
      );
    const clone = await catalog.operate(actor, { action: 'copy', source, parentId: null });
    const copyContents = await catalog.list(actor, {
      parentId: clone.id,
      offset: 0,
      query: '',
      type: 'all'
    });
    expect(copyContents.data[0]?.name).toBe('Child');
    expect(copyContents.data[0]?.id).not.toBe(child.id);
    const copiedFiles = await catalog.list(actor, {
      parentId: copyContents.data[0]!.id,
      offset: 0,
      query: '',
      type: 'all'
    });
    expect(copiedFiles.data[0]?.name).toBe('content.txt');
    await catalog.operate(actor, { action: 'delete', source });
    await expect(catalog.ancestors(actor, child.id)).rejects.toThrow('目录不存在');
    await expect(catalog.get(actor, { id: file.id, kind: 'document' })).rejects.toThrow(
      '文件不存在'
    );
    const retained = await pool.query(
      'SELECT content FROM document_revisions WHERE document_id=$1',
      [file.id]
    );
    expect(retained.rows).toHaveLength(1);
    expect(
      (await catalog.get(actor, { id: copiedFiles.data[0]!.id, kind: 'document' })).preview
    ).toBe('\n');
  });
  it('copies immutable attachments with a distinct identity and a separate blob pin', async () => {
    await pool.query(
      `INSERT INTO artifacts (id,tenant_id,created_by,name,media_type,status,size_bytes,idempotency_key,blob_key,digest)
      VALUES ('stored',$1,$2,'image.png','image/png','available',4,$3,'sha256/bytes',$4)`,
      [
        actor.tenantId,
        actor.userId,
        `document-host:${actor.userId}:original`,
        `sha256:${'a'.repeat(64)}`
      ]
    );
    const copied = await catalog.operate(actor, {
      action: 'copy',
      source: { id: 'original', kind: 'attachment' },
      parentId: null
    });
    expect(copied.id).not.toBe('original');
    expect((await catalog.get(actor, { id: copied.id, kind: 'attachment' })).name).toBe(
      'image - 副本.png'
    );
    const pins = await pool.query("SELECT id FROM artifacts WHERE blob_key='sha256/bytes'");
    expect(pins.rows).toHaveLength(2);
  });
});
