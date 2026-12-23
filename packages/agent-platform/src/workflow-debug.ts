import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { AgentPlatformError } from './types.js';
import { DIGEST_PATTERN } from './spec.js';
import type { WorkflowSpec } from './workflow-spec.js';

/**
 * Workflow debug compile domain, ported from the legacy
 * `workflow_debug_deployment.go` semantics at record level: a debug runtime
 * revision is the minted compile product of one authoring snapshot, with real
 * digests, a 24h TTL (legacy `workflowDebugRuntimeTTL`) and manual/http-only
 * triggers (legacy admission rule; a default manual trigger is synthesized
 * when the spec declares none). Execution triggering needs the P05 executor
 * and is deliberately not here — nothing in this module fabricates a run.
 */

export const WORKFLOW_DEBUG_TTL_MS = 24 * 3_600_000;
export const WORKFLOW_DEBUG_MANUAL_TRIGGER_ID = 'workflow-debug-manual';
export const WORKFLOW_DEBUG_REVISION_SCHEMA = 'workflow-debug-runtime-revision.tlaic.io/v1';

export const newWorkflowDebugRevisionId = () => newEntityId();

export interface WorkflowDebugTrigger {
  readonly triggerId: string;
  readonly kind: 'manual' | 'http';
}

export interface WorkflowDebugRuntimeRevisionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly snapshotId: string;
  readonly behaviorDigest: string;
  readonly revisionDigest: string;
  readonly planDigest: string;
  readonly triggers: readonly WorkflowDebugTrigger[];
  readonly environmentId: string;
  readonly candidateId?: string;
  readonly pluginResolutionDigests?: readonly string[];
  readonly createdBy: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

const sha256 = (body: string): string =>
  `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;

/**
 * Debug trigger projection (legacy): only manual/http triggers are admissible
 * for trial runs; when the spec declares none, the default manual trigger is
 * synthesized (legacy workflow-debug-manual).
 */
export function debugTriggersOf(spec: WorkflowSpec): WorkflowDebugTrigger[] {
  const projected = spec.triggerContract.triggers
    .filter((trigger) => trigger.kind === 'manual' || trigger.kind === 'http')
    .map((trigger) => ({ triggerId: trigger.id, kind: trigger.kind as 'manual' | 'http' }));
  if (projected.length > 0) return projected;
  return [{ triggerId: WORKFLOW_DEBUG_MANUAL_TRIGGER_ID, kind: 'manual' }];
}

/** Plan digest over the pinned behavior + projected triggers. */
export function debugPlanDigest(
  behaviorDigest: string,
  triggers: readonly WorkflowDebugTrigger[]
): string {
  if (!DIGEST_PATTERN.test(behaviorDigest))
    throw new AgentPlatformError('agent_invalid', 'behavior digest malformed');
  return sha256(
    stableStringify({
      schemaVersion: 'workflow-debug-plan.tlaic.io/v1',
      behaviorDigest,
      triggers
    })
  );
}

/**
 * Revision digest — the idempotency anchor. Deliberately excludes createdAt /
 * expiresAt so recompiling an unchanged snapshot replays to the same row.
 */
export function debugRevisionDigest(input: {
  tenantId: string;
  workflowId: string;
  snapshotId: string;
  behaviorDigest: string;
  planDigest: string;
  environmentId: string;
  candidateId?: string;
  pluginResolutionDigests?: readonly string[];
}): string {
  return sha256(
    stableStringify({
      schemaVersion: WORKFLOW_DEBUG_REVISION_SCHEMA,
      tenantId: input.tenantId,
      workflowId: input.workflowId,
      snapshotId: input.snapshotId,
      behaviorDigest: input.behaviorDigest,
      planDigest: input.planDigest,
      environmentId: input.environmentId,
      ...(input.candidateId
        ? {
            candidateId: input.candidateId,
            pluginResolutionDigests: [...(input.pluginResolutionDigests ?? [])].sort()
          }
        : {})
    })
  );
}

/** Legacy expiry rule: a revision whose TTL has passed admits nothing. */
export function isDebugRevisionExpired(
  revision: Pick<WorkflowDebugRuntimeRevisionRecord, 'expiresAt'>,
  now: Date
): boolean {
  return now.getTime() >= revision.expiresAt.getTime();
}
