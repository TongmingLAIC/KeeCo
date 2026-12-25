import { Service, type Context, type Plugin } from '@keeco/cordis';
import type { CredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import {
  canonicalPluginContract,
  pluginAccountOperation,
  providerManifestOf,
  pluginContractOf,
  pluginEntryOf,
  isReleaseModule,
  principalScope,
  type AuthorizationRequest,
  type ConnectionIndexView,
  type Decision,
  type HostFacts,
  type Principal,
  type ResourceAuthority
} from '@keeco/contracts';
import type { ConnectionIndexRecord } from './connection-core-store.js';
import {
  ConnectionManagementGate,
  CONNECTION_APP_RESOURCE_TYPE,
  CONNECTION_ATTEMPT_RESOURCE_TYPE,
  CONNECTION_RESOURCE_TYPE,
  managementUnavailable
} from './management-authorization.js';
import {
  ConnectionsService,
  hasPersonalGrant,
  type PersonalConnectorDefinition,
  type ManagedConnectorProvider,
  type ConnectionsOptions
} from './connectors.js';
import {
  ConnectorRegistry,
  providerCatalog,
  type AuthMethodDefinition,
  type ConnectorDefinition,
  type ProviderCatalogView,
  type ProviderDefinition
} from './registry.js';
import type { ConnectionCoreStore } from './connection-core-store.js';
import type { EgressService } from './egress.js';
import { ConnectionAuthService } from './auth/engine.js';
import { LegacyConnectionMigrationService } from './legacy-migration-service.js';
import { ConnectionRevocationService, REVOKE_OPERATION } from './revocation.js';
import { ConnectionRefreshService } from './refresh.js';
import {
  ConnectionInvocationService,
  type ConnectionInvocationOptions,
  type DeviceOwnerScopeResolver,
  type InvokeAuthorizationPort,
  type RemoteInvokeChannel,
  type RemoteConnectionIndex
} from './resolve-invoke.js';

export { mountAccountProvider } from './account-provider.js';

function connectionIndexViewOf(record: ConnectionIndexRecord): ConnectionIndexView {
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

/**
 * 连接资源的默认评估器（§7.3/§7.4）：连接归属内的主体允许，归属外
 * 拒绝。设备主体没有自带范围：云端经组合根的归属映射判定（§7.5.3），
 * 映射缺席即拒绝。`agent-run` 主体由端口先做委托交集再落到这里。
 */
function ownerScopeEvaluator(
  authority: ResourceAuthority,
  deviceScope?: DeviceOwnerScopeResolver | null
) {
  return {
    authority,
    async evaluate(request: AuthorizationRequest): Promise<Decision> {
      let scope = principalScope(request.principal);
      if (!scope && request.principal.kind === 'device' && deviceScope)
        scope = await deviceScope.ownerScopeOf(request.principal);
      if (
        !scope ||
        scope.tenantId !== request.resource.scope.tenantId ||
        scope.userId !== request.resource.scope.userId
      ) {
        return {
          effect: 'deny',
          decisionId: newEntityId(),
          reason: 'connection_not_owner'
        };
      }
      return {
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'connections-owner-scope',
        expiresAt: null,
        obligations: [{ kind: 'audit' }]
      };
    }
  };
}

declare module '@keeco/cordis' {
  interface Context {
    connections: ConnectionsHost;
  }
}

/** 新模型装配面（§12 过渡期；全部可选，缺席时相应能力诚实不可用）。 */
export interface ConnectionsNewModelOptions {
  captureLegacyUse?: NonNullable<ConnectionsOptions['captureLegacyUse']>;
  captureProviderUse?: NonNullable<ConnectionInvocationOptions['captureProviderUse']>;
  /** 提供方/连接器/认证方式注册表；缺省新建空表。 */
  registry?: ConnectorRegistry;
  /** §5 核心存储；缺席时授权引擎不可用。 */
  coreStore?: ConnectionCoreStore | null;
  /** 出站网关；缺席时新模型调用面不可用。 */
  egress?: EgressService | null;
  /** 平台事实；缺席时按 web 桌面默认处理并如实标注。 */
  hostFacts?: HostFacts | null;
  /** 统一授权端口；缺席时 invoke 一律拒绝。 */
  authorization?: InvokeAuthorizationPort | null;
  /**
   * 评估器登记面（§4.2/§14-2）：连接器注册时把其操作资源类型的
   * “归属内默认允许”评估器接到端口。结构上等价于
   * `AuthorizationPortService`；权威与本宿主不符时登记拒绝。
   */
  evaluatorPort?: {
    readonly authority: import('@keeco/contracts').ResourceAuthority;
    evaluator(
      resourceType: string,
      evaluator: {
        readonly authority: import('@keeco/contracts').ResourceAuthority;
        evaluate(
          request: import('@keeco/contracts').AuthorizationRequest
        ): Promise<import('@keeco/contracts').Decision>;
      }
    ): () => void;
  } | null;
  /**
   * 设备主体 → 归属范围映射（§7.5.3，仅云端）：调用面与默认评估器共用；
   * 缺席时设备主体在连接资源上一律拒绝。
   */
  deviceScope?: DeviceOwnerScopeResolver | null;
  /** 可见远端连接索引（§7.5.1，仅设备端）；缺席时无本地连接即 required。 */
  remoteIndex?: RemoteConnectionIndex | null;
  /** 远端调用通道（§7.5.2，仅设备端）：remote 解析的执行通道。 */
  remoteInvoke?: RemoteInvokeChannel | null;
}

/** Cordis owns the registry. Providers own their registration, accounts outlive provider unload. */
export class ConnectionsHost extends Service {
  private live = true;
  private readonly connectorOwners = new WeakMap<ConnectorDefinition, object>();
  private readonly secretProviders = new WeakMap<ProviderDefinition, object>();
  private readonly secretAdapters = new WeakMap<ConnectorDefinition, ProviderDefinition>();
  ownsOperation(entry: object, connector: string, operation: string): boolean {
    const actual = this.registry.connectorOf(connector);
    return (
      !!actual &&
      this.connectorOwners.get(actual) === entry &&
      actual.operations.some((op) => op.id === operation)
    );
  }
  /** The core owner is mounted; individual providers/auth methods may still be unavailable. */
  get available(): boolean {
    return this.live;
  }

  readonly service: ConnectionsService;
  /** 新模型三个注册表（§4.3）；注册撤销随 Fiber。 */
  readonly registry: ConnectorRegistry;
  /** 授权尝试引擎；核心存储或出站网关缺席时为 null（连接对话框明确不可用）。 */
  readonly auth: ConnectionAuthService | null;
  /** 面向主体的 resolve/invoke；授权端口缺席时为 null（调用面诚实拒绝）。 */
  readonly invocation: ConnectionInvocationService | null;
  /**
   * 管理面授权门（任务 3）：attempts/operations/disconnect/apps 的每个
   * 动作先判定再读写。统一授权端口或核心存储缺席时为 null——管理面
   * 整体不可用，不是降级放行。
   */
  readonly management: ConnectionManagementGate | null;
  readonly legacyMigration: LegacyConnectionMigrationService | null;
  private readonly facts: HostFacts | null;
  private readonly core: ConnectionCoreStore | null;
  readonly revocations: ConnectionRevocationService | null;
  readonly refreshCoordinator: ConnectionRefreshService | null;
  private readonly evaluatorPort: ConnectionsNewModelOptions['evaluatorPort'];
  private readonly deviceScopeOf: DeviceOwnerScopeResolver | null;

  constructor(ctx: Context, options: ConnectionsOptions & ConnectionsNewModelOptions) {
    super(ctx, 'connections');
    this.service = new ConnectionsService(options);
    this.registry = options.registry ?? new ConnectorRegistry();
    this.facts = options.hostFacts ?? null;
    this.core = options.coreStore ?? null;
    this.evaluatorPort = options.evaluatorPort ?? null;
    this.deviceScopeOf = options.deviceScope ?? null;
    if (this.evaluatorPort) {
      // 断开撤销（§6 DELETE）与连接管理面（任务 3）都经统一授权端口判定：
      // 连接行/尝试行/个人应用是归属内资源，默认“归属内允许、归属外拒绝”；
      // 企业应用（connections.enterprise-app）不注册默认评估器——登记必须
      // 由组合根接入真实企业管理员评估器，缺评估器即 unavailable。
      this.ctx.effect(() => {
        const disposers: (() => void)[] = [];
        const register = (resourceType: string): void => {
          try {
            disposers.push(
              this.evaluatorPort!.evaluator(
                resourceType,
                ownerScopeEvaluator(this.evaluatorPort!.authority, options.deviceScope ?? null)
              )
            );
          } catch (error) {
            // 同类型重复注册抛错：先撤回本次已注册项再上抛（§2.3）。
            for (const dispose of disposers) dispose();
            throw error;
          }
        };
        register(REVOKE_OPERATION.resourceType);
        register(CONNECTION_RESOURCE_TYPE);
        register(CONNECTION_ATTEMPT_RESOURCE_TYPE);
        register(CONNECTION_APP_RESOURCE_TYPE);
        return () => {
          for (const dispose of disposers) dispose();
        };
      });
    }
    // 管理授权门复用连接条目已取得的统一授权端口（§4.2），组合根无须
    // 再传一次对象；核心存储用于把资源归属锚定在持久行上。
    this.management =
      options.authorization && options.coreStore
        ? new ConnectionManagementGate({
            authorization: options.authorization,
            store: options.coreStore,
            registry: this.registry
          })
        : null;
    // 工厂已解析凭据来源：null 表示本宿主确实没有凭据库（设备协议宿主）。
    const credentials = options.store ?? null;
    this.legacyMigration =
      credentials && options.coreStore?.migrateLegacyConnection && this.management
        ? new LegacyConnectionMigrationService({
            store: {
              migrateLegacyConnection: options.coreStore.migrateLegacyConnection.bind(
                options.coreStore
              )
            },
            credentials,
            registry: this.registry,
            management: this.management,
            hostFacts: options.hostFacts ?? null,
            identity: options
          })
        : null;
    this.revocations =
      credentials && options.coreStore && options.egress
        ? new ConnectionRevocationService({
            store: options.coreStore,
            credentials,
            registry: this.registry,
            egress: options.egress
          })
        : null;
    this.refreshCoordinator =
      credentials && options.coreStore && options.egress
        ? new ConnectionRefreshService({
            store: options.coreStore,
            credentials,
            registry: this.registry,
            egress: options.egress
          })
        : null;
    // 授权引擎需要：凭据服务 + 核心存储（尝试/连接行）+ 出站网关（端点调用）。
    this.auth =
      credentials && options.coreStore && options.egress
        ? new ConnectionAuthService({
            registry: this.registry,
            store: options.coreStore,
            credentials,
            egress: options.egress,
            hostFacts: options.hostFacts ?? WEB_HOST_FACTS
          })
        : null;
    // 调用面再需要：统一授权端口（缺失即拒绝，绝不默认放行）+ 平台事实。
    this.invocation =
      credentials &&
      options.coreStore &&
      options.egress &&
      options.hostFacts &&
      options.authorization
        ? new ConnectionInvocationService({
            registry: this.registry,
            permitsSecret: (adapter, provider) => this.secretAdapters.get(adapter) === provider,
            services: this.service,
            store: options.coreStore,
            credentials,
            egress: options.egress,
            hostFacts: options.hostFacts,
            authorization: options.authorization,
            ...(this.refreshCoordinator ? { refresh: this.refreshCoordinator } : {}),
            ...(options.deviceScope !== undefined ? { deviceScope: options.deviceScope } : {}),
            ...(options.captureProviderUse
              ? { captureProviderUse: options.captureProviderUse }
              : {}),
            ...(options.remoteIndex !== undefined ? { remoteIndex: options.remoteIndex } : {}),
            ...(options.remoteInvoke !== undefined ? { remoteInvoke: options.remoteInvoke } : {})
          })
        : null;
    ctx.effect(() => {
      const workers = [this.auth, this.revocations].filter((worker) => worker !== null);
      const scans = workers.map((worker) => {
        let recovery: Promise<void> | null = null;
        const recover = (): void => {
          if (recovery) return;
          recovery = worker
            .recoverPending()
            .catch(() => {
              ctx.logger('connections').warn('连接恢复暂不可用，将在下一次扫描重试');
            })
            .finally(() => {
              recovery = null;
            });
        };
        recover();
        const timer = setInterval(recover, 1_000);
        timer.unref();
        return { stop: () => clearInterval(timer), drain: () => recovery };
      });
      return async () => {
        this.live = false;
        for (const scan of scans) scan.stop();
        await Promise.all([
          this.auth?.close(),
          this.revocations?.close(),
          this.refreshCoordinator?.close()
        ]);
        await Promise.all(scans.map((scan) => scan.drain()));
        this.service.close();
      };
    }, 'connections-auth-recovery');
  }

  registerDevice(provider: ManagedConnectorProvider): () => void {
    return this.ctx.effect(() => this.service.registerAdapter(provider));
  }

  // ---- 新模型注册面（§4.3）：返回撤销函数，Fiber 释放即撤回 ----

  provider(def: ProviderDefinition): () => void {
    const declaration = pluginContractOf(this.ctx.fiber);
    if (declaration?.specVersion === '1.1') {
      const declared = declaration.connections?.find((c) => c.id === def.id);
      if (!declared || !('endpoints' in declared))
        throw Error('Undeclared Cordis provider: ' + def.id);
      const implementation: Pick<
        ProviderDefinition,
        'hooks' | 'productApp' | 'deviceAuthorizationClientAuth' | 'transport' | 'redirectPolicy'
      > = {
        hooks: def.hooks,
        ...(def.productApp ? { productApp: def.productApp } : {}),
        ...(def.deviceAuthorizationClientAuth
          ? { deviceAuthorizationClientAuth: def.deviceAuthorizationClientAuth }
          : {}),
        ...(def.transport ? { transport: def.transport } : {}),
        ...(def.redirectPolicy ? { redirectPolicy: def.redirectPolicy } : {})
      };
      const provider = { ...implementation, ...providerManifestOf(declared) };
      const entry = pluginEntryOf(this.ctx.fiber);
      return this.ctx.effect(() => {
        const dispose = this.registry.provider(provider);
        if (entry && declared.secret && isReleaseModule(this.ctx.fiber))
          this.secretProviders.set(provider, entry);
        return () => {
          this.secretProviders.delete(provider);
          dispose();
        };
      });
    }
    return this.ctx.effect(() => this.registry.provider(def));
  }

  connector(def: ConnectorDefinition): () => void {
    const declaration = pluginContractOf(this.ctx.fiber);
    const secretProvider = def.needsSecret && this.registry.providerOf(def.provider);
    if (def.needsSecret) {
      const provider =
        declaration?.specVersion === '1.1' &&
        declaration.connections?.find((row) => row.id === def.provider);
      if (
        !isReleaseModule(this.ctx.fiber) ||
        !provider ||
        !('secret' in provider) ||
        provider.secret !== true ||
        provider.authMethods.length !== 1 ||
        provider.authMethods[0] !== 'secret-input' ||
        !secretProvider ||
        this.secretProviders.get(secretProvider) !== pluginEntryOf(this.ctx.fiber)
      )
        throw Error('Connector secret access requires a trusted release declaration');
    }
    if (def.personalGrant && pluginEntryOf(this.ctx.fiber) && !isReleaseModule(this.ctx.fiber))
      throw Error('Personal credentials require a trusted module');
    if (declaration?.specVersion === '1.1') {
      const entry = pluginEntryOf(this.ctx.fiber);
      const declared = declaration.capabilities.flatMap((cap) => {
        const account = pluginAccountOperation(cap);
        return account?.connectorId === def.id && account.capability.entry === entry?.options.id
          ? [account]
          : [];
      });
      if (
        declared.some(
          ({ capability, operationId }) =>
            capability.availability !== 'host' && !def.operations.some((o) => o.id === operationId)
        )
      )
        throw Error('Connector operation inventory mismatch: ' + def.id);
      const operations = def.operations.map((operation) => {
        const account = declared.find((c) => c.operationId === operation.id);
        const cap = account?.capability;
        const perm = account?.permission;
        if (
          !cap ||
          !perm ||
          account.provider !== def.provider ||
          !cap.effect ||
          !cap.input ||
          cap.version !== operation.version ||
          perm.resourceType !== operation.resourceType ||
          cap.effect !== operation.effect ||
          canonicalPluginContract(cap.input) !== canonicalPluginContract(operation.inputSchema) ||
          canonicalPluginContract(cap.output) !== canonicalPluginContract(operation.outputSchema)
        )
          throw Error('Connector operation contract mismatch: ' + def.id + '.' + operation.id);
        const groups =
          operation.requiredScopeAlternatives?.map((g) => [
            ...new Set([...operation.requiredScopes, ...g])
          ]) ?? (operation.requiredScopes.length ? [operation.requiredScopes] : undefined);
        if (
          (cap.dataClasses &&
            canonicalPluginContract(cap.dataClasses) !==
              canonicalPluginContract(operation.dataClasses)) ||
          canonicalPluginContract(groups) !== canonicalPluginContract(perm.scopeAlternatives) ||
          canonicalPluginContract(operation.credentialIdentities) !==
            canonicalPluginContract(perm.identities)
        )
          throw Error('Connector operation permissions mismatch: ' + cap.id);
        return {
          ...operation,
          title: cap.title,
          description: cap.description ?? operation.description ?? cap.title,
          activity: cap.activity ?? 'tool',
          dataClasses: cap.dataClasses ?? operation.dataClasses,
          inputSchema: cap.input,
          ...(cap.output ? { outputSchema: cap.output } : {})
        };
      });
      const jobOperations = declared
        .filter((account) => account.job && account.provider === def.provider)
        .map((account) => account.operationId);
      def = { ...def, operations, jobOperations };
      if (entry) this.connectorOwners.set(def, entry);
    }
    // 连接器注册即把它各操作资源类型的评估器接到统一授权端口
    // （§4.2）：归属内默认允许、归属外拒绝；`agent-run` 由端口取交集。
    const port = this.evaluatorPort;
    // Installed domain implementations use the original application evaluator.
    // Registering an owner-scope evaluator here would create a second authority
    // and conflict when two source classifications implement the same operation.
    return this.ctx.effect(() => {
      const disposers = [this.registry.connector(def)];
      const release = () => {
        for (const dispose of disposers.reverse()) dispose();
      };
      try {
        if (secretProvider) {
          Object.freeze(def);
          this.secretAdapters.set(def, secretProvider);
          disposers.push(() => this.secretAdapters.delete(def));
        }
        if (hasPersonalGrant(def)) disposers.push(this.service.registerAdapter(def));
        if (port && !def.applicationOnly) {
          for (const resourceType of new Set(def.operations.map((op) => op.resourceType))) {
            disposers.push(
              port.evaluator(resourceType, ownerScopeEvaluator(port.authority, this.deviceScopeOf))
            );
          }
        }
        return release;
      } catch (error) {
        release();
        throw error;
      }
    });
  }

  authMethod(def: AuthMethodDefinition): () => void {
    // Fiber release also happens during normal host shutdown. Destructive
    // cancellation belongs to an explicit unload command, not this disposer.
    return this.ctx.effect(() => this.registry.authMethod(def));
  }

  /** `/api/v1/connections/providers` 的数据面；平台事实缺席时为空目录。 */
  providerCatalog(): readonly ProviderCatalogView[] {
    return this.facts ? providerCatalog(this.registry, this.facts) : [];
  }

  // ---- §6 路由数据面（归属内的连接管理） ----

  /** 当前归属可见的连接目录（含提供方标题；远端目录由宿主另行并入）。 */
  async listConnectionsFor(scope: {
    tenantId: string;
    userId: string;
  }): Promise<readonly (ConnectionIndexView & { providerTitle: string | null })[]> {
    if (!this.core) return [];
    const rows = await this.core.listConnections(scope.tenantId, scope.userId);
    return rows.map((row) => ({
      ...connectionIndexViewOf(row),
      providerTitle: this.registry.providerOf(row.providerId)?.title ?? null
    }));
  }

  /**
   * 打开/关闭操作（§6 PATCH operations）：先按持久连接行归属经统一授权
   * 端口判定，再写行。授权端口缺席即不可用（不降级为归属过滤放行）。
   */
  async updateConnectionOperations(
    principal: Principal,
    connectionId: string,
    enabledOperations: readonly string[]
  ): Promise<ConnectionIndexView | null> {
    if (!this.core) return null;
    await this.authorizeManagement(principal, connectionId, 'connection.update');
    const existing = await this.core.connectionOf(connectionId);
    if (!existing) return null;
    return connectionIndexViewOf(
      await this.core.updateConnection(connectionId, {
        enabledOperations: [...enabledOperations]
      })
    );
  }

  /** Persist local denial before remote revocation; retain credentials for recovery. */
  async disconnectConnection(
    principal: Principal,
    connectionId: string
  ): Promise<{ connectionId: string; status: string } | null> {
    if (!this.core) return null;
    await this.authorizeManagement(principal, connectionId, 'connection.disconnect');
    const pending = await this.core.beginRevocation(connectionId);
    if (!pending) return null;
    if (pending.status === 'revoked') return { connectionId, status: pending.status };
    const result = this.revocations ? await this.revocations.process(connectionId) : pending;
    return result ? { connectionId, status: result.status } : null;
  }

  /** 管理动作的判定：门缺席即整体不可用；持久行归属由门内部锚定。 */
  private async authorizeManagement(
    principal: Principal,
    connectionId: string,
    action: 'connection.update' | 'connection.disconnect'
  ): Promise<void> {
    if (!this.management) throw managementUnavailable();
    await this.management.authorizeConnection(principal, connectionId, action);
  }

  managementPort<Port extends object>(connectorId: string): Port {
    return this.service.managementPort<Port>(connectorId);
  }

  catalog(...args: Parameters<ConnectionsService['catalog']>) {
    return this.service.catalog(...args);
  }
  connect(...args: Parameters<ConnectionsService['connect']>) {
    return this.service.connect(...args);
  }
  list(...args: Parameters<ConnectionsService['list']>) {
    return this.service.list(...args);
  }
  listServices(...args: Parameters<ConnectionsService['listServices']>) {
    return this.service.listServices(...args);
  }
  select(...args: Parameters<ConnectionsService['select']>) {
    return this.service.select(...args);
  }
  authorizeUse(...args: Parameters<ConnectionsService['authorizeUse']>) {
    return this.service.authorizeUse(...args);
  }
  invoke(...args: Parameters<ConnectionsService['invoke']>) {
    return this.service.invoke(...args);
  }
  refresh(...args: Parameters<ConnectionsService['refresh']>) {
    return this.service.refresh(...args);
  }
  updateCredential(...args: Parameters<ConnectionsService['updateCredential']>) {
    return this.service.updateCredential(...args);
  }
  grantOperations(...args: Parameters<ConnectionsService['grantOperations']>) {
    return this.service.grantOperations(...args);
  }
  disconnect(...args: Parameters<ConnectionsService['disconnect']>) {
    return this.service.disconnect(...args);
  }
}

/** 平台事实缺席时的保守缺省（Web 形态）；只为授权引擎的可用性判定服务。 */
/** Web 宿主的平台事实（保守缺省；桌面/移动由各自组合根如实声明）。 */
export const WEB_HOST_FACTS: HostFacts = {
  profile: 'web',
  platform: 'linux',
  arch: 'arm64',
  publicIngress: true,
  loopbackCallback: true,
  keystore: 'server-kms',
  clis: {}
};

export function createConnectionsPlugin(
  options: {
    /** Override only for an explicit host storage policy. Defaults to the shared ctx.credentials. */
    store?: CredentialStore | null;
    resolveAccountId?: ConnectionsOptions['resolveAccountId'];
    resolveOwnerId?: ConnectionsOptions['resolveOwnerId'];
    legacyOwner?: ConnectionsOptions['legacyOwner'];
  } & ConnectionsNewModelOptions
): Plugin.Object {
  return {
    name: 'keeco-connections',
    inject: options.store === undefined ? ['credentials'] : [],
    apply(ctx) {
      new ConnectionsHost(ctx, {
        // 凭据来源在此解析：null 必须显式下传，构造器不再回读 ctx.credentials
        //（无 inject 的宿主读它会直接抛错）。
        store: options.store === null ? null : (options.store ?? ctx.credentials),
        ...(options.resolveAccountId ? { resolveAccountId: options.resolveAccountId } : {}),
        ...(options.resolveOwnerId ? { resolveOwnerId: options.resolveOwnerId } : {}),
        ...(options.legacyOwner ? { legacyOwner: options.legacyOwner } : {}),
        ...(options.captureLegacyUse ? { captureLegacyUse: options.captureLegacyUse } : {}),
        ...(options.registry !== undefined ? { registry: options.registry } : {}),
        ...(options.coreStore !== undefined ? { coreStore: options.coreStore } : {}),
        ...(options.egress !== undefined ? { egress: options.egress } : {}),
        ...(options.hostFacts !== undefined ? { hostFacts: options.hostFacts } : {}),
        ...(options.authorization !== undefined ? { authorization: options.authorization } : {}),
        ...(options.evaluatorPort !== undefined ? { evaluatorPort: options.evaluatorPort } : {}),
        ...(options.deviceScope !== undefined ? { deviceScope: options.deviceScope } : {}),
        ...(options.captureProviderUse ? { captureProviderUse: options.captureProviderUse } : {}),
        ...(options.remoteIndex !== undefined ? { remoteIndex: options.remoteIndex } : {}),
        ...(options.remoteInvoke !== undefined ? { remoteInvoke: options.remoteInvoke } : {})
      });
    }
  };
}

/** Use from service plugins. Unloading this fiber immediately retracts its provider. */
export function createConnectorPlugin(
  adapter: PersonalConnectorDefinition | ManagedConnectorProvider
): Plugin.Object {
  return {
    name: `keeco-connector-${adapter.id}`,
    inject: ['connections'],
    apply(ctx) {
      if ('personalGrant' in adapter) ctx.connections.connector(adapter);
      else ctx.connections.registerDevice(adapter);
    }
  };
}

/**
 * 认证方式条目（§12 `@keeco/connections/auth-*`）：`apply` 中注册，
 * Fiber 释放即撤回。`name` 用条目模块名。
 */
export function createAuthMethodPlugin(
  name: string,
  definition: AuthMethodDefinition
): Plugin.Object {
  return {
    name,
    inject: ['connections'],
    apply(ctx) {
      ctx.effect(() => ctx.connections.authMethod(definition));
    }
  };
}
