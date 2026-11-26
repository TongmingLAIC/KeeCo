import { decisionStatus, principalScope } from '@keeco/contracts';
import type { AuthorizationRequest, Decision, Principal } from '@keeco/contracts';
import type { ConnectionCoreStore, ProviderAppRecord } from './connection-core-store.js';
import { providerAppOwnerOf, sameProviderAppOwner } from './app-ownership.js';
import type { InvokeAuthorizationPort } from './resolve-invoke.js';
import type { ConnectorRegistry } from './registry.js';

/**
 * 连接管理面统一授权（2026-10-30 设计 §4.2/§6，任务 3 第一部分）。
 *
 * POST attempts、GET/POST/DELETE attempts/:id、PATCH operations、
 * DELETE connection、GET/POST apps 每个管理动作先经统一授权端口判定，
 * 再触达核心存储或凭据。资源归属一律取持久行（连接行/尝试行/应用行）；
 * 只有新建资源（新连接）才落在发起人自己的归属，绝不给请求更大的
 * scope。评估器缺失、授权端口缺席或端口异常都是拒绝/不可用，不是
 * 放行（§2.7 缺失即拒绝）。
 *
 * 应用边界（2026-10-30 个人提供方应用所有者模型）：
 * - 产品应用是全局受信配置，只由内置提供方 `productApp` 受信初始化；
 *   任何主体（account/local-owner）都不能经管理面登记或覆盖。行上的
 *   `appType='product'` 不能自证可信（历史 HTTP 写入口可能造出行），
 *   产品信任由引擎对照当前注册的受信 `productApp` 配置验证。
 * - 个人应用的归属权威是应用行的持久 owner 列（accountId/ownerId +
 *   种类），只来自服务器 Principal。owner 与发起主体一致才可用：同
 *   租户其他用户、另一类主体（account vs local-owner）一律拒绝；owner
 *   为 null 的历史行保持拒绝、不认领。登记走 `connections.app`（归属
 *   内默认允许评估器覆盖——个人无需企业管理员）；引擎再按提供方声明
 *   与宿主边界终审（产品受信、appTypes/clientTypes、桌面/移动禁
 *   confidential）。
 * - 企业应用是企业资源：宿主不为它注册“归属内默认允许”评估器，登记
 *   必须由组合根接入真实企业管理员评估器；缺评估器即 unavailable，
 *   同 scope 不是放行理由。
 */

/** 连接行（持久归属权威：connections 表的 tenant/user 列）。 */
export const CONNECTION_RESOURCE_TYPE = 'connections.connection';
/** 授权尝试行（持久归属权威：connection_auth_attempts 表的 tenant/user 列）。 */
export const CONNECTION_ATTEMPT_RESOURCE_TYPE = 'connections.attempt';
/** 应用目录读取（发起人归属内的动作；写路径见下方产品/个人/企业边界）。 */
export const CONNECTION_APP_RESOURCE_TYPE = 'connections.app';
/** 企业应用登记：需要真实企业管理员评估器；宿主不注册默认评估器。 */
export const CONNECTION_ENTERPRISE_APP_RESOURCE_TYPE = 'connections.enterprise-app';

export type ConnectionManagementAction =
  | 'connection.create'
  | 'connection.authorize'
  | 'connection.attempt.read'
  | 'connection.attempt.continue'
  | 'connection.attempt.cancel'
  | 'connection.bind'
  | 'connection.update'
  | 'connection.disconnect'
  | 'connection.app.read'
  | 'connection.app.manage';

export type ConnectionManagementErrorCode =
  | 'connection_not_found'
  | 'attempt_not_found'
  | 'app_not_found'
  | 'authorization_refused'
  | 'authorization_step_up'
  | 'authorization_approval_required'
  | 'authorization_offline'
  | 'management_unavailable';

export class ConnectionManagementError extends Error {
  constructor(
    readonly code: ConnectionManagementErrorCode,
    message: string,
    /** HTTP 可映射状态；非 allow 决定按 `decisionStatus` 取值。 */
    readonly status: number
  ) {
    super(message);
    this.name = 'ConnectionManagementError';
  }
}

/** 非 allow 决定 → 诚实的拒绝/不可用错误；状态码沿用 `decisionStatus`。 */
function managementErrorOf(decision: Decision): ConnectionManagementError {
  switch (decision.effect) {
    case 'deny':
      return new ConnectionManagementError(
        'authorization_refused',
        decision.reason || '连接管理动作被拒绝',
        decisionStatus('deny')
      );
    case 'step_up':
      return new ConnectionManagementError(
        'authorization_step_up',
        '该管理动作需要先完成再次认证',
        decisionStatus('step_up')
      );
    case 'approval_required':
      return new ConnectionManagementError(
        'authorization_approval_required',
        '该管理动作需要先获得审批',
        decisionStatus('approval_required')
      );
    case 'unavailable':
      return new ConnectionManagementError(
        'authorization_offline',
        `授权权威不可用（${decision.reason}）`,
        decisionStatus('unavailable')
      );
    case 'allow':
      throw new Error('allow decision rendered as an error');
  }
}

/** 宿主未接统一授权端口：管理面整体不可用，不是降级放行。 */
export function managementUnavailable(): ConnectionManagementError {
  return new ConnectionManagementError(
    'management_unavailable',
    '此宿主未接入统一授权端口，连接管理动作不可用。',
    503
  );
}

/** 发起人自己的归属；无归属范围的主体不能新建连接资源。 */
function ownScopeOf(principal: Principal): { tenantId: string; userId: string } {
  const scope = principalScope(principal);
  if (!scope)
    throw new ConnectionManagementError(
      'authorization_refused',
      '该主体没有归属范围，不能执行连接管理动作',
      403
    );
  return scope;
}

export interface ConnectionManagementGateOptions {
  readonly authorization: InvokeAuthorizationPort;
  readonly store: ConnectionCoreStore;
  readonly registry?: Pick<ConnectorRegistry, 'providerOf'>;
}

/**
 * 管理动作的授权门：读写前判定，资源按持久行归属。判定结果不缓存
 * （审计每次落端口）；本类不落任何持久审计——审计由授权端口自己的
 * 持久 sink 承担。本类不实现 agent-run 委托交集——那是端口的职责。
 */
export class ConnectionManagementGate {
  constructor(private readonly options: ConnectionManagementGateOptions) {}

  /** Trusted migration service must prove the sealed record owner before committing.
   * This action authorizes only the caller's own scope; it accepts no requested scope. */
  async authorizeLegacyMigration(principal: Principal, connectionId: string): Promise<void> {
    await this.requireAllow(principal, 'connection.authorize', {
      type: CONNECTION_RESOURCE_TYPE,
      id: connectionId,
      scope: ownScopeOf(principal)
    });
  }

  /**
   * POST /connections/attempts：
   * - 显式 appId 先按持久应用行校验（提供方匹配、active、产品可信、
   *   企业租户归属、个人 owner 归属）——知道其它租户/其他用户的 appId
   *   不能发起授权。
   * - 重授权（connectionId）按持久连接行归属判定（行不存在即 404，
   *   绝不按请求体归属猜），且不能因“按连接行判定”跳过原应用归属
   *   验证：无应用仅限当前提供方明确允许的 secret-input；显式 appId 与原绑定
   *   不同 → 拒绝；未传 appId 时沿用原 appId 走与显式选择相同的校验。
   *   引擎保留同样的第二道防线。
   * - 新建连接动作与设计对齐为 `connection.create`，落在发起人自己的
   *   归属；重授权独立用 `connection.authorize`。
   */
  async authorizeBegin(
    principal: Principal,
    input: {
      readonly providerId: string;
      readonly appId?: string;
      readonly connectionId?: string;
    }
  ): Promise<void> {
    if (input.connectionId !== undefined) {
      const row = await this.options.store.connectionOf(input.connectionId);
      if (!row)
        throw new ConnectionManagementError('connection_not_found', '重授权的目标连接不存在', 404);
      if (row.providerId !== input.providerId)
        throw new ConnectionManagementError('authorization_refused', '重授权不能更换提供方', 403);
      if (input.appId !== undefined && input.appId !== row.providerAppId)
        throw new ConnectionManagementError(
          'authorization_refused',
          '重授权不能更换应用；如需使用其他应用请新建连接',
          403
        );
      if (row.providerAppId) {
        await this.validateApp(principal, row.providerAppId, row.providerId);
      } else {
        const provider = this.options.registry?.providerOf(row.providerId);
        if (
          provider?.applicationRequired !== false ||
          !provider.authMethods.includes('secret-input') ||
          row.authMethod !== 'secret-input'
        )
          throw new ConnectionManagementError(
            'authorization_refused',
            '此连接的提供方或认证方式不支持无应用重新授权',
            403
          );
      }
      await this.requireAllow(principal, 'connection.authorize', {
        type: CONNECTION_RESOURCE_TYPE,
        id: row.connectionId,
        scope: { tenantId: row.tenantId, userId: row.userId }
      });
      return;
    }
    if (input.appId !== undefined) await this.validateApp(principal, input.appId, input.providerId);
    await this.requireAllow(principal, 'connection.create', {
      type: CONNECTION_RESOURCE_TYPE,
      id: null,
      scope: ownScopeOf(principal)
    });
  }

  /** GET/POST/DELETE /connections/attempts/:id：按持久尝试行归属判定。 */
  async authorizeAttempt(
    principal: Principal,
    attemptId: string,
    action: 'connection.attempt.read' | 'connection.attempt.continue' | 'connection.attempt.cancel'
  ): Promise<void> {
    const row = await this.options.store.attemptOf(attemptId);
    if (!row) throw new ConnectionManagementError('attempt_not_found', '授权尝试不存在', 404);
    await this.requireAllow(principal, action, {
      type: CONNECTION_ATTEMPT_RESOURCE_TYPE,
      id: row.attemptId,
      scope: { tenantId: row.tenantId, userId: row.userId }
    });
  }

  /** PATCH operations / DELETE connection：按持久连接行归属判定。 */
  async authorizeConnection(
    principal: Principal,
    connectionId: string,
    action: 'connection.bind' | 'connection.update' | 'connection.disconnect'
  ): Promise<void> {
    const row = await this.options.store.connectionOf(connectionId);
    if (!row) throw new ConnectionManagementError('connection_not_found', '连接不存在', 404);
    await this.requireAllow(principal, action, {
      type: CONNECTION_RESOURCE_TYPE,
      id: row.connectionId,
      scope: { tenantId: row.tenantId, userId: row.userId }
    });
  }

  /** GET /connections/apps：发起人归属内的读取。 */
  async authorizeAppList(principal: Principal): Promise<void> {
    await this.requireAllow(principal, 'connection.app.read', {
      type: CONNECTION_APP_RESOURCE_TYPE,
      id: null,
      scope: ownScopeOf(principal)
    });
  }

  /**
   * POST /connections/apps：产品应用是全局受信配置，任何主体都不能经
   * 管理面登记（只在路由 403 之前给出同一语义的拒绝）；企业应用走
   * `connections.enterprise-app`——宿主没有默认评估器，缺企业管理员
   * 评估器即 unavailable（诚实边界），存在时由它区分管理员与普通
   * 用户。个人应用走 `connections.app`（归属内默认允许评估器覆盖，
   * 无需企业管理员）；owner 只由引擎从服务器 Principal 折算，门不
   * 接受任何请求体归属。
   */
  async authorizeAppSave(
    principal: Principal,
    appType: 'product' | 'enterprise' | 'personal'
  ): Promise<void> {
    if (appType === 'product')
      throw new ConnectionManagementError(
        'authorization_refused',
        '产品应用随客户端受信分发，只能由内置提供方初始化，不能由用户登记。',
        403
      );
    await this.requireAllow(principal, 'connection.app.manage', {
      type:
        appType === 'enterprise'
          ? CONNECTION_ENTERPRISE_APP_RESOURCE_TYPE
          : CONNECTION_APP_RESOURCE_TYPE,
      id: null,
      scope: ownScopeOf(principal)
    });
  }

  /**
   * 显式应用按持久行校验：提供方匹配、active、归属可证明。
   *
   * - 个人应用：归属权威是持久 owner 列，与发起 Principal 折算出的
   *   所有者（accountId/ownerId + 种类）比对。owner 为 null 的历史行
   *   保持拒绝、不认领；同租户其他用户与跨种类主体（account vs
   *   local-owner）同样拒绝——与引擎 `resolveApp` 的双查一致，拒绝
   *   先于任何凭据/网络副作用。
   * - 产品应用：行上的 `appType` 不能自证可信（历史 HTTP 写入口可能
   *   造出行）。产品信任由引擎 `resolveApp` 对照当前注册的
   *   `provider.productApp` 受信配置（clientId/clientType/tenantId）
   *   验证——注册表权威在引擎侧，门在此不重复实现，只做提供方匹配
   *   与 active 检查后放行给引擎终审。
   */
  private async validateApp(
    principal: Principal,
    appId: string,
    providerId: string
  ): Promise<ProviderAppRecord> {
    const app = await this.options.store.appOf(appId);
    if (!app) throw new ConnectionManagementError('app_not_found', '应用不存在', 404);
    if (app.providerId !== providerId)
      throw new ConnectionManagementError(
        'authorization_refused',
        '应用不存在或不属于该提供方',
        403
      );
    if (app.status !== 'active')
      throw new ConnectionManagementError('authorization_refused', '应用已停用', 403);
    if (app.appType === 'personal') {
      const owner = providerAppOwnerOf(principal);
      if (!owner)
        throw new ConnectionManagementError(
          'authorization_refused',
          '个人应用需要以可证明归属的主体（account 或本机所有者）使用',
          403
        );
      if (!app.owner)
        throw new ConnectionManagementError(
          'authorization_refused',
          '该个人应用没有按所有者锚定归属的历史行保持不可用，请重新登记自己的应用',
          403
        );
      if (!sameProviderAppOwner(app.owner, owner))
        throw new ConnectionManagementError(
          'authorization_refused',
          '应用不存在或不属于当前归属',
          403
        );
      return app;
    }
    if (app.appType === 'product') return app;
    const scope = ownScopeOf(principal);
    if ((app.tenantId ?? null) !== scope.tenantId)
      throw new ConnectionManagementError(
        'authorization_refused',
        '应用不存在或不属于当前归属',
        403
      );
    return app;
  }

  private async requireAllow(
    principal: Principal,
    action: ConnectionManagementAction,
    resource: AuthorizationRequest['resource']
  ): Promise<void> {
    let decision: Decision;
    try {
      decision = await this.options.authorization.authorize({ principal, action, resource });
    } catch {
      // 端口自身异常是依赖故障：明确不可用，绝不当作已通过。
      throw new ConnectionManagementError(
        'authorization_offline',
        '授权权威不可用（端口异常）',
        503
      );
    }
    if (decision.effect === 'allow') {
      // 有效期只有 null 表示无限期：其余必须既合法又未过期。非法日期
      // （`Date.parse` → NaN）与 `NaN <= now` 恒假的比较会放行，这里
      // 显式拒绝，不能让坏决定蒙混过关。
      if (decision.expiresAt !== null) {
        const expiresAt = Date.parse(decision.expiresAt);
        if (Number.isNaN(expiresAt) || expiresAt <= Date.now())
          throw new ConnectionManagementError(
            'authorization_refused',
            '授权决定已过期或有效期无效',
            403
          );
      }
      return;
    }
    throw managementErrorOf(decision);
  }
}
