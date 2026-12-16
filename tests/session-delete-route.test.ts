import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  createMemorySessionCore,
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  type SessionExecutionPort
} from '@keeco/session';
import { registerSessionRoutes } from '../apps/api/src/sessions.js';
import { allowedSessionApplication } from './helpers/session-application.js';

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of close.splice(0).reverse()) await cleanup();
});

const tenantId = newEntityId();
const workspaceId = 'session-delete';
const owner = 'owner';

async function fixture() {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const execution: SessionExecutionPort = {
    preflight: async () => ({ ok: true }),
    submitRun: async () => ({ outcome: 'refused', reason: 'not needed' }),
    cancelRun: async () => true
  };
  const service = new SessionService({ store, admission, execution });
  const app = Fastify();
  close.push(() => app.close());
  registerSessionRoutes(app, {
    application: allowedSessionApplication,
    service,
    store,
    admission,
    workspaceId,
    resolveActor: (request) => ({
      tenantId,
      userId: String(request.headers['x-user'] ?? owner)
    })
  });
  const create = async (sessionId: string) => {
    await store.createSession({
      sessionId,
      tenantId,
      workspaceId,
      ownerType: 'human',
      ownerId: owner,
      title: sessionId,
      now: new Date()
    });
    return (await store.getSession({ tenantId }, sessionId))!;
  };
  return { app, store, create, admission };
}

describe('session management', () => {
  it('requires exactly one edit and never treats a missing action as a deletion', async () => {
    const { app, create, store } = await fixture();
    const { revision: expectedRevision } = await create('invalid-edit');
    for (const fields of [
      {},
      { title: 'ignored', archive: true },
      { title: '   ' },
      { archive: false, ownerId: 'other' }
    ]) {
      const result = await app.inject({
        method: 'PATCH',
        url: '/api/v1/sessions/invalid-edit',
        payload: { expectedRevision, ...fields }
      });
      expect(result.statusCode).toBe(400);
      expect(result.json().error.code).toBe('invalid_request');
    }
    expect(await store.getSession({ tenantId }, 'invalid-edit')).toMatchObject({
      revision: expectedRevision,
      title: 'invalid-edit',
      lifecycle: 'open'
    });
  });

  it('withholds a detail snapshot when membership is removed during the read', async () => {
    const { app, store, create, admission } = await fixture();
    const sessionId = 'membership-revoked';
    await create(sessionId);
    await store.addMembership({
      tenantId,
      sessionId,
      principalType: 'human',
      principalId: 'viewer',
      role: 'viewer',
      historyGrant: false,
      now: new Date()
    });
    const read = () =>
      app.inject({ url: '/api/v1/sessions/' + sessionId, headers: { 'x-user': 'viewer' } });
    expect((await read()).json().role).toBe('viewer');
    vi.spyOn(admission, 'liveRootRun').mockImplementationOnce(async () => {
      await store.removeMembership({ tenantId }, sessionId, 'human', 'viewer', new Date());
      return null;
    });
    const response = await read();
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('permission_denied');
    expect(response.json()).not.toHaveProperty('session');
  });

  it('tombstones the session and hides it from detail and list reads', async () => {
    const { app, store, create } = await fixture();
    const session = await create('to-delete');
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/v1/sessions/to-delete',
      payload: { expectedRevision: session.revision }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ lifecycle: 'tombstoned' });
    expect((await store.getSession({ tenantId }, 'to-delete'))!.lifecycle).toBe('tombstoned');
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/sessions/to-delete' })).statusCode
    ).toBe(404);
    const list = await app.inject({ method: 'GET', url: '/api/v1/sessions' });
    expect(list.statusCode).toBe(200);
    expect(list.json().sessions.map((s: { id: string }) => s.id)).not.toContain('to-delete');
  });

  it('returns 404 when the session does not exist', async () => {
    const { app } = await fixture();
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/v1/sessions/missing',
      payload: { expectedRevision: 0 }
    });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('session_not_found');
  });

  it('returns 404 on a repeat delete because tombstoned sessions are unreadable', async () => {
    const { app, create } = await fixture();
    const session = await create('twice');
    const url = '/api/v1/sessions/twice';
    expect(
      (await app.inject({ method: 'DELETE', url, payload: { expectedRevision: session.revision } }))
        .statusCode
    ).toBe(200);
    const repeat = await app.inject({
      method: 'DELETE',
      url,
      payload: { expectedRevision: session.revision + 1 }
    });
    expect(repeat.statusCode).toBe(404);
    expect(repeat.json().error.code).toBe('session_not_found');
  });

  it('rejects non-members with 403', async () => {
    const { app, create } = await fixture();
    const session = await create('foreign');
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/v1/sessions/foreign',
      headers: { 'x-user': 'outsider' },
      payload: { expectedRevision: session.revision }
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('permission_denied');
  });

  it('returns 409 revision_conflict on a stale expectedRevision', async () => {
    const { app, create } = await fixture();
    await create('stale');
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/v1/sessions/stale',
      payload: { expectedRevision: 999 }
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('revision_conflict');
  });

  it('rejects a malformed body with 400', async () => {
    const { app, create } = await fixture();
    await create('bad-body');
    const response = await app.inject({
      method: 'DELETE',
      url: '/api/v1/sessions/bad-body',
      payload: { expectedRevision: -1 }
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_request');
  });
});
