import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SessionError } from '@keeco/plugins/sessions';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  type SessionExecutionPort
} from '@keeco/session';
import { registerKeeBotHandoffRoute } from '../apps/api/src/keebot-handoff.js';
import type { ResidentAgent, ResidentAgentOwner } from '../apps/api/src/resident-agent-store.js';
import type { ResidentAgents } from '../apps/api/src/resident-agents.js';

const scope = { tenantId: 'tenant', workspaceId: 'workspace' };
const idleExecution: SessionExecutionPort = {
  preflight: async () => ({ ok: true }),
  submitRun: async () => {
    throw new Error('submitRun must not run');
  },
  cancelRun: async () => true,
  runStatus: async () => null
};
const owner: ResidentAgentOwner = {
  tenantId: scope.tenantId,
  ownerId: 'owner',
  userId: 'owner'
};
const clock = new Date('2026-12-25T00:00:00Z');
const now = () => clock;

async function harness(status: ResidentAgent['status'] = 'active') {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  let submittedRuns = 0;
  const execution: SessionExecutionPort = {
    preflight: async () => ({ ok: true }),
    submitRun: async () => {
      submittedRuns += 1;
      return { outcome: 'created', runId: newEntityId() };
    },
    cancelRun: async () => true,
    runStatus: async () => null
  };
  const service = new SessionService({ store, admission, execution, now });
  const create = async () => {
    const id = newEntityId();
    await store.createSession({
      sessionId: id,
      ...scope,
      ownerType: 'human',
      ownerId: owner.userId,
      title: '',
      now: now()
    });
    return id;
  };
  const sourceSessionId = await create();
  const homeSessionId = await create();
  let ensureCalls = 0;
  const agents = {
    async ensure(requested: ResidentAgentOwner, key: string) {
      ensureCalls += 1;
      if (key !== 'keeco.kee') return null;
      if (requested.userId !== owner.userId)
        throw new SessionError('permission_denied', '常驻智能体的会话成员授权已变化。');
      return {
        id: 'binding',
        tenantId: requested.tenantId,
        ownerId: requested.ownerId,
        ownerUserId: requested.userId,
        packageKey: key,
        packageVersion: '1',
        agentId: 'agent',
        installationId: 'installation',
        homeSessionId,
        status,
        quietHours: null
      };
    }
  } as unknown as ResidentAgents;
  const app = Fastify();
  registerKeeBotHandoffRoute(app, {
    service,
    store,
    agents,
    workspaceId: scope.workspaceId,
    ownerForRequest: () => owner
  });
  await app.ready();
  const call = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/v1/keebot/handoff', payload });
  const notices = () =>
    (core.events.get(sourceSessionId) ?? []).filter((event) => event.type === 'keebot.handoff');
  return {
    app,
    call,
    core,
    ensureCalls: () => ensureCalls,
    homeSessionId,
    notices,
    service,
    sourceSessionId,
    submittedRuns: () => submittedRuns
  };
}

it('hands a source-session message to the KeeBot home session and leaves one notice', async () => {
  const h = await harness();
  const first = await h.call({ sessionId: h.sourceSessionId, text: '帮我接着这条查下去' });
  expect(first.statusCode).toBe(202);
  const body = first.json();
  expect(body).toMatchObject({
    status: 'accepted',
    homeSessionId: h.homeSessionId,
    disposition: 'scheduled',
    replayed: false
  });
  expect(h.ensureCalls()).toBe(1);
  expect(h.submittedRuns()).toBe(1);
  // The home-session input carries the handoff provenance.
  const accepted = (h.core.events.get(h.homeSessionId) ?? []).find(
    (event) => event.type === 'input.accepted'
  );
  expect(accepted?.payload).toMatchObject({
    origin: 'keebot-handoff',
    sourceSessionId: h.sourceSessionId
  });
  const [notice] = h.notices();
  expect(notice).toBeTruthy();
  expect(notice?.itemId).toBe(`keebot-handoff:${body.inputId}`);
  expect(notice?.actor).toEqual({ type: 'human', id: owner.userId });
  expect(notice?.payload).toMatchObject({
    homeSessionId: h.homeSessionId,
    inputId: body.inputId,
    disposition: 'scheduled',
    excerpt: '帮我接着这条查下去'
  });
  await h.app.close();
});

it('replays the stored receipt by submissionToken and appends the notice once', async () => {
  const h = await harness();
  const { submissionToken: token } = await h.service.createDraft(scope.tenantId, {
    type: 'human',
    id: owner.userId
  });
  const first = await h.call({
    sessionId: h.sourceSessionId,
    text: '同一条',
    submissionToken: token
  });
  const replay = await h.call({
    sessionId: h.sourceSessionId,
    text: '同一条',
    submissionToken: token
  });
  expect(first.statusCode).toBe(202);
  // The replayed receipt keeps its original disposition (scheduled → 202).
  expect(replay.statusCode).toBe(202);
  expect(replay.json()).toMatchObject({ inputId: first.json().inputId, replayed: true });
  const changed = await h.call({
    sessionId: h.homeSessionId,
    text: '同一条',
    submissionToken: token
  });
  expect(changed.statusCode).toBe(409);
  expect(h.submittedRuns()).toBe(1);
  expect(h.notices()).toHaveLength(1);
  await h.app.close();
});

it('refuses a requester without input.submit on the source session before any binding work', async () => {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const homeSessionId = newEntityId();
  for (const sessionId of [newEntityId(), homeSessionId])
    await store.createSession({
      sessionId,
      ...scope,
      ownerType: 'human',
      ownerId: owner.userId,
      title: '',
      now: now()
    });
  await store.addMembership({
    sessionId: core.sessions.keys().next().value as string,
    tenantId: scope.tenantId,
    principalType: 'human',
    principalId: 'reader',
    role: 'reviewer',
    historyGrant: true,
    now: now()
  });
  let ensureCalls = 0;
  const agents = {
    async ensure() {
      ensureCalls += 1;
      throw new Error('ensure must not run');
    }
  } as unknown as ResidentAgents;
  const app = Fastify();
  registerKeeBotHandoffRoute(app, {
    service: new SessionService({ store, admission, execution: idleExecution, now }),
    store,
    agents,
    workspaceId: scope.workspaceId,
    ownerForRequest: () => ({ ...owner, userId: 'reader', ownerId: 'reader' })
  });
  await app.ready();
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/keebot/handoff',
    payload: { sessionId: core.sessions.keys().next().value, text: '看看' }
  });
  expect(response.statusCode).toBe(403);
  expect(response.json().error.code).toBe('permission_denied');
  expect(ensureCalls).toBe(0);
  await app.close();
});

it('refuses a requester who does not own the KeeBot binding', async () => {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const strangerSource = newEntityId();
  await store.createSession({
    sessionId: strangerSource,
    ...scope,
    ownerType: 'human',
    ownerId: 'stranger',
    title: '',
    now: now()
  });
  const app = Fastify();
  registerKeeBotHandoffRoute(app, {
    service: new SessionService({
      store,
      admission: new InMemorySessionAdmission(core),
      execution: idleExecution,
      now
    }),
    store,
    agents: {
      async ensure(_requested: ResidentAgentOwner) {
        throw new SessionError('permission_denied', '常驻智能体的会话成员授权已变化。');
      }
    } as unknown as ResidentAgents,
    workspaceId: scope.workspaceId,
    ownerForRequest: () => ({ ...owner, userId: 'stranger', ownerId: 'stranger' })
  });
  await app.ready();
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/keebot/handoff',
    payload: { sessionId: strangerSource, text: '转交' }
  });
  expect(response.statusCode).toBe(403);
  expect(response.json().error.code).toBe('permission_denied');
  await app.close();
});

it('refuses a paused KeeBot binding without queueing anything', async () => {
  const h = await harness('paused');
  const response = await h.call({ sessionId: h.sourceSessionId, text: '转交' });
  expect(response.statusCode).toBe(409);
  expect(response.json().error.code).toBe('keebot_paused');
  expect(h.submittedRuns()).toBe(0);
  expect(h.notices()).toHaveLength(0);
  await h.app.close();
});
