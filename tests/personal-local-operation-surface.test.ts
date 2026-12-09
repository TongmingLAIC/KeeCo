import { isolatedHostKey } from './helpers/isolated-host-key.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('projects application capabilities from the real local entry without replacing the local owner', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-operation-surface-'));
  let runtime: PersonalLocalRuntime | undefined;
  try {
    const path = join(directory, 'local.yaml');
    await writeFile(
      path,
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  mode: local-default',
        '  localOrigin: http://127.0.0.1',
        '  cookieName: keeco_operation_surface_test',
        'personal:',
        `  dataRoot: ${join(directory, 'data')}`,
        'artifacts:',
        `  directory: ${join(directory, 'attachments')}`,
        ''
      ].join('\n')
    );
    runtime = await startPersonalLocal(await loadConfig(path), {
      hostKey: isolatedHostKey(),
      admissionRuns: true
    });
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-operation-test'
    });
    const headers = {
      host: '127.0.0.1',
      cookie: `keeco_operation_surface_test=${bootstrap.token}`
    };
    for (const url of ['/api/v1/me', '/api/center/v1/me']) {
      const response = await runtime.app.inject({ url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        productSurface: 'application',
        managementAvailable: true,
        roles: ['system_admin'],
        kind: 'local-owner',
        ownerId: bootstrap.owner.ownerId
      });
    }
    const again = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-operation-test'
    });
    expect(again.owner.ownerId).toBe(bootstrap.owner.ownerId);
    const endpoint = '/api/v1/auth/management-session';
    const scopes = await runtime.app.inject({ url: endpoint, headers });
    expect(scopes.statusCode).toBe(200);
    expect(scopes.json().scopes).toEqual([
      expect.objectContaining({ tenantId: bootstrap.owner.tenantId, roles: ['tenant_admin'] }),
      expect.objectContaining({ tenantId: '', roles: ['system_admin'] })
    ]);
    const tab = 'a'.repeat(32);
    const enter = await runtime.app.inject({
      method: 'POST',
      url: endpoint,
      headers: { ...headers, origin: 'http://127.0.0.1', 'x-keeco-management-tab': tab },
      payload: { tenantId: '' }
    });
    expect(enter.statusCode).toBe(200);
    const managementCookie = String(enter.headers['set-cookie']).split(';')[0];
    const managed = {
      ...headers,
      'x-keeco-management-tab': tab,
      cookie: headers.cookie + '; ' + managementCookie
    };
    const active = await runtime.app.inject({ url: endpoint, headers: managed });
    expect(active.json().active).toMatchObject({ tenantId: '', userId: bootstrap.owner.userId });
    const selfUsage = await runtime.app.inject({
      url: '/api/self/v1/usage/statistics?sections=totals,trend_basic,by_model',
      headers
    });
    expect(selfUsage.statusCode, selfUsage.body).toBe(200);
    expect(selfUsage.json()).toMatchObject({
      scope: 'self',
      tenantId: bootstrap.owner.tenantId,
      userId: bootstrap.owner.userId,
      totals: { requestCount: 0 },
      meta: { pendingDeliveryEvents: 0 }
    });
    const probe = '/api/v1/system/local-performance';
    const authorized = {
      ...managed,
      'x-keeco-credential-audience': 'management',
      'x-keeco-management-scope': 'platform'
    };
    expect((await runtime.app.inject({ url: probe, headers: authorized })).statusCode).toBe(200);
    const platformUsage = await runtime.app.inject({
      url: '/api/center/v1/usage/statistics?sections=totals,trend_basic,by_tenant',
      headers: authorized
    });
    expect(platformUsage.statusCode, platformUsage.body).toBe(200);
    expect(platformUsage.json()).toMatchObject({ scope: 'platform', totals: { requestCount: 0 } });
    expect(
      (await runtime.app.inject({ url: '/api/center/v1/usage/statistics', headers })).statusCode
    ).toBe(403);

    const tenantList = await runtime.app.inject({
      url: '/api/center/v1/tenants',
      headers: authorized
    });
    expect(tenantList.statusCode, tenantList.body).toBe(200);
    expect(tenantList.json().data).toEqual([]);
    const createTenant = await runtime.app.inject({
      method: 'POST',
      url: '/api/center/v1/tenants',
      headers: { ...authorized, origin: 'http://127.0.0.1' },
      payload: { name: 'Isolated workspace' }
    });
    expect(createTenant.statusCode, createTenant.body).toBe(201);
    const tenantId = createTenant.json().id;
    expect(tenantId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(
      (
        await runtime.app.inject({
          url: '/api/center/v1/tenants?id=' + tenantId,
          headers: authorized
        })
      ).json().data[0]
    ).toMatchObject({ id: tenantId, name: 'Isolated workspace', memberCount: 0 });
    const orgTab = 'b'.repeat(32);
    const orgEnter = await runtime.app.inject({
      method: 'POST',
      url: endpoint,
      headers: { ...headers, origin: 'http://127.0.0.1', 'x-keeco-management-tab': orgTab },
      payload: { tenantId }
    });
    expect(orgEnter.statusCode, orgEnter.body).toBe(200);
    const orgHeaders = {
      ...headers,
      origin: 'http://127.0.0.1',
      cookie: headers.cookie + '; ' + String(orgEnter.headers['set-cookie']).split(';')[0],
      'x-keeco-management-tab': orgTab,
      'x-keeco-credential-audience': 'management',
      'x-keeco-management-scope': 'tenant/' + tenantId
    };
    for (const url of [
      '/api/v1/users',
      '/api/v1/identity/members-governance',
      '/api/v1/quota',
      '/api/v1/quota/risks',
      '/api/v1/quota/reconciliation',
      '/api/v1/billing/cost-governance?' +
        new URLSearchParams({
          tenantId,
          from: '2026-11-01T00:00:00Z',
          to: '2026-12-01T00:00:00Z',
          interval: 'day'
        }),
      '/api/v1/billing/exchange-rates',
      '/api/v1/billing/provider-bills',
      '/api/v1/login-events',
      '/api/v1/ops/service-monitor'
    ]) {
      const response = await runtime.app.inject({ url, headers: orgHeaders });
      expect(response.statusCode, url + ': ' + response.body).toBe(200);
    }
    const instances = await runtime.app.inject({
      url: '/api/center/v1/ops/instances-runtime',
      headers: authorized
    });
    expect(instances.statusCode, instances.body).toBe(200);
    expect(instances.json()).toMatchObject({ instances: [], auditTrail: [] });
    const connection = await runtime.app.inject({ url: '/api/v1/account/connection', headers });
    expect(connection.statusCode, connection.body).toBe(200);
    const team = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: orgHeaders,
      payload: { name: 'Engineering', monthlyTokenLimit: 1234 }
    });
    expect(team.statusCode, team.body).toBe(201);
    expect(team.json()).toMatchObject({
      name: 'Engineering',
      monthlyTokenLimit: 1234,
      memberCount: 0
    });
    const teamId = team.json().id;
    const child = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/teams',
      headers: orgHeaders,
      payload: { name: 'Platform', parentTeamId: teamId }
    });
    expect(child.statusCode, child.body).toBe(201);
    expect(
      (
        await runtime.app.inject({
          method: 'POST',
          url: '/api/v1/teams/update',
          headers: orgHeaders,
          payload: { id: teamId, parentTeamId: child.json().id }
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await runtime.app.inject({
          method: 'POST',
          url: '/api/v1/teams/delete',
          headers: orgHeaders,
          payload: { id: teamId }
        })
      ).statusCode
    ).toBe(409);
    expect(
      (await runtime.app.inject({ url: '/api/v1/teams', headers: orgHeaders })).json().data
    ).toHaveLength(2);
    const enterpriseSettings = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/settings/enterprise-auth/update?provider=oidc',
      headers: orgHeaders,
      payload: { enabled: true, clientId: 'isolated-client', clientSecret: 'isolated-secret' }
    });
    expect(enterpriseSettings.statusCode, enterpriseSettings.body).toBe(200);
    expect(enterpriseSettings.json()).toMatchObject({
      tenantId,
      provider: 'oidc',
      hasClientSecret: true
    });
    const quotaUpdate = await runtime.app.inject({
      method: 'POST',
      url: '/api/center/v1/tenants/quota/update?id=' + tenantId,
      headers: { ...authorized, origin: 'http://127.0.0.1' },
      payload: { monthlyTokenLimit: 4567, reason: 'Isolated quota contract', acknowledged: true }
    });
    expect(quotaUpdate.statusCode, quotaUpdate.body).toBe(200);
    const monitorUrl = '/api/center/v1/ops/service-monitor';
    const monitor = await runtime.app.inject({ url: monitorUrl, headers: authorized });
    expect(monitor.statusCode, monitor.body).toBe(200);
    expect(monitor.json().services).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'sqlite',
          status: 'ok',
          meta: expect.objectContaining({ kind: 'database', version: expect.any(String) })
        }),
        expect.objectContaining({ id: 'api', status: 'ok' })
      ])
    );
    expect(monitor.json().services.some((item: { id: string }) => item.id === 'postgres')).toBe(
      false
    );
    const metrics = await runtime.app.inject({
      url: '/api/center/v1/ops/metrics-range?service=sqlite&seconds=60',
      headers: authorized
    });
    expect(metrics.statusCode, metrics.body).toBe(200);
    expect(metrics.json().series.dbsize[0][1]).toBeGreaterThan(0);
    expect((await runtime.app.inject({ url: monitorUrl, headers })).statusCode).toBe(403);
    const audit = await runtime.app.inject({
      url: '/api/center/v1/audit?action=enterprise.created',
      headers: authorized
    });
    expect(audit.statusCode, audit.body).toBe(200);
    expect(audit.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resourceId: tenantId, action: 'enterprise.created' })
      ])
    );
    expect((await runtime.app.inject({ url: '/api/center/v1/audit', headers })).statusCode).toBe(
      403
    );
    const writeHeaders = { ...authorized, origin: 'http://127.0.0.1' };
    const tag = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/tags',
      headers: writeHeaders,
      payload: { label: 'Isolated tag', type: 'model' }
    });
    expect(tag.statusCode, tag.body).toBe(201);
    const tagId = tag.json().id;
    const listedTags = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/tags/list',
      headers: writeHeaders
    });
    expect(listedTags.statusCode, listedTags.body).toBe(200);
    expect(listedTags.json().data).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: tagId, label: 'Isolated tag' })])
    );
    const renameTag = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/tags/update?id=' + tagId,
      headers: writeHeaders,
      payload: { label: 'Renamed tag' }
    });
    expect(renameTag.statusCode, renameTag.body).toBe(200);
    expect(renameTag.json().label).toBe('Renamed tag');
    expect(
      (
        await runtime.app.inject({
          method: 'POST',
          url: '/api/v1/tags',
          headers: { ...headers, origin: 'http://127.0.0.1' },
          payload: { label: 'Denied' }
        })
      ).statusCode
    ).toBe(403);
    const hostUrl = '/api/center/v1/settings/login-hosts';
    const host = await runtime.app.inject({
      method: 'POST',
      url: hostUrl,
      headers: writeHeaders,
      payload: {
        hostname: 'isolated.example',
        isDefault: true,
        displayName: 'Test host',
        smtpPassword: 'isolated-secret'
      }
    });
    expect(host.statusCode, host.body).toBe(201);
    expect(host.json()).toMatchObject({ isDefault: true, hasSmtpPassword: true });
    expect(host.body).not.toContain('isolated-secret');
    const hostId = host.json().id;
    const hostUpdate = await runtime.app.inject({
      method: 'POST',
      url: hostUrl + '/update?hostId=' + hostId,
      headers: writeHeaders,
      payload: { displayName: 'Changed', smtpPort: 2525 }
    });
    expect(hostUpdate.statusCode, hostUpdate.body).toBe(200);
    expect(hostUpdate.json()).toMatchObject({
      displayName: 'Changed',
      smtpPort: 2525,
      hasSmtpPassword: true
    });
    const oauthUrl = hostUrl + '/oauth/update?hostId=' + hostId + '&provider=feishu';
    const oauth = await runtime.app.inject({
      method: 'POST',
      url: oauthUrl,
      headers: writeHeaders,
      payload: { enabled: true, clientId: 'test-client', clientSecret: 'test-secret' }
    });
    expect(oauth.statusCode, oauth.body).toBe(200);
    expect(oauth.json()).toMatchObject({
      enabled: true,
      clientId: 'test-client',
      hasClientSecret: true
    });
    expect(oauth.body).not.toContain('test-secret');
    const deniedTenantList = await runtime.app.inject({ url: '/api/center/v1/tenants', headers });
    expect(deniedTenantList.statusCode).toBe(403);
    const models = await runtime.app.inject({ url: '/api/v1/model-grants', headers: authorized });
    expect(models.statusCode, models.body).toBe(200);
    expect((await runtime.app.inject({ url: '/api/v1/model-grants', headers })).statusCode).toBe(
      403
    );
    const provider = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/model-providers',
      headers: { ...authorized, origin: 'http://127.0.0.1' },
      payload: {
        providerKey: 'isolated',
        name: 'Isolated provider',
        baseUrl: 'https://example.invalid',
        apiKey: null
      }
    });
    expect(provider.statusCode, provider.body).toBe(201);
    const model = await runtime.app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: { ...authorized, origin: 'http://127.0.0.1' },
      payload: {
        providerId: provider.json().data.id,
        modelId: 'isolated-model',
        upstreamModelId: 'isolated-model',
        name: 'Isolated model'
      }
    });
    expect(model.statusCode, model.body).toBe(201);
    const modelId = model.json().data.id;
    const graph = {
      modelId,
      protocols: ['openai.chat'],
      edges: [
        { ingressProtocol: 'openai.chat', upstreamProtocol: 'openai.chat', strategy: 'native' }
      ]
    };
    const graphUrl = '/api/v1/models/protocol-route-graph';
    const savedGraph = await runtime.app.inject({
      method: 'POST',
      url: graphUrl + '/upsert?id=' + modelId,
      headers: { ...authorized, origin: 'http://127.0.0.1' },
      payload: graph
    });
    expect(savedGraph.statusCode, savedGraph.body).toBe(200);
    expect(
      (await runtime.app.inject({ url: graphUrl + '?id=' + modelId, headers: authorized })).json()
    ).toMatchObject({ ...graph, routing: { version: 1, maxAttempts: 1 } });
    const routingAudit = await runtime.app.inject({
      url: '/api/center/v1/audit?action=model.routing.update',
      headers: authorized
    });
    expect(routingAudit.statusCode, routingAudit.body).toBe(200);
    expect(routingAudit.json().data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'model.routing.update', resourceId: modelId })
      ])
    );

    expect(
      (
        await runtime.app.inject({
          url: probe,
          headers: { ...authorized, 'x-keeco-management-scope': 'tenant/another' }
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await runtime.app.inject({
          url: probe,
          headers: {
            ...authorized,
            cookie: `keeco_operation_surface_test=${again.token}; ${managementCookie}`
          }
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await runtime.app.inject({
          method: 'POST',
          url: endpoint,
          headers: { ...headers, origin: 'http://127.0.0.1' },
          payload: { tenantId: 'another' }
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await runtime.app.inject({
          method: 'POST',
          url: endpoint,
          headers,
          payload: { tenantId: '' }
        })
      ).statusCode
    ).toBe(403);
    expect(
      (await runtime.app.inject({ url: endpoint, headers: { host: '127.0.0.1' } })).statusCode
    ).toBe(401);
    expect(
      (
        await runtime.app.inject({
          method: 'DELETE',
          url: endpoint,
          headers: { ...managed, origin: 'http://127.0.0.1' }
        })
      ).statusCode
    ).toBe(200);
    expect((await runtime.app.inject({ url: probe, headers: authorized })).statusCode).toBe(403);
    const renewed = await runtime.app.inject({
      method: 'POST',
      url: endpoint,
      headers: { ...managed, origin: 'http://127.0.0.1' },
      payload: { tenantId: '' }
    });
    expect(renewed.statusCode).toBe(200);
    const renewedCookie = String(renewed.headers['set-cookie']).split(';')[0];
    await runtime.runtime.context.sqliteDatabase.query(
      "UPDATE local_management_sessions SET expires_at='2000-01-01T00:00:00.000Z'"
    );
    const expired = await runtime.app.inject({
      url: probe,
      headers: { ...authorized, cookie: headers.cookie + '; ' + renewedCookie }
    });
    expect(expired.statusCode).toBe(403);
    expect(expired.json()).toMatchObject({ error: { code: 'management_session_required' } });
    expect((await runtime.app.inject({ url: '/api/v1/me', headers })).statusCode).toBe(200);
  } finally {
    try {
      await runtime?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 90000);
