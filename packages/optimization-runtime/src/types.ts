import type {
  EvaluationPlan,
  EvaluationEvidence,
  EvaluationPort,
  DevelopmentFeedback
} from '@keeco/evaluation';
import type { AuthoringRequirements } from '@keeco/authoring-guidance';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const budgetSchema = z.strictObject({
  maxIterations: z.number().int().min(1).max(5).default(3),
  maxModelCalls: z.number().int().min(1).max(200).default(60),
  maxTokens: z.number().int().min(1000).max(2_000_000).nullable().default(null),
  maxWallTimeMs: z.number().int().min(1000).max(1800000).default(600000)
});
export type OptimizationBudget = z.infer<typeof budgetSchema>;
export interface OptimizationActor {
  /** Trusted execution provenance, persisted by the host; never a model argument. */
  modelOrigin?: import('@keeco/agent-protocol').InvocationContext;
  tenantId: string;
  userId: string;
  sessionId: string;
}
export type OptimizationKind = 'agent' | 'skill';
export type OptimizationState =
  | 'collecting'
  | 'ready'
  | 'running'
  | 'reviewing'
  | 'adopting'
  | 'adopted'
  | 'no_improvement'
  | 'budget_exhausted'
  | 'failed'
  | 'cancelled';
export interface OptimizationPin {
  plugin: string;
  version: string;
  digest: string;
  configDigest: string;
  code?: {
    schema: 'keeco.optimization-code/v1';
    contributionDigest: string;
    artifacts: {
      name: string;
      version: string;
      digest: string;
      tenantId: string;
      artifactId: string;
    }[];
  };
}
export interface OptimizationBaseline {
  entityId: string;
  revisionId: string;
  digest: string;
  name: string;
  instruction: string;
  /** Domain snapshot, frozen by the authenticated host. Never supplied by the optimizer. */
  snapshot: Record<string, unknown>;
}
export interface OptimizationExample {
  id: string;
  prompt: string;
  checks: unknown[];
  critical: boolean;
  weight: number;
}
export interface OptimizationSuite {
  benchmark?: EvaluationPlan;
  id: string;
  digest: string;
  repeats: number;
  minGain: number;
  development: OptimizationExample[];
  holdout: OptimizationExample[];
}
export interface OptimizationTrial {
  toolEvidence?: Record<string, unknown>[];
  id: string;
  caseId: string;
  repeat: number;
  passed: boolean;
  failedChecks: number[];
  outputDigest: string;
  totalTokens: number;
  latencyMs: number;
  modelFingerprint: string;
}
export interface OptimizationEvidence {
  benchmark?: EvaluationEvidence;
  id: string;
  candidateDigest: string;
  suiteDigest: string;
  environmentDigest: string;
  partition: 'development' | 'holdout';
  trials: OptimizationTrial[];
  score: number;
  criticalFailures: number;
}
export interface OptimizationCandidate {
  id: string;
  parentId: string | null;
  instruction: string;
  digest: string;
  hypothesis: string;
  development?: OptimizationEvidence;
  failure?: string;
}
export interface OptimizationJob extends OptimizationActor {
  benchmarkProgress?: import('@keeco/contracts').EvaluationProgressView;
  benchmarkReceipts?: { label: string; evidence: EvaluationEvidence }[];
  /** Model-authored task notes; never trusted human authorization. */
  requirements?: AuthoringRequirements;
  id: string;
  kind: OptimizationKind;
  version: number;
  state: OptimizationState;
  pin: OptimizationPin;
  origin: { inputId: string; inputSeq: number; requirement: string };
  baseline?: OptimizationBaseline;
  suite?: OptimizationSuite;
  budget: OptimizationBudget;
  baselineEvidence?: OptimizationEvidence;
  noSkillEvidence?: OptimizationEvidence;
  candidates: OptimizationCandidate[];
  bestId?: string;
  final?: {
    baseline: OptimizationEvidence;
    candidate: OptimizationEvidence;
    eligible: boolean;
    reasons: string[];
    gainLowerBound: number;
  };
  usage: { calls: number; tokens: number; reservedTokens: number; unknownCalls: number };
  /** Persisted before every external effect; an interrupted step is never silently repeated. */
  activeStep?: {
    id: string;
    kind: 'model' | 'adopt';
    tokenReservation?: number;
    outcomeUnknown?: boolean;
  };
  review?: {
    id: string;
    digest: string;
    expiresAt: string;
    decision?: { userId: string; source: 'button' | 'human_input'; text?: string; at: string };
  };
  receipt?: { entityId: string; revisionId: string; digest: string };
  executions?: {
    partition: 'development' | 'holdout';
    candidateDigest: string;
    trial: OptimizationTrial;
  }[];
  cancelRequested: boolean;
  startedAt?: string;
  finishedAt?: string;
  createdAt: string;
  failure?: string;
}
export interface OptimizationObservation {
  benchmarkFeedback?: DevelopmentFeedback;
  instruction: string;
  development: readonly OptimizationExample[];
  failures: readonly string[];
  iteration: number;
}
export interface OptimizationStrategy {
  /** Versioned conversational guidance retained with the strategy. */
  instruction?: string;
  kind: OptimizationKind;
  command: string;
  title: string;
  titleEn?: string;
  description: string;
  pin: OptimizationPin;
  propose(
    observation: OptimizationObservation,
    generate: (system: string, data: string) => Promise<string>
  ): Promise<{ instruction: string; hypothesis: string }>;
}
export interface OptimizationStore {
  recoverInterrupted(actor: OptimizationActor, id: string): Promise<void>;
  create(job: OptimizationJob): Promise<OptimizationJob>;
  get(actor: OptimizationActor, id: string): Promise<OptimizationJob | null>;
  list(actor: OptimizationActor): Promise<OptimizationJob[]>;
  cancel(actor: OptimizationActor, id: string): Promise<void>;
  claimHoldout(job: OptimizationJob): Promise<void>;
  locked<T>(
    actor: OptimizationActor,
    id: string,
    work: (job: OptimizationJob, save: () => Promise<void>) => Promise<T>
  ): Promise<T>;
}
export interface OptimizationModelTurn {
  transcript: import('@keeco/agent-protocol').ModelGenerateRequest['transcript'];
  tools: import('@keeco/agent-protocol').ModelToolSpec[];
}
export interface OptimizationModelResult {
  content: string;
  totalTokens: number;
  modelFingerprint: string;
  toolCalls?: import('@keeco/agent-protocol').ModelResponse['toolCalls'];
  toolEvidence?: Record<string, unknown>[];
}
export interface OptimizationPorts {
  evaluation?: EvaluationPort;
  authorize(actor: OptimizationActor): Promise<void>;
  capture(
    actor: OptimizationActor,
    kind: OptimizationKind,
    targetId: string
  ): Promise<OptimizationBaseline>;
  suite(
    actor: OptimizationActor,
    kind: OptimizationKind,
    targetId: string,
    suiteId: string
  ): Promise<OptimizationSuite>;
  validate(
    actor: OptimizationActor,
    baseline: OptimizationBaseline,
    kind: OptimizationKind
  ): Promise<void>;
  generate(input: {
    actor: OptimizationActor;
    baseline: OptimizationBaseline;
    instructions: string[];
    prompt: string;
    signal: AbortSignal;
    auditId: string;
    responseFormat?: 'json_object';
    turn?: OptimizationModelTurn;
  }): Promise<OptimizationModelResult>;
  execute(input: {
    actor: OptimizationActor;
    kind: OptimizationKind;
    baseline: OptimizationBaseline;
    instruction: string;
    prompt: string;
    signal: AbortSignal;
    call: (
      instructions: string[],
      prompt: string,
      turn?: OptimizationModelTurn
    ) => Promise<OptimizationModelResult>;
  }): Promise<OptimizationModelResult>;
  /** Conservative upper bound including provider context + output cap; missing bounds reject dispatch. */
  tokenReservation(baseline: OptimizationBaseline): number | Promise<number>;
  /** Read the exact owned provider receipt after an interrupted/failed call. Never replay it. */
  recoverUsage?(actor: OptimizationActor, operationId: string): Promise<number | undefined>;
  check(output: string, check: unknown): boolean;
  adopt(
    actor: OptimizationActor,
    kind: OptimizationKind,
    baseline: OptimizationBaseline,
    candidate: OptimizationCandidate,
    operationId: string
  ): Promise<NonNullable<OptimizationJob['receipt']>>;
  recover(
    actor: OptimizationActor,
    kind: OptimizationKind,
    baseline: OptimizationBaseline,
    candidate: OptimizationCandidate,
    operationId: string
  ): Promise<OptimizationJob['receipt']>;
}
export class OptimizationError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
/** Only the trusted model host constructs this from a validated provider receipt. */
export class OptimizationCallError extends OptimizationError {
  constructor(
    code: string,
    readonly totalTokens: number
  ) {
    super(code);
  }
}
/** Accept a whole JSON object or one complete JSON fence, never prose extraction. */
export function parseOptimizationProposalJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return JSON.parse(fenced?.[1] ?? trimmed);
}
export function optimizationDigest(value: unknown): string {
  const stable = (item: unknown): string =>
    item === null || typeof item !== 'object'
      ? (JSON.stringify(item) ?? 'null')
      : Array.isArray(item)
        ? `[${item.map(stable).join(',')}]`
        : `{${Object.entries(item)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
            .join(',')}}`;
  return `sha256:${createHash('sha256').update(stable(value)).digest('hex')}`;
}
