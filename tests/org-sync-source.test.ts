import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretsBox } from '@keeco/secrets';
import { OrgSyncService, type OrgSnapshot } from '@keeco/identity';
import { orgSnapshotLoader } from '../apps/api/src/org-sync-source.js';

// Protocol fixtures project the same source rows as the real capture query.
// SQL/row-generation and final commit behavior are covered by isolated PG tests.
function sourcePool(
  query: (sql: string, values?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>
): Pool {
  return {
    query: async (sql: string, values?: unknown[]) => {
      const result = await query(sql, values);
      return {
        ...result,
        rows: result.rows.map((row) =>
          sql.includes('to_jsonb(e)')
            ? {
                enterprise: { enabled: true, ...row },
                tenant: { kind: 'organization', status: 'active', name: row.tenant_name ?? '' },
                enterprise_revision: '1',
                tenant_revision: '1',
                observed_at: new Date()
              }
            : {
                host: { id: 'protocol-host', feishu_enabled: true },
                oauth: { enabled: true, ...row },
                host_revision: '1',
                oauth_revision: '1'
              }
        )
      };
    }
  } as unknown as Pool;
}

afterEach(() => vi.unstubAllGlobals());
it('refuses unverified DingTalk before source, secret or network consumption', async () => {
  const query = vi.fn();
  const box = new SecretsBox({ masterKey: randomBytes(32).toString('base64') });
  const decrypt = vi.spyOn(box, 'decrypt');
  const request = vi.fn();
  vi.stubGlobal('fetch', request);
  await expect(
    orgSnapshotLoader(sourcePool(query), box)('tenant', 'dingtalk')
  ).rejects.toMatchObject({
    code: 'org_source_verification_unavailable',
    status: 503
  });
  expect(query).not.toHaveBeenCalled();
  expect(decrypt).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});
describe('Feishu directory adapter', () => {
  it.each(['department-name', 'user-name', 'email', 'parent', 'memberships'])(
    'rejects missing %s before saving a replacement preview',
    async (missing) => {
      const snapshot: OrgSnapshot = {
        externalOrgId: 'corp',
        departments: [{ id: 'dept', name: 'Team', parentId: null }],
        users: [
          { id: 'member', email: 'member@example.test', name: 'Member', departmentIds: ['dept'] }
        ]
      };
      if (missing === 'department-name') Reflect.deleteProperty(snapshot.departments[0]!, 'name');
      if (missing === 'user-name') Reflect.deleteProperty(snapshot.users[0]!, 'name');
      if (missing === 'email') snapshot.users[0]!.email = '';
      if (missing === 'parent') snapshot.departments[0]!.parentId = 'outside-snapshot';
      if (missing === 'memberships') Reflect.deleteProperty(snapshot.users[0]!, 'departmentIds');
      const query = vi.fn().mockResolvedValue({ rows: [{ kind: 'organization' }] });
      const sync = new OrgSyncService({ query } as unknown as Pool, async () => snapshot);
      await expect(
        sync.preview({
          tenantId: 'tenant',
          actorId: 'actor',
          provider: 'feishu',
          strategy: 'replace',
          targetTeamId: '',
          idempotencyKey: 'preview'
        })
      ).rejects.toMatchObject({ code: 'invalid_snapshot' });
      expect(query).toHaveBeenCalledTimes(1);
    }
  );
  it('uses the bound enterprise with the platform app and accepts an empty root user page', async () => {
    const box = new SecretsBox({ masterKey: randomBytes(32).toString('base64') });
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ corp_id: 'corp', client_id: '', client_secret_sealed: '' }]
      })
      .mockResolvedValueOnce({
        rows: [
          {
            client_id: 'app',
            client_secret_sealed: box.encrypt(
              'secret',
              new TextEncoder().encode('platform-oauth-secret')
            )
          }
        ]
      });
    const responses = [
      { code: 0, tenant_access_token: 'test-token' },
      { code: 0, data: { tenant: { tenant_key: 'corp' } } },
      {
        code: 0,
        data: {
          has_more: false,
          items: [{ open_department_id: 'dept', name: 'Engineering', parent_department_id: '0' }]
        }
      },
      { code: 0, data: { has_more: false } },
      {
        code: 0,
        data: {
          has_more: false,
          items: [{ open_id: 'external', name: 'Member', enterprise_email: 'member@example.test' }]
        }
      }
    ];
    const fetch = vi.fn(async () => Response.json(responses.shift()));
    vi.stubGlobal('fetch', fetch);
    const snapshot = await orgSnapshotLoader(sourcePool(query), box)(
      'tenant',
      'feishu',
      'LOGIN.EXAMPLE.TEST:443'
    );
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[1]).toEqual(['login.example.test', 'feishu']);
    expect(query.mock.calls[1]?.[0]).toContain('h.hostname=$1');
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(snapshot.users).toEqual([
      { id: 'external', email: 'member@example.test', name: 'Member', departmentIds: ['dept'] }
    ]);
    expect(snapshot.departments).toHaveLength(2);
  });
  it('does not inherit credentials without an enabled enterprise binding', async () => {
    const box = new SecretsBox({ masterKey: randomBytes(32).toString('base64') });
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      orgSnapshotLoader(sourcePool(query), box)('tenant', 'feishu')
    ).rejects.toMatchObject({ code: 'org_provider_unavailable' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects malformed pages instead of treating them as an empty replacement', async () => {
    const box = new SecretsBox({ masterKey: randomBytes(32).toString('base64') });
    const query = vi.fn().mockResolvedValue({
      rows: [
        {
          corp_id: 'corp',
          client_id: 'app',
          client_secret_sealed: box.encrypt(
            'secret',
            new TextEncoder().encode('enterprise-auth-secret')
          )
        }
      ]
    });
    const responses = [
      { code: 0, tenant_access_token: 'token' },
      { code: 0, data: { tenant: { tenant_key: 'corp' } } },
      { code: 0, data: {} }
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(responses.shift()))
    );
    await expect(
      orgSnapshotLoader(sourcePool(query), box)('tenant', 'feishu')
    ).rejects.toMatchObject({ code: 'invalid_snapshot' });
  });
});

describe.each(['enterprise', 'platform-host'] as const)('%s Feishu tenant binding', (source) => {
  function fixture(tenantResponse: () => Response | Promise<Response>) {
    const box = new SecretsBox({ masterKey: randomBytes(32).toString('base64') });
    const sealed = box.encrypt(
      'app-secret',
      new TextEncoder().encode(
        source === 'enterprise' ? 'enterprise-auth-secret' : 'platform-oauth-secret'
      )
    );
    const query = vi.fn().mockResolvedValueOnce({
      rows: [
        {
          corp_id: 'expected-tenant',
          client_id: source === 'enterprise' ? 'bound-app' : '',
          client_secret_sealed: source === 'enterprise' ? sealed : ''
        }
      ]
    });
    if (source === 'platform-host')
      query.mockResolvedValueOnce({
        rows: [{ client_id: 'bound-app', client_secret_sealed: sealed }]
      });
    const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.endsWith('/auth/v3/tenant_access_token/internal'))
        return Response.json({ code: 0, tenant_access_token: 'bound-token' });
      if (url.endsWith('/tenant/v2/tenant/query')) return tenantResponse();
      if (url.includes('/contact/v3/'))
        return Response.json({ code: 0, data: { has_more: false, items: [] } });
      throw new Error('Unexpected protocol URL');
    });
    vi.stubGlobal('fetch', fetch);
    return {
      query,
      fetch,
      load: () =>
        orgSnapshotLoader(sourcePool(query), box)(
          'local-tenant',
          'feishu',
          'LOGIN.EXAMPLE.TEST:443'
        )
    };
  }

  it('reads the selected token tenant before any directory request and preserves the configured source', async () => {
    const f = fixture(() =>
      Response.json({
        code: 0,
        data: { tenant: { tenant_key: 'expected-tenant', display_id: 'different-display-id' } }
      })
    );
    const result = await f.load();
    expect(result.externalOrgId).toBe('expected-tenant');
    expect(f.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/open-apis/auth/v3/tenant_access_token/internal',
      '/open-apis/tenant/v2/tenant/query',
      '/open-apis/contact/v3/departments/0/children',
      '/open-apis/contact/v3/users/find_by_department'
    ]);
    expect(JSON.parse(String(f.fetch.mock.calls[0]?.[1]?.body))).toEqual({
      app_id: 'bound-app',
      app_secret: 'app-secret'
    });
    for (const [, init] of f.fetch.mock.calls.slice(1)) {
      expect(init?.method).toBe('GET');
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer bound-token');
    }
    expect(f.query).toHaveBeenCalledTimes(source === 'enterprise' ? 1 : 2);
  });

  it('rejects a different token tenant before any directory request', async () => {
    const f = fixture(() =>
      Response.json({
        code: 0,
        data: { tenant: { tenant_key: 'other-private-tenant', display_id: 'expected-tenant' } }
      })
    );
    await expect(f.load()).rejects.toMatchObject({ code: 'org_tenant_mismatch', status: 503 });
    expect(f.fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/open-apis/auth/v3/tenant_access_token/internal',
      '/open-apis/tenant/v2/tenant/query'
    ]);
  });

  it.each([
    ['missing tenant', () => Response.json({ code: 0, data: {} })],
    ['empty tenant key', () => Response.json({ code: 0, data: { tenant: { tenant_key: '' } } })],
    [
      'non-string tenant key',
      () => Response.json({ code: 0, data: { tenant: { tenant_key: 1 } } })
    ],
    [
      'missing success code',
      () => Response.json({ data: { tenant: { tenant_key: 'expected-tenant' } } })
    ],
    ['scope refused', () => Response.json({ code: 99991672, msg: 'PRIVATE_REMOTE' })],
    ['HTTP refused', () => Response.json({ private: 'PRIVATE_REMOTE' }, { status: 403 })],
    ['invalid JSON', () => new Response('PRIVATE_REMOTE')],
    ['network failure', () => Promise.reject(new Error('PRIVATE_REMOTE'))]
  ] as const)(
    'rejects %s with a fixed actionable error and no directory request',
    async (_case, response) => {
      const f = fixture(response);
      await expect(f.load()).rejects.toMatchObject({
        code: 'org_tenant_unverified',
        status: 503,
        message:
          '无法核验飞书应用所属企业。请为实际使用的应用开通并发布“读取所属企业信息”权限（tenant:tenant:readonly），确认企业绑定后重试。'
      });
      expect(f.fetch).toHaveBeenCalledTimes(2);
      expect(f.fetch.mock.calls.some(([url]) => url.includes('/contact/v3/'))).toBe(false);
    }
  );
});

describe('Feishu credential selection remains bounded', () => {
  it.each(['client-id-only', 'secret-only'] as const)(
    'does not inherit platform credentials for %s',
    async (partial) => {
      const box = new SecretsBox({ masterKey: randomBytes(32).toString('base64') });
      const query = vi.fn().mockResolvedValue({
        rows: [
          {
            corp_id: 'corp',
            client_id: partial === 'client-id-only' ? 'app' : '',
            client_secret_sealed: partial === 'secret-only' ? 'sealed' : ''
          }
        ]
      });
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      await expect(
        orgSnapshotLoader(sourcePool(query), box)('tenant', 'feishu', 'login.example.test')
      ).rejects.toMatchObject({ code: 'org_provider_unavailable' });
      expect(query).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();
    }
  );
  it('does not use an unconfigured login host or another host default', async () => {
    const box = new SecretsBox({ masterKey: randomBytes(32).toString('base64') });
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [{ corp_id: 'corp', client_id: '', client_secret_sealed: '' }]
      })
      .mockResolvedValueOnce({ rows: [] });
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      orgSnapshotLoader(sourcePool(query), box)('tenant', 'feishu', 'missing.example.test')
    ).rejects.toMatchObject({ code: 'org_provider_unavailable' });
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[1]).toEqual(['missing.example.test', 'feishu']);
    expect(fetch).not.toHaveBeenCalled();
  });
});
