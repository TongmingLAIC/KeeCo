import type { AppInvocationCapabilityReference } from './retired-application.js';
import type { NativeToolDispatchReference } from './native-tool-dispatch.js';
import type { PluginComponentBinding } from './plugin-definition.js';
import { z } from 'zod';
import type { OwnerScopeRef, Principal } from './principal.js';

/**
 * 统一授权端口契约（2026-10-30 身份、设备与连接器的插件设计 §4.2）。
 *
 * 数据类型在前端可用；带函数的运行时接口（`AuthorizationService`、
 * `ResourceEvaluator`）在 `@keeco/identity` 中。
 */

/** 操作触达的数据类别；出站网关按此执行 `egress-check` 义务。 */
export const dataClassSchema = z.enum([
  'personal-read',
  'personal-write',
  'enterprise-read',
  'enterprise-write',
  'external-write',
  'message-send'
]);
export type DataClass = z.infer<typeof dataClassSchema>;

/** `approval_required` 决定要求的人工审批种类。 */
export const approvalKindSchema = z.enum([
  'tool-invocation',
  'external-write',
  'scope-expansion',
  'delegation'
]);
export type ApprovalKind = z.infer<typeof approvalKindSchema>;

/**
 * 决定附带的义务。调用方必须全部执行；未执行的义务使决定失效。
 */
export const obligationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('audit') }),
  z.strictObject({ kind: z.literal('egress-check'), dataClasses: z.array(dataClassSchema).min(1) }),
  z.strictObject({ kind: z.literal('enterprise-cache'), tenantId: z.string().min(1) }),
  z.strictObject({ kind: z.literal('budget'), fundingSourceId: z.string().min(1) })
]);
export type Obligation = z.infer<typeof obligationSchema>;

export interface AuthorizationRequest {
  readonly principal: Principal;
  /** 如 'connection.create'、'connector.invoke'、'session.read'。 */
  readonly action: string;
  readonly resource: {
    readonly type: string;
    readonly id: string | null;
    readonly scope: OwnerScopeRef;
  };
  readonly context?: {
    readonly sessionId?: string;
    readonly projectId?: string;
    readonly dataClasses?: readonly DataClass[];
    readonly operation?: string;
    /**
     * Set by a trusted host for its own periodic scan (agenda/todo reminders).
     * The port still authorizes every tick so revocation and plugin disablement
     * apply immediately, but coalesces repeated identical `allow` rows so an
     * idle host does not grow the durable audit table. Never inferred from
     * caller input; only a bare `operation` marker is coalescible.
     */
    readonly backgroundScan?: true;
    /** Trusted execution ledger context; never copied from tool arguments. */
    readonly capabilityId?: string;
    readonly operationVersion?: string;
    readonly callId?: string;
    readonly attemptId?: string;
    readonly generation?: number;
    readonly nativeTool?: NativeToolDispatchReference;
    /** Present in historical contexts. An archived Application pin cannot authorize a call. */
    readonly application?: AppInvocationCapabilityReference;
    /** Exact installed plugin contribution resolved from the sealed execution binding. */
    readonly pluginComponent?: PluginComponentBinding;
    /** Minted by the installed Bundle host after resolving its original tool arguments. */
    readonly bundlePermission?: { operation: string; index: number; argumentsDigest: string };
    readonly argumentsDigest?: string;
    /** Proposed sublicense conditions; the original agent evaluator resolves all rights. */
    readonly licenseIssuance?: {
      readonly candidateId: string;
      readonly candidateDigest: string;
      readonly terms: unknown;
      readonly idempotencyKey: string;
      readonly parent: { readonly id: string; readonly contentDigest: string };
    };
    /** Explicit replacement target, never a claim of license authority. */
    readonly licenseReplacement?: {
      readonly expectedDigest: string;
      readonly candidateId: string;
      readonly candidateDigest: string;
    };
    /** Requested license use coordinates, not a claim of rights or execution identity. */
    readonly licenseUse?: {
      readonly candidateId: string;
      readonly candidateDigest: string;
      readonly form: 'browser' | 'a2a' | 'acp';
      readonly hostId: string;
    };
  };
}

/** 资源数据归哪个权威；与本宿主不符时端口返回 `unavailable/remote_authority`。 */
export type ResourceAuthority = 'device' | 'account';

const authorizationDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const evidenceLabelSchema = z.string().min(1).max(256);

/** Immutable, non-secret references. Resolution and current validity belong to the owning domain. */
export const authorizationBasisRefSchema = z.strictObject({
  authority: z.enum(['device', 'account']),
  domain: z.enum(['identity', 'agent', 'capability', 'budget', 'artifact', 'source']),
  scope: z.strictObject({ tenantId: evidenceLabelSchema, userId: evidenceLabelSchema }),
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  revision: evidenceLabelSchema,
  contentDigest: authorizationDigestSchema
});
export type AuthorizationBasisRef = z.infer<typeof authorizationBasisRefSchema>;

export const authorizationEvidenceSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    basis: z.array(authorizationBasisRefSchema).min(1).max(128),
    confirmedScopeDigest: authorizationDigestSchema,
    policyVersion: evidenceLabelSchema
  })
  .superRefine((evidence, ctx) => {
    const revisions = new Map<string, string>();
    evidence.basis.forEach((ref, index) => {
      const key = JSON.stringify([
        ref.authority,
        ref.domain,
        ref.scope.tenantId,
        ref.scope.userId,
        ref.id,
        ref.revision
      ]);
      const previous = revisions.get(key);
      if (previous !== undefined && previous !== ref.contentDigest)
        ctx.addIssue({
          code: 'custom',
          path: ['basis', index, 'contentDigest'],
          message: '不可变修订摘要冲突'
        });
      revisions.set(key, ref.contentDigest);
    });
  });
export type AuthorizationEvidence = z.infer<typeof authorizationEvidenceSchema>;

export type Decision = { readonly evidence?: AuthorizationEvidence | undefined } & (
  | {
      effect: 'allow';
      decisionId: string;
      policyVersion: string;
      expiresAt: string | null;
      obligations: readonly Obligation[];
    }
  | { effect: 'deny'; decisionId: string; reason: string }
  | { effect: 'step_up'; decisionId: string; method: 'password' | 'device-presence' }
  | { effect: 'approval_required'; decisionId: string; approval: ApprovalKind }
  | {
      effect: 'unavailable';
      decisionId: string;
      reason: 'no_evaluator' | 'remote_authority' | 'authority_offline';
    }
);

export const decisionSchema: z.ZodType<Decision> = z.discriminatedUnion('effect', [
  z.strictObject({
    effect: z.literal('allow'),
    decisionId: z.string().min(1),
    policyVersion: z.string(),
    evidence: authorizationEvidenceSchema.optional(),
    expiresAt: z.string().nullable(),
    obligations: z.array(obligationSchema)
  }),
  z.strictObject({
    effect: z.literal('deny'),
    decisionId: z.string().min(1),
    reason: z.string().min(1),
    evidence: authorizationEvidenceSchema.optional()
  }),
  z.strictObject({
    effect: z.literal('step_up'),
    decisionId: z.string().min(1),
    method: z.enum(['password', 'device-presence']),
    evidence: authorizationEvidenceSchema.optional()
  }),
  z.strictObject({
    effect: z.literal('approval_required'),
    decisionId: z.string().min(1),
    approval: approvalKindSchema,
    evidence: authorizationEvidenceSchema.optional()
  }),
  z.strictObject({
    effect: z.literal('unavailable'),
    decisionId: z.string().min(1),
    reason: z.enum(['no_evaluator', 'remote_authority', 'authority_offline']),
    evidence: authorizationEvidenceSchema.optional()
  })
]);

export type DecisionEffect = Decision['effect'];

/** `allow` 之外的决定原因词表（HTTP 映射与审计共用）。 */
export function decisionStatus(effect: Exclude<DecisionEffect, 'allow'>): number {
  switch (effect) {
    case 'deny':
      return 403;
    case 'step_up':
      return 401;
    case 'approval_required':
      return 202;
    case 'unavailable':
      return 503;
  }
}
