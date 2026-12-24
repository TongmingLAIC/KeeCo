import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { allowedSessionApplication } from './helpers/session-application.js';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  SessionContextService,
  type SessionExecutionPort
} from '@keeco/session';
import { registerSessionRoutes } from '../apps/api/src/sessions.js';
import type { SessionApplicationGuard } from '../apps/api/src/session-application-policy.js';

it('does not mark stale live-run facts as covering a settlement committed during the detail read', async () => {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const execution: SessionExecutionPort = {
    preflight: async () => ({ ok: true }),
    submitRun: async () => ({ outcome: 'refused', reason: 'no execution in snapshot test' }),
    cancelRun: async () => true
  };
  const service = new SessionService({ store, admission, execution });
  const tenantId = newEntityId(),
    userId = newEntityId(),
    sessionId = newEntityId(),
    runId = newEntityId();
  const scope = { tenantId };
  await store.createSession({
    sessionId,
    tenantId,
    workspaceId: 'default',
    ownerType: 'human',
    ownerId: userId,
    title: 'Snapshot race',
    now: new Date()
  });
  const append = (type: string) =>
    store.appendEvents(scope, sessionId, [
      {
        eventId: newEntityId(),
        type,
        source: { kind: 'runtime', id: runId, eventId: newEntityId() },
        actor: { type: 'human', id: userId },
        payload: { runId },
        occurredAt: new Date()
      }
    ]);
  await append('run.started');
  const startHead = await store.eventHead(scope, sessionId);
  const live = vi.spyOn(admission, 'liveRootRun');
  live
    .mockImplementationOnce(async () => {
      // The read has already observed a running root when another writer
      // commits its settlement. Return those observed facts unchanged.
      const observed = { runId, status: 'running' };
      await append('run.settled');
      return observed;
    })
    .mockResolvedValue(null);
  const app = Fastify({ logger: false });
  registerSessionRoutes(app, {
    application: allowedSessionApplication,
    service,
    store,
    admission,
    workspaceId: 'default',
    resolveActor: () => ({ tenantId, userId })
  });
  try {
    const first = await app.inject({ url: `/api/v1/sessions/${sessionId}` });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      eventHead: startHead,
      liveRun: { runId, status: 'running' }
    });
    const currentHead = await store.eventHead(scope, sessionId);
    expect(currentHead).toBeGreaterThan(startHead);
    const tail = await store.listEvents(scope, sessionId, {
      afterSeq: first.json().eventHead,
      limit: 10
    });
    expect(tail.events.map((event) => event.type)).toEqual(['run.settled']);
    const second = await app.inject({ url: `/api/v1/sessions/${sessionId}` });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json()).toMatchObject({ eventHead: currentHead, liveRun: null });
  } finally {
    live.mockRestore();
    await app.close();
  }
});

// ---- Task8 D14 / root note 10: the detail route hydrates EVERY projection
// fact (companion state, last-task mode) BEFORE the final application
// disclosure check, so a sessions.read revoke landing inside those awaited
// reads is a 403 with no disclosure — and the authorized positive keeps the
// original fields. The guard double throws the exact error shape the live
// application authority throws (applicationPublicMessage); the real-authority
// end-to-end deny matrix lives in tests/app-store-sessions-policy.local.test.ts.

const detailComposition = async () => {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const execution: SessionExecutionPort = {
    preflight: async () => ({ ok: true }),
    submitRun: async () => ({ outcome: 'refused', reason: 'no execution in seam test' }),
    cancelRun: async () => true
  };
  const service = new SessionService({ store, admission, execution });
  const tenantId = newEntityId(),
    userId = newEntityId(),
    sessionId = newEntityId();
  await store.createSession({
    sessionId,
    tenantId,
    workspaceId: 'default',
    ownerType: 'human',
    ownerId: userId,
    title: '边界验收会话',
    now: new Date()
  });
  return { store, admission, service, tenantId, userId, sessionId };
};

const applicationGuardDouble = (deny: { read: boolean }): SessionApplicationGuard => ({
  withPermissions: async (principal, permissions, task) => {
    if (permissions.includes('sessions.read') && deny.read) {
      const message = '此会话权限已关闭。';
      throw Object.assign(new Error(message), {
        statusCode: 403,
        applicationPublicMessage: message
      });
    }
    return task();
  }
});

const mountDetail = (
  composition: Awaited<ReturnType<typeof detailComposition>>,
  options: { application: SessionApplicationGuard }
) => {
  const app = Fastify({ logger: false });
  registerSessionRoutes(app, {
    service: composition.service,
    store: composition.store,
    admission: composition.admission,
    workspaceId: 'default',
    resolveActor: () => ({ tenantId: composition.tenantId, userId: composition.userId }),
    application: options.application
  });
  return app;
};

it('keeps task metadata on owner reads but omits it for a grant to one session', async () => {
  const parts = await detailComposition();
  const pairingId = newEntityId();
  const deviceId = newEntityId();
  let grantId: string | undefined;
  const run = {
    scheduledTask: true as const,
    scheduledTaskId: newEntityId(),
    scheduledTaskName: '定时简报',
    scheduledAt: '2026-12-14T01:00:00.000Z'
  };
  const automationSessions = vi.fn(async () => ({ [parts.sessionId]: run }));
  const app = Fastify();
  registerSessionRoutes(app, {
    ...parts,
    application: allowedSessionApplication,
    workspaceId: 'default',
    resolveActor: () => ({ tenantId: parts.tenantId, userId: parts.userId }),
    requestEvidence: () =>
      grantId
        ? {
            peerAccess: { pairingId, grantId, deviceId, revision: 1, sessionId: parts.sessionId }
          }
        : {},
    automationSessions
  });
  const read = async () => {
    const response = await app.inject({ url: `/api/v1/sessions/${parts.sessionId}` });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().session;
  };
  try {
    const local = await read();
    expect(local).toMatchObject({ ...run, title: '边界验收会话' });
    grantId = pairingId;
    expect(await read()).toEqual(local);
    grantId = newEntityId();
    const shared = await read();
    for (const key of Object.keys(run)) expect(shared).not.toHaveProperty(key);
    expect({ ...shared, ...run }).toEqual(local);
    expect(automationSessions).toHaveBeenCalledTimes(2);
  } finally {
    await app.close();
  }
});

it('finishes route admission before entering a potentially long compaction command', async () => {
  const parts = await detailComposition();
  let guarded = false;
  let entered = false;
  const app = Fastify();
  registerSessionRoutes(app, {
    ...parts,
    workspaceId: 'default',
    resolveActor: () => ({ tenantId: parts.tenantId, userId: parts.userId }),
    application: {
      async withPermissions(_principal, _required, task) {
        guarded = true;
        try {
          return await task();
        } finally {
          guarded = false;
        }
      }
    },
    compactAutomatically: async () => {
      throw new Error('This protocol test never calls a model');
    },
    commandPlugins: {
      execute: async () => {
        entered = true;
        if (guarded) throw new Error('expired route predicate would cover model settlement');
        return { status: 'cancelled' };
      }
    } as unknown as NonNullable<Parameters<typeof registerSessionRoutes>[1]['commandPlugins']>
  });
  try {
    const result = await app.inject({
      method: 'POST',
      url: `/api/v1/sessions/${parts.sessionId}/context/compact/automatic`,
      payload: { modelId: 'unused' }
    });
    expect(entered).toBe(true);
    expect(result.statusCode, result.body).toBe(200);
  } finally {
    await app.close();
  }
});

it('requires send for a manual context summary and restores the same operation after re-grant', async () => {
  const parts = await detailComposition();
  const scope = { tenantId: parts.tenantId };
  await parts.store.appendEvents(scope, parts.sessionId, [
    {
      eventId: newEntityId(),
      type: 'session.renamed',
      source: { kind: 'session', id: parts.sessionId, eventId: newEntityId() },
      actor: { type: 'human', id: parts.userId },
      payload: { title: '原事实', revision: 1 },
      occurredAt: new Date()
    }
  ]);
  const context = new SessionContextService({
    recordedResults: recordedResultFacts,
    store: parts.store,
    admission: parts.admission,
    runs: { getRun: async () => null }
  });
  let denied = true;
  const app = Fastify();
  registerSessionRoutes(app, {
    ...parts,
    context,
    workspaceId: 'default',
    resolveActor: () => ({ tenantId: parts.tenantId, userId: parts.userId }),
    application: {
      async withPermissions(_principal, required, task) {
        if (denied && required.includes('sessions.send'))
          throw Object.assign(new Error('此会话权限已关闭。'), {
            applicationPublicMessage: '此会话权限已关闭。'
          });
        return task();
      }
    }
  });
  try {
    const request = {
      method: 'POST' as const,
      url: `/api/v1/sessions/${parts.sessionId}/context/compact`,
      payload: { throughSeq: 0, summaryText: '人工摘要' }
    };
    const refused = await app.inject(request);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(
      (await parts.store.listEvents(scope, parts.sessionId, { afterSeq: -1, limit: 100 })).events
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'context.compacted' })]));
    denied = false;
    const restored = await app.inject(request);
    expect(restored.statusCode, restored.body).toBe(200);
  } finally {
    await app.close();
  }
});

it('refuses inherited history when read permission changes while hydrating the fork source', async () => {
  const parts = await detailComposition();
  const scope = { tenantId: parts.tenantId };
  const source = (await parts.store.getSession(scope, parts.sessionId))!;
  const branchId = newEntityId();
  await parts.store.createFork({
    sessionId: branchId,
    tenantId: parts.tenantId,
    workspaceId: 'default',
    ownerType: 'human',
    ownerId: parts.userId,
    title: '分支',
    origin: {
      sourceSessionId: source.id,
      throughSeq: 0,
      requestTitle: '分支',
      contextRef: null,
      context: [{ role: 'input', text: '受保护的继承消息', inputId: null }]
    },
    expectedPolicyRevision: source.policyRevision,
    now: new Date()
  });
  const deny = { read: false };
  const original = parts.store.getSession.bind(parts.store);
  const read = vi.spyOn(parts.store, 'getSession').mockImplementation(async (...args) => {
    const result = await original(...args);
    if (args[1] === source.id) deny.read = true;
    return result;
  });
  const app = mountDetail(parts, { application: applicationGuardDouble(deny) });
  try {
    const response = await app.inject({ url: `/api/v1/sessions/${branchId}/fork-origin` });
    expect(response.statusCode, response.body).toBe(403);
    expect(response.body).not.toContain('受保护的继承消息');
    read.mockRestore();
    deny.read = false;
    const restored = await app.inject({ url: `/api/v1/sessions/${branchId}/fork-origin` });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(restored.json().messages).toEqual([
      { role: 'input', text: '受保护的继承消息', index: 0 }
    ]);
  } finally {
    read.mockRestore();
    await app.close();
  }
});

it('refuses the detail disclosure when sessions.read is revoked during the last-task hydration await', async () => {
  const parts = await detailComposition();
  const deny = { read: false };
  let release!: () => void;
  const parked = new Promise<void>((done) => {
    release = done;
  });
  let atLastTask!: () => void;
  const entered = new Promise<void>((done) => {
    atLastTask = done;
  });
  const original = parts.admission.listInputs.bind(parts.admission);
  const listInputs = vi.spyOn(parts.admission, 'listInputs');
  listInputs.mockImplementation(async (...args) => {
    // Park only the last-task fact read (limit 1 at the history head), not
    // the main input hydration — and signal its DETERMINISTIC entry.
    if ((args[2] as { limit?: number } | undefined)?.limit === 1) {
      atLastTask();
      await parked;
    }
    return original(...args);
  });
  const app = mountDetail(parts, { application: applicationGuardDouble(deny) });
  try {
    const pending = app.inject({ url: `/api/v1/sessions/${parts.sessionId}` });
    await entered;
    deny.read = true;
    release();
    const response = await pending;
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'session_application_denied', message: '此会话权限已关闭。' }
    });
    expect(response.body).not.toContain('边界验收会话');
  } finally {
    release();
    listInputs.mockRestore();
    await app.close();
  }
});

it('discloses the original projection with the same slow hydration when the permission stays allowed', async () => {
  const parts = await detailComposition();
  let release!: () => void;
  const parked = new Promise<void>((done) => {
    release = done;
  });
  // Park the last-task fact read and signal its deterministic entry.
  let atLastTask!: () => void;
  const entered = new Promise<void>((done) => {
    atLastTask = done;
  });
  const original = parts.admission.listInputs.bind(parts.admission);
  const listInputs = vi.spyOn(parts.admission, 'listInputs');
  listInputs.mockImplementation(async (...args) => {
    if ((args[2] as { limit?: number } | undefined)?.limit === 1) {
      atLastTask();
      await parked;
    }
    return original(...args);
  });
  const app = mountDetail(parts, {
    application: applicationGuardDouble({ read: false })
  });
  try {
    const pending = app.inject({ url: `/api/v1/sessions/${parts.sessionId}` });
    await entered;
    release();
    const response = await pending;
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      session: { id: parts.sessionId, title: '边界验收会话' }
    });
  } finally {
    release();
    listInputs.mockRestore();
    await app.close();
  }
});
