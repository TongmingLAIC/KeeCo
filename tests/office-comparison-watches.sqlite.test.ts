import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { documentDigest, InMemoryDocumentStore } from '@keeco/document';
import { isEntityId } from '@keeco/ids';
import { applyDocumentCollaborationSchema } from '@keeco/local-schema';
import { sqliteEngine, SqliteDatabase } from '@keeco/storage';
import {
  DocumentCollaboration,
  registerDocumentCollaborationRoutes
} from '../apps/api/src/document-collaboration.js';
import { compatPrincipal } from './helpers/compat-principal.js';

it('tracks only authorized positions across restarts and keeps changes pending until acknowledged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-office-comparisons-'));
  const path = join(root, 'host.sqlite');
  let db = await SqliteDatabase.open(path);
  const documents = new InMemoryDocumentStore();
  const actor = { tenantId: 'tenant', userId: 'owner' };
  const read = vi.spyOn(documents, 'readDocument');
  let denied = false;
  let app = Fastify();
  const mount = async () => {
    await applyDocumentCollaborationSchema(db);
    app.addHook('onRequest', async (request) => {
      const user = request.headers['x-user'] || actor.userId;
      if (user === 'guest') return;
      request.sessionPrincipal = compatPrincipal(actor.tenantId, String(user));
      const accountId = String(request.headers['x-account'] ?? 'account-' + user);
      if (!accountId) return;
      request.sessionPrincipal.accountId = accountId;
      request.sessionPrincipal.accountAuthentication = {
        kind: 'account-session',
        accountId: String(request.headers['x-proof'] ?? accountId),
        sessionId: 'test-session'
      };
    });
    registerDocumentCollaborationRoutes(app, {
      store: new DocumentCollaboration(sqliteEngine(db), documents),
      resolveActor: (request) => ({ ...actor, userId: request.sessionPrincipal!.user.id }),
      admitComparison: async (_request, _actor, action) => {
        if (denied) throw Object.assign(new Error('denied'), { statusCode: 403 });
        return action();
      }
    });
  };
  const commit = async (id: string, format: 'docx' | 'xlsx', version: number) => {
    const content = Buffer.from(id + version);
    const digest = documentDigest(content);
    await documents.commitBatch(actor, id, {
      expectedVersion: version - 1,
      revision: { id, version, digest, format, sourceName: id + '.' + format, content },
      proposals: [],
      receipt: { key: id + version, digest, response: {} }
    });
    return {
      documentId: id,
      version,
      digest,
      format,
      name: 'untrusted-name',
      label: 'private-excerpt',
      attachmentId: 'private-attachment'
    };
  };
  const url = '/api/v1/documents/comparisons';
  try {
    await mount();
    const selection = {
      ...(await commit('ledger', 'xlsx', 1)),
      sheetId: 's1',
      cell: 'C2'
    };
    const source = { selection, comparisonRole: 'source', intent: 'analyze', annotations: [] };
    const target = {
      selection: { ...(await commit('report', 'docx', 1)), blockId: 'p1' },
      comparisonRole: 'target',
      intent: 'suggest',
      annotations: [
        {
          id: 'review',
          text: 'private-comment',
          status: 'open',
          selection,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ]
    };
    const payload = { references: [source, target] };
    const post = (references: unknown[], user = 'owner') =>
      app.inject({
        method: 'POST',
        url,
        payload: { references },
        headers: { 'x-user': user }
      });
    expect((await post(payload.references, 'guest')).statusCode).toBe(401);
    expect((await post(payload.references, 'other')).statusCode).toBe(404);
    expect((await post([source])).statusCode).toBe(400);
    expect((await post([source, { ...target, intent: 'edit' }])).statusCode).toBe(400);
    const created = await post(payload.references);
    expect(created.statusCode).toBe(200);
    const { id } = created.json();
    expect(isEntityId(id)).toBe(true);
    expect((await post([target, source])).statusCode).toBe(409);
    const row = await db.query(
      'SELECT owner_kind,owner_id,selections FROM office_comparison_watches'
    );
    expect(row.rows[0]).toMatchObject({ owner_kind: 'account', owner_id: 'account-owner' });
    expect(JSON.stringify(row.rows)).not.toMatch(/private-|untrusted|suggest/);
    await app.close();
    await db.close();
    db = await SqliteDatabase.open(path);
    app = Fastify();
    await mount();
    const list = async () => (await app.inject(url)).json().items;
    expect((await app.inject({ url, headers: { 'x-user': 'other' } })).json().items).toEqual([]);
    const unlinked = { 'x-account': 'different-account' };
    expect((await app.inject({ url, headers: unlinked })).json().items).toEqual([]);
    expect((await app.inject({ url, headers: { 'x-account': '' } })).statusCode).toBe(403);
    expect((await app.inject({ url, headers: { 'x-proof': 'stale' } })).statusCode).toBe(403);
    const relinked = await app.inject({
      url,
      headers: { 'x-account': 'account-owner', 'x-user': 'other' }
    });
    expect(relinked.json().items).toEqual([
      { id, revision: 1, unavailable: true, references: [], heads: [] }
    ]);
    expect(
      (
        await app.inject({
          url: url + '/' + id,
          method: 'DELETE',
          headers: unlinked,
          payload: { expectedRevision: 1 }
        })
      ).statusCode
    ).toBe(409);
    const newer = {
      ...source,
      selection: { ...selection, ...(await commit('ledger', 'xlsx', 2)) }
    };
    const [watch] = await list();
    expect(watch).toMatchObject({
      id,
      revision: 1,
      references: [
        {
          selection: { version: 1, name: 'ledger.xlsx', label: 'C2' },
          annotations: [],
          intent: 'analyze'
        },
        {
          selection: { version: 1, name: 'report.docx', label: '' },
          annotations: [],
          intent: 'analyze'
        }
      ],
      heads: [
        { documentId: 'ledger', version: 2 },
        { documentId: 'report', version: 1 }
      ]
    });
    expect(JSON.stringify(watch)).not.toMatch(/private-|untrusted/);
    const item = url + '/' + id;
    const patch = (references: unknown[]) =>
      app.inject({
        method: 'PATCH',
        url: item,
        payload: { expectedRevision: 1, references }
      });
    expect((await patch(payload.references)).statusCode).toBe(409);
    expect(
      (
        await patch([
          { ...newer, comparisonRole: 'target' },
          { ...target, comparisonRole: 'source', intent: 'analyze' }
        ])
      ).statusCode
    ).toBe(409);
    const refreshed = [{ ...newer, selection: { ...newer.selection, cell: 'D4' } }, target];
    expect((await patch(refreshed)).statusCode).toBe(200);
    expect((await patch(refreshed)).statusCode).toBe(409);
    expect((await list())[0].references[0].selection).toMatchObject({ version: 2, cell: 'D4' });
    denied = true;
    expect(await list()).toEqual([
      { id, revision: 2, unavailable: true, references: [], heads: [] }
    ]);
    expect((await post(refreshed)).statusCode).toBe(403);
    const stop = (expectedRevision: number, user = 'owner') =>
      app.inject({
        method: 'DELETE',
        url: item,
        headers: { 'x-user': user },
        payload: { expectedRevision }
      });
    expect((await stop(2, 'other')).statusCode).toBe(409);
    expect((await stop(1)).statusCode).toBe(409);
    expect((await stop(2)).json()).toEqual({ id });
    expect(await list()).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('upgrades user-scoped watches only for their matching local owner and reopens them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-watch-upgrade-'));
  const path = join(root, 'isolated.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    await db.migrate('office-comparison-watches', 1, [
      {
        sql: `CREATE TABLE office_comparison_watches (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
        group_digest TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
        selections TEXT NOT NULL CHECK(json_valid(selections)),
        UNIQUE (tenant_id,owner_user_id,group_digest))`
      }
    ]);
    await db.query(
      'CREATE TABLE host_owners(singleton INTEGER PRIMARY KEY, tenant_id TEXT, owner_user_id TEXT, owner_id TEXT)'
    );
    await db.query("INSERT INTO host_owners VALUES(1,'other','user','owner')");
    await db.query(
      "INSERT INTO office_comparison_watches VALUES('watch','tenant','user','group',3,'[]')"
    );
    await expect(applyDocumentCollaborationSchema(db)).rejects.toThrow();
    expect((await db.query('SELECT owner_user_id FROM office_comparison_watches')).rows).toEqual([
      { owner_user_id: 'user' }
    ]);
    await db.query("UPDATE host_owners SET tenant_id='tenant',owner_user_id='other'");
    await expect(applyDocumentCollaborationSchema(db)).rejects.toThrow();
    await db.query("UPDATE host_owners SET owner_user_id='user'");
    await applyDocumentCollaborationSchema(db);
    await db.close();
    db = await SqliteDatabase.open(path);
    await applyDocumentCollaborationSchema(db);
    expect((await db.query('SELECT * FROM office_comparison_watches')).rows).toEqual([
      {
        id: 'watch',
        tenant_id: 'tenant',
        owner_kind: 'local-owner',
        owner_id: 'owner',
        group_digest: 'group',
        revision: 3,
        selections: '[]'
      }
    ]);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
