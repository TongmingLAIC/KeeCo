import { Context } from '@keeco/cordis';
import {
  ConnectionInvocationService,
  ConnectorRegistry,
  EgressService,
  setConnectionModuleAccess,
  type ConnectionCoreStore,
  type ConnectionIndexRecord
} from '@keeco/connections';
import { credentialKey, InMemoryCredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { expect, it, onTestFinished } from 'vitest';
import { catalogByName } from '../packages/plugins/src/modules/feishu/provider/catalog.js';
import { localCatalog } from '../packages/plugins/src/modules/feishu/provider/local-catalog.js';
import { createFeishuMcpConnector } from '../packages/plugins/src/modules/feishu/provider/mcp.js';
import { feishuMcpTools } from '../packages/plugins/src/modules/feishu/provider/mcp-tools.js';
import { feishuProviderDefinition } from '../packages/plugins/src/modules/feishu/provider/provider.js';

const routes = {
  read: 'catalog-read',
  write: 'catalog-write',
  'high-risk-write': 'catalog-sensitive'
};
const cases = [
  ...feishuMcpTools.map((tool) => ({
    ...tool,
    route: tool.id,
    risk: tool.name === 'im.v1.message.create' ? 'high-risk-write' : tool.write ? 'write' : 'read',
    fixed: true,
    generated: undefined
  })),
  ...Array.from(catalogByName.values(), (tool) => ({
    ...tool,
    route: routes[tool.risk],
    module: tool.id,
    fixed: false,
    generated: localCatalog.has(tool.name) ? undefined : tool.operation
  }))
];

// Synthesize only the required fields of the generated HTTP contracts. Hand-written
// tools have business constraints beyond JSON Schema and their own receipt fixtures.
interface Shape {
  type?: string;
  const?: unknown;
  enum?: unknown[];
  minimum?: number;
  required?: string[];
  properties?: Record<string, Shape>;
  items?: Shape;
}
function sample(schema: Shape, field = 'specimen'): unknown {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  switch (schema.type) {
    case 'object':
      return Object.fromEntries(
        (schema.required ?? []).map((key) => [key, sample(schema.properties![key]!, key)])
      );
    case 'array':
      return [sample(schema.items!, field)];
    case 'boolean':
      return true;
    case 'string':
      return 'test_' + field;
    case 'integer':
    case 'number':
      return schema.minimum ?? 1;
    default:
      throw Error('Missing sample for ' + schema.type);
  }
}

// The fixed tools rely on the connection service for module and identity checks.
// Replace only the store, policy decision and wire transport, never the MCP handler.
async function account(
  tool: (typeof cases)[number],
  respond?: (req: Request) => Promise<Response>
) {
  const ctx = new Context();
  onTestFinished(() => ctx.fiber.dispose());
  const registry = new ConnectorRegistry();
  const credentials = new InMemoryCredentialStore();
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const connectionId = newEntityId();
  const row = {
    ...scope,
    connectionId,
    providerId: 'feishu',
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'oauth-pkce',
    grantedScopes: tool.scopes[0]!,
    enabledOperations: ['discover', tool.route],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z'
  } satisfies ConnectionIndexRecord;
  await credentials.modifyRecord(scope.tenantId, credentialKey('connection', connectionId), () => ({
    token: 'offline-token',
    subject: 'user',
    tenant: 'tenant',
    label: 'test'
  }));
  const requests: Request[] = [];
  const rpc: string[] = [];
  registry.provider({
    ...feishuProviderDefinition(),
    transport: {
      prepare: async () => ({
        async send(req) {
          requests.push(req);
          expect(req.redirect).toBe('manual');
          if (!tool.remote) {
            expect(req.headers.get('authorization')).toBe('Bearer offline-token');
            if (respond) return respond(req);
            return Response.json({
              code: 0,
              data: { message_id: 'receipt', access_token: 'secret' }
            });
          }
          expect(req.url).toBe('https://mcp.feishu.cn/mcp');
          expect(req.headers.get('x-lark-mcp-allowed-tools')).toBe(tool.name);
          expect(req.headers.get('x-lark-mcp-uat')).toBe('offline-token');
          const { id, method, params } = await req.json();
          rpc.push(method);
          const result = (value: unknown) => Response.json({ jsonrpc: '2.0', id, result: value });
          if (method === 'initialize')
            return result({
              protocolVersion: '2024-11-05',
              serverInfo: { name: 'offline', version: '1' },
              capabilities: { tools: {} }
            });
          if (method === 'notifications/initialized') return new Response(null, { status: 202 });
          if (method === 'tools/list')
            return result({
              tools: [
                { name: tool.name, inputSchema: { type: 'object', additionalProperties: false } }
              ]
            });
          expect(method).toBe('tools/call');
          expect(params).toEqual({ name: tool.name, arguments: {} });
          return result({ content: [{ type: 'text', text: 'receipt' }] });
        }
      })
    }
  });
  const connector = createFeishuMcpConnector();
  const offline = {
    prepare: async () => {
      throw Error('unexpected external transport');
    }
  };
  registry.connector({
    ...connector,
    publicCatalog: { ...connector.publicCatalog!, transport: offline },
    attachmentDownload: { ...connector.attachmentDownload!, transport: offline }
  });
  const service = new ConnectionInvocationService({
    registry,
    credentials,
    egress: new EgressService(ctx),
    hostFacts: {
      profile: 'desktop',
      platform: 'linux',
      arch: 'arm64',
      publicIngress: false,
      loopbackCallback: false,
      keystore: 'keychain',
      clis: {}
    },
    store: {
      connectionOf: async () => row,
      listConnections: async () => [row]
    } as unknown as ConnectionCoreStore,
    authorization: {
      authorize: async () => ({
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'test',
        expiresAt: null,
        obligations: []
      })
    }
  });
  const principal = {
    kind: 'account',
    accountId: newEntityId(),
    scope,
    proof: { kind: 'session', sessionId: newEntityId() }
  } as const;
  const invoke = async (operationId: string, input: unknown) =>
    (
      await service.invoke({
        scope,
        principal,
        connectionId,
        connectorId: connector.id,
        operationId,
        input,
        call: { runId: newEntityId(), callId: newEntityId(), idempotencyKey: newEntityId() },
        markEffectStarted() {}
      })
    ).output;
  return {
    row,
    requests,
    rpc,
    invoke,
    toggle: (enabled: boolean, module = tool.module) =>
      setConnectionModuleAccess(credentials, scope.tenantId, connectionId, module, enabled),
    operation: connector.operations.find((op) => op.id === tool.route)
  };
}

it.each(cases)('$risk $name enforces the user grant and exact dispatch route', async (tool) => {
  const { name, route, risk, generated, fixed, remote } = tool;
  const { row, requests, rpc, invoke, toggle, operation } = await account(tool);
  expect(operation).toMatchObject({
    credentialIdentities: ['user'],
    effect: risk === 'read' ? 'none' : 'external-unknown'
  });
  if (generated?.method === 'DELETE') expect(risk).toBe('high-risk-write');
  if (generated && risk === 'read') expect(['GET', 'POST']).toContain(generated.method);
  const payload = generated
    ? (sample(generated.inputSchema) as {
        path?: Record<string, unknown>;
        params?: Record<string, unknown>;
        data?: Record<string, unknown>;
      })
    : undefined;
  const args = payload ?? (remote ? {} : { unexpected: true });
  const input = { ...(fixed ? {} : { name }), arguments: args };
  const discover = () => invoke('discover', { name });
  const unavailable = {
    code: 'connector_invocation_failed',
    message: expect.stringContaining('未授权')
  };
  const denied = fixed
    ? { code: 'connection_scope' }
    : { code: 'connector_invocation_failed', message: expect.stringContaining('未获授权') };
  await expect(discover()).rejects.toMatchObject(unavailable);
  await toggle(true);
  row.authMethod = 'client-credentials';
  await expect(discover()).rejects.toMatchObject({ code: 'connection_forbidden' });
  await expect(invoke(route, input)).rejects.toMatchObject({ code: 'connection_forbidden' });
  row.authMethod = 'oauth-pkce';
  row.enabledOperations = ['discover'];
  await expect(discover()).rejects.toMatchObject(unavailable);
  await expect(invoke(route, input)).rejects.toMatchObject({ code: 'connection_scope' });
  if (!fixed) {
    row.enabledOperations = [route];
    await expect(invoke(route, input)).rejects.toMatchObject(denied);
  }
  row.enabledOperations = ['discover', route];
  if (name === 'mail.user_mailbox.draft.send') {
    await expect(discover()).rejects.toMatchObject(unavailable);
    row.enabledOperations.push(routes.read);
    await expect(invoke(route, input)).rejects.toMatchObject(denied);
    await toggle(true, catalogByName.get('mail.user_mailbox.draft.get')!.id);
  }
  const enabled = row.enabledOperations;
  expect(requests).toHaveLength(0);

  for (const grant of tool.scopes) {
    row.grantedScopes = grant;
    await expect(discover(), grant.join(' ')).resolves.toMatchObject({
      name,
      risk,
      capability: 'connector.feishu-mcp.' + route,
      inputSchema: { type: 'object' }
    });
    const before = requests.length;
    for (const scope of grant) {
      row.grantedScopes = grant.filter((s) => s !== scope);
      await expect(discover(), scope).rejects.toMatchObject(unavailable);
      await expect(invoke(route, input), scope).rejects.toMatchObject(denied);
    }
    expect(requests).toHaveLength(before);
  }
  row.grantedScopes = tool.scopes[0]!;
  // Let the host admit all three catalog operations so the nested tool must enforce its route.
  row.enabledOperations = ['discover', ...Object.values(routes)];
  const before = requests.length;
  for (const other of Object.values(routes)) {
    if (other !== route)
      await expect(invoke(other, { name, arguments: args })).rejects.toMatchObject({
        code: 'connector_invocation_failed',
        message: expect.stringContaining('未获授权')
      });
  }
  row.enabledOperations = enabled;
  await toggle(false);
  await expect(discover()).rejects.toMatchObject(unavailable);
  await expect(invoke(route, input)).rejects.toMatchObject(denied);
  expect(requests).toHaveLength(before);
  await toggle(true);
  if (remote) {
    expect(rpc).not.toContain('tools/call');
    await expect(invoke(route, input)).resolves.toMatchObject({ content: [{ text: 'receipt' }] });
    expect(rpc.filter((method) => method === 'tools/call')).toHaveLength(1);
  } else if (generated && payload) {
    await expect(
      invoke(route, { name, arguments: { ...payload, url: 'https://other.invalid' } })
    ).rejects.toMatchObject({ code: 'connector_invocation_failed' });
    expect(requests).toHaveLength(0);
    const output = await invoke(route, input);
    expect(output).toMatchObject({ structuredContent: { message_id: 'receipt' } });
    expect(JSON.stringify(output)).not.toContain('secret');
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    const url = new URL(request.url);
    expect(request.method).toBe(generated.method);
    expect(url.origin).toBe('https://open.feishu.cn');
    expect(url.pathname).toBe(
      generated.path.replace(/\{(\w+)\}/g, (_, key: string) =>
        encodeURIComponent(String(payload.path![key]))
      )
    );
    expect(Object.fromEntries(url.searchParams)).toEqual(
      Object.fromEntries(
        Object.entries(payload.params ?? {}).map(([key, value]) => [key, String(value)])
      )
    );
    expect(await request.text()).toBe(JSON.stringify(payload.data) ?? '');
  } else {
    await expect(invoke(route, input)).rejects.toMatchObject({
      code: 'connector_invocation_failed',
      message: expect.stringContaining('参数与飞书')
    });
    expect(requests).toHaveLength(0);
  }
});

it('FS-T144 blocks dispatch when draft read permission is revoked during the final preflight', async () => {
  const reader = catalogByName.get('mail.user_mailbox.draft.get')!;
  const sender = cases.find((tool) => tool.name === 'mail.user_mailbox.draft.send')!;
  const path = { user_mailbox_id: 'me', draft_id: 'd1' };
  let revoke = false;
  const f = await account(sender, async () => {
    if (revoke) await f.toggle(false, reader.id);
    return Response.json({
      code: 0,
      data: {
        draft: {
          id: path.draft_id,
          message: {
            head_from: { mail_address: 'owner@example.com' },
            to: [{ mail_address: 'qa@example.com' }],
            subject: '发版复核',
            body_plain_text: Buffer.from('请核对测试结果').toString('base64url')
          }
        }
      }
    });
  });
  f.row.enabledOperations.push(routes.read);
  await f.toggle(true);
  await f.toggle(true, reader.id);
  const draft = (await f.invoke(routes.read, { name: reader.name, arguments: { path } })) as {
    structuredContent: { review: unknown };
  };
  revoke = true;
  await expect(
    f.invoke(routes['high-risk-write'], {
      name: sender.name,
      arguments: { path, confirmed: draft.structuredContent.review }
    })
  ).rejects.toMatchObject({ code: 'connection_scope' });
  expect(f.requests.map((r) => r.method)).toEqual(['GET', 'GET']);
});
