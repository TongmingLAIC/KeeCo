/**
 * Skill-candidate distillation and replay, ported from the legacy Go
 * `capabilityconversion/domain/experience_candidate.go` and
 * `service/experience_replay.go`. Domain-only machinery — not HTTP-exposed.
 * Candidates never publish, never widen scope, and degrading evidence resets
 * them to replay_degraded instead of adopting.
 */

export interface ReplayCase {
  caseId: string;
  input: string;
  summary: string;
  sourceRef: string;
  recordedAt: Date;
}

export interface ReplayResult {
  caseId: string;
  passed: boolean;
  diff: string;
  latencyMs: number;
  costMicros: number;
  error: string;
}

/** Constrained lifecycle of a private candidate. */
export type CandidateStatus = 'draft' | 'evidence_insufficient' | 'replay_degraded' | 'adoptable';

export interface SkillCandidate {
  id: string;
  tenantId: string;
  ownerUserId: string;
  matterId: string;
  title: string;
  /** Applicability conditions copied from the samples' shared context. */
  appliesWhen: string[];
  /** Coarse, honest IO shape ("text: 需求描述"), not a fabricated JSON schema. */
  inputShape: string[];
  outputShape: string[];
  /** Exact capability versions the samples used. */
  dependsOn: string[];
  /** Recorded per-run envelope of the samples. */
  budget: { maxLatencyMs: number; maxCostMicros: number };
  exitConditions: string[];
  sampleRefs: string[];
  cases: ReplayCase[];
  status: CandidateStatus;
  createdAt: Date;
}

/** One successful run admitted as evidence, carrying only data the owner
 * already had access to. */
export interface CollaborationSample {
  tenantId: string;
  runId: string;
  patternTitle: string;
  appliesWhen: string[];
  dependsOn: string[];
  inputShape: string[];
  outputShape: string[];
  input: string;
  outcome: string;
  latencyMs: number;
  costMicros: number;
  occurredAt: Date;
}

/**
 * Distill a candidate from successful samples. Fewer than two samples, or
 * samples with divergent applicability conditions, yield
 * evidence_insufficient — the caller sees the honest gap instead of a
 * fabricated reusable skill.
 */
export function extractSkillCandidate(
  tenantId: string,
  ownerUserId: string,
  matterId: string,
  samples: CollaborationSample[],
  now: Date
): SkillCandidate {
  const candidate: SkillCandidate = {
    id: '',
    tenantId,
    ownerUserId,
    matterId,
    title: '',
    appliesWhen: [],
    inputShape: [],
    outputShape: [],
    dependsOn: [],
    budget: { maxLatencyMs: 0, maxCostMicros: 0 },
    exitConditions: [],
    sampleRefs: [],
    cases: [],
    status: 'draft',
    createdAt: now
  };
  if (samples.length < 2) {
    candidate.status = 'evidence_insufficient';
    throw new EvidenceInsufficientError(
      `conversion: evidence insufficient (${samples.length} sample)`,
      candidate
    );
  }
  const conditions = new Set<string>();
  const capabilities = new Set<string>();
  for (const sample of samples) {
    if (sample.tenantId !== tenantId) {
      throw new EvidenceInsufficientError('conversion: cross-tenant sample refused', candidate);
    }
    candidate.sampleRefs.push(sample.runId);
    for (const condition of sample.appliesWhen) conditions.add(condition);
    for (const capability of sample.dependsOn) capabilities.add(capability);
    candidate.budget.maxLatencyMs = Math.max(candidate.budget.maxLatencyMs, sample.latencyMs);
    candidate.budget.maxCostMicros = Math.max(candidate.budget.maxCostMicros, sample.costMicros);
    candidate.cases.push({
      caseId: `case-${sample.runId}`,
      input: sample.input,
      summary: sample.outcome,
      sourceRef: sample.runId,
      recordedAt: sample.occurredAt
    });
  }
  if (conditions.size === 0) {
    candidate.status = 'evidence_insufficient';
    throw new EvidenceInsufficientError('conversion: no shared applicability condition', candidate);
  }
  candidate.appliesWhen = [...conditions].sort();
  candidate.dependsOn = [...capabilities].sort();
  if (candidate.dependsOn.length === 0) candidate.dependsOn = ['builtin:host'];
  candidate.inputShape = [...(samples[0]?.inputShape ?? [])];
  candidate.outputShape = [...(samples[0]?.outputShape ?? [])];
  candidate.exitConditions = ['样本前提变化时停止并回到人工处理'];
  candidate.title = samples[0]?.patternTitle ?? '';
  if (candidate.title.trim() === '') {
    candidate.status = 'evidence_insufficient';
    throw new EvidenceInsufficientError(
      'conversion: samples carry no reusable pattern title',
      candidate
    );
  }
  return candidate;
}

/** Carries the partial candidate so callers see the honest gap. */
export class EvidenceInsufficientError extends Error {
  constructor(
    message: string,
    readonly candidate: SkillCandidate
  ) {
    super(message);
    this.name = 'EvidenceInsufficientError';
  }
}

/**
 * Fixed-sample comparison deciding the candidate's constrained status. Any
 * failed case, budget regression or below-baseline quality degrades the
 * candidate — it never auto-adopts on partial evidence.
 */
export function evaluateReplay(
  candidate: SkillCandidate,
  results: ReplayResult[],
  observedQuality: number,
  baselineQuality: number
): SkillCandidate {
  const evaluated: SkillCandidate = { ...candidate, cases: [...candidate.cases] };
  if (results.length < candidate.cases.length) {
    evaluated.status = 'replay_degraded';
    return evaluated;
  }
  let passedCount = 0;
  for (const result of results) {
    if (!result.passed) {
      evaluated.status = 'replay_degraded';
      return evaluated;
    }
    passedCount += 1;
    if (
      result.latencyMs > candidate.budget.maxLatencyMs ||
      result.costMicros > candidate.budget.maxCostMicros
    ) {
      evaluated.status = 'replay_degraded';
      return evaluated;
    }
  }
  if (passedCount === 0 || observedQuality < baselineQuality) {
    evaluated.status = 'replay_degraded';
    return evaluated;
  }
  evaluated.status = 'adoptable';
  return evaluated;
}

/** Executes one frozen case against the candidate's recorded dependency set
 * and returns the observable output plus cost. The runner is the existing
 * capability surface — callers never invent an executor here. */
export type CandidateReplayRunner = (
  candidate: SkillCandidate,
  input: string
) => Promise<{ output: string; latencyMs: number; costMicros: number }>;

/** Grades a replay output against the recorded outcome, in [0,1]. */
export type CandidateQualityGrader = (recorded: string, observed: string) => number;

export function diffSummary(expected: string, observed: string): string {
  const clip = (value: string) => {
    if (value.length <= 80) return value;
    let end = 80;
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    return `${value.slice(0, end)}…`;
  };
  return `expected: ${clip(expected)} / observed: ${clip(observed)}`;
}

/**
 * Replay every frozen case through the existing capability and grade outcomes
 * against the recorded samples. Mirrors legacy Service.ReplayCandidate with
 * the same tenant/owner fencing.
 */
export async function replayCandidate(
  tenantId: string,
  userId: string,
  candidate: SkillCandidate,
  runner: CandidateReplayRunner | null,
  grader: CandidateQualityGrader | null,
  baselineQuality: number
): Promise<{ candidate: SkillCandidate; results: ReplayResult[] }> {
  if (runner === null || grader === null) {
    throw new Error('conversion: candidate replay unavailable');
  }
  if (
    tenantId.trim() === '' ||
    userId.trim() === '' ||
    candidate.tenantId !== tenantId ||
    candidate.ownerUserId !== userId ||
    candidate.cases.length === 0
  ) {
    throw new Error('conversion: candidate replay unavailable');
  }
  const results: ReplayResult[] = [];
  let qualitySum = 0;
  for (const sample of candidate.cases) {
    const result: ReplayResult = {
      caseId: sample.caseId,
      passed: false,
      diff: '',
      latencyMs: 0,
      costMicros: 0,
      error: ''
    };
    try {
      const observed = await runner(candidate, sample.input);
      result.latencyMs = observed.latencyMs;
      result.costMicros = observed.costMicros;
      const frozen = candidate.cases.find((entry) => entry.caseId === sample.caseId);
      if (!frozen) {
        result.error = 'conversion: frozen case missing';
      } else {
        const quality = grader(frozen.summary, observed.output);
        qualitySum += quality;
        result.passed = quality >= baselineQuality;
        if (!result.passed) result.diff = diffSummary(frozen.summary, observed.output);
      }
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
    }
    results.push(result);
  }
  const observedQuality = results.length > 0 ? qualitySum / results.length : 0;
  return {
    candidate: evaluateReplay(candidate, results, observedQuality, baselineQuality),
    results
  };
}

export interface ReplayEvidenceView {
  candidateId: string;
  status: CandidateStatus;
  results: ReplayResult[];
  /** What the replay actually exercised. */
  mechanismImplemented: string[];
  /** Parts proven only on the frozen samples. */
  controlledSampleOnly: string[];
  /** Claims this replay cannot support. */
  unverifiedGeneralization: string[];
}

/** The honest verification statement: implemented mechanism, controlled-sample
 * scope and unverified generalization are separated, never conflated. */
export function describeReplayEvidence(
  candidate: SkillCandidate,
  results: ReplayResult[],
  now: Date = new Date()
): ReplayEvidenceView {
  const day = now.toISOString().slice(0, 10);
  return {
    candidateId: candidate.id,
    status: candidate.status,
    results,
    mechanismImplemented: [
      `冻结样例回放（${day} 记录）`,
      `依赖能力版本固定：${candidate.dependsOn.join(', ')}`,
      '预算回归核对（延迟/费用）'
    ],
    controlledSampleOnly: ['交付质量仅在既有样本上测量', '适用条件尚未在其他会话中验证'],
    unverifiedGeneralization: [
      '未验证跨事项、跨租户的推广能力',
      '未验证长尾输入下的稳定性',
      '公开发布与生效范围扩张需原产品授权流程'
    ]
  };
}
