import { channelCredentialKey, channelGrantFromPayload } from '@keeco/channels';
import {
  CONNECTION_RESOURCE_TYPE,
  bindPublicCatalogFetch,
  parseLegacyConnectionRecord,
  readDisabledConnectionModules,
  runWithAuthorizedFetch,
  setConnectionModuleAccess
} from '@keeco/connections';
import type {
  FeishuConsentBinding,
  FeishuPermissionFeature,
  FeishuPermissionIdentity,
  FeishuPermissionReport,
  Principal
} from '@keeco/contracts';
import { feishuModuleOperations, pluginPublicActions } from '@keeco/contracts';
import { credentialKey } from '@keeco/credentials';

import { newEntityId } from '@keeco/ids';
import { shippedDeclaration } from '../../../composition/host-bundle.js';
import {
  availableFeishuMcpCatalog,
  feishuCatalogSyncOf,
  feishuMcpAutoModule,
  feishuCredential,
  feishuMcpModules,
  readFeishuGrantedScopes
} from '../capabilities/collaboration.integration.js';
import { feishuTenantToken } from '../capabilities/collaboration.channels.js';
import { registerFeishuPersonalAppRoute } from '../capabilities/collaboration.registration.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { PluginUnavailableError } from '../../../libraries/unavailable.js';
import type { CollaborationPermissions as Options } from '../../../composition/slots/collaboration.bridge.js';
type Owner = Extract<Principal, { kind: 'account' | 'local-owner' }>;
type Source = FeishuPermissionIdentity & {
  active: boolean;
  scopes: readonly string[];
  configured?: 'channel' | 'directory';
  binding?: FeishuConsentBinding;
  enabledOperations?: readonly string[];
  externalAccountId?: string;
  subject?: string;
  requiresConsent?: boolean;
  revision?: number;
};
const unavailable = () => new PluginUnavailableError('飞书');
const validUntil = (expiresAt: string | null) => !!expiresAt && Date.parse(expiresAt) > Date.now();
const scopeQuery = z.strictObject({
  view: z.literal('account').optional(),
  identity: z.union([z.uuidv7(), z.literal('directory')]).optional(),
  tenantId: z.string().optional()
});
const syncCommand = z.strictObject({
  connectionId: z.uuidv7(),
  appId: z.uuidv7(),
  tenantId: z.string().optional(),
  afterConsent: z.boolean().optional()
});
function disabledModules(o: Options, tenantId: string, connectionId: string) {
  const hooks = o.connections.registry.providerOf('feishu')?.hooks;
  return readDisabledConnectionModules(
    o.credentials,
    tenantId,
    connectionId,
    undefined,
    hooks?.defaultDisabledModules,
    hooks?.defaultModuleParent
  );
}

async function accountCatalog(
  o: Options,
  principal: Owner,
  account: Source,
  disabled: string[],
  verify: () => Promise<void>
) {
  const { registry } = o.connections;
  const connector = registry.connectorOf('feishu-mcp');
  const provider = registry.providerOf('feishu');
  const signal = registry.connectorSignal('feishu-mcp');
  if (!connector?.includeGrant || !account.binding || !account.active || !provider || !signal)
    return {};
  const sync = feishuCatalogSyncOf(connector);
  const enabledOperations = account.enabledOperations ?? [];
  const available = { mcpCatalog: availableFeishuMcpCatalog(enabledOperations) };
  if (
    !sync ||
    !connector.publicCatalog ||
    !provider.hooks.defaultDisabledModules?.includes(feishuMcpAutoModule)
  )
    return available;
  if (disabled.includes(feishuMcpAutoModule)) return { ...available, mcpAuto: false };
  const tenantId = principal.scope.tenantId;
  const fetch = bindPublicCatalogFetch(o.egress, connector.publicCatalog, {
    tenantId,
    connectionId: account.id,
    provider,
    signal,
    call: { runId: null, callId: newEntityId() },
    validate: async () => {
      await verify();
      const connection = await o.core.connectionOf(account.id);
      if (
        !connection ||
        connection.status !== 'active' ||
        connection.tenantId !== tenantId ||
        connection.externalAccountId !== account.externalAccountId ||
        connection.providerAppId !== account.binding?.appId ||
        connection.credentialRevision !== account.revision ||
        (await disabledModules(o, tenantId, account.id)).includes(feishuMcpAutoModule)
      )
        throw unavailable();
      await verify();
    }
  });
  const { catalog, status } = await runWithAuthorizedFetch(fetch, () => sync(fetch, signal));
  return {
    mcpCatalog: availableFeishuMcpCatalog(enabledOperations, catalog),
    mcpAuto: true,
    mcpCatalogStatus: status
  };
}

const moduleChange = z.strictObject({
  connectionId: z.uuidv7(),
  module: z
    .string()
    .refine(
      (id) =>
        Object.hasOwn(feishuModuleOperations, id) ||
        feishuMcpModules.includes(id) ||
        id === feishuMcpAutoModule ||
        /^mcp-catalog-[a-f0-9]{32}$/.test(id)
    ),
  enabled: z.boolean()
});

// The installation capture pins the shipped Feishu release. Only a published
// action with a live connector may request account consent for that connector.
function publishedConnectorActions() {
  const declaration = shippedDeclaration('feishu');
  const capabilities = new Map(declaration.capabilities.map((cap) => [cap.id, cap]));
  const actions = new Map<string, { id: string; title: string }>();
  for (const action of pluginPublicActions(declaration.capabilities, declaration.publicActions)) {
    for (const id of [action.id, ...(action.implementations ?? [])]) {
      const cap = capabilities.get(id);
      if (cap?.kind === 'connector') actions.set(cap.connector + '/' + cap.operation, action);
    }
  }
  return actions;
}

function features(
  options: Options,
  actions: ReturnType<typeof publishedConnectorActions>
): FeishuPermissionFeature[] {
  const result = new Map<string, FeishuPermissionFeature>();
  for (const connector of options.connections.registry.connectorsOfProvider('feishu')) {
    for (const op of connector.operations) {
      const id = connector.id + '/' + op.id;
      const action = actions.get(id);
      if (!action || !op.credentialIdentities?.length) continue;
      result.set(id, {
        id,
        title: action.title,
        userAuthorization: op.credentialIdentities?.includes('user') === true,
        appAuthorization: op.credentialIdentities?.includes('app') === true,
        requiredScopes: op.requiredScopes,
        ...(op.requiredScopeAlternatives
          ? { requiredScopeAlternatives: op.requiredScopeAlternatives }
          : {})
      });
    }
  }
  const application = (id: string, title: string, alternatives: string[][]) =>
    result.set(id, {
      id,
      title,
      userAuthorization: false,
      appAuthorization: true,
      requiredScopes: [],
      requiredScopeAlternatives: alternatives
    });
  if (options.channel) {
    application('channel/receive-p2p', '接收用户发给机器人的单聊消息', [
      ['im:message.p2p_msg:readonly'],
      ['im:message.p2p_msg']
    ]);
    application('channel/receive-group-mention', '接收群聊中用户 @ 机器人的消息', [
      ['im:message.group_at_msg:readonly'],
      ['im:message.group_at_msg'],
      ['im:message.group_at_msg.include_bot:readonly'],
      ['im:message.group_msg:readonly'],
      ['im:message.group_msg'],
      ['im:message.group_msg.include_bot:read']
    ]);
    application('channel/send-message', '以机器人身份发送消息', [
      ['im:message:send_as_bot'],
      ['im:message'],
      ['im:message:send']
    ]);
  }
  if (options.directory) {
    const broad = [
      'contact:contact:readonly_as_app',
      'contact:contact:readonly',
      'contact:contact:access_as_app'
    ];
    application('directory/tenant', '核验通讯录所属企业', [['tenant:tenant:readonly']]);
    application('directory/departments', '读取部门层级和名称', [
      ['contact:department.organize:readonly', 'contact:department.base:readonly'],
      ...broad.map((scope) => [scope])
    ]);
    application('directory/members', '读取部门成员姓名和邮箱', [
      [
        'contact:contact.base:readonly',
        'contact:user.base:readonly',
        'contact:user.email:readonly'
      ],
      [
        'contact:department.organize:readonly',
        'contact:user.base:readonly',
        'contact:user.email:readonly'
      ],
      ...broad.map((scope) => [scope])
    ]);
  }
  return [...result.values()];
}

async function readSources(
  o: Options,
  principal: Owner,
  installationId: string,
  hostname: string,
  includeApplications: boolean
) {
  const { tenantId, userId } = principal.scope;
  const { auth, management, registry } = o.connections;
  const provider = registry.providerOf('feishu');
  if (!auth || !management || !provider) throw unavailable();
  await management.authorizeAppList(principal);
  const apps = new Map(
    (await auth.listAppsFor(principal))
      .filter((app) => app.providerId === 'feishu' && app.status === 'active')
      .map((app) => [app.appId, app])
  );
  const rows = await o.core.listConnections(tenantId, userId, { providerId: 'feishu' });
  const sources: Source[] = [];
  for (const row of rows) {
    const app = row.providerAppId && apps.get(row.providerAppId);
    if (
      !app ||
      !row.externalAccountId ||
      row.status === 'revoked' ||
      row.status === 'revoke_pending' ||
      !provider.hooks.credentialSourceAllowed?.(row)
    )
      continue;
    const kind = provider.hooks.credentialIdentityKind?.(row);
    if (!kind || (!includeApplications && kind === 'app')) continue;
    const external = await o.core.externalAccountOf(row.externalAccountId);
    if (
      !external?.tenantKey ||
      !external.subject ||
      external.providerId !== 'feishu' ||
      external.providerAppId !== app.appId ||
      (kind === 'app'
        ? external.subject !== 'app:' + app.clientId ||
          !row.grantedScopes.includes('tenant:tenant:readonly')
        : external.subject.startsWith('app:'))
    )
      continue;
    const authMethod = row.authMethod;
    if (
      authMethod !== 'client-credentials' &&
      authMethod !== 'oauth-pkce' &&
      authMethod !== 'device-code'
    )
      continue;
    sources.push({
      binding: {
        connectionId: row.connectionId,
        appId: app.appId,
        authMethod,
        grantedScopes: row.grantedScopes
      },
      enabledOperations: row.enabledOperations,
      revision: row.credentialRevision,
      externalAccountId: row.externalAccountId,
      subject: external.subject,
      requiresConsent: row.status === 'reauth_required',
      id: row.connectionId,
      clientId: app.clientId,
      tenantKey: external.tenantKey,
      label: row.displayLabel || external.label,
      kind,
      active: row.status === 'active' && validUntil(row.expiresAt),
      scopes: row.grantedScopes
    });
  }
  // Existing calendar accounts predate the connection index. Only owner-bound OAuth
  // credentials carry a verified Feishu subject, tenant and returned scope list.
  for (const view of await o.connections.service.listServices(tenantId, userId)) {
    const owned =
      principal.kind === 'account'
        ? view.ownerAccountId === principal.accountId
        : view.ownerId === principal.ownerId;
    if (
      !owned ||
      view.connectorId !== 'feishu-calendar' ||
      view.status === 'revoked' ||
      view.authorizationMethod !== 'oauth' ||
      sources.some((row) => row.id === view.connectionId)
    )
      continue;
    const sealed = await o.credentials.readRecord(
      tenantId,
      credentialKey('connection', view.connectionId)
    );
    if (!sealed || typeof sealed !== 'object' || !('connectorId' in sealed)) continue;
    const record = parseLegacyConnectionRecord(sealed, view.connectionId);
    const ownedNow =
      principal.kind === 'account'
        ? record.ownerAccountId === principal.accountId
        : record.ownerId === principal.ownerId;
    const parsed = feishuCredential.safeParse(record.credential);
    if (
      !ownedNow ||
      record.connectorId !== view.connectorId ||
      record.connectionId !== view.connectionId ||
      record.authorizationMethod !== 'oauth' ||
      record.status === 'revoked' ||
      !parsed.success
    )
      continue;
    const value = parsed.data;
    sources.push({
      revision: record.credentialRevision,
      id: view.connectionId,
      label: value.label,
      clientId: value.clientId,
      tenantKey: value.tenant,
      kind: 'user',
      scopes: value.scopes,
      active: view.status === 'active' && record.status === 'active' && value.expiresAt > Date.now()
    });
  }
  if (includeApplications && (await o.channel?.(principal))) {
    const grant = channelGrantFromPayload(
      await o.credentials.readRecord(tenantId, channelCredentialKey('feishu'))
    );
    if (grant?.appId && grant.appSecret)
      sources.push({
        id: installationId,
        kind: 'app',
        label: '企业渠道应用',
        clientId: grant.appId,
        tenantKey: null,
        configured: 'channel',
        scopes: [],
        active: true
      });
  }
  const directory = includeApplications ? await o.directory?.(principal.scope, hostname) : null;
  if (directory)
    sources.push({
      id: 'directory',
      kind: 'app',
      label: '企业通讯录应用',
      clientId: directory.appId,
      tenantKey: directory.tenantKey,
      configured: 'directory',
      active: true,
      scopes: []
    });
  return sources.sort((left, right) => left.id.localeCompare(right.id));
}

function matching<T>(rows: T[]) {
  return rows.length === 1 ? rows[0] : undefined;
}

export function registerFeishuPermissionRoutes(app: FastifyInstance, o: Options) {
  registerFeishuPersonalAppRoute(app, o);
  const actions = publishedConnectorActions();
  o.sync({
    async authorize(principal, installationId, hostname, connectionId) {
      const account = (await readSources(o, principal, installationId, hostname, false)).find(
        (row) => row.id === connectionId && row.kind === 'user'
      );
      if (
        !account?.binding ||
        !account.externalAccountId ||
        !o.connections.management ||
        !actions.has('feishu-task/read-task') ||
        !actions.has('feishu-mcp/task-v2-task-patch')
      )
        throw unavailable();
      await o.connections.management.authorizeConnection(
        principal,
        connectionId,
        'connection.update'
      );
      return account.externalAccountId;
    },
    disabled: (tenantId, connectionId) => disabledModules(o, tenantId, connectionId)
  });
  const path = '/api/v1/standard-plugins/installations/:id/feishu-permissions';
  app.patch(path, async (request, reply) => {
    const principal = o.principalOf(request);
    if (!principal) return reply.code(401).send();
    if (principal.kind !== 'account' && principal.kind !== 'local-owner')
      return reply.code(403).send();
    const id = z.uuidv7().safeParse((request.params as { id: string }).id);
    const change = moduleChange.safeParse(request.body);
    if (!id.success || !change.success) return reply.code(400).send();
    const verify = await o.capture(principal, id.data);
    const { connectionId, module, enabled } = change.data;
    const currentUser = async () =>
      (await readSources(o, principal, id.data, request.hostname.toLowerCase(), false)).find(
        (row) => row.id === connectionId && row.kind === 'user'
      );
    const source = await currentUser();
    if (!source) return reply.code(404).send();
    const enableMcp = enabled && module.startsWith('mcp-');
    if (enableMcp && (!source.binding || !source.active)) return reply.code(409).send();
    const connector = o.connections.registry.connectorOf('feishu-mcp');
    const sync = feishuCatalogSyncOf(connector);
    if (
      module === feishuMcpAutoModule &&
      enabled &&
      (!sync ||
        !o.connections.registry
          .providerOf('feishu')
          ?.hooks.defaultDisabledModules?.includes(module))
    )
      return reply.code(409).send();
    if (module.startsWith('mcp-catalog-')) {
      const disabled = await disabledModules(o, principal.scope.tenantId, connectionId);
      const current = sync && !disabled.includes(feishuMcpAutoModule) ? await sync() : undefined;
      const tool = availableFeishuMcpCatalog(source.enabledOperations ?? [], current?.catalog).find(
        (t) => t.id === module
      );
      if (!tool) return reply.code(400).send();
      if (
        enabled &&
        !tool.scopes.some((group) => group.every((scope) => source.scopes.includes(scope)))
      )
        return reply.code(403).send();
    }
    if (source.binding) {
      if (!o.connections.management) throw unavailable();
      await o.connections.management.authorizeConnection(
        principal,
        connectionId,
        'connection.update'
      );
    }
    await verify();
    if (enableMcp) {
      if (!isDeepStrictEqual(source, await currentUser())) return reply.code(409).send();
      await verify();
    }
    await setConnectionModuleAccess(
      o.credentials,
      principal.scope.tenantId,
      connectionId,
      module,
      enabled
    );
    return reply.code(204).send();
  });
  const logAccountRead = async (request: FastifyRequest, reply: FastifyReply) => {
    if ((request.query as { view?: unknown } | undefined)?.view !== 'account') return;
    if (!o.principalOf(request) || (reply.statusCode < 400 && reply.elapsedTime < 5_000)) return;
    app.log.warn(
      {
        event: 'feishu.account_status.read',
        requestId: request.id,
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime)
      },
      'Feishu account status read failed or was slow'
    );
  };
  const reportFor = async (
    request: FastifyRequest,
    reply: FastifyReply,
    sync?: z.infer<typeof syncCommand>
  ) => {
    reply.header('Cache-Control', 'private, no-store');
    const principal = o.principalOf(request);
    if (!principal) return reply.code(401).send();
    if (principal.kind !== 'account' && principal.kind !== 'local-owner')
      return reply.code(403).send();
    const id = z.uuidv7().safeParse((request.params as { id: string }).id);
    const query = scopeQuery.safeParse(request.query);
    if (!id.success || !query.success || (sync && (query.data.identity || query.data.view)))
      return reply.code(400).send();
    if (
      (query.data.tenantId && query.data.tenantId !== principal.scope.tenantId) ||
      (sync?.tenantId && sync.tenantId !== principal.scope.tenantId)
    )
      return reply.code(403).send();
    const hostname = request.hostname.toLowerCase();
    const verify = await o.capture(principal, id.data);
    const accountView = !!sync || query.data.view === 'account';
    const identity = sync?.connectionId ?? query.data.identity;
    const load = () => readSources(o, principal, id.data, hostname, !!sync || !accountView);
    const before = sync
      ? (await readSources(o, principal, id.data, hostname, false)).find(
          (row) => row.id === sync.connectionId && row.kind === 'user'
        )
      : undefined;
    let refreshed = false;
    if (sync) {
      const { management, refreshCoordinator } = o.connections;
      if (!management) throw unavailable();
      if (!before?.binding || !before.revision || !before.subject || !before.tenantKey)
        return reply.code(404).send();
      if (before.binding.appId !== sync.appId) return reply.code(409).send();
      await management.authorizeConnection(principal, before.id, 'connection.update');
      await verify();
      const sealedIdentity = z
        .object({ subject: z.literal(before.subject), tenant: z.literal(before.tenantKey) })
        .safeParse(
          await o.credentials.readRecord(
            principal.scope.tenantId,
            credentialKey('connection', before.id)
          )
        );
      if (!sealedIdentity.success) return reply.code(409).send();
      await verify();
      // A just-completed consent already committed Feishu's returned scope set.
      // Only a manual sync should consume the next single-use refresh token.
      if (!sync.afterConsent && !before.requiresConsent) {
        if (!refreshCoordinator) throw unavailable();
        refreshed = !!(await refreshCoordinator.refresh({
          tenantId: principal.scope.tenantId,
          connectionId: before.id,
          expectedRevision: before.revision,
          signal: request.signal
        }));
        await verify();
      }
    }
    const sources = await load();
    const users = sources.filter((row) => row.kind === 'user');
    const apps = sources.filter((row) => row.kind === 'app');
    const selected = identity
      ? sources.find((row) => row.id === identity)
      : (matching(users) ?? (!users.length ? matching(apps) : undefined));
    if (identity && !selected) return reply.code(404).send();
    if (sync && before?.revision) {
      if (
        selected?.kind !== 'user' ||
        selected.binding?.appId !== sync.appId ||
        selected.externalAccountId !== before.externalAccountId ||
        selected.clientId !== before.clientId ||
        selected.tenantKey !== before.tenantKey ||
        selected.subject !== before.subject ||
        selected.revision !== before.revision + Number(refreshed) ||
        selected.scopes.some((scope) => !before.scopes.includes(scope))
      )
        return reply.code(409).send();
      if (!sync.afterConsent && !refreshed && !selected.requiresConsent)
        return reply.code(503).send();
    }
    const account =
      selected?.kind === 'user'
        ? selected
        : selected?.tenantKey
          ? matching(
              users.filter(
                (row) => row.clientId === selected.clientId && row.tenantKey === selected.tenantKey
              )
            )
          : undefined;
    const platform =
      selected?.kind === 'app'
        ? selected
        : selected &&
          (matching(
            apps.filter(
              (row) =>
                row.active &&
                row.clientId === selected.clientId &&
                (!sync || row.configured || row.binding?.appId === sync.appId) &&
                row.tenantKey === selected.tenantKey
            )
          ) ??
            apps.find((row) => row.configured === 'channel' && row.clientId === selected.clientId));
    const disabled = account ? await disabledModules(o, principal.scope.tenantId, account.id) : [];
    const report: FeishuPermissionReport = {
      identities: (accountView ? users : sources).map(
        ({ id, label, kind, clientId, tenantKey, active }) => ({
          ...(accountView && kind === 'user'
            ? { status: active ? ('active' as const) : ('expired' as const) }
            : {}),
          id,
          label,
          kind,
          clientId,
          tenantKey
        })
      ),
      ...(account?.binding
        ? { userBinding: account.binding }
        : account
          ? { legacyConnectionId: account.id }
          : {}),
      ...(!accountView && platform?.binding ? { appBinding: platform.binding } : {}),
      ...(selected?.binding ? { providerAppId: selected.binding.appId } : {}),
      selectedId: selected?.id ?? null,
      features: accountView ? [] : features(o, actions),
      ...(accountView && account && account.id === selected?.id
        ? await accountCatalog(o, principal, account, disabled, verify)
        : {}),
      scopeTitles: Object.fromEntries(
        Object.entries(o.connections.registry.providerOf('feishu')?.scopes ?? {}).map(
          ([scope, value]) => [scope, value.title]
        )
      ),
      account: account
        ? {
            label: account.label,
            status: account.active ? 'active' : 'expired',
            scopes: account.active ? account.scopes : [],
            disabledModules: disabled
          }
        : null,
      platform: { status: !selected && sources.length ? 'select' : 'unconnected' }
    };
    if (platform?.active) {
      try {
        report.platform = await observePlatform(
          o,
          principal,
          platform,
          account?.tenantKey ?? platform.tenantKey,
          hostname,
          id.data,
          verify
        );
      } catch {
        report.platform = { status: 'unavailable' };
      }
    } else if (platform) report.platform = { status: 'unavailable' };
    await verify();
    // A concurrent disconnect, rotation or login change invalidates the projection.
    if (
      !isDeepStrictEqual(sources, await load()) ||
      (account &&
        !isDeepStrictEqual(
          disabled,
          await disabledModules(o, principal.scope.tenantId, account.id)
        ))
    )
      return reply.code(409).send();
    await verify();
    return report;
  };
  app.get(path, { onResponse: logAccountRead }, (request, reply) => reportFor(request, reply));
  app.post(path + '/sync', async (request, reply) => {
    if (!o.sameOrigin(request)) return reply.code(403).send();
    const sync = syncCommand.safeParse(request.body);
    if (!sync.success) return reply.code(400).send();
    return reportFor(request, reply, sync.data);
  });
}

async function observePlatform(
  o: Options,
  principal: Owner,
  source: Source,
  matchTenant: string | null,
  hostname: string,
  installationId: string,
  verify: () => Promise<void>
): Promise<FeishuPermissionReport['platform']> {
  const { tenantId } = principal.scope;
  const registry = o.connections.registry;
  const provider = registry.providerOf('feishu');
  const lifetime = registry.providerSignal('feishu');
  if (!provider || !lifetime) throw unavailable();
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30000)]);
  const decision = source.configured
    ? null
    : await o.authorization.authorize({
        principal,
        action: 'connection.update',
        resource: { type: CONNECTION_RESOURCE_TYPE, id: source.id, scope: principal.scope }
      });
  if (decision && decision.effect !== 'allow') throw unavailable();
  const readGrant = async () => {
    if (source.configured === 'directory') {
      const value = await o.directory?.(principal.scope, hostname);
      return value && value.tenantKey === source.tenantKey
        ? { appId: value.appId, appSecret: value.open() }
        : null;
    }
    if (!(await o.channel?.(principal))) return null;
    const value = channelGrantFromPayload(
      await o.credentials.readRecord(tenantId, channelCredentialKey('feishu'))
    );
    return value ? { appId: value.appId, appSecret: value.appSecret } : null;
  };
  const grant = source.configured ? await readGrant() : null;
  const original = source.configured ? null : await o.core.connectionOf(source.id);
  const app = original?.providerAppId ? await o.core.appOf(original.providerAppId) : null;
  const external = original?.externalAccountId
    ? await o.core.externalAccountOf(original.externalAccountId)
    : null;
  if (
    source.configured
      ? !grant?.appSecret || grant.appId !== source.clientId
      : !original ||
        original.providerId !== 'feishu' ||
        original.authMethod !== 'client-credentials' ||
        original.tenantId !== tenantId ||
        original.userId !== principal.scope.userId ||
        original.status !== 'active' ||
        !app ||
        app.status !== 'active' ||
        app.clientId !== source.clientId ||
        !external ||
        external.providerAppId !== app.appId ||
        external.tenantKey !== source.tenantKey ||
        external.subject !== 'app:' + source.clientId
  )
    throw unavailable();
  const revalidate = async () => {
    signal.throwIfAborted();
    await verify();
    if (grant) {
      if (!isDeepStrictEqual(grant, await readGrant())) throw unavailable();
    } else {
      if (
        !original ||
        !app ||
        !external ||
        !validUntil(original.expiresAt) ||
        !o.connections.management ||
        !isDeepStrictEqual(original, await o.core.connectionOf(source.id)) ||
        !isDeepStrictEqual(app, await o.core.appOf(app.appId)) ||
        !isDeepStrictEqual(external, await o.core.externalAccountOf(external.id))
      )
        throw unavailable();
      await o.connections.management.authorizeConnection(principal, source.id, 'connection.update');
    }
    signal.throwIfAborted();
  };
  let token: string | undefined;
  const fetch = o.egress.bind({
    tenantId,
    connectionId: source.configured ? installationId : source.id,
    provider,
    signal,
    refresh: false,
    activity: 'application-read',
    call: { runId: null, callId: newEntityId() },
    obligations: decision?.obligations ?? [],
    ...(decision ? { authorizationDecisionId: decision.decisionId } : {}),
    operation: {
      id: 'feishu.application.facts',
      title: '读取飞书应用权限状态',
      version: '1.0.0',
      effect: 'none',
      requiredScopes: [],
      credentialIdentities: ['app'],
      resourceType: CONNECTION_RESOURCE_TYPE,
      dataClasses: ['enterprise-read'],
      inputSchema: { type: 'object' },
      timeoutMs: 30000
    },
    credential: {
      async read() {
        await revalidate();
        if (grant) return token ? { token } : null;
        const payload = await o.credentials.readRecord(
          tenantId,
          credentialKey('connection', source.id)
        );
        const checked = z
          .object({
            token: z.string().min(1),
            identity: z.object({
              kind: z.literal('app'),
              clientId: z.literal(source.clientId),
              tenantKey: z.string().min(1)
            })
          })
          .safeParse(payload);
        if (!checked.success || checked.data.identity.tenantKey !== source.tenantKey)
          throw unavailable();
        await revalidate();
        return { token: checked.data.token };
      }
    }
  });
  return runWithAuthorizedFetch(fetch, async () => {
    if (grant) {
      token = await feishuTenantToken(grant, 'https://open.feishu.cn', async (url, init) => {
        const response = await fetch(url, { ...init, redirect: 'manual', signal });
        if (!response.ok) {
          await response.body?.cancel();
          throw unavailable();
        }
        return o.response(response, signal, { remaining: 64 * 1024 });
      });
    }
    const input = { fetch, signal, clientId: source.clientId, grantedScopes: source.scopes };
    if (grant && matchTenant) {
      // Tenant proof uses this exact token. Its scope requirements are enforced by Feishu.
      const response = await fetch('https://open.feishu.cn/open-apis/tenant/v2/tenant/query', {
        signal,
        redirect: 'manual'
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw unavailable();
      }
      const tenant = z
        .object({
          code: z.literal(0),
          data: z.object({ tenant: z.object({ tenant_key: z.string().min(1) }) })
        })
        .parse(await o.response(response, signal, { remaining: 64 * 1024 }));
      if (tenant.data.tenant.tenant_key !== matchTenant) throw unavailable();
    }
    const result = await readFeishuGrantedScopes(input);
    await revalidate();
    return {
      status: 'verified',
      clientId: source.clientId,
      scopes: result.scopeStatuses,
      checkedAt: new Date().toISOString()
    };
  });
}
