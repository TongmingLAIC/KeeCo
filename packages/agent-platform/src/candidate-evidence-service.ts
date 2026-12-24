import { createHash } from 'node:crypto';
import { AgentPlatformError } from './types.js';
import type { AgentPlatformStore } from './store.js';
import { validateAgentSpec } from './spec.js';
import {
  newValidationEvidence,
  newValidationEvidenceId,
  type EvidenceResult,
  type ValidationEvidenceRecord,
  type ValidationFinding
} from './validation-evidence.js';

/**
 * Candidate validation evidence service (P12c batch 6 b-4d), ported from the
 * legacy Go `agent/service/validation.go` RecordEvidence + `service.go`
 * ListEvidence.
 *
 * Documented platform deviations:
 * - the evidence producer identity is an explicit port
 *   (`EvidenceProducerIdentity`) instead of a context-carried value; callers
 *   without a producer answer 403 evidence_producer_identity_required exactly
 *   like the legacy missing-context branch;
 * - the legacy transactor/audit/event append (`recordAudit`,
 *   `appendEvent`, agent.validation.completed) has no audit/event facility in
 *   this profile — persistence is a single atomic createOrGet;
 * - candidate absence answers the platform 404 code agent_candidate_not_found
 *   instead of the legacy agent_lifecycle_not_found;
 * - StartValidation (suite execution: workflow-static/dependency/policy/
 *   artifact/sandbox reports) is not part of this batch — it needs the
 *   admission policy port and the spec-validation plane; evidence rows are
 *   recorded through RecordEvidence (the same write path StartValidation
 *   uses) and read back through ListEvidence.
 */

export interface CandidateEvidenceActor {
  readonly tenantId: string;
  readonly userId: string;
}

/** Legacy EvidenceProducerIdentity (context-carried in Go, explicit here). */
export interface EvidenceProducerIdentity {
  readonly id: string;
  readonly allowedSuites: readonly string[];
}

export interface RecordEvidenceCommand {
  readonly agentId: string;
  readonly candidateId: string;
  readonly suite: string;
  readonly environmentFingerprint: string;
  readonly policyRevision: string;
  readonly result: EvidenceResult;
  readonly payloadDigest: string;
  readonly findings: readonly ValidationFinding[];
  readonly expiresAt?: Date | null;
}

export interface CandidateEvidenceServiceOptions {
  readonly now?: () => Date;
  readonly newId?: () => string;
}

/** Legacy sameEvidenceBinding (identity + content equality). */
function sameEvidenceBinding(
  left: ValidationEvidenceRecord,
  right: ValidationEvidenceRecord
): boolean {
  const sameFindings =
    left.findings.length === right.findings.length &&
    left.findings.every((finding, index) => {
      const other = right.findings[index]!;
      return (
        finding.code === other.code &&
        finding.path === other.path &&
        finding.nodeId === other.nodeId &&
        finding.port === other.port &&
        finding.expressionPath === other.expressionPath &&
        finding.expected === other.expected &&
        finding.actual === other.actual &&
        finding.message === other.message
      );
    });
  const sameReasonCodes =
    left.reasonCodes.length === right.reasonCodes.length &&
    left.reasonCodes.every((code, index) => code === right.reasonCodes[index]);
  const sameExpiry =
    left.expiresAt === null || right.expiresAt === null
      ? left.expiresAt === right.expiresAt
      : left.expiresAt.getTime() === right.expiresAt.getTime();
  return (
    left.tenantId === right.tenantId &&
    left.agentId === right.agentId &&
    left.candidateId === right.candidateId &&
    left.candidateDigest === right.candidateDigest &&
    left.suite === right.suite &&
    left.executor === right.executor &&
    left.environmentFingerprint === right.environmentFingerprint &&
    left.policyRevision === right.policyRevision &&
    left.result === right.result &&
    left.payloadDigest === right.payloadDigest &&
    left.evidenceDigest === right.evidenceDigest &&
    sameReasonCodes &&
    sameFindings &&
    sameExpiry
  );
}

export class CandidateEvidenceService {
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(
    private readonly store: AgentPlatformStore,
    options: CandidateEvidenceServiceOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? newValidationEvidenceId;
  }

  /** Legacy RecordEvidence. */
  async recordEvidence(
    actor: CandidateEvidenceActor,
    producer: EvidenceProducerIdentity | null,
    command: RecordEvidenceCommand
  ): Promise<ValidationEvidenceRecord> {
    if (producer === null)
      throw new AgentPlatformError(
        'evidence_producer_identity_required',
        'Authenticated evidence producer identity is required.'
      );
    const suite = command.suite.trim();
    if (!producer.allowedSuites.includes(suite))
      throw new AgentPlatformError(
        'evidence_producer_suite_forbidden',
        'Evidence producer is not authorized for this validation suite.'
      );
    const candidate = await this.store.getCandidate(actor.tenantId, command.candidateId.trim());
    if (!candidate || candidate.agentId !== command.agentId.trim())
      throw new AgentPlatformError('agent_candidate_not_found', 'candidate not found');
    if (!candidate.requiredSuites.includes(suite))
      throw new AgentPlatformError(
        'validation_suite_not_required',
        'Validation suite is not part of this immutable Candidate.'
      );
    const evidence = newValidationEvidence({
      id: this.newId(),
      candidate: {
        tenantId: candidate.tenantId,
        agentId: candidate.agentId,
        id: candidate.id,
        candidateDigest: candidate.candidateDigest
      },
      suite,
      executor: producer.id,
      environmentFingerprint: command.environmentFingerprint,
      policyRevision: command.policyRevision,
      result: command.result,
      payloadDigest: command.payloadDigest,
      findings: command.findings,
      expiresAt: command.expiresAt ?? null,
      actor: actor.userId,
      now: this.now()
    });
    // Legacy FindEvidenceByDigest pre-check, then atomic CreateOrGet.
    const existing = await this.store.findEvidenceByDigest(
      actor.tenantId,
      candidate.id,
      evidence.evidenceDigest
    );
    if (existing) {
      if (!sameEvidenceBinding(existing, evidence))
        throw new AgentPlatformError(
          'evidence_binding_conflict',
          'Evidence digest is already bound to different evidence.'
        );
      return existing;
    }
    const { evidence: stored } = await this.store.createOrGetEvidence(evidence);
    if (!sameEvidenceBinding(stored, evidence))
      throw new AgentPlatformError(
        'evidence_binding_conflict',
        'Evidence digest is already bound to different evidence.'
      );
    return stored;
  }

  /** Legacy ListEvidence (read-only; unknown ids simply list nothing). */
  async listEvidence(
    actor: CandidateEvidenceActor,
    agentId: string,
    candidateId: string
  ): Promise<ValidationEvidenceRecord[]> {
    return this.store.listEvidence(actor.tenantId, agentId.trim(), candidateId.trim());
  }

  /**
   * Operator-attested validation recording behind the legacy
   * `POST …/candidates/validations` surface (P19 batch 26; workflow-side
   * counterpart: WorkflowLifecycleService.recordValidation). Without a body
   * suite the platform really executes the structural canonical suite
   * (`spec-canonical`: validateAgentSpec over the candidate's canonical
   * spec). Operator-attested suites are recorded verbatim — the platform
   * never fabricates suite executions. Evidence is content-addressed:
   * identical evidence replays without a duplicate row. Returns the full
   * evidence list for the candidate (legacy response shape).
   */
  async recordOperatorAttestation(
    actor: CandidateEvidenceActor,
    input: {
      agentId: string;
      candidateId: string;
      suite?: string;
      result?: EvidenceResult;
      reasonCodes?: readonly string[];
      findings?: readonly {
        code: string;
        path?: string;
        expected?: string;
        actual?: string;
        message?: string;
      }[];
    }
  ): Promise<ValidationEvidenceRecord[]> {
    if (actor.userId.trim() === '')
      throw new AgentPlatformError('agent_invalid', 'actor is required');
    const candidate = await this.store.getCandidate(actor.tenantId, input.candidateId.trim());
    if (!candidate || candidate.agentId !== input.agentId.trim())
      throw new AgentPlatformError('agent_candidate_not_found', 'candidate not found');

    let suite: string;
    let result: EvidenceResult;
    let reasonCodes: readonly string[];
    let findings: readonly ValidationFinding[];
    if (input.suite === undefined) {
      suite = 'spec-canonical';
      const issues = validateAgentSpec(candidate.canonicalSpec);
      const errors = issues.filter((issue) => issue.severity === 'error');
      result = errors.length === 0 ? 'passed' : 'failed';
      reasonCodes = errors.map((issue) => issue.code);
      findings = errors.map((issue) => ({
        code: issue.code,
        path: issue.path,
        nodeId: '',
        port: '',
        expressionPath: '',
        expected: 'valid',
        actual: 'invalid',
        message: issue.message
      }));
    } else {
      suite = input.suite.trim();
      if (suite === '' || suite.length > 128)
        throw new AgentPlatformError('agent_invalid', 'suite is required (≤128 chars)');
      if (
        input.result === undefined ||
        !['passed', 'failed', 'inconclusive'].includes(input.result)
      )
        throw new AgentPlatformError('agent_invalid', 'result must be passed/failed/inconclusive');
      result = input.result;
      reasonCodes = [...new Set(input.reasonCodes ?? [])].sort();
      findings = (input.findings ?? []).map((finding) => ({
        code: finding.code,
        path: finding.path ?? '',
        nodeId: '',
        port: '',
        expressionPath: '',
        expected: finding.expected ?? '',
        actual: finding.actual ?? '',
        message: finding.message ?? ''
      }));
    }

    const sha256 = (body: string): string =>
      `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;
    const environmentFingerprint = sha256(`operator-attestation-env:${actor.tenantId}`);
    const payloadDigest = sha256(JSON.stringify({ suite, result, reasonCodes, findings }));
    const evidence = newValidationEvidence({
      id: this.newId(),
      candidate: {
        tenantId: candidate.tenantId,
        agentId: candidate.agentId,
        id: candidate.id,
        candidateDigest: candidate.candidateDigest
      },
      suite,
      executor: actor.userId.trim(),
      environmentFingerprint,
      policyRevision: 'operator-attestation',
      result,
      payloadDigest,
      findings,
      expiresAt: null,
      actor: actor.userId,
      now: this.now()
    });
    const { evidence: stored } = await this.store.createOrGetEvidence(evidence);
    if (!sameEvidenceBinding(stored, evidence))
      throw new AgentPlatformError(
        'evidence_binding_conflict',
        'Evidence digest is already bound to different evidence.'
      );
    return this.store.listEvidence(actor.tenantId, candidate.agentId, candidate.id);
  }
}
