import { accountWorld } from './helpers/account-world.js';

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * P19 batch 30 contract: all 44 residual.ts endpoints that were still
 * implemented-unverified after batch 29. Every one serves its real wire
 * contract: empty-true projections where the backing plane is not composed
 * without interpreting empty results as migrated business functionality;
 * unimplemented commands explicitly fail and protected writes require permission.
 * No response fabricates records.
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

interface ContractCase {
  method: 'GET' | 'POST';
  url: string;
  status: number;
  body: Record<string, unknown>;
  payload?: Record<string, unknown>;
  /** When the shared integration DB holds real catalog rows, assert the item
   *  shape instead of an empty list. */
  dataItemShape?: Record<string, unknown>;
}

const contracts: ContractCase[] = [
  // These legacy collaboration routes have been removed after Session migration.
  ...[
    ['POST', '/api/self/v1/collaboration-resources/reconcile'],
    ['POST', '/api/self/v1/collaboration-runs/delete'],
    ['GET', '/api/self/v1/collaboration-runs/plugins'],
    ['POST', '/api/self/v1/collaboration-runs/plugins/revisions'],
    ['POST', '/api/self/v1/collaborations']
  ].map(([method, url]) => ({
    method: method as 'GET' | 'POST',
    url: url!,
    status: 404,
    body: {
      error: { code: 'NOT_FOUND', message: expect.any(String), requestId: expect.any(String) }
    }
  })),
  // entry surface
  {
    method: 'GET',
    url: '/api/self/v1/entry-capabilities',
    status: 200,
    body: { capabilities: [] }
  },
  { method: 'GET', url: '/api/self/v1/entry-context', status: 200, body: { context: null } },
  {
    method: 'POST',
    url: '/api/self/v1/entry/resolve',
    status: 200,
    payload: { goal: 'Start independently', requestKey: 'entry-contract', modelPreference: 'auto' },
    body: {
      context: [],
      scene: 'general',
      reason: '暂不支持自动关联事项，将在新会话中处理本次需求。'
    }
  },
  {
    method: 'POST',
    url: '/api/v1/entry/resolve',
    status: 200,
    payload: {
      goal: 'Start independently',
      requestKey: 'entry-canonical',
      modelPreference: 'auto'
    },
    body: {
      context: [],
      scene: 'general',
      reason: '暂不支持自动关联事项，将在新会话中处理本次需求。'
    }
  },
  // external identities + maas mirrors
  { method: 'GET', url: '/api/self/v1/external-identities', status: 200, body: { data: [] } },
  {
    method: 'POST',
    url: '/api/self/v1/external-identities/delete',
    status: 404,
    body: { error: { code: 'not_found', message: expect.any(String) } },
    payload: { id: 'ext_contract_1' }
  },
  {
    method: 'GET',
    url: '/api/self/v1/maas/model-specs',
    status: 503,
    body: { error: { code: 'community_model_hub_unavailable', message: expect.any(String) } }
  },
  {
    method: 'GET',
    url: '/api/self/v1/maas/protocol-specs',
    status: 503,
    body: { error: { code: 'community_model_hub_unavailable', message: expect.any(String) } }
  },
  // matter writes
  {
    method: 'POST',
    url: '/api/self/v1/matter-message-assignments',
    status: 501,
    body: { error: { code: 'business_operation_not_implemented', message: expect.any(String) } }
  },
  {
    method: 'POST',
    url: '/api/self/v1/matter-relations',
    status: 501,
    body: { error: { code: 'business_operation_not_implemented', message: expect.any(String) } }
  },
  // Catalog routes require a credential store; this installation has no master key.
  {
    method: 'GET',
    url: '/api/self/v1/models/protocol-route-graph',
    status: 404,
    body: {
      error: {
        code: 'NOT_FOUND',
        message: expect.any(String),
        requestId: expect.any(String)
      }
    }
  },
  {
    method: 'GET',
    url: '/api/self/v1/models/revisions',
    status: 501,
    body: { error: { code: 'business_operation_not_implemented', message: expect.any(String) } }
  },
  // misc self
  {
    method: 'GET',
    url: '/api/self/v1/quota',
    status: 503,
    body: { error: { code: 'billing_policy_unavailable', message: 'Quota is unavailable' } }
  },
  {
    method: 'GET',
    url: '/api/self/v1/workspace/sandbox',
    status: 200,
    body: { sandbox: null, available: false }
  },
  {
    // Migrated from the honest 503 to a real persisted create: an empty body
    // now fails strict validation instead of answering unavailability.
    method: 'POST',
    url: '/api/self/v1/aaas/requests',
    status: 400,
    body: {
      error: { code: 'invalid_request', message: 'A title and description are required.' }
    }
  },
  {
    method: 'POST',
    url: '/api/self/v1/channel-bindings/issue',
    status: 503,
    body: { error: { code: 'channel_binding_unavailable', message: expect.any(String) } }
  },
  // gateway security policy
  {
    method: 'GET',
    url: '/api/v1/gateway/security-policy',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  {
    method: 'POST',
    url: '/api/v1/gateway/security-policy/upsert',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  // identity governance
  {
    method: 'GET',
    url: '/api/v1/identity/members-governance',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  {
    method: 'GET',
    url: '/api/v1/identity/sso-governance',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  // org sync
  {
    method: 'POST',
    url: '/api/v1/org/sync/preview',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  {
    method: 'POST',
    url: '/api/v1/org/sync/apply',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  // settings
  {
    method: 'GET',
    url: '/api/v1/settings/default-initial-password',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  {
    method: 'POST',
    url: '/api/v1/settings/default-initial-password/upsert',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  {
    method: 'GET',
    url: '/api/v1/settings/email-domains',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  {
    method: 'POST',
    url: '/api/v1/settings/email-domains/upsert',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  // skill imports
  {
    method: 'POST',
    url: '/api/v1/skill-imports',
    status: 403,
    body: { error: { code: 'forbidden', message: expect.any(String) } }
  },
  {
    method: 'GET',
    url: '/api/v1/skill-imports/markets',
    status: 200,
    body: {
      data: [
        {
          id: 'github',
          displayName: 'GitHub SKILL.md',
          supportsSearch: false,
          homepage: 'https://github.com'
        }
      ]
    }
  },
  {
    method: 'POST',
    url: '/api/v1/skill-imports/preview',
    status: 403,
    body: { error: { code: 'forbidden', message: expect.any(String) } }
  },
  {
    method: 'POST',
    url: '/api/v1/skill-imports/search',
    status: 501,
    body: { error: { code: 'business_operation_not_implemented', message: expect.any(String) } }
  },
  // usage
  {
    method: 'POST',
    url: '/api/v1/usage/exports',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  {
    method: 'GET',
    url: '/api/v1/usage/exports/detail',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  {
    method: 'GET',
    url: '/api/v1/usage/health',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  {
    method: 'POST',
    url: '/api/v1/usage/recalculations',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  // workflow materials
  {
    method: 'GET',
    url: '/api/v1/workflow-materials/security',
    status: 501,
    body: { error: { code: 'business_operation_not_implemented', message: expect.any(String) } }
  },
  // center misc
  {
    method: 'GET',
    url: '/api/center/v1/integrations/feishu/events',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  {
    method: 'GET',
    url: '/api/center/v1/usage/statistics',
    status: 403,
    body: { error: { code: 'management_session_required', message: expect.any(String) } }
  },
  // runtime misc
  {
    method: 'POST',
    url: '/api/runtime/v1/human-tasks/decisions',
    status: 503,
    body: { error: { code: 'workflow_runtime_unavailable', message: expect.any(String) } }
  }
];

describePg('batch 30 residual honest-boundary contracts (PostgreSQL + identity)', () => {
  it(`serves all ${contracts.length} residual endpoints with their exact wire shape`, async () => {
    const upstream = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Hub unavailable'));
    const { built, config, identity, accounts } = await accountWorld(
      cleanup,
      'residual_contracts',
      {
        modelHub: {
          origin: 'https://community.test',
          publicUrl: 'https://community.test/hub/models',
          cacheFile: resolve(tmpdir(), `keeco-hub-${newEntityId()}.json`)
        }
      }
    );
    const email = 'member@example.test';
    await identity.createUser({ email, displayName: 'Member', password: 'member-password-1' });
    const login = await accounts.login({
      email,
      password: 'member-password-1',
      ip: null,
      userAgent: null,
      rememberMe: false
    });
    if (!login) throw new Error('test login failed');
    const authed = { cookie: `${config.identity.cookieName}=${login.token}` };

    for (const contract of contracts) {
      const response = await built.app.inject({
        method: contract.method,
        url: contract.url,
        headers: authed,
        payload: contract.payload ?? {}
      });
      expect
        .soft(response.statusCode, `${contract.method} ${contract.url} status`)
        .toBe(contract.status);
      expect
        .soft(response.json(), `${contract.method} ${contract.url} body`)
        .toEqual(contract.body);
      if (contract.dataItemShape) {
        for (const item of (response.json() as { data: unknown[] })['data']) {
          expect(item, `${contract.method} ${contract.url} item shape`).toEqual(
            contract.dataItemShape
          );
        }
      }
    }

    expect(upstream).toHaveBeenCalledOnce();
    for (const anonymous of [
      '/api/self/v1/quota',
      '/api/v1/gateway/security-policy',
      '/api/v1/settings/email-domains',
      '/api/center/v1/usage/statistics',
      '/api/runtime/v1/collaboration-plugins'
    ]) {
      const response = await built.app.inject({ method: 'GET', url: anonymous });
      expect(response.statusCode, `anonymous GET ${anonymous}`).toBe(401);
    }
  });
});
