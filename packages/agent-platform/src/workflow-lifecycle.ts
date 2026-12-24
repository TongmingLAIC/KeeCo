import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { AgentPlatformError } from './types.js';
import { DIGEST_PATTERN } from './spec.js';
import type { ReleaseChannel } from './lifecycle.js';

/**
 * Workflow production chain domain, mirroring the agent
 * lifecycle (0016/lifecycle.ts) against the legacy workflow contract
 * (`workflow.ts`: candidates → validations → admission-decisions → revisions
 * → releases/revocations → runtime-revisions):
 * - a candidate commits to an authoring snapshot (behavior + view digest) and
 *   a canonical workflow behavior digest;
 * - validation evidence is append-only and content-addressed — the platform
 *   records attested suite results and can really run the structural
 *   `spec-canonical` suite itself; it never fabricates suite executions;
 * - admission decisions are append-only and digest-chained; the admission
 *   controller computes the outcome from recorded evidence (approved iff
 *   every required suite passed and none failed); revocation must supersede
 *   an APPROVED decision of the same candidate;
 * - releases require an approved, non-revoked revision; publish mints the
 *   deployment + runtime revision pins atomically; publish/revoke are
 *   idempotent via store uniqueness;
 * - digests use workflow-prefixed schema labels and are authoritative only
 *   within this platform (same boundary as P12b).
 */

export const newWorkflowSnapshotId = () => newEntityId();
export const newWorkflowCandidateId = () => newEntityId();
export const newWorkflowEvidenceId = () => newEntityId();
export const newWorkflowDecisionId = () => newEntityId();
export const newWorkflowReleaseId = () => newEntityId();
export const newWorkflowRevocationId = () => newEntityId();
export const newWorkflowRuntimeRevisionId = () => newEntityId();
export const newWorkflowDeploymentRevisionId = () => newEntityId();
export const newWorkflowCompositionRevisionId = () => newEntityId();

/** The suite this platform can really execute: canonical spec validation. */
export const SPEC_CANONICAL_SUITE = 'spec-canonical';

export type WorkflowSnapshotPurpose = 'admission' | 'debug';
export type WorkflowValidationResult = 'passed' | 'failed' | 'inconclusive';
export type WorkflowAdmissionOutcome = 'approved' | 'denied' | 'revoked';
export type WorkflowExecutionMode = 'auto' | 'sandbox' | 'platform' | 'external';

export interface WorkflowAuthoringSnapshotRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly purpose: WorkflowSnapshotPurpose;
  readonly behaviorDigest: string;
  readonly viewDigest: string;
  /** Pinned canonical spec (0019); null only for rows predating the column. */
  readonly canonicalSpec?: unknown;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface WorkflowCandidateRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly snapshotId: string;
  readonly canonicalSpec: unknown;
  readonly behaviorDigest: string;
  readonly candidateDigest: string;
  readonly compilerVersion: string;
  readonly schemaVersion: string;
  readonly requiredSuites: readonly string[];
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface WorkflowValidationFinding {
  readonly code: string;
  readonly path: string;
  readonly expected: string;
  readonly actual: string;
  readonly message?: string;
}

export interface WorkflowValidationEvidenceRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly suite: string;
  readonly result: WorkflowValidationResult;
  readonly reasonCodes: readonly string[];
  readonly findings: readonly WorkflowValidationFinding[];
  readonly evidenceDigest: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface WorkflowAdmissionDecisionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly outcome: WorkflowAdmissionOutcome;
  readonly reasonCodes: readonly string[];
  readonly decisionDigest: string;
  readonly supersedesDecisionId: string | null;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface WorkflowProductionReleaseRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly revisionId: string;
  readonly revisionDigest: string;
  readonly channel: ReleaseChannel;
  readonly releaseNotes: string;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  readonly rolloutConstraints: readonly string[];
  readonly environmentId: string;
  readonly executionMode: WorkflowExecutionMode | null;
  readonly providerId: string | null;
  readonly externalRouteRef: string | null;
  readonly releaseDigest: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface WorkflowReleaseRevocationRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly releaseId: string;
  readonly reasonCode: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface WorkflowRuntimeRevisionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly workflowId: string;
  readonly releaseId: string;
  readonly revisionId: string;
  readonly revisionDigest: string;
  readonly deploymentRevisionId: string;
  readonly deploymentRevisionDigest: string;
  readonly planDigest: string;
  /** The runtime revision's own digest (column revision_digest_value). */
  readonly runtimeRevisionDigest: string;
  readonly compositionRevisionId: string;
  readonly compositionRevisionDigest: string;
  readonly pluginResolutionDigests: readonly string[];
  readonly createdAt: Date;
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

export function assertWorkflowDigest(value: string, field: string): void {
  if (!DIGEST_PATTERN.test(value))
    throw new AgentPlatformError('agent_invalid', `${field} must be sha256:<64 hex>`);
}

const REASON_CODE = /^[A-Za-z0-9\-_.]{1,128}$/;

export function normalizeWorkflowReasonCodes(codes: readonly string[]): string[] {
  const unique = [...new Set(codes.map((code) => code.trim()))].sort();
  for (const code of unique) {
    if (!REASON_CODE.test(code))
      throw new AgentPlatformError('agent_invalid', `reason code '${code}' malformed`);
  }
  return unique;
}

/** Candidate authority digest: behavior digest pinned to its authoring snapshot. */
export function workflowCandidateDigest(
  behaviorDigest: string,
  snapshot: { behaviorDigest: string; viewDigest: string }
): string {
  assertWorkflowDigest(behaviorDigest, 'behaviorDigest');
  return sha256(
    stableStringify({
      schemaVersion: 'workflow-candidate.tlaic.io/v1',
      behaviorDigest,
      snapshotBehaviorDigest: snapshot.behaviorDigest,
      snapshotViewDigest: snapshot.viewDigest
    })
  );
}

/** Evidence digest: content-addressed suite result (idempotency anchor). */
export function workflowEvidenceDigest(
  evidence: Omit<WorkflowValidationEvidenceRecord, 'id' | 'evidenceDigest' | 'createdAt'>
): string {
  return sha256(
    stableStringify({
      schemaVersion: 'workflow-validation-evidence.tlaic.io/v1',
      tenantId: evidence.tenantId,
      workflowId: evidence.workflowId,
      candidateId: evidence.candidateId,
      candidateDigest: evidence.candidateDigest,
      suite: evidence.suite,
      result: evidence.result,
      reasonCodes: evidence.reasonCodes,
      findings: evidence.findings,
      createdBy: evidence.createdBy
    })
  );
}

/** Decision digest chain (workflow-admission-decision.tlaic.io/v1). */
export function workflowDecisionDigest(
  decision: Omit<WorkflowAdmissionDecisionRecord, 'id' | 'decisionDigest' | 'createdAt'>,
  supersedes: WorkflowAdmissionDecisionRecord | null
): string {
  const value: Record<string, unknown> = {
    schemaVersion: 'workflow-admission-decision.tlaic.io/v1',
    tenantId: decision.tenantId,
    workflowId: decision.workflowId,
    candidateId: decision.candidateId,
    candidateDigest: decision.candidateDigest,
    outcome: decision.outcome,
    reasonCodes: decision.reasonCodes,
    createdBy: decision.createdBy
  };
  if (supersedes !== null) value['supersedesDecisionDigest'] = supersedes.decisionDigest;
  return sha256(stableStringify(value));
}

/** Effective admission state of a workflow candidate from its decisions. */
export function workflowAdmissionStatusOf(
  decisions: readonly WorkflowAdmissionDecisionRecord[]
): 'pending' | 'approved' | 'denied' | 'revoked' {
  let status: 'pending' | 'approved' | 'denied' | 'revoked' = 'pending';
  let approvedId: string | null = null;
  const ordered = [...decisions].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  for (const decision of ordered) {
    if (decision.outcome === 'approved') {
      approvedId = decision.id;
      status = 'approved';
    } else if (decision.outcome === 'denied') {
      if (status === 'pending') status = 'denied';
    } else if (decision.outcome === 'revoked' && decision.supersedesDecisionId === approvedId) {
      status = 'revoked';
    }
  }
  return status;
}

/**
 * The admission controller's outcome rule: approved iff every required suite
 * has at least one passed evidence row and no suite has a failed row.
 */
export function admissionOutcomeFromEvidence(
  requiredSuites: readonly string[],
  evidence: readonly WorkflowValidationEvidenceRecord[]
): { outcome: 'approved' | 'denied'; reasonCodes: string[] } {
  const failed = new Set(evidence.filter((row) => row.result === 'failed').map((row) => row.suite));
  if (failed.size > 0)
    return { outcome: 'denied', reasonCodes: [...failed].sort().map((s) => `suite_failed.${s}`) };
  const passed = new Set(evidence.filter((row) => row.result === 'passed').map((row) => row.suite));
  const missing = requiredSuites.filter((suite) => !passed.has(suite));
  if (missing.length > 0)
    return {
      outcome: 'denied',
      reasonCodes: [...missing].sort().map((s) => `evidence_missing.${s}`)
    };
  return { outcome: 'approved', reasonCodes: [] };
}

/** Release digest (workflow-release.tlaic.io/v1). */
export function workflowReleaseDigest(
  release: Omit<WorkflowProductionReleaseRecord, 'releaseDigest'>
): string {
  return sha256(
    stableStringify({
      schemaVersion: 'workflow-release.tlaic.io/v1',
      tenantId: release.tenantId,
      id: release.id,
      workflowId: release.workflowId,
      revisionId: release.revisionId,
      revisionDigest: release.revisionDigest,
      channel: release.channel,
      releaseNotes: release.releaseNotes,
      ...(release.i18n ? { i18n: release.i18n } : {}),
      rolloutConstraints: release.rolloutConstraints,
      environmentId: release.environmentId,
      executionMode: release.executionMode,
      providerId: release.providerId,
      externalRouteRef: release.externalRouteRef,
      createdBy: release.createdBy,
      createdAt: release.createdAt.toISOString()
    })
  );
}

/** Mint the deployment + runtime + composition pins for a release (all real digests). */
export function mintRuntimeRevision(input: {
  tenantId: string;
  release: WorkflowProductionReleaseRecord;
  planDigest: string;
  pluginResolutionDigests: readonly string[];
  now: Date;
}): WorkflowRuntimeRevisionRecord {
  const { release } = input;
  const pluginResolutionDigests = [...input.pluginResolutionDigests].sort();
  if (pluginResolutionDigests.some((digest) => !DIGEST_PATTERN.test(digest)))
    throw new AgentPlatformError('agent_invalid', 'plugin resolution digest is malformed');
  const deploymentRevisionId = newWorkflowDeploymentRevisionId();
  const deploymentRevisionDigest = sha256(
    stableStringify({
      schemaVersion: 'workflow-deployment-revision.tlaic.io/v1',
      tenantId: input.tenantId,
      id: deploymentRevisionId,
      workflowId: release.workflowId,
      workflowReleaseId: release.id,
      workflowRevisionId: release.revisionId,
      workflowRevisionDigest: release.revisionDigest,
      workflowPlanDigest: input.planDigest,
      environmentId: release.environmentId,
      executionMode: release.executionMode,
      providerId: release.providerId,
      externalRouteRef: release.externalRouteRef
    })
  );
  const runtimeRevisionId = newWorkflowRuntimeRevisionId();
  const runtimeRevisionDigest = sha256(
    stableStringify({
      schemaVersion: 'workflow-runtime-revision.tlaic.io/v1',
      tenantId: input.tenantId,
      id: runtimeRevisionId,
      workflowId: release.workflowId,
      workflowReleaseId: release.id,
      workflowRevisionId: release.revisionId,
      workflowRevisionDigest: release.revisionDigest,
      deploymentRevisionId,
      deploymentRevisionDigest,
      workflowPlanDigest: input.planDigest
    })
  );
  const compositionRevisionId = newWorkflowCompositionRevisionId();
  const compositionRevisionDigest = sha256(
    stableStringify({
      schemaVersion: 'workflow-runtime-composition.tlaic.io/v2',
      tenantId: input.tenantId,
      id: compositionRevisionId,
      deploymentRevisionDigest,
      runtimeRevisionDigest,
      pluginResolutionDigests
    })
  );
  return {
    id: runtimeRevisionId,
    tenantId: input.tenantId,
    workflowId: release.workflowId,
    releaseId: release.id,
    revisionId: release.revisionId,
    revisionDigest: release.revisionDigest,
    deploymentRevisionId,
    deploymentRevisionDigest,
    planDigest: input.planDigest,
    runtimeRevisionDigest,
    compositionRevisionId,
    compositionRevisionDigest,
    pluginResolutionDigests,
    createdAt: input.now
  };
}
