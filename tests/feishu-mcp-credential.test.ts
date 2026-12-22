import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import {
  EgressError,
  EgressService,
  readDisabledConnectionModules,
  setConnectionModuleAccess
} from '@keeco/connections';
import { credentialKey, InMemoryCredentialStore } from '@keeco/credentials';
import {
  feishuMcpModules,
  feishuMcpTools
} from '../packages/plugins/src/modules/feishu/provider/mcp-tools.js';
import { feishuProviderDefinition } from '../packages/plugins/src/modules/feishu/provider/provider.js';

const endpoint = 'https://mcp.feishu.cn/mcp';
const provider = feishuProviderDefinition();
const inject = provider.hooks.injectCredential!;
const user = { token: 'u-fixture', subject: 'ou_fixture', tenant: 'tenant', label: 'User' };
const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

it('keeps every MCP group off for old grants until that account explicitly enables it', async () => {
  const store = new InMemoryCredentialStore();
  const disabled = (id: string) =>
    readDisabledConnectionModules(
      store,
      'tenant',
      id,
      undefined,
      provider.hooks.defaultDisabledModules
    );
  const groups = new Set(
    feishuMcpTools.map((tool) => provider.hooks.permissionModule!(tool.id, 'feishu-mcp'))
  );
  expect(groups).toEqual(new Set(feishuMcpModules));
  await store.modifyRecord('tenant', credentialKey('connection-module-access', 'old'), () => ({
    disabledModules: []
  }));
  expect(await disabled('old')).toEqual(expect.arrayContaining([...groups]));
  await setConnectionModuleAccess(store, 'tenant', 'old', 'mcp-documents', true);
  expect(await disabled('old')).not.toContain('mcp-documents');
  expect(await disabled('old')).toEqual(expect.arrayContaining(['mcp-people', 'mcp-writing']));
  expect(await disabled('other')).toEqual(expect.arrayContaining([...groups]));
  await setConnectionModuleAccess(store, 'tenant', 'old', 'mcp-documents', false);
  expect(await disabled('old')).toContain('mcp-documents');
});

function request(url = endpoint, extra: Record<string, string> = {}) {
  return new Request(url, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-03-26',
      'mcp-session-id': 'session',
      'x-lark-mcp-allowed-tools': 'fetch-doc',
      ...extra
    },
    body
  });
}

it.each(['device-code', 'oauth-pkce'])(
  'injects only the verified %s user grant for a single MCP tool',
  async (authMethod) => {
    const credential = await provider.hooks.buildCredential!(
      {
        code: 0,
        token_type: 'Bearer',
        access_token: user.token,
        expires_in: 3600,
        refresh_token: 'fixture-refresh',
        refresh_token_expires_in: 7200,
        scope: 'docx:document:readonly offline_access'
      },
      {
        subject: user.subject,
        label: user.label,
        tenantKey: user.tenant,
        app: { clientId: 'cli_test', clientSecret: null },
        authMethod,
        signal: new AbortController().signal,
        expiresAt: null,
        grantedScopes: ['docx:document:readonly', 'offline_access']
      }
    );
    const original = request();
    const expected = Object.fromEntries(original.headers);
    const sent = inject(credential, original);
    expect(sent.url).toBe(endpoint);
    expect(sent.redirect).toBe('manual');
    expect(Object.fromEntries(sent.headers)).toEqual({ ...expected, 'x-lark-mcp-uat': user.token });
    expect(original.headers.has('x-lark-mcp-uat')).toBe(false);
    expect(await sent.text()).toBe(body);
  }
);

it('rejects destination changes, invalid methods, credential smuggling and widened tool lists', () => {
  for (const url of [
    endpoint + '?',
    endpoint + '?tool=other',
    endpoint + '#fragment',
    endpoint + '/',
    'https://mcp.feishu.cn/other',
    'http://mcp.feishu.cn/mcp',
    'https://mcp.feishu.cn:8443/mcp',
    'https://mcp.feishu.cn.example/mcp',
    'https://accounts.feishu.cn/oauth/v3/token',
    'https://open.feishu.cn/mcp'
  ])
    expect(() => inject(user, request(url))).toThrow(EgressError);
  for (const header of [
    'Authorization',
    'X-Lark-MCP-UAT',
    'X-Lark-MCP-TAT',
    'Cookie',
    'Host',
    'X-Api-Key'
  ])
    expect(() => inject(user, request(endpoint, { [header]: 'forged' }))).toThrow(EgressError);
  for (const tool of ['', '*', 'fetch-doc,search-doc', 'unknown']) {
    const input = request();
    if (tool) input.headers.set('X-Lark-MCP-Allowed-Tools', tool);
    else input.headers.delete('X-Lark-MCP-Allowed-Tools');
    expect(() => inject(user, input)).toThrow(EgressError);
  }
  const { headers } = request();
  expect(() => inject(user, new Request(endpoint, { headers }))).toThrow(EgressError);
  expect(() => inject(user, request(endpoint, { 'content-type': 'text/plain' }))).toThrow(
    EgressError
  );
});

it('rejects application, pending, ambiguous and malformed credentials without including secrets in errors', () => {
  for (const grant of [
    null,
    user.token,
    { token: user.token },
    { access_token: user.token },
    { ...user, subject: 'app:cli_fixture' },
    { ...user, tenant: '' },
    { ...user, identity: { kind: 'app', clientId: 'cli_fixture', tenantKey: user.tenant } },
    { ...user, accessToken: 'other' },
    { ...user, token: 'secret\r\nX-Lark-MCP-TAT: other' }
  ])
    expect(() => inject(grant, request())).toThrow(/^飞书请求与授权范围不符。$/);
});

it('preserves regular OpenAPI bearer injection and client authentication during device authorization', () => {
  const api = 'https://open.feishu.cn/open-apis/authen/v1/user_info';
  for (const grant of [
    user,
    { access_token: user.token },
    { accessToken: user.token },
    user.token
  ]) {
    const sent = inject(grant, new Request(api));
    expect(Object.fromEntries(sent.headers)).toEqual({ authorization: 'Bearer ' + user.token });
  }
  const device = new Request(provider.endpoints.deviceCode!, {
    method: 'POST',
    headers: { authorization: 'Basic fixture' }
  });
  expect(inject(null, device).headers.get('authorization')).toBe('Basic fixture');
});

it('uses the current grant after preparation and never follows redirects or records the secret', async () => {
  const ctx = new Context();
  try {
    const egress = new EgressService(ctx);
    let credential = user;
    const sent: Request[] = [];
    const gateway = egress.bind({
      tenantId: 'tenant',
      connectionId: 'connection',
      obligations: [],
      call: { runId: 'run', callId: 'call' },
      operation: {
        id: 'fetch-doc',
        title: '查看云文档',
        version: '1.0.0',
        effect: 'none',
        requiredScopes: ['docx:document:readonly'],
        credentialIdentities: ['user'],
        dataClasses: ['personal-read'],
        resourceType: 'feishu.document',
        inputSchema: {},
        timeoutMs: 5000
      },
      credential: { read: async () => credential },
      provider: {
        ...provider,
        transport: {
          async prepare(input) {
            expect(input.headers.has('x-lark-mcp-uat')).toBe(false);
            credential = { ...user, token: 'u-rotated' };
            return {
              async send(req) {
                sent.push(req);
                return Response.redirect('https://open.feishu.cn/other', 307);
              }
            };
          }
        }
      }
    });
    expect((await gateway(request())).status).toBe(307);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers.get('x-lark-mcp-uat')).toBe('u-rotated');
    expect(JSON.stringify(egress.auditLog())).not.toMatch(/u-fixture|u-rotated/);
    gateway.close?.();
    await expect(gateway(request())).rejects.toBeInstanceOf(EgressError);
    expect(sent).toHaveLength(1);
  } finally {
    await ctx.fiber.dispose();
  }
});
