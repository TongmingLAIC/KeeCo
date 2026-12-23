import type {
  AuthMethodId,
  NativeToolDispatchReference,
  AuthStep,
  AuthStepInput,
  ClientType,
  ConnectorFailure,
  DataClass,
  HostFacts,
  HostRequirements,
  OperationManifest,
  Principal,
  ProviderAppView,
  ProviderManifest
} from '@keeco/contracts';
import type { ConnectorAdapter, ConnectorInvokeContext } from './connectors.js';

/**
 * 连接器注册表（2026-10-30 身份、设备与连接器的插件设计 §4.3–§4.4）。
 *
 * 三个注册函数都返回撤销函数（§2.3）：插件在 `apply` 中
 * `ctx.effect(() => ctx.connections.provider(def))`，Fiber 释放即撤回。
 * 同一 id 重复注册抛错，后注册的条目加载失败，状态中显示冲突。
 */

/** 出站网关签发的受限 fetch：只能访问提供方声明的来源。 */
export interface AuthorizedFetch {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /** 静态声明的来源；动态连接来源仍在每次请求时校验，不含凭据。 */
  readonly boundOrigins: readonly string[];
  /** Drain owned requests and surface audit failure even when a connector catches fetch errors. */
  settle?(): Promise<void>;
  /** Revoke this capability and abort its accepted requests. */
  close?(): void;
}

/** 封存的调用权威事实：运行、调用、幂等键；来自账本，不接受客户端输入。 */
export interface SealedCallAuthority {
  readonly nativeTool?: NativeToolDispatchReference;
  readonly argumentsDigest?: string;
  readonly runId: string;
  readonly callId: string;
  readonly attemptId?: string;
  readonly generation?: number;
  readonly idempotencyKey?: string;
  /** Operation version pinned by the run ledger; never taken from tool arguments. */
  readonly operationVersion?: string;
}

/** A human application request has an audit correlation, never a fabricated Run. */
export interface ApplicationReadAuthority extends Omit<SealedCallAuthority, 'runId'> {
  readonly runId: null;
}
export type ConnectorCallAuthority = SealedCallAuthority | ApplicationReadAuthority;

export type ProviderRefreshResult =
  | {
      readonly kind: 'refreshed';
      readonly credential: unknown;
      readonly grantedScopes: readonly string[];
      readonly expiresAt: string | null;
    }
  | { readonly kind: 'expired' | 'unavailable' };

export interface ProviderDefinitionHooks {
  /** A registered host command identifier, never a command line from the client. */
  readonly cliCommand?: string;
  /** Historical OAuth scopes do not opt an account into newly introduced effects. */
  readonly defaultDisabledModules?: readonly string[];
  /** Only an explicitly enabled parent can lift a child's default denial. */
  readonly defaultModuleParent?: (
    module: string,
    disabledModules: readonly string[]
  ) => string | undefined;
  permissionModule?(operation: string, connectorId: string): string | undefined;
  /** Pure classification of the original authentication method. Unknown kinds
   * cannot replace an existing connection; callers must authorize a new one. */
  credentialIdentityKind?(input: { readonly authMethod: string }): 'user' | 'app' | null;
  /** Trusted runtime policy for credential provenance, separate from advertised
   * authentication methods. A rejected historical credential requires explicit
   * reauthorization; its encrypted record is retained. */
  credentialSourceAllowed?(input: { readonly authMethod: string }): boolean;
  /** Provider-specific proof of a credential's external identity. The host still
   * checks owner, application binding, admission, expiry and lifecycle. */
  credentialReferenceIdentityAllowed?(input: {
    readonly identityKind: 'user' | 'app';
    readonly clientId: string;
    readonly subject: string;
    readonly tenantKey: string;
    readonly expiresAt: string | null;
    readonly grantedScopes: readonly string[];
  }): boolean;
  /** Exact legacy connector IDs accepted by the sealed application mapper. */
  readonly legacyPersonalApplicationConnectors?: readonly string[];
  /** Explicit migration of a sealed legacy grant; never an authorization result. */
  legacyPersonalApplication?(input: {
    connectorId: string;
    authorizationMethod: string | undefined;
    credential: unknown;
  }): {
    clientId: string;
    clientSecret: string;
    subject: string;
    tenantKey: string;
    label: string;
    authMethod: string;
  } | null;
  /** Trusted extraction during authentication only; never return secrets or credential fingerprints. */
  connectionLabel?(credential: unknown, account: { subject: string; label: string }): string;
  /** Check the binding before an app-password renewal can contact a replacement endpoint. */
  sameSecretAccount?(stored: unknown, submitted: Record<string, unknown>): boolean;
  validateOAuthRequest?(redirectUri: string, requestedScopes: readonly string[]): void;
  canonicalOAuthScopes?(grantedScopes: readonly string[]): string[];
  /** Exact connection origins derived inside the trusted owner; never exposed to connector code. */
  connectionOrigins?(credential: unknown): readonly string[];

  /** Only trusted providers receive the encrypted store's decoded credential. */
  refresh?(input: {
    /** Shared refresh owner lifetime; one cancelled waiter cannot cancel others. */
    readonly signal: AbortSignal;
    readonly authMethod: string;
    readonly connectionId: string;
    readonly providerAppId: string | null;
    readonly credential: unknown;
    readonly app: { readonly clientId: string; readonly clientSecret: string | null } | null;
    readonly grantedScopes: readonly string[];
    readonly fetch: AuthorizedFetch;
  }): Promise<ProviderRefreshResult>;
  /**
   * 授权成功后读取外部账号事实；`subject` 是提供方上的稳定主体标识。
   * 没有 userinfo 端点的提供方（CLI / PAT 形态）可省略：引擎改用认证
   * 方式留在尝试秘密里的 `subject` / `label`。
   */
  accountInfo?(
    fetch: AuthorizedFetch,
    context: ProviderAccountInfoContext
  ): Promise<{
    subject: string;
    label: string;
    tenantKey?: string;
  }>;
  /** 断开时撤销；失败由连接进入 revoke_pending，不静默。 */
  revoke?(fetch: AuthorizedFetch): Promise<void>;
  /** 凭据注入；默认 `Authorization: Bearer <token>`。 */
  injectCredential?(credential: unknown, request: Request): Request;
  /**
   * 认证方式返回的原始凭据到存储形态的归一（过渡桥 §13）：旧适配器
   * 期望自己的凭据形状（如 `{provider, token, login, externalAccountId}`）。
   * 缺省原样存储。仅树内受信提供方实现；机密客户端秘密只在这里
   * 短暂出现，随凭据记录加密落盘。
   */
  buildCredential?(
    credential: Record<string, unknown>,
    info: {
      subject: string;
      label: string;
      tenantKey?: string;
      readonly authMethod: string;
      readonly grantedScopes: readonly string[];
      readonly expiresAt: string | null;
      readonly signal: AbortSignal;
      app: { clientId: string; clientSecret: string | null } | null;
    }
  ): Promise<Record<string, unknown>> | Record<string, unknown>;
}

/** Facts from the original durable attempt and the token exchange, never UI input.
 * The bound fetch injects the credential; this context contains no token or app secret. */
export interface ProviderAccountInfoContext {
  readonly attemptId: string;
  readonly authMethod: string;
  readonly app: ProviderAppView | null;
  readonly requestedScopes: readonly string[];
  readonly grantedScopes: readonly string[];
  readonly expiresAt: string | null;
  readonly signal: AbortSignal;
}

/** Host transport preparation does DNS/body work only, without sending a business request. */
export interface EgressTransport {
  prepare(request: Request): Promise<{
    /** Start sending synchronously; no asynchronous preparation after the gateway's final authority check. */
    send(request: Request): Promise<Response>;
  }>;
}

/** 提供方定义（树内受信）；数据面即 `ProviderManifest`。 */
export interface ProviderDefinition extends ProviderManifest {
  /** Trusted device authorization endpoint authentication; token exchange uses client_secret_post. */
  readonly deviceAuthorizationClientAuth?: 'basic' | 'body';
  /** Product IDs and callback addresses come only from the trusted host. */
  readonly productApp?: {
    readonly clientId: string;
    readonly clientType: 'public';
    readonly redirectUris?: readonly string[];
  };
  readonly hooks: ProviderDefinitionHooks;
  /** Trusted runtime capabilities, omitted from the browser manifest. */
  readonly transport?: EgressTransport;
  readonly redirectPolicy?: 'manual';
}

/** 连接器定义：一组操作实现，绑定到某个提供方。 */
export interface ConnectorDefinition {
  readonly id: string;
  readonly provider: string;
  readonly version: string;
  readonly hostRequirements?: HostRequirements;
  readonly operations: readonly OperationManifest[];
  /** Allow the connector to narrow its tool set using the selected connection's live grant. */
  readonly includeGrant?: boolean;
  /** Independent anonymous read channel. Its origin is never added to credentialed egress. */
  readonly publicCatalog?: { readonly baseUrl: string; readonly transport: EgressTransport };
  /** A provider's private, signed file endpoint. Never receives connection credentials. */
  readonly attachmentDownload?: {
    readonly accepts: (url: URL) => boolean;
    readonly transport: EgressTransport;
  };
  /** 只允许受信内置包（如 CLI 托管）读取秘密。 */
  readonly needsSecret?: boolean;
  /** The connector calls markEffectStarted itself before its first external write. Without
   * this, reading the secret already counts as a possible write. */
  readonly marksOwnWrites?: boolean;
  /** Only this exact host adapter may use its own web-authorized accounts in a Run. */
  readonly sessionAccountAdapter?: ConnectorAdapter;
  /** Domain implementation owned by an installed application. Never offered as
   * a standalone connector tool or invoked through generic connector authority. */
  readonly applicationOnly?: boolean;
  /** Explicit opt-in for bounded, user-configured synchronization in the trusted host.
   * Neither HTTP connector calls nor tool dispatch can select this path. */
  readonly applicationSyncOperations?: readonly string[];
  readonly bundlePermissionOnly?: boolean;
  resultFailure?(operation: string, output: unknown): ConnectorFailure | null;
  invoke(operation: string, input: unknown, exec: ConnectorExec): Promise<unknown>;
}

export interface ConnectorAttachment {
  readonly name: string;
  readonly mediaType: string;
  readonly content: Uint8Array;
}
/** One trusted Run attachment, never a filesystem capability. */
export interface ConnectorAttachments {
  read?(attachmentId: string): Promise<ConnectorAttachment>;
  publish?(file: ConnectorAttachment): Promise<{ attachmentId: string }>;
}

/** 调用执行环境；凭据只经出站网关注入，连接器拿不到令牌本体。 */
export interface ConnectorExec {
  readonly attachments?: ConnectorAttachments;
  readonly downloadAttachment?: (url: string) => Promise<Response>;
  readonly grant?: {
    readonly grantedScopes: readonly string[];
    readonly disabledModules: readonly string[];
    readonly enabledOperations: readonly string[];
  };
  /** 只能访问 provider.endpoints.origins。 */
  readonly fetch: AuthorizedFetch;
  readonly catalogFetch?: AuthorizedFetch;
  readonly signal: AbortSignal;
  /** 沿用现有写边界。 */
  markEffectStarted(): void;
  /** 运行、调用、幂等键。 */
  readonly authority: ConnectorCallAuthority;
  /** 仅 needsSecret 连接器可用。 */
  secret?(): Promise<unknown>;
}

export interface AuthMethodDefinition {
  /** 'device-code' | 'oauth-pkce' | 'secret-input' | 'cli' | 'mcp'。 */
  readonly id: AuthMethodId | (string & {});
  available(provider: ProviderDefinition, app: ProviderAppView | null, host: HostFacts): boolean;
  begin(attempt: AttemptHandle): Promise<AuthStep>;
  continue(attempt: AttemptHandle, input: AuthStepInput): Promise<AuthStep | AuthResult>;
  /**
   * 服务端驱动轮询（设备码）；由引擎按步骤里的间隔调用，凭租约防
   * 多进程重复轮询。没有轮询语义的方式不实现。
   */
  poll?(attempt: AttemptHandle): Promise<AuthStep | AuthResult>;
  cancel?(attempt: AttemptHandle): Promise<void>;
}

/** 认证方式返回的完成事实；凭据由 connections 写入，方式不自行保存。 */
export interface AuthResult {
  kind: 'completed';
  credential: unknown;
  grantedScopes: string[];
  expiresAt: string | null;
}

/** 一次进行中的授权尝试的句柄；秘密经凭据服务隔离存放。 */
export interface AttemptHandle {
  /** Engine lifetime for this operation, including explicit attempt cancellation. */
  readonly signal: AbortSignal;
  readonly id: string;
  readonly provider: ProviderDefinition;
  readonly app: ProviderAppView | null;
  readonly requestedScopes: readonly string[];
  /** Current durable public step, so polling can preserve expiry and backoff across recovery. */
  readonly step?: AuthStep;
  /** 只能访问提供方端点，未带用户凭据。 */
  readonly fetch: AuthorizedFetch;
  /** 设备码、PKCE verifier 等；存于 credentials 的 connection-attempt/<id>。 */
  putSecret(key: string, value: unknown): Promise<void>;
  getSecret(key: string): Promise<unknown>;
}

export class ConnectorRegistryError extends Error {
  constructor(
    readonly code: 'connector_registry_conflict' | 'connector_registry_invalid',
    message: string
  ) {
    super(message);
    this.name = 'ConnectorRegistryError';
  }
}

const IDENTIFIER = /^[a-z][a-z0-9-]*$/;

export interface RegisteredProviderEntry {
  readonly provider: ProviderDefinition;
  /** 本宿主上引用该提供方的连接器（跨条目只保存 id）。 */
  readonly connectorIds: readonly string[];
}

/**
 * 提供方 / 连接器 / 认证方式三个注册表。注册表只保存定义与撤销
 * 令牌；授权、范围、出站与审批在服务层逐次核验（§2.7 缺失即拒绝）。
 */
export class ConnectorRegistry {
  private readonly providers = new Map<
    string,
    { def: ProviderDefinition; token: object; lifetime: AbortController }
  >();
  private readonly connectors = new Map<
    string,
    { def: ConnectorDefinition; token: object; lifetime: AbortController }
  >();
  private readonly authMethods = new Map<
    string,
    { def: AuthMethodDefinition; token: object; lifetime: AbortController }
  >();

  private register<T>(
    map: Map<string, { def: T; token: object; lifetime: AbortController }>,
    kind: string,
    id: string,
    def: T
  ): () => void {
    if (!IDENTIFIER.test(id))
      throw new ConnectorRegistryError(
        'connector_registry_invalid',
        `${kind} id must be a lowercase identifier`
      );
    if (map.has(id))
      throw new ConnectorRegistryError(
        'connector_registry_conflict',
        `${kind} "${id}" is already registered`
      );
    const token = {};
    map.set(id, { def, token, lifetime: new AbortController() });
    return () => {
      const current = map.get(id);
      if (current && current.token === token) {
        map.delete(id);
        current.lifetime.abort(new Error('Connector registration withdrawn'));
      }
    };
  }

  provider(def: ProviderDefinition): () => void {
    if (!def || typeof def.id !== 'string' || typeof def.title !== 'string')
      throw new ConnectorRegistryError(
        'connector_registry_invalid',
        'provider definition is malformed'
      );
    if (
      def.applicationRequired === false &&
      (def.authMethods.length !== 1 || def.authMethods[0] !== 'secret-input')
    )
      throw new ConnectorRegistryError(
        'connector_registry_invalid',
        'Application-free providers must use secret-input'
      );
    if (def.secretInput) {
      const fields = def.secretInput.fields;
      if (
        !Array.isArray(fields) ||
        fields.length === 0 ||
        fields.length > 32 ||
        fields.some(
          (field) =>
            !field ||
            typeof field.name !== 'string' ||
            !/^[a-z][a-zA-Z0-9_]*$/.test(field.name) ||
            ['constructor', 'prototype'].includes(field.name) ||
            typeof field.label !== 'string' ||
            !field.label.trim() ||
            typeof field.secret !== 'boolean'
        ) ||
        new Set(fields.map((field) => field.name)).size !== fields.length
      )
        throw new ConnectorRegistryError(
          'connector_registry_invalid',
          'Invalid provider secret-input fields'
        );
    }
    for (const origin of def.endpoints.origins) {
      try {
        new URL(origin);
      } catch {
        throw new ConnectorRegistryError(
          'connector_registry_invalid',
          `provider "${def.id}" declares a non-URL origin "${origin}"`
        );
      }
    }
    return this.register(this.providers, 'provider', def.id, def);
  }

  connector(def: ConnectorDefinition): () => void {
    if (!def || typeof def.id !== 'string' || typeof def.provider !== 'string')
      throw new ConnectorRegistryError(
        'connector_registry_invalid',
        'connector definition is malformed'
      );
    const seen = new Set<string>();
    for (const operation of def.operations ?? []) {
      if (!IDENTIFIER.test(operation.id) || seen.has(operation.id))
        throw new ConnectorRegistryError(
          'connector_registry_invalid',
          `connector "${def.id}" operations must have unique lowercase identifiers`
        );
      seen.add(operation.id);
      if (
        operation.requiredScopeAlternatives !== undefined &&
        (!Array.isArray(operation.requiredScopeAlternatives) ||
          !operation.requiredScopeAlternatives.length ||
          operation.requiredScopeAlternatives.some(
            (group) =>
              !Array.isArray(group) ||
              !group.length ||
              group.some((scope) => typeof scope !== 'string' || !scope.trim())
          ))
      )
        throw new ConnectorRegistryError(
          'connector_registry_invalid',
          'invalid scope alternatives'
        );
      if (
        operation.credentialIdentities !== undefined &&
        (!Array.isArray(operation.credentialIdentities) ||
          !operation.credentialIdentities.length ||
          operation.credentialIdentities.some((kind) => kind !== 'user' && kind !== 'app'))
      )
        throw new ConnectorRegistryError(
          'connector_registry_invalid',
          'invalid credential identities'
        );
    }
    return this.register(this.connectors, 'connector', def.id, def);
  }

  authMethod(def: AuthMethodDefinition): () => void {
    if (!def || typeof def.id !== 'string')
      throw new ConnectorRegistryError(
        'connector_registry_invalid',
        'auth method definition is malformed'
      );
    return this.register(this.authMethods, 'auth method', def.id, def);
  }

  providerOf(id: string): ProviderDefinition | null {
    return this.providers.get(id)?.def ?? null;
  }

  connectorOf(id: string): ConnectorDefinition | null {
    return this.connectors.get(id)?.def ?? null;
  }

  connectorSignal(id: string): AbortSignal | null {
    return this.connectors.get(id)?.lifetime.signal ?? null;
  }

  providerSignal(id: string): AbortSignal | null {
    return this.providers.get(id)?.lifetime.signal ?? null;
  }

  authMethodOf(id: string): AuthMethodDefinition | null {
    return this.authMethods.get(id)?.def ?? null;
  }

  providersAll(): readonly ProviderDefinition[] {
    return [...this.providers.values()].map((entry) => entry.def);
  }

  connectorsAll(): readonly ConnectorDefinition[] {
    return [...this.connectors.values()].map((entry) => entry.def);
  }

  authMethodsAll(): readonly AuthMethodDefinition[] {
    return [...this.authMethods.values()].map((entry) => entry.def);
  }

  /** 引用某提供方的连接器；提供方未注册时结果为空（provider_missing）。 */
  connectorsOfProvider(providerId: string): readonly ConnectorDefinition[] {
    return this.connectorsAll().filter((def) => def.provider === providerId);
  }
}

/** 宿主要求与平台事实的核对；不可用时保留条目并给出原因（§9）。 */
export function hostRequirementDenial(
  requirements: HostRequirements | undefined,
  host: HostFacts
): string | null {
  if (!requirements) return null;
  if (requirements.platform && !requirements.platform.includes(host.platform))
    return `此设备平台不可用（需要 ${requirements.platform.join(' / ')}）`;
  if (requirements.arch && !requirements.arch.includes(host.arch))
    return `此设备架构不可用（需要 ${requirements.arch.join(' / ')}）`;
  if (requirements.cli && !host.clis[requirements.cli.name]) return '此设备未安装所需的命令行工具';
  return null;
}

export interface ProviderCatalogConnectorView {
  readonly connectorId: string;
  readonly providerId: string;
  readonly version: string;
  readonly operations: readonly OperationManifest[];
  readonly available: boolean;
  readonly reason: string | null;
  /** Availability only; migration still proves ownership and checks management policy. */
  readonly legacyMigrationAvailable: boolean;
}

export interface ProviderCatalogView {
  readonly providerId: string;
  readonly title: string;
  readonly manifest: ProviderManifest;
  readonly connectors: readonly ProviderCatalogConnectorView[];
  readonly authMethods: readonly { id: string; available: boolean }[];
  /**
   * 本宿主上可登记的个人应用客户端形态：按提供方声明的
   * appTypes/clientTypes 与宿主 profile 推导。提供方不开放个人应用时
   * 为空数组（不假称可登记）；桌面仅在受信宿主提供实时密钥环凭据服务时包含 confidential；移动端不开放。
   * 产品应用是受信配置，不在
   * 这个字段里表达可用性。
   */
  readonly personalAppClientTypes: readonly ClientType[];
  readonly available: boolean;
  readonly reason: string | null;
}

/**
 * `/api/v1/connections/providers` 的数据面：提供方、连接器、可用认证
 * 方式，以及本宿主上的可用性和原因。是否已有连接不影响可见性。
 */
export function providerCatalog(
  registry: Pick<
    ConnectorRegistry,
    'providersAll' | 'connectorsOfProvider' | 'authMethodOf' | 'providerOf'
  >,
  host: HostFacts
): readonly ProviderCatalogView[] {
  return registry.providersAll().map((provider) => {
    const connectors: ProviderCatalogConnectorView[] = registry
      .connectorsOfProvider(provider.id)
      .filter((connector) => !connector.bundlePermissionOnly)
      .map((connector) => {
        const denial = hostRequirementDenial(connector.hostRequirements, host);
        return {
          connectorId: connector.id,
          providerId: connector.provider,
          version: connector.version,
          operations: structuredClone(connector.operations) as OperationManifest[],
          available: denial === null,
          reason: denial,
          legacyMigrationAvailable:
            denial === null &&
            connector.version === '2.0.0' &&
            ((connector.id === 'http-request' &&
              provider.applicationRequired === false &&
              provider.authMethods.includes('secret-input')) ||
              (Boolean(provider.hooks.legacyPersonalApplication) &&
                provider.hooks.legacyPersonalApplicationConnectors?.includes(connector.id) ===
                  true &&
                personalAppClientTypesOn(provider, host).includes('confidential')))
        };
      });
    const authMethods = provider.authMethods.map((id) => {
      const method = registry.authMethodOf(id);
      return {
        id,
        available:
          method !== null &&
          method.available(
            provider,
            provider.applicationRequired === false ? null : productAppView(provider),
            host
          )
      };
    });
    return {
      providerId: provider.id,
      title: provider.title,
      manifest: {
        id: provider.id,
        title: provider.title,
        appTypes: [...provider.appTypes],
        clientTypes: [...provider.clientTypes],
        authMethods: [...provider.authMethods],
        scopes: provider.scopes,
        ...(provider.authorizationScopes
          ? { authorizationScopes: [...provider.authorizationScopes] }
          : {}),
        ...(provider.authorizationScopesByMethod
          ? { authorizationScopesByMethod: structuredClone(provider.authorizationScopesByMethod) }
          : {}),
        endpoints: provider.endpoints,
        ...(provider.applicationRequired !== undefined
          ? { applicationRequired: provider.applicationRequired }
          : {}),
        ...(provider.secretInput ? { secretInput: structuredClone(provider.secretInput) } : {})
      },
      connectors,
      authMethods,
      personalAppClientTypes: personalAppClientTypesOn(provider, host),
      available: connectors.length > 0 && connectors.some((entry) => entry.available),
      reason: connectors.length === 0 ? '该提供方没有已注册的连接器' : null
    };
  });
}

/**
 * 本宿主可登记的个人应用客户端形态：提供方未开放个人应用 → 空数组；
 * 桌面要求实际实时密钥环凭据服务；移动端仍剔除 confidential。
 * web/worker 由服务端凭据服务保管秘密，可按提供方声明提供 confidential。
 */
export function personalAppClientTypesOn(
  provider: Pick<ProviderDefinition, 'appTypes' | 'clientTypes'>,
  host: HostFacts['profile'] | Pick<HostFacts, 'profile' | 'confidentialAppStorage'>
): readonly ClientType[] {
  if (!provider.appTypes.includes('personal')) return [];
  const facts = typeof host === 'string' ? { profile: host } : host;
  return provider.clientTypes.filter(
    (clientType) => clientType !== 'confidential' || confidentialAppsSupported(facts)
  );
}

/** Capability from the trusted composition root, not a claim made by a client or OS name. */
export function confidentialAppsSupported(
  host: Pick<HostFacts, 'profile' | 'confidentialAppStorage'>
): boolean {
  return (
    host.profile === 'web' ||
    host.profile === 'worker' ||
    (host.profile === 'desktop' && host.confidentialAppStorage === true)
  );
}

function productAppView(provider: ProviderDefinition): ProviderAppView {
  return {
    appId: '',
    providerId: provider.id,
    appType: 'product',
    clientType: provider.productApp?.clientType ?? 'public',
    tenantId: null,
    clientId: provider.productApp?.clientId ?? '',
    redirectUris: [...(provider.productApp?.redirectUris ?? [])],
    status: 'active'
  };
}

/**
 * 过渡桥（§13）：把现有 `ConnectorAdapter` 包成 `ConnectorDefinition`，
 * 旧适配器照常工作到第 5 步删除。旧调用路径不经出站网关；桥只补齐
 * 清单面（范围、数据类别留空，资源类型为 legacy.<id>）。
 */
export function adaptLegacyConnector(
  adapter: ConnectorAdapter,
  options: {
    provider?: string;
    sessionAccounts?: boolean;
    /** 注册表 id 缺省沿用 adapter.id；同提供方多连接器时需要区分。 */
    id?: string;
    hostRequirements?: HostRequirements;
    authorityOf?: (sealed: SealedCallAuthority) => NonNullable<ConnectorInvokeContext['authority']>;
    timeoutMs?: number;
  } = {}
): ConnectorDefinition {
  const providerId = options.provider ?? adapter.id;
  return {
    id: options.id ?? adapter.id,
    provider: providerId,
    version: '1.0.0',
    ...(options.hostRequirements ? { hostRequirements: options.hostRequirements } : {}),
    // 过渡桥按 §13 保留秘密读取：旧适配器直接拿凭据，只有受信内置包如此。
    needsSecret: true,
    ...(options.sessionAccounts && { sessionAccountAdapter: adapter }),
    operations: adapter.operations.map((operation) => ({
      id: operation.id,
      title: operation.title,
      ...(operation.description ? { description: operation.description } : {}),
      version: operation.version ?? '1.0.0',
      effect: operation.effect,
      // 旧适配器无范围目录；空集表示“不经提供方范围检查”，授权仍逐次核验。
      requiredScopes: [],
      dataClasses: [] as readonly DataClass[],
      resourceType: `legacy.${adapter.id}`,
      inputSchema: (operation.inputSchema as Record<string, unknown>) ?? {},
      timeoutMs: operation.timeoutMs ?? options.timeoutMs ?? 30_000
    })),
    async invoke(operation, input, exec) {
      if (exec.authority.runId === null) throw new Error('legacy_application_read_unsupported');
      const authority = options.authorityOf ? options.authorityOf(exec.authority) : undefined;
      const credential = exec.secret ? await exec.secret() : undefined;
      return adapter.invoke(operation, credential, input as Record<string, unknown>, {
        signal: exec.signal,
        markEffectStarted: exec.markEffectStarted,
        ...(authority ? { authority } : {})
      });
    },
    ...(adapter.resultFailure
      ? {
          resultFailure(operation: string, output: unknown) {
            return adapter.resultFailure!(operation, output as Record<string, unknown>);
          }
        }
      : {})
  };
}

/** 主体事实到旧调用签名的折算（过渡桥用）。 */
export function legacyCallerOf(principal: Principal): { tenantId: string; userId: string } | null {
  switch (principal.kind) {
    case 'account':
    case 'local-owner':
    case 'agent-run':
    case 'service':
      return { tenantId: principal.scope.tenantId, userId: principal.scope.userId };
    case 'device':
      return null;
  }
}
