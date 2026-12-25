import { newEntityId } from '@keeco/ids';
import { AGENT_ADMISSION_POLICY, admissionDigest as hash } from './admission-proof.js';
import { AgentPlatformError, type AgentRecord } from './types.js';
import type { AgentPlatformStore } from './store.js';
import { AgentLifecycleService } from './lifecycle-service.js';
import { authorityDigest, type AgentCandidateRecord } from './lifecycle.js';
import { candidateWithValidatedSource } from './candidate-source.js';
import { canonicalizeSpec } from './spec.js';
import {
  verifyNativeCandidate,
  readNativeGraphPlan,
  NATIVE_VALIDATION_SUITES
} from './native-build.js';
import { isGraphAgentSpec } from './graph-definition/index.js';
import type { GraphPlan } from '@keeco/agent-runtime/graph-plan';
import type { CandidateConfigurationService } from './candidate-configuration-service.js';
import {
  isNormalizedSuiteIdentifier,
  newValidationEvidence,
  newValidationEvidenceId,
  type ValidationEvidenceRecord,
  type ValidationFinding
} from './validation-evidence.js';

type Actor = { tenantId: string; userId: string };
type Target = { agentId: string; candidateId: string };
export type AgentAuthoringAuthorization = (actor: Actor, agent: AgentRecord) => Promise<boolean>;

function finding(code: string): ValidationFinding {
  return {
    code,
    path: '/',
    nodeId: '',
    port: '',
    expressionPath: '',
    expected: 'Current server validation passes.',
    actual: code,
    message: 'The server could not establish this publication requirement.'
  };
}

/** Runs the checks itself. Stored/operator evidence is display and audit data,
 * never an input that can upgrade this controller's admission outcome.
 * The attestation field is a server record reference, NOT a digital signature. */
export class AgentAdmissionService {
  constructor(
    private readonly store: AgentPlatformStore,
    private readonly configuration: CandidateConfigurationService,
    private readonly authorize: AgentAuthoringAuthorization,
    private readonly now: () => Date = () => new Date(),
    private readonly graphConformance?: (plan: GraphPlan) => void | Promise<void>
  ) {}

  private async target(actor: Actor, target: Target): Promise<AgentCandidateRecord> {
    const candidate = await this.store.getCandidate(actor.tenantId, target.candidateId);
    if (!candidate || candidate.agentId !== target.agentId)
      throw new AgentPlatformError('agent_candidate_not_found', 'candidate not found');
    const agent = await this.store.getAgent(actor.tenantId, target.agentId);
    if (!agent) throw new AgentPlatformError('agent_not_found', 'agent not found');
    if (!(await this.authorize(actor, agent)))
      throw new AgentPlatformError(
        'agent_admission_forbidden',
        'agent authoring permission required'
      );
    return candidate;
  }

  private async nativeArtifact(candidate: AgentCandidateRecord, conformance = false) {
    const artifact = await this.store.getCandidateArtifactRevision(
      candidate.tenantId,
      candidate.id
    );
    if (!artifact)
      throw new AgentPlatformError('artifact_revision_not_found', 'candidate artifact is missing');
    if (artifact.sourceKind !== 'native')
      throw new AgentPlatformError(
        'agent_validation_unavailable',
        'external artifact validator unavailable'
      );
    if (conformance && isGraphAgentSpec(candidate.canonicalSpec) && this.graphConformance) {
      const plan = readNativeGraphPlan(candidate, artifact);
      await this.graphConformance(plan);
    } else {
      verifyNativeCandidate(candidate, artifact, conformance);
    }
    return artifact;
  }

  async validate(actor: Actor, target: Target): Promise<ValidationEvidenceRecord[]> {
    const candidate = await this.target(actor, target);
    const now = this.now();
    const expiresAt = new Date(now.getTime() + 5 * 60_000);
    const environmentFingerprint = hash({
      policy: AGENT_ADMISSION_POLICY,
      candidate: candidate.candidateDigest,
      // A fresh evaluation is distinct from a previously revoked approval.
      evaluationId: newEntityId()
    });
    const evidence: ValidationEvidenceRecord[] = [];
    const run = async (suite: string, check: () => Promise<unknown>, unavailable = false) => {
      let payload: unknown;
      let findings: ValidationFinding[] = [];
      try {
        payload = await check();
      } catch (error) {
        const code =
          typeof error === 'object' && error !== null && 'code' in error ? error.code : null;
        // Only bounded domain failures become findings; database/network/program
        // faults abort the operation and can never produce an approval.
        if (typeof code !== 'string' || !/^[a-z][a-z0-9_.-]{0,127}$/.test(code)) throw error;
        findings = [finding(code)];
        payload = { code };
      }
      const row = newValidationEvidence({
        id: newValidationEvidenceId(),
        candidate,
        suite,
        executor: AGENT_ADMISSION_POLICY,
        environmentFingerprint,
        policyRevision: AGENT_ADMISSION_POLICY,
        result: findings.length ? (unavailable ? 'inconclusive' : 'failed') : 'passed',
        payloadDigest: hash({ suite, candidateDigest: candidate.candidateDigest, payload }),
        findings,
        expiresAt,
        actor: actor.userId,
        now
      });
      const saved = await this.store.createOrGetEvidence(row);
      if (saved.evidence.evidenceDigest !== row.evidenceDigest)
        throw new AgentPlatformError('evidence_binding_conflict', 'evidence persistence mismatch');
      // Decide from the result we just computed, not a row returned by a reader.
      evidence.push(row);
    };
    await run('workflow-static', async () => {
      candidateWithValidatedSource(candidate);
      let canonical;
      try {
        canonical = canonicalizeSpec(candidate.canonicalSpec);
      } catch {
        throw new AgentPlatformError('agent_spec_not_valid', 'invalid candidate spec');
      }
      if (
        candidate.behaviorDigest !== canonical.digest ||
        candidate.candidateDigest !==
          authorityDigest(
            canonical.digest,
            candidate.sourceEvidence?.workflowBindings ?? [],
            candidate.sourceEvidence?.contentDigest
          ) ||
        candidate.compilerVersion !== canonical.compilerVersion
      )
        throw new AgentPlatformError('agent_binding_drift', 'candidate content changed');
      return { behaviorDigest: canonical.digest, compilerVersion: canonical.compilerVersion };
    });
    await run('artifact-supply-chain', async () => {
      const artifact = await this.nativeArtifact(candidate);
      return {
        artifactDigest: artifact.artifactDigest,
        revisionDigest: artifact.revisionDigest,
        reports: artifact.evidence,
        scope: 'native-declaration-integrity; referenced packages checked separately'
      };
    });
    await run('sandbox-conformance', async () => {
      const artifact = await this.nativeArtifact(candidate, true);
      return isGraphAgentSpec(candidate.canonicalSpec)
        ? {
            runtime: 'platform-agent-graph',
            scope: 'verified-plan-and-runtime-capability',
            revisionDigest: artifact.revisionDigest
          }
        : { runtime: 'platform-agent-loop', conformance: artifact.evidence.conformance };
    });
    await run('dependency-resolution', async () => {
      const closure = await this.configuration.resolveCandidateConfiguration(actor, target);
      return { closureDigest: closure.closureDigest, artifact: closure.artifactRevisionDigest };
    });
    await run('policy', async () => {
      await this.target(actor, target);
      const agent = await this.store.getAgent(actor.tenantId, target.agentId);
      if (agent?.boundWorkflowId !== null)
        throw new AgentPlatformError(
          'native_execution_unsupported',
          'bound workflows not implemented'
        );
      const unknown = candidate.requiredSuites.filter(
        (suite) => !(NATIVE_VALIDATION_SUITES as readonly string[]).includes(suite)
      );
      if (unknown.length)
        throw new AgentPlatformError(
          'agent_validation_unavailable',
          'additional suite unavailable'
        );
      if (!NATIVE_VALIDATION_SUITES.every((suite) => candidate.requiredSuites.includes(suite)))
        throw new AgentPlatformError('agent_validation_policy_mismatch', 'required suites missing');
      return { policy: AGENT_ADMISSION_POLICY, requiredSuites: NATIVE_VALIDATION_SUITES };
    });
    for (const suite of new Set(candidate.requiredSuites)) {
      if (
        isNormalizedSuiteIdentifier(suite) &&
        !(NATIVE_VALIDATION_SUITES as readonly string[]).includes(suite)
      )
        await run(
          suite,
          async () => {
            throw new AgentPlatformError(
              'agent_validation_unavailable',
              'suite executor unavailable'
            );
          },
          true
        );
    }
    return evidence;
  }

  async requestAdmission(actor: Actor, target: Target) {
    const evidence = await this.validate(actor, target);
    const approved = evidence.every((row) => row.result === 'passed');
    const candidate = await this.target(actor, target);
    if (
      evidence.some(
        (row) =>
          row.candidateDigest !== candidate.candidateDigest ||
          row.expiresAt === null ||
          row.expiresAt.getTime() <= this.now().getTime()
      )
    )
      throw new AgentPlatformError(
        'agent_validation_expired',
        'validation expired or candidate changed'
      );
    if (approved) {
      await this.nativeArtifact(candidate, true);
      // Recheck live dependency authority after report persistence and before
      // committing a decision. Execution still rechecks later revocations.
      await this.configuration.resolveCandidateConfiguration(actor, target);
    }
    await this.target(actor, target);
    if (
      evidence.some(
        (row) => row.expiresAt === null || row.expiresAt.getTime() <= this.now().getTime()
      )
    )
      throw new AgentPlatformError('agent_validation_expired', 'validation expired before commit');
    const evidenceSetDigest = hash(evidence.map((row) => row.evidenceDigest).sort());
    return new AgentLifecycleService(this.store, this.now).recordDecision({
      tenantId: actor.tenantId,
      candidateId: candidate.id,
      outcome: approved ? 'approved' : 'denied',
      evidenceSetDigest,
      waiverSetDigest: hash([]),
      policyRevision: AGENT_ADMISSION_POLICY,
      reasonCodes: [...new Set(evidence.flatMap((row) => row.reasonCodes))].sort(),
      attestationKeyId: 'server-evaluation-record/v1',
      attestation: `server-record:${evidence[0]!.environmentFingerprint}`,
      actor: actor.userId
    });
  }

  async revoke(actor: Actor, target: Target & { decisionId: string }) {
    const candidate = await this.target(actor, target);
    const decision = await this.store.getDecision(actor.tenantId, target.decisionId);
    if (!decision || decision.candidateId !== candidate.id || decision.outcome !== 'approved')
      throw new AgentPlatformError('agent_approval_required', 'matching approval required');
    return new AgentLifecycleService(this.store, this.now).recordDecision({
      tenantId: actor.tenantId,
      candidateId: candidate.id,
      outcome: 'revoked',
      evidenceSetDigest: hash({ operation: 'revoke', decisionDigest: decision.decisionDigest }),
      waiverSetDigest: hash([]),
      policyRevision: AGENT_ADMISSION_POLICY,
      reasonCodes: ['author_revoked'],
      supersedesDecisionId: decision.id,
      attestationKeyId: 'server-evaluation-record/v1',
      attestation: `server-revocation:${decision.decisionDigest}`,
      actor: actor.userId
    });
  }
}
