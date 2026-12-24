import type { RunStore, ToolApprovalPolicy } from '@keeco/agent-runtime';
import type { StorageEngine } from '@keeco/storage/driver';
import {
  sessionPolicyFor,
  sessionInternalTools,
  type SessionPolicy,
  type SelectedEdit
} from '@keeco/plugins/composition/session-policy';

export interface SessionApprovalPolicyOptions {
  selectedEditAuthorized?(
    input: SelectedEdit & { runId: string; tenantId: string },
    policy: SessionPolicy
  ): Promise<boolean>;
  sessionOwnedTools?: () => readonly string[];
  /** Historical compatibility hook; latest-writer provenance no longer grants approval. */
  createdInSession?(input: {
    runId: string;
    tenantId: string;
    documentId: string;
  }): Promise<boolean>;
}

export function createSessionApprovalPolicy(
  options: SessionApprovalPolicyOptions
): ToolApprovalPolicy {
  return {
    async waiver({ runId, tenantId, capabilityId, arguments: args, mode }) {
      const policy = sessionPolicyFor(capabilityId);
      const fact = policy?.classify?.(capabilityId, args);
      if (fact === 'confirmation') return 'confirmation-required';
      if (
        sessionInternalTools.has(capabilityId) ||
        fact === 'metadata' ||
        fact === 'internal' ||
        options.sessionOwnedTools?.().includes(capabilityId)
      )
        return 'session-owned';
      if (mode === 'always_ask') return null;
      if (fact === 'read' || fact === 'selection-read' || fact === 'new-resource')
        return 'session-owned';
      if (
        policy &&
        typeof fact === 'object' &&
        (mode === 'on_demand' || mode === 'on_risk') &&
        (await options.selectedEditAuthorized?.({ ...fact, runId, tenantId }, policy))
      )
        return 'session-owned';
      return null;
    }
  };
}

/** Every sealed scope for this document must authorize an edit of the same base. */
export function sessionOwnershipPolicy(options: {
  runs: Pick<RunStore, 'getRun'>;
  engine: Pick<StorageEngine, 'query'>;
  sessionOwnedTools?: () => readonly string[];
}): ToolApprovalPolicy {
  return createSessionApprovalPolicy({
    ...(options.sessionOwnedTools ? { sessionOwnedTools: options.sessionOwnedTools } : {}),
    async selectedEditAuthorized({ runId, tenantId, documentId, baseVersion, baseDigest }, policy) {
      if (!policy.selections) return false;
      const run = await options.runs.getRun(runId);
      const principal = run?.binding?.principal;
      if (!run || run.tenantId !== tenantId || principal?.subject.kind !== 'user') return false;
      const scopes = await policy.selections(options.engine, {
        runId,
        principal: {
          tenantId,
          workspaceId: run.workspaceId,
          subjectId: principal.subject.id,
          subjectKind: 'user'
        }
      });
      const matching = scopes?.filter((scope) => scope.documentId === documentId) ?? [];
      return (
        matching.length > 0 &&
        matching.every(
          (scope) =>
            scope.intent === 'edit' && scope.version === baseVersion && scope.digest === baseDigest
        )
      );
    }
  });
}
