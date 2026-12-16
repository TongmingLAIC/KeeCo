import { accountWorld } from './helpers/account-world.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * P19 batch 28 contract: the final nine formerly-pending migration reads —
 * collaboration read projections (activity trace / resource / resource
 * history / usage), matter impact + message assignments, the matter update
 * GET boundary, the self-gateway gemini generateContent template, and the
 * sandbox service workspace launch target. Planes that are not composed
 * include unresolved placeholder reads. Activity and usage reads deny nonexistent
 * collaborations; their real business evidence lives in observation integration tests.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve(
  process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
);
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

describePg('batch 28 read projections and honest boundaries (PostgreSQL + identity)', () => {
  it('serves every formerly-pending surface with its exact contract', async () => {
    const { app, identity, accounts, config } = await accountWorld(cleanup, 'api_contract');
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

    const collaborationId = 'col_contract_1';

    const activities = await built.app.inject({
      method: 'GET',
      url: `/api/self/v1/collaboration-activities?collaborationId=${collaborationId}&runId=run_1&limit=50`,
      headers: authed
    });
    expect(activities.statusCode).toBe(404);
    expect(activities.json().error.code).toBe('NOT_FOUND');

    const resources = await built.app.inject({
      method: 'GET',
      url: `/api/self/v1/collaboration-resources?collaborationId=${collaborationId}&kind=artifact&offset=0&limit=100`,
      headers: authed
    });
    expect(resources.statusCode).toBe(404);
    expect(resources.json().error.code).toBe('NOT_FOUND');

    const history = await built.app.inject({
      method: 'GET',
      url: `/api/self/v1/collaboration-resource-history?collaborationId=${collaborationId}&resourceId=res_1`,
      headers: authed
    });
    expect(history.statusCode).toBe(404);
    expect(history.json().error.code).toBe('NOT_FOUND');

    const usage = await built.app.inject({
      method: 'GET',
      url: `/api/self/v1/collaboration-usage?collaborationId=${collaborationId}`,
      headers: authed
    });
    expect(usage.statusCode).toBe(404);
    expect(usage.json().error.code).toBe('NOT_FOUND');

    const impact = await built.app.inject({
      method: 'GET',
      url: `/api/self/v1/matter-impact?matterId=matter_x&affectedKey=k1`,
      headers: authed
    });
    expect(impact.statusCode).toBe(501);
    expect(impact.json().error.code).toBe('business_operation_not_implemented');

    const assignments = await built.app.inject({
      method: 'GET',
      url: `/api/self/v1/matter-message-assignments?collaborationId=${collaborationId}`,
      headers: authed
    });
    expect(assignments.statusCode).toBe(501);
    expect(assignments.json().error.code).toBe('business_operation_not_implemented');

    const updateGet = await built.app.inject({
      method: 'GET',
      url: '/api/self/v1/matter/update',
      headers: authed
    });
    expect(updateGet.statusCode).toBe(405);
    expect((updateGet.json() as { error: { code: string } }).error.code).toBe('method_not_allowed');

    const geminiGet = await built.app.inject({
      method: 'GET',
      url: '/api/self/v1/gateway/models/gemini-pro:generateContent',
      headers: authed
    });
    expect(geminiGet.statusCode).toBe(405);
    const geminiPost = await built.app.inject({
      method: 'POST',
      url: '/api/self/v1/gateway/models/gemini-pro:generateContent',
      headers: authed,
      payload: { contents: [] }
    });
    expect(geminiPost.statusCode).toBe(503);
    expect((geminiPost.json() as { error: { code: string } }).error.code).toBe(
      'gateway_protocol_unavailable'
    );

    for (const variant of [
      '/api/self/v1/workspace/sandboxes/sbx_1/services/office/?tid=tenant-1',
      '/api/self/v1/workspace/sandboxes/sbx_1/services/office/scope-value',
      '/api/self/v1/workspace/sandboxes/sbx_1/services/office'
    ]) {
      const sandbox = await built.app.inject({ method: 'GET', url: variant, headers: authed });
      expect(sandbox.statusCode).toBe(503);
      expect((sandbox.json() as { error: { code: string } }).error.code).toBe(
        'sandbox_service_unavailable'
      );
    }

    const retired = await built.app.inject({
      method: 'GET',
      url: `/api/self/v1/collaboration-usage?collaborationId=${collaborationId}`
    });
    expect(retired.statusCode).toBe(404);
    expect(retired.json().error.code).toBe('NOT_FOUND');

    const anonymous = await built.app.inject({
      method: 'GET',
      url: '/api/self/v1/matter-impact?matterId=matter_x&affectedKey=k1'
    });
    expect(anonymous.statusCode).toBe(401);
  });
});
