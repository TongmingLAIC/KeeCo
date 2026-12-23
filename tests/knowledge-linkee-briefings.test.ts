import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { createMemorySessionCore, InMemorySessionStore } from '@keeco/session';
import { SqliteDatabase } from '@keeco/storage';
import { schemaMismatches, sqliteEngine } from '@keeco/storage/driver';
import {
  initializeLinkeeDelivery,
  knowledgeLinkeeDeliveryTable
} from '@keeco/plugins/knowledge-subscription/host/plans';
import { registerLinkeeBriefings } from '../packages/plugins/src/modules/knowledge-subscription/host/briefings.js';
import { sessionApplicationFailureOf } from '../apps/api/src/session-application-policy.js';
import { allowedSessionApplication } from './helpers/session-application.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-public-brief-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  cleanup.push(() => db.close());
  const community = Fastify();
  cleanup.push(() => community.close());
  const item = () => ({
    id: newEntityId(),
    title: '隔离期次',
    summary: '隔离摘要',
    topic: 'ai-os',
    periodEnd: '2026-12-17',
    articleCount: 1,
    articles: [
      {
        content: {
          sourceName: '测试',
          summary: '正文',
          sourceUrl: 'https://example.org/read',
          title: '本期来源'
        }
      }
    ]
  });
  const data = { issue: item(), empty: false };
  community.get('/api/briefings/published', () => ({
    items: data.empty ? [] : [{ id: data.issue.id }]
  }));
  community.get('/api/briefings/published/detail', () => data.issue);
  const origin = await community.listen({ host: '127.0.0.1', port: 0 });
  const actor = { tenantId: newEntityId(), userId: newEntityId(), ownerId: newEntityId() };
  const binding = {
    installationId: newEntityId(),
    packageId: newEntityId(),
    packageKey: 'knowledge-subscription',
    packageDigest: 'sha256:' + 'a'.repeat(64),
    controlVersion: 1,
    componentId: 'knowledge',
    resourceId: newEntityId()
  };
  const access = { owner: actor, enabled: true };
  const plugin = {
    resolve: async () => (access.enabled ? binding : null),
    assert: async () => {
      if (!access.enabled) throw new Error('revoked');
    },
    withCommit: async <T>(_actor: unknown, _binding: unknown, task: () => Promise<T>) => task()
  };
  await initializeLinkeeDelivery(db);
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const app = Fastify();
  cleanup.push(() => app.close());
  app.decorateRequest('localActor', null);
  app.addHook('onRequest', async (request) => {
    request.localActor = actor;
  });
  registerLinkeeBriefings({
    app,
    actor: (request) => request.localActor,
    failureOf: sessionApplicationFailureOf,
    storage: sqliteEngine(db),
    workspaceId: 'local',
    store,
    resolveActor: async () => access.owner,
    plugin,
    application: allowedSessionApplication,
    community: { origin }
  });
  await app.ready();
  const endpoint = '/api/v1/knowledge-subscription/briefings';
  const read = async () => app.inject({ method: 'GET', url: endpoint });
  const toggle = async (receiving: boolean) =>
    app.inject({ method: 'POST', url: endpoint, payload: { receiving } });
  return { db, core, store, actor, binding, access, item, data, read, toggle };
}

it('keeps the delivery session and edition when initializing an existing subscription', async () => {
  const { db, toggle, read, data } = await fixture();
  const { sessionId } = (await toggle(true)).json();
  await initializeLinkeeDelivery(db);
  expect(await schemaMismatches(sqliteEngine(db), knowledgeLinkeeDeliveryTable)).toEqual([]);
  expect((await read()).json()).toMatchObject({ receiving: true, sessionId });
  expect(
    (
      await db.query('SELECT last_edition FROM knowledge_linkee_delivery WHERE session_id=?', [
        sessionId
      ])
    ).rows
  ).toEqual([{ last_edition: data.issue.id }]);
});

it('delivers a public edition once to a dedicated personal session and keeps the history on unsubscribe', async () => {
  const { data, core, store, actor, read, toggle, item } = await fixture();
  expect((await read()).json()).toMatchObject({
    receiving: false,
    linkeeBrief: { id: data.issue.id }
  });
  expect(core.sessions.size).toBe(0);
  const [first, second] = await Promise.all([toggle(true), toggle(true)]);
  expect(first.statusCode).toBe(200);
  const id = first.json().sessionId;
  expect(second.json().sessionId).toBe(id);
  const events = async () =>
    (await store.listEvents(actor, id, {})).events.filter(
      (row) => row.type === 'knowledge.brief.published'
    );
  expect(core.sessions.size).toBe(1);
  expect(await events()).toHaveLength(1);
  expect((await events())[0]?.payload).toMatchObject({
    text: expect.stringContaining('https://example.org/read')
  });
  data.issue = item();
  await read();
  expect(await events()).toHaveLength(1);
  await toggle(true);
  expect(await events()).toHaveLength(2);
  await toggle(false);
  expect((await read()).json().receiving).toBe(false);
  expect(await events()).toHaveLength(2);
});
it('keeps the empty feed usable, isolates the installation and refuses a stale owner', async () => {
  const { access, binding, data, core, toggle, read } = await fixture();
  data.empty = true;
  expect((await toggle(true)).json()).toEqual({ receiving: true, linkeeBrief: null });
  expect(core.sessions.size).toBe(0);
  binding.installationId = newEntityId();
  expect((await read()).json().receiving).toBe(false);
  access.enabled = false;
  expect((await read()).statusCode).toBe(409);
  access.owner = { ...access.owner, ownerId: newEntityId() };
  expect((await toggle(true)).statusCode).toBe(403);
});
it('never attributes an incomplete or unsafe edition to the publisher', async () => {
  const { data, read, toggle, core } = await fixture();
  data.issue.articleCount = 2;
  expect((await read()).json()).toMatchObject({ linkeeBrief: null, unavailable: true });
  data.issue.articleCount = 1;
  data.issue.articles[0]!.content.sourceUrl = 'https://example.org@127.0.0.1/';
  expect((await toggle(true)).json()).toMatchObject({ linkeeBrief: null, unavailable: true });
  expect(core.sessions.size).toBe(0);
});

it('only shows the editorial log and release time when explicitly published for this edition', async () => {
  const { data, read } = await fixture();
  const { linkeeBrief } = (await read()).json();
  expect(linkeeBrief).not.toHaveProperty('publishedAt');
  expect(linkeeBrief).not.toHaveProperty('production');
  const release = {
    number: 2,
    publishedAt: '2026-12-17T08:00:00+08:00',
    production: [
      { agent: '编辑', completedAt: '2026-12-17T07:50:00+08:00', description: '核对原文' }
    ]
  };
  Object.assign(data.issue, release);
  expect((await read()).json().linkeeBrief).toMatchObject(release);
});

it.each(['invited', 'archived'])(
  'pauses delivery to a session that is no longer private and open (%s)',
  async (change) => {
    const { actor, store, data, item, read, toggle } = await fixture();
    const id = (await toggle(true)).json().sessionId;
    if (change === 'invited') {
      await store.addMembership({
        sessionId: id,
        tenantId: actor.tenantId,
        principalType: 'human',
        principalId: newEntityId(),
        role: 'viewer',
        historyGrant: false,
        now: new Date()
      });
    } else {
      const session = await store.getSession(actor, id);
      await store.setLifecycle(actor, id, 'archived', session!.revision, new Date());
    }
    data.issue = item();
    expect((await toggle(true)).json()).toMatchObject({ receiving: true, paused: true });
    expect((await read()).json()).not.toHaveProperty('sessionId');
    const delivered = (await store.listEvents(actor, id, {})).events.filter(
      (event) => event.type === 'knowledge.brief.published'
    );
    expect(delivered).toHaveLength(1);
    expect((await toggle(false)).json().receiving).toBe(false);
  }
);
