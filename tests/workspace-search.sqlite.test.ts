import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/plugins/sessions';
import { SqliteDocumentStore, documentDigest } from '@keeco/document';
import { openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { SqliteFileCatalog } from '@keeco/files';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { SqliteWorkspaceSearch } from '../apps/api/src/workspace-search-sqlite.js';
import { registerWorkspaceSearchRoutes } from '../apps/api/src/workspace-search.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-workspace-search-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'search.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const store = await openSqliteSessionStore(db);
  const projects = await openSqliteProjects(db);
  const search = new SqliteWorkspaceSearch(db, 'personal');
  const create = async (title: string, index = 0) => {
    const id = newEntityId();
    await store.createSession({
      sessionId: id,
      ...actor,
      workspaceId: 'personal',
      ownerType: 'human',
      ownerId: actor.userId,
      title,
      now: new Date(1_800_000_000_000 + index)
    });
    // The store stamps updated_at from its own clock; order the fixtures explicitly.
    await db.query('UPDATE sessions SET updated_at=? WHERE id=?', [
      new Date(1_800_000_000_000 + index).toISOString(),
      id
    ]);
    return id;
  };
  const message = (
    sessionId: string,
    text: string,
    seq: number,
    audience: 'members' | 'owner' = 'members'
  ) =>
    store.foldItemEvent(actor, sessionId, {
      itemId: newEntityId(),
      kind: 'agent_message',
      parentItemId: null,
      audience,
      throughSeq: seq,
      payload: { text, sourceInputSeq: seq },
      now: new Date()
    });
  return { db, actor, store, projects, search, create, message };
}

it('searches persisted Chinese message content and project context within membership and history visibility', async () => {
  const w = await world();
  const id = await w.create('周会记录');
  const project = await w.projects.create(w.actor, {
    name: '季度发布',
    description: '安排发布窗口',
    commandKey: newEntityId()
  });
  await w.db.query(
    'INSERT INTO project_sessions(session_id,tenant_id,project_id,linked_by,linked_at) VALUES(?,?,?,?,?)',
    [id, w.actor.tenantId, project.id, w.actor.userId, Date.now()]
  );
  await w.message(id, '迁移方案需要保留旧数据', 2);
  await w.message(id, '仅所有者能看到的预算', 3, 'owner');
  expect(await w.search.sessions(w.actor, '迁移方案', 20)).toMatchObject([
    {
      id,
      title: '周会记录',
      location: '季度发布',
      matched_field: 'content',
      excerpt: '迁移方案需要保留旧数据'
    }
  ]);
  expect(await w.search.sessions(w.actor, '季度发布', 20)).toMatchObject([
    { id, matched_field: 'title' }
  ]);
  expect(await w.projects.search(w.actor, '发布窗口', 20)).toMatchObject([{ id: project.id }]);
  expect(await w.search.sessions({ ...w.actor, userId: newEntityId() }, '迁移', 20)).toEqual([]);
  expect(await w.search.sessions({ ...w.actor, tenantId: newEntityId() }, '', 20)).toEqual([]);
  await expect(w.projects.search({ ...w.actor, userId: newEntityId() }, '', 20)).rejects.toThrow();
  await w.db.query(
    "UPDATE session_memberships SET role='viewer',history_grant=0,history_from_input_seq=3 WHERE session_id=?",
    [id]
  );
  expect(await w.search.sessions(w.actor, '迁移方案', 20)).toEqual([]);
  expect(await w.search.sessions(w.actor, '预算', 20)).toEqual([]);
  await w.message(id, '新的公开进度', 4);
  expect(await w.search.sessions(w.actor, '公开进度', 20)).toHaveLength(1);
  await w.db.query("UPDATE session_memberships SET status='removed' WHERE session_id=?", [id]);
  expect(await w.search.sessions(w.actor, '', 20)).toEqual([]);
});

it('finds older sessions beyond the sidebar page and paginates the shared API without duplicating rows', async () => {
  const w = await world();
  const ids = [];
  for (let i = 0; i < 105; i++)
    ids.push(await w.create(i ? `工作记录 ${i}` : '旧记录独有关键词', i));
  expect(await w.search.sessions(w.actor, '独有关键词', 20)).toMatchObject([{ id: ids[0] }]);
  const app = Fastify();
  cleanup.push(() => app.close());
  registerWorkspaceSearchRoutes(app, {
    resolveActor: () => w.actor,
    sourcesForRequest: () => [
      { category: 'sessions', search: (q, take) => w.search.sessions(w.actor, q, take) }
    ]
  });
  const pages = [];
  for (const offset of [0, 20]) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/search/query',
      payload: { query: '', category: 'sessions', offset }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      hasMore: true,
      unavailable: [],
      categories: ['sessions']
    });
    expect(response.json().items).toHaveLength(20);
    pages.push(...response.json().items);
  }
  expect(new Set(pages.map((row) => row.id)).size).toBe(40);
  expect(pages[0].href).toBe(`/session/${ids.at(-1)}`);
  await w.db.query("UPDATE sessions SET lifecycle='tombstoned' WHERE id=?", [ids[0]!]);
  expect(await w.search.sessions(w.actor, '独有关键词', 20)).toEqual([]);
});

it('searches owned text documents using existing read guards and excludes deleted files', async () => {
  const w = await world();
  const documents = new SqliteDocumentStore(w.db);
  await documents.initialize();
  await openSqliteArtifactMetaStore(w.db);
  const catalog = await SqliteFileCatalog.open(w.db, documents);
  const id = newEntityId();
  const content = Buffer.from('部署手册包含故障恢复步骤');
  const digest = documentDigest(content);
  await documents.commitBatch(w.actor, id, {
    expectedVersion: 0,
    revision: { id, version: 1, content, digest, format: 'text', sourceName: '维护说明.txt' },
    proposals: [],
    receipt: { key: 'create', digest, response: {} }
  });
  const folder = await catalog.createFolder(w.actor, { name: '运维资料' });
  await catalog.place(w.actor, { kind: 'document', id, parentId: folder.id });
  expect(await catalog.search(w.actor, { query: '故障恢复', take: 20 })).toMatchObject([
    { id, parentId: folder.id, matchedField: 'content', excerpt: content.toString() }
  ]);
  expect(
    await catalog.search({ ...w.actor, userId: newEntityId() }, { query: '维护说明', take: 20 })
  ).toEqual([]);
  const denied = catalog.withDocumentAccess(async () => {
    throw new Error('document read revoked');
  });
  await expect(denied.search(w.actor, { query: '故障恢复', take: 20 })).rejects.toThrow(
    'document read revoked'
  );
  await catalog.operate(w.actor, { action: 'delete', source: { kind: 'folder', id: folder.id } });
  expect(await catalog.search(w.actor, { query: '故障恢复', take: 20 })).toEqual([]);
});
