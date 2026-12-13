import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission
} from '@keeco/session';
import { SessionService } from '../packages/plugins/src/modules/sessions/service/src/service.js';

type Options = ConstructorParameters<typeof SessionService>[0];

function fixture(execution?: Options['execution'], defaultAgent?: Options['defaultAgent']) {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const tenantId = newEntityId(),
    userId = newEntityId(),
    workspaceId = newEntityId();
  const denied = new Set<string>();
  const principals: string[] = [];
  const service = new SessionService({
    store,
    admission,
    ...(defaultAgent ? { defaultAgent } : {}),
    application: {
      async withPermissions(principal, required, task) {
        principals.push(principal.userId);
        if (required.some((permission) => denied.has(permission)))
          throw Object.assign(new Error('application denied'), {
            applicationPublicMessage: 'application denied'
          });
        return task();
      }
    },
    execution: execution ?? {
      preflight: async () => {
        throw new Error('context input must not invoke a model');
      },
      submitRun: async () => {
        throw new Error('context input must not dispatch a run');
      },
      cancelRun: async () => true
    }
  });
  const actor = { type: 'human' as const, id: userId, authorityCeiling: { tenantId, workspaceId } };
  const scope = { tenantId, workspaceId };
  return { service, store, admission, denied, principals, actor, scope, userId };
}

it.each(['sessions.create', 'sessions.send'])(
  'applies %s to direct service submissions without consuming the draft on denial',
  async (permission) => {
    const f = fixture();
    const draft = await f.service.createDraft(f.scope.tenantId, f.actor);
    const body = {
      submissionToken: draft.submissionToken,
      kind: 'context' as const,
      text: '保留的上下文'
    };
    f.denied.add(permission);
    await expect(f.service.submit(f.scope, f.actor, body)).rejects.toThrow('application denied');
    expect(await f.store.getSession(f.scope, draft.draftId)).toBeNull();
    f.denied.clear();
    const accepted = await f.service.submit(f.scope, f.actor, body);
    expect(accepted).toMatchObject({ ok: true, disposition: 'attached' });
    f.denied.add(permission);
    expect(await f.service.submit(f.scope, f.actor, body)).toMatchObject({
      ok: true,
      replayed: true
    });
    expect(f.principals.every((id) => id === f.userId)).toBe(true);
  }
);

it('gates direct continue and queued editing but keeps cancellation usable after send denial', async () => {
  const f = fixture();
  const draft = await f.service.createDraft(f.scope.tenantId, f.actor);
  const accepted = await f.service.submit(f.scope, f.actor, {
    submissionToken: draft.submissionToken,
    kind: 'context',
    text: '上下文'
  });
  if (!accepted.ok) throw new Error('fixture failed');
  f.denied.add('sessions.send');
  await expect(
    f.service.control(f.scope, f.actor, accepted.sessionId, {
      controlToken: 'continue-denied',
      action: 'continue',
      expectedControlRevision: 0
    })
  ).rejects.toThrow('application denied');
  await expect(
    f.service.control(f.scope, f.actor, accepted.sessionId, {
      controlToken: 'edit-denied',
      action: 'edit_queued',
      inputId: accepted.inputId,
      text: '不能改写',
      expectedControlRevision: 0
    })
  ).rejects.toThrow('application denied');
  await expect(
    f.service.control(f.scope, f.actor, accepted.sessionId, {
      controlToken: 'append-denied',
      action: 'steer_queued',
      inputId: accepted.inputId,
      targetRunId: 'current-run',
      expectedControlRevision: 0
    })
  ).rejects.toThrow('application denied');
  expect(
    await f.service.control(f.scope, f.actor, accepted.sessionId, {
      controlToken: 'stop-allowed',
      action: 'stop',
      expectedControlRevision: 0
    })
  ).toMatchObject({ ok: true });
});

it.each(['sessions.read', 'sessions.send'])(
  'keeps queued input recoverable without dispatch when %s is revoked',
  async (permission) => {
    let dispatched = 0;
    const f = fixture({
      preflight: async () => ({ ok: true }),
      submitRun: async () => {
        dispatched++;
        return { outcome: 'deferred', reason: 'session_busy' };
      },
      cancelRun: async () => true
    });
    const draft = await f.service.createDraft(f.scope.tenantId, f.actor);
    const accepted = await f.service.submit(f.scope, f.actor, {
      submissionToken: draft.submissionToken,
      kind: 'queue',
      text: '恢复后执行'
    });
    if (!accepted.ok) throw new Error('fixture failed');
    f.denied.add(permission);
    await f.service.resumeSession(f.scope, accepted.sessionId);
    expect(dispatched).toBe(0);
    expect(
      await f.admission.listInputs(f.scope, accepted.sessionId, { pendingOnly: true })
    ).toMatchObject([{ id: accepted.inputId, status: 'queued' }]);
    f.denied.clear();
    await f.service.resumeSession(f.scope, accepted.sessionId);
    expect(dispatched).toBe(1);
  }
);

it('uses the trusted represented human for a service submission and rejects missing ownership', async () => {
  const f = fixture();
  const represented = {
    type: 'service' as const,
    id: 'delegation',
    authorityCeiling: {
      ...f.scope,
      onBehalfOf: { userId: f.userId }
    }
  };
  const draft = await f.service.createDraft(f.scope.tenantId, represented);
  f.denied.add('sessions.send');
  await expect(
    f.service.submit(f.scope, represented, {
      submissionToken: draft.submissionToken,
      kind: 'context',
      text: '服务代发'
    })
  ).rejects.toThrow('application denied');
  expect(f.principals.at(-1)).toBe(f.userId);
  await expect(
    f.service.submit(
      f.scope,
      { type: 'service', id: 'unowned' },
      {
        submissionToken: draft.submissionToken,
        kind: 'context',
        text: '无归属'
      }
    )
  ).rejects.toThrow('会话权限主体缺失');
});

it('pins a server-supplied executor in admission and preserves explicit selections and replay', async () => {
  const home = newEntityId();
  const selected = { agentId: newEntityId(), agentInstallationId: newEntityId() };
  let lookedUp = 0;
  const requests: Parameters<Options['execution']['preflight']>[0][] = [];
  const f = fixture(
    {
      preflight: async (request) => {
        requests.push(request);
        return { ok: true };
      },
      submitRun: async () => ({ outcome: 'deferred', reason: 'session_busy' }),
      cancelRun: async () => true
    },
    async (_tenantId, sessionId) => {
      lookedUp++;
      return sessionId === home ? selected : null;
    }
  );
  await f.store.createSession({
    ...f.scope,
    ownerId: f.userId,
    ownerType: 'human',
    now: new Date(),
    title: 'Main session',
    sessionId: home
  });
  const first = await f.service.createDraft(f.scope.tenantId, f.actor);
  const body = {
    sessionId: home,
    submissionToken: first.submissionToken,
    kind: 'advance' as const,
    text: 'Hello'
  };
  expect(await f.service.submit(f.scope, f.actor, body)).toMatchObject({ ok: true });
  expect(await f.service.submit(f.scope, f.actor, body)).toMatchObject({
    ok: true,
    replayed: true
  });
  const second = await f.service.createDraft(f.scope.tenantId, f.actor);
  const other = newEntityId();
  expect(
    await f.service.submit(f.scope, f.actor, {
      ...body,
      submissionToken: second.submissionToken,
      agentId: other
    })
  ).toMatchObject({ ok: true });
  expect(lookedUp).toBe(1);
  expect(requests).toMatchObject([selected, { agentId: other }]);
  expect(requests[1]?.agentInstallationId).toBeUndefined();
});
