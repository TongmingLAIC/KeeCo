import type { EvaluationPlan, EvaluationEvidence } from '@keeco/evaluation';
import type { AuthoringRequirements } from '@keeco/authoring-guidance';
import type { z } from 'zod';
import type { OptimizationPin } from '@keeco/optimization-runtime';
import type { CreatorCreationEvidence } from './creation-evidence.js';

/** A bounded repair lane, not an independent holdout evaluation or publication grant. */
export const creatorRepairBudget = {
  maxAttempts: 2,
  maxAttemptsPerArtifact: 1,
  maxModelCalls: 11,
  /** Maximum provider context capacity eligible for automatic repair. Actual
   * usage is settled by the governed model ledger for every bounded call. */
  maxInputReservationTokens: 1_000_000,
  maxOutputTokens: 8192,
  maxWallTimeMs: 120_000
} as const;

export interface CreatorRepair {
  id: string;
  artifactKey: string;
  pin: OptimizationPin;
  baseline: CreatorTestEvidence;
  instructionBefore: string;
  instructionAfter?: string;
  hypothesis?: string;
  status: 'proposing' | 'testing' | 'passed' | 'failed' | 'stopped';
  detail?: string;
  evidence?: CreatorTestEvidence;
}

export interface CreatorOptimizationPort {
  pins(): Partial<Record<CreatorKind, OptimizationPin>>;
  ensure(kind: CreatorKind, pin: OptimizationPin): Promise<void>;
  propose(input: {
    actor: CreatorActor;
    artifact: CreatorArtifact;
    pin: OptimizationPin;
    operationId: string;
    signal: AbortSignal;
  }): Promise<{ instruction: string; hypothesis: string }>;
}

/** Always supplied by the authenticated host, never by model tool arguments. */
export interface CreatorActor {
  /** Trusted execution provenance, persisted by the host; never a model argument. */
  modelOrigin?: import('@keeco/agent-protocol').InvocationContext;
  tenantId: string;
  userId: string;
  sessionId: string;
}

/** Stable identity used in content/idempotency digests; execution provenance is separate. */
export function creatorActorIdentity(
  actor: CreatorActor
): Pick<CreatorActor, 'tenantId' | 'userId' | 'sessionId'> {
  return { tenantId: actor.tenantId, userId: actor.userId, sessionId: actor.sessionId };
}

export type CreatorKind = 'agent' | 'skill';
export type CreatorState =
  | 'collecting'
  | 'drafting'
  | 'draft'
  | 'testing'
  | 'test_failed'
  | 'test_interrupted'
  | 'tested'
  | 'awaiting_confirmation'
  | 'publishing'
  | 'partial'
  | 'published'
  | 'failed'
  | 'cancelling'
  | 'cancelled';

export interface CreatorPin {
  plugin: string;
  version: string;
  digest: string;
  configDigest: string;
  /** Host-retained executable closure; never accepted from model arguments. */
  code?: {
    schema: 'keeco.creator-code/v1';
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

export interface CreatorCommandBinding {
  name: string;
  capability: string;
  requirement: string;
  textDigest: string;
  instruction: string;
  pins: Record<string, CreatorPin>;
  optimizationPins?: Partial<Record<CreatorKind, OptimizationPin>>;
}

export interface CreatorDraft {
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  kind: CreatorKind;
  entityId: string;
  name: import('@keeco/contracts').AssetText;
  version: number;
  digest: string;
  summary: import('@keeco/contracts').AssetText;
  /** Domain-owned, digest-covered authoring context needed to resolve a draft. */
  authoring?: Record<string, unknown>;
}

export interface CreatorCandidate {
  id: string;
  draft: CreatorDraft;
  digest: string;
  /** Owner-created immutable snapshot reference, not a model assertion. */
  snapshot: Record<string, unknown>;
}

export interface CreatorExample {
  /** Boundary examples do not replace the normal delivery path. */
  kind?: 'normal' | 'boundary' | undefined;
  input: string;
  expectation: string;
}

export interface CreatorTestEvidence {
  id: string;
  candidateDigest: string;
  examplesDigest: string;
  /** Real runtime/model execution reference. A validator result is insufficient. */
  executionId: string;
  passed: boolean;
  results: {
    input: string;
    output: string;
    passed: boolean;
    detail: string;
    /** Host receipts, including failed attempts; never supplied by the model. */
    toolEvidence?: Record<string, unknown>[];
  }[];
}

/** Host execution progress, never publication evidence. */
export interface CreatorTestProgress {
  exampleIndex: number;
  total: number;
  completed: number;
  phase: 'executing' | 'evaluating' | 'completed';
  detail?: string;
}

export interface CreatorPublication {
  entityId: string;
  revisionId: string;
  digest: string;
  candidateDigest: string;
  scope: 'personal';
  activated: boolean;
}

export interface CreatorArtifact {
  /** Workflow-local slot; explicitly not an entity ID. */
  key: string;
  dependencies: string[];
  draft: CreatorDraft;
  examples: CreatorExample[];
  /** Stable authoring payload, used to retain an already published slot without writing it. */
  inputDigest?: string;
  /** Exact authoring data retained for automatic instruction-only revisions. */
  content?: Record<string, unknown>;
  dependencyDigest?: string;
  candidate?: CreatorCandidate;
  evidence?: CreatorTestEvidence;
  benchmark?: {
    progress?: import('@keeco/contracts').EvaluationProgressView;
    plan: EvaluationPlan;
    noSkill?: EvaluationEvidence;
    noSkillFinal?: EvaluationEvidence;
    development?: EvaluationEvidence;
    final?: EvaluationEvidence;
  };
  testProgress?: CreatorTestProgress & { startedAt: string; updatedAt: string };
  publication?: CreatorPublication;
}

export interface CreatorConfirmation {
  id: string;
  /** Exact dependency-closed set to commit. Absent only on legacy whole-job plans. */
  artifactKeys?: string[];
  digest: string;
  expiresAt: string;
  decision?: {
    actorUserId: string;
    source: { kind: 'button' | 'human_input'; id: string; text?: string };
    at: string;
  };
}

export interface CreatorJob extends CreatorActor {
  /** Immutable admission provenance. It is not permission to resume or publish. */
  creation?: CreatorCreationEvidence;
  /** Model-authored task notes; never trusted human authorization. */
  requirements?: AuthoringRequirements;
  reviewChoice?: {
    decision: 'keep_draft' | 'continue_refining';
    generation: number;
    confirmationId: string;
    digest: string;
    actorUserId: string;
    source: { kind: 'button' | 'human_input'; id: string; text?: string };
    at: string;
  };
  id: string;
  command: string;
  capability: string;
  requestKey: string;
  requestDigest: string;
  input: Record<string, unknown>;
  /** Sealed by the Session host when it accepts a leading human command. */
  origin?: { inputId: string; inputSeq: number; requirement: string };
  generation: number;
  version: number;
  state: CreatorState;
  /** Capability -> exact plugin implementation and configuration. */
  pins: Record<string, CreatorPin>;
  usedCapabilities: string[];
  optimizationPins?: Partial<Record<CreatorKind, OptimizationPin>>;
  repairs?: CreatorRepair[];
  artifacts: CreatorArtifact[];
  confirmation?: CreatorConfirmation;
  /** Accepted human decisions survive later revisions, subset reviews and resumption. */
  publicationDecisions?: CreatorConfirmation[];
  cancellation?: {
    requestedAt: string;
    actorUserId: string;
    source: { kind: 'button' | 'human_input'; id: string; text?: string };
  };
  resumptions?: {
    cancellation: NonNullable<CreatorJob['cancellation']>;
    at: string;
    actorUserId: string;
    source: NonNullable<CreatorJob['cancellation']>['source'];
  }[];
  /** Durable admission fence. A cancelled in-flight write may still produce a receipt. */
  activeStep?: CreatorStep;
  failure?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreatorStep {
  kind: 'draft' | 'test' | 'publish' | 'optimize';
  artifactKey: string;
  operationKey: string;
  /** Host-captured write intent, including domain-resolved resource pins. */
  draft?: {
    kind: CreatorKind;
    content: Record<string, unknown>;
    dependencies: string[];
    examples: CreatorExample[];
    previous?: CreatorDraft;
    prepared?: Record<string, unknown>;
  };
}

/** Object admits a step atomically unless cancellation won; null settles that step. */
export type CreatorCheckpoint = (
  step?: CreatorStep | null,
  resume?: { expectedVersion: number; source: NonNullable<CreatorJob['cancellation']>['source'] }
) => Promise<void>;

export interface CreatorStore {
  create(job: CreatorJob): Promise<CreatorJob>;
  get(actor: CreatorActor, id: string): Promise<CreatorJob | null>;
  list(actor: CreatorActor): Promise<CreatorJob[]>;
  requestCancellation(
    actor: CreatorActor,
    id: string,
    request: NonNullable<CreatorJob['cancellation']>
  ): Promise<CreatorJob>;
  /** Recovery may inspect a quiescent task, but never wait behind its active worker. */
  tryLocked<T>(
    actor: CreatorActor,
    id: string,
    work: (job: CreatorJob, checkpoint: CreatorCheckpoint) => Promise<T>
  ): Promise<T | undefined>;
  /** Serializes across processes; checkpoint writes are durable before more IO. */
  locked<T>(
    actor: CreatorActor,
    id: string,
    work: (job: CreatorJob, checkpoint: CreatorCheckpoint) => Promise<T>
  ): Promise<T>;
}

export interface CreatorDraftInput {
  actor: CreatorActor;
  /** Supplied by the original durable job, never by the capability's model-authored content. */
  creation?: CreatorCreationEvidence;
  operationKey: string;
  content: Record<string, unknown>;
  dependencies: CreatorArtifact[];
  previous?: CreatorDraft;
  prepared?: Record<string, unknown>;
}

export interface CreatorDomain {
  /** Opt-in by this exact archived domain version. Preserve resource bindings. */
  prepareAutomaticDraft?(input: CreatorDraftInput): Promise<Record<string, unknown> | undefined>;
  /** Resolve immutable authoring context without writing a draft. */
  prepareDraft?(input: CreatorDraftInput): Promise<Record<string, unknown>>;
  save(input: CreatorDraftInput): Promise<CreatorDraft>;
  /** Read an exact completed write; never replay or finish an incomplete write. */
  recoverDraft?(input: CreatorDraftInput): Promise<CreatorDraft | undefined>;
  /** Compatibility check for published slots saved before authoring input digests existed. */
  validateRetainedDraft?(input: {
    actor: CreatorActor;
    candidate: CreatorCandidate;
    content: Record<string, unknown>;
    dependencies: CreatorArtifact[];
  }): Promise<void>;
  freeze(input: {
    actor: CreatorActor;
    draft: CreatorDraft;
    dependencies: CreatorArtifact[];
  }): Promise<CreatorCandidate>;
  test(input: {
    actor: CreatorActor;
    candidate: CreatorCandidate;
    examples: CreatorExample[];
    dependencies: CreatorArtifact[];
    operationKey: string;
    signal?: AbortSignal;
    onProgress?: (progress: CreatorTestProgress) => Promise<void>;
    /** Host-only bounded lane for a single automatic repair retest. */
    automaticRepair?: boolean;
    authorizeRepair?: () => Promise<void>;
  }): Promise<CreatorTestEvidence>;
  /** Must check live ownership, permissions and dependency revocations. */
  validate(input: {
    actor: CreatorActor;
    candidate: CreatorCandidate;
    dependencies: CreatorArtifact[];
  }): Promise<void>;
  /** Idempotent in the domain owner; an uncertain response can be retried. */
  publish(input: {
    actor: CreatorActor;
    candidate: CreatorCandidate;
    dependencies: CreatorArtifact[];
    operationKey: string;
  }): Promise<CreatorPublication>;
  /** Reconstruct an existing receipt; must not construct, admit, publish or activate. */
  recoverPublication?(input: {
    actor: CreatorActor;
    candidate: CreatorCandidate;
    dependencies: CreatorArtifact[];
    operationKey: string;
  }): Promise<CreatorPublication | undefined>;
}

export interface CreatorCapabilityContext {
  readonly actor: CreatorActor;
  readonly signal?: AbortSignal;
  invoke(capability: string, input: Record<string, unknown>): Promise<CreatorDraft>;
  save(input: {
    kind: CreatorKind;
    key: string;
    content: Record<string, unknown>;
    dependencies: string[];
    examples: CreatorExample[];
  }): Promise<CreatorDraft>;
}

export interface CreatorCapability {
  id: string;
  schema: z.ZodObject;
  create(context: CreatorCapabilityContext, input: Record<string, unknown>): Promise<CreatorDraft>;
  withArtifactInstruction?(
    input: Record<string, unknown>,
    key: string,
    instruction: string
  ): Record<string, unknown>;
}

export interface CreatorCommand {
  name: string;
  title: string;
  /** Optional only for recovery of older archived contributions. */
  titleEn?: string;
  description: string;
  capability: string;
  /** Trusted plugin guidance, supplied as context rather than user-visible text. */
  instruction: string;
}

export interface CreatorContribution {
  pin: CreatorPin;
  commands: readonly CreatorCommand[];
  capabilities: readonly CreatorCapability[];
}

export class CreatorError extends Error {
  constructor(
    readonly code: string,
    message = code
  ) {
    super(message);
  }
}
