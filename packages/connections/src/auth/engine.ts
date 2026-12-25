import { confidentialAppsSupported } from '../registry.js';
import type { AuthMethodControlSnapshot } from '../auth-commit.js';
import { EgressError, runWithAuthorizedFetch } from '../egress.js';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import { principalScope, sameOwnerScope, type Principal } from '@keeco/contracts';
import type {
  AuthAttemptView,
  AuthStep,
  AuthStepInput,
  ConnectionIndexView,
  OperationManifest,
  ProviderAppView,
  ProviderAppAuthMethodsView,
  ReturnTo
} from '@keeco/contracts';
import type { HostFacts } from '@keeco/contracts';
import type {
  AttemptHandle,
  AuthMethodDefinition,
  AuthResult,
  ConnectorRegistry,
  ProviderDefinition
} from '../registry.js';
import type { EgressService } from '../egress.js';
import type {
  AuthAttemptRecord,
  ConnectionCoreError,
  ConnectionCoreStore,
  ConnectionIndexRecord,
  ProviderAppOwner,
  ProviderAppRecord
} from '../connection-core-store.js';
import { providerAppOwnerOf, sameProviderAppOwner, trustedProductApp } from '../app-ownership.js';
import { AuthMethodError } from './common.js';

/**
 * 授权尝试引擎（§4.4、§7）。编排认证方式的状态机：尝试行持久化、
 * 秘密经凭据服务隔离（`connection-attempt/<id>`）、完成后凭据写入
 * `connection/<connectionId>` 并建立索引行。设备码轮询在引擎内进行，
 * 凭数据库租约防止多进程重复轮询。
 */

export type ConnectionAuthErrorCode =
  | 'provider_unknown'
  | 'app_missing'
  | 'app_product_trusted_only'
  /** 个人应用的归属无法从当前主体证明（无 Principal 或非 account/local-owner）。 */
  | 'app_personal_owner_unsupported'
  /** 同优先级存在多个自己的个人应用：必须显式选择 appId，不能随机挑。 */
  | 'app_choice_required'
  /** 提供方声明的 appTypes/clientTypes 不包含该组合。 */
  | 'app_type_unsupported'
  /** 宿主缺少机密应用凭据保管能力。 */
  | 'app_confidential_unsupported'
  /** 机密客户端首次登记缺少客户端秘密（配置更新可沿用已存秘密）。 */
  | 'app_secret_required'
  /** 机密客户端秘密写入凭据服务失败：登记不得以成功响应收尾。 */
  | 'app_secret_write_failed'
  | 'principal_unsupported'
  | 'principal_mismatch'
  | 'auth_method_unavailable'
  | 'attempt_not_found'
  | 'attempt_not_pending'
  | 'attempt_busy'
  | 'attempt_forbidden'
  | 'method_gone'
  | 'begin_failed'
  | 'account_info_failed'
  | 'connection_conflict'
  | 'auth_internal';

export class ConnectionAuthError extends Error {
  constructor(
    readonly code: ConnectionAuthErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ConnectionAuthError';
  }
}

export interface AuthScopeRef {
  readonly tenantId: string;
  readonly userId: string;
}

export interface BeginAuthInput {
  readonly scope: AuthScopeRef;
  /** 发起主体种类（account / local-owner / device…），只作审计。 */
  readonly initiatorKind: string;
  /**
   * 发起主体的服务器权威（路由显式传入；HTTP 永不接受请求体 owner）。
   * 个人应用的归属（accountId/ownerId）只从这里取，且必须与 scope
   * 一致；内部 product/enterprise 调用可省略。
   */
  readonly principal?: Principal;
  readonly providerId: string;
  readonly appId?: string;
  readonly authMethod?: string;
  readonly requestedScopes: readonly string[];
  /** Extend the scopes of the bound connection using its stored grant and revision. */
  readonly includeGrantedScopes?: boolean;
  readonly returnTo?: ReturnTo | null;
  /** 重授权：既有连接行。 */
  readonly connectionId?: string;
}

export type ContinueOutcome =
  { completed: false; step: AuthStep } | { completed: true; connection: ConnectionIndexView };

const AUTH_FLOW_OPERATION: OperationManifest = {
  id: 'authorize',
  title: '授权流',
  version: '1.0.0',
  effect: 'none',
  requiredScopes: [],
  dataClasses: [],
  resourceType: 'connections.auth',
  inputSchema: {},
  timeoutMs: 30_000
};

const ACCOUNT_INFO_OPERATION: OperationManifest = {
  id: 'account-info',
  title: '读取外部账号',
  version: '1.0.0',
  effect: 'none',
  requiredScopes: [],
  dataClasses: [],
  resourceType: 'connections.account-info',
  inputSchema: {},
  timeoutMs: 15_000
};

const ATTEMPT_TTL_MS = 15 * 60 * 1000;

function appViewOf(record: ProviderAppRecord): ProviderAppView {
  return {
    appId: record.appId,
    providerId: record.providerId,
    appType: record.appType,
    clientType: record.clientType,
    tenantId: record.tenantId,
    clientId: record.clientId,
    redirectUris: [...record.redirectUris],
    status: record.status
  };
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

function normalizeCredential(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { token: value };
}

function isAuthResult(value: unknown): value is AuthResult {
  return Boolean(
    value && typeof value === 'object' && (value as { kind?: string }).kind === 'completed'
  );
}

function isUniqueViolation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('connections_one_active') || message.includes('UNIQUE constraint failed');
}

function isCoreUnavailable(error: unknown): error is ConnectionCoreError {
  return error instanceof Error && error.name === 'ConnectionCoreError';
}

interface Poller {
  controller: AbortController;
  done: Promise<void>;
}

export interface ConnectionAuthOptions {
  readonly registry: ConnectorRegistry;
  readonly store: ConnectionCoreStore;
  readonly credentials: CredentialStore;
  readonly egress: EgressService;
  readonly hostFacts: HostFacts;
  readonly now?: () => Date;
  readonly attemptTtlMs?: number;
  readonly cancelHookTimeoutMs?: number;
}

export class ConnectionAuthService {
  private readonly pollers = new Map<string, Poller>();
  private closed = false;
  private readonly methodControls = new Map<
    string,
    {
      read: () => Promise<AuthMethodControlSnapshot | null>;
      scope: Pick<AuthMethodControlSnapshot, 'scopeKey' | 'key'>;
    }
  >();
  private readonly methodWork = new Map<string, Set<Promise<unknown>>>();
  private readonly lifetime = new AbortController();
  private readonly methodControllers = new Map<string, AbortController>();
  private readonly handleSignals = new WeakMap<AttemptHandle, AbortSignal>();
  private readonly handleCleanup = new WeakMap<AttemptHandle, () => void>();
  private readonly activeAttempts = new Map<string, Set<AbortController>>();
  private readonly disabledMethods = new Set<string>();
  private readonly methodEpochs = new Map<string, number>();
  private recovery: Promise<void> | null = null;

  constructor(private readonly options: ConnectionAuthOptions) {}

  async close(): Promise<void> {
    this.closed = true;
    this.lifetime.abort();
    const work = [...this.pollers.values()].map((poller) => poller.done);
    for (const poller of this.pollers.values()) poller.controller.abort();
    this.pollers.clear();
    if (this.recovery) work.push(this.recovery);
    await Promise.allSettled([
      ...work,
      ...[...this.methodWork.values()].flatMap((items) => [...items])
    ]);
  }

  /** Safe to repeat while providers are being mounted; only available methods resume. */
  recoverPending(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.recovery) return this.recovery;
    const work = (async () => {
      for (const pending of await this.options.store.listPendingAttempts()) {
        if (this.closed) return;
        const record = await this.requireAttempt(pending.attemptId, pending);
        if (record.status !== 'pending') continue;
        try {
          await this.methodControl(record.authMethod, record.methodControl, true);
        } catch {
          continue;
        }
        const provider = this.options.registry.providerOf(record.providerId);
        const method = this.options.registry.authMethodOf(record.authMethod);
        if (!provider || !method?.poll || record.lastStep?.kind !== 'show-code') continue;
        const app = await this.appForRecord(provider, record);
        if (!method.available(provider, app, this.options.hostFacts)) continue;
        this.startPoller(record, provider, method, record.lastStep.intervalSec);
      }
    })();
    this.recovery = work.finally(() => {
      this.recovery = null;
    });
    return this.recovery;
  }

  async cancelMethod(methodId: string): Promise<void> {
    for (const record of await this.options.store.listMethodAttemptsToCancel(
      methodId,
      this.methodControls.get(methodId)?.scope
    )) {
      await this.cancel(record.attemptId, record);
      const current = await this.options.store.attemptOf(record.attemptId);
      if (current?.status === 'cancelled') {
        // Unlike best-effort interactive cancellation, management cannot report cleanup complete on failure.
        await this.options.credentials.deleteRecord(
          record.tenantId,
          credentialKey('connection-attempt', record.attemptId)
        );
      }
    }
  }

  controlMethod(
    methodId: string,
    read: () => Promise<AuthMethodControlSnapshot | null>,
    scope: Pick<AuthMethodControlSnapshot, 'scopeKey' | 'key'>
  ): () => void {
    if (this.methodControls.has(methodId)) throw new Error('auth_method_control_conflict');
    const control = { read, scope };
    this.methodControls.set(methodId, control);
    return () => {
      if (this.methodControls.get(methodId) === control) this.methodControls.delete(methodId);
    };
  }

  private async methodControl(
    methodId: string,
    expected?: AuthMethodControlSnapshot | null,
    existing = false
  ): Promise<AuthMethodControlSnapshot | null> {
    const control = this.methodControls.get(methodId);
    if (!control) {
      if (expected) throw new ConnectionAuthError('method_gone', '认证方式管理不可用');
      return null;
    }
    if (existing && !expected)
      throw new ConnectionAuthError(
        'attempt_not_pending',
        '旧授权尝试缺少宿主范围，请取消后重新发起授权'
      );
    const current = await control.read();
    if (
      !current ||
      current.scopeKey !== control.scope.scopeKey ||
      current.key !== control.scope.key ||
      (expected &&
        (current.scopeKey !== expected.scopeKey ||
          current.key !== expected.key ||
          current.revision !== expected.revision))
    )
      throw new ConnectionAuthError('attempt_not_pending', '认证方式已停用或更新，请重新发起授权');
    return current;
  }

  async disableMethod(methodId: string): Promise<void> {
    if (!this.disabledMethods.has(methodId)) {
      this.disabledMethods.add(methodId);
      this.methodController(methodId).abort();
      this.methodEpochs.set(methodId, (this.methodEpochs.get(methodId) ?? 0) + 1);
    }
    await Promise.allSettled([...(this.methodWork.get(methodId) ?? [])]);
    await this.cancelMethod(methodId);
  }

  enableMethod(methodId: string): void {
    this.disabledMethods.delete(methodId);
    if (this.methodControllers.get(methodId)?.signal.aborted)
      this.methodControllers.delete(methodId);
  }

  private trackMethodWork<T>(methodId: string, work: () => Promise<T>): Promise<T> {
    const items = this.methodWork.get(methodId) ?? new Set<Promise<unknown>>();
    this.methodWork.set(methodId, items);
    const tracked = Promise.resolve()
      .then(work)
      .finally(() => {
        items.delete(tracked);
        if (!items.size && this.methodWork.get(methodId) === items)
          this.methodWork.delete(methodId);
      });
    items.add(tracked);
    return tracked;
  }

  private methodController(methodId: string): AbortController {
    let controller = this.methodControllers.get(methodId);
    if (!controller) {
      controller = new AbortController();
      this.methodControllers.set(methodId, controller);
    }
    return controller;
  }

  private methodSignal(methodId: string): AbortSignal {
    return AbortSignal.any([this.lifetime.signal, this.methodController(methodId).signal]);
  }

  private attemptOperation(record: AuthAttemptRecord, parent: AbortSignal) {
    const controller = new AbortController();
    const active = this.activeAttempts.get(record.attemptId) ?? new Set<AbortController>();
    this.activeAttempts.set(record.attemptId, active);
    active.add(controller);
    return {
      signal: AbortSignal.any([parent, controller.signal]),
      dispose: () => {
        controller.abort();
        active.delete(controller);
        if (active.size === 0 && this.activeAttempts.get(record.attemptId) === active)
          this.activeAttempts.delete(record.attemptId);
      }
    };
  }
  private async runMethod<T>(handle: AttemptHandle, work: () => Promise<T>): Promise<T> {
    try {
      return await runWithAuthorizedFetch(handle.fetch, () =>
        authAbortable(work, this.handleSignals.get(handle)!)
      );
    } finally {
      this.handleCleanup.get(handle)?.();
      this.handleCleanup.delete(handle);
    }
  }

  private now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }

  // ---- 发起 ----

  async begin(input: BeginAuthInput): Promise<{ attemptId: string; step: AuthStep }> {
    const provider = this.options.registry.providerOf(input.providerId);
    if (!provider) throw new ConnectionAuthError('provider_unknown', '未注册的提供方');
    // 传入的服务器 Principal 必须与 scope 同源：个人应用的归属只从
    // Principal 取，伪造/错位的 scope 不能借道（内部调用也不能绕过）。
    if (input.principal) {
      const principalScopeRef = principalScope(input.principal);
      if (!principalScopeRef || !sameOwnerScope(principalScopeRef, input.scope))
        throw new ConnectionAuthError('principal_mismatch', '发起主体与归属范围不一致');
    }
    // 重授权先固定原连接绑定的应用（先于任何网络/尝试行副作用）：
    // - 目标连接必须存在且属于当前归属与提供方；
    // - 无应用仅限提供方明确允许的秘密认证，不静默改选其他应用；
    // - 显式 appId 与原绑定不同 → 拒绝：完成更新不改 providerAppId，
    //   换应用会造成引用与凭据不一致；如需换应用请新建连接；
    // - 未传 appId 时沿用原 appId，走与显式选择完全相同的归属校验。
    let effective = input;
    let requestedScopes = input.requestedScopes;
    let connectionSnapshot: AuthAttemptRecord['connectionSnapshot'] = null;
    if (input.connectionId !== undefined) {
      const existing = await this.options.store.connectionOf(input.connectionId);
      if (
        !existing ||
        existing.tenantId !== input.scope.tenantId ||
        existing.userId !== input.scope.userId ||
        existing.providerId !== provider.id
      )
        throw new ConnectionAuthError(
          'connection_conflict',
          '重授权的目标连接不存在或不属于当前归属'
        );
      if (!existing.providerAppId && provider.applicationRequired !== false)
        throw new ConnectionAuthError(
          'connection_conflict',
          '原连接没有绑定的应用，请新建连接完成重新授权'
        );
      if (existing.status === 'revoke_pending')
        throw new ConnectionAuthError(
          'connection_conflict',
          '连接正在撤销，请完成断开后再重新授权'
        );
      if (input.appId !== undefined && input.appId !== existing.providerAppId)
        throw new ConnectionAuthError(
          'connection_conflict',
          '重授权不能更换应用；如需使用其他应用请新建连接'
        );
      if (input.appId === undefined && existing.providerAppId)
        effective = { ...input, appId: existing.providerAppId };
      connectionSnapshot = { revision: existing.credentialRevision, status: existing.status };
      if (input.includeGrantedScopes)
        requestedScopes = [...new Set([...input.requestedScopes, ...existing.grantedScopes])];
    }
    const { view, appId } = await this.resolveApp(provider, effective);
    // 所有应用种类统一过宿主/提供方声明边界：机密客户端需要受信宿主
    // 凭据保管能力；提供方声明不含的 appType/clientType 组合不能继续。
    this.requireAppUsable(provider, view);
    // 机密客户端的秘密必须真实存在才能开始授权（先于落尝试行/触达
    // 提供方）：秘密写入失败的残留 active 行不能被使用。受信产品应用
    // 沿用其既有秘密机制，不在本检查范围。读取分区锚定应用行的持久
    // tenantId；读取异常不回拼底层原文。
    if (view?.clientType === 'confidential' && view.appType !== 'product') {
      let present: boolean;
      try {
        present =
          (await this.readAppSecret(view.tenantId ?? input.scope.tenantId, view.appId)) !== null;
      } catch {
        throw new ConnectionAuthError(
          'auth_internal',
          '客户端秘密服务暂不可用，无法开始授权；请稍后重试'
        );
      }
      if (!present)
        throw new ConnectionAuthError(
          'app_secret_required',
          '此机密客户端应用的秘密缺失（登记未完成），请重新登记应用后再使用'
        );
    }
    const method = this.pickMethod(provider, view, input.authMethod);
    if (!method)
      throw new ConnectionAuthError(
        'auth_method_unavailable',
        '当前宿主没有可用的认证方式：请检查应用配置或选择其他认证方式'
      );
    if (
      input.includeGrantedScopes &&
      (!input.connectionId || (method.id !== 'device-code' && method.id !== 'oauth-pkce'))
    )
      throw new ConnectionAuthError(
        'auth_method_unavailable',
        '补充授权需要使用原账号的网页授权。'
      );
    if (input.connectionId) {
      const original = await this.options.store.connectionOf(input.connectionId);
      if (!original) throw new ConnectionAuthError('connection_conflict', '原连接已不存在');
      this.requireSameCredentialIdentity(provider, original.authMethod, method.id);
    }
    const methodEpoch = this.methodEpochs.get(method.id) ?? 0;
    const methodControl = await this.methodControl(method.id);
    if (this.disabledMethods.has(method.id))
      throw new ConnectionAuthError('auth_method_unavailable', '认证方式已停用');
    const attemptId = newEntityId();
    const expiresAt = new Date(
      this.now().getTime() + (this.options.attemptTtlMs ?? ATTEMPT_TTL_MS)
    ).toISOString();
    const record = await this.trackMethodWork(method.id, () =>
      this.options.store.insertAttempt({
        attemptId,
        tenantId: input.scope.tenantId,
        userId: input.scope.userId,
        initiatorKind: input.initiatorKind,
        providerId: provider.id,
        providerAppId: appId,
        authMethod: method.id,
        methodControl,
        connectionId: input.connectionId ?? null,
        connectionSnapshot,
        requestedScopes: [...requestedScopes],
        stateHash: null,
        returnTo: input.returnTo ?? null,
        status: 'pending',
        failureCode: null,
        lastStep: null,
        leaseOwner: null,
        leaseUntil: null,
        expiresAt
      })
    ).catch((error: unknown) => {
      if (isCoreUnavailable(error) && error.code === 'connection_core_conflict')
        throw new ConnectionAuthError(
          'auth_method_unavailable',
          '认证方式已停用或更新，请重新发起授权'
        );
      throw error;
    });
    if (
      this.disabledMethods.has(method.id) ||
      (this.methodEpochs.get(method.id) ?? 0) !== methodEpoch
    ) {
      await this.cancel(record.attemptId, record);
      throw new ConnectionAuthError('attempt_not_pending', '认证方式已停用，请重新发起授权');
    }
    if (this.closed) throw new ConnectionAuthError('method_gone', '授权服务已停止');
    const handle = this.handleFor(record, provider, view);
    let step: AuthStep;
    try {
      step = await this.runMethod(handle, () => method.begin(handle));
    } catch (error) {
      await this.fail(record, error instanceof AuthMethodError ? error.code : 'begin_failed');
      throw error;
    }
    await this.afterStep(record, provider, method, step);
    return { attemptId, step };
  }

  async continue(
    attemptId: string,
    scope: AuthScopeRef,
    input: AuthStepInput
  ): Promise<ContinueOutcome> {
    const record = await this.requirePending(attemptId, scope);
    const owner = newEntityId();
    const leaseUntil = new Date(this.now().getTime() + 60_000).toISOString();
    if (!(await this.options.store.tryAcquireAttemptLease(attemptId, owner, leaseUntil)))
      throw new ConnectionAuthError('attempt_busy', '授权正在处理，请稍后重试');
    const owned = { ...record, leaseOwner: owner, leaseUntil };
    try {
      const { provider, method } = this.requireMethod(owned);
      const app = await this.appForRecord(provider, owned);
      const handle = this.handleFor(owned, provider, app);
      let outcome: AuthStep | AuthResult;
      try {
        outcome = await this.runMethod(handle, () => method.continue(handle, input));
      } catch (error) {
        await this.fail(owned, error instanceof AuthMethodError ? error.code : 'continue_failed');
        throw error;
      }
      return await this.consumeOutcome(owned, provider, method, outcome);
    } finally {
      // A failed release is recoverable through the persisted lease deadline.
      await this.options.store
        .updateAttempt(attemptId, { leaseOwner: null, leaseUntil: null }, owner)
        .catch(() => {});
    }
  }

  /** 统一回调入口：按 state 定位尝试后走 continue({kind:'callback'})。 */
  async continueByState(state: string, query: Record<string, unknown>): Promise<ContinueOutcome> {
    const stateHash = createHash('sha256').update(state, 'utf8').digest('hex');
    const record = await this.options.store.findPendingAttemptByState(stateHash);
    if (!record)
      throw new ConnectionAuthError('attempt_not_found', '回调对应的授权尝试不存在或已结束');
    return this.continue(
      record.attemptId,
      { tenantId: record.tenantId, userId: record.userId },
      {
        kind: 'callback',
        query
      }
    );
  }

  async cancel(attemptId: string, scope: AuthScopeRef): Promise<void> {
    const record = await this.requireAttempt(attemptId, scope);
    if (record.status !== 'pending') return;
    const cancelled = await this.options.store.updateAttempt(attemptId, {
      status: 'cancelled',
      leaseOwner: null,
      leaseUntil: null
    });
    if (cancelled.status !== 'cancelled') return;
    for (const controller of this.activeAttempts.get(attemptId) ?? []) controller.abort();
    this.stopPoller(attemptId);
    // 取消尽力而为：方式已下线时仍要收敛状态。
    const provider = this.options.registry.providerOf(record.providerId);
    const method = this.options.registry.authMethodOf(record.authMethod);
    if (provider && method?.cancel) {
      try {
        const app = await this.appForRecord(provider, record);
        const handle = this.handleFor(record, provider, app, undefined, 'cancelled');
        await this.runMethod(handle, () => method.cancel!(handle));
      } catch {
        // 取消失败不阻塞状态收敛；审计行已记录 cancelled。
      }
    }
    await this.dropAttemptSecrets(record);
    this.stopPoller(attemptId);
  }

  async view(attemptId: string, scope: AuthScopeRef): Promise<AuthAttemptView> {
    const record = await this.requireAttempt(attemptId, scope);
    return {
      attemptId: record.attemptId,
      providerId: record.providerId,
      appId: record.providerAppId,
      authMethod: record.authMethod,
      requestedScopes: [...record.requestedScopes],
      connectionId: record.connectionId,
      status: record.status,
      step: record.lastStep,
      failureCode: record.failureCode,
      expiresAt: record.expiresAt,
      returnTo: record.returnTo === null ? null : JSON.stringify(record.returnTo)
    };
  }

  /**
   * 本主体可见的提供方应用（§6 /connections/apps）：自己的个人应用 +
   * 本归属租户的企业应用 + 与当前受信 `provider.productApp` 配置吻合的
   * 已有产品行（只读包含，不在此落行）。归属权威是持久行的 owner 列：
   * - 个人应用按所有者过滤（跨租户仍可见——个人应用随 account 走，
   *   不随租户改变）；持久 owner 为 null 的历史行不属于任何人，不暴露。
   * - 企业应用按租户目录暴露；产品行只认与受信配置吻合的全局行。
   * - 同租户其他人的个人应用对我不存在（owner 过滤天然排除）。
   * 设备宿主可以显示机密客户端行（是否可用由前端标注），但实际使用
   * 会被 begin 的统一宿主边界拒绝。
   */
  async listAppsFor(principal: Principal): Promise<readonly ProviderAppRecord[]> {
    const scope = principalScope(principal);
    if (!scope) throw new ConnectionAuthError('principal_unsupported', '该主体不能列出提供方应用');
    const owner = providerAppOwnerOf(principal);
    const byId = new Map<string, ProviderAppRecord>();
    if (owner) {
      const own = await this.options.store.listApps({ owner });
      for (const app of own)
        if (
          app.appType === 'personal' &&
          app.status === 'active' &&
          sameProviderAppOwner(app.owner, owner)
        )
          byId.set(app.appId, app);
    }
    for (const app of await this.options.store.listApps({ tenantId: scope.tenantId }))
      if (app.appType === 'enterprise') byId.set(app.appId, app);
    // 受信产品应用的已有落行（只读包含）：只有与当前注册的受信
    // provider.productApp 配置吻合的全局行才算产品应用；这里不替产品
    // 应用幂等落行——那是授权使用面（resolveApp）的事，GET 保持只读。
    for (const provider of this.options.registry.providersAll()) {
      if (!provider.productApp) continue;
      const rows = await this.options.store.listApps({
        providerId: provider.id,
        tenantId: null
      });
      for (const app of rows) {
        const trusted = trustedProductApp(provider, app);
        if (trusted) byId.set(trusted.appId, trusted);
      }
    }
    return [...byId.values()];
  }

  /** Read-only discovery; begin still rechecks the original authority and credential state. */
  async appAuthMethodsFor(
    principal: Principal,
    appId: string,
    connectionId?: string
  ): Promise<ProviderAppAuthMethodsView> {
    const scope = principalScope(principal);
    if (!scope) throw new ConnectionAuthError('principal_unsupported', '该主体不能读取授权方式');
    const app = (await this.listAppsFor(principal)).find((item) => item.appId === appId);
    if (!app) throw new ConnectionAuthError('app_missing', '应用不可用');
    const provider = this.options.registry.providerOf(app.providerId);
    if (!provider) throw new ConnectionAuthError('provider_unknown', '提供方不可用');
    const connection = connectionId ? await this.options.store.connectionOf(connectionId) : null;
    if (
      connectionId &&
      (!connection ||
        connection.tenantId !== scope.tenantId ||
        connection.userId !== scope.userId ||
        connection.providerId !== provider.id ||
        connection.providerAppId !== appId ||
        connection.status === 'revoke_pending')
    )
      throw new ConnectionAuthError('connection_conflict', '原连接与当前应用不匹配或不可用');
    let appReason: ProviderAppAuthMethodsView['methods'][number]['reason'] = null;
    if (
      app.status !== 'active' ||
      !provider.appTypes.includes(app.appType) ||
      !provider.clientTypes.includes(app.clientType)
    )
      appReason = 'app-unavailable';
    else if (app.clientType === 'confidential') {
      if (!this.confidentialAllowedOnHost()) appReason = 'host-unavailable';
      else {
        try {
          if (!(await this.readAppSecret(app.tenantId ?? scope.tenantId, app.appId)))
            appReason = 'secret-unavailable';
        } catch {
          appReason = 'secret-unavailable';
        }
      }
    }
    const methods: ProviderAppAuthMethodsView['methods'] = [];
    for (const id of provider.authMethods) {
      let reason: ProviderAppAuthMethodsView['methods'][number]['reason'] = appReason;
      const method = this.options.registry.authMethodOf(id);
      if (!reason) {
        try {
          await this.methodControl(id);
        } catch {
          reason = 'method-unavailable';
        }
      }
      if (
        !reason &&
        (!method ||
          this.closed ||
          this.disabledMethods.has(id) ||
          !method.available(provider, appViewOf(app), this.options.hostFacts))
      )
        reason = 'method-unavailable';
      if (!reason && connection) {
        try {
          this.requireSameCredentialIdentity(provider, connection.authMethod, id);
        } catch {
          reason = 'identity-mismatch';
        }
      }
      methods.push({
        id,
        requiredScopes: [
          ...new Set(
            provider.authorizationScopesByMethod?.[id] ?? provider.authorizationScopes ?? []
          )
        ],
        available: reason === null,
        reason
      });
    }
    // Do not return options from a stale application or original connection after awaiting secrets/controls.
    const latestApp = await this.options.store.appOf(app.appId);
    const latestConnection = connectionId
      ? await this.options.store.connectionOf(connectionId)
      : null;
    if (
      JSON.stringify(latestApp) !== JSON.stringify(app) ||
      JSON.stringify(latestConnection) !== JSON.stringify(connection) ||
      this.options.registry.providerOf(provider.id) !== provider
    )
      throw new ConnectionAuthError('connection_conflict', '应用或连接已变化，请重新读取');
    for (const method of methods) {
      if (
        this.closed ||
        this.disabledMethods.has(method.id) ||
        !this.options.registry.authMethodOf(method.id)
      ) {
        method.available = false;
        method.reason = 'method-unavailable';
      }
    }
    return { appId, providerId: provider.id, connectionId: connectionId ?? null, methods };
  }

  /**
   * 登记提供方应用：行入核心存储；机密客户端秘密本体只进凭据服务
   * （`provider-app/<appId>`），存储里只有引用。
   *
   * 管理面授权门之外的第二道防线（内部调用也不能绕过）：
   * - 产品应用是全局受信配置，只能由内置提供方 `productApp` 受信初始化
   *   （见 `resolveApp`），任何主体都不能经此写入口登记或覆盖。
   * - 提供方声明（appTypes/clientTypes）是真实校验：不支持的组合拒绝，
   *   不假称任意提供方都能登记任意形态。
   * - 桌面须有受信的实时密钥环凭据保管能力；移动端暂不登记机密客户端；
   *   Web 按现有凭据加密端口保存。
   * - 个人应用的 owner 只从服务器 Principal 折算（account/local-owner），
   *   其他主体一律拒绝；非 personal 禁止携带 owner。秘密读写锚定应用
   *   行的持久 tenantId（首次登记的凭据分区），不用调用者当前租户
   *   替换原分区。
   * - 秘密先于落行验证（不做跨服务事务）：机密客户端首次登记必须携带
   *   非空秘密；更新既有行可沿用已存秘密（先按持久分区读取确认）。
   *   验证失败绝不落 active 行；秘密读取异常不回拼底层原文。写入失败
   *   不得以成功响应收尾——残留行由 begin 的秘密存在性检查兜底，不能
   *   被使用。
   */
  async saveAppFor(
    principal: Principal,
    input: {
      providerId: string;
      appType: 'product' | 'enterprise' | 'personal';
      clientType: 'public' | 'confidential';
      clientId: string;
      clientSecret?: string;
      redirectUris: readonly string[];
    }
  ): Promise<ProviderAppRecord> {
    const scope = principalScope(principal);
    if (!scope) throw new ConnectionAuthError('principal_unsupported', '该主体不能登记提供方应用');
    if (input.appType === 'product')
      throw new ConnectionAuthError(
        'app_product_trusted_only',
        '产品应用随客户端受信分发，只能由内置提供方初始化，不能登记或覆盖'
      );
    const provider = this.options.registry.providerOf(input.providerId);
    if (!provider) throw new ConnectionAuthError('provider_unknown', '未注册的提供方');
    if (!provider.appTypes.includes(input.appType))
      throw new ConnectionAuthError(
        'app_type_unsupported',
        `该提供方不支持登记 ${input.appType} 应用`
      );
    if (!provider.clientTypes.includes(input.clientType))
      throw new ConnectionAuthError(
        'app_type_unsupported',
        `该提供方不支持 ${input.clientType} 客户端`
      );
    if (input.clientSecret !== undefined && input.clientType !== 'confidential')
      throw new ConnectionAuthError('app_type_unsupported', '公开客户端不携带客户端秘密');
    if (input.clientSecret !== undefined && input.clientSecret.trim() === '')
      throw new ConnectionAuthError('app_secret_required', '客户端秘密不能为空白');
    if (input.clientType === 'confidential' && !this.confidentialAllowedOnHost())
      throw new ConnectionAuthError(
        'app_confidential_unsupported',
        '此宿主尚未提供机密应用凭据保管能力'
      );
    let owner: ProviderAppOwner | undefined;
    if (input.appType === 'personal') {
      const derived = providerAppOwnerOf(principal);
      if (!derived)
        throw new ConnectionAuthError(
          'app_personal_owner_unsupported',
          '个人应用需要一个可证明归属的主体（account 或本机所有者）才能登记'
        );
      owner = derived;
    }
    // 秘密先于落行验证：新登记必须携带秘密；更新既有行时先按行的持久
    // 分区（首次登记租户）读取旧秘密，可读即视为已配置。读取异常不
    // 回拼底层文本（可能携带秘密相关内容）。
    if (input.clientType === 'confidential' && input.clientSecret === undefined) {
      const existing = await this.existingAppRowFor(input, scope, owner ?? null);
      if (!existing)
        throw new ConnectionAuthError(
          'app_secret_required',
          '机密客户端首次登记必须提供客户端秘密'
        );
      let saved: string | null;
      try {
        saved = await this.readAppSecret(existing.tenantId ?? scope.tenantId, existing.appId);
      } catch {
        throw new ConnectionAuthError(
          'auth_internal',
          '客户端秘密服务暂不可用，登记未完成；请重试'
        );
      }
      if (saved === null)
        throw new ConnectionAuthError(
          'app_secret_required',
          '机密客户端首次登记必须提供客户端秘密'
        );
    }
    const record = await this.options.store.saveApp({
      providerId: input.providerId,
      appType: input.appType,
      clientType: input.clientType,
      clientId: input.clientId,
      tenantId: scope.tenantId,
      redirectUris: [...input.redirectUris],
      ...(owner ? { owner } : {})
    });
    if (input.clientType === 'confidential' && input.clientSecret !== undefined) {
      // 写入锚定应用行的持久 tenantId（存储层在更新时保持首次分区）：
      // 跨租户同 owner 也不能用调用者当前租户替换原分区。写失败不给
      // 成功响应；残留 active 行由 begin 的秘密存在性检查拒绝使用。
      const partition = record.tenantId ?? scope.tenantId;
      const secret = input.clientSecret;
      try {
        await this.options.credentials.modifyRecord(
          partition,
          credentialKey('provider-app', record.appId),
          () => ({ clientSecret: secret })
        );
      } catch {
        // 不回拼底层异常文本（可能携带秘密相关内容）；只给可重试语义。
        throw new ConnectionAuthError(
          'app_secret_write_failed',
          '客户端秘密保存失败，登记未完成；请重试'
        );
      }
    }
    return record;
  }

  /**
   * 登记键预查（镜像存储唯一键，只读）：personal 按 provider+owner+
   * clientId（忽略租户），enterprise 按 provider+租户+clientId。用于在
   * 落行前区分“新登记”与“更新既有行”。
   */
  private async existingAppRowFor(
    input: { providerId: string; appType: 'product' | 'enterprise' | 'personal'; clientId: string },
    scope: { tenantId: string; userId: string },
    owner: ProviderAppOwner | null
  ): Promise<ProviderAppRecord | null> {
    if (input.appType === 'personal') {
      if (!owner) return null;
      const rows = await this.options.store.listApps({ providerId: input.providerId, owner });
      return (
        rows.find(
          (row) =>
            row.appType === 'personal' &&
            row.clientId === input.clientId &&
            sameProviderAppOwner(row.owner, owner)
        ) ?? null
      );
    }
    const rows = await this.options.store.listApps({
      providerId: input.providerId,
      tenantId: scope.tenantId
    });
    return (
      rows.find((row) => row.appType === input.appType && row.clientId === input.clientId) ?? null
    );
  }

  private requireSameCredentialIdentity(
    provider: ProviderDefinition,
    previous: string,
    next: string
  ): void {
    const classify = provider.hooks.credentialIdentityKind;
    if (!classify) return;
    const oldKind = classify({ authMethod: previous });
    const newKind = classify({ authMethod: next });
    if (!oldKind || !newKind || oldKind !== newKind)
      throw new ConnectionAuthError('connection_conflict', '重授权不能更换身份类型，请新建授权');
  }

  /** 桌面仅接受组合根明确接入的实时宿主密钥环；移动端仍不可用。 */
  private confidentialAllowedOnHost(): boolean {
    return confidentialAppsSupported(this.options.hostFacts);
  }

  // ---- 内部编排 ----

  private async resolveApp(
    provider: ProviderDefinition,
    input: BeginAuthInput
  ): Promise<{ view: ProviderAppView | null; appId: string | null }> {
    if (input.appId === undefined && provider.applicationRequired === false) {
      if (!input.principal || !providerAppOwnerOf(input.principal))
        throw new ConnectionAuthError('app_personal_owner_unsupported', '需要可验证的连接所有者');
      return { view: null, appId: null };
    }
    if (input.appId) {
      const record = await this.options.store.appOf(input.appId);
      if (!record || record.providerId !== provider.id)
        throw new ConnectionAuthError('app_missing', '应用不存在或不属于该提供方');
      if (record.status !== 'active') throw new ConnectionAuthError('app_missing', '应用已停用');
      // 归属兜底（管理面授权门之外的第二道防线，内部调用也不能绕过）：
      // - 个人应用：归属权威是持久 owner 列。owner 为 null 的历史行不
      //   具备可使用的个人归属，保持拒绝（不自动认领）；owner 与当前
      //   Principal 折算出的所有者（accountId/ownerId + 种类）必须一致
      //   ——同租户其他用户、另一类主体、无 Principal 一律拒绝。显式
      //   appId 的归属校验先于任何凭据/网络副作用（见 begin 调用序）。
      // - 产品应用：行上的 appType 不能自证可信——历史 HTTP 写入口可能
      //   造出行。只有与当前注册的受信 provider.productApp 配置吻合
      //   （clientId/clientType，且 tenantId 为 null 的全局行）才算产品
      //   应用，不复用历史伪造行。
      // - 企业应用必须锚定在发起归属租户上。
      if (record.appType === 'personal') {
        const owner = input.principal ? providerAppOwnerOf(input.principal) : null;
        if (!owner)
          throw new ConnectionAuthError(
            'app_personal_owner_unsupported',
            '个人应用需要以可证明归属的主体（account 或本机所有者）发起授权'
          );
        if (!record.owner || !sameProviderAppOwner(record.owner, owner))
          throw new ConnectionAuthError('app_missing', '应用不存在或不属于当前归属');
        return { view: appViewOf(record), appId: record.appId };
      }
      if (record.appType === 'product') {
        const trusted = trustedProductApp(provider, record);
        if (!trusted) throw new ConnectionAuthError('app_missing', '应用不存在或不属于该提供方');
        return { view: appViewOf(trusted), appId: trusted.appId };
      }
      if (record.tenantId !== input.scope.tenantId)
        throw new ConnectionAuthError('app_missing', '应用不存在或不属于当前归属');
      return { view: appViewOf(record), appId: record.appId };
    }
    // 省略 appId：优先自己的个人应用（唯一性为 provider+owner+clientId，
    // 同优先级多个活跃个人应用要求显式选择，不能随机选）。
    const owner = input.principal ? providerAppOwnerOf(input.principal) : null;
    if (owner) {
      const own = (await this.options.store.listApps({ providerId: provider.id, owner })).filter(
        (app) =>
          app.appType === 'personal' &&
          app.status === 'active' &&
          sameProviderAppOwner(app.owner, owner)
      );
      if (own.length > 1)
        throw new ConnectionAuthError(
          'app_choice_required',
          '你有多个可用的个人应用，请显式选择要使用的那一个'
        );
      if (own.length === 1) {
        return { view: appViewOf(own[0]!), appId: own[0]!.appId };
      }
    }
    if (provider.productApp) {
      // 产品应用随客户端分发；首次使用时落行（幂等），外部账号与连接行需要它。
      const record = await this.options.store.saveApp({
        providerId: provider.id,
        appType: 'product',
        clientType: provider.productApp.clientType,
        clientId: provider.productApp.clientId,
        tenantId: null,
        redirectUris: [...(provider.productApp.redirectUris ?? [])]
      });
      const trusted = trustedProductApp(provider, record);
      if (!trusted) throw new ConnectionAuthError('app_missing', '应用记录已失效');
      return { view: appViewOf(trusted), appId: trusted.appId };
    }
    // 只回退到锚定在本归属的企业应用；别人的个人应用不经回退隐式选用。
    // 同优先级多个活跃企业应用与多个个人应用一样要求显式选择，不随机挑。
    const enterprise = (
      await this.options.store.listApps({
        providerId: provider.id,
        tenantId: input.scope.tenantId
      })
    ).filter((app) => app.status === 'active' && app.appType === 'enterprise');
    if (enterprise.length > 1)
      throw new ConnectionAuthError(
        'app_choice_required',
        '该提供方有多个可用的企业应用，请显式选择要使用的那一个'
      );
    if (enterprise.length === 1)
      return { view: appViewOf(enterprise[0]!), appId: enterprise[0]!.appId };
    if (provider.appTypes.includes('personal'))
      throw new ConnectionAuthError(
        'app_missing',
        '该提供方还没有可用的应用：可登记自己的个人应用，或等待管理员登记企业应用'
      );
    throw new ConnectionAuthError('app_missing', '该提供方需要管理员登记应用后才能连接');
  }

  /** 宿主与提供方声明边界（登记面与使用面同约束，覆盖所有应用种类）。 */
  private requireAppUsable(provider: ProviderDefinition, app: ProviderAppView | null): void {
    if (!app) {
      if (provider.applicationRequired === false) return;
      throw new ConnectionAuthError('app_missing', '认证需要已登记的应用');
    }
    if (!provider.appTypes.includes(app.appType))
      throw new ConnectionAuthError('app_type_unsupported', '该提供方不支持该应用类型');
    if (!provider.clientTypes.includes(app.clientType))
      throw new ConnectionAuthError('app_type_unsupported', '该提供方不支持该客户端形态');
    if (app.clientType === 'confidential' && !this.confidentialAllowedOnHost())
      throw new ConnectionAuthError(
        'app_confidential_unsupported',
        '此宿主尚未提供机密应用凭据保管能力'
      );
  }

  private pickMethod(
    provider: ProviderDefinition,
    app: ProviderAppView | null,
    requested?: string
  ): AuthMethodDefinition | null {
    const ids = requested ? [requested] : provider.authMethods;
    for (const id of ids) {
      if (!provider.authMethods.some((declared) => declared === id)) continue;
      const method = this.options.registry.authMethodOf(id);
      if (
        method &&
        !this.disabledMethods.has(id) &&
        method.available(provider, app, this.options.hostFacts)
      )
        return method;
    }
    return null;
  }

  private requireAttempt(attemptId: string, scope: AuthScopeRef): Promise<AuthAttemptRecord> {
    return (async () => {
      const record = await this.options.store.attemptOf(attemptId);
      if (!record) throw new ConnectionAuthError('attempt_not_found', '授权尝试不存在');
      if (record.tenantId !== scope.tenantId || record.userId !== scope.userId)
        throw new ConnectionAuthError('attempt_forbidden', '无权访问该授权尝试');
      if (
        record.status === 'pending' &&
        record.expiresAt !== null &&
        !(Date.parse(record.expiresAt) > this.now().getTime())
      ) {
        const expired = await this.options.store.updateAttempt(attemptId, {
          status: 'expired',
          leaseOwner: null,
          leaseUntil: null
        });
        this.stopPoller(attemptId);
        await this.dropAttemptSecrets(record);
        return expired;
      }
      return record;
    })();
  }

  private async requirePending(attemptId: string, scope: AuthScopeRef): Promise<AuthAttemptRecord> {
    const record = await this.requireAttempt(attemptId, scope);
    if (this.closed || record.status !== 'pending')
      throw new ConnectionAuthError('attempt_not_pending', '授权尝试已结束或服务已停止');
    this.requireMethod(record);
    await this.methodControl(record.authMethod, record.methodControl, true);
    return record;
  }

  private requireMethod(record: AuthAttemptRecord): {
    provider: ProviderDefinition;
    method: AuthMethodDefinition;
  } {
    const provider = this.options.registry.providerOf(record.providerId);
    const method = this.options.registry.authMethodOf(record.authMethod);
    if (!provider || !method || this.disabledMethods.has(record.authMethod))
      throw new ConnectionAuthError('method_gone', '提供方或认证方式已下线，无法继续该尝试');
    return { provider, method };
  }

  private async readAppSecret(tenantId: string, appId: string): Promise<string | null> {
    const payload = await this.options.credentials.readRecord(
      tenantId,
      credentialKey('provider-app', appId)
    );
    const secret =
      payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>)['clientSecret']
        : undefined;
    return typeof secret === 'string' && secret ? secret : null;
  }

  private async appForRecord(
    provider: ProviderDefinition,
    record: AuthAttemptRecord
  ): Promise<ProviderAppView | null> {
    let view: ProviderAppView | null = null;
    if (record.providerAppId) {
      const row = await this.options.store.appOf(record.providerAppId);
      const app = row?.appType === 'product' ? trustedProductApp(provider, row) : row;
      if (!app || app.providerId !== provider.id || app.status !== 'active')
        throw new ConnectionAuthError('app_missing', '应用记录已失效');
      view = appViewOf(app);
    } else if (provider.applicationRequired !== false || record.authMethod !== 'secret-input') {
      throw new ConnectionAuthError('app_missing', '尝试缺少应用记录');
    }
    this.requireAppUsable(provider, view);
    const method = this.options.registry.authMethodOf(record.authMethod);
    if (!method || !method.available(provider, view, this.options.hostFacts))
      throw new ConnectionAuthError('auth_method_unavailable', '当前应用或宿主不支持此认证方式');
    return view;
  }

  private handleFor(
    record: AuthAttemptRecord,
    provider: ProviderDefinition,
    app: ProviderAppView | null,
    signal?: AbortSignal,
    phase: 'pending' | 'cancelled' = 'pending'
  ): AttemptHandle {
    signal = AbortSignal.any([
      phase === 'pending'
        ? this.methodSignal(record.authMethod)
        : AbortSignal.any([
            this.lifetime.signal,
            AbortSignal.timeout(this.options.cancelHookTimeoutMs ?? 5_000)
          ]),
      ...(signal ? [signal] : [])
    ]);
    const operation = phase === 'pending' ? this.attemptOperation(record, signal) : undefined;
    signal = operation?.signal ?? signal;
    const attemptKey = credentialKey('connection-attempt', record.attemptId);
    const method = this.options.registry.authMethodOf(record.authMethod);
    let fetch: ReturnType<EgressService['bind']>;
    try {
      fetch = this.options.egress.bind({
        activity: 'authentication',
        refresh: false,
        tenantId: record.tenantId,
        connectionId: `attempt:${record.attemptId}`,
        provider,
        operation: AUTH_FLOW_OPERATION,
        call: { runId: 'connections-auth', callId: record.attemptId },
        obligations: [],
        credential: {
          read: async () => {
            await this.validateAttemptRequest(record, provider, method, phase);
            return null;
          }
        },
        ...(signal ? { signal } : {})
      });
    } catch (error) {
      operation?.dispose();
      throw error;
    }
    const handle: AttemptHandle = {
      signal,
      id: record.attemptId,
      provider,
      app,
      requestedScopes: record.requestedScopes,
      ...(record.lastStep ? { step: record.lastStep } : {}),
      fetch,
      putSecret: async (key, value) => {
        await this.trackMethodWork(record.authMethod, async () => {
          for (let retry = 0; retry < 8; retry++) {
            signal.throwIfAborted();
            const current = await this.requirePending(record.attemptId, record);
            await this.validateAttemptRequest(record, provider, method, phase);
            const previous = await this.options.credentials.readRecord(record.tenantId, attemptKey);
            const credential = await this.options.credentials.prepareRecord(
              record.tenantId,
              attemptKey,
              {
                ...((previous as Record<string, unknown> | undefined) ?? {}),
                [key]: value
              }
            );
            signal.throwIfAborted();
            try {
              await this.options.store.commitAttemptSecret({
                attemptId: record.attemptId,
                tenantId: record.tenantId,
                methodId: record.authMethod,
                leaseOwner: record.leaseOwner,
                expectedRevision: current.secretRevision ?? 0,
                methodControl: await this.methodControl(
                  record.authMethod,
                  record.methodControl,
                  true
                ),
                credential
              });
              return;
            } catch (error) {
              if (!isCoreUnavailable(error) || error.code !== 'connection_core_conflict')
                throw error;
              // A competing secret writer can be merged; cancellation, expiry or stop cannot.
              await this.validateAttemptRequest(record, provider, method, phase);
            }
          }
          throw new ConnectionAuthError('attempt_busy', '授权材料正在更新，请稍后重试');
        });
      },
      getSecret: async (key) => {
        signal.throwIfAborted();
        await this.validateAttemptRequest(record, provider, method, phase);
        const payload = await this.options.credentials.readRecord(record.tenantId, attemptKey);
        await this.validateAttemptRequest(record, provider, method, phase);
        signal.throwIfAborted();
        if (payload && typeof payload === 'object' && key in (payload as Record<string, unknown>)) {
          return (payload as Record<string, unknown>)[key];
        }
        // 机密客户端的应用秘密不在视图里；令牌交换时按引用读取一次。
        // 秘密分区锚定应用行的持久 tenantId（首次登记分区）；个人应用
        // 随 account 走，调用者当前租户不是读取地址。
        if (key === 'client_secret' && app?.clientType === 'confidential') {
          const appPayload = await this.options.credentials.readRecord(
            app.tenantId ?? record.tenantId,
            credentialKey('provider-app', app.appId)
          );
          await this.validateAttemptRequest(record, provider, method, phase);
          signal.throwIfAborted();
          return appPayload && typeof appPayload === 'object'
            ? (appPayload as Record<string, unknown>)['clientSecret']
            : undefined;
        }
        return undefined;
      }
    };
    this.handleSignals.set(handle, signal);
    if (operation) this.handleCleanup.set(handle, operation.dispose);
    return handle;
  }

  private async validateAttemptRequest(
    expected: AuthAttemptRecord,
    provider: ProviderDefinition,
    method: AuthMethodDefinition | null,
    phase: 'pending' | 'cancelled' = 'pending'
  ): Promise<void> {
    if (phase === 'pending') {
      await this.methodControl(expected.authMethod, expected.methodControl, true);
      await this.appForRecord(provider, expected);
    }
    const current = await this.requireAttempt(expected.attemptId, expected);
    if (
      this.closed ||
      current.status !== phase ||
      (phase === 'pending' && this.disabledMethods.has(expected.authMethod)) ||
      this.options.registry.providerOf(expected.providerId) !== provider ||
      !method ||
      this.options.registry.authMethodOf(expected.authMethod) !== method ||
      (phase === 'pending' &&
        ((current.expiresAt !== null && !(Date.parse(current.expiresAt) > this.now().getTime())) ||
          current.leaseOwner !== expected.leaseOwner ||
          (expected.leaseOwner !== null &&
            (!current.leaseUntil || !(Date.parse(current.leaseUntil) > this.now().getTime())))))
    )
      throw new ConnectionAuthError(
        'attempt_not_pending',
        '授权尝试已结束、租约已失效或方式已下线'
      );
  }

  private async afterStep(
    record: AuthAttemptRecord,
    provider: ProviderDefinition,
    method: AuthMethodDefinition,
    step: AuthStep
  ): Promise<AuthStep> {
    const current = await this.requirePending(record.attemptId, record);
    if (step.kind === 'waiting' && method.poll && current.lastStep?.kind === 'show-code')
      step = current.lastStep;
    // state 散列：方式把原始 state 存进尝试秘密；回调按散列定位。
    let stateHash: string | null = null;
    if (step.kind === 'open-url') {
      const state = new URL(step.url).searchParams.get('state');
      if (state) stateHash = createHash('sha256').update(state, 'utf8').digest('hex');
    }
    const patch = {
      lastStep: step,
      ...(stateHash ? { stateHash } : {})
    };
    const updated = await this.options.store.updateAttempt(
      record.attemptId,
      patch,
      record.leaseOwner
    );
    if (
      updated.status !== 'pending' ||
      updated.leaseOwner !== record.leaseOwner ||
      (record.leaseOwner !== null &&
        (!updated.leaseUntil || !(Date.parse(updated.leaseUntil) > this.now().getTime())))
    )
      throw new ConnectionAuthError('attempt_busy', '授权状态已改变，请重新读取进度');
    if (step.kind === 'show-code' && method.poll)
      this.startPoller(record, provider, method, step.intervalSec);
    return step;
  }

  private async consumeOutcome(
    record: AuthAttemptRecord,
    provider: ProviderDefinition,
    method: AuthMethodDefinition,
    outcome: AuthStep | AuthResult
  ): Promise<ContinueOutcome> {
    if (isAuthResult(outcome)) {
      const connection = await this.complete(record, provider, outcome);
      return { completed: true, connection };
    }
    const step = await this.afterStep(record, provider, method, outcome);
    return { completed: false, step };
  }

  /** 完成：先验证外部账号与尝试状态，再发布凭据、连接索引及完成状态。 */
  private async complete(
    record: AuthAttemptRecord,
    provider: ProviderDefinition,
    result: AuthResult
  ): Promise<ConnectionIndexView> {
    const operation = this.attemptOperation(record, this.methodSignal(record.authMethod));
    try {
      return await this.completeWithin(record, provider, result, operation.signal);
    } finally {
      operation.dispose();
    }
  }
  private async completeWithin(
    record: AuthAttemptRecord,
    provider: ProviderDefinition,
    result: AuthResult,
    signal: AbortSignal
  ): Promise<ConnectionIndexView> {
    await this.appForRecord(provider, record);
    let payload = normalizeCredential(result.credential);
    const tentativeId = record.connectionId ?? newEntityId();
    await this.requirePending(record.attemptId, record);
    if (
      record.connectionId &&
      record.authMethod === 'secret-input' &&
      provider.hooks.sameSecretAccount
    ) {
      const stored = await this.options.credentials.readRecord(
        record.tenantId,
        credentialKey('connection', record.connectionId)
      );
      if (!stored || !provider.hooks.sameSecretAccount(stored, payload)) {
        await this.fail(record, 'connection_conflict');
        throw new ConnectionAuthError(
          'connection_conflict',
          '更新凭据时请使用原账号和服务器。要更换账号或服务器，请新建连接。'
        );
      }
    }
    let info: { subject: string; label: string; tenantKey?: string };
    let displayLabel: string;
    try {
      if (provider.hooks.accountInfo) {
        const method = this.options.registry.authMethodOf(record.authMethod);
        const app = await this.appForRecord(provider, record);
        const context = Object.freeze({
          attemptId: record.attemptId,
          authMethod: record.authMethod,
          app: app ? Object.freeze(structuredClone(app)) : null,
          requestedScopes: Object.freeze([...record.requestedScopes]),
          grantedScopes: Object.freeze([...result.grantedScopes]),
          expiresAt: result.expiresAt,
          signal
        });
        const fetch = this.options.egress.bind({
          activity: 'authentication',
          signal,
          refresh: false,
          tenantId: record.tenantId,
          connectionId: tentativeId,
          provider,
          operation: ACCOUNT_INFO_OPERATION,
          call: { runId: 'connections-auth', callId: record.attemptId },
          obligations: [],
          credential: {
            read: async () => {
              await this.validateAttemptRequest(record, provider, method);
              return payload;
            }
          }
        });
        info = await runWithAuthorizedFetch(fetch, () =>
          authAbortable(() => provider.hooks.accountInfo!(fetch, context), signal)
        );
      } else {
        // 无 userinfo 端点：认证方式在尝试秘密里留下主体事实。
        const secrets = await this.options.credentials.readRecord(
          record.tenantId,
          credentialKey('connection-attempt', record.attemptId)
        );
        const secretBag = (secrets ?? {}) as Record<string, unknown>;
        const subject = secretBag['subject'];
        const label = secretBag['label'];
        if (typeof subject !== 'string' || !subject)
          throw new AuthMethodError('account_info_invalid', '外部账号主体标识为空');
        info = { subject, label: typeof label === 'string' && label ? label : subject };
      }
      if (!info.subject) throw new AuthMethodError('account_info_invalid', '外部账号主体标识为空');
      if (provider.hooks.buildCredential) {
        // 过渡桥（§13）：旧适配器期望自己的凭据形状；以最终存储形态落盘。
        const app = await this.appForRecord(provider, record);
        // 应用秘密按应用行的持久 tenantId 读取（首次登记分区）。
        const clientSecret =
          app?.clientType === 'confidential'
            ? await this.readAppSecret(app.tenantId ?? record.tenantId, app.appId)
            : null;
        const stored = await authAbortable(
          async () =>
            provider.hooks.buildCredential!(payload, {
              ...info,
              authMethod: record.authMethod,
              grantedScopes: Object.freeze([...result.grantedScopes]),
              expiresAt: result.expiresAt,
              signal,
              app: app ? { clientId: app.clientId, clientSecret } : null
            }),
          signal
        );
        payload = stored;
      }
      displayLabel = (provider.hooks.connectionLabel?.(payload, info) ?? info.label).trim();
      if (
        !displayLabel ||
        displayLabel.length > 500 ||
        [...displayLabel].some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
        )
      )
        throw new AuthMethodError('account_info_invalid', '连接名称无效');
    } catch (error) {
      if (error instanceof EgressError && error.code === 'egress_audit_failed') {
        await this.fail(record, error.code);
        throw error;
      }
      if (signal.aborted) throw new ConnectionAuthError('attempt_not_pending', '授权已停止');
      await this.fail(record, 'account_info_failed');
      throw new ConnectionAuthError(
        'account_info_failed',
        '读取外部账号信息失败，原连接保持不变，请重试'
      );
    }
    await this.requirePending(record.attemptId, record);
    const bound = record.connectionId
      ? await this.options.store.connectionOf(record.connectionId)
      : null;
    // Historical app-bound secret services have no external identity authority.
    // Retain their old reference; token-derived aliases must not replace it on renewal.
    const retainHistoricalReference =
      provider.applicationRequired === false &&
      !provider.hooks.accountInfo &&
      record.authMethod === 'secret-input' &&
      bound?.externalAccountId;
    let external: { id: string } | null;
    try {
      external = retainHistoricalReference
        ? { id: retainHistoricalReference }
        : record.providerAppId
          ? await this.options.store.upsertExternalAccount({
              providerId: provider.id,
              providerAppId: record.providerAppId,
              subject: info.subject,
              tenantKey: info.tenantKey ?? null,
              label: info.label
            })
          : null;
    } catch (error) {
      if (isCoreUnavailable(error) && error.code === 'connection_core_conflict') {
        await this.fail(record, 'connection_conflict');
        throw new ConnectionAuthError('connection_conflict', '外部账号归属已改变，原连接保持不变');
      }
      throw error;
    }
    const existing = record.connectionId
      ? bound
      : ((
          await this.options.store.listConnections(record.tenantId, record.userId, {
            providerId: provider.id
          })
        ).find(
          (candidate) =>
            external !== null &&
            candidate.status === 'active' &&
            candidate.providerAppId === record.providerAppId &&
            candidate.externalAccountId === external.id
        ) ?? null);
    if (existing) {
      try {
        this.requireSameCredentialIdentity(provider, existing.authMethod, record.authMethod);
      } catch (error) {
        await this.fail(record, 'connection_conflict');
        throw error;
      }
    }
    const expected = record.connectionId
      ? (record.connectionSnapshot ?? null)
      : existing
        ? { revision: existing.credentialRevision, status: existing.status }
        : null;
    if (
      record.connectionId &&
      (!existing ||
        !expected ||
        existing.status !== expected.status ||
        existing.credentialRevision !== expected.revision ||
        existing.tenantId !== record.tenantId ||
        existing.userId !== record.userId ||
        existing.providerId !== provider.id ||
        existing.providerAppId !== record.providerAppId ||
        (existing.externalAccountId !== null && existing.externalAccountId !== external?.id))
    ) {
      await this.fail(record, 'connection_conflict');
      throw new ConnectionAuthError('connection_conflict', '连接状态已改变，请重新发起授权');
    }
    const connectionId = existing?.connectionId ?? tentativeId;
    const credential = await this.options.credentials.prepareRecord(
      record.tenantId,
      credentialKey('connection', connectionId),
      payload
    );
    await this.requirePending(record.attemptId, record);
    if (this.options.registry.providerOf(provider.id) !== provider)
      throw new ConnectionAuthError('provider_unknown', '提供方已卸载或更新，请重新授权');
    await this.validateAttemptRequest(
      record,
      provider,
      this.options.registry.authMethodOf(record.authMethod)
    );
    let connection: ConnectionIndexRecord;
    try {
      connection = await this.options.store.commitAuthorization({
        attemptId: record.attemptId,
        methodControl: await this.methodControl(record.authMethod, record.methodControl, true),
        leaseOwner: record.leaseOwner,
        now: this.now().toISOString(),
        expected,
        credential,
        connection: {
          connectionId,
          displayLabel,
          tenantId: record.tenantId,
          userId: record.userId,
          providerId: provider.id,
          providerAppId: record.providerAppId,
          externalAccountId: external?.id ?? null,
          authMethod: record.authMethod,
          grantedScopes: result.grantedScopes,
          enabledOperations: existing?.enabledOperations ?? [],
          status: 'active',
          credentialRevision: (expected?.revision ?? 0) + 1,
          expiresAt: result.expiresAt
        }
      });
    } catch (error) {
      if (
        isUniqueViolation(error) ||
        (error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'connection_core_conflict')
      ) {
        await this.fail(record, 'connection_conflict');
        throw new ConnectionAuthError(
          'connection_conflict',
          '连接或授权状态已改变，请重新发起授权'
        );
      }
      throw error;
    }
    await this.dropAttemptSecrets(record);
    this.stopPoller(record.attemptId);
    return connectionViewOf(connection);
  }

  private async fail(record: AuthAttemptRecord, code: string): Promise<void> {
    if (this.closed || this.disabledMethods.has(record.authMethod)) return;
    // A late provider error must not replace a cancellation or another terminal state.
    const current = await this.options.store.attemptOf(record.attemptId);
    if (!current || current.status !== 'pending') return;
    try {
      const failed = await this.options.store.updateAttempt(
        record.attemptId,
        {
          status: 'failed',
          failureCode: code,
          leaseOwner: null,
          leaseUntil: null
        },
        record.leaseOwner
      );
      if (failed.status !== 'failed') return;
    } catch (error) {
      if (!isCoreUnavailable(error)) throw error;
    }
    await this.dropAttemptSecrets(record);
    this.stopPoller(record.attemptId);
  }

  private async dropAttemptSecrets(record: AuthAttemptRecord): Promise<void> {
    try {
      await this.options.credentials.deleteRecord(
        record.tenantId,
        credentialKey('connection-attempt', record.attemptId)
      );
    } catch {
      // 秘密清理失败不改变状态收敛；记录仍在租户凭据域内。
    }
  }

  // ---- 设备码轮询 ----

  private startPoller(
    record: AuthAttemptRecord,
    provider: ProviderDefinition,
    method: AuthMethodDefinition,
    intervalSec: number
  ): void {
    if (this.closed || this.pollers.has(record.attemptId) || !method.poll) return;
    const controller = new AbortController();
    const owner = `poller:${newEntityId()}`;
    let pollSettled = true;
    const done = (async () => {
      try {
        while (!controller.signal.aborted && !this.closed) {
          await sleep(Math.max(1, intervalSec) * 1000, controller.signal);
          if (controller.signal.aborted || this.closed) break;
          const current = await this.requireAttempt(record.attemptId, record);
          if (current.status !== 'pending') break;
          // Never keep calling a captured implementation after its registration is removed.
          if (
            this.options.registry.providerOf(current.providerId) !== provider ||
            this.options.registry.authMethodOf(current.authMethod) !== method
          )
            break;
          const leaseUntil = new Date(
            this.now().getTime() + Math.max(60_000, (intervalSec * 2 + 5) * 1000)
          ).toISOString();
          if (
            !(await this.options.store.tryAcquireAttemptLease(record.attemptId, owner, leaseUntil))
          )
            continue;
          try {
            const app = await this.appForRecord(provider, current);
            if (controller.signal.aborted || this.closed) break;
            const handle = this.handleFor(
              { ...current, leaseOwner: owner, leaseUntil },
              provider,
              app,
              controller.signal
            );
            const outcome = await this.runMethod(handle, async () => {
              pollSettled = false;
              try {
                return await method.poll!(handle);
              } finally {
                pollSettled = true;
              }
            });
            if (controller.signal.aborted || this.closed) break;
            await this.requirePending(current.attemptId, current);
            if (isAuthResult(outcome)) {
              await this.complete({ ...current, leaseOwner: owner, leaseUntil }, provider, outcome);
              break;
            }
            // A pending poll is not a replacement UI step: retain verification code
            // and interval in durable state so restart can reconstruct the poller.
            if (outcome.kind !== 'waiting') {
              await this.afterStep(
                { ...current, leaseOwner: owner, leaseUntil },
                provider,
                method,
                outcome
              );
              if (outcome.kind === 'show-code') intervalSec = outcome.intervalSec;
            }
          } catch (error) {
            if (controller.signal.aborted || this.closed) break;
            if (error instanceof ConnectionAuthError && error.code === 'attempt_not_pending') break;
            // Only an explicit protocol rejection is terminal. Store/network
            // outages keep durable pending state for a later recovery sweep.
            if (error instanceof AuthMethodError && !error.retryable)
              await this.fail({ ...current, leaseOwner: owner, leaseUntil }, error.code);
            break;
          }
        }
      } catch {
        // A store outage cannot be written as a provider rejection. Keep durable
        // pending state; the lifecycle recovery sweep retries after storage returns.
      } finally {
        // Cancellation stops waiting, not necessarily the original provider work.
        // Keep the deadline fence while that work is still unresolved. A clean
        // stop between polls may release only its own lease for prompt recovery.
        if (pollSettled)
          await this.options.store
            .updateAttempt(record.attemptId, { leaseOwner: null, leaseUntil: null }, owner)
            .catch(() => {});
      }
    })();
    const poller = { controller, done: Promise.resolve() };
    poller.done = done.finally(() => {
      if (this.pollers.get(record.attemptId) === poller) this.pollers.delete(record.attemptId);
    });
    this.pollers.set(record.attemptId, poller);
  }

  private stopPoller(attemptId: string): void {
    this.pollers.get(attemptId)?.controller.abort();
    this.pollers.delete(attemptId);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function authAbortable<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  let stop: (() => void) | undefined;
  const stopped = () => new ConnectionAuthError('attempt_not_pending', '授权已停止');
  if (signal.aborted) throw stopped();
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        if (signal.aborted) throw stopped();
        return work();
      }),
      new Promise<never>((_, reject) => {
        const abort = () => reject(stopped());
        signal.addEventListener('abort', abort, { once: true });
        stop = () => signal.removeEventListener('abort', abort);
      })
    ]);
  } finally {
    stop?.();
  }
}
