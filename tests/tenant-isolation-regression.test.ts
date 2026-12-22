import { accountWorld } from './helpers/account-world.js';
import { newEntityId } from '@keeco/ids';
import { hashPassword } from '@keeco/identity';
import { afterEach, expect, it } from 'vitest';
import Fastify from 'fastify';
import { Context } from '@keeco/cordis';

import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  EchoModelAdapter
} from '@keeco/agent-runtime';
import { MonitorService } from '@keeco/monitor';

import { registerRunRoutes } from '../apps/api/src/runs.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
it('does not expose retired collaboration data to either account', async () => {
  const { app, accounts, config } = await accountWorld(cleanup, 'tenant_isolation');
  const tokens: string[] = [];
  for (const email of ['isolation-a@example.test', 'isolation-b@example.test']) {
    const registered = await accounts.register({
      email,
      password: 'personal-password-123',
      ip: null,
      userAgent: null
    });
    tokens.push(registered.login.token);
  }
  for (const token of [undefined, ...tokens])
    for (const url of ['/api/v1/collaborations', '/api/v1/collaborations/missing']) {
      const response = await app.inject({
        url,
        headers: token ? { cookie: `${config.identity.cookieName}=${token}` } : {}
      });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('NOT_FOUND');
      expect(response.headers['set-cookie']).toBeUndefined();
    }
});

it('keeps one canonical account when an organization uses the same email', async () => {
  const { accounts, pool } = await accountWorld(cleanup, 'account_uniqueness');
  const personal = await accounts.register({
    email: 'both@example.test',
    password: 'personal-password-123',
    ip: null,
    userAgent: null
  });
  // A directory row is an enterprise membership projection, never proof that
  // its password or email may replace the person's independent credentials.
  const organization = newEntityId();
  await pool.query("INSERT INTO identity_tenants (id,name) VALUES ($1,'Organization')", [
    organization
  ]);
  await pool.query(
    "INSERT INTO identity_users (id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES ($1,$2,'both@example.test','Member','active','[]',$3,now(),now())",
    [newEntityId(), organization, await hashPassword('org-password-123')]
  );
  expect(
    await accounts.login({
      email: 'both@example.test',
      password: 'org-password-123',
      ip: null,
      userAgent: null
    })
  ).toBeNull();
  const login = await accounts.login({
    email: 'both@example.test',
    password: 'personal-password-123',
    ip: null,
    userAgent: null
  });
  expect(login?.principal.authentication.accountId).toBe(
    personal.login.principal.authentication.accountId
  );
  await expect(
    accounts.register({
      email: 'both@example.test',
      password: 'another-password-123',
      ip: null,
      userAgent: null
    })
  ).rejects.toMatchObject({ code: 'email_already_registered' });
  expect((await pool.query('SELECT count(*)::int AS n FROM identity_accounts')).rows[0].n).toBe(1);
});

it('scopes native run lists, detail, events and mutations by tenant and owner', async () => {
  const store = new InMemoryRunStore();
  const scope = { tenantId: 'personal-a', workspaceId: 'default' };
  const service = new AgentRunService({
    store,
    scope,
    principalScope: true,
    targets: [new LocalTrustedTarget(new EchoModelAdapter(), [])],
    authority: 'local',
    workerId: 'test-worker',
    leaseTtlMs: 30000
  });
  const principal = (tenantId: string, id: string) => ({
    tenantId,
    workspaceId: 'default',
    subject: { kind: 'user' as const, id },
    source: 'http-session' as const,
    delegatedBy: null
  });
  const submitted = await service.submit(
    { idempotencyKey: 'isolation-run-1', prompt: 'private' },
    { principal: principal('personal-a', 'owner') }
  );
  if (submitted.outcome !== 'created') throw new Error('submit failed');
  const app = Fastify();
  cleanup.push(() => app.close());
  registerRunRoutes(app, {
    service,
    store,
    scope,
    monitor: new MonitorService(new Context(), { capacity: 32 }),
    kickExecution: () => {},
    principalOf: (request) =>
      principal(String(request.headers['x-tenant']), String(request.headers['x-user']))
  });
  for (const headers of [
    { 'x-tenant': 'personal-b', 'x-user': 'other' },
    { 'x-tenant': 'personal-a', 'x-user': 'other' }
  ]) {
    expect((await app.inject({ url: '/api/v1/runs', headers })).json().runs).toEqual([]);
    const base = `/api/v1/runs/${submitted.run.id}`;
    for (const suffix of ['', '/events', '/checkpoints'])
      expect((await app.inject({ url: base + suffix, headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: base + '/cancel', headers })).statusCode).toBe(
      404
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: base + '/rewind',
          headers,
          payload: { checkpointId: 'any-checkpoint' }
        })
      ).statusCode
    ).toBe(404);
  }
  expect((await store.getRun(submitted.run.id))?.status).toBe('running');
  const personal = await service.submit(
    { idempotencyKey: 'isolation-run-1', prompt: 'other tenant' },
    { principal: principal('personal-b', 'other') }
  );
  expect(personal.outcome).toBe('created');
  if (personal.outcome === 'created') expect(personal.run.tenantId).toBe('personal-b');
});
