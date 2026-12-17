import { LocalBootstrapProofs } from '../apps/api/src/local-host-auth.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openTestLocalOwner } from './helpers/local-owner.js';
import { createLocalHttpApp } from '../apps/api/src/app-core.js';

it.each(['identity_users', 'identity_tenants'] as const)(
  'refuses inactive authority in %s without replacing the owner or access sessions',
  async (table) => {
    const directory = await mkdtemp(join(tmpdir(), 'keeco-http-owner-inactive-'));
    const db = await SqliteDatabase.open(join(directory, 'state.sqlite'));
    const owners = await openTestLocalOwner(db);
    const boot = await owners.bootstrap({ ip: null, userAgent: null });
    const bootstrapProofs = new LocalBootstrapProofs();
    const app = await createLocalHttpApp({
      bootstrapProofs,
      loggingLevel: 'silent',
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: { name: 'isolated_http_owner', secure: false },
      owners,
      resolveActor: () => owners.current(),
      status: () => ({ mode: 'personal-local', stage: 'data', capabilities: [] })
    });
    let calls = 0;
    app.post('/api/v1/protected-owner', async (request) => {
      calls++;
      return request.localActor;
    });
    const headers = { host: '127.0.0.1', origin: 'http://127.0.0.1' };
    const cookie = `isolated_http_owner=${boot.token}`;
    const snapshot = async () => ({
      owners: (await db.query('SELECT * FROM host_owners')).rows,
      sessions: (await db.query('SELECT * FROM host_access_sessions')).rows,
      keys: (await db.query('SELECT * FROM host_device_keys')).rows,
      accounts: (await db.query('SELECT * FROM identity_accounts')).rows
    });
    try {
      const before = await snapshot();
      expect(before.accounts).toEqual([]);
      const id = table === 'identity_users' ? boot.owner.userId : boot.owner.tenantId;
      await db.query(`UPDATE ${table} SET status='suspended' WHERE id=?`, [id]);
      const requests = [
        { url: '/api/v1/protected-owner', headers: { ...headers, cookie } },
        {
          url: '/api/v1/auth/local-host',
          headers: { ...headers, cookie, 'x-keeco-local-bootstrap': '1' }
        },
        {
          url: '/api/v1/auth/local-host',
          headers: {
            ...headers,
            'x-keeco-local-bootstrap': '1',
            'x-keeco-local-proof': bootstrapProofs.issue()
          }
        }
      ];
      for (const request of requests) {
        const response = await app.inject({ method: 'POST', ...request });
        expect.soft(response.statusCode, request.url).toBe(403);
        expect.soft(response.json()).toMatchObject({ error: { code: 'local_owner_inactive' } });
        expect(response.headers['set-cookie']).toBeUndefined();
      }
      expect(calls).toBe(0);
      expect(await snapshot()).toEqual(before);
      await db.query(`UPDATE ${table} SET status='active' WHERE id=?`, [id]);
      const resumed = await app.inject({
        method: 'POST',
        url: '/api/v1/protected-owner',
        headers: { ...headers, cookie }
      });
      expect(resumed.statusCode, resumed.body).toBe(200);
      expect(resumed.json()).toMatchObject({
        ownerId: boot.owner.ownerId,
        userId: boot.owner.userId
      });
      expect(calls).toBe(1);
      expect(await snapshot()).toEqual(before);
    } finally {
      await app.close();
      await db.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it('preserves declared application unavailability while redacting unknown failures', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-http-errors-'));
  const db = await SqliteDatabase.open(join(directory, 'state.sqlite'));
  const owners = await openTestLocalOwner(db);
  const boot = await owners.bootstrap({ ip: null, userAgent: null });
  const app = await createLocalHttpApp({
    loggingLevel: 'silent',
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: { name: 'isolated_http_errors', secure: false },
    owners,
    resolveActor: () => owners.current(),
    status: () => ({ mode: 'personal-local', stage: 'data', capabilities: [] })
  });
  const cases = [
    { id: 'unavailable', statusCode: 503, applicationPublicMessage: '会议正在准备，请稍后重试。' },
    { id: 'denied', statusCode: 403, applicationPublicMessage: '此会议权限已关闭。' },
    { id: 'changed', statusCode: 409, applicationPublicMessage: '会议状态已变化，请重试。' },
    { id: 'unknown', statusCode: 503 },
    { id: 'internal', statusCode: 500, applicationPublicMessage: 'not a public domain status' },
    { id: 'upstream', statusCode: 502, applicationPublicMessage: 'not a public domain status' },
    { id: 'empty', statusCode: 503, applicationPublicMessage: '' },
    { id: 'blank', statusCode: 503, applicationPublicMessage: ' \t\n ' },
    { id: 'numeric', statusCode: 503, applicationPublicMessage: 123 },
    { id: 'object', statusCode: 503, applicationPublicMessage: { message: 'private' } },
    { id: 'null', statusCode: 503, applicationPublicMessage: null },
    { id: 'string-status', statusCode: '503', applicationPublicMessage: 'not a valid status' },
    { id: 'fractional-status', statusCode: 403.5, applicationPublicMessage: 'not a valid status' },
    { id: 'generic-denied', statusCode: 403 },
    { id: 'blank-denied', statusCode: 403, applicationPublicMessage: '   ' },
    { id: 'other-client', statusCode: 404, applicationPublicMessage: 'not a public domain status' }
  ];
  for (const testCase of cases)
    app.get(`/api/v1/errors/${testCase.id}`, async () => {
      throw Object.assign(new Error('private credential diagnostics'), testCase);
    });
  try {
    for (const testCase of cases) {
      const response = await app.inject({
        url: `/api/v1/errors/${testCase.id}`,
        headers: { host: '127.0.0.1', cookie: `isolated_http_errors=${boot.token}` }
      });
      const publicError = ['unavailable', 'denied', 'changed'].includes(testCase.id);
      const clientError = ['generic-denied', 'blank-denied', 'other-client'].includes(testCase.id);
      const expectedStatus = publicError || clientError ? testCase.statusCode : 500;
      expect(response.statusCode, testCase.id).toBe(expectedStatus);
      expect(response.json().error.message, testCase.id).toBe(
        publicError
          ? testCase.applicationPublicMessage
          : clientError
            ? 'Invalid request'
            : 'Request could not be completed'
      );
      expect(response.json().error.code, testCase.id).toBe(
        expectedStatus === 500
          ? 'INTERNAL_ERROR'
          : expectedStatus === 503
            ? 'SERVICE_UNAVAILABLE'
            : 'INVALID_REQUEST'
      );
      expect(response.body).not.toContain('private credential diagnostics');
    }
  } finally {
    await app.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
