import type { StorageEngine } from '@keeco/storage/driver';
import type { InvocationContext } from '@keeco/agent-runtime';
import { sessionDocumentReferencesSchema } from '@keeco/contracts';
import { documentReviewScope } from './document-reference.js';
import {
  reviewScopeValid,
  type ReviewScope,
  type OfficeInvocationContext
} from '@keeco/office/portable';
export interface OfficeResourceRelease {
  /** Which per-call resource this reports ('office-cordis-scope', 'call-lease'). */
  readonly resource: string;
  /** True only when the resource's owner acknowledged the release. */
  readonly released: boolean;
  /** Failure detail when released is false; recorded, never thrown into the business result. */
  readonly failure?: string;
}

/** B05/V87: the invoke owner reports each per-call resource release here. */
export type OfficeReleaseReporter = (release: OfficeResourceRelease) => void;

export type OfficeUseDatabase = Pick<StorageEngine, 'query'>;
type SessionReview = ReviewScope & { comparisonRole?: 'source' | 'target' };

export interface OfficeUseTargetOptions {
  engine?: OfficeUseDatabase;
  /** Host-owned authority adapter; model input never supplies this function. */
  authorize?: (invocation: InvocationContext) => Promise<SessionReview[] | null>;
  committedEdits?: (
    runId: string
  ) => Promise<readonly import('@keeco/harness').CallCorrelationRecord[]>;
  invoke(
    context: OfficeInvocationContext,
    operation: string,
    body: string,
    key: string,
    report: OfficeReleaseReporter
  ): Promise<unknown>;
  /**
   * B05/V87: per-call resource release failures — recorded here (monitor or
   * log), never rewriting the settled business receipt. The receipt itself
   * carries the release status separately from the business result.
   */
  onResourceFailure?: (message: string) => void;
  /**
   * B05 lease fold: when provided, each call acquires a harness lease BEFORE
   * the per-call Office scope mounts, and the scope's release joins the
   * LEASE's release — the outer empty-Fiber proof is replaced by a real
   * admission-tracked boundary (admission closes, in-flight counted, office
   * scope confirmed by its owner before the lease leaves).
   */
  acquireCallLease?: (context: OfficeInvocationContext) => Promise<{
    release(): Promise<void>;
    readonly cancellation: { readonly signal: AbortSignal };
  } | null>;
}

/**
 * The sealed inner run must still belong to a durable lane with the same
 * principal. A free Agent run cannot borrow this target merely by naming its
 * capability, and model arguments never choose the actor.
 *
 * Unified Session membership remains the authority. Selected ranges come
 * from the accepted input's server-verified ceiling, following parent runs
 * for delegated work; model arguments cannot mint or replace them.
 */
export async function authorizeOfficeUse(
  engine: OfficeUseDatabase,
  invocation: {
    runId: string;
    principal: Pick<
      InvocationContext['principal'],
      'tenantId' | 'workspaceId' | 'subjectId' | 'subjectKind'
    >;
  }
): Promise<SessionReview[] | null> {
  const principal = invocation.principal;
  const { rows } = await engine.query(
    `WITH RECURSIVE lineage AS (
       SELECT id, parent_run_id, tenant_id, session_id, 0 AS depth FROM agent_runs
       WHERE id=? AND tenant_id=?
       UNION ALL SELECT p.id, p.parent_run_id, p.tenant_id, p.session_id, l.depth+1
       FROM agent_runs p JOIN lineage l ON p.id=l.parent_run_id
       WHERE p.tenant_id=? AND l.depth<32
     ) SELECT '{"documentReferences":' ||
         CAST(i.authority_ceiling -> 'documentReferences' AS TEXT) || '}' AS ceiling
     FROM agent_runs n
     JOIN session_memberships m ON m.session_id=n.session_id AND m.tenant_id=n.tenant_id
       AND m.principal_type='human' AND m.principal_id=? AND m.status='active'
     LEFT JOIN lineage l ON 1=1
     LEFT JOIN session_inputs i ON i.tenant_id=l.tenant_id
       AND i.session_id=l.session_id AND i.claimed_by_run=l.id
     WHERE n.id=? AND n.tenant_id=? AND n.workspace_id=? AND n.session_id IS NOT NULL
       AND n.principal_subject_kind='user' AND n.principal_subject_id=?
     ORDER BY l.depth`,
    [
      invocation.runId,
      principal.tenantId,
      principal.tenantId,
      principal.subjectId,
      invocation.runId,
      principal.tenantId,
      principal.workspaceId,
      principal.subjectId
    ]
  );
  if (rows.length === 0) return null;
  const references = sessionDocumentReferencesSchema.safeParse(
    sealedDocumentReferences(rows.map((row) => row['ceiling']))
  );
  if (!references.success) throw new Error('office_review_scope_invalid');
  return references.data.map((reference) => {
    const scope = documentReviewScope(reference.selection, reference.annotations);
    if (!reviewScopeValid(scope)) throw new Error('office_review_scope_invalid');
    return {
      ...scope,
      intent: reference.intent ?? 'suggest',
      ...(reference.comparisonRole && { comparisonRole: reference.comparisonRole })
    };
  });
}

/** The nearest claimed input in the run lineage that carries selected document references. */
function sealedDocumentReferences(ceilings: readonly unknown[]): unknown[] {
  for (const ceiling of ceilings) {
    if (ceiling === null || ceiling === undefined) continue;
    const parsed: unknown = JSON.parse(String(ceiling));
    const references =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)['documentReferences']
        : undefined;
    if (references === undefined || references === null) continue;
    if (!Array.isArray(references)) throw new Error('office_review_scope_invalid');
    if (references.length > 0) return references;
  }
  return [];
}

export function officeUseAuthorizer(engine: StorageEngine) {
  return (invocation: Parameters<typeof authorizeOfficeUse>[1]) =>
    authorizeOfficeUse(engine, invocation);
}
