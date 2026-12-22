import { accountWorld, managementCookie } from './helpers/account-world.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * P19 batch 31 contract: the four endpoints that had no test locator —
 * browser RUM ingress, the legacy ASR stream channel, the automation-task
 * detail read boundary, and the v1 tenant unavailable model-specs boundary. The ASR
 * websocket route only matches upgrade requests (plain GET is a route
 * miss, 404); the upgrade handshake itself is live-verified by
 * 873f8bd83:scripts/acceptance/p19-live-batch31-remaining-faces.mjs.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('batch 31 gap-endpoint contracts (PostgreSQL + identity)', () => {
  it('serves rum ingress, automation detail boundary, unavailable model-specs boundary, and the asr-stream route miss', async () => {
    const upstream = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Hub unavailable'));
    const { app, identity, accounts, config } = await accountWorld(cleanup, 'api_contract', {
      modelHub: {
        origin: 'https://community.test',
        publicUrl: 'https://community.test/hub/models',
        cacheFile: resolve(tmpdir(), `keeco-hub-${newEntityId()}.json`)
      }
    });
    const built = { app };
    await identity.createUser({
      email: 'member@example.com',
      displayName: 'Member',
      password: 'member-password-1'
    });

    const login = await accounts.login({
      email: 'member@example.com',
      password: 'member-password-1',
      ip: null,
      userAgent: null,
      rememberMe: false
    });
    if (!login) throw new Error('test login failed');
    const authed = { cookie: `${config.identity.cookieName}=${login.token}` };

    const rum = await built.app.inject({
      method: 'POST',
      url: '/api/public/v1/telemetry/rum',
      payload: {
        app: 'app',
        release: '1.0.0',
        kind: 'web_vital',
        name: 'LCP',
        rating: 'good',
        value: 1200
      }
    });
    expect(rum.statusCode).toBe(202);
    expect(rum.json()).toEqual({ status: 'accepted' });

    const rumInvalid = await built.app.inject({
      method: 'POST',
      url: '/api/public/v1/telemetry/rum',
      payload: {
        app: 'app',
        release: '1.0.0',
        kind: 'web_vital',
        name: 'BOGUS',
        rating: 'good',
        value: 1200
      }
    });
    expect(rumInvalid.statusCode).toBe(400);
    expect((rumInvalid.json() as { error: { code: string } }).error.code).toBe(
      'rum_payload_invalid'
    );

    const detail = await built.app.inject({
      method: 'GET',
      url: '/api/v1/automation-tasks/detail?id=task_x',
      headers: authed
    });
    expect(detail.statusCode).toBe(404);
    expect((detail.json() as { error: { code: string } }).error.code).toBe(
      'automation_task_not_found'
    );

    await identity.createUser({
      email: 'catalog@example.test',
      displayName: 'Catalog Admin',
      password: 'catalog-password-1',
      roles: ['tenant_admin']
    });
    const catalog = await accounts.login({
      email: 'catalog@example.test',
      password: 'catalog-password-1',
      ip: null,
      userAgent: null
    });
    if (!catalog) throw new Error('Catalog login failed');
    const admin = await managementCookie(
      app,
      `${config.identity.cookieName}=${catalog.token}`,
      'catalog-password-1',
      'local'
    );
    expect((await app.inject({ url: '/api/v1/model-specs', headers: authed })).statusCode).toBe(
      403
    );
    expect(upstream).not.toHaveBeenCalled();
    const specs = await built.app.inject({
      method: 'GET',
      url: '/api/v1/model-specs',
      headers: { cookie: admin, 'x-keeco-credential-audience': 'management' }
    });
    expect(specs.statusCode, specs.body).toBe(503);
    expect(upstream).toHaveBeenCalledOnce();
    expect(specs.json().error.code).toBe('community_model_hub_unavailable');

    // The ASR stream is a websocket-only route: a plain GET is a route miss
    // (404), never a silent upgrade. The authenticated 101 handshake with
    // the tlaic.asr-stream.v1 subprotocol is live-verified by the batch 31
    // acceptance script.
    const asrStream = await built.app.inject({
      method: 'GET',
      url: '/api/self/v1/asr-stream',
      headers: authed
    });
    expect(asrStream.statusCode).toBe(404);
  });
});
