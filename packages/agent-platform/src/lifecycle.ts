import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { AgentPlatformError } from './types.js';
import { DIGEST_PATTERN, type AgentSpec } from './spec.js';

/**
 * Admission / release lifecycle, ported from the legacy Go domain
 * (`agent/lifecycle.go`, `policy.go`, `execution.go`):
 * - candidates commit to a canonical behavior digest (authority digest over
 *   behavior + workflow bindings — bindings empty until P12c);
 * - decisions are append-only, attested, and digest-chained; revocation must
 *   supersede an APPROVED decision of the same candidate;
 * - releases require an approved, non-revoked revision; publish/revoke are
 *   idempotent via store uniqueness;
 * - all digests use the legacy schema labels but are authoritative only
 *   within this platform (same boundary as P12a).
 */

export const newCandidateId = () => newEntityId();
export const newDecisionId = () => newEntityId();
export const newReleaseId = () => newEntityId();
export const newRevocationId = () => newEntityId();
export const newInstallationId = () => newEntityId();

export const RELEASE_CHANNELS = ['stable', 'beta', 'canary'] as const;
export type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];

/**
 * T7 audience separation — WHO a release exists for. Channel (stable/beta/
 * canary) stays a pure ROLLOUT dimension; audience is the personal-vs-store
 * lifecycle axis the publish idempotency key also carries (0225):
 * - 'store': the explicit 分享/发布 act. Never created by save, debug, or
 *   personal-use activation.
 * - 'personal': the private publish+install transaction behind 用于会话 /
 *   更新使用配置. Never listed by any store surface; revoking a store
 *   release never touches personal rows and vice versa.
 */
export const RELEASE_AUDIENCES = ['personal', 'store'] as const;
export type ReleaseAudience = (typeof RELEASE_AUDIENCES)[number];

export type AdmissionOutcome = 'approved' | 'denied' | 'revoked';

export interface AgentCandidateRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly canonicalSpec: AgentSpec;
  readonly behaviorDigest: string;
  readonly candidateDigest: string;
  readonly compilerVersion: string;
  readonly requiredSuites: readonly string[];
  readonly createdBy: string;
  readonly createdAt: Date;
  /** Missing on historical candidates; never reconstructed from the current draft. */
  readonly sourceEvidence?: import('./candidate-source.js').AgentCandidateSourceEvidence;
}

export interface AdmissionDecisionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly candidateId: string;
  readonly candidateDigest: string;
  readonly evidenceSetDigest: string;
  readonly waiverSetDigest: string;
  readonly policyRevision: string;
  readonly outcome: AdmissionOutcome;
  readonly reasonCodes: readonly string[];
  readonly decisionDigest: string;
  readonly attestationKeyId: string;
  readonly attestation: string;
  readonly supersedesDecisionId: string | null;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface AgentReleaseRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly revisionId: string;
  readonly revisionDigest: string;
  readonly channel: ReleaseChannel;
  /** T7: lifecycle audience — see RELEASE_AUDIENCES. */
  readonly audience: ReleaseAudience;
  readonly releaseNotes: string;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  readonly rolloutConstraints: readonly string[];
  readonly releaseDigest: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface AgentReleaseRevocationRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly releaseId: string;
  readonly reasonCode: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

export interface AgentInstallationRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly releaseId: string;
  readonly status: 'installed' | 'uninstalled';
  readonly version: number;
  readonly installedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly uninstalledAt: Date | null;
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

/** Legacy AgentRevisionAuthorityDigest: behavior + immutable workflow pins. */
export function authorityDigest(
  behaviorDigest: string,
  workflowBindings: readonly {
    workflowId: string;
    workflowReleaseId: string;
    workflowRevisionId: string;
    workflowRevisionDigest: string;
  }[] = [],
  sourceEvidenceDigest?: string
): string {
  if (!DIGEST_PATTERN.test(behaviorDigest))
    throw new AgentPlatformError('agent_invalid', 'behavior digest malformed');
  if (sourceEvidenceDigest !== undefined && !DIGEST_PATTERN.test(sourceEvidenceDigest))
    throw new AgentPlatformError('agent_source_evidence_invalid', 'source digest malformed');
  return sha256(
    stableStringify({
      schemaVersion:
        sourceEvidenceDigest === undefined
          ? 'agent-revision-authority/v1'
          : 'agent-revision-authority/v2',
      behaviorDigest,
      workflowBindings,
      ...(sourceEvidenceDigest === undefined ? {} : { sourceEvidenceDigest })
    })
  );
}

const EVIDENCE_IDENTITY = /^[A-Za-z0-9\-_./:@]{1,256}$/;
const POLICY_CODE = /^[A-Za-z0-9\-_.]{1,128}$/;
// Printable ASCII only, bounded — the attestation is opaque operator material
// until a signing infrastructure lands (documented P12b boundary).
const ATTESTATION = /^[\x21-\x7e]{1,4096}$/;

export function assertEvidenceIdentity(value: string, field: string): void {
  if (!EVIDENCE_IDENTITY.test(value) || value.trim() !== value)
    throw new AgentPlatformError('agent_invalid', `${field} identity malformed`);
}

function assertDigest(value: string, field: string): void {
  if (!DIGEST_PATTERN.test(value))
    throw new AgentPlatformError('agent_invalid', `${field} must be sha256:<64 hex>`);
}

export function normalizeReasonCodes(codes: readonly string[]): string[] {
  const unique = [...new Set(codes.map((code) => code.trim()))].sort();
  for (const code of unique) {
    if (!POLICY_CODE.test(code))
      throw new AgentPlatformError('agent_invalid', `reason code '${code}' malformed`);
  }
  return unique;
}

/** Decision digest chain (legacy admission-decision.tlaic.io/v1 fields). */
export function decisionDigest(
  decision: Omit<AdmissionDecisionRecord, 'decisionDigest' | 'createdAt' | 'id'>,
  supersedes: AdmissionDecisionRecord | null
): string {
  const value: Record<string, unknown> = {
    schemaVersion: 'admission-decision.tlaic.io/v1',
    tenantId: decision.tenantId,
    agentId: decision.agentId,
    candidateId: decision.candidateId,
    candidateDigest: decision.candidateDigest,
    evidenceSetDigest: decision.evidenceSetDigest,
    waiverSetDigest: decision.waiverSetDigest,
    policyRevision: decision.policyRevision,
    outcome: decision.outcome,
    reasonCodes: decision.reasonCodes
  };
  if (supersedes !== null) value['supersedesDecisionDigest'] = supersedes.decisionDigest;
  return sha256(stableStringify(value));
}

export interface DecisionInput {
  readonly id: string;
  readonly candidate: AgentCandidateRecord;
  readonly outcome: AdmissionOutcome;
  readonly evidenceSetDigest: string;
  readonly waiverSetDigest: string;
  readonly policyRevision: string;
  readonly reasonCodes: readonly string[];
  readonly attestationKeyId: string;
  readonly attestation: string;
  readonly supersedes: AdmissionDecisionRecord | null;
  readonly actor: string;
  readonly now: Date;
}

/** Legacy NewAdmissionDecision: hygiene + supersession rules + digest chain. */
export function buildAdmissionDecision(input: DecisionInput): AdmissionDecisionRecord {
  const { candidate } = input;
  if (
    input.id.trim() === '' ||
    candidate.tenantId.trim() === '' ||
    candidate.agentId.trim() === '' ||
    input.actor.trim() === ''
  )
    throw new AgentPlatformError('agent_invalid', 'decision identity fields are required');
  assertDigest(candidate.candidateDigest, 'candidateDigest');
  assertDigest(input.evidenceSetDigest, 'evidenceSetDigest');
  assertDigest(input.waiverSetDigest, 'waiverSetDigest');
  assertEvidenceIdentity(input.policyRevision, 'policyRevision');
  assertEvidenceIdentity(input.attestationKeyId, 'attestationKeyId');
  if (!ATTESTATION.test(input.attestation))
    throw new AgentPlatformError('agent_invalid', 'attestation must be printable ASCII ≤ 4096');
  const reasonCodes = normalizeReasonCodes(input.reasonCodes);

  switch (input.outcome) {
    case 'approved':
    case 'denied':
      if (input.supersedes !== null)
        throw new AgentPlatformError('agent_invalid', 'supersession is only valid for revocation');
      break;
    case 'revoked':
      if (input.supersedes === null || input.supersedes.outcome !== 'approved')
        throw new AgentPlatformError(
          'agent_approval_required',
          'revocation must supersede an approved decision'
        );
      if (
        input.supersedes.tenantId !== candidate.tenantId ||
        input.supersedes.agentId !== candidate.agentId ||
        input.supersedes.candidateId !== candidate.id ||
        input.supersedes.candidateDigest !== candidate.candidateDigest
      )
        throw new AgentPlatformError(
          'agent_invalid',
          'superseded decision does not match this candidate'
        );
      break;
    default:
      throw new AgentPlatformError('agent_invalid', 'unknown admission outcome');
  }

  const base = {
    tenantId: candidate.tenantId,
    agentId: candidate.agentId,
    candidateId: candidate.id,
    candidateDigest: candidate.candidateDigest,
    evidenceSetDigest: input.evidenceSetDigest,
    waiverSetDigest: input.waiverSetDigest,
    policyRevision: input.policyRevision,
    outcome: input.outcome,
    reasonCodes,
    attestationKeyId: input.attestationKeyId,
    attestation: input.attestation,
    supersedesDecisionId: input.supersedes?.id ?? null,
    createdBy: input.actor.trim()
  };
  return {
    ...base,
    id: input.id.trim(),
    decisionDigest: decisionDigest(base, input.supersedes),
    createdAt: input.now
  };
}

/**
 * Legacy AgentReleaseDigest (agent-release.tlaic.io/v1). `audience` is
 * deliberately NOT part of the digest base (0225): digests are computed once
 * at insert and every pre-0225 row must stay reproducible; audience identity
 * is carried by the widened unique key instead.
 */
export function releaseDigest(release: Omit<AgentReleaseRecord, 'releaseDigest'>): string {
  return sha256(
    stableStringify({
      schemaVersion: 'agent-release.tlaic.io/v1',
      tenantId: release.tenantId,
      id: release.id,
      agentId: release.agentId,
      revisionId: release.revisionId,
      revisionDigest: release.revisionDigest,
      channel: release.channel,
      releaseNotes: release.releaseNotes,
      ...(release.i18n ? { i18n: release.i18n } : {}),
      rolloutConstraints: release.rolloutConstraints,
      createdBy: release.createdBy,
      createdAt: release.createdAt.toISOString()
    })
  );
}

/** Effective admission state of a candidate from its append-only decisions. */
export function admissionStatusOf(
  decisions: readonly AdmissionDecisionRecord[]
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
 * Whether ONE specific approving decision is still live. Candidate-wide
 * admissionStatusOf is not sufficient for execution pins: with
 * approve A → revoke A → approve B the candidate is 'approved' again, but a
 * revision minted from decision A stays dead — its approval was superseded.
 * The decision must exist, be approved, belong to the expected candidate, and
 * carry no revocation superseding exactly it.
 */
export function decisionLive(
  decisions: readonly AdmissionDecisionRecord[],
  decisionId: string,
  candidate: Pick<AgentCandidateRecord, 'id' | 'candidateDigest'>
): boolean {
  const own = decisions.find((decision) => decision.id === decisionId);
  if (!own || own.outcome !== 'approved') return false;
  if (own.candidateId !== candidate.id || own.candidateDigest !== candidate.candidateDigest)
    return false;
  return !decisions.some(
    (decision) => decision.outcome === 'revoked' && decision.supersedesDecisionId === decisionId
  );
}
