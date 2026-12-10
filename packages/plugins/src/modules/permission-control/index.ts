import type { Plugin } from '@keeco/cordis';
import { permissionDisposition, toolPermissionRule, type ToolApprovalMode } from '@keeco/contracts';
import type { PreToolDecision } from '@keeco/harness/runtime/tools';

export { permissionCommandDefinition } from './command.js';
export * from './execution.js';
export * from './risk.js';

type Ask = Extract<PreToolDecision, { kind: 'ask' }>;
export interface PermissionFacts {
  mode: ToolApprovalMode;
  revision: number;
  sideEffect: 'none' | 'idempotent' | 'external-unknown';
  risk: NonNullable<Ask['operationRisk']>;
  authorization: { kind: 'granted' } | { kind: 'missing' | 'denied'; reason: string };
  delegationKey?: string;
  mandatoryReason?: string | undefined;
  sessionOwned?: boolean;
  taskCoversOperation?: boolean;
  review?: () => Promise<{ choice: 'allow' | 'ask' | 'deny'; reason: string } | undefined>;
}

export type PermissionRule =
  'authority' | 'delegation' | 'mandatory' | 'session-owned' | 'task-grant' | 'mode' | 'review';
export interface PermissionVerdict {
  rule: PermissionRule;
  decision: PreToolDecision;
}

/** Only host-resolved facts enter this policy. Both the journal and dispatcher consume its verdict. */
export const permissionControl = Object.freeze({
  async decide(facts: PermissionFacts): Promise<PermissionVerdict> {
    const { authorization, mandatoryReason, mode, revision: approvalRevision } = facts;
    const rule = toolPermissionRule({
      mode,
      sideEffect: facts.sideEffect,
      authority: authorization.kind,
      mandatory: !!mandatoryReason,
      sessionOwned: facts.sessionOwned,
      taskCoversOperation: facts.taskCoversOperation
    });
    const review = rule === 'review' ? await facts.review?.() : undefined;
    const kind = permissionDisposition(rule, review?.choice);
    const basis = rule === 'allow' || rule === 'ask' ? 'mode' : rule;
    if (kind === 'allow') return { rule: basis, decision: { kind, approvalRevision } };
    if (kind === 'deny') {
      const reason = authorization.kind === 'denied' ? authorization.reason : review!.reason;
      return { rule: basis, decision: { kind, reason } };
    }
    const missing = authorization.kind === 'missing';
    const reason =
      missing || mandatoryReason
        ? [missing && authorization.reason, mandatoryReason].filter(Boolean).join(' ')
        : rule === 'review'
          ? (review?.reason ?? '自动审查暂不可用，请确认本次操作。')
          : mode === 'always_ask'
            ? '你选择了「始终询问」，此工具操作需要你的同意。'
            : '此操作会新建、修改数据或产生外部影响，需要你的同意。';
    return {
      rule: basis,
      decision: {
        kind,
        approvalRevision,
        operationRisk: facts.risk,
        ...(missing
          ? {
              requiresAuthorization: true,
              ...(facts.delegationKey ? { delegationKey: facts.delegationKey } : {})
            }
          : {}),
        approvalReason:
          rule === 'mandatory'
            ? 'mandatory-confirmation'
            : rule === 'delegation'
              ? 'delegation-required'
              : 'operation-confirmation',
        reason
      }
    };
  }
});

declare module '@keeco/cordis' {
  interface Context {
    permissionControl: { available: true };
  }
}
export const permissionControlProjection = {
  key: 'keeco.permission-control',
  version: '0.1.0',
  uiService: 'permissionControl'
} as const;

export const permissionControlPlugin: Plugin.Object = {
  name: 'keeco-permission-control',
  apply(ctx) {
    ctx.provide('permissionControl', { available: true });
  }
};
export default permissionControlPlugin;
