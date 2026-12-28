import { Service, type Context, type Plugin } from '@keeco/cordis';
import {
  decisionSchema,
  type AuthorizationEvidence,
  type AuthorizationRequest,
  type Decision,
  type Obligation,
  type ResourceAuthority
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { AuthorizationScope, IdentityAuthorizationService } from './authorization-service.js';
import {
  authorizationRequestDigest,
  authorizationSnapshotDigest,
  combineAuthorizationEvidence,
  validateAuthorizationEvidence
} from './authorization-evidence.js';

/**
 * 统一授权端口（2026-10-30 身份、设备与连接器的插件设计 §4.2）。
 *
 * `ctx.authorization` 是资源授权的唯一入口。每个资源类型由恰好一个
 * 评估器负责；没有评估器时返回 `unavailable/no_evaluator`，绝不默认
 * 放行（§2.7 缺失即拒绝）。现有授权实现（身份目录、能力权限、模型
 * 访问、对等授权）作为评估器接入，实现保留。
 */

/** 一个资源类型的判定实现；由业务条目在 `apply` 中注册。 */
export interface ResourceEvaluator {
  /** 该资源类型的数据归哪个权威；与本宿主不符时，端口直接返回 remote_authority。 */
  readonly authority: ResourceAuthority;
  /** Trusted registration policy. Never supplied by a caller or model. */
  readonly evidenceRequired?: boolean;
  evaluate(request: AuthorizationRequest): Promise<Decision>;
}

/** 委托评估器在注册表中占用的保留资源类型。 */
export const DELEGATION_RESOURCE_TYPE = 'delegation';

/** 审计条目；端口为每次判定生成一个关联 id。 */
export interface AuthorizationAuditEntry {
  readonly decisionId: string;
  readonly at: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly scopeTenantId: string;
  readonly scopeUserId: string;
  readonly principalKind: string;
  readonly principalId: string;
  readonly effect: Decision['effect'];
  readonly reason: string | null;
  readonly policyVersion: string | null;
  readonly expiresAt: string | null;
  readonly obligations: readonly Obligation[];
  readonly initiatorKind: string | null;
  readonly initiatorId: string | null;
  readonly representedKind: string | null;
  readonly representedId: string | null;
  readonly delegationId: string | null;
  readonly callId: string | null;
  readonly attemptId: string | null;
  readonly generation: number | null;
  readonly operationVersion: string | null;
  readonly supersedesDecisionId: string | null;
  readonly evidence?: AuthorizationEvidence | null;
  readonly evidenceStatus?: 'recorded' | 'legacy-incomplete' | 'missing-required';
}

export interface AuthorizationPortOptions {
  /** 本宿主的权威：Web/worker 为 'account'，桌面/移动为 'device'。 */
  readonly hostAuthority: ResourceAuthority;
  /** 宿主接入的持久审计；内存环形缓冲只是兜底诊断，不是审计依据。 */
  readonly auditSink?: (entry: AuthorizationAuditEntry) => unknown | Promise<unknown>;
  /** Production hosts require a durable writer; absence is an outage, never an allow. */
  readonly auditRequired?: boolean;
  readonly auditTimeoutMs?: number;
  readonly auditCapacity?: number;
}

const DEFAULT_AUDIT_CAPACITY = 500;

function principalLabel(request: AuthorizationRequest): string {
  const principal = request.principal;
  switch (principal.kind) {
    case 'account':
      return principal.accountId;
    case 'local-owner':
      return principal.ownerId;
    case 'device':
      return principal.deviceId;
    case 'agent-run':
      return principal.runId;
    case 'service':
      return principal.serviceAccountId;
  }
}

function obligationKey(obligation: Obligation): string {
  switch (obligation.kind) {
    case 'audit':
      return 'audit';
    case 'egress-check':
      return `egress-check:${[...obligation.dataClasses].sort().join(',')}`;
    case 'enterprise-cache':
      return `enterprise-cache:${obligation.tenantId}`;
    case 'budget':
      return `budget:${obligation.fundingSourceId}`;
  }
}

function mergeObligations(a: readonly Obligation[], b: readonly Obligation[]): Obligation[] {
  const merged = new Map<string, Obligation>();
  for (const obligation of [...a, ...b]) merged.set(obligationKey(obligation), obligation);
  return [...merged.values()];
}

function earliestExpiry(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

/** 重新编号最终决定；评估器内部的 id 不跨端口暴露。 */
function reId(decision: Decision): Decision {
  return { ...decision, decisionId: newEntityId() } as Decision;
}

function freezeSnapshot<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeSnapshot(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * `ctx.authorization` 服务：评估器注册表 + 固定判定顺序 + 审计。
 *
 * 判定顺序（§4.2，固定）：
 * 1. 找资源类型的评估器；没有则 `unavailable/no_evaluator`。
 * 2. 评估器权威与本宿主不符：`unavailable/remote_authority`。
 * 3. `agent-run` 主体：委托评估器校验委托，再用发起人调资源评估器，取交集。
 * 4. 其他主体直接调资源评估器。
 * 5. 全部结果写审计；`allow` 有效期不超过评估器给出的期限。
 */
export class AuthorizationPortService extends Service {
  private readonly evaluators = new Map<string, { evaluator: ResourceEvaluator; token: object }>();
  private readonly auditRing: AuthorizationAuditEntry[] = [];
  private readonly auditCapacity: number;
  private readonly hostAuthority: ResourceAuthority;
  private readonly auditSink: AuthorizationPortOptions['auditSink'];
  private readonly auditRequired: boolean;
  private readonly auditTimeoutMs: number;
  /**
   * Last persisted `allow` for each coalescible background scan. A trusted host
   * scan (agenda/todo reminders) repeats the same decision every tick; only the
   * first identical allow is written, so an idle host cannot grow the audit
   * table. Any change of decision, evidence, or policy shape re-arms the row.
   */
  private readonly backgroundScanAllows = new Map<string, string>();

  constructor(ctx: Context, options: AuthorizationPortOptions) {
    super(ctx, 'authorization');
    this.hostAuthority = options.hostAuthority;
    this.auditSink = options.auditSink;
    this.auditRequired = options.auditRequired ?? false;
    this.auditTimeoutMs = options.auditTimeoutMs ?? 5_000;
    this.auditCapacity = Math.max(1, options.auditCapacity ?? DEFAULT_AUDIT_CAPACITY);
  }

  /**
   * 注册一个资源类型的评估器；返回撤销函数。同一资源类型重复注册
   * 抛错（§2.3）：后注册的条目加载失败，在插件状态中显示冲突。
   */
  evaluator(resourceType: string, evaluator: ResourceEvaluator): () => void {
    if (!resourceType || typeof resourceType !== 'string')
      throw new Error('授权评估器资源类型必须是非空字符串。');
    if (this.evaluators.has(resourceType))
      throw new Error(`资源类型 "${resourceType}" 的授权评估器冲突。`);
    const token = {};
    this.evaluators.set(resourceType, { evaluator, token });
    return () => {
      const current = this.evaluators.get(resourceType);
      if (current && current.token === token) this.evaluators.delete(resourceType);
    };
  }

  /** 当前已注册的资源类型（启动校验与诊断用）。 */
  evaluatorTypes(): readonly string[] {
    return [...this.evaluators.keys()];
  }

  /** 本宿主权威（组合根把评估器接到正确权威的端口上）。 */
  get authority(): ResourceAuthority {
    return this.hostAuthority;
  }

  /** 有界审计缓冲；持久审计经宿主 `auditSink` 落地。 */
  auditLog(): readonly AuthorizationAuditEntry[] {
    return structuredClone(this.auditRing);
  }

  /**
   * Coalescing key for a trusted host background scan, or `null` for a decision
   * that must always be written. Only a `backgroundScan` marker with a bare
   * `operation` context qualifies: any execution-ledger coordinate or evidence
   * stays a first-class audit row that can be re-read by decision id.
   */
  private backgroundScanKey(request: AuthorizationRequest): string | null {
    const context = request.context;
    if (context?.backgroundScan !== true) return null;
    if (
      context.callId !== undefined ||
      context.attemptId !== undefined ||
      context.generation !== undefined ||
      context.capabilityId !== undefined ||
      context.argumentsDigest !== undefined ||
      context.sessionId !== undefined ||
      context.projectId !== undefined ||
      context.dataClasses !== undefined
    )
      return null;
    return JSON.stringify([
      request.principal.kind === 'agent-run' ? request.principal.runId : principalLabel(request),
      request.action,
      request.resource.type,
      request.resource.id,
      request.resource.scope.tenantId,
      request.resource.scope.userId,
      context.operation ?? null
    ]);
  }

  /** A coalescible allow's shape; equal shapes share one persisted row. */
  private static allowShape(decision: Decision & { effect: 'allow' }): string {
    return JSON.stringify([
      decision.policyVersion,
      decision.expiresAt,
      decision.obligations.map(obligationKey).sort()
    ]);
  }

  private async audit(
    request: AuthorizationRequest,
    decision: Decision,
    supersedesDecisionId: string | null = null
  ): Promise<void> {
    const scanKey = this.backgroundScanKey(request);
    const coalescibleAllow =
      scanKey !== null && decision.effect === 'allow' && decision.evidence === undefined;
    const shape = coalescibleAllow
      ? AuthorizationPortService.allowShape(decision as Decision & { effect: 'allow' })
      : null;
    if (coalescibleAllow && this.backgroundScanAllows.get(scanKey!) === shape) return;
    // A refusal, evidence-backed decision, or changed allow shape must be
    // written. Clear the scan's marker so the next identical allow is recorded
    // as a fresh recovery row (it is re-armed only after a durable write).
    if (scanKey !== null) this.backgroundScanAllows.delete(scanKey);
    const initiator =
      request.principal.kind === 'agent-run' ? request.principal.initiator : request.principal;
    const represented = initiator.kind === 'device' ? initiator.onBehalfOf : null;
    const entry: AuthorizationAuditEntry = {
      decisionId: decision.decisionId,
      at: new Date().toISOString(),
      action: request.action,
      resourceType: request.resource.type,
      resourceId: request.resource.id,
      scopeTenantId: request.resource.scope.tenantId,
      scopeUserId: request.resource.scope.userId,
      principalKind: request.principal.kind,
      principalId: principalLabel(request),
      effect: decision.effect,
      reason:
        decision.effect === 'deny' || decision.effect === 'unavailable'
          ? /^[a-z][a-z0-9_.:-]{0,95}$/.test(decision.reason)
            ? decision.reason
            : 'policy_refused'
          : null,
      policyVersion:
        decision.evidence?.policyVersion ??
        (decision.effect === 'allow' ? decision.policyVersion : null),
      expiresAt: decision.effect === 'allow' ? decision.expiresAt : null,
      obligations: decision.effect === 'allow' ? decision.obligations : [],
      initiatorKind:
        request.principal.kind === 'agent-run' ? request.principal.initiator.kind : null,
      initiatorId:
        request.principal.kind === 'agent-run'
          ? principalLabel({ ...request, principal: request.principal.initiator })
          : null,
      representedKind: represented?.kind ?? null,
      representedId:
        represented === null
          ? null
          : represented.kind === 'account'
            ? represented.accountId
            : represented.ownerId,
      delegationId: request.principal.kind === 'agent-run' ? request.principal.delegationId : null,
      callId: request.context?.callId ?? null,
      attemptId: request.context?.attemptId ?? null,
      generation: request.context?.generation ?? null,
      operationVersion: request.context?.operationVersion ?? null,
      supersedesDecisionId,
      evidence: decision.evidence ?? null,
      evidenceStatus: decision.evidence
        ? 'recorded'
        : decision.effect === 'deny' && decision.reason === 'authorization_evidence_required'
          ? 'missing-required'
          : 'legacy-incomplete'
    };
    freezeSnapshot(entry);
    this.auditRing.push(entry);
    if (this.auditRing.length > this.auditCapacity) this.auditRing.shift();
    if ((this.auditRequired || decision.evidence) && !this.auditSink)
      throw new Error('authorization_audit_unavailable');
    if (!this.auditSink) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => this.auditSink!(entry)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('authorization_audit_timeout')),
            this.auditTimeoutMs
          );
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    // Record the coalescing marker only after the sink accepted the row, so a
    // failed or timed-out write can never make the next tick look persisted.
    if (coalescibleAllow) this.backgroundScanAllows.set(scanKey!, shape!);
  }

  async authorize(request: AuthorizationRequest): Promise<Decision> {
    // Detach before the first await. Extra top-level input cannot become a decision's evidence.
    request = freezeSnapshot(
      structuredClone({
        principal: request.principal,
        action: request.action,
        resource: request.resource,
        ...(request.context ? { context: request.context } : {})
      })
    );
    const registration = this.evaluators.get(request.resource.type);
    const delegation =
      request.principal.kind === 'agent-run'
        ? this.evaluators.get(DELEGATION_RESOURCE_TYPE)
        : undefined;
    const decision = await this.evaluate(request);
    try {
      await this.audit(request, decision);
    } catch {
      return reId({ effect: 'unavailable', decisionId: '', reason: 'authority_offline' });
    }
    if (decision.effect !== 'allow') return decision;
    const registered =
      this.evaluators.get(request.resource.type) === registration &&
      (request.principal.kind !== 'agent-run' ||
        this.evaluators.get(DELEGATION_RESOURCE_TYPE) === delegation);
    if (!this.auditSink)
      return registered
        ? decision
        : reId({ effect: 'unavailable', decisionId: '', reason: 'no_evaluator' });
    // Persisting evidence is an asynchronous boundary. It never extends a grant's lifetime.
    const current = registered
      ? await this.evaluate(request)
      : reId({ effect: 'unavailable', decisionId: '', reason: 'no_evaluator' });
    const expires = decision.expiresAt === null ? Infinity : Date.parse(decision.expiresAt);
    const currentExpires =
      current.effect === 'allow'
        ? current.expiresAt === null
          ? Infinity
          : Date.parse(current.expiresAt)
        : 0;
    const stable =
      current.effect === 'allow' &&
      current.policyVersion === decision.policyVersion &&
      authorizationSnapshotDigest(current.evidence ?? null) ===
        authorizationSnapshotDigest(decision.evidence ?? null) &&
      JSON.stringify(current.obligations.map(obligationKey).sort()) ===
        JSON.stringify(decision.obligations.map(obligationKey).sort()) &&
      expires > Date.now() &&
      currentExpires >= expires &&
      this.evaluators.get(request.resource.type) === registration &&
      (request.principal.kind !== 'agent-run' ||
        this.evaluators.get(DELEGATION_RESOURCE_TYPE) === delegation);
    if (stable) return decision;
    const refused =
      current.effect === 'allow'
        ? reId({ effect: 'unavailable', decisionId: '', reason: 'authority_offline' })
        : current;
    try {
      await this.audit(request, refused, decision.decisionId);
    } catch {
      /* Never restore allow after an audit outage. */
    }
    return refused;
  }

  private async evaluateOne(
    evaluator: ResourceEvaluator,
    request: AuthorizationRequest,
    evidenceRequired = evaluator.evidenceRequired ?? false
  ): Promise<Decision> {
    const decision = decisionSchema.parse(reId(await evaluator.evaluate(request)));
    if (decision.evidence) {
      const evidence = validateAuthorizationEvidence(decision.evidence);
      if (
        evidence.confirmedScopeDigest !== authorizationRequestDigest(request) ||
        (decision.effect === 'allow' && evidence.policyVersion !== decision.policyVersion)
      )
        throw new Error('authorization_evidence_mismatch');
    } else if (evidenceRequired && decision.effect === 'allow') {
      return reId({ effect: 'deny', decisionId: '', reason: 'authorization_evidence_required' });
    }
    return freezeSnapshot(decision);
  }

  private async evaluate(request: AuthorizationRequest): Promise<Decision> {
    // 1. 评估器缺失即拒绝。
    const registration = this.evaluators.get(request.resource.type);
    if (!registration) {
      const decision = reId({
        effect: 'unavailable',
        decisionId: '',
        reason: 'no_evaluator'
      });
      return decision;
    }
    const evaluator = registration.evaluator;

    // 2. 权威与本宿主不符：调用方改走 accountLinks.remote.call。
    if (evaluator.authority !== this.hostAuthority) {
      const decision = reId({ effect: 'unavailable', decisionId: '', reason: 'remote_authority' });
      return decision;
    }

    const delegation =
      request.principal.kind === 'agent-run'
        ? this.evaluators.get(DELEGATION_RESOURCE_TYPE)
        : undefined;
    let decision: Decision;
    try {
      if (request.principal.kind === 'agent-run') {
        // 3. 委托校验 + 发起人判定，取交集。委托评估器同样受第 2 步的
        // 权威约束：属于其他宿主时本宿主不能替它判定委托。
        if (!delegation) {
          decision = reId({ effect: 'unavailable', decisionId: '', reason: 'no_evaluator' });
        } else if (delegation.evaluator.authority !== this.hostAuthority) {
          decision = reId({ effect: 'unavailable', decisionId: '', reason: 'remote_authority' });
        } else {
          const evidenceRequired =
            evaluator.evidenceRequired || delegation.evaluator.evidenceRequired;
          const delegated = await this.evaluateOne(delegation.evaluator, request, evidenceRequired);
          if (
            this.evaluators.get(DELEGATION_RESOURCE_TYPE) !== delegation ||
            this.evaluators.get(request.resource.type) !== registration
          ) {
            decision = reId({ effect: 'unavailable', decisionId: '', reason: 'no_evaluator' });
          } else if (delegated.effect !== 'allow') {
            decision = reId(delegated);
          } else {
            const onBehalfOf = await this.evaluateOne(
              evaluator,
              {
                ...request,
                principal: request.principal.initiator
              },
              evidenceRequired
            );
            // Resource evaluators can await remote policy/storage. Recheck the live delegation last.
            const currentDelegation =
              onBehalfOf.effect === 'allow'
                ? await this.evaluateOne(delegation.evaluator, request, evidenceRequired)
                : delegated;
            decision =
              currentDelegation.effect !== 'allow'
                ? reId(currentDelegation)
                : onBehalfOf.effect === 'allow'
                  ? reId({
                      ...onBehalfOf,
                      policyVersion: [
                        ...new Set([
                          delegated.policyVersion,
                          currentDelegation.policyVersion,
                          onBehalfOf.policyVersion
                        ])
                      ].join('+'),
                      expiresAt: earliestExpiry(
                        earliestExpiry(delegated.expiresAt, currentDelegation.expiresAt),
                        onBehalfOf.expiresAt
                      ),
                      obligations: mergeObligations(
                        mergeObligations(delegated.obligations, currentDelegation.obligations),
                        onBehalfOf.obligations
                      )
                    })
                  : reId(onBehalfOf);
            const evidence = [delegated.evidence, currentDelegation.evidence, onBehalfOf.evidence];
            if (evidence.every((item): item is AuthorizationEvidence => item !== undefined)) {
              decision = {
                ...decision,
                evidence: combineAuthorizationEvidence(
                  request,
                  decision.effect === 'allow'
                    ? decision.policyVersion
                    : decision.evidence!.policyVersion,
                  evidence
                )
              };
            } else if (decision.effect === 'allow' && evidence.some(Boolean)) {
              // Partial evidence must never make a legacy delegation look fully evidenced.
              decision = reId({
                effect: 'deny',
                decisionId: '',
                reason: 'authorization_evidence_required'
              });
            }
          }
        }
      } else {
        // 4. 其他主体直接判定。
        decision = await this.evaluateOne(evaluator, request);
      }
    } catch {
      // 评估器失效是依赖故障，不是拒绝，更不是放行。
      decision = reId({ effect: 'unavailable', decisionId: '', reason: 'authority_offline' });
    }
    // Disposal/replacement invalidates pending evaluations as well as future requests.
    if (
      this.evaluators.get(request.resource.type) !== registration ||
      (request.principal.kind === 'agent-run' &&
        this.evaluators.get(DELEGATION_RESOURCE_TYPE) !== delegation)
    )
      decision = reId({ effect: 'unavailable', decisionId: '', reason: 'no_evaluator' });
    return decision;
  }
}

declare module '@keeco/cordis' {
  interface Context {
    authorization: AuthorizationPortService;
  }
}

/** 条目 `@keeco/identity/authorization`（根作用域，authority）。 */
export function createAuthorizationPortPlugin(options: AuthorizationPortOptions): Plugin.Object {
  return {
    name: 'keeco-identity-authorization-port',
    apply(ctx) {
      new AuthorizationPortService(ctx, options);
    }
  };
}

/**
 * 通用评估器工厂：业务条目只写判定函数，注册表语义由端口承担。
 * 决定中的 `decisionId` 由端口重新编号，无需自行生成。
 */
export function resourceAuthorizationEvaluator(
  evaluate: (request: AuthorizationRequest) => Promise<Decision>,
  options: { readonly authority?: ResourceAuthority; readonly policyVersion?: string } = {}
): ResourceEvaluator {
  return { authority: options.authority ?? 'account', evaluate };
}

/**
 * 把现有 `IdentityAuthorizationService`（目录权限权威）包成评估器
 * （§13：实现保留，接到端口后面）。`map` 把统一请求折成目录查询；
 * 目录拒绝映射为 `deny`，依赖故障原样抛出（端口记 `authority_offline`）。
 */
export function identityAuthorizationEvaluator(
  service: Pick<IdentityAuthorizationService, 'authorize'>,
  options: {
    readonly authority?: ResourceAuthority;
    readonly policyVersion?: string;
    readonly map: (request: AuthorizationRequest) => {
      subjectId: string;
      subjectKind?: 'user' | 'service';
      scope: AuthorizationScope;
      permission: string;
    };
  }
): ResourceEvaluator {
  const policyVersion = options.policyVersion ?? 'identity-directory';
  return {
    authority: options.authority ?? 'account',
    async evaluate(request) {
      const query = options.map(request);
      const decision = await service.authorize({
        subjectId: query.subjectId,
        ...(query.subjectKind ? { subjectKind: query.subjectKind } : {}),
        scope: query.scope,
        permission: query.permission
      });
      if (decision.allowed)
        return {
          effect: 'allow',
          decisionId: newEntityId(),
          policyVersion,
          expiresAt: null,
          obligations: [{ kind: 'audit' }]
        };
      return { effect: 'deny', decisionId: newEntityId(), reason: decision.reason };
    }
  };
}
