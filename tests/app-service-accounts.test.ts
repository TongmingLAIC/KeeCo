import { keyAccess } from '../apps/api/src/gateway-key-models.js';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IdentityAuthorizationService,
  ServiceAccountService,
  type AuthorizationActor
} from '@keeco/identity';
import {
  GatewayKeyService,
  GovernedGatewayKeyService,
  InMemoryGatewayApiKeyStore,
  InMemoryGatewayKeyAuditLog,
  InMemoryGatewayKeyTransactor,
  InMemoryGovernedKeyStore
} from '@keeco/model-gateway';
import { createIdentityPermissionPort } from '../apps/api/src/identity-authorization.js';
import { registerServiceAccountRoutes } from '../apps/api/src/service-accounts.js';
import { openIdentityDirectory, type IdentityDirectory } from './helpers/identity-directory.js';

import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';

const MODEL = newEntityId();
const SECOND = newEntityId();
const FIXED_NOW = new Date('2026-09-19T00:00:00Z');
const TENANT = 'tenant-a';
const MANAGER: AuthorizationActor = { userId: 'manager', tenantId: TENANT };
const PLAIN: AuthorizationActor = { userId: 'plain', tenantId: TENANT };

const upsertBody = {
  name: 'CI Bot',
  description: 'deploy pipeline',
  scopes: ['models.read', 'models.generate'],
  endpointScope: ['/v1/*'],
  modelScope: [MODEL],
  workspaceScope: [],
  ipAllowlist: []
};

const opened: IdentityDirectory[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((directory) => directory.close()));
});

async function makeWorld() {
  const h = await openIdentityDirectory({ now: () => FIXED_NOW });
  opened.push(h);
  const { users, directory, transactor, audit } = h;
  const service = new IdentityAuthorizationService({
    users,
    directory,
    transactor,
    audit,
    now: () => FIXED_NOW
  });
  await h.seedUser({ id: 'manager', tenantId: TENANT, roles: ['api_admin'] });
  await h.seedUser({ id: 'plain', tenantId: TENANT, roles: ['member'] });

  const accountStore = h.serviceAccounts;
  const accounts = new ServiceAccountService({
    store: accountStore,
    authorization: service,
    transactor,
    audit,
    now: () => FIXED_NOW
  });

  const secrets = new SecretsBox({ masterKey: generateMasterKey() });
  const keysStore = new InMemoryGatewayApiKeyStore();
  const keys = new GatewayKeyService(keysStore, {
    secrets,
    now: () => FIXED_NOW,
    accounts: {
      isAccountActive: async (tenantId, serviceAccountId) =>
        (await accountStore.get(tenantId, serviceAccountId))?.status === 'active'
    }
  });
  const keyAudit = new InMemoryGatewayKeyAuditLog();
  const governed = new GovernedGatewayKeyService({
    secrets,
    store: new InMemoryGovernedKeyStore(keysStore),
    accounts: accounts.authority,
    permissions: createIdentityPermissionPort(service),
    transactor: new InMemoryGatewayKeyTransactor(keysStore, keyAudit),
    audit: keyAudit,
    now: () => FIXED_NOW
  });

  return { service, accounts, accountStore, keysStore, keys, governed, keyAudit };
}

function makeApp(
  world: Awaited<ReturnType<typeof makeWorld>>,
  actor: AuthorizationActor | null
): ReturnType<typeof Fastify> {
  const app = Fastify();
  registerServiceAccountRoutes(app, {
    catalog: async () =>
      [MODEL, SECOND].map((id) => ({ id, modelId: id, name: id, provider: 'Private' })),
    auditCopy: async () => {},
    accounts: world.accounts,
    governed: world.governed,
    keys: world.keys,
    authorization: world.service,
    resolveActor: () => actor
  });
  return app;
}

async function createAccount(
  app: ReturnType<typeof Fastify>,
  body: Record<string, unknown> = upsertBody
): Promise<Record<string, unknown>> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/service-accounts',
    payload: body
  });
  expect(response.statusCode).toBe(201);
  return response.json();
}

async function createGovernedKey(
  app: ReturnType<typeof Fastify>,
  accountId: string,
  body: Record<string, unknown> = {}
): Promise<{ key: Record<string, unknown>; token: string }> {
  const response = await app.inject({
    method: 'POST',
    url: `/api/v1/service-accounts/api-keys?id=${accountId}`,
    payload: { modelScope: [MODEL], expiresAt: null, ...body }
  });
  expect(response.statusCode).toBe(201);
  const { key } = response.json();
  expect(response.json()).not.toHaveProperty('token');
  const token = await copyKey(app, accountId, key.id);
  expect(await copyKey(app, accountId, key.id)).toBe(token);
  return { key, token };
}

async function copyKey(app: ReturnType<typeof Fastify>, serviceAccountId: string, id: string) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/service-accounts/api-keys/copy',
    payload: { id, serviceAccountId }
  });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  return response.json().token as string;
}

describe('service-account routes: gates', () => {
  it('answers 401 authentication_required without a principal and 403 api_manage_required for a member', async () => {
    const world = await makeWorld();
    for (const [actor, status, code] of [
      [null, 401, 'authentication_required'],
      [PLAIN, 403, 'api_manage_required']
    ] as const) {
      const app = makeApp(world, actor);
      try {
        const response = await app.inject({
          method: 'GET',
          url: '/api/v1/service-accounts/governance'
        });
        expect(response.statusCode).toBe(status);
        const body = response.json();
        expect(body.code).toBe(code);
        expect(body.status).toBe(status);
        expect(body.requestId).toBeTypeOf('string');
        const copy = await app.inject({
          method: 'POST',
          url: '/api/v1/service-accounts/api-keys/copy',
          payload: { id: newEntityId(), serviceAccountId: newEntityId() }
        });
        expect(copy.statusCode).toBe(status);
      } finally {
        await app.close();
      }
    }
    // Nothing leaked: no account rows, no keys, no audit.
    expect(await world.keysStore.list(TENANT)).toHaveLength(0);
    expect(world.keyAudit.entries).toHaveLength(0);
  });
});

describe('service-account routes: account contract', () => {
  it('creates with the legacy DTO, defaults the owner to the manager, and ignores body tenant', async () => {
    const app = makeApp(await makeWorld(), MANAGER);
    try {
      const account = await createAccount(app, { ...upsertBody, tenantId: 'attacker-tenant' });
      expect(account).toMatchObject({
        tenantId: TENANT,
        ownerUserId: 'manager',
        name: 'CI Bot',
        description: 'deploy pipeline',
        status: 'active'
      });
      expect(account['scopes']).toEqual(['models.read', 'models.generate']);
      expect(account['endpointScope']).toEqual(['/v1/*']);
      expect(account['modelScope']).toEqual([MODEL]);
      expect(account['workspaceScope']).toEqual([]);
      expect(account['ipAllowlist']).toEqual([]);
      expect(account['createdAt']).toBeTypeOf('string'); // store-stamped, DB-clock parity
    } finally {
      await app.close();
    }
  });

  it('updates by ?id= with 200 and maps unknown ids to 404 gateway_api_key_not_found', async () => {
    const app = makeApp(await makeWorld(), MANAGER);
    try {
      const account = await createAccount(app);
      const updated = await app.inject({
        method: 'POST',
        url: `/api/v1/service-accounts/update?id=${account['id']}`,
        payload: { ...upsertBody, status: 'disabled' }
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json()).toMatchObject({ id: account['id'], status: 'disabled' });

      const missing = await app.inject({
        method: 'POST',
        url: '/api/v1/service-accounts/update?id=ghost0000000',
        payload: upsertBody
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().code).toBe('gateway_api_key_not_found');

      const blank = await app.inject({
        method: 'POST',
        url: '/api/v1/service-accounts',
        payload: { ...upsertBody, name: '   ' }
      });
      expect(blank.statusCode).toBe(400);
      expect(blank.json().code).toBe('invalid_gateway_api_key_request');
    } finally {
      await app.close();
    }
  });
});

describe('service-account routes: governed key contract', () => {
  it('copies the same service key repeatedly without returning plaintext at creation', async () => {
    const world = await makeWorld();
    const app = makeApp(world, MANAGER);
    try {
      const account = await createAccount(app);
      const { key, token } = await createGovernedKey(app, String(account['id']), {
        name: 'deploy'
      });
      expect(key).toMatchObject({
        tenantId: TENANT,
        userId: 'manager', // attribution: grant owner, not a second subject
        serviceAccountId: account['id'],
        name: 'deploy',
        status: 'active',
        scopes: upsertBody.scopes,
        endpointScope: ['/v1/*'], // empty request dimension inherits
        modelScope: [MODEL],
        ipAllowlist: []
      });
      expect(String(token).startsWith('lkdg_')).toBe(true);
      const view = await world.keys.verify(token);
      expect(view.serviceAccountId).toBe(account['id']);
    } finally {
      await app.close();
    }
  });

  it('applies changed account grants to issued keys and allows revocation while disabled', async () => {
    const world = await makeWorld();
    const app = makeApp(world, MANAGER);
    try {
      const id = String((await createAccount(app, { ...upsertBody, endpointScope: [] }))['id']);
      const { key, token } = await createGovernedKey(app, id, { name: 'narrow' });
      const subject = await world.keys.verify(token);
      const access = keyAccess(
        null as never,
        async (actor) => {
          expect(actor.serviceAccountId).toBe(id);
          return [MODEL, SECOND].map((id) => ({ id, modelId: id, name: id, provider: 'Private' }));
        },
        world.accounts.authority
      );
      expect(await access(subject, null)).toMatchObject([{ id: MODEL }]);
      const update = (status: string) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/service-accounts/update?id=' + id,
          payload: { ...upsertBody, endpointScope: [], status, modelScope: [SECOND] }
        });
      expect((await update('active')).statusCode).toBe(200);
      expect(await access(subject, null)).toEqual([]);
      await expect(access(subject, null, 'openai.chat', MODEL)).rejects.toMatchObject({
        httpStatus: 403
      });
      expect((await update('disabled')).statusCode).toBe(200);
      const copy = await app.inject({
        method: 'POST',
        url: '/api/v1/service-accounts/api-keys/copy',
        payload: { id: key['id'], serviceAccountId: id }
      });
      expect(copy.statusCode).toBe(403);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/service-accounts/api-keys/delete?id=' + key['id']
          })
        ).statusCode
      ).toBe(200);
      expect((await update('active')).statusCode).toBe(200);
      await expect(world.keys.verify(token)).rejects.toMatchObject({ code: 'gateway_key_revoked' });
    } finally {
      await app.close();
    }
  });

  it('rejects scope supersets with 403 gateway_api_key_forbidden and unknown accounts with 404', async () => {
    const app = makeApp(await makeWorld(), MANAGER);
    try {
      const account = await createAccount(app);
      const forbidden = await app.inject({
        method: 'POST',
        url: `/api/v1/service-accounts/api-keys?id=${account['id']}`,
        payload: { name: 'x', modelScope: [SECOND], expiresAt: null }
      });
      expect(forbidden.statusCode).toBe(403);
      expect(forbidden.json().code).toBe('gateway_api_key_forbidden');

      const missing = await app.inject({
        method: 'POST',
        url: '/api/v1/service-accounts/api-keys?id=ghost0000000',
        payload: { name: 'x', modelScope: [MODEL], expiresAt: null }
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().code).toBe('gateway_api_key_not_found');
    } finally {
      await app.close();
    }
  });

  it('rotates with a 2h overlap: both tokens valid, >720h rejected before lookup', async () => {
    const world = await makeWorld();
    const app = makeApp(world, MANAGER);
    try {
      const account = await createAccount(app);
      const first = await createGovernedKey(app, String(account['id']), { name: 'k' });

      const rotated = await app.inject({
        method: 'POST',
        url: `/api/v1/service-accounts/api-keys/rotate?id=${first.key['id']}`,
        payload: { overlapHours: 2, reason: 'monthly' }
      });
      expect(rotated.statusCode).toBe(201);
      const body = rotated.json();
      expect(body.key).toMatchObject({ name: 'k', modelScope: [MODEL] });

      // Overlap window at the fixed clock: both tokens authenticate.
      await expect(world.keys.verify(first.token)).resolves.toMatchObject({ id: first.key['id'] });
      await expect(
        world.keys.verify(await copyKey(app, String(account['id']), body.key.id))
      ).resolves.toMatchObject({ id: body.key.id });

      // The legacy handler validates hours BEFORE the lookup: even a
      // nonexistent key id fails with invalid-request, not not-found.
      const tooBig = await app.inject({
        method: 'POST',
        url: '/api/v1/service-accounts/api-keys/rotate?id=gk_missing',
        payload: { overlapHours: 721 }
      });
      expect(tooBig.statusCode).toBe(400);
      expect(tooBig.json().code).toBe('invalid_gateway_api_key_request');

      const missing = await app.inject({
        method: 'POST',
        url: '/api/v1/service-accounts/api-keys/rotate?id=gk_missing',
        payload: {}
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().code).toBe('gateway_api_key_not_found');
    } finally {
      await app.close();
    }
  });

  it('deletes with 200 and the revoked key stops authenticating; repeat is 404', async () => {
    const world = await makeWorld();
    const app = makeApp(world, MANAGER);
    try {
      const account = await createAccount(app);
      const { key, token } = await createGovernedKey(app, String(account['id']), { name: 'k' });

      const deleted = await app.inject({
        method: 'POST',
        url: `/api/v1/service-accounts/api-keys/delete?id=${key['id']}`
      });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json()).toMatchObject({ id: key['id'], status: 'revoked' });
      await expect(world.keys.verify(token)).rejects.toMatchObject({ code: 'gateway_key_revoked' });

      const repeat = await app.inject({
        method: 'POST',
        url: `/api/v1/service-accounts/api-keys/delete?id=${key['id']}`
      });
      expect(repeat.statusCode).toBe(404);
      expect(repeat.json().code).toBe('gateway_api_key_not_found');
    } finally {
      await app.close();
    }
  });
});

describe('service-account routes: governance view', () => {
  it('excludes personal keys from service account lists and metrics', async () => {
    const world = await makeWorld();
    const app = makeApp(world, MANAGER);
    try {
      const account = await createAccount(app);
      await createGovernedKey(app, String(account['id']), {
        name: 'governed'
      });
      await world.keys.create({ tenantId: TENANT, userId: 'plain', name: 'personal' });

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/service-accounts/governance'
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();

      // Overview metrics carry the legacy Go-marshaled field names.
      expect(body.overview).toEqual([
        {
          Key: 'service_accounts',
          Label: '服务账号',
          Value: 1,
          Detail: '租户机器身份',
          Tone: 'blue'
        },
        { Key: 'api_keys', Label: 'API Key', Value: 1, Detail: '服务账号密钥', Tone: 'blue' },
        { Key: 'active_keys', Label: '有效 Key', Value: 1, Detail: '当前有效', Tone: 'green' },
        { Key: 'expiring_keys', Label: '即将过期', Value: 0, Detail: '30 天内到期', Tone: 'orange' }
      ]);
      expect(body.serviceAccounts).toHaveLength(1);
      expect(body.serviceAccounts[0]).toMatchObject({ id: account['id'], name: 'CI Bot' });
      expect(body.risks).toEqual([]);
      expect(body.generatedAt).toBeTypeOf('string');

      const governedKey = body.keys.find((key: Record<string, unknown>) => key.serviceAccountId);
      expect(governedKey).toMatchObject({
        serviceAccountId: account['id'],
        scopes: upsertBody.scopes,
        endpointScope: ['/v1/*'],
        modelScope: [MODEL],
        workspaceScope: [],
        ipAllowlist: []
      });
      expect(body.keys).toHaveLength(1);
      expect(body.models).toHaveLength(2);
    } finally {
      await app.close();
    }
  });
});
