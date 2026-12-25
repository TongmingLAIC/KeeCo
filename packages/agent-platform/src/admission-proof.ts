import { createHash } from 'node:crypto';
import type { AgentPlatformStore } from './store.js';
import { AgentPlatformError } from './types.js';
import {
  decisionDigest,
  type AdmissionDecisionRecord,
  type AgentCandidateRecord
} from './lifecycle.js';
import {
  NATIVE_VALIDATION_SUITES,
  NATIVE_ARTIFACT_DEPENDENCY,
  readNativeGraphPlan,
  verifyNativeCandidate
} from './native-build.js';
import { isGraphAgentSpec } from './graph-definition/index.js';
import { validationEvidenceDigest } from './validation-evidence.js';

export const AGENT_ADMISSION_POLICY = 'keeco-native-admission/v1';
export const admissionDigest = (value: unknown): string =>
  `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

function unverified(): never {
  throw new AgentPlatformError(
    'agent_approval_unverified',
    'This approval has no matching server validation batch; request validation and publish a new revision.'
  );
}

/** A server record reference is not a signature. Only the internal validator
 * writes this producer's reports; public operator/report submission is closed.
 * Verify the complete immutable batch, never the label or a passed row alone.
 * Expiry is evaluated at admission time. Later execution still checks live
 * authorization and explicit approval/release revocation independently. */
export async function verifyAdmissionProof(
  store: AgentPlatformStore,
  candidate: AgentCandidateRecord,
  decision: AdmissionDecisionRecord
): Promise<void> {
  const batch = /^server-record:(sha256:[0-9a-f]{64})$/.exec(decision.attestation)?.[1];
  if (
    !batch ||
    decision.outcome !== 'approved' ||
    decision.tenantId !== candidate.tenantId ||
    decision.agentId !== candidate.agentId ||
    decision.candidateId !== candidate.id ||
    decision.candidateDigest !== candidate.candidateDigest ||
    decision.policyRevision !== AGENT_ADMISSION_POLICY ||
    decision.attestationKeyId !== 'server-evaluation-record/v1' ||
    decision.waiverSetDigest !== admissionDigest([]) ||
    decision.reasonCodes.length !== 0 ||
    decision.supersedesDecisionId !== null ||
    decision.decisionDigest !== decisionDigest(decision, null) ||
    !Number.isFinite(decision.createdAt.getTime())
  )
    unverified();
  const required = new Set([
    ...NATIVE_VALIDATION_SUITES,
    ...candidate.requiredSuites,
    ...candidate.canonicalSpec.evaluationPolicy.requiredSuites
  ]);
  let rows;
  try {
    rows = await store.listEvidenceForEvaluation(candidate.tenantId, candidate.id, batch);
  } catch (error) {
    // A malformed stored snapshot is not authority; infrastructure faults
    // remain distinguishable and must not be converted into success.
    if (error instanceof AgentPlatformError) unverified();
    throw error;
  }
  if (rows.length !== required.size || rows.length > 64) unverified();
  for (const row of rows) {
    if (
      !required.delete(row.suite) ||
      row.tenantId !== candidate.tenantId ||
      row.agentId !== candidate.agentId ||
      row.candidateId !== candidate.id ||
      row.candidateDigest !== candidate.candidateDigest ||
      row.executor !== AGENT_ADMISSION_POLICY ||
      row.policyRevision !== decision.policyRevision ||
      row.environmentFingerprint !== batch ||
      row.createdBy !== decision.createdBy ||
      row.result !== 'passed' ||
      row.reasonCodes.length !== 0 ||
      row.findings.length !== 0 ||
      !Number.isFinite(row.createdAt.getTime()) ||
      row.createdAt.getTime() > decision.createdAt.getTime() ||
      !row.expiresAt ||
      !Number.isFinite(row.expiresAt.getTime()) ||
      row.expiresAt.getTime() <= decision.createdAt.getTime() ||
      row.expiresAt.getTime() - row.createdAt.getTime() > 5 * 60_000 ||
      row.evidenceDigest !== validationEvidenceDigest(row)
    )
      unverified();
  }
  if (
    required.size ||
    admissionDigest(rows.map((row) => row.evidenceDigest).sort()) !== decision.evidenceSetDigest
  )
    unverified();
  const artifact = await store.getCandidateArtifactRevision(candidate.tenantId, candidate.id);
  if (
    artifact?.sourceKind === 'native' ||
    candidate.canonicalSpec.dependencyRequirements.some(
      (dep) => dep.id === NATIVE_ARTIFACT_DEPENDENCY
    )
  ) {
    if (!artifact) unverified();
    try {
      if (isGraphAgentSpec(candidate.canonicalSpec)) {
        readNativeGraphPlan(candidate, artifact);
        const expected = admissionDigest({
          suite: 'sandbox-conformance',
          candidateDigest: candidate.candidateDigest,
          payload: {
            runtime: 'platform-agent-graph',
            scope: 'verified-plan-and-runtime-capability',
            revisionDigest: artifact.revisionDigest
          }
        });
        if (rows.find((row) => row.suite === 'sandbox-conformance')?.payloadDigest !== expected)
          unverified();
      } else {
        verifyNativeCandidate(candidate, artifact, true);
      }
    } catch {
      unverified();
    }
  }
}
