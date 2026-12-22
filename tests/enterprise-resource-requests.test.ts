import Fastify from 'fastify';
import type { Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { CapabilityPermissions } from '@keeco/execution-plane';
import {
  readResourceIdentity,
  allowedEnterpriseResources,
  type IdentityService
} from '@keeco/identity';
import { registerEnterpriseResourceGrantRoutes } from '../apps/api/src/enterprise-resource-grants.js';
import { managementRequestContext } from '../apps/api/src/management-credentials.js';
import { resolveRequestResourceActor } from '../apps/api/src/resource-actor.js';
import type { WebPluginUse } from '../apps/api/src/web-plugin-admission.js';

vi.mock('@keeco/identity', async (load) => ({
  ...(await load<typeof import('@keeco/identity')>()),
  readResourceIdentity: vi.fn(),
  allowedEnterpriseResources: vi.fn(),
  SqlRoleDirectoryStore: class {
    async effectivePermissions() {
      return ['workspace.access', 'capability.policy.manage'];
    }
  }
}));

const tenantId = 'tenant',
  accountId = 'account',
  member = 'member';
const workspaceId = 'workspace';
const sessionId = newEntityId();
const otherSessionId = newEntityId();
const endpoint = (id: string) => `/api/v1/sessions/${id}/enterprise-resource-requests`;
const queue = '/api/v1/enterprise-resource-grants/requests';
const targets = [{ kind: 'plugin', id: 'office' }];
const resource = { kind: 'Plugin', resourceId: 'office', binding: null };
const origin = 'http://localhost';

function fixture() {
  const app = Fastify();
  const proof = { kind: 'account-session' as const, accountId, sessionId: 'session' };
  const scope = { userId: member, tenantId, name: 'Team', roles: [] };
  app.addHook('onRequest', (request, _reply, done) => {
    request.sessionPrincipal = {
      user: { id: 'personal', tenantId: 'default' },
      accountAuthentication: proof
    } as typeof request.sessionPrincipal;
    managementRequestContext.run({ scope: request.headers['x-admin'] ? scope : null }, done);
  });
  vi.mocked(readResourceIdentity).mockResolvedValue({
    accountId,
    personal: false,
    members: [{ id: member, tenant_id: tenantId, kind: 'team', name: 'Team' }]
  });
  vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set());
  let id = newEntityId();
  const membership = { account_id: accountId, linked_at_epoch: 'epoch' };
  const session = { id: newEntityId(), role: 'editor', policy_revision: '0', active: true };
  let pending: { id: string; status: 'pending'; reason: string } | undefined;
  let decision: { id: string; status: string; reason: string; reviewReason: unknown } | undefined;
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    if (sql.startsWith('SELECT pg_advisory_xact_lock')) {
      expect(params).toEqual(['enterprise-resource-grants:' + tenantId]);
      return { rows: [] };
    }
    if (sql.startsWith('SELECT tenant_id FROM sessions'))
      return {
        rows: [sessionId, otherSessionId].includes(String(params[0]))
          ? [{ tenant_id: tenantId }]
          : []
      };
    if (sql.startsWith('SELECT a.linked_at_epoch')) {
      const valid =
        session.active &&
        [sessionId, otherSessionId].includes(String(params[3])) &&
        params[0] === tenantId &&
        params[1] === accountId &&
        params[2] === member &&
        params[4] === workspaceId;
      return { rows: valid ? [{ ...membership, ...session }] : [] };
    }
    if (sql.startsWith('SELECT w.kind'))
      return {
        rows: [
          {
            ...resource,
            name: 'Office',
            request: pending ?? (decision?.status === 'rejected' ? decision : undefined),
            decisionId: decision?.id ?? null,
            decisionStatus: decision?.status ?? null
          }
        ]
      };
    if (sql.startsWith('INSERT INTO enterprise_resource_requests')) {
      id = (params[5] as string[])[0]!;
      pending = { id, status: 'pending', reason: String(params[4]) };
    }
    if (sql.startsWith('INSERT INTO enterprise_resource_grants'))
      return { rows: [{ id: params[9] }], rowCount: 1 };
    if (sql.includes('JOIN enterprise_resource_grants g ON g.id=r.grant_id')) {
      expect(params).toEqual([tenantId, accountId, member, membership.linked_at_epoch, [id]]);
      return { rows: decision?.status === 'approved' ? [{ id, ...resource, name: 'Office' }] : [] };
    }
    if (sql.startsWith('SELECT r.id'))
      return {
        rows: [
          {
            id,
            ...resource,
            accountId,
            linkedAt: 'epoch',
            subjectId: member,
            name: 'Office',
            reason: 'Draft',
            applicant: 'Member'
          }
        ]
      };
    if (sql.startsWith('SELECT m.account_id')) return { rows: [membership] };
    if (sql.startsWith('UPDATE enterprise_resource_requests SET status=$3')) {
      decision = {
        id,
        status: String(params[2]),
        reason: pending?.reason ?? 'Draft',
        reviewReason: params[4]
      };
      pending = undefined;
      return { rowCount: 1 };
    }
    if (/^(BEGIN|COMMIT|ROLLBACK|UPDATE|INSERT)/.test(sql)) return { rows: [] };
    throw new Error('Unexpected query');
  });
  const requestable = vi.fn(async () => [{ kind: 'Plugin' as const, id: 'office' }]);
  const canManage = vi.fn(async () => true);
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;
  const identity = {
    userById: async (id: string) => (id === member ? { id, tenantId, status: 'active' } : null)
  } as unknown as IdentityService;
  app.addHook('preHandler', async (request, reply) => {
    if (!(await resolveRequestResourceActor(pool, identity, request)))
      return reply.code(403).send();
  });
  const plugins = {
    resolve: vi.fn(async () => ({ accountId }) as WebPluginUse),
    check: vi.fn(async () => {})
  };
  registerEnterpriseResourceGrantRoutes(
    app,
    {
      pool,
      definitionsFor: () => [
        {
          registered: true,
          capability: 'office.use',
          provider: { kind: 'builtin', name: 'Office' }
        }
      ]
    } as unknown as CapabilityPermissions,
    canManage,
    { workspaceId, requestable, plugins }
  );
  const post = (payload: object, preview = false, targetSession = sessionId) =>
    app.inject({
      method: 'POST',
      url: endpoint(targetSession) + (preview ? '/preview' : ''),
      headers: { origin },
      payload
    });
  const decide = (decision: string, reason?: string) =>
    app.inject({
      method: 'POST',
      url: queue + '/decide?tenantId=' + tenantId,
      headers: { origin, 'x-admin': 'yes' },
      payload: { tenantId, id, decision, reason }
    });
  return {
    app,
    proof,
    post,
    decide,
    query,
    requestable,
    canManage,
    membership,
    get id() {
      return id;
    },
    session,
    plugins
  };
}

it('resolves the session tenant and rejects missing, read-only, revoked and switched sessions', async () => {
  const { app, post, proof, session, requestable, query, plugins } = fixture();
  try {
    expect((await post({ targets }, true, newEntityId())).statusCode).toBe(403);
    session.role = 'viewer';
    expect((await post({ targets }, true)).statusCode).toBe(403);
    expect(requestable).not.toHaveBeenCalled();
    session.role = 'owner';
    const { applicantToken } = (await post({ targets }, true)).json();
    expect(plugins.resolve).toHaveBeenCalledWith(proof, 'sessions');
    expect(plugins.check).toHaveBeenCalledWith(expect.anything(), { accountId }, true);
    const body = { targets, applicantToken, resources: [resource], reason: 'Draft' };
    expect((await post(body, false, otherSessionId)).statusCode).toBe(409);
    session.policy_revision = '1';
    expect((await post(body)).statusCode).toBe(409);
    session.policy_revision = '0';
    requestable.mockImplementationOnce(async () => {
      session.active = false;
      return [{ kind: 'Plugin', id: 'office' }];
    });
    expect((await post(body)).statusCode).toBe(403);
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
  } finally {
    await app.close();
  }
});

it('requires the same applicant and an exact, still requestable resource on submit', async () => {
  const { app, proof, post, query, requestable, canManage } = fixture();
  try {
    canManage.mockResolvedValue(false);
    const preview = await post({ targets }, true);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({
      applicantAccountId: accountId,
      canManage: true,
      tenantId,
      items: [resource]
    });
    expect(requestable).toHaveBeenCalledWith(
      { tenantId, userId: member, authentication: proof },
      targets
    );
    const body = {
      targets,
      resources: [resource],
      applicantToken: preview.json().applicantToken,
      reason: 'Draft'
    };
    expect((await post({ ...body, subjectId: 'someone' })).statusCode).toBe(400);
    expect((await post({ ...body, reason: ' ' })).statusCode).toBe(400);
    expect(
      (await post({ ...body, resources: [{ ...resource, binding: 'stale' }] })).statusCode
    ).toBe(409);
    requestable.mockResolvedValueOnce([]);
    expect((await post(body)).statusCode).toBe(409);
    proof.sessionId = 'another';
    expect((await post(body)).statusCode).toBe(409);
    proof.sessionId = 'session';
    expect((await post(body)).json()).toEqual({ ok: true });
    expect((await post({ ...body, reason: 'Changed' })).json()).toEqual({ ok: true });
    expect((await post({ targets }, true)).json().items[0].request).toMatchObject({
      status: 'pending',
      reason: 'Draft'
    });
    const writes = query.mock.calls.filter(([sql]) => sql.startsWith('INSERT'));
    expect(writes).toHaveLength(1);
    expect(writes[0]![1].slice(0, 5)).toEqual([tenantId, accountId, member, 'epoch', 'Draft']);
    expect(writes[0]![0]).toContain('INSERT INTO enterprise_resource_requests');
  } finally {
    await app.close();
  }
});

it('keeps decisions in management scope and grants only the requesting member', async () => {
  const { app, decide, query, canManage } = fixture();
  try {
    expect((await app.inject({ url: queue + '?tenantId=' + tenantId })).statusCode).toBe(403);
    canManage.mockResolvedValueOnce(false);
    expect((await decide('approve')).statusCode).toBe(403);
    expect((await decide('reject')).statusCode).toBe(400);
    const approved = await decide('approve');
    expect(approved.statusCode, approved.body).toBe(200);
    expect(
      query.mock.calls.find(([sql]) =>
        sql.startsWith('INSERT INTO enterprise_resource_grants')
      )?.[1]
    ).toEqual([
      tenantId,
      'Plugin',
      'office',
      'user',
      member,
      null,
      accountId,
      'epoch',
      accountId,
      expect.any(String)
    ]);
  } finally {
    await app.close();
  }
});

it('records the rejection reason without issuing any grant', async () => {
  const { app, decide, query } = fixture();
  try {
    expect((await decide('reject', 'No access')).json()).toEqual({ ok: true });
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
    expect(
      query.mock.calls.find(([sql]) => sql.startsWith('UPDATE enterprise_resource_requests'))?.[1]
    ).toEqual([tenantId, expect.any(String), 'rejected', accountId, 'No access', null]);
  } finally {
    await app.close();
  }
});

it('withdraws a pending request from the inbox and decision path after an independent grant', async () => {
  const { app, decide, query } = fixture();
  try {
    const inbox = () =>
      app.inject({ url: queue + '?tenantId=' + tenantId, headers: { origin, 'x-admin': 'yes' } });
    const pending = (await inbox()).json().items;
    expect(pending).toMatchObject([{ applicant: 'Member', subjectId: member }]);
    expect(pending[0]).not.toHaveProperty('accountId');
    vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set(['Plugin:office']));
    expect((await inbox()).json().items).toEqual([]);
    expect((await decide('approve')).statusCode).toBe(409);
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
  } finally {
    await app.close();
  }
});

it('refuses a stale application even if the same member id is linked again', async () => {
  const { app, post, decide, query, membership } = fixture();
  try {
    const { applicantToken } = (await post({ targets }, true)).json();
    membership.linked_at_epoch = 'replacement';
    expect(
      (await post({ applicantToken, targets, resources: [resource], reason: 'Draft' })).statusCode
    ).toBe(409);
    expect((await decide('approve')).statusCode).toBe(409);
    expect(query.mock.calls.some(([sql]) => sql.startsWith('INSERT'))).toBe(false);
  } finally {
    await app.close();
  }
});

it('requires a fresh preview after every rejection while retaining pending retry idempotency', async () => {
  const { app, post, decide, query } = fixture();
  try {
    const preview = async () => (await post({ targets }, true)).json();
    const body = {
      targets,
      resources: [resource],
      reason: 'Draft',
      applicantToken: (await preview()).applicantToken
    };
    expect((await post(body)).json()).toEqual({ ok: true });
    expect((await preview()).applicantToken).toBe(body.applicantToken);
    expect((await post(body)).json()).toEqual({ ok: true });
    expect((await decide('reject', 'Clarify')).json()).toEqual({ ok: true });
    expect((await post(body)).statusCode).toBe(409);
    const fresh = await preview();
    expect(fresh.items[0]).toMatchObject({
      request: { status: 'rejected', reviewReason: 'Clarify' }
    });
    expect(fresh.items[0]).not.toHaveProperty('decisionId');
    const revised = { ...body, applicantToken: fresh.applicantToken, reason: 'New reason' };
    expect((await post(revised)).json()).toEqual({ ok: true });
    expect((await post(revised)).json()).toEqual({ ok: true });
    expect((await decide('reject', 'Clarify')).json()).toEqual({ ok: true });
    expect((await post(revised)).statusCode).toBe(409);
    expect(
      query.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO enterprise_resource_requests'))
    ).toHaveLength(2);
  } finally {
    await app.close();
  }
});

it('returns receipts only for current grants and prevents submission replay after revocation', async () => {
  const { app, post, decide, query } = fixture();
  try {
    const body = {
      targets,
      resources: [resource],
      reason: 'Draft',
      applicantToken: (await post({ targets }, true)).json().applicantToken
    };
    expect((await post(body)).json()).toEqual({ ok: true });
    const { id } = (await post({ targets }, true)).json().items[0].request;
    expect((await decide('approve')).json()).toEqual({ ok: true });
    const grantId = query.mock.calls.find(([sql]) =>
      sql.startsWith('INSERT INTO enterprise_resource_grants')
    )?.[1][9];
    expect(grantId).toEqual(expect.any(String));
    expect(
      query.mock.calls.find(([sql]) =>
        sql.startsWith('UPDATE enterprise_resource_requests')
      )?.[1][5]
    ).toBe(grantId);
    vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set(['Plugin:office']));
    const response = await post({ targets, pendingIds: [id] }, true);
    expect(response.json().approved).toEqual([
      { id, kind: 'Plugin', resourceId: 'office', name: 'Office' }
    ]);
    expect(response.json().items).toEqual([]);
    vi.mocked(allowedEnterpriseResources).mockResolvedValue(new Set());
    const revoked = (await post({ targets, pendingIds: [id] }, true)).json();
    expect(revoked.approved).toEqual([]);
    expect(revoked.items).toEqual([{ ...resource, name: 'Office' }]);
    expect((await post(body)).statusCode).toBe(409);
    expect((await post({ ...body, applicantToken: revoked.applicantToken })).json()).toEqual({
      ok: true
    });
    vi.mocked(readResourceIdentity).mockResolvedValueOnce(null);
    expect((await post({ targets, pendingIds: [id] }, true)).statusCode).toBe(403);
  } finally {
    await app.close();
  }
});

it('links pending applications to a direct grant for the exact membership in the same transaction', async () => {
  const { app, query } = fixture();
  try {
    const result = await app.inject({
      method: 'POST',
      url: '/api/v1/enterprise-resource-grants?tenantId=' + tenantId,
      headers: { origin, 'x-admin': 'yes' },
      payload: { tenantId, kind: 'Plugin', resourceId: 'office', scope: 'user', subjectId: member }
    });
    expect(result.statusCode, result.body).toBe(200);
    const issued = query.mock.calls.find(([sql]) =>
      sql.startsWith('INSERT INTO enterprise_resource_grants')
    )?.[1];
    expect(issued?.[9]).toEqual(expect.any(String));
    const resolved = query.mock.calls.find(([sql]) =>
      sql.startsWith('UPDATE enterprise_resource_requests')
    )?.[1];
    expect(resolved).toEqual([
      tenantId,
      'Plugin',
      'office',
      'user',
      member,
      null,
      accountId,
      'epoch',
      accountId,
      issued?.[9]
    ]);
  } finally {
    await app.close();
  }
});
