import { expect, it, vi } from 'vitest';
import { createFeishuCalendarConnector } from '../packages/plugins/src/modules/feishu/connection/adapter.js';
import {
  createFeishuApi,
  FEISHU_CALENDAR_SCOPES
} from '../packages/plugins/src/modules/feishu/connection/api.js';
import { refreshFeishuCredential } from '../packages/plugins/src/modules/feishu/provider/oauth.js';

const app = { clientId: 'cli_test', clientSecret: 'private-test-secret' };
const identity = { subject: 'ou_owner', tenant: 'org', label: 'User' };
const token = {
  code: 0,
  token_type: 'Bearer',
  access_token: 'new-access',
  refresh_token: 'new-refresh',
  expires_in: 60,
  refresh_token_expires_in: 3600,
  scope: FEISHU_CALENDAR_SCOPES.join(' ')
};
function fixture() {
  return {
    signal: new AbortController().signal,
    authMethod: 'device-code',
    connectionId: 'connection',
    providerAppId: 'app',
    app,
    credential: {
      ...identity,
      refreshToken: 'old-refresh',
      refreshExpiresAt: Date.now() + 60_000
    },
    grantedScopes: [...FEISHU_CALENDAR_SCOPES]
  };
}

it.each([
  [{ authMethod: 'secret-input' }, 'unavailable'],
  [{ providerAppId: null }, 'unavailable'],
  [{ grantedScopes: ['calendar:calendar:read'] }, 'expired']
] as const)(
  'requires a renewable user grant before using the app secret %j',
  async (patch, kind) => {
    const input = fixture();
    const fetch = Object.assign(
      vi.fn(async () => Response.json(token)),
      {
        boundOrigins: ['https://accounts.feishu.cn']
      }
    );
    expect(await refreshFeishuCredential({ ...input, ...patch, fetch })).toEqual({ kind });
    expect(fetch).not.toHaveBeenCalled();
  }
);

it('retains only effective scopes and the original identity after a user grant is narrowed', async () => {
  const input = fixture();
  const fetch = Object.assign(
    async () => Response.json({ ...token, scope: 'calendar:calendar:read offline_access' }),
    { boundOrigins: ['https://accounts.feishu.cn'] }
  );
  expect(await refreshFeishuCredential({ ...input, fetch })).toMatchObject({
    kind: 'refreshed',
    grantedScopes: ['calendar:calendar:read', 'offline_access'],
    credential: { ...identity, token: token.access_token, refreshToken: token.refresh_token }
  });
});

it('refuses a token that expires during the refresh request', async () => {
  const input = fixture();
  let time = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
  try {
    const fetch = Object.assign(
      async () => {
        time += 1000;
        return Response.json({ ...token, expires_in: 1 });
      },
      { boundOrigins: ['https://accounts.feishu.cn'] }
    );
    const result = await refreshFeishuCredential({ ...input, fetch });
    expect(result).toEqual({ kind: 'unavailable' });
  } finally {
    clock.mockRestore();
  }
});

it.each(['success', 'expansion', 'late'])(
  'limits calendar renewal to previously granted scopes (%s)',
  async (mode) => {
    let now = Date.now();
    const input = fixture();
    const sent: Request[] = [];
    const api = createFeishuApi(
      async (url, init) => {
        sent.push(new Request(url, init));
        if (sent.length === 1)
          return Response.json({
            ...token,
            scope: token.scope + (mode === 'expansion' ? ' task:task:write' : '')
          });
        if (mode === 'late') now += 60_000;
        return Response.json({
          code: 0,
          data: { open_id: identity.subject, tenant_key: identity.tenant, name: identity.label }
        });
      },
      () => now
    );
    const rotated = await createFeishuCalendarConnector(api).personalGrant.refresh({
      ...app,
      ...input.credential,
      scopes: [...input.grantedScopes, 'offline_access'],
      accessToken: 'old',
      expiresAt: now,
      tokenVersion: 'v3'
    });
    expect(sent[0]!.url).toBe('https://accounts.feishu.cn/oauth/v3/token');
    expect(new URLSearchParams(await sent[0]!.text()).get('scope')).toBe(token.scope);
    expect(rotated.kind).toBe(mode === 'success' ? 'refreshed' : 'expired');
  }
);
