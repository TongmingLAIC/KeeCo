import { allowedSessionApplication } from './helpers/session-application.js';
import Fastify, { type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { dispatched, principal as connectionPrincipal } from './helpers/run-connection-binding.js';
import type { ConnectionInteractionView } from '@keeco/contracts';
import {
  SessionEventReader,
  SessionItemProjection,
  SessionPreviewHub,
  openSqliteSessionStore,
  type SqlSessionStore
} from '@keeco/session';
import { registerSessionEventRoutes } from '../apps/api/src/session-events.js';
import type { SessionAttentionPage } from '@keeco/contracts';

// Real isolated persistence. These are interaction records, not model responses.
let root: string, database: SqliteDatabase, store: SqlSessionStore;
let app: ReturnType<typeof Fastify>;
let hydration:
  | ((
      items: import('@keeco/contracts').SessionItemView[]
    ) => Promise<import('@keeco/contracts').SessionItemView[]>)
  | undefined;
const actor = { tenantId: connectionPrincipal.tenantId, userId: connectionPrincipal.subject.id };
let connectionRead: (
  sessionId: string,
  principal: typeof connectionPrincipal
) => Promise<ConnectionInteractionView[] | null>;
let runStore: SqliteRunStore;
let resourceActors: { tenantId: string; userId: string }[];
let principalFor: (candidate: { tenantId: string; userId: string }) => typeof connectionPrincipal;
const scope = { tenantId: actor.tenantId };
const create = async (ownerId = actor.userId, tenantId = actor.tenantId, now = new Date()) => {
  const sessionId = newEntityId();
  await store.createSession({
    tenantId,
    sessionId,
    workspaceId: 'default',
    ownerType: 'human',
    ownerId,
    title: sessionId,
    now
  });
  return sessionId;
};
const event = async (
  sessionId: string,
  kind: 'question' | 'call' | 'notice' = 'question',
  payload: unknown = { question: '请确认', status: 'open' },
  tenantId = actor.tenantId,
  audience: 'members' | 'owner' = 'members',
  itemId = newEntityId()
) => {
  const id = newEntityId();
  await store.appendEvents({ tenantId }, sessionId, [
    {
      eventId: id,
      itemId,
      type:
        kind === 'question'
          ? 'question.asked'
          : kind === 'call'
            ? 'call.updated'
            : 'decision.updated',
      audience,
      actor: { type: 'human', id: actor.userId },
      source: { kind: 'session', id: sessionId, eventId: id },
      payload,
      occurredAt: new Date()
    }
  ]);
  return itemId;
};
const read = async (query = '') => {
  const response = await app.inject('/api/v1/session-attention' + query);
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as SessionAttentionPage;
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-attention-'));
  database = await SqliteDatabase.open(join(root, 'owner.db'));
  runStore = await SqliteRunStore.open(database);
  store = await openSqliteSessionStore(database);
  hydration = undefined;
  connectionRead = async () => [];
  resourceActors = [actor];
  principalFor = (candidate) => {
    expect(candidate).toEqual(actor);
    return connectionPrincipal;
  };
  app = Fastify();
  app.addHook('onRequest', async (request: FastifyRequest) => {
    request.resourceActors = resourceActors;
  });
  registerSessionEventRoutes(app, {
    application: allowedSessionApplication,
    connectionRequests: {
      principalOf: (_request, candidate) => principalFor(candidate),
      interactions: {
        listSession: async ({ sessionId, principal }) => connectionRead(sessionId, principal)
      }
    },
    store,
    reader: new SessionEventReader({ store }),
    projection: new SessionItemProjection({ store }),
    hub: new SessionPreviewHub(),
    hydrateItems: async (_scope, items) => (hydration ? hydration(items) : items),
    resolveActor: () => actor
  });
});
afterEach(async () => {
  await app.close();
  await database.close();
  await rm(root, { recursive: true, force: true });
});

describe('filtered session attention', () => {
  it('finds old unprojected questions without visiting newer idle sessions or returning history', async () => {
    const old = await create(undefined, undefined, new Date('2026-01-01'));
    const question = await event(old);
    for (let i = 0; i < 48; i++) {
      const id = await create();
      await store.foldItemEvent(scope, id, {
        itemId: newEntityId(),
        kind: 'agent_message',
        parentItemId: null,
        audience: 'members',
        throughSeq: 0,
        payload: { text: 'ordinary history' },
        now: new Date()
      });
    }
    const first = await read();
    expect(first.failed).toBe(0);
    expect(first.nextCursor).toBeNull();
    expect(first.sessions.map((row) => row.detail.session.id)).toEqual([old]);
    expect(first.sessions[0]?.items.map((row) => row.itemId)).toEqual([question]);
    expect(await read()).toEqual(first);
    const id = newEntityId();
    await store.appendEvents(scope, old, [
      {
        eventId: id,
        itemId: question,
        type: 'question.answered',
        source: { kind: 'session', id: old, eventId: id },
        actor: { type: 'human', id: actor.userId },
        payload: {},
        occurredAt: new Date()
      }
    ]);
    expect((await read()).sessions).toEqual([]);
  });

  it('filters by ownership, tenant, role, audience and history even with explicit IDs', async () => {
    const owned = await create();
    await event(owned);
    const other = await create(newEntityId());
    await event(other);
    const tenant = newEntityId();
    const foreign = await create(actor.userId, tenant);
    await event(foreign, 'question', {}, tenant);
    const shared = await create(newEntityId());
    await store.addMembership({
      ...scope,
      sessionId: shared,
      principalType: 'human',
      principalId: actor.userId,
      role: 'editor',
      historyGrant: false,
      historyFromInputSeq: 5,
      now: new Date()
    });
    await event(shared, 'question', { sourceInputSeq: 4, question: 'private history' });
    await event(
      shared,
      'question',
      { sourceInputSeq: 5, question: 'owner secret' },
      actor.tenantId,
      'owner'
    );
    const visible = await event(shared, 'question', { sourceInputSeq: 5, question: 'visible' });
    const viewer = await create(newEntityId());
    await event(viewer);
    await store.addMembership({
      ...scope,
      sessionId: viewer,
      principalType: 'human',
      principalId: actor.userId,
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    const result = await read('?sessionIds=' + [owned, other, foreign, shared, viewer].join(','));
    expect(result.sessions.map((row) => row.detail.session.id).sort()).toEqual(
      [owned, shared].sort()
    );
    expect(
      result.sessions
        .find((row) => row.detail.session.id === shared)
        ?.items.map((row) => row.itemId)
    ).toEqual([visible]);
    expect((await read('?sessionIds=' + other)).sessions).toEqual([]);
    expect((await read('?sessionIds=')).sessions).toEqual([]);
  });

  it('keeps approvals and human failure decisions and pages candidates', async () => {
    const ids = [];
    for (let i = 0; i < 23; i++) {
      const id = await create();
      ids.push(id);
      await event(
        id,
        i % 2 ? 'call' : 'notice',
        i % 2
          ? { approval: { status: 'pending' } }
          : {
              decision: {
                providerKind: 'human',
                point: 'agent.failure.recover',
                status: 'answered'
              }
            }
      );
    }
    const first = await read();
    expect(first.sessions).toHaveLength(20);
    expect(first.nextCursor).toBeTruthy();
    const second = await read('?cursor=' + encodeURIComponent(first.nextCursor!));
    expect(second.sessions).toHaveLength(3);
    expect(second.nextCursor).toBeNull();
    expect(
      new Set([...first.sessions, ...second.sessions].map((row) => row.detail.session.id))
    ).toEqual(new Set(ids));
  });
  it('reads questions without an execution ledger and does not project unrelated new history', async () => {
    await database.query('DROP TABLE agent_runs');
    const idle = await create();
    const id = newEntityId();
    await store.appendEvents(scope, idle, [
      {
        eventId: id,
        itemId: newEntityId(),
        type: 'agent.message.committed',
        source: { kind: 'session', id: idle, eventId: id },
        actor: { type: 'human', id: actor.userId },
        payload: { text: 'ordinary history' },
        occurredAt: new Date()
      }
    ]);
    const pending = await create();
    await event(pending);
    expect((await read()).sessions.map((row) => row.detail.session.id)).toEqual([pending]);
    expect(await store.projectionOffset(scope, idle, 'items')).toBe(-1);
  });

  it('retains readable results on partial failure and discards access revoked during hydration', async () => {
    const good = await create();
    await event(good);
    const bad = await create();
    await event(bad);
    const shared = await create(newEntityId());
    await event(shared);
    await store.addMembership({
      ...scope,
      sessionId: shared,
      principalType: 'human',
      principalId: actor.userId,
      role: 'editor',
      historyGrant: true,
      now: new Date()
    });
    hydration = async (items) => {
      if (items[0]?.sessionId === bad) throw new Error('read unavailable');
      if (items[0]?.sessionId === shared)
        await store.removeMembership(scope, shared, 'human', actor.userId, new Date());
      return items;
    };
    const result = await read();
    expect(result.failed).toBe(1);
    expect(result.sessions.map((row) => row.detail.session.id)).toEqual([good]);
  });
});

it('returns a connection-only session through the existing authority and keeps failed reads visible', async () => {
  const sessionId = await create();
  const run = await dispatched(runStore);
  await database.query("UPDATE agent_runs SET session_id=?, run_role='root' WHERE id=?", [
    sessionId,
    run.run.id
  ]);
  const request: ConnectionInteractionView = {
    id: newEntityId(),
    runId: run.run.id,
    callId: 'original-call',
    requestDigest: 'sha256:' + 'a'.repeat(64),
    revision: 1,
    status: 'pending',
    selection: null,
    ready: false,
    expiresAt: '2030-01-01T00:00:00Z',
    requirement: {
      providerId: 'http-request',
      providerTitle: 'HTTP 服务',
      connectorId: 'http-request',
      operationId: 'get',
      operationTitle: 'GET 请求',
      operationVersion: '2.0.0',
      requestedScopes: ['http.request'],
      reason: 'none',
      candidates: []
    }
  };
  let calls = 0;
  connectionRead = async (id) => {
    expect(id).toBe(sessionId);
    calls++;
    return [request];
  };
  const result = await read();
  expect(result.sessions).toHaveLength(1);
  expect(result.sessions[0]?.items).toEqual([]);
  expect(result.sessions[0]?.connections).toEqual([request]);
  expect(calls).toBeGreaterThan(0);
  // A native child may be the only running owner of the pending interaction.
  await database.query("UPDATE agent_runs SET run_role='child', parent_run_id=? WHERE id=?", [
    newEntityId(),
    run.run.id
  ]);
  expect((await read()).sessions[0]?.connections).toEqual([request]);
  connectionRead = async () => {
    throw new Error('unavailable');
  };
  expect(await read()).toMatchObject({ sessions: [], failed: 1 });
  connectionRead = async () => null;
  expect((await read()).sessions).toEqual([]);
  connectionRead = async () => [
    { ...request, status: 'dismissed' },
    { ...request, id: newEntityId(), status: 'expired' }
  ];
  expect((await read()).sessions).toEqual([]);
  const shared = await create(newEntityId());
  await store.addMembership({
    ...scope,
    sessionId: shared,
    principalType: 'human',
    principalId: actor.userId,
    role: 'editor',
    historyGrant: true,
    now: new Date()
  });
  await database.query('UPDATE agent_runs SET session_id=? WHERE id=?', [shared, run.run.id]);
  connectionRead = async () => {
    await store.removeMembership(scope, shared, 'human', actor.userId, new Date());
    return [request];
  };
  expect((await read()).sessions).toEqual([]);
});

it('derives connection readers only from server-visible resource actors and retains the account proof', async () => {
  const other = { tenantId: newEntityId(), userId: newEntityId() };
  const sessionId = await create(other.userId, other.tenantId);
  await event(sessionId, 'question', { question: 'visible' }, other.tenantId);
  let principalCalls = 0;
  principalFor = (candidate) => {
    expect(candidate).toEqual(other);
    principalCalls++;
    return {
      ...connectionPrincipal,
      tenantId: candidate.tenantId,
      subject: { kind: 'user', id: candidate.userId }
    };
  };
  connectionRead = async (id, principal) => {
    expect(id).toBe(sessionId);
    expect(principal.accountAuthentication).toEqual(connectionPrincipal.accountAuthentication);
    expect(principal.tenantId).toBe(other.tenantId);
    expect(principal.subject.id).toBe(other.userId);
    return [];
  };
  // Explicit IDs cannot create an additional resource actor.
  expect((await read('?sessionIds=' + sessionId)).sessions).toEqual([]);
  expect(principalCalls).toBe(0);
  resourceActors = [actor, other];
  expect((await read()).sessions.map((row) => row.detail.session.id)).toEqual([sessionId]);
  expect(principalCalls).toBe(1);
  resourceActors = [actor];
  expect((await read()).sessions).toEqual([]);
});
