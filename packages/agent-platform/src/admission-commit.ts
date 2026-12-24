import {
  buildAdmissionDecision,
  type AdmissionDecisionRecord,
  type AgentCandidateRecord
} from './lifecycle.js';
import { AgentPlatformError, type AgentRevisionRecord } from './types.js';

export interface AdmissionCommit {
  decision: AdmissionDecisionRecord;
  revision: AgentRevisionRecord | null;
}

/** Pure preparation, called while the store holds the candidate's write lock.
 * This validates provenance and persistence invariants, not the authenticity
 * of operator attestations. Evidence evaluation belongs to admission policy. */
function validateDecision(
  candidate: AgentCandidateRecord,
  input: AdmissionDecisionRecord,
  prior: readonly AdmissionDecisionRecord[]
): AdmissionDecisionRecord {
  if (
    input.tenantId !== candidate.tenantId ||
    input.agentId !== candidate.agentId ||
    input.candidateId !== candidate.id ||
    input.candidateDigest !== candidate.candidateDigest ||
    !Number.isFinite(input.createdAt.getTime())
  )
    throw new AgentPlatformError('agent_invalid', 'decision does not match its candidate');
  const supersedes = prior.find((row) => row.id === input.supersedesDecisionId) ?? null;
  if (input.supersedesDecisionId !== null && supersedes === null)
    throw new AgentPlatformError('agent_decision_not_found', 'superseded decision not found');
  const canonical = buildAdmissionDecision({
    id: input.id,
    candidate,
    outcome: input.outcome,
    evidenceSetDigest: input.evidenceSetDigest,
    waiverSetDigest: input.waiverSetDigest,
    policyRevision: input.policyRevision,
    reasonCodes: input.reasonCodes,
    attestationKeyId: input.attestationKeyId,
    attestation: input.attestation,
    supersedes,
    actor: input.createdBy,
    now: input.createdAt
  });
  if (canonical.decisionDigest !== input.decisionDigest)
    throw new AgentPlatformError('agent_invalid', 'decision digest mismatch');
  return canonical;
}

export function prepareAdmissionCommit(
  candidate: AgentCandidateRecord,
  input: AdmissionDecisionRecord,
  prior: readonly AdmissionDecisionRecord[],
  revisionId: string
): AdmissionCommit & { insertDecision: boolean } {
  const canonical = validateDecision(candidate, input, prior);
  const replay = prior.find((row) => row.decisionDigest === input.decisionDigest);
  if (replay) validateDecision(candidate, replay, prior);
  // Preserve original provenance on retry, including repairs of historical
  // decisions whose revision was never committed. New writes have a strict
  // per-candidate order even when concurrent callers share a clock tick.
  const latest = prior.reduce((time, row) => Math.max(time, row.createdAt.getTime()), -Infinity);
  const decision = replay ?? {
    ...canonical,
    createdAt: new Date(Math.max(input.createdAt.getTime(), latest + 1))
  };
  if (!Number.isFinite(decision.createdAt.getTime()))
    throw new AgentPlatformError('agent_invalid', 'invalid decision timestamp');
  if (decision.outcome === 'approved' && !revisionId.trim())
    throw new AgentPlatformError('agent_invalid', 'revision id is required');
  return {
    decision,
    insertDecision: replay === undefined,
    revision:
      decision.outcome === 'approved'
        ? {
            id: revisionId,
            tenantId: candidate.tenantId,
            agentId: candidate.agentId,
            canonicalSpec: structuredClone(candidate.canonicalSpec),
            behaviorDigest: candidate.behaviorDigest,
            revisionDigest: candidate.candidateDigest,
            candidateId: candidate.id,
            decisionId: decision.id,
            createdBy: decision.createdBy,
            createdAt: decision.createdAt
          }
        : null
  };
}

export function existingAdmissionRevision(
  expected: AgentRevisionRecord,
  existing: AgentRevisionRecord
): AgentRevisionRecord {
  if (
    existing.tenantId !== expected.tenantId ||
    existing.agentId !== expected.agentId ||
    existing.candidateId !== expected.candidateId ||
    existing.decisionId !== expected.decisionId ||
    existing.revisionDigest !== expected.revisionDigest ||
    existing.behaviorDigest !== expected.behaviorDigest
  )
    throw new AgentPlatformError(
      'agent_binding_drift',
      'existing admission revision provenance mismatch'
    );
  return existing;
}
