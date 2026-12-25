import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { ConnectionInvocationService, EgressService } from '@keeco/connections';
import { AuthorizationPortService } from '@keeco/identity';
import { Context } from '@keeco/cordis';
import { pluginAccountOperation, type FeishuWorkSettings } from '@keeco/contracts';
import { shippedDeclaration } from '@keeco/plugins/composition';
import {
  createFeishuDomainReaders,
  feishuMcpCatalog,
  feishuProviderDefinition
} from '@keeco/plugins/feishu';
import { createFeishuMcpConnector } from '../packages/plugins/src/modules/feishu/provider/mcp.js';
import { createFeishuWorkReader } from '../apps/api/src/personal/feishu-work-reader.js';

const actor = { tenantId: newEntityId(), userId: newEntityId(), ownerId: newEntityId() };
const owner = { ...actor, deviceId: newEntityId() };
const settings: FeishuWorkSettings = {
  installationId: newEntityId(),
  connectionId: newEntityId(),
  chatIds: ['oc_g'],
  mail: 'inbox',
  approvals: true,
  timezone: 'Asia/Shanghai',
  leadMinutes: 120,
  modelId: 'model',
  briefTime: '08:30',
  notify: false,
  purchase: {
    connectionId: newEntityId(),
    definitionCode: 'purchase',
    orderField: 'number',
    amountField: 'cost',
    spreadsheetToken: 'book',
    range: 'sheet!A2:D10'
  }
};
const now = new Date();
const signal = new AbortController().signal;
const options = { actor, signal, now, tracked: [], cursors: {}, revalidate: async () => {} };
const at = String(+now - 5000);
const node = { id: 't1', user_id: 'ou_me', open_id: 'ou_me', status: 'PENDING' };
const task = { task_id: node.id, instance_code: 'i1', title: '采购', topic: '1', status: '1' };
const chat = {
  chat_id: 'oc_g',
  message_id: 'om_msg',
  create_time: at,
  msg_type: 'text',
  body: { content: '{"text":"今天下单"}' }
};
const mail = {
  message_id: 'm1',
  message_state: 1,
  folder_id: 'INBOX',
  internal_date: at,
  body_plain_text: Buffer.from('报价到期').toString('base64url')
};
const scopes = [
  'im:chat:read',
  'im:message.group_msg:get_as_user',
  'im:message:readonly',
  'mail:user_mailbox.message:readonly',
  'mail:user_mailbox.message.subject:read',
  'mail:user_mailbox.message.body:read',
  'mail:user_mailbox.message.address:read',
  'approval:task:read',
  'approval:instance:read',
  'approval:approval:readonly',
  'sheets:spreadsheet:readonly',
  'tenant:tenant:readonly'
];

function fixture() {
  const appId = newEntityId();
  const app = {
    tenantId: actor.tenantId,
    appId,
    providerId: 'feishu',
    appType: 'personal',
    clientType: 'confidential',
    secretRef: 'provider-app/' + appId,
    owner: { kind: 'local-owner', id: actor.ownerId },
    clientId: 'cli_test',
    status: 'active'
  };
  const user = {
    ...actor,
    connectionId: settings.connectionId,
    externalAccountId: newEntityId(),
    providerAppId: app.appId,
    providerId: 'feishu',
    authMethod: 'oauth-pkce',
    status: 'active',
    expiresAt: new Date(+now + 3600000).toISOString(),
    grantedScopes: scopes,
    credentialRevision: 1,
    enabledOperations: []
  };
  const org = {
    ...user,
    connectionId: settings.purchase!.connectionId,
    externalAccountId: newEntityId(),
    authMethod: 'client-credentials'
  };
  const account = (id: string) => ({
    id,
    providerAppId: app.appId,
    providerId: 'feishu',
    tenantKey: 'tenant',
    subject: id === user.externalAccountId ? 'ou_me' : 'app:cli_test'
  });
  const identity = { kind: 'app', clientId: app.clientId, tenantKey: 'tenant' };

  const paths: string[] = [];
  const replies: unknown[] = [];
  const ctx = new Context();
  const authorization = new AuthorizationPortService(ctx, { hostAuthority: 'device' });
  authorization.evaluator('feishu.mcp', {
    authority: 'device',
    async evaluate() {
      return {
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'test',
        expiresAt: null,
        obligations: [{ kind: 'audit' }]
      };
    }
  });
  const provider = {
    ...feishuProviderDefinition(),
    transport: {
      prepare: async () => ({
        send: async (request: Request) => {
          expect(request.method).toBe('GET');
          paths.push(new URL(request.url).pathname);
          return Response.json({ code: 0, data: replies.shift() });
        }
      })
    }
  };
  const declaration = shippedDeclaration('feishu');
  const connector = createFeishuMcpConnector(undefined, declaration);
  const mcp = {
    ...connector,
    jobOperations: declaration.capabilities.flatMap((cap) => {
      const account = pluginAccountOperation(cap);
      return account?.job && account.connectorId === connector.id ? [account.operationId] : [];
    })
  };
  const domains = createFeishuDomainReaders({
    identity: 'app',
    dataClasses: ['enterprise-read']
  }).map((d) => ({ ...d, id: d.id + '-enterprise', applicationOnly: true }));
  const registry = {
    providerOf: () => provider,
    connectorOf: (id: string) => [mcp, ...domains].find((c) => c.id === id),
    providerSignal: () => null,
    connectorSignal: () => null
  };
  const enabledModules = [
    'mcp-mail',
    'mcp-chats',
    'mcp-messages',
    ...feishuMcpCatalog
      .filter((m) => ['approval.tasks.query', 'approval.instances.get'].includes(m.name))
      .map((m) => m.id)
  ];
  const credentials = {
    readRecord: async (_: string, key: string) =>
      key.startsWith('connection/')
        ? {
            tenant: 'tenant',
            subject: key.endsWith(user.connectionId) ? 'ou_me' : 'app:cli_test',
            identity: key.endsWith(org.connectionId) ? identity : undefined,
            token: 'test'
          }
        : { enabledModules, disabledModules: [] }
  };
  const store = {
    appOf: async () => app,
    listConnections: async () => [user, org],
    connectionOf: async (id: string) => (id === user.connectionId ? user : org),
    externalAccountOf: async (id: string) => account(id)
  };
  const refresh = {
    refresh: async ({ connectionId }: { connectionId: string }) => {
      const row = await store.connectionOf(connectionId);
      row.expiresAt = new Date(Date.now() + 3600000).toISOString();
      row.credentialRevision++;
      return {};
    }
  };
  const invocation = new ConnectionInvocationService({
    store,
    registry,
    authorization,
    credentials,
    refresh,
    egress: new EgressService(ctx),
    hostFacts: {}
  } as unknown as ConstructorParameters<typeof ConnectionInvocationService>[0]);
  const connections = { invocation, registry, management: { authorizeConnection: async () => {} } };
  const host = {
    app: { addHook() {} },
    runtime: { context: { authorization, connections } },
    credentialStore: credentials,
    connectionCoreStore: store,
    owners: { current: async () => owner },
    feishuPlugin: {
      resolve: async () => ({ installationId: settings.installationId }),
      assert: async () => {}
    },
    localExecutionPrincipal: async () => ({
      localOwnerAuthentication: { ...owner, kind: 'local-owner' }
    })
  };
  const reader = createFeishuWorkReader(
    host as unknown as Parameters<typeof createFeishuWorkReader>[0]
  );
  return { reader, replies, paths, app, user, org, identity, enabledModules };
}

const todo = { tasks: [task], has_more: false };
const detail = { instance_code: 'i1', definition_name: '采购', status: 'PENDING', tasks: [node] };
const instance = {
  instance_code: 'i1',
  approval_code: 'purchase',
  approval_name: '采购',
  status: 'PENDING',
  task_list: [node],
  form: '[{"id":"number","value":"PO1"}]'
};
it('reads Feishu through the fixed user and app operations, then rechecks removed evidence and task ownership', async () => {
  const { reader, replies, paths, user } = fixture();
  replies.push({ items: [{ chat_id: 'oc_g', name: '采购群' }], has_more: false });
  expect(await reader.searchChats(settings, actor, '采购', signal)).toEqual([
    { id: 'oc_g', name: '采购群' }
  ]);
  replies.push(
    { items: [chat], has_more: false },
    { items: ['m1'], has_more: false },
    { message: mail },
    todo,
    detail,
    todo,
    instance,
    {
      spreadsheetToken: 'book',
      revision: 1,
      valueRange: {
        range: 'sheet!A2:D10',
        majorDimension: 'ROWS',
        values: [['PO1', 120000, 'CNY', '含税可用未扣本单']]
      }
    }
  );
  const first = await reader.read(settings, options);
  expect(first.coverage.map((c) => c.gaps)).toEqual([[], [], [], []]);
  expect(first.records).toMatchObject([
    { text: '今天下单' },
    { text: '报价到期' },
    { mine: true, form: instance.form, budget: [['PO1', '120000', 'CNY', '含税可用未扣本单']] }
  ]);
  expect(paths.at(-1)).toBe('/open-apis/sheets/v2/spreadsheets/book/values/sheet!A2%3AD10');
  await reader.verify(settings, actor, signal, first.cursors);
  paths.length = 0;
  replies.push(
    { items: [], has_more: false },
    { items: [{ ...chat, deleted: true }] },
    { items: ['m2'], has_more: false },
    { message: { ...mail, message_id: 'm2', internal_date: undefined } },
    { message: mail },
    { tasks: [], has_more: false },
    { ...detail, tasks: [{ ...node, status: 'TRANSFERRED' }] }
  );
  const second = await reader.read(settings, {
    ...options,
    now: new Date(+now + 200000),
    tracked: first.records,
    cursors: first.cursors
  });
  expect(second.records).toMatchObject([
    { deleted: true, text: '' },
    { id: 'm1' },
    { mine: false, status: 'TRANSFERRED' }
  ]);
  expect(second.coverage[1]?.complete).toBe(false);
  expect(paths.at(-1)).toBe('/open-apis/approval/v4/instances/detail');
  user.status = 'revoked';
  await expect(reader.verify(settings, actor, signal, first.cursors)).rejects.toThrow();
});

it('blocks another tenant and refuses to use an enterprise app outside the local owner', async () => {
  const { reader, replies, paths, app, identity } = fixture();
  identity.tenantKey = 'other';
  replies.push(todo, detail, todo);
  const read = await reader.read({ ...settings, chatIds: [], mail: 'off' }, options);
  expect(read.records[0]).toMatchObject({ mine: true });
  expect(read.records[0]).not.toHaveProperty('form');
  expect(read.coverage.at(-1)?.complete).toBe(false);
  expect(paths.at(-1)).toBe('/open-apis/approval/v4/tasks');
  identity.tenantKey = 'tenant';
  app.appType = 'enterprise';
  await expect(reader.verify(settings, actor, signal)).rejects.toThrow();
});

it('lets governed calls refresh both identities, limits an idle probe to the selected range and detects a disabled module', async () => {
  const { reader, user, org, paths, replies, enabledModules } = fixture();
  user.expiresAt = org.expiresAt = new Date(+now - 1000).toISOString();
  replies.push(
    { items: [], has_more: false },
    { items: [], has_more: false },
    { tasks: [], has_more: false },
    {
      spreadsheetToken: 'book',
      revision: 2,
      valueRange: { range: 'sheet!A2:D10', majorDimension: 'ROWS', values: [] }
    }
  );
  await expect(reader.verify(settings, actor, signal)).rejects.toThrow();
  expect(paths).toHaveLength(0);
  const result = await reader.read(settings, options);
  expect([user.credentialRevision, org.credentialRevision]).toEqual([2, 2]);
  expect(paths).toEqual([
    '/open-apis/im/v1/messages',
    '/open-apis/mail/v1/user_mailboxes/me/messages',
    '/open-apis/approval/v4/tasks',
    '/open-apis/sheets/v2/spreadsheets/book/values/sheet!A2%3AD10'
  ]);
  expect(result.records).toEqual([]);
  await reader.verify(settings, actor, signal, result.cursors);
  enabledModules.splice(enabledModules.indexOf('mcp-mail'), 1);
  await expect(reader.verify(settings, actor, signal, result.cursors)).rejects.toThrow();
});

it('keeps a partial chat window frozen and never reopens read mail in unread-only mode', async () => {
  const { reader, replies, paths } = fixture();
  const selection = { ...settings, mail: 'unread' as const, approvals: false, purchase: undefined };
  replies.push(
    ...['1', '2', '3'].map((page_token) => ({ items: [chat], has_more: true, page_token })),
    { items: ['m1'], has_more: false },
    { message: mail }
  );
  const first = await reader.read(selection, options);
  expect(first.records).toHaveLength(2);
  expect(first.coverage[0]?.complete).toBe(false);
  expect(first.cursors['oc_g.page']).toBe('3');
  expect(first.cursors.oc_g).toBeUndefined();
  paths.length = 0;
  replies.push(
    {
      items: [{ ...chat, message_id: 'om_2', create_time: String(+now - 86399000) }],
      has_more: false
    },
    { items: [], has_more: false }
  );
  const second = await reader.read(selection, {
    ...options,
    now: new Date(+now + 180000),
    cursors: first.cursors,
    tracked: [first.records[1]!]
  });
  expect(second.cursors.oc_g).toBe(String(Math.floor(+now / 1000)));
  expect(second.records).toMatchObject([{ id: 'om_2' }]);
  expect(second.coverage[1]?.complete).toBe(false);
  expect(paths).toEqual([
    '/open-apis/im/v1/messages',
    '/open-apis/mail/v1/user_mailboxes/me/messages'
  ]);
});
