import { credentialKey, type CredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import type {
  AuthorizationRequest,
  ApplicationInvocation,
  ConnectionIndexView,
  ConnectionRequirement,
  ConnectionRequirementCandidate,
  Decision,
  HostFacts,
  OwnerScopeRef,
  OperationManifest,
  Principal,
  ResolveResultView
} from '@keeco/contracts';
import {
  decisionStatus,
  principalScope,
  operationScopes,
  pluginPermissionConnectorId
} from '@keeco/contracts';
import type {
  ConnectorDefinition,
  ConnectorExec,
  ConnectorRegistry,
  ProviderDefinition,
  SealedCallAuthority
} from './registry.js';
import { hostRequirementDenial } from './registry.js';
import { readDisabledConnectionModules } from './module-access.js';
import {
  bindPublicCatalogFetch,
  EgressError,
  runWithAuthorizedFetch,
  type EgressService,
  type EgressRefreshCoordinator
} from './egress.js';
import type { ConnectionCoreStore, ConnectionIndexRecord } from './connection-core-store.js';
import { ConnectionError, type ConnectionsService } from './connectors.js';

import { ConnectionInvokeError } from './account-provider.js';
export { ConnectionInvokeError, type ConnectionInvokeErrorCode } from './account-provider.js';

/** 统一授权端口的最小面（@keeco/identity 的 AuthorizationPortService 实现它）。 */
export interface InvokeAuthorizationPort {
  authorize(request: AuthorizationRequest): Promise<Decision>;
}

/** 可见远程连接索引（E06）；缺席=没有远程面，绝不猜。 */
export interface RemoteConnectionIndex {
  listVisible(
    tenantId: string,
    userId: string,
    providerId: string
  ): Promise<readonly { linkId: string; connectionId: string; label: string }[]>;
}

/**
 * 设备主体 → 归属范围（§7.5.3 云端）。设备主体自己没有范围；云端组合根
 * 从身份目录把"它代表的账号"映射成归属范围。缺席时设备主体一律拒绝，
 * 绝不猜。实现必须做目录核验，不能信任主体自带的账号引用之外的事实。
 */
export interface DeviceOwnerScopeResolver {
  ownerScopeOf(principal: Principal & { kind: 'device' }): Promise<OwnerScopeRef | null>;
}

/**
 * 远端调用通道（§7.5.2 `accountLinks.remote.call('connections.invoke', …)`）。
 * 设备端组合根提供：用设备凭据向云端 `/api/v1/connections/remote/invoke`
 * 发起调用。缺席时 `remote` 解析如实拒绝（需要连接）。
 */
export interface RemoteInvokeChannel {
  invoke(input: {
    readonly scope: OwnerScopeRef;
    readonly linkId: string;
    readonly providerId: string;
    readonly beforeSend?: () => void;
    readonly markEffectStarted?: () => void;
    readonly connectionId: string;
    readonly connectorId: string;
    readonly operationId: string;
    readonly operationVersion?: string;
    readonly input: unknown;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly output: unknown;
    readonly connection: ConnectionIndexView;
    /** 云端授权决定原样返回（含 enterprise-cache 等义务）。 */
    readonly decision: Decision;
  }>;
}

export interface ResolveInput {
  readonly scope: { tenantId: string; userId: string };
  readonly connectorId: string;
  readonly connectionId?: string;
  readonly linkId?: string;
  readonly sessionRef?: string;
  readonly projectRef?: string;
}

/** Trusted composition-root facts. No connector arguments or credential payload are included. */
export interface ConnectionInvocationAuthorityContext {
  readonly connection: Readonly<ConnectionIndexRecord>;
  readonly operation: OperationManifest;
  readonly connector: ConnectorDefinition;
  readonly provider: ProviderDefinition;
  readonly principal: Principal;
  readonly signal: AbortSignal;
}

export interface InvokeInput extends ResolveInput {
  readonly principal: Principal;
  /** Scoped by the trusted Run host. Never accepted from an HTTP or remote invocation. */
  readonly attachments?: ConnectorExec['attachments'];
  /** Trusted Bundle host only; never accepted by the HTTP API or a connector. */
  readonly bundlePermission?: {
    binding: import('@keeco/contracts').PluginComponentBinding;
    operation: string;
    index: number;
    argumentsDigest: string;
  };
  readonly operationId: string;
  readonly input: unknown;
  readonly call: SealedCallAuthority;
  readonly signal?: AbortSignal;
  /** 写边界回执；沿用现有执行面语义。 */
  readonly markEffectStarted?: () => void;
  /** Trusted Run ledger bridge. Never accepted from HTTP or connector arguments. */
  readonly resolveBinding?: (
    resolve: () => Promise<ResolveResultView>,
    subjectOf: (connectionId: string) => Promise<string>
  ) => Promise<ResolveResultView>;
  /** Additional installation/resource veto from the trusted root, never HTTP or tool input.
   * Must reject stale/revoked bindings; success does not replace the original authorization.
   * Known public refusals may use ConnectionInvokeError; unexpected errors are redacted.
   * This local-only hook is not serialized or silently discarded for remote execution. */
  readonly validateResourceAuthority?: (
    context: ConnectionInvocationAuthorityContext
  ) => Promise<void>;
}

/** Preparation may request a human connection choice; it never authorizes execution. */
export interface PrepareConnectionInput extends Omit<ResolveInput, 'scope'> {
  readonly principal: Principal;
  readonly operationId: string;
  readonly operationVersion?: string;
  /** Only the live chooser needs per-account consent hints. */
  readonly includeCandidateAuthorization?: boolean;
  /** Trusted Run binding selection, including an existing revoked pin. */
  readonly resolveBinding?: InvokeInput['resolveBinding'];
}
export type PreparedConnection =
  | { kind: 'ready'; subject?: string; selection: Exclude<ResolveResultView, { kind: 'required' }> }
  | { kind: 'required'; requirement: ConnectionRequirement };

export interface InvokeSuccess {
  readonly outcome: 'succeeded';
  readonly output: unknown;
  readonly connection: ConnectionIndexView;
  readonly decision: Decision;
}

type VerifiedRequest = Omit<
  InvokeInput,
  'principal' | 'call' | 'resolveBinding' | 'validateResourceAuthority'
> & {
  validateResourceAuthority: NonNullable<InvokeInput['validateResourceAuthority']>;
};
export type AccountRequest = VerifiedRequest & {
  origin: 'user' | 'job';
  principal: Extract<Principal, { kind: 'local-owner' | 'account' }>;
  connectionId: string;
  subject: string;
  operationVersion?: string;
  key?: string;
};
type ApplicationRequest = VerifiedRequest & {
  invocation: ApplicationInvocation;
  capability: string;
  resource: AuthorizationRequest['resource'];
  operationVersion: string;
};
type GovernedInput = Omit<InvokeInput, 'call'> & {
  call: import('./registry.js').ConnectorCallAuthority;
  activity?: 'application-read' | 'application-sync';
  subject?: string;
  origin?: 'user' | 'job';
  applicationRequest?: AuthorizationRequest;
};

/** 一次调用内 effect 已开始的保守标记。 */
class EffectBoundary {
  private started = false;
  constructor(private readonly sink?: () => void) {}
  mark(): void {
    if (this.started) return;
    this.started = true;
    this.sink?.();
  }
  get hasStarted(): boolean {
    return this.started;
  }
}

export interface ConnectionInvocationOptions {
  readonly permitsSecret?: (adapter: ConnectorDefinition, provider: ProviderDefinition) => boolean;
  readonly services?: ConnectionsService;
  /** Captured from the trusted host; never derived from connector input. */
  readonly captureProviderUse?: (
    provider: string,
    scope: OwnerScopeRef
  ) => Promise<(() => Promise<void>) | undefined>;
  readonly registry: ConnectorRegistry;
  readonly store: ConnectionCoreStore;
  readonly credentials: CredentialStore;
  readonly egress: EgressService;
  readonly refresh?: EgressRefreshCoordinator;
  readonly hostFacts: HostFacts;
  readonly authorization: InvokeAuthorizationPort;
  readonly remoteIndex?: RemoteConnectionIndex | null;
  /** 设备主体的归属映射（§7.5.3）；缺席时设备主体在调用面一律拒绝。 */
  readonly deviceScope?: DeviceOwnerScopeResolver | null;
  /** 远端调用通道（§7.5.2）；缺席时 remote 解析拒绝。 */
  readonly remoteInvoke?: RemoteInvokeChannel | null;
  readonly now?: () => Date;
}

function connectionViewOf(record: ConnectionIndexRecord): ConnectionIndexView {
  return {
    ...(record.displayLabel ? { displayLabel: record.displayLabel } : {}),
    connectionId: record.connectionId,
    providerId: record.providerId,
    appId: record.providerAppId,
    externalAccountId: record.externalAccountId,
    authMethod: record.authMethod,
    grantedScopes: [...record.grantedScopes],
    enabledOperations: [...record.enabledOperations],
    status: record.status,
    credentialRevision: record.credentialRevision,
    expiresAt: record.expiresAt
  };
}

function assertCredentialIdentity(
  operation: OperationManifest,
  provider: ProviderDefinition,
  connection: ConnectionIndexRecord
) {
  if (!operation.credentialIdentities) return;
  const identity = provider.hooks.credentialIdentityKind?.({ authMethod: connection.authMethod });
  if (!identity || !operation.credentialIdentities.includes(identity))
    throw new ConnectionInvokeError('connection_forbidden', '此能力不支持所选授权身份', 403);
}

// An external account row is immutable and scoped to its provider application.
// App-less secret renewals are admitted only for the original account.
export function connectionSubject(row: ConnectionIndexRecord): string {
  return JSON.stringify([
    row.providerId,
    row.providerAppId,
    row.externalAccountId ?? row.accountSubject ?? row.connectionId
  ]);
}

export class ConnectionInvocationService {
  constructor(private readonly options: ConnectionInvocationOptions) {}

  connectionScopeOf(connectorId: string) {
    const connector = this.options.registry.connectorOf(connectorId);
    if (!connector) return null;
    return {
      providerId: connector.provider,
      connectorIds: this.options.registry
        .connectorsOfProvider(connector.provider)
        .map(({ id }) => id)
    };
  }

  private accountGuard(
    scope: OwnerScopeRef,
    providerId: string,
    access: ReturnType<ConnectionInvocationService['sessionAccess']>
  ) {
    const seen = new Map<string, string>();
    const verify = (row: ConnectionIndexRecord) => {
      const subject = connectionSubject(row);
      if (seen.has(row.connectionId) && seen.get(row.connectionId) !== subject)
        throw new ConnectionInvokeError('connection_reauth', '原账号已变更，请重新选择账号');
      return subject;
    };
    return {
      verify,
      subjectOf: async (id: string) => {
        const row = (await this.options.store.connectionOf(id)) ?? (await access?.read(id));
        if (
          !row ||
          row.connectionId !== id ||
          row.tenantId !== scope.tenantId ||
          row.userId !== scope.userId ||
          row.providerId !== providerId
        )
          throw new ConnectionInvokeError('connection_forbidden', '原账号不可用');
        const subject = verify(row);
        seen.set(id, subject);
        return subject;
      }
    };
  }

  private sessionAccess(
    principal: Principal,
    connector: ConnectorDefinition,
    operation: OperationManifest
  ) {
    const { services } = this.options;
    const adapter = connector.personalGrant ? connector : undefined;
    if (
      !services ||
      !adapter ||
      principal.kind !== 'agent-run' ||
      operation.requiredScopes.length ||
      operation.requiredScopeAlternatives?.length
    )
      return;
    const { initiator, scope } = principal;
    if (
      (initiator.kind !== 'account' && initiator.kind !== 'local-owner') ||
      initiator.scope.tenantId !== scope.tenantId ||
      initiator.scope.userId !== scope.userId
    )
      return;
    const owner =
      initiator.kind === 'account'
        ? { accountId: initiator.accountId }
        : { ownerId: initiator.ownerId };
    const accounts = (id?: string) => services.sessionAccounts(scope, owner, adapter, id);
    return {
      host: services,
      owner,
      operationId: operation.id,
      list: accounts,
      read: async (id: string) => (await accounts(id))[0]
    };
  }

  private async assertModuleEnabled(
    provider: ProviderDefinition,
    connection: ConnectionIndexRecord,
    connector: ConnectorDefinition,
    operation: OperationManifest
  ) {
    const group = provider.hooks.permissionModule?.(operation.id, connector.id);
    if (!group && !connector.includeGrant) return [];
    const disabled = await readDisabledConnectionModules(
      this.options.credentials,
      connection.tenantId,
      connection.connectionId,
      undefined,
      provider.hooks.defaultDisabledModules,
      provider.hooks.defaultModuleParent
    );
    if (group && disabled.includes(group))
      throw new ConnectionInvokeError('connection_scope', '此账号已在 KeeCo 停用该模块。');
    return disabled;
  }

  private now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  /** 主体的归属范围：普通主体取自带范围；设备主体经组合根映射（§7.5.3）。 */
  private async scopeOf(principal: Principal): Promise<OwnerScopeRef | null> {
    const own = principalScope(principal);
    if (own) return own;
    if (principal.kind === 'device' && this.options.deviceScope)
      return this.options.deviceScope.ownerScopeOf(principal);
    return null;
  }

  /** §4.3 解析顺序；结果携带候选供前端渲染选择卡。 */
  async resolve(input: ResolveInput): Promise<ResolveResultView> {
    return this.resolveFor(input);
  }

  private async resolveFor(
    input: ResolveInput,
    access?: ReturnType<ConnectionInvocationService['sessionAccess']>
  ): Promise<ResolveResultView> {
    const connector = this.options.registry.connectorOf(input.connectorId);
    if (!connector) return { kind: 'required', reason: 'provider_missing', candidates: [] };
    const denial = hostRequirementDenial(connector.hostRequirements, this.options.hostFacts);
    if (denial) return { kind: 'required', reason: 'host_unsupported', candidates: [] };
    if (input.linkId) {
      if (!input.connectionId)
        throw new ConnectionInvokeError('connection_forbidden', '远端连接引用不完整');
      const remote =
        (await this.options.remoteIndex?.listVisible(
          input.scope.tenantId,
          input.scope.userId,
          connector.provider
        )) ?? [];
      const found = remote.find(
        (entry) => entry.linkId === input.linkId && entry.connectionId === input.connectionId
      );
      if (!found)
        throw new ConnectionInvokeError('connection_forbidden', '该远端连接不存在或不可用');
      return { kind: 'remote', linkId: found.linkId, connectionId: found.connectionId };
    }
    const accounts = (await access?.list()) ?? [];
    const enabled = access
      ? accounts.filter((row) => row.enabledOperations.includes(access.operationId))
      : [];
    const usable = [
      ...(await this.listUsableConnections(input.scope, connector)),
      ...enabled.filter((row) => row.status === 'active')
    ];
    if (input.connectionId) {
      const found = usable.find((entry) => entry.connectionId === input.connectionId);
      if (!found)
        throw new ConnectionInvokeError('connection_forbidden', '连接不存在或不属于当前归属');
      return { kind: 'local', connectionId: found.connectionId };
    }
    if (usable.length === 1) return { kind: 'local', connectionId: usable[0]!.connectionId };
    if (usable.length === 0) {
      if (accounts.length)
        return {
          kind: 'required',
          reason: enabled.length ? 'reauth' : 'scope',
          candidates: (enabled.length ? enabled : accounts).map((row) => ({
            id: row.connectionId,
            label: row.displayLabel
          }))
        };
      const remote = this.options.remoteIndex
        ? await this.options.remoteIndex.listVisible(
            input.scope.tenantId,
            input.scope.userId,
            connector.provider
          )
        : [];
      if (remote.length === 1)
        return {
          kind: 'remote',
          connectionId: remote[0]!.connectionId,
          linkId: remote[0]!.linkId
        };
      return {
        kind: 'required',
        reason: remote.length ? 'choose' : 'none',
        candidates: remote.map((entry) => ({
          id: entry.connectionId,
          linkId: entry.linkId,
          label: entry.label
        }))
      };
    }
    return {
      kind: 'required',
      reason: 'choose',
      candidates: usable.map((entry) => ({
        id: entry.connectionId,
        label:
          entry.displayLabel ??
          this.options.registry.providerOf(entry.providerId)?.title ??
          entry.providerId
      }))
    };
  }

  /** Inspect the accepted operation before native dispatch starts. No credentials,
   * permission grant, provider refresh or connector effects are produced here. */
  async prepare(input: PrepareConnectionInput): Promise<PreparedConnection> {
    const connector = this.options.registry.connectorOf(input.connectorId);
    if (!connector) throw new ConnectionInvokeError('connector_unknown', '连接器不可用');
    const denial = hostRequirementDenial(connector.hostRequirements, this.options.hostFacts);
    if (denial) throw new ConnectionInvokeError('host_unsupported', denial);
    const provider = this.requireProvider(connector);
    const operation = connector.operations.find((entry) => entry.id === input.operationId);
    if (!operation) throw new ConnectionInvokeError('operation_unknown', '连接器没有此操作');
    const version = input.operationVersion ?? operation.version;
    const current = () => {
      if (
        this.options.registry.connectorOf(connector.id) !== connector ||
        this.options.registry.providerOf(provider.id) !== provider
      )
        throw new ConnectionInvokeError('connector_unknown', '连接器或提供方已卸载或更新');
      if (
        operation.version !== version ||
        connector.operations.find((entry) => entry.id === input.operationId) !== operation
      )
        throw new ConnectionInvokeError(
          'connector_operation_updated',
          '操作已更新，请重新发起',
          409
        );
    };
    current();
    const scope = await this.scopeOf(input.principal);
    if (!scope)
      throw new ConnectionInvokeError('connection_forbidden', '该主体没有可验证的连接归属');
    const access = this.sessionAccess(input.principal, connector, operation);
    const guard = this.accountGuard(scope, provider.id, access);
    const owned = async (connectionId: string, label?: string) => {
      const indexed = await this.options.store.connectionOf(connectionId);
      const row = indexed ?? (await access?.read(connectionId));
      if (
        !row ||
        row.tenantId !== scope.tenantId ||
        row.userId !== scope.userId ||
        row.providerId !== provider.id
      )
        throw new ConnectionInvokeError('connection_forbidden', '连接不存在或不属于当前归属');
      current();
      const candidate: ConnectionRequirementCandidate = {
        kind: 'local',
        connectionId,
        label: label ?? row.displayLabel ?? provider.title,
        ...(!indexed && { serviceAuthorization: true as const })
      };
      return { connection: row, candidate };
    };
    const required = (
      reason: ConnectionRequirement['reason'],
      candidates: ConnectionRequirementCandidate[],
      requestedScopes = operationScopes(operation)
    ): PreparedConnection => {
      current();
      return {
        kind: 'required',
        requirement: {
          providerId: provider.id,
          providerTitle: provider.title,
          connectorId: connector.id,
          operationId: operation.id,
          operationTitle: operation.title,
          operationVersion: version,
          requestedScopes,
          ...this.authorizationMetadataOf(connector.id, requestedScopes),
          reason,
          candidates
        }
      };
    };
    const assertEligible = async (
      connection: ConnectionIndexRecord,
      serviceAuthorization?: boolean
    ) => {
      // Reconnecting cannot lift a disabled operation or change credential identity.
      await this.assertModuleEnabled(provider, connection, connector, operation);
      if (
        connection.enabledOperations.length &&
        !connection.enabledOperations.includes(operation.id)
      )
        throw new ConnectionInvokeError(
          'connection_scope',
          serviceAuthorization
            ? `请在 ${provider.title} 插件的「管理权限」中启用「${operation.title}」后重试。`
            : '该连接未启用此操作'
        );
      assertCredentialIdentity(operation, provider, connection);
    };
    const authorizationFor = (connection: ConnectionIndexRecord) => {
      if (provider.hooks.credentialSourceAllowed?.({ authMethod: connection.authMethod }) === false)
        return { reason: 'reauth' as const, requestedScopes: operationScopes(operation) };
      const requestedScopes = operationScopes(operation, connection.grantedScopes);
      const refreshable = !!this.options.refresh && !!provider.hooks.refresh;
      if (
        connection.status !== 'active' ||
        !validUntil(connection.expiresAt, this.now().getTime(), refreshable)
      )
        return { reason: 'reauth' as const, requestedScopes };
      if (requestedScopes.some((scope) => !connection.grantedScopes.includes(scope)))
        return { reason: 'scope' as const, requestedScopes };
    };
    const resolve = () =>
      this.resolveFor(
        {
          scope,
          connectorId: connector.id,
          ...(input.connectionId ? { connectionId: input.connectionId } : {}),
          ...(input.linkId ? { linkId: input.linkId } : {}),
          ...(input.sessionRef ? { sessionRef: input.sessionRef } : {}),
          ...(input.projectRef ? { projectRef: input.projectRef } : {})
        },
        access
      );
    // An explicit or pinned reference may need reauthentication. Check its real
    // owner before explaining that state; never search another person's connection.
    const selection = input.resolveBinding
      ? await input.resolveBinding(resolve, guard.subjectOf)
      : input.connectionId && !input.linkId
        ? { kind: 'local' as const, connectionId: input.connectionId }
        : await resolve();
    current();
    if (selection.kind === 'required') {
      if (selection.reason === 'provider_missing')
        throw new ConnectionInvokeError('provider_missing', '提供方不可用');
      if (selection.reason === 'host_unsupported')
        throw new ConnectionInvokeError('host_unsupported', '本宿主不支持此连接器');
      const candidates: ConnectionRequirementCandidate[] = [];
      for (const raw of selection.candidates) {
        if (!raw || typeof raw !== 'object')
          throw new ConnectionInvokeError('connection_forbidden', '连接候选无效');
        const candidate = raw as { id?: unknown; linkId?: unknown; label?: unknown };
        if (typeof candidate.id !== 'string' || !candidate.id)
          throw new ConnectionInvokeError('connection_forbidden', '连接候选无效');
        const label =
          typeof candidate.label === 'string' && candidate.label ? candidate.label : provider.title;
        if (typeof candidate.linkId === 'string' && candidate.linkId) {
          if (input.principal.kind === 'agent-run')
            throw new ConnectionInvokeError(
              'authorization_offline',
              '远端连接尚未接入运行委托和固定链路'
            );
          await this.resolve({
            scope,
            connectorId: connector.id,
            connectionId: candidate.id,
            linkId: candidate.linkId
          });
          candidates.push({
            kind: 'remote',
            connectionId: candidate.id,
            linkId: candidate.linkId,
            label
          });
        } else {
          const { connection, candidate: local } = await owned(candidate.id, label);
          if (
            input.includeCandidateAuthorization &&
            selection.reason === 'choose' &&
            !local.serviceAuthorization
          ) {
            const authorization = authorizationFor(connection);
            if (authorization) {
              try {
                await assertEligible(connection);
                local.authorization = authorization;
              } catch (error) {
                if (
                  !(error instanceof ConnectionInvokeError) ||
                  !['connection_scope', 'connection_forbidden'].includes(error.code)
                )
                  throw error;
              }
            }
          }
          candidates.push(local);
        }
      }
      return required(selection.reason, candidates);
    }
    if (selection.kind === 'remote') {
      if (input.principal.kind === 'agent-run')
        throw new ConnectionInvokeError(
          'authorization_offline',
          '远端连接尚未接入运行委托和固定链路'
        );
      await this.resolve({
        scope,
        connectorId: connector.id,
        connectionId: selection.connectionId,
        linkId: selection.linkId
      });
      current();
      return { kind: 'ready', selection };
    }
    const { connection, candidate } = await owned(selection.connectionId);
    const subject = guard.verify(connection);
    const candidates = [candidate];
    await assertEligible(connection, candidate.serviceAuthorization);
    const authorization = authorizationFor(connection);
    if (authorization)
      return required(authorization.reason, candidates, authorization.requestedScopes);
    // A saved account can outlive the installation that provides its operations.
    if (input.principal.kind === 'agent-run' && this.options.captureProviderUse) {
      try {
        await this.options.captureProviderUse(connector.provider, scope);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'plugin_unavailable')
          return required('choose', candidates);
        throw error;
      }
    }
    current();
    return { kind: 'ready', selection, subject };
  }

  /** Current non-secret authentication metadata. Never used as an operation grant. */
  authorizationMetadataOf(connectorId: string, requestedScopes: readonly string[]) {
    const connector = this.options.registry.connectorOf(connectorId);
    const provider = connector && this.options.registry.providerOf(connector.provider);
    if (
      !connector ||
      !provider ||
      hostRequirementDenial(connector.hostRequirements, this.options.hostFacts)
    )
      return null;
    const authorizationScopes = [...new Set(provider.authorizationScopes ?? [])];
    return {
      authorizationScopes,
      scopeTitles: Object.fromEntries(
        [...new Set([...requestedScopes, ...authorizationScopes])].map((scope) => [
          scope,
          provider.scopes[scope]?.title ?? scope
        ])
      )
    };
  }

  /** Trusted dispatch catalog; provider and host requirements remain live. */
  operationOf(connectorId: string, operationId: string): OperationManifest | null {
    const connector = this.options.registry.connectorOf(connectorId);
    if (
      !connector ||
      !this.options.registry.providerOf(connector.provider) ||
      hostRequirementDenial(connector.hostRequirements, this.options.hostFacts)
    )
      return null;
    return connector.operations.find((entry) => entry.id === operationId) ?? null;
  }

  /** 派发侧回执分类用：连接器操作的副作用分类；未知返回 null。 */
  operationEffectOf(
    connectorId: string,
    operationId: string
  ): 'none' | 'idempotent' | 'external-unknown' | null {
    const connector = this.options.registry.connectorOf(connectorId);
    const operation = connector?.operations.find((entry) => entry.id === operationId);
    return operation ? operation.effect : null;
  }

  async accounts(principal: Principal, providerId: string) {
    const scope = await this.scopeOf(principal);
    const provider = this.options.registry.providerOf(providerId);
    if (!scope || !provider)
      throw new ConnectionInvokeError('connection_forbidden', '账号提供方不可用');
    const recheck = await this.options.captureProviderUse?.(providerId, scope);
    const indexed = await this.options.store.listConnections(scope.tenantId, scope.userId, {
      providerId
    });
    const rows = new Map(indexed.map((row) => [row.connectionId, row]));
    for (const adapter of this.options.registry.connectorsOfProvider(providerId)) {
      if (!adapter.personalGrant?.sessionAuthorization) continue;
      for (const operation of adapter.operations) {
        const access = this.sessionAccess(principal, adapter, operation);
        if (!access) continue;
        for (const row of await access.list()) {
          if (!rows.has(row.connectionId)) rows.set(row.connectionId, row);
        }
        break;
      }
    }
    await recheck?.();
    if (this.options.registry.providerOf(providerId) !== provider)
      throw new ConnectionInvokeError('provider_missing', '账号提供方已变更');
    return [...rows.values()]
      .filter(
        (row) =>
          row.tenantId === scope.tenantId &&
          row.userId === scope.userId &&
          row.providerId === providerId &&
          row.status !== 'revoked' &&
          row.status !== 'revoke_pending'
      )
      .map((row) => this.accountView(row, provider));
  }

  private accountView(row: ConnectionIndexRecord, provider: ProviderDefinition) {
    const identity = provider.hooks.credentialIdentityKind?.({ authMethod: row.authMethod });
    return Object.freeze({
      connectionId: row.connectionId,
      subject: connectionSubject(row),
      label: row.displayLabel ?? provider.title,
      identity: identity ?? ('user' as const),
      usable:
        row.status === 'active' &&
        identity !== null &&
        provider.hooks.credentialSourceAllowed?.({ authMethod: row.authMethod }) !== false &&
        validUntil(
          row.expiresAt,
          this.now().getTime(),
          !!(this.options.refresh && provider.hooks.refresh)
        )
    });
  }

  async invoke(input: InvokeInput | AccountRequest | ApplicationRequest): Promise<InvokeSuccess> {
    if ('invocation' in input) return this.authorizedApplication(input);
    return this.invokeGoverned(this.authority(input));
  }

  private authority(input: InvokeInput | AccountRequest): GovernedInput {
    if (!('origin' in input)) {
      if (!input.call?.runId)
        throw new ConnectionInvokeError('authorization_refused', '运行调用缺少原运行依据', 403);
      return input;
    }
    const { origin, principal, connectionId, subject, operationVersion, key } = input;
    const operation = this.operationOf(input.connectorId, input.operationId);
    if (
      !operation ||
      !['local-owner', 'account'].includes(principal.kind) ||
      (origin !== 'user' && origin !== 'job') ||
      !connectionId ||
      !subject ||
      !input.validateResourceAuthority ||
      input.scope.tenantId !== principal.scope.tenantId ||
      input.scope.userId !== principal.scope.userId ||
      input.linkId ||
      input.bundlePermission
    )
      throw new ConnectionInvokeError('authorization_refused', '缺少有效的账号授权', 403);
    const write = operation.effect !== 'none';
    if (write && (!key || !operationVersion || !input.markEffectStarted))
      throw new ConnectionInvokeError('authorization_refused', '账号写入需要原操作依据', 403);
    return {
      principal,
      origin,
      subject,
      connectionId,
      scope: principal.scope,
      connectorId: input.connectorId,
      operationId: input.operationId,
      input: input.input,
      validateResourceAuthority: input.validateResourceAuthority,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(write ? { markEffectStarted: input.markEffectStarted! } : {}),
      activity: write ? 'application-sync' : 'application-read',
      call: {
        runId: null,
        callId: newEntityId(),
        operationVersion: operationVersion ?? operation.version,
        ...(key ? { idempotencyKey: key } : {})
      }
    };
  }

  private async authorizedApplication(input: ApplicationRequest): Promise<InvokeSuccess> {
    const { invocation, capability, resource, operationVersion, ...request } = input;
    const principal = invocation.principal;
    const scope = principalScope(principal);
    if (
      !scope ||
      !capability ||
      !operationVersion ||
      !request.validateResourceAuthority ||
      resource.scope.tenantId !== scope.tenantId ||
      resource.scope.userId !== scope.userId ||
      !['local-owner', 'account', 'agent-run'].includes(principal.kind)
    )
      throw new ConnectionInvokeError('authorization_refused', '应用调用缺少原主体或资源依据', 403);
    const operation = this.operationOf(input.connectorId, input.operationId);
    if (!operation || operation.version !== operationVersion)
      throw new ConnectionInvokeError('connector_operation_updated', '应用操作版本已变化', 409);
    const applicationRequest: AuthorizationRequest = {
      principal: structuredClone(principal),
      action: 'application.invoke',
      resource: structuredClone(resource),
      context:
        invocation.kind === 'agent'
          ? structuredClone(invocation.context)
          : {
              capabilityId: capability,
              operation: capability,
              dataClasses: [...operation.dataClasses]
            }
    };
    if (invocation.kind === 'agent') {
      const context = applicationRequest.context!;
      const native = context.nativeTool;
      const argumentsDigest = context.argumentsDigest;
      if (
        !native ||
        native.runId !== invocation.principal.runId ||
        context.capabilityId !== capability ||
        context.operation !== capability ||
        context.callId !== native.callId ||
        context.attemptId !== native.attemptId ||
        context.generation !== native.generation ||
        !argumentsDigest ||
        (operation.effect !== 'none' && !request.markEffectStarted)
      )
        throw new ConnectionInvokeError('authorization_refused', '应用调用缺少原运行派发依据', 403);
      return invocation.withCommitGuard(() =>
        this.invokeGoverned({
          ...request,
          principal: applicationRequest.principal,
          applicationRequest,
          call: {
            runId: native.runId,
            callId: native.callId,
            attemptId: native.attemptId,
            generation: native.generation,
            operationVersion,
            nativeTool: native,
            argumentsDigest
          }
        })
      );
    }
    if (principal.kind === 'agent-run' || operation.effect !== 'none' || request.markEffectStarted)
      throw new ConnectionInvokeError('authorization_refused', '此应用操作需要原执行依据', 403);
    return this.invokeGoverned({
      ...request,
      principal: applicationRequest.principal,
      applicationRequest,
      activity: 'application-read',
      call: { runId: null, callId: newEntityId(), operationVersion }
    });
  }

  async open(input: InvokeInput | AccountRequest) {
    if (!input.validateResourceAuthority || input.linkId || input.bundlePermission)
      throw new ConnectionInvokeError('authorization_refused', '缺少当前账号操作的授权', 403);
    const opened = await this.acquire(this.authority(input));
    if (opened.outcome === 'succeeded')
      throw new ConnectionInvokeError('authorization_offline', '无法打开远程账号');
    return opened.handle;
  }

  private async invokeGoverned(input: GovernedInput): Promise<InvokeSuccess> {
    const opened = await this.acquire(input);
    if (opened.outcome === 'succeeded') return opened;
    try {
      return await opened.execute();
    } finally {
      opened.handle.close();
    }
  }

  private async acquire(input: GovernedInput) {
    const connector = this.options.registry.connectorOf(input.connectorId);
    if (!connector)
      throw new ConnectionInvokeError('connector_unknown', `连接器 ${input.connectorId} 未注册`);
    const denial = hostRequirementDenial(connector.hostRequirements, this.options.hostFacts);
    if (denial) throw new ConnectionInvokeError('host_unsupported', denial);
    const operation = connector.operations.find((entry) => entry.id === input.operationId);
    if (!operation)
      throw new ConnectionInvokeError(
        'operation_unknown',
        `连接器 ${input.connectorId} 没有操作 ${input.operationId}`
      );
    if (
      input.call.operationVersion !== undefined &&
      input.call.operationVersion !== operation.version
    )
      throw new ConnectionInvokeError('connector_operation_updated', '操作已更新，请重新发起', 409);
    const provider = this.requireProvider(connector);
    const assertRead = () => {
      if (connector.needsSecret && !this.options.permitsSecret?.(connector, provider))
        throw new ConnectionInvokeError('authorization_refused', '此操作未获凭据读取授权', 403);
      if (connector.bundlePermissionOnly || input.bundlePermission) {
        const proof = input.bundlePermission;
        if (
          !connector.bundlePermissionOnly ||
          !proof ||
          !input.validateResourceAuthority ||
          !input.connectionId ||
          input.linkId ||
          pluginPermissionConnectorId(
            proof.binding.installationId,
            proof.binding.packageDigest,
            proof.operation,
            proof.index
          ) !== connector.id
        )
          throw new ConnectionInvokeError('authorization_refused', '缺少插件的操作与资源授权', 403);
      }
      if (connector.applicationOnly && !input.applicationRequest)
        throw new ConnectionInvokeError('authorization_refused', '此能力须经原应用权限调用', 403);
      if (
        input.origin === 'job' &&
        (!connector.jobOperations?.includes(operation.id) || connector.needsSecret)
      )
        throw new ConnectionInvokeError('authorization_refused', '此操作不允许后台任务使用', 403);
      if (
        input.activity === 'application-read' &&
        (operation.effect !== 'none' || connector.needsSecret)
      )
        throw new ConnectionInvokeError(
          'authorization_refused',
          '此操作不能通过应用读取入口执行',
          403
        );
    };
    assertRead();
    const invocationLifetime = new AbortController();
    const signal = AbortSignal.any([
      invocationLifetime.signal,
      AbortSignal.timeout(operation.timeoutMs),
      ...(input.signal ? [input.signal] : []),
      ...[
        this.options.registry.connectorSignal(connector.id),
        this.options.registry.providerSignal(provider.id)
      ].filter((value): value is AbortSignal => value !== null)
    ]);
    const assertImplementation = (): void => {
      assertRead();
      if (signal.aborted) throw new ConnectionInvokeError('connector_canceled', '连接操作已停止');
      if (
        connector.operations.find((entry) => entry.id === input.operationId) !== operation ||
        (input.call.operationVersion !== undefined &&
          input.call.operationVersion !== operation.version)
      )
        throw new ConnectionInvokeError(
          'connector_operation_updated',
          '操作已更新，请重新发起',
          409
        );
      if (this.options.registry.connectorOf(connector.id) !== connector)
        throw new ConnectionInvokeError('connector_unknown', '连接器已卸载或更新');
      if (this.requireProvider(connector) !== provider)
        throw new ConnectionInvokeError('provider_missing', '提供方已卸载或更新');
    };
    assertImplementation();
    const scope = await this.scopeOf(input.principal);
    if (!scope)
      throw new ConnectionInvokeError(
        'connection_forbidden',
        input.principal.kind === 'device'
          ? '设备主体缺少归属映射，不能使用连接（本宿主未接入设备归属目录）'
          : '该主体没有归属范围，不能使用连接'
      );
    const checkProvider = await this.options.captureProviderUse?.(connector.provider, scope);
    const access = this.sessionAccess(input.principal, connector, operation);
    const guard = this.accountGuard(scope, provider.id, access);
    const resolve = () =>
      this.resolveFor(
        {
          scope,
          connectorId: input.connectorId,
          ...(input.connectionId ? { connectionId: input.connectionId } : {}),
          ...(input.linkId ? { linkId: input.linkId } : {}),
          ...(input.sessionRef ? { sessionRef: input.sessionRef } : {}),
          ...(input.projectRef ? { projectRef: input.projectRef } : {})
        },
        access
      );
    const resolved = input.resolveBinding
      ? await input.resolveBinding(resolve, guard.subjectOf)
      : await resolve();
    assertImplementation();
    if (resolved.kind === 'required')
      throw new ConnectionInvokeError(
        resolved.reason === 'host_unsupported' ? 'host_unsupported' : 'connection_required',
        `需要先建立或选择连接（${resolved.reason}）`
      );
    if (resolved.kind === 'remote') {
      if (input.principal.kind === 'agent-run')
        throw new ConnectionInvokeError(
          'authorization_offline',
          '远端连接尚未接入运行委托和固定链路，不能执行此运行'
        );
      if (input.validateResourceAuthority || input.attachments)
        throw new ConnectionInvokeError(
          'authorization_offline',
          '远端连接尚未接入应用和资源授权复验，不能执行此调用'
        );
      // §7.5.2：远端连接经 accountLinks 的远端调用通道执行；云端独立
      // 授权（设备主体代表已关联账号）。通道缺席时如实要求连接。
      if (!this.options.remoteInvoke)
        throw new ConnectionInvokeError(
          'connection_required',
          '该连接在远程宿主上；请先在本设备连接或建立链路'
        );
      await checkProvider?.();
      const remote = await this.options.remoteInvoke.invoke({
        scope,
        linkId: resolved.linkId,
        providerId: connector.provider,
        beforeSend: assertImplementation,
        ...(operation.effect !== 'none' && input.markEffectStarted
          ? { markEffectStarted: input.markEffectStarted }
          : {}),
        connectionId: resolved.connectionId,
        connectorId: input.connectorId,
        operationId: operation.id,
        ...(input.call.operationVersion ? { operationVersion: input.call.operationVersion } : {}),
        input: input.input,
        signal
      });
      if (operation.effect === 'none') await checkProvider?.();
      assertImplementation();
      return {
        outcome: 'succeeded' as const,
        output: remote.output,
        connection: remote.connection,
        decision: remote.decision
      };
    }
    const indexed = await this.options.store.connectionOf(resolved.connectionId);
    const service = indexed ? undefined : access;
    const connection = indexed ?? (await service?.read(resolved.connectionId));
    if (
      !connection ||
      connection.tenantId !== scope.tenantId ||
      connection.userId !== scope.userId ||
      connection.providerId !== connector.provider
    )
      throw new ConnectionInvokeError('connection_forbidden', '连接不存在或不属于当前归属');
    if (connection.status === 'revoked' || connection.status === 'revoke_pending')
      throw new ConnectionInvokeError('connection_reauth', '连接已断开或正在断开');
    const subject = guard.verify(connection);
    if (input.subject !== undefined && input.subject !== subject)
      throw new ConnectionInvokeError('connection_reauth', '该操作绑定的原账号已变更');
    const { authMethod, providerAppId, externalAccountId } = connection;
    if (connector.needsSecret && authMethod !== 'secret-input')
      throw new ConnectionInvokeError('authorization_refused', '此账号不允许读取凭据', 403);
    await this.assertModuleEnabled(provider, connection, connector, operation);
    if (connection.status === 'reauth_required')
      throw new ConnectionInvokeError('connection_reauth', '连接需要重新授权');
    if (provider.hooks.credentialSourceAllowed?.({ authMethod: connection.authMethod }) === false)
      throw new ConnectionInvokeError('connection_reauth', '此授权来源需要重新验证，请重新授权');
    if (connection.enabledOperations.length && !connection.enabledOperations.includes(operation.id))
      throw new ConnectionInvokeError('connection_scope', '该连接未启用此操作');
    assertCredentialIdentity(operation, provider, connection);
    const missing = operationScopes(operation, connection.grantedScopes).filter(
      (granted) => !connection.grantedScopes.includes(granted)
    );
    if (missing.length)
      throw new ConnectionInvokeError('connection_scope', `缺少提供方范围：${missing.join(', ')}`);

    // 统一授权端口：主体 × 操作资源类型 × 连接归属。
    const authorizationRequest: AuthorizationRequest = input.applicationRequest ?? {
      principal: input.principal,
      action: 'connector.invoke',
      resource: {
        type: operation.resourceType,
        id: connection.connectionId,
        scope: { tenantId: connection.tenantId, userId: connection.userId }
      },
      context: {
        ...(input.bundlePermission
          ? {
              pluginComponent: input.bundlePermission.binding,
              bundlePermission: {
                operation: input.bundlePermission.operation,
                index: input.bundlePermission.index,
                argumentsDigest: input.bundlePermission.argumentsDigest
              }
            }
          : {}),
        operation: operation.id,
        capabilityId: `connector.${connector.id}.${operation.id}`,
        ...(input.call.operationVersion ? { operationVersion: input.call.operationVersion } : {}),
        callId: input.call.callId,
        ...(input.call.nativeTool
          ? { nativeTool: input.call.nativeTool, argumentsDigest: input.call.argumentsDigest }
          : {}),
        ...(input.call.attemptId ? { attemptId: input.call.attemptId } : {}),
        ...(input.call.generation !== undefined ? { generation: input.call.generation } : {}),
        dataClasses: [...operation.dataClasses],
        ...(input.sessionRef ? { sessionId: input.sessionRef } : {}),
        ...(input.projectRef ? { projectId: input.projectRef } : {})
      }
    };
    const decision = await this.options.authorization.authorize(authorizationRequest);
    if (decision.effect !== 'allow')
      throw new ConnectionInvokeError(
        decision.effect === 'unavailable' ? 'authorization_offline' : 'authorization_refused',
        decision.effect === 'deny'
          ? decision.reason
          : decision.effect === 'unavailable'
            ? `授权权威不可用（${decision.reason}）`
            : decision.effect === 'step_up'
              ? '该操作需要先完成再次认证'
              : '该操作需要先获得审批',
        decisionStatus(decision.effect)
      );

    if (!validUntil(decision.expiresAt, this.now().getTime()))
      throw new ConnectionInvokeError('authorization_refused', '操作授权已过期');

    const boundary = new EffectBoundary(input.markEffectStarted);
    let egressFailure: Error | null = null;
    const credentialKeyOf = credentialKey('connection', connection.connectionId);
    const validateResourceAuthority = async (): Promise<void> => {
      if (!input.validateResourceAuthority) return;
      assertImplementation();
      try {
        await abortable(
          input.validateResourceAuthority({
            connection,
            operation,
            connector,
            provider,
            principal: input.principal,
            signal
          }),
          signal
        );
      } catch (error) {
        assertImplementation();
        if (error instanceof ConnectionInvokeError) throw error;
        throw new ConnectionInvokeError('authorization_refused', '应用或资源授权已失效', 403);
      }
      assertImplementation();
    };
    const restrictions = new Set<() => Promise<void>>();
    let grant: ConnectorExec['grant'];
    const validateCredentialAuthority = async (beforeRefresh = false) => {
      if (egressFailure) throw egressFailure;
      await checkProvider?.();
      assertImplementation();
      let resourceFailure: unknown;
      if (input.validateResourceAuthority) {
        try {
          await validateResourceAuthority();
        } catch (error) {
          resourceFailure = error;
        }
        // A suspended additional check must not bypass cancellation or make the
        // original grant/connection checks stale. Their refusal keeps precedence.
        assertImplementation();
      }
      for (const restrict of restrictions) await abortable(restrict(), signal);
      // The initial decision is not a lease on any principal, membership or policy.
      const live = await this.options.authorization.authorize(authorizationRequest);
      if (live.effect !== 'allow')
        throw new ConnectionInvokeError(
          live.effect === 'unavailable' ? 'authorization_offline' : 'authorization_refused',
          '操作授权已失效',
          decisionStatus(live.effect)
        );
      if (
        !validUntil(live.expiresAt, this.now().getTime()) ||
        live.policyVersion !== decision.policyVersion ||
        JSON.stringify(live.obligations) !== JSON.stringify(decision.obligations)
      )
        throw new ConnectionInvokeError('authorization_refused', '操作授权已更新，请重新调用');
      const current = service
        ? await service.read(connection.connectionId)
        : await this.options.store.connectionOf(connection.connectionId);
      if (!current || current.status !== 'active')
        throw new ConnectionInvokeError('connection_reauth', '连接已断开或需要重新授权');
      const disabled = await this.assertModuleEnabled(provider, current, connector, operation);
      if (provider.hooks.credentialSourceAllowed?.({ authMethod: current.authMethod }) === false)
        throw new ConnectionInvokeError('connection_reauth', '此授权来源需要重新验证，请重新授权');
      assertCredentialIdentity(operation, provider, current);
      if (
        current.tenantId !== scope.tenantId ||
        current.userId !== scope.userId ||
        current.providerId !== connector.provider ||
        current.connectionId !== resolved.connectionId ||
        current.authMethod !== authMethod ||
        current.providerAppId !== providerAppId ||
        current.externalAccountId !== externalAccountId ||
        connectionSubject(current) !== subject
      )
        throw new ConnectionInvokeError('connection_forbidden', '连接归属已改变');
      if (!validUntil(current.expiresAt, this.now().getTime(), beforeRefresh))
        throw new ConnectionInvokeError('connection_expired', '连接的授权已过期');
      if (
        (current.enabledOperations.length && !current.enabledOperations.includes(operation.id)) ||
        operationScopes(operation, current.grantedScopes).some(
          (scope) => !current.grantedScopes.includes(scope)
        )
      )
        throw new ConnectionInvokeError('connection_scope', '该连接未授权此操作');
      if (this.options.registry.connectorOf(connector.id) !== connector)
        throw new ConnectionInvokeError('connector_unknown', '连接器已卸载或更新');
      if (this.requireProvider(connector) !== provider)
        throw new ConnectionInvokeError('provider_missing', '提供方已卸载或更新');
      if (!validUntil(decision.expiresAt, this.now().getTime()))
        throw new ConnectionInvokeError('authorization_refused', '操作授权已过期');
      assertImplementation();
      if (resourceFailure) throw resourceFailure;
      // A nested tool may depend on a narrower grant than its enclosing operation.
      if (connector.includeGrant && !beforeRefresh) {
        const liveGrant = Object.freeze({
          grantedScopes: Object.freeze([...new Set(current.grantedScopes)].sort()),
          disabledModules: Object.freeze(disabled),
          enabledOperations: Object.freeze([...new Set(current.enabledOperations)].sort())
        });
        if (grant && JSON.stringify(grant) !== JSON.stringify(liveGrant))
          throw new ConnectionInvokeError('connection_scope', '连接权限已变更，请重新调用。');
        grant ??= liveGrant;
      }
      if (egressFailure) throw egressFailure;
      return { revision: current.credentialRevision, authorizationDecisionId: live.decisionId };
    };
    // An expired credential may be refreshed, but never before both authorities
    // admit this operation. Only this pre-refresh check tolerates its expiry.
    if (input.validateResourceAuthority) await validateCredentialAuthority(true);
    const now = this.now().getTime();
    if (!validUntil(connection.expiresAt, now)) {
      if (!validUntil(connection.expiresAt, now, true))
        throw new ConnectionInvokeError('connection_expired', '连接有效期无效，请重新授权');
      if (connector.includeGrant && !input.validateResourceAuthority)
        await validateCredentialAuthority(true);
      const refreshed = await this.options.refresh?.refresh({
        tenantId: connection.tenantId,
        connectionId: connection.connectionId,
        expectedRevision: connection.credentialRevision,
        signal
      });
      if (refreshed === null || refreshed === undefined)
        throw new ConnectionInvokeError('connection_expired', '连接的授权已过期，请重新授权');
    }
    const readSnapshot = async (): Promise<{
      credential: unknown;
      revision: number;
      authorizationDecisionId: string;
    }> => {
      const { revision } = await validateCredentialAuthority();
      const payload = await this.options.credentials.readRecord(
        connection.tenantId,
        credentialKeyOf
      );
      if (payload === undefined)
        throw new ConnectionInvokeError('connection_reauth', '连接凭据缺失，请重新授权');
      const live = await validateCredentialAuthority();
      if (live.revision !== revision)
        throw new ConnectionInvokeError('connection_reauth', '连接授权已更新，请重新调用');
      return { credential: payload, ...live };
    };
    const readCredential = async (): Promise<unknown> => (await readSnapshot()).credential;
    const egressScope = {
      tenantId: connection.tenantId,
      connectionId: connection.connectionId,
      provider,
      operation,
      call: input.call,
      authorizationDecisionId: decision.decisionId,
      onFailure: (error: EgressError) => {
        egressFailure = error;
      },
      obligations: decision.obligations,
      signal
    };
    const fetch = this.options.egress.bind({
      ...egressScope,
      ...(input.activity ? { activity: input.activity } : {}),
      markEffectStarted: () => {
        assertImplementation();
        boundary.mark();
      },
      credential: { read: readCredential, readSnapshot },
      ...(this.options.refresh ? { refresh: this.options.refresh } : {})
    });
    const close = () => {
      invocationLifetime.abort();
      fetch.close?.();
    };
    try {
      await validateCredentialAuthority();
      assertImplementation();
    } catch (error) {
      close();
      throw error;
    }
    const handle = Object.freeze({
      account: this.accountView(connection, provider),
      scopes: Object.freeze([...(grant?.grantedScopes ?? connection.grantedScopes)]),
      enabledOperations: Object.freeze([
        ...(grant?.enabledOperations ?? connection.enabledOperations)
      ]),
      fetch: async (resource: string | URL | Request, options?: RequestInit) => {
        assertImplementation();
        if (service || connector.needsSecret)
          throw new ConnectionInvokeError('authorization_refused', '该账号不允许直接网络访问');
        const request = new Request(resource, options);
        if (operation.effect === 'none' && !['GET', 'HEAD'].includes(request.method))
          throw new ConnectionInvokeError('authorization_refused', '此操作只允许读取');
        const response = await fetch(request);
        if (egressFailure) throw egressFailure;
        if (operation.effect === 'none') await validateCredentialAuthority();
        return response;
      },
      markEffectStarted: () => {
        assertImplementation();
        if (operation.effect === 'none')
          throw new ConnectionInvokeError('authorization_refused', '此操作只允许读取');
        boundary.mark();
      },
      close
    });
    const execute = async (): Promise<InvokeSuccess> => {
      let output: unknown;
      try {
        const catalogFetch = connector.publicCatalog
          ? bindPublicCatalogFetch(this.options.egress, connector.publicCatalog, {
              ...egressScope,
              validate: async () => {
                try {
                  return await validateCredentialAuthority();
                } catch (error) {
                  egressFailure =
                    error instanceof Error
                      ? error
                      : new ConnectionInvokeError('authorization_refused', '目录读取授权已失效');
                  throw egressFailure;
                }
              },
              currentDecisionId: (live) => live.authorizationDecisionId
            })
          : undefined;
        const files =
          input.call.runId !== null && operation.effect !== 'none' ? input.attachments : undefined;
        const read = files?.read;
        const publish = files?.publish;
        const attachments: ConnectorExec['attachments'] = {
          ...(read
            ? {
                read: async (id: string) => {
                  await validateCredentialAuthority();
                  const file = await read(id);
                  await validateCredentialAuthority();
                  return file;
                }
              }
            : {}),
          ...(publish
            ? {
                publish: async (file: import('./registry.js').ConnectorAttachment) => {
                  await validateCredentialAuthority();
                  assertImplementation();
                  boundary.mark();
                  return publish(file);
                }
              }
            : {})
        };
        const download = connector.attachmentDownload;
        const downloadAttachment =
          publish && download
            ? async (url: string) => {
                const target = new URL(url);
                if (!download.accepts(target))
                  throw new ConnectionInvokeError('authorization_refused', '附件来源未获许可');
                // The file service gets only its scoped signature. The audit stores the origin, never the URL.
                const anonymous = this.options.egress.bind({
                  ...egressScope,
                  provider: {
                    ...provider,
                    endpoints: { origins: [target.origin] },
                    hooks: {},
                    transport: download.transport,
                    redirectPolicy: 'manual'
                  },
                  credential: {
                    read: async () => {
                      await validateCredentialAuthority();
                      return null;
                    }
                  },
                  refresh: false
                });
                return runWithAuthorizedFetch(anonymous, () =>
                  anonymous(target.href, {
                    method: 'GET',
                    credentials: 'omit',
                    redirect: 'manual',
                    referrerPolicy: 'no-referrer',
                    signal
                  })
                );
              }
            : undefined;
        if (service) {
          output = await service.host.invoke(
            scope.tenantId,
            scope.userId,
            {
              connectorId: connector.id,
              connectionId: connection.connectionId,
              operations: [operation.id],
              expectedOwner: service.owner
            },
            operation.id,
            input.input as Record<string, unknown>,
            {
              signal,
              operationVersion: operation.version,
              revalidateRun: async () => {
                await validateCredentialAuthority();
              },
              markEffectStarted: () => {
                assertImplementation();
                boundary.mark();
              }
            }
          );
        } else
          output = await runWithAuthorizedFetch(catalogFetch ? [fetch, catalogFetch] : fetch, () =>
            abortable(
              connector.invoke(operation.id, input.input, {
                fetch,
                ...(connector.boundTool
                  ? {
                      accountDispatch: {
                        ...handle,
                        principal: input.principal,
                        restrict: (verify: () => Promise<void>) => {
                          restrictions.add(verify);
                        }
                      }
                    }
                  : {}),
                ...(files ? { attachments } : {}),
                ...(downloadAttachment ? { downloadAttachment } : {}),
                ...(catalogFetch ? { catalogFetch } : {}),
                signal,
                markEffectStarted: () => {
                  assertImplementation();
                  boundary.mark();
                },
                authority: input.call,
                ...(grant ? { grant } : {}),
                ...(connector.needsSecret
                  ? {
                      secret: async () => {
                        const payload = await readCredential();
                        assertImplementation();
                        if (!connector.marksOwnWrites) boundary.mark();
                        return payload;
                      }
                    }
                  : {})
              }),
              signal
            )
          );
        if (egressFailure) throw egressFailure;
        // A request admitted before revocation does not authorize publishing its
        // late read result. Keep write receipts on their existing effect boundary.
        if (operation.effect === 'none') await abortable(validateCredentialAuthority(), signal);
      } catch (error) {
        if (signal.aborted) throw new ConnectionInvokeError('connector_canceled', '连接操作已停止');
        if (service && error instanceof ConnectionError && error.code === 'connector_expired')
          throw new ConnectionInvokeError('connection_reauth', error.message, 409);
        if (error instanceof ConnectionInvokeError || error instanceof EgressError) throw error;
        throw new ConnectionInvokeError(
          'connector_invocation_failed',
          error instanceof Error ? error.message : '外部服务调用失败'
        );
      }
      const failure = connector.resultFailure?.(operation.id, output) ?? null;
      if (failure) {
        throw new ConnectionInvokeError('connector_invocation_failed', failure.message, undefined);
      }
      return { outcome: 'succeeded', output, connection: connectionViewOf(connection), decision };
    };
    return { handle, execute };
  }

  private requireProvider(connector: ConnectorDefinition) {
    const provider = this.options.registry.providerOf(connector.provider);
    if (!provider)
      throw new ConnectionInvokeError(
        'provider_missing',
        `提供方 ${connector.provider} 未注册（连接器不可用）`
      );
    return provider;
  }

  /** 当前归属可用的 active 连接（按提供方过滤并剔除过期）。 */
  private async listUsableConnections(
    scope: { tenantId: string; userId: string },
    connector: ConnectorDefinition
  ): Promise<readonly ConnectionIndexRecord[]> {
    const records = await this.options.store.listConnections(scope.tenantId, scope.userId, {
      providerId: connector.provider
    });
    const now = this.now().getTime();
    const refreshable =
      !!this.options.refresh &&
      !!this.options.registry.providerOf(connector.provider)?.hooks.refresh;
    return records.filter(
      (record) => record.status === 'active' && validUntil(record.expiresAt, now, refreshable)
    );
  }
}

function validUntil(expiresAt: string | null | undefined, now: number, allowExpired = false) {
  if (expiresAt === null || expiresAt === undefined) return true;
  const expiry = Date.parse(expiresAt);
  return Number.isFinite(now) && Number.isFinite(expiry) && (allowExpired || expiry > now);
}

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {});
    throw signal.reason;
  }
  let onAbort!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
