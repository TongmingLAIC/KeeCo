import type { InjectOptions } from 'fastify';
import { beforeAll, afterAll, describe, it, expect } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { postgresEngine } from '@keeco/storage';
import { DeviceTrustStore } from '@keeco/identity';
import { randomBytes } from 'node:crypto';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

describe('cloud use and management credentials (isolated TEST)', () => {
  let world: Awaited<ReturnType<typeof cloudCredentialWorld>>;
  const email = 'credential@example.test',
    password = 'credential-password-123';
  const tenantId = newEntityId(),
    memberId = newEntityId(),
    otherTenant = newEntityId();
  let accountId: string;
  let retained: unknown;
  const snapshots = async () =>
    Promise.all([
      world.pool.query('SELECT id,owner_user_id,status FROM identity_accounts ORDER BY id'),
      world.pool.query('SELECT * FROM tenant_quotas ORDER BY tenant_id'),
      world.pool.query('SELECT * FROM usage_events ORDER BY id'),
      world.pool.query('SELECT * FROM monthly_quotas ORDER BY id'),
      world.pool.query('SELECT * FROM monthly_quota_reservations ORDER BY id'),
      world.pool.query('SELECT * FROM billing_account_subjects ORDER BY user_id'),
      world.pool.query('SELECT * FROM identity_account_memberships ORDER BY user_id')
    ]).then((results) => results.map((result) => result.rows));
  beforeAll(async () => {
    world = await cloudCredentialWorld({
      modelProviderFetch: async (url) => {
        expect(String(url)).toBe('https://batch.example.invalid/v1/models');
        return Response.json({ data: [{ id: 'chat-a', context_length: 8192 }, { id: 'chat-b' }] });
      }
    });
    await world.installConsole(tenantId);
    const registered = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password }
    });
    expect(registered.statusCode, registered.body).toBe(201);
    accountId = registered.json().accountId;
    await world.pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'Enterprise','organization','active'),($2,'Second','organization','active')",
      [tenantId, otherTenant]
    );
    // Directory membership is a reference to the existing account, not registration.
    await world.pool.query(
      `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'Member','active','["tenant_admin"]','!',now(),now())`,
      [memberId, tenantId, email]
    );
    await world.pool.query(
      "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='tenant_admin' AND NOT deleted",
      [memberId]
    );
    await world.pool.query(
      'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
      [memberId, accountId, tenantId]
    );
    await world.pool.query(
      'INSERT INTO tenant_quotas(tenant_id,member_monthly_cost_limit) VALUES($1,123.45)',
      [tenantId]
    );
    await world.pool.query(
      "INSERT INTO usage_events(id,tenant_id,request_id,subject_user_id,model_id,protocol,status,prompt_tokens,completion_tokens,total_tokens,cost_micros,currency) VALUES($1,$2,'historical-request',$3,'test-model','openai','succeeded',17,23,40,12345,'CNY')",
      [newEntityId(), tenantId, memberId]
    );
    for (const [kind, subject] of [
      ['user', memberId],
      ['account', accountId]
    ]) {
      await world.pool.query(
        `INSERT INTO monthly_quotas(id,tenant_id,subject_type,subject_id,month,token_limit,cost_limit,used_tokens,used_cost,reserved_tokens,reserved_cost,created_at,updated_at)
        VALUES($1,$2,$3,$4,'2026-09',10000,100.50,123,3.25,50,0.50,now(),now())`,
        [newEntityId(), tenantId, kind, subject]
      );
    }
    await world.pool.query(
      `INSERT INTO monthly_quota_reservations(id,tenant_id,user_id,request_id,state,currency,exchange_rate,estimated_tokens,estimated_cost,actual_tokens,actual_cost,account_id,funding_kind,funding_owner_id)
      VALUES($1,$2,$3,'historical-settlement','settled','CNY',1,150,4,123,3.25,$4,'enterprise',$2)`,
      [newEntityId(), tenantId, memberId, accountId]
    );
    retained = await snapshots();
  }, 60_000);
  afterAll(async () => {
    await world?.close();
  });
  const login = async () => {
    const response = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password }
    });
    expect(response.statusCode, response.body).toBe(200);
    return world.cookieOf(response);
  };
  const issue = (
    cookie: string,
    value = password,
    tenant = tenantId,
    origin = 'http://localhost'
  ) =>
    world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/management-session',
      headers: { cookie, origin },
      payload: { tenantId: tenant, password: value }
    });
  const managed = (cookie: string, management: string, url = '/api/v1/identity/roles-governance') =>
    world.app.inject({
      url,
      headers: { cookie: `${cookie}; ${management}`, 'x-keeco-credential-audience': 'management' }
    });

  it('bulk enables discovered enterprise models and grants only the selected team, including on concurrent retry', async () => {
    const cookie = await login();
    const management = world.cookieOf(await issue(cookie), true);
    const headers = {
      cookie: `${cookie}; ${management}`,
      'x-keeco-credential-audience': 'management'
    };
    const post = (url: string, payload: Record<string, unknown>) =>
      world.app.inject({ method: 'POST', url, headers, payload });
    const teamId = newEntityId();
    await world.pool.query("INSERT INTO teams(id,tenant_id,name) VALUES($1,$2,'Batch team')", [
      teamId,
      tenantId
    ]);
    const createProvider = async (providerKey: string) => {
      const response = await post('/api/v1/model-providers?enterpriseId=' + tenantId, {
        providerKey,
        name: providerKey,
        baseUrl: 'https://batch.example.invalid/v1',
        apiKey: 'test-connection'
      });
      expect(response.statusCode, response.body).toBe(201);
      return response.json().data.id;
    };
    const providerId = await createProvider('batch');
    const pricing = { currency: 'CNY', inputPer1k: '0.01', outputPer1k: '0.02' };
    const prior = await post('/api/v1/models?enterpriseId=' + tenantId, {
      providerId,
      modelId: 'old-alias',
      upstreamModelId: 'chat-a',
      name: 'Custom name',
      protocol: 'openai.responses',
      pricing,
      status: 'disabled'
    });
    expect(prior.statusCode, prior.body).toBe(201);
    const endpoint = '/api/v1/model-providers/enable-for-team?enterpriseId=' + tenantId;
    const batch = {
      providerId,
      teamId,
      protocol: 'openai.chat',
      upstreamModelIds: ['chat-a', 'chat-b', 'chat-b', 'retired']
    };
    expect((await post(endpoint, { ...batch, teamId: newEntityId() })).statusCode).toBe(400);
    expect((await post(endpoint + '&scope=own', batch)).statusCode).toBe(403);
    expect(
      (
        await world.app.inject({
          method: 'POST',
          url: endpoint,
          headers: { cookie },
          payload: batch
        })
      ).statusCode
    ).toBe(403);
    expect(
      (await world.pool.query('SELECT id FROM model_grants WHERE subject_id=$1', [teamId])).rowCount
    ).toBe(0);
    const results = await Promise.all([post(endpoint, batch), post(endpoint, batch)]);
    for (const response of results) {
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().results).toEqual([
        { upstreamModelId: 'chat-a', modelCatalogId: prior.json().data.id, needsPricing: false },
        { upstreamModelId: 'chat-b', modelCatalogId: expect.any(String), needsPricing: true },
        { upstreamModelId: 'retired', error: expect.any(String) }
      ]);
    }
    const imported = results[0]!.json().results[1].modelCatalogId;
    expect(results[1]!.json().results[1].modelCatalogId).toBe(imported);
    const rows = (
      await world.pool.query(
        'SELECT m.id,m.model_id,m.context_length,m.pricing,m.status,r.protocol FROM models m JOIN model_routes r ON r.model_catalog_id=m.id WHERE m.provider_id=$1 ORDER BY m.upstream_model_id',
        [providerId]
      )
    ).rows;
    expect(rows).toMatchObject([
      {
        id: prior.json().data.id,
        model_id: 'old-alias',
        pricing,
        status: 'enabled',
        protocol: 'openai.responses'
      },
      {
        id: imported,
        model_id: 'batch:chat-b',
        pricing: null,
        status: 'enabled',
        protocol: 'openai.chat'
      }
    ]);
    const visibleIds = async () =>
      (await world.app.inject({ url: '/api/self/v1/models?view=execution', headers: { cookie } }))
        .json()
        .data.map((m: { id: string }) => m.id);
    const withTeam = async <T>(work: () => Promise<T>) => {
      await world.pool.query('INSERT INTO team_members(team_id,user_id) VALUES($1,$2)', [
        teamId,
        memberId
      ]);
      try {
        return await work();
      } finally {
        await world.pool.query('DELETE FROM team_members WHERE team_id=$1 AND user_id=$2', [
          teamId,
          memberId
        ]);
      }
    };
    const keyPath = '/api/self/v1/gateway/api-keys';
    const createKey = () =>
      world.app.inject({
        method: 'POST',
        url: keyPath,
        headers: { cookie },
        payload: { name: 'Team directory', modelScope: [imported], expiresAt: null }
      });
    const denied = await createKey();
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('gateway_scope_denied');
    const token = await withTeam(async () => {
      const key = await createKey();
      expect(key.statusCode, key.body).toBe(201);
      expect(key.json()).toMatchObject({ recoverable: true, modelScope: [imported] });
      const copied = await world.app.inject({
        method: 'POST',
        url: keyPath + '/copy?id=' + key.json().id,
        headers: { cookie }
      });
      expect(copied.statusCode).toBe(200);
      return copied.json().token;
    });
    const listed = async () => {
      const response = await world.app.inject({
        url: '/api/gateway/v1/models',
        headers: { authorization: 'Bearer ' + token }
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().data.map((model: { id: string }) => model.id);
    };
    expect(await listed()).toEqual([]);
    expect(await visibleIds()).not.toContain(imported);
    await withTeam(async () => {
      expect(await visibleIds()).toEqual(expect.arrayContaining([imported, prior.json().data.id]));
      expect(await listed()).toEqual(['batch:chat-b']);
      const other = await createProvider('batch-other');
      const prepared = await post('/api/v1/model-providers/enable?enterpriseId=' + tenantId, {
        providerId: other,
        protocol: 'openai.chat',
        upstreamModelIds: ['chat-b']
      });
      expect(prepared.statusCode, prepared.body).toBe(200);
      const preparedId = prepared.json().results[0].modelCatalogId;
      expect(preparedId).toEqual(expect.any(String));
      expect(await visibleIds()).not.toContain(preparedId);
      expect(
        (
          await world.pool.query('SELECT id FROM model_grants WHERE model_catalog_id=$1', [
            preparedId
          ])
        ).rowCount
      ).toBe(0);
      const second = await post(endpoint, {
        ...batch,
        providerId: other,
        upstreamModelIds: ['chat-b']
      });
      expect(second.statusCode, second.body).toBe(200);
      expect(second.json().results[0].modelCatalogId).toBe(preparedId);
      expect(preparedId).not.toBe(imported);
      expect(await visibleIds()).toContain(preparedId);
      expect(
        (
          await world.pool.query(
            'SELECT id FROM model_grants WHERE subject_id=$1 AND NOT deleted',
            [teamId]
          )
        ).rowCount
      ).toBe(3);
      const manual = await post('/api/v1/models', {
        providerId: other,
        modelId: 'batch-other:private-preview',
        upstreamModelId: 'private-preview',
        name: 'Private preview',
        protocol: 'openai.responses',
        modelTypes: ['text']
      });
      expect(manual.statusCode, manual.body).toBe(201);
      const manualId = manual.json().data.id;
      expect(await visibleIds()).not.toContain(manualId);
      const granted = await post('/api/v1/model-grants?enterpriseId=' + tenantId, {
        modelCatalogId: manualId,
        scope: 'team',
        subjectId: teamId
      });
      expect(granted.statusCode, granted.body).toBe(201);
      expect(await visibleIds()).toContain(manualId);
    });
    expect(await listed()).toEqual([]);
  });

  it('isolates tab cookies and rejects stale implicit reads and writes before dispatch', async () => {
    const cookie = await login();
    const tab = 'a'.repeat(32);
    const other = 'b'.repeat(32);
    const endpoint = '/api/v1/auth/management-session';
    const enter = (id: string) =>
      world.app.inject({
        method: 'POST',
        url: endpoint,
        headers: { cookie, origin: 'http://localhost', 'x-keeco-management-tab': id },
        payload: { tenantId }
      });
    const one = await enter(tab);
    const two = await enter(other);
    expect([one.statusCode, two.statusCode]).toEqual([200, 200]);
    const tokenCookie = (res: typeof one) => String(res.headers['set-cookie']).split(';')[0];
    const jar = [cookie, tokenCookie(one), tokenCookie(two)].join('; ');
    const headers = (id: string, scope: string) => ({
      cookie: jar,
      'x-keeco-management-tab': id,
      'x-keeco-management-scope': scope,
      'x-keeco-credential-audience': 'management',
      origin: 'http://localhost'
    });
    for (const method of ['GET', 'POST'] as const) {
      const stale = await world.app.inject({
        method,
        url: method === 'GET' ? '/api/v1/identity/roles-governance' : '/api/v1/model-providers',
        ...(method === 'POST'
          ? {
              payload: {
                providerKey: 'stale-write',
                name: 'Stale',
                baseUrl: 'https://invalid.example/v1'
              }
            }
          : {}),
        headers: headers(tab, 'platform')
      });
      expect(stale.statusCode, stale.body).toBe(403);
      expect(stale.json().error.code).toBe('management_scope_mismatch');
    }
    const revoke = await world.app.inject({
      method: 'DELETE',
      url: endpoint,
      headers: headers(tab, `tenant/${tenantId}`)
    });
    expect(revoke.statusCode).toBe(200);
    const read = (id: string) =>
      world.app.inject({
        url: '/api/v1/identity/roles-governance',
        headers: headers(id, `tenant/${tenantId}`)
      });
    expect((await read(tab)).statusCode).toBe(403);
    expect((await read(other)).statusCode).toBe(200);
    expect(await snapshots()).toEqual(retained);
  });

  it('retains ordinary Web use and enterprise grants while refusing role/header/cookie substitution', async () => {
    const cookie = await login();
    expect(
      (await world.app.inject({ url: '/api/self/v1/account-quotas', headers: { cookie } }))
        .statusCode
    ).toBe(200);
    expect(
      (await world.app.inject({ url: '/api/v1/account/devices', headers: { cookie } })).statusCode
    ).toBe(200);
    const denied = await world.app.inject({
      url: '/api/v1/identity/roles-governance',
      headers: { cookie, 'x-tlaic-client-app': 'admin' }
    });
    expect(denied.statusCode).toBe(403);
    expect(
      (await managed(cookie, cookie.replace(world.cookieName, `${world.cookieName}_management`)))
        .statusCode
    ).toBe(403);
    expect(await snapshots()).toEqual(retained);
  });

  it('lets the Web account authorize a local device with the same account and no management credential', async () => {
    const cookie = await login();
    const invitation = await world.app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/pairing/invitations',
      headers: { cookie },
      payload: { purpose: 'device-connect' }
    });
    expect(invitation.statusCode, invitation.body).toBe(200);
    const deviceKey = randomBytes(32).toString('base64url');
    const connected = await world.app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/pairing/consume',
      payload: {
        code: invitation.json().code,
        deviceKey,
        metadata: { ip: null, userAgent: 'isolated-local-device' }
      }
    });
    expect(connected.statusCode, connected.body).toBe(200);
    expect(connected.json().accountId).toBe(accountId);
    const devices = new DeviceTrustStore(postgresEngine(world.pool, { detached: true }));
    expect(await devices.resolveDevicePrincipal({ deviceKey })).toMatchObject({ accountId });
    const denied = await world.app.inject({
      url: '/api/v1/identity/roles-governance',
      headers: { authorization: `Bearer ${deviceKey}`, 'x-keeco-credential-audience': 'management' }
    });
    expect([401, 403]).toContain(denied.statusCode);
    await world.pool.query('UPDATE identity_login_devices SET blocked_at=now() WHERE id=$1', [
      connected.json().deviceId
    ]);
    expect(await devices.resolveDevicePrincipal({ deviceKey })).toBeNull();
    expect(await snapshots()).toEqual(retained);
  });

  it('checks optional password proof, same origin and an actually authorized management scope', async () => {
    const cookie = await login();
    expect((await issue(cookie, 'wrong')).statusCode).toBe(403);
    expect((await issue(cookie, password, otherTenant)).statusCode).toBe(403);
    expect((await issue(cookie, password, tenantId, 'https://foreign.invalid')).statusCode).toBe(
      403
    );
    const result = await issue(cookie);
    expect(result.statusCode, result.body).toBe(200);
    expect(JSON.stringify(result.json())).not.toContain('mgs_');
    const management = world.cookieOf(result, true);
    expect(management).toContain('=mgs_');
    expect((await managed(cookie, management)).statusCode).toBe(200);
    expect(
      (
        await managed(
          cookie,
          management,
          `/api/v1/identity/roles-governance?tenantId=${otherTenant}`
        )
      ).statusCode
    ).toBe(403);
    expect(
      (
        await world.app.inject({
          url: '/api/v1/me',
          headers: {
            cookie: management.replace(`${world.cookieName}_management`, world.cookieName)
          }
        })
      ).statusCode
    ).toBe(401);
    expect((await managed(await login(), management)).statusCode).toBe(403);
    expect(await snapshots()).toEqual(retained);
  });

  it('issues management proof from an already authenticated administrator without requiring another password', async () => {
    const cookie = await login();
    const issued = await world.app.inject({
      method: 'POST',
      url: '/api/v1/auth/management-session',
      headers: { cookie, origin: 'http://localhost' },
      payload: { tenantId }
    });
    expect(issued.statusCode, issued.body).toBe(200);
    const management = world.cookieOf(issued, true);
    expect((await managed(cookie, management)).statusCode).toBe(200);
    expect(
      (
        await world.app.inject({
          method: 'POST',
          url: '/api/v1/auth/management-session',
          headers: { cookie, origin: 'http://localhost' },
          payload: { tenantId: otherTenant }
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await world.app.inject({
          method: 'POST',
          url: '/api/v1/auth/management-session',
          headers: { origin: 'http://localhost' },
          payload: { tenantId }
        })
      ).statusCode
    ).toBe(401);
    expect(await snapshots()).toEqual(retained);
  });

  it('does not borrow a management cookie for ordinary use requests, even when both cookies coexist', async () => {
    const cookie = await login(),
      issued = await issue(cookie);
    const management = world.cookieOf(issued, true);
    const noSelector = await world.app.inject({
      url: '/api/v1/identity/roles-governance',
      headers: { cookie: `${cookie}; ${management}` }
    });
    expect(noSelector.statusCode).toBe(403);
    const me = await world.app.inject({
      url: '/api/v1/me',
      headers: { cookie: `${cookie}; ${management}` }
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().accountId).toBe(accountId);
    expect(me.json().tenantId).not.toBe(tenantId);
  });

  it('revokes management independently without ending use or modifying account/budget history', async () => {
    const cookie = await login(),
      issued = await issue(cookie);
    const management = world.cookieOf(issued, true);
    const revoked = await world.app.inject({
      method: 'DELETE',
      url: '/api/v1/auth/management-session',
      headers: { cookie: `${cookie}; ${management}`, origin: 'http://localhost' }
    });
    expect(revoked.statusCode).toBe(200);
    expect((await managed(cookie, management)).statusCode).toBe(403);
    expect((await world.app.inject({ url: '/api/v1/me', headers: { cookie } })).statusCode).toBe(
      200
    );
    expect(await snapshots()).toEqual(retained);
  });

  it('rechecks enterprise revocation and parent session logout instead of trusting issuance-time roles', async () => {
    const cookie = await login(),
      management = world.cookieOf(await issue(cookie), true);
    await world.pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
      [memberId]
    );
    try {
      expect((await managed(cookie, management)).statusCode).toBe(403);
    } finally {
      await world.pool.query(
        "UPDATE identity_account_memberships SET status='linked',left_at=NULL WHERE user_id=$1",
        [memberId]
      );
    }
    expect((await managed(cookie, management)).statusCode).toBe(403);
    const fresh = world.cookieOf(await issue(cookie), true);
    await world.app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie } });
    expect((await managed(cookie, fresh)).statusCode).toBe(403);
    expect(await snapshots()).toEqual(retained);
  });

  it('retains enterprise model use grants and personal authoring without a management credential', async () => {
    const cookie = await login();
    const management = world.cookieOf(await issue(cookie), true);
    const headers = {
      cookie: `${cookie}; ${management}`,
      'x-keeco-credential-audience': 'management'
    };
    const provider = await world.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers',
      headers,
      payload: {
        providerKey: 'enterprise-provider',
        name: 'Enterprise provider',
        baseUrl: 'https://example.invalid/v1'
      }
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const model = await world.app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers,
      payload: {
        providerId: provider.json().data.id,
        modelId: 'enterprise-model',
        upstreamModelId: 'enterprise-model',
        name: 'Enterprise model'
      }
    });
    expect(model.statusCode, model.body).toBe(201);
    const grant = await world.app.inject({
      method: 'POST',
      url: '/api/v1/model-grants',
      headers,
      payload: { modelCatalogId: model.json().data.id, scope: 'user', subjectId: memberId }
    });
    expect(grant.statusCode, grant.body).toBe(201);
    const available = () => world.app.inject({ url: '/api/self/v1/models', headers: { cookie } });
    expect((await available()).json().data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: model.json().data.id })])
    );
    // Use cannot turn membership or an existing model grant into catalog administration.
    const denied = await world.app.inject({
      method: 'POST',
      url: `/api/v1/models/update?id=${model.json().data.id}`,
      headers: { cookie },
      payload: { displayName: 'Denied' }
    });
    expect(denied.statusCode).toBe(403);
    const own = await world.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers?scope=own',
      headers: { cookie },
      payload: {
        providerKey: 'personal-provider',
        name: 'Personal provider',
        baseUrl: 'https://example.invalid/v1'
      }
    });
    expect(own.statusCode, own.body).toBe(201);
    await world.pool.query(
      "UPDATE identity_account_memberships SET status='left',left_at=now() WHERE user_id=$1",
      [memberId]
    );
    try {
      expect((await available()).json().data).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ id: model.json().data.id })])
      );
    } finally {
      await world.pool.query(
        "UPDATE identity_account_memberships SET status='linked',left_at=NULL WHERE user_id=$1",
        [memberId]
      );
    }
    expect(await snapshots()).toEqual(retained);
  });

  it('isolates simultaneous use and management requests', async () => {
    const cookie = await login(),
      management = world.cookieOf(await issue(cookie), true);
    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        index % 2
          ? managed(cookie, management)
          : world.app.inject({ url: '/api/v1/identity/roles-governance', headers: { cookie } })
      )
    );
    responses.forEach((response, index) =>
      expect(response.statusCode, response.body).toBe(index % 2 ? 200 : 403)
    );
  });

  it('rechecks live directory roles and rejects accounts without a management grant', async () => {
    const cookie = await login(),
      management = world.cookieOf(await issue(cookie), true);
    const assignments = (
      await world.pool.query('DELETE FROM identity_user_roles WHERE user_id=$1 RETURNING role_id', [
        memberId
      ])
    ).rows;
    await world.pool.query("UPDATE identity_users SET roles='[]' WHERE id=$1", [memberId]);
    try {
      expect((await managed(cookie, management)).statusCode).toBe(403);
      expect((await issue(cookie)).statusCode).toBe(403);
      expect((await world.app.inject({ url: '/api/v1/me', headers: { cookie } })).statusCode).toBe(
        200
      );
    } finally {
      await world.pool.query('UPDATE identity_users SET roles=\'["tenant_admin"]\' WHERE id=$1', [
        memberId
      ]);
      for (const row of assignments)
        await world.pool.query('INSERT INTO identity_user_roles(user_id,role_id) VALUES($1,$2)', [
          memberId,
          row.role_id
        ]);
    }
    expect((await managed(cookie, management)).statusCode).toBe(403);
  });

  it('refuses a blocked source login device and disabled unified account', async () => {
    const cookie = await login(),
      management = world.cookieOf(await issue(cookie), true);
    await world.pool.query("UPDATE identity_accounts SET status='disabled' WHERE id=$1", [
      accountId
    ]);
    try {
      expect((await managed(cookie, management)).statusCode).toBe(403);
    } finally {
      await world.pool.query("UPDATE identity_accounts SET status='active' WHERE id=$1", [
        accountId
      ]);
    }
    const devices = await world.pool.query(
      `UPDATE identity_login_devices SET blocked_at=now() WHERE id IN
      (SELECT device_id FROM identity_account_sessions WHERE account_id=$1) AND blocked_at IS NULL AND NOT is_primary RETURNING id`,
      [accountId]
    );
    expect(devices.rowCount).toBeGreaterThan(0);
    try {
      expect((await managed(cookie, management)).statusCode).toBe(403);
    } finally {
      await world.pool.query(
        'UPDATE identity_login_devices SET blocked_at=NULL WHERE id=ANY($1::text[])',
        [devices.rows.map((row) => row.id)]
      );
    }
    expect(await snapshots()).toEqual(retained);
  });

  it('refuses expired credentials and credential-version changes', async () => {
    const cookie = await login(),
      management = world.cookieOf(await issue(cookie), true);
    await world.pool.query(
      "UPDATE identity_management_sessions SET expires_at=now()-interval '1 second'"
    );
    expect((await managed(cookie, management)).statusCode).toBe(403);
    const next = world.cookieOf(await issue(cookie), true);
    // Simulate a current-session password change: source remains valid, but
    // a management proof must be re-established against the new credential.
    await world.pool.query(
      'UPDATE identity_account_credentials SET version=version+1 WHERE account_id=$1',
      [accountId]
    );
    await world.pool.query(
      'UPDATE identity_account_sessions SET credential_version=credential_version+1 WHERE account_id=$1',
      [accountId]
    );
    expect((await managed(cookie, next)).statusCode).toBe(403);
    expect((await world.app.inject({ url: '/api/v1/me', headers: { cookie } })).statusCode).toBe(
      200
    );
    expect(await snapshots()).toEqual(retained);
  });
  it('edits only the enterprise in the management scope and preserves identity and billing history', async () => {
    const cookie = await login();
    const management = world.cookieOf(
      await world.app.inject({
        method: 'POST',
        url: '/api/v1/auth/management-session',
        headers: { cookie, origin: 'http://localhost' },
        payload: { tenantId }
      }),
      true
    );
    const request = (
      payload: NonNullable<InjectOptions['payload']>,
      url = '/api/v1/org/profile',
      origin = 'http://localhost'
    ) =>
      world.app.inject({
        method: 'POST',
        url,
        headers: {
          cookie: `${cookie}; ${management}`,
          origin,
          'x-keeco-credential-audience': 'management'
        },
        payload
      });
    expect(
      (await world.app.inject({ url: '/api/v1/org/profile', headers: { cookie } })).statusCode
    ).toBe(403);
    expect((await request({ name: 'New name' })).statusCode).toBe(403);
    await world.pool.query(
      "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='system_admin' AND NOT deleted",
      [memberId]
    );
    try {
      const invalid = await request({ name: 'New name', tenantId: otherTenant });
      expect(invalid.statusCode, invalid.body).toBe(400);
      expect(
        (await request({ name: 'New name' }, `/api/v1/org/profile?tenantId=${otherTenant}`))
          .statusCode
      ).toBe(403);
      expect(
        (await request({ name: 'New name' }, undefined, 'https://foreign.invalid')).statusCode
      ).toBe(403);
      const empty = await request({ name: ' ' });
      expect(empty.statusCode, empty.body).toBe(400);
      const result = await request({ name: '通明湖中心-测试企业' });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toEqual({ id: tenantId, name: '通明湖中心-测试企业' });
      expect(
        (await world.pool.query('SELECT name FROM identity_tenants WHERE id=$1', [otherTenant]))
          .rows[0].name
      ).toBe('Second');
      expect(
        (
          await world.pool.query(
            "SELECT payload FROM identity_audit_log WHERE action='enterprise.profile.updated' AND tenant_id=$1",
            [tenantId]
          )
        ).rows[0].payload
      ).toEqual({ before: 'Enterprise', after: '通明湖中心-测试企业' });
      expect(await snapshots()).toEqual(retained);
    } finally {
      await world.pool.query(
        "DELETE FROM identity_user_roles WHERE user_id=$1 AND role_id IN (SELECT id FROM identity_roles WHERE code='system_admin')",
        [memberId]
      );
      await world.pool.query("UPDATE identity_tenants SET name='Enterprise' WHERE id=$1", [
        tenantId
      ]);
    }
  });
  it('limits failed management proofs without locking ordinary use', async () => {
    const cookie = await login();
    for (let attempt = 0; attempt < 5; attempt++)
      expect((await issue(cookie, 'wrong')).statusCode).toBe(403);
    const locked = await issue(cookie);
    expect(locked.statusCode).toBe(429);
    expect(locked.json().code).toBe('management_login_locked');
    expect((await world.app.inject({ url: '/api/v1/me', headers: { cookie } })).statusCode).toBe(
      200
    );
    expect(await snapshots()).toEqual(retained);
  });
});
