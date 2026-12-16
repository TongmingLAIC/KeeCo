import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { registerOAuthAuthRoutes } from '../apps/api/src/oauth-auth.js';
import { registerSandboxRoutes } from '../apps/api/src/sandboxes.js';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

// Feishu's browser-bound exchange and original identity login are exercised in
// feishu-oauth-isolated.pg.test.ts. Other providers and sandbox projections
// also use disposable schemas; never write to the configured shared schema.
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;
async function harness(_email: string) {
  const config = await loadConfig(databaseConfig);
  if (!config.database) throw new Error('Integration database required');
  const schema = 'oauth_sandbox_' + randomBytes(8).toString('hex');
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(() => pool.end());
  cleanup.push(() => pool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE'));
  await migrateTestSchema(pool, schema);
  const app = Fastify({ logger: false });
  registerOAuthAuthRoutes(app, { pool, identity: null });
  registerSandboxRoutes(app, {
    authorize: async (_, permission) => permission === 'tenant.manage',
    resolveActor: () => ({ tenantId: '', userId: newEntityId() })
  });
  cleanup.push(() => app.close());
  await app.ready();
  return { app, pool };
}
describePg('other OAuth boundaries and sandbox projections (isolated PostgreSQL)', () => {
  it('keeps disabled providers and unavailable delivery boundaries explicit', async () => {
    const h = await harness('unused@example.test');
    const dingConfig = await h.app.inject({ url: '/api/center/v1/auth/dingtalk/config' });
    expect(dingConfig.json()).toMatchObject({ enabled: false });
    for (const url of [
      '/api/center/v1/auth/dingtalk/authorize',
      '/api/center/v1/auth/wecom/authorize'
    ]) {
      const disabled = await h.app.inject({ url });
      expect(disabled.statusCode, url).toBe(503);
    }
    for (const url of [
      '/api/center/v1/auth/dingtalk/callback',
      '/api/center/v1/auth/wecom/callback'
    ]) {
      const disabled = await h.app.inject({ method: 'POST', url, payload: { authCode: 'ok' } });
      expect(disabled.statusCode, url).toBe(503);
    }
    for (const [url, code] of [
      ['/api/center/v1/auth/email-otp/send', 'email_otp_unavailable'],
      ['/api/center/v1/auth/email-otp/verify', 'email_otp_unavailable'],
      ['/api/center/v1/auth/forgot-password', 'password_reset_unavailable']
    ] as const) {
      const unavailable = await h.app.inject({ method: 'POST', url, payload: {} });
      expect(unavailable.statusCode, url).toBe(503);
      expect(unavailable.json().error.code, url).toBe(code);
    }
  });

  it('serves the honest sandbox fleet projections', async () => {
    const runId = randomBytes(4).toString('hex');
    const h = await harness(`it-oauth-sb-${runId}@keeco.local`);

    const fleet = await h.app.inject({ url: '/api/center/v1/sandboxes' });
    expect(fleet.statusCode).toBe(200);
    expect(fleet.json()).toMatchObject({ scope: 'platform', sandboxes: [], nextCursor: null });

    const detail = await h.app.inject({ url: '/api/center/v1/sandboxes/detail?sandboxId=sbx_it' });
    expect(detail.statusCode).toBe(404);
    expect(detail.json().error.code).toBe('sandbox_not_found');

    for (const url of [
      '/api/center/v1/sandboxes/diagnose',
      '/api/center/v1/sandboxes/fleet/dry-run',
      '/api/center/v1/sandboxes/repair/preview'
    ]) {
      const unavailable = await h.app.inject({ method: 'POST', url, payload: {} });
      expect(unavailable.statusCode, url).toBe(503);
      expect(unavailable.json().error.code, url).toBe('sandbox_fleet_unavailable');
    }
  });
});
