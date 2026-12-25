import { newEntityId } from '@keeco/ids';
import type { SessionCatalogTarget } from '@keeco/contracts';
import { canonicalJson } from './canonical-json.js';
import { questionFollowUpRefusal } from './input-event-identity.js';
import { canonicalEpochMs } from './delegation-canonical-integers.js';
import { delegationReservationId } from './delegation-budget-ledger.js';
import { readingPositionOf, contentVisible } from './policy.js';
import { requireDefaultSessionsHash } from './platform-hash.js';
import type { SessionActorRef, SessionAdmissionStore, SessionInputRecord } from './admission.js';
import { effectiveRole, roleAllows, SessionError } from './domain.js';
import type { PrincipalType } from './domain.js';
import type { AppendEventInput, SessionStore, SessionTenantScope } from './ports.js';
import type { SessionExecutionOptions, SessionExecutionPort, SessionService } from './service.js';
import { promptOfRecord } from './service.js';
// Type-only: the remote initiator imports this module at runtime, so a value
// import here would close a cycle. Types are erased, so the seam stays a seam.
import type { DelegateOutcome, RemoteDelegationOrderExtras } from './delegation-initiator.js';

/**
 * US07 parent/child delegation + DC03 durable questions (contract §8/§10).
 * A child Run is a subtask of the session's mainline work: it is submitted
 * through the SAME execution port with a deterministic idempotency key
 * (`delegation:{id}`), bound with runRole 'child' (never competing for the
 * live root), and settled ONLY through an explicit, schema-checked
 * `settleChild` — the parent decides how the result enters the conversation,
 * so a child can never write main history directly.
 *
 * Questions are session-level durable facts that OUTLIVE the asking run: the
 * first answer binds (later divergent answers conflict, identical ones
 * replay), and a valid answer can mint a REAL follow-up input through
 * admission with a deterministic token — so the answer lands even when the
 * run that asked has already ended. Questions carry no deadline and never
 * auto-approve on timeout (审批无超时默认批准).
 */

// ---- Result contract -------------------------------------------------------------------

/**
 * Minimal structural result contract. Deliberately JSON-schema-shaped but
 * small: undeclared object properties pass (JSON Schema default), declared
 * ones must validate. Settlement is the enforcement point — a child exit 0
 * with an off-contract result settles as `result_schema_invalid`, never as
 * success.
 */
export interface DelegationResultSchema {
  type: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';
  properties?: Record<string, DelegationResultSchema>;
  required?: string[];
  items?: DelegationResultSchema;
}

export type DelegationResultCheck = { ok: true } | { ok: false; path: string; message: string };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function validateDelegationResult(
  schema: DelegationResultSchema,
  value: unknown,
  path = '$'
): DelegationResultCheck {
  switch (schema.type) {
    case 'object':
      if (!isPlainObject(value)) return { ok: false, path, message: 'expected an object' };
      for (const key of schema.required ?? [])
        if (!Object.hasOwn(value, key))
          return { ok: false, path, message: `missing required property '${key}'` };
      for (const [key, child] of Object.entries(schema.properties ?? {}))
        if (Object.hasOwn(value, key)) {
          const nested = validateDelegationResult(child, value[key], `${path}.${key}`);
          if (!nested.ok) return nested;
        }
      return { ok: true };
    case 'array':
      if (!Array.isArray(value)) return { ok: false, path, message: 'expected an array' };
      for (let index = 0; index < value.length; index += 1) {
        const nested = validateDelegationResult(
          schema.items ?? { type: 'string' },
          value[index],
          `${path}[${index}]`
        );
        if (!nested.ok) return nested;
      }
      return { ok: true };
    case 'string':
      return typeof value === 'string'
        ? { ok: true }
        : { ok: false, path, message: 'expected a string' };
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
        ? { ok: true }
        : { ok: false, path, message: 'expected a number' };
    case 'boolean':
      return typeof value === 'boolean'
        ? { ok: true }
        : { ok: false, path, message: 'expected a boolean' };
    case 'null':
      return value === null ? { ok: true } : { ok: false, path, message: 'expected null' };
  }
}

// ---- Records ----------------------------------------------------------------------------

export type DelegationKind = 'task' | 'code';

/** DC06: the author declares whether a crashed code cell may be re-driven. */
export type DelegationRecoveryCapability = 'replay_safe' | 'unknown_writes';

export type DelegationState =
  | 'pending'
  | 'dispatched'
  | 'waiting_question'
  | 'awaiting_resolution'
  | 'settled'
  | 'failed'
  | 'canceled';

/**
 * Hard ceiling for the cross-session tenant reads (listOpenDelegations /
 * listRecentDelegations, A05 read seam). Bounded is part of the contract;
 * callers needing deeper history need a pagination seam, not a bigger cap.
 */
export const DELEGATION_READ_LIMIT_CAP = 200;

/** Minimal context: the task and its declared inputs — never history. */
export interface DelegationContext {
  taskPrompt: string;
  inputs: Record<string, unknown>;
  /** Admission path, outside member-supplied inputs. Only the local host writes this fact. */
  participation?: 'selection' | 'parent-run';
}

export interface SessionDelegationRecord {
  id: string;
  sessionId: string;
  tenantId: string;
  parentRunId: string;
  childRunId: string | null;
  kind: DelegationKind;
  taskPrompt: string;
  resultSchema: DelegationResultSchema;
  context: DelegationContext;
  recoveryCapability: DelegationRecoveryCapability | null;
  depth: number;
  resourceKeys: readonly string[];
  waitFor: readonly string[];
  state: DelegationState;
  result: unknown;
  resultDigest: string | null;
  resultValid: boolean | null;
  failure: { code: string; message: string } | null;
  createdByType: PrincipalType;
  createdById: string;
  authorityCeiling: unknown;
  /**
   * EC-06a seam: which node owns this delegation's execution. NULL/undefined
   * = this node (the PG column's DEFAULT keeco_execution_scope() writes the
   * same fact); a remote target's scope marks a delegation the local pump
   * must NOT converge — the target-side inbox owns dispatch. Optional so the
   * PG/memory mappers keep compiling unchanged (absent ≡ local).
   */
  executionScope?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type QuestionBlocking = 'none' | 'dependencies' | 'run';

/** A choice is the answer text, or that text plus a preview attachment. */
export type SessionQuestionOption = string | { label: string; imageAttachmentId?: string };

export function questionOptionLabel(option: SessionQuestionOption): string {
  return typeof option === 'string' ? option : option.label;
}

export function questionOffersOption(
  options: readonly SessionQuestionOption[] | null | undefined,
  answer: unknown
): boolean {
  return (
    typeof answer === 'string' &&
    (options?.some((option) => questionOptionLabel(option) === answer) ?? false)
  );
}

export interface SessionQuestionRecord {
  tenantId: string;
  sessionId: string;
  questionId: string;
  sourceKey?: string | null;
  responseMode?: 'continue' | 'respond';
  question: string;
  options: readonly SessionQuestionOption[] | null;
  blocking: QuestionBlocking;
  askedByRun: string | null;
  sourceInputSeq?: number | null;
  waitingDelegationIds: readonly string[];
  status: 'asked' | 'answered';
  answer: unknown;
  answeredByType: PrincipalType | null;
  answeredById: string | null;
  answeredAt: Date | null;
  followUpInputId: string | null;
  /** Bound with the first answer; replays cannot change its consequences. */
  followUpRequested?: boolean;
  answerEffectsPending?: boolean;
  answerRecoveryAfter?: Date | null;
  createdAt: Date;
}

// ---- Store port ---------------------------------------------------------------------------

export interface CreateDelegationInput {
  maxChildren?: number;
  delegationId: string;
  parentRunId: string;
  kind: DelegationKind;
  taskPrompt: string;
  resultSchema: DelegationResultSchema;
  context: DelegationContext;
  recoveryCapability: DelegationRecoveryCapability | null;
  depth: number;
  resourceKeys: readonly string[];
  waitFor: readonly string[];
  createdByType: PrincipalType;
  createdById: string;
  authorityCeiling: unknown;
  /** EC-06a seam: omit/NULL = this node executes; a remote scope = the
   *  target-side inbox owns dispatch and the local pump skips the row. */
  executionScope?: string | null;
  now: Date;
}

export type CreateDelegationOutcome =
  | { outcome: 'max_children' }
  | { outcome: 'created' }
  | { outcome: 'replay' }
  | {
      outcome: 'resource_conflict';
      resourceKey: string;
      heldBy: string;
    };

export function sameDelegationIntent(
  record: SessionDelegationRecord,
  input: CreateDelegationInput
): boolean {
  const fields = [
    'parentRunId',
    'kind',
    'taskPrompt',
    'resultSchema',
    'context',
    'recoveryCapability',
    'depth',
    'resourceKeys',
    'waitFor',
    'createdByType',
    'createdById',
    'authorityCeiling'
  ] as const;
  if (
    !fields.every(
      (field) => canonicalJson(record[field] ?? null) === canonicalJson(input[field] ?? null)
    )
  )
    return false;
  // executionScope is sealed at creation: an explicit replay naming another
  // channel is a different intent. An absent scope (undefined/NULL) keeps the
  // historical local-replay semantics — on PG a local row carries the node's
  // connection scope, which is not a caller declaration to compare.
  return input.executionScope == null || record.executionScope === input.executionScope;
}

export type DelegationSettlement =
  | {
      status: 'settled';
      result: unknown;
      resultDigest: string;
      resultValid: boolean;
      outputLength: number;
    }
  | { status: 'failed' | 'canceled'; failure: { code: string; message: string } };

/**
 * Durable delegation/question substrate. Both twins (PG, memory) enforce:
 * exclusive per-session resource claims (R10 conflict serialization),
 * idempotent creation by delegation id, single-answer binding per question,
 * and settlement only from a non-terminal state.
 */
export interface SessionDelegationStore {
  createDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateDelegationInput
  ): Promise<CreateDelegationOutcome>;

  getDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string
  ): Promise<SessionDelegationRecord | null>;

  listDelegations(scope: SessionTenantScope, sessionId: string): Promise<SessionDelegationRecord[]>;

  /**
   * US11 delegation pump scan: sessions with delegations the steady pump can
   * converge — pending joins whose waitFor targets may have settled while no
   * process was watching, and dispatched children whose run row may be gone,
   * live, or terminal-without-settlement. Bounded per pass; recoverPending
   * re-derives every fact, so over-inclusion is only work, never error.
   */
  scanSessionsWithActiveDelegations(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]>;

  /**
   * W5-RECONCILE outbound enumeration (F-B, round 58; A01 ruling): the
   * sessions holding delegations THIS node SENT — a remote target owns the
   * row (executionScope names it; a local row carries NULL on the memory and
   * SQLite twins, the connection scope on PG, and `keeco_owns_execution`
   * separates the two there) — in a non-terminal state. Keyset-paged by
   * `session_id`, ordered ascending, bounded per page; the caller pages with
   * `afterSessionId` until a short page.
   *
   * Deliberately does NOT join `sessions` or filter lifecycle: a parent
   * session that closed still needs its SENT orders converged, and
   * `settleDelegation` carries no lifecycle gate. That is the intentional
   * difference from `scanSessionsWithActiveDelegations` above, whose local
   * pump serves only open sessions. Optional per the same read-seam
   * precedent: a composition without it simply cannot enumerate outbound
   * sessions and must not invent a substitute.
   */
  scanSessionsWithOutboundDelegations?(
    limit: number,
    afterSessionId?: string
  ): Promise<readonly { sessionId: string; tenantId: string }[]>;

  /** Which delegation (if any) produced this child run — the depth ladder. */
  delegationOfChildRun(
    scope: SessionTenantScope,
    sessionId: string,
    childRunId: string
  ): Promise<SessionDelegationRecord | null>;

  countActiveByParent(
    scope: SessionTenantScope,
    sessionId: string,
    parentRunId: string
  ): Promise<number>;

  attachChildRun(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    childRunId: string,
    now: Date
  ): Promise<'attached' | 'already' | 'not_found'>;

  setDelegationState(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    state: DelegationState,
    now: Date
  ): Promise<SessionDelegationRecord | null>;

  /** Terminal transition + resource release; null when already terminal. */
  settleDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    settlement: DelegationSettlement,
    now: Date
  ): Promise<SessionDelegationRecord | null>;

  createQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    input: {
      questionId: string;
      sourceKey?: string;
      responseMode?: 'continue' | 'respond';
      question: string;
      options: readonly SessionQuestionOption[] | null;
      blocking: QuestionBlocking;
      askedByRun: string | null;
      sourceInputSeq?: number | null;
      waitingDelegationIds: readonly string[];
      now: Date;
    }
  ): Promise<
    | { outcome: 'created'; record: SessionQuestionRecord }
    | { outcome: 'duplicate'; record: SessionQuestionRecord }
  >;

  getQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string
  ): Promise<SessionQuestionRecord | null>;

  listQuestions(
    scope: SessionTenantScope,
    sessionId: string,
    options?: { status?: 'asked' | 'answered' }
  ): Promise<SessionQuestionRecord[]>;

  answerQuestion(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    answer: unknown,
    actor: { type: PrincipalType; id: string },
    now: Date,
    followUpRequested?: boolean
  ): Promise<'answered' | 'replay' | 'answer_conflict' | 'not_found' | 'permission_denied'>;

  answerQuestions(
    scope: SessionTenantScope,
    sessionId: string,
    answers: readonly { questionId: string; answer: unknown }[],
    actor: { type: PrincipalType; id: string },
    now: Date,
    followUpRequested?: boolean
  ): Promise<'answered' | 'replay' | 'answer_conflict' | 'not_found' | 'permission_denied'>;

  setFollowUpInput(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    inputId: string
  ): Promise<void>;

  scanPendingQuestionEffects(
    limit: number,
    now: Date
  ): Promise<
    readonly {
      sessionId: string;
      tenantId: string;
      questionId: string;
    }[]
  >;

  refuseQuestionFollowUp(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    event: AppendEventInput
  ): Promise<boolean>;

  markQuestionEffects(
    scope: SessionTenantScope,
    sessionId: string,
    questionId: string,
    complete: boolean,
    retryAfter: Date | null
  ): Promise<void>;

  /**
   * EC-05/S14 exit facts: unreleased exclusive claims on one resource key,
   * across every session in the tenant (claims are per (tenant, session,
   * key); a cloud exit asks per resource, not per session). An unreleased
   * claim means a non-terminal delegation still owns the resource — running
   * work the exit plan must show. Optional so existing twins keep compiling;
   * a store without it simply cannot contribute this fact.
   */
  countActiveResourceClaims?(scope: SessionTenantScope, resourceKey: string): Promise<number>;

  /**
   * A05 read seam (二十三轮, product-page rendering — resume: "接入现有产品
   * 页面和真实接口"): non-terminal delegations across EVERY session in the
   * tenant, newest activity first, bounded. Read-only — this surface serves
   * rendering and reconcile enumeration; it never derives, folds, or infers
   * state, and deliberately does NOT filter by execution scope or session
   * lifecycle (a terminal session's stragglers keep their last durable state
   * as readable history, exactly as the PG pump scan's own comment holds).
   * 'dispatched' spans live-in-flight AND crash-window-unknown — reconcile
   * converges the latter; this seam must never collapse or guess which is
   * which. Optional per the countActiveResourceClaims precedent.
   */
  listOpenDelegations?(
    scope: SessionTenantScope,
    limit: number
  ): Promise<readonly SessionDelegationRecord[]>;

  /**
   * Same read seam, terminal states INCLUDED — the receipts/history view.
   * Identical ordering and bounds; only the state filter differs.
   */
  listRecentDelegations?(
    scope: SessionTenantScope,
    limit: number
  ): Promise<readonly SessionDelegationRecord[]>;
}

// ---- Service --------------------------------------------------------------------------------

export interface SessionDelegationLimits {
  maxChildRuns: number;
  maxDepth: number;
}

/**
 * W5-N2 (gate 附则 #7-E): the remote execution seam. A composition that
 * declares a `targetScope` on a delegation routes it here — the SAME gates
 * run first, and the local child-run branch stays byte-identical.
 * Production wires this to A04's `RemoteDelegationInitiator.delegate`;
 * absent ⇒ remote targets are refused, never silently executed locally.
 */
export interface SessionRemoteDelegationPort {
  delegate(
    scope: SessionTenantScope,
    sessionId: string,
    input: CreateDelegationInput,
    targetScope: string,
    extras: RemoteDelegationOrderExtras
  ): Promise<DelegateOutcome>;
}

/** `cloud:<tenantId>` / `device:<id>` — the frozen target-scope vocabulary. */
const REMOTE_TARGET_SCOPE = /^(?:cloud|device):[^\s]+$/;

export interface SessionDelegationOptions {
  store: SessionStore;
  delegations: SessionDelegationStore;
  sessions: SessionService;
  execution: SessionExecutionPort;
  /** W5-N2: present ⇒ `targetScope` delegations execute on a remote peer. */
  remote?: SessionRemoteDelegationPort;
  /** G1 fan-out reads input records (their recorded ceilings carry the
   *  multi-agent selection). Absent ⇒ fanoutAgentSelections is an honest
   *  no-op in that composition (the pump/advance hooks are simply not
   *  wired there); delegation itself never needs it. */
  admission?: SessionAdmissionStore;
  now?: () => Date;
  limits?: Partial<SessionDelegationLimits>;
}

const DEFAULT_LIMITS: SessionDelegationLimits = { maxChildRuns: 8, maxDepth: 3 };

const DELEGATION_ACTOR: SessionActorRef = { type: 'service', id: 'delegation' };
const TERMINAL_DELEGATION_STATES: ReadonlySet<DelegationState> = new Set([
  'settled',
  'failed',
  'canceled'
]);

export type DelegateResult =
  | { outcome: 'created'; delegation: SessionDelegationRecord; childRunId: string | null }
  | { outcome: 'replay'; delegation: SessionDelegationRecord }
  | {
      outcome: 'refused';
      code:
        | 'session_not_found'
        | 'session_not_writable'
        | 'permission_denied'
        | 'permission_escalation'
        | 'depth_exceeded'
        | 'max_children'
        | 'resource_conflict'
        | 'invalid_request';
      message: string;
      resourceKey?: string;
      heldBy?: string;
    };

export type SettleChildResult =
  | { outcome: 'settled'; delegation: SessionDelegationRecord }
  | { outcome: 'not_found' | 'already_terminal' | 'forbidden'; message: string };

export type AskResult =
  | { outcome: 'asked'; question: SessionQuestionRecord }
  | { outcome: 'duplicate'; question: SessionQuestionRecord };

export type AnswerResult =
  | { outcome: 'answered'; question: SessionQuestionRecord; followUpInputId: string | null }
  | { outcome: 'replay'; question: SessionQuestionRecord }
  | {
      outcome: 'not_found' | 'invalid_answer' | 'answer_conflict' | 'permission_denied';
      message: string;
    };

export type RecoveryOutcome =
  | { delegationId: string; outcome: 'settled'; status: string }
  | { delegationId: string; outcome: 'resubmitted'; childRunId: string }
  | { delegationId: string; outcome: 'ledger_holds'; status: string }
  | { delegationId: string; outcome: 'settlement_missing'; status: string }
  | { delegationId: string; outcome: 'awaiting_resolution' }
  | { delegationId: string; outcome: 'run_status_unavailable' | 'recovery_failed' };

export class SessionDelegation {
  private readonly store: SessionStore;
  private readonly delegations: SessionDelegationStore;
  private readonly sessions: SessionService;
  private readonly execution: SessionExecutionPort;
  private readonly admission: SessionAdmissionStore | undefined;
  private readonly remote: SessionRemoteDelegationPort | undefined;
  private readonly now: () => Date;
  private readonly limits: SessionDelegationLimits;
  private readonly settlementListeners = new Map<string, Set<() => void>>();

  /** Notification carries no result or authority. A bounded retry also observes another worker's commits. */
  waitForSettlement(
    scope: SessionTenantScope,
    sessionId: string,
    id: string,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    const key = JSON.stringify([scope.tenantId, sessionId, id]);
    const listeners = this.settlementListeners.get(key) ?? new Set<() => void>();
    this.settlementListeners.set(key, listeners);
    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        if (done) return false;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        listeners.delete(finish);
        if (!listeners.size) this.settlementListeners.delete(key);
        return true;
      };
      const finish = () => {
        if (cleanup()) resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      listeners.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
      // Subscribe BEFORE reading: a settlement between the caller's pending
      // read and this subscription must not incur the entire fallback interval.
      // The read also catches a commit by another worker; results still pass
      // through the caller's live authorization and receipt fences.
      void (async () => {
        try {
          const row = await this.delegations.getDelegation(scope, sessionId, id);
          if (!row || TERMINAL_DELEGATION_STATES.has(row.state)) finish();
        } catch (error) {
          if (cleanup()) reject(error);
        }
      })();
    });
  }

  constructor(options: SessionDelegationOptions) {
    this.store = options.store;
    this.delegations = options.delegations;
    this.sessions = options.sessions;
    this.execution = options.execution;
    this.admission = options.admission;
    this.remote = options.remote;
    this.now = options.now ?? (() => new Date());
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
  }

  async listForActor(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string
  ): Promise<SessionDelegationRecord[] | null> {
    const position = await this.delegationReadingPosition(scope, actor, sessionId);
    if (!position) return null;
    return (await this.delegations.listDelegations(scope, sessionId)).filter((record) => {
      const ceiling = record.authorityCeiling as {
        historyFromInputSeq?: number;
        sessionPlan?: unknown;
      } | null;
      // A plan receipt can only be released after its sources are authorized again.
      return (
        !ceiling?.sessionPlan &&
        contentVisible(position, 'members', ceiling?.historyFromInputSeq ?? null)
      );
    });
  }

  async readMemberContribution(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    id: string
  ) {
    const position = await this.delegationReadingPosition(scope, actor, sessionId);
    if (!position) return null;
    const row = await this.delegations.getDelegation(scope, sessionId, id);
    const ceiling = row?.authorityCeiling as {
      historyFromInputSeq?: number;
      sessionPlan?: unknown;
      revisionTask?: boolean;
    } | null;
    return row &&
      row.createdById === actor.id &&
      row.createdByType === actor.type &&
      row.state === 'settled' &&
      row.resultValid &&
      !ceiling?.sessionPlan &&
      // Only the revision owner can authorize the current attempt and all its sources.
      !ceiling?.revisionTask &&
      contentVisible(position, 'members', ceiling?.historyFromInputSeq ?? null)
      ? row
      : null;
  }

  async readConsultation(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    parentRunId: string,
    delegationId: string
  ): Promise<SessionDelegationRecord | null> {
    const position = await this.delegationReadingPosition(scope, actor, sessionId);
    if (!position) return null;
    const record = await this.delegations.getDelegation(scope, sessionId, delegationId);
    const ceiling = record?.authorityCeiling as {
      catalogTarget?: SessionCatalogTarget;
      historyFromInputSeq?: number;
    } | null;
    return record &&
      record.parentRunId === parentRunId &&
      record.createdByType === actor.type &&
      record.createdById === actor.id &&
      ceiling?.catalogTarget &&
      contentVisible(position, 'members', ceiling.historyFromInputSeq ?? null)
      ? record
      : null;
  }

  private async delegationReadingPosition(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string
  ) {
    const session = await this.store.getSession(scope, sessionId);
    return session
      ? readingPositionOf(
          session,
          await this.store.listMemberships(scope, sessionId),
          actor.type,
          actor.id
        )
      : null;
  }

  /**
   * Thin read for callers that must show the SETTLED facts after an action
   * (the abandon route echoes the resulting row; a boolean alone cannot say
   * what the terminal recorded). Same visibility as the durable store: the
   * row is scoped to the caller's tenant and session.
   */
  getDelegation(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string
  ): Promise<SessionDelegationRecord | null> {
    return this.delegations.getDelegation(scope, sessionId, delegationId);
  }

  // ---- Delegation (parent → child Run) ------------------------------------------------

  /**
   * Gate chain: session open → member may submit inputs → no authority
   * widening → depth ladder → per-parent child cap → exclusive resource
   * claims → create + dispatch when the join is ready. Every refusal is a
   * typed outcome; nothing is created on a refusal path.
   */
  async delegate(
    scope: SessionTenantScope & { workspaceId: string },
    actor: SessionActorRef,
    sessionId: string,
    input: {
      delegationId: string;
      parentRunId: string;
      sessionPlan?: import('@keeco/contracts').SessionPlanSubmission;
      catalogTarget?: SessionCatalogTarget;
      kind?: DelegationKind;
      taskPrompt: string;
      resultSchema: DelegationResultSchema;
      contextInputs?: Record<string, unknown>;
      /** Authority the child should run under; null/omitted inherits the
       * delegating actor's ceiling. Anything WIDER is refused. */
      childAuthorityCeiling?: unknown;
      resourceKeys?: readonly string[];
      waitFor?: readonly string[];
      recoveryCapability?: DelegationRecoveryCapability;
      maxChildRuns?: number;
      /** G1 fan-out: bind this child to the named agent. Only a RECORDED
       *  user selection authorizes it — the execution port refuses an
       *  agentId the delegating actor's ceiling does not carry, so no lane
       *  (and no agent actor) ever picks an agent on its own. Per-agent
       *  execution options ride this child's own binding. */
      agent?: {
        agentId: string;
        installationId?: string;
        installationRevisionId?: string;
        executionOptions?: SessionExecutionOptions;
      };
      /** W5-N2: `cloud:<tenantId>` / `device:<id>` ⇒ execute on that peer.
       *  Absent = the local child-run path (byte-identical behaviour). */
      targetScope?: string;
      /** Remote-only: the sealed hard deadline. REQUIRED with a
       *  targetScope — the initiator refuses to invent one. */
      targetDeadlineMs?: number;
      /** Remote-only: the funded budget reservation reference. */
      budgetReference?: string | null;
      /** Remote-only: the materials envelope staged with the order (05a). */
      materials?: unknown;
    }
  ): Promise<DelegateResult> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) {
      return { outcome: 'refused', code: 'session_not_found', message: '会话不存在。' };
    }
    if (session.lifecycle !== 'open') {
      return { outcome: 'refused', code: 'session_not_writable', message: '会话不可写入。' };
    }
    const memberships = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role || !roleAllows(role, 'input.submit')) {
      return {
        outcome: 'refused',
        code: 'permission_denied',
        message: '无委托权限。'
      };
    }
    const kind = input.kind ?? 'task';
    if (
      input.catalogTarget &&
      (kind !== 'task' ||
        input.targetScope !== undefined ||
        input.agent ||
        input.resourceKeys?.length ||
        input.waitFor?.length ||
        Object.keys(input.contextInputs ?? {}).length)
    )
      return {
        outcome: 'refused',
        code: 'invalid_request',
        message: '目录咨询只接收本次明确提供的任务内容，并在当前宿主执行。'
      };
    if (kind === 'code' && !input.recoveryCapability) {
      return {
        outcome: 'refused',
        code: 'invalid_request',
        message: '代码委托必须声明恢复能力（replay_safe 或 unknown_writes）。'
      };
    }
    let childCeiling = input.childAuthorityCeiling ?? actor.authorityCeiling ?? null;
    if (
      childCeiling !== null &&
      JSON.stringify(childCeiling) !== JSON.stringify(actor.authorityCeiling ?? null)
    ) {
      return {
        outcome: 'refused',
        code: 'permission_escalation',
        message: '子任务权限不能超过委托者权限。'
      };
    }
    // A held queue still lets the task the user sent now delegate.
    if (session.dispatchPaused && !(await this.released(scope, sessionId, input.parentRunId)))
      return {
        outcome: 'refused',
        code: 'session_not_writable',
        message: '会话已停止，继续后才能委托任务。'
      };
    if (JSON.stringify(input.contextInputs ?? {}).length > 60_000)
      return { outcome: 'refused', code: 'invalid_request', message: '子任务输入超过上下文上限。' };
    const visiting = new Set<string>([input.delegationId]);
    const checked = new Set<string>();
    const validDependency = async (id: string): Promise<boolean> => {
      if (visiting.has(id)) return false;
      if (checked.has(id)) return true;
      const dependency = await this.delegations.getDelegation(scope, sessionId, id);
      if (!dependency) return false;
      visiting.add(id);
      for (const next of dependency.waitFor) if (!(await validDependency(next))) return false;
      visiting.delete(id);
      checked.add(id);
      return true;
    };
    for (const id of input.waitFor ?? [])
      if (!(await validDependency(id)))
        return {
          outcome: 'refused',
          code: 'invalid_request',
          message: '等待的委托不存在或依赖成环。'
        };
    // A child inherits the parent's admitted publication, never fresh workspace
    // defaults. Its principal must be the same current delegating principal.
    // G1: a fan-out child instead resolves its OWN agent binding here — the
    // recorded selection entry is the authority, and the narrowing below
    // happens only AFTER the no-widening equality check above.
    const parent = await this.execution.preflight({
      idempotencyKey: `delegation-preflight:${input.delegationId}`,
      prompt: input.taskPrompt,
      actor,
      plugins: [],
      sessionId,
      parentRunId: input.parentRunId,
      ...(input.catalogTarget ? { catalogTarget: input.catalogTarget } : {}),
      ...(input.agent ? { agentId: input.agent.agentId } : {}),
      ...(input.agent?.installationId ? { agentInstallationId: input.agent.installationId } : {}),
      ...(input.agent?.installationRevisionId
        ? { agentInstallationRevisionId: input.agent.installationRevisionId }
        : {}),
      ...(input.agent?.executionOptions ? { executionOptions: input.agent.executionOptions } : {})
    });
    if (!parent.ok)
      return { outcome: 'refused', code: 'permission_denied', message: parent.reason };
    const inherited = {
      ...(childCeiling && typeof childCeiling === 'object' ? childCeiling : {})
    } as Record<string, unknown>;
    // A plan belongs to one dispatch and is never inherited by another child.
    delete inherited.sessionPlan;
    childCeiling = {
      ...inherited,
      ...(input.sessionPlan ? { sessionPlan: input.sessionPlan } : {}),
      ...(parent.executionBinding ? { executionBinding: parent.executionBinding } : {}),
      ...(parent.executionOptions ? { executionOptions: parent.executionOptions } : {}),
      ...(parent.historyFromInputSeq !== undefined
        ? { historyFromInputSeq: parent.historyFromInputSeq }
        : {}),
      // G1 narrowing — REPLACES the full selection with exactly this child's
      // recorded entry, and the per-agent options with the entry's own. Both
      // come from the durable input ceiling (a user's submission), so this
      // narrows authority; it never widens.
      ...(input.catalogTarget ? { catalogTarget: input.catalogTarget } : {}),
      ...(input.agent ? { agentSelection: [input.agent] } : {}),
      ...(input.agent?.executionOptions
        ? { executionOptions: { ...parent.executionOptions, ...input.agent.executionOptions } }
        : {})
    };

    // Depth ladder: a delegation whose parent run is ITSELF a child run sits
    // one level deeper; the cap keeps fan-out from recursing without bound.
    const parentDelegation = await this.delegations.delegationOfChildRun(
      scope,
      sessionId,
      input.parentRunId
    );
    const depth = (parentDelegation?.depth ?? 0) + 1;
    if (depth > this.limits.maxDepth) {
      return {
        outcome: 'refused',
        code: 'depth_exceeded',
        message: `委托深度超过上限 ${this.limits.maxDepth}。`
      };
    }
    const maxChildren = Math.min(
      input.maxChildRuns ?? this.limits.maxChildRuns,
      this.limits.maxChildRuns
    );
    const active = await this.delegations.countActiveByParent(scope, sessionId, input.parentRunId);
    if (
      active >= maxChildren &&
      !(await this.delegations.getDelegation(scope, sessionId, input.delegationId))
    ) {
      return {
        outcome: 'refused',
        code: 'max_children',
        message: `父运行子任务数达到上限 ${maxChildren}。`
      };
    }

    // W5-N2: every existing gate has passed — the remote branch starts here,
    // so the local path below stays byte-identical. The remote initiator
    // creates the SAME delegation row with its executionScope set and keeps
    // the order durable before any wire traffic.
    if (input.targetScope !== undefined) {
      if (!REMOTE_TARGET_SCOPE.test(input.targetScope))
        return {
          outcome: 'refused',
          code: 'invalid_request',
          message: `远程目标范围无效：${input.targetScope}（仅云或设备范围）。`
        };
      if (!this.remote)
        return {
          outcome: 'refused',
          code: 'invalid_request',
          message: '此宿主未组合远程委托通道。'
        };
      if (input.targetDeadlineMs === undefined)
        return {
          outcome: 'refused',
          code: 'invalid_request',
          message: '远程委托必须声明截止时间。'
        };
      // R22 at the new seam: the initiator refuses a non-canonical deadline by
      // THROWING (fail-fast, zero durable traces). A caller-supplied value is
      // caller input, so it surfaces as a refusal here rather than escaping as
      // an exception through a method whose contract is DelegateResult.
      try {
        canonicalEpochMs(input.targetDeadlineMs, 'input.targetDeadlineMs');
      } catch {
        return {
          outcome: 'refused',
          code: 'invalid_request',
          message: '远程委托截止时间必须是非负安全整数（纪元毫秒）。'
        };
      }
      // The remote order carries no agent selection: silently dropping one
      // would execute the child under a different binding than the caller
      // chose, so an agent-bound delegation never routes remotely.
      if (input.agent !== undefined)
        return {
          outcome: 'refused',
          code: 'invalid_request',
          message: '远程委托不支持在本端指定 Agent。'
        };
      const remoteOutcome = await this.remote.delegate(
        scope,
        sessionId,
        {
          maxChildren,
          delegationId: input.delegationId,
          parentRunId: input.parentRunId,
          kind,
          taskPrompt: input.taskPrompt,
          resultSchema: input.resultSchema,
          context: { taskPrompt: input.taskPrompt, inputs: input.contextInputs ?? {} },
          recoveryCapability: input.recoveryCapability ?? null,
          depth,
          resourceKeys: [...new Set(input.resourceKeys ?? [])],
          waitFor: [...new Set(input.waitFor ?? [])],
          createdByType: actor.type,
          createdById: actor.id,
          // The child executes under the TARGET's own binding; the local
          // preflight binding (provider publication, history floor) is this
          // host's fact and must not travel as the remote order's ceiling.
          authorityCeiling: input.childAuthorityCeiling ?? actor.authorityCeiling ?? null,
          now: this.now()
        },
        input.targetScope,
        {
          hardDeadline: input.targetDeadlineMs,
          // R16/R24: the order names a reservation by its DETERMINISTIC
          // identity (delegationReservationId over the tenant + order key),
          // derived here from durable facts — never supplied by the tool or
          // the model. A caller may pass an explicit reference, but its
          // absence is not "no budget": funding is a separate fact, and an
          // unfunded reference is the target's durable `budget_unprepared`
          // verdict, never a silently unbudgeted execution.
          budgetReference:
            input.budgetReference ??
            delegationReservationId(scope.tenantId, `delegation:${input.delegationId}`),
          ...(input.materials === undefined ? {} : { materials: input.materials })
        }
      );
      if (remoteOutcome.status === 'max_children')
        return {
          outcome: 'refused',
          code: 'max_children',
          message: '父运行累计子任务数已达上限。'
        };
      if (remoteOutcome.status === 'resource_conflict')
        return {
          outcome: 'refused',
          code: 'resource_conflict',
          message: `资源 ${remoteOutcome.resourceKey} 已被 ${remoteOutcome.heldBy} 持有。`,
          resourceKey: remoteOutcome.resourceKey,
          heldBy: remoteOutcome.heldBy
        };
      const remoteRecord = await this.delegations.getDelegation(
        scope,
        sessionId,
        input.delegationId
      );
      if (!remoteRecord)
        return { outcome: 'refused', code: 'invalid_request', message: '远程委托未落账。' };
      // Same deterministic fact as the local branch. dispatched and
      // pending_admission both created the row; a target verdict ALREADY
      // settled it (state/failure on the record) — the caller sees the
      // truth by reading it, never a fabricated success.
      await this.store.appendEvents(scope, sessionId, [
        {
          eventId: `delegation:${input.delegationId}:created`,
          type: 'delegation.created',
          source: {
            kind: 'delegation',
            id: input.delegationId,
            eventId: `delegation:${input.delegationId}:created`
          },
          actor: { type: actor.type, id: actor.id },
          payload: {
            delegationId: input.delegationId,
            parentRunId: input.parentRunId,
            kind,
            depth,
            resourceKeys: [...new Set(input.resourceKeys ?? [])]
          },
          occurredAt: this.now()
        }
      ]);
      return {
        outcome: 'created',
        delegation: (await this.delegations.getDelegation(scope, sessionId, input.delegationId))!,
        // The child run lives on the peer; its id is the target's fact and is
        // readable through the delegation receipt, never copied here.
        childRunId: null
      };
    }

    const created = await this.delegations.createDelegation(scope, sessionId, {
      maxChildren,
      delegationId: input.delegationId,
      parentRunId: input.parentRunId,
      kind,
      taskPrompt: input.taskPrompt,
      resultSchema: input.resultSchema,
      context: {
        taskPrompt: input.taskPrompt,
        inputs: input.contextInputs ?? {},
        participation: input.agent ? 'selection' : 'parent-run'
      },
      recoveryCapability: input.recoveryCapability ?? null,
      depth,
      resourceKeys: [...new Set(input.resourceKeys ?? [])],
      waitFor: [...new Set(input.waitFor ?? [])],
      createdByType: actor.type,
      createdById: actor.id,
      authorityCeiling: childCeiling,
      now: this.now()
    });
    if (created.outcome === 'replay') {
      const existing = await this.delegations.getDelegation(scope, sessionId, input.delegationId);
      return { outcome: 'replay', delegation: existing! };
    }
    if (created.outcome === 'max_children')
      return { outcome: 'refused', code: 'max_children', message: '父运行累计子任务数已达上限。' };
    if (created.outcome === 'resource_conflict') {
      // R10: conflicts serialize through refusal — the caller retries (or
      // waits); the holder's claim is never stolen.
      return {
        outcome: 'refused',
        code: 'resource_conflict',
        message: `资源 ${created.resourceKey} 已被 ${created.heldBy} 持有。`,
        resourceKey: created.resourceKey,
        heldBy: created.heldBy
      };
    }

    // Main history stays clean: delegation lifecycle is a FACT (no item), the
    // parent incorporates results itself.
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `delegation:${input.delegationId}:created`,
        type: 'delegation.created',
        source: {
          kind: 'delegation',
          id: input.delegationId,
          eventId: `delegation:${input.delegationId}:created`
        },
        actor: { type: actor.type, id: actor.id },
        payload: {
          delegationId: input.delegationId,
          parentRunId: input.parentRunId,
          kind,
          depth,
          resourceKeys: [...new Set(input.resourceKeys ?? [])]
        },
        occurredAt: this.now()
      }
    ]);

    const delegation = await this.delegations.getDelegation(scope, sessionId, input.delegationId);
    const childRunId = delegation ? await this.dispatchIfReady(scope, sessionId, delegation) : null;
    return {
      outcome: 'created',
      delegation: (await this.delegations.getDelegation(scope, sessionId, input.delegationId))!,
      childRunId
    };
  }

  // ---- G1 multi-agent fan-out ------------------------------------------------------------

  /**
   * For every input whose RECORDED authority ceiling carries a multi-agent
   * selection, create one delegation child per selected agent under that
   * input's mainline run. Deterministic delegation ids
   * (`agent:{inputId}:{agentId}`) make inline delivery, advance-pass
   * convergence and crash replay converge onto the SAME children — never
   * duplicates. A typed per-agent refusal (e.g. the publication vanished
   * between accept and fan-out) becomes durable evidence
   * (`delegation.agent_refused`), never a swallowed fact. One agent's
   * failure never blocks its siblings.
   */
  async fanoutAgentSelections(
    scope: SessionTenantScope,
    sessionId: string,
    hint?: { inputId?: string; mainlineRunId?: string }
  ): Promise<void> {
    if (!this.admission) return; // fan-out not composed in this process
    const session = await this.store.getSession(scope, sessionId);
    if (!session || session.lifecycle !== 'open') return;
    const fullScope = { ...scope, workspaceId: session.workspaceId };
    const refused = new Set<string>();
    for (let afterSeq = -1; ;) {
      const page = await this.store.listEvents(scope, sessionId, { afterSeq, limit: 1000 });
      for (const event of page.events) {
        const payload = event.payload as { delegationId?: string };
        if (event.type === 'delegation.agent_refused' && payload.delegationId)
          refused.add(payload.delegationId);
      }
      if (page.events.length < 1000) break;
      afterSeq = page.events[page.events.length - 1]!.seq;
    }
    const candidates: SessionInputRecord[] = [];
    if (hint?.inputId) {
      const record = await this.admission.getInput(scope, sessionId, hint.inputId);
      if (record) candidates.push(record);
    } else {
      let afterSeq = 0;
      for (;;) {
        const page = await this.admission.listInputs(scope, sessionId, {
          afterSeq,
          limit: 1000,
          withAuthorityCeiling: true
        });
        candidates.push(...page);
        if (page.length < 1000) break;
        afterSeq = page[page.length - 1]!.inputSeq;
      }
    }
    for (const record of candidates) {
      const selection = (
        record.authorityCeiling as {
          agentSelection?: {
            agentId: string;
            installationId?: string;
            installationRevisionId?: string;
          }[];
        } | null
      )?.agentSelection;
      if (!selection?.length) continue;
      // Inline delivery runs before the input's claim evidence is written,
      // so the hint names the just-submitted mainline; convergence passes
      // read the durable claim instead. No mainline yet ⇒ wait for the scan.
      const parentRunId =
        hint?.inputId === record.id && hint.mainlineRunId
          ? hint.mainlineRunId
          : ((record.claim as { claimedByRun?: string } | null)?.claimedByRun ?? null);
      if (!parentRunId) continue;
      const actor: SessionActorRef = {
        type: record.actorType,
        id: record.actorId,
        authorityCeiling: record.authorityCeiling
      };
      for (const entry of selection) {
        const delegationId = `agent:${record.id}:${entry.agentId}`;
        if (refused.has(delegationId)) continue;
        if (await this.delegations.getDelegation(scope, sessionId, delegationId)) continue;
        try {
          const result = await this.delegate(fullScope, actor, sessionId, {
            delegationId,
            parentRunId,
            taskPrompt: promptOfRecord(record),
            resultSchema: { type: 'string' },
            agent: entry
          });
          if (result.outcome === 'refused') {
            await this.store.appendEvents(scope, sessionId, [
              {
                eventId: `delegation:${delegationId}:agent-refused`,
                type: 'delegation.agent_refused',
                source: {
                  kind: 'delegation',
                  id: delegationId,
                  eventId: `delegation:${delegationId}:agent-refused`
                },
                actor: { type: actor.type, id: actor.id },
                payload: {
                  delegationId,
                  terminal: true,
                  inputId: record.id,
                  agentId: entry.agentId,
                  code: result.code,
                  message: result.message
                },
                occurredAt: this.now()
              }
            ]);
          }
        } catch {
          // Deterministic id ⇒ the next convergence pass retries this agent.
        }
      }
    }
  }

  /**
   * Settle a child with its result. The schema check is the acceptance gate:
   * exit 0 with an off-contract result settles as `result_schema_invalid`
   * (W04). Settlement releases resource claims and dispatches any
   * delegations whose join this completes.
   */
  async settleChild(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    delegationId: string,
    settlement:
      | { status: 'succeeded'; output: unknown }
      | { status: 'failed'; failure: { code: string; message: string } }
      | { status: 'canceled' }
  ): Promise<SettleChildResult> {
    const record = await this.delegations.getDelegation(scope, sessionId, delegationId);
    if (!record) return { outcome: 'not_found', message: '委托不存在。' };
    if (actor.type !== 'service' && actor.id !== record.createdById) {
      return { outcome: 'forbidden', message: '只有委托创建方或运行时可以结算子任务。' };
    }
    if (TERMINAL_DELEGATION_STATES.has(record.state)) {
      return { outcome: 'already_terminal', message: `委托已处于终态 ${record.state}。` };
    }

    let payload: DelegationSettlement;
    if (settlement.status === 'succeeded') {
      const check = validateDelegationResult(record.resultSchema, settlement.output);
      payload = {
        status: 'settled',
        result: settlement.output,
        resultDigest: digestOf(settlement.output),
        resultValid: check.ok,
        outputLength: lengthOf(settlement.output)
      };
      if (!check.ok) {
        payload = {
          status: 'failed',
          failure: {
            code: 'result_schema_invalid',
            message: `${check.path}: ${check.message}`
          }
        };
      }
    } else if (settlement.status === 'failed') {
      payload = { status: 'failed', failure: settlement.failure };
    } else {
      payload = { status: 'canceled', failure: { code: 'canceled', message: '子任务已取消。' } };
    }

    const settled = await this.delegations.settleDelegation(
      scope,
      sessionId,
      delegationId,
      payload,
      this.now()
    );
    if (!settled) return { outcome: 'already_terminal', message: '委托已处于终态。' };
    this.settlementListeners
      .get(JSON.stringify([scope.tenantId, sessionId, delegationId]))
      ?.forEach((wake) => wake());
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `delegation:${delegationId}:settled`,
        type: 'delegation.settled',
        source: {
          kind: 'delegation',
          id: delegationId,
          eventId: `delegation:${delegationId}:settled`
        },
        actor: { type: actor.type, id: actor.id },
        payload:
          payload.status === 'settled'
            ? {
                delegationId,
                status: 'settled',
                resultValid: payload.resultValid,
                outputLength: payload.outputLength
              }
            : { delegationId, status: payload.status, failure: payload.failure },
        occurredAt: this.now()
      }
    ]);
    await this.dispatchJoinUnblocked(scope, sessionId);
    return { outcome: 'settled', delegation: settled };
  }

  // ---- Questions -------------------------------------------------------------------

  /**
   * Ask a durable session question. Blocking scope:
   * - 'none': independent work continues; the answer is recorded fact.
   * - 'dependencies': the listed delegations wait (state waiting_question).
   * - 'run': the asking run's continuation is gated on the answer — the
   *   question row + events are durable, so the gate survives the run.
   * There is NO deadline field: a question never times out into an approval.
   */
  async ask(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    input: {
      questionId?: string;
      sourceKey?: string;
      responseMode?: 'continue' | 'respond';
      question: string;
      options?: readonly SessionQuestionOption[];
      blocking?: QuestionBlocking;
      askedByRun?: string;
      waitingDelegationIds?: readonly string[];
    }
  ): Promise<AskResult> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) throw new SessionError('session_not_found', '会话不存在。');
    const members = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(members, actor.type, actor.id);
    if (!role || !roleAllows(role, 'input.submit') || session.lifecycle !== 'open')
      throw new SessionError('question_authorization_required', '无权向该会话提出问题。');
    const existingQuestion = input.sourceKey
      ? (await this.delegations.listQuestions(scope, sessionId)).find(
          (q) => q.sourceKey === input.sourceKey
        )
      : input.questionId
        ? await this.delegations.getQuestion(scope, sessionId, input.questionId)
        : null;
    const questionId = existingQuestion?.questionId ?? input.questionId ?? newEntityId();
    const responseMode = input.responseMode ?? 'continue';
    let askedByRun = input.askedByRun ?? existingQuestion?.askedByRun ?? undefined;
    // Old callers omitted the run id. Recover it only from trusted session/
    // delegation lineage and verify the subject; never from the answerer.
    if (!askedByRun && this.execution.runStatus) {
      const candidates = new Set<string>();
      for (const id of input.waitingDelegationIds ?? []) {
        const delegation = await this.delegations.getDelegation(scope, sessionId, id);
        if (delegation) candidates.add(delegation.parentRunId);
      }
      if (!candidates.size && session.mainRunId) candidates.add(session.mainRunId);
      if (candidates.size > 1)
        throw new SessionError(
          'question_authorization_required',
          '问题关联多个来源任务，需要明确来源运行。'
        );
      for (const candidate of candidates) {
        const source = await this.execution.runStatus(scope.tenantId, candidate);
        if (source?.sessionId === sessionId && source.principalId === actor.id) {
          askedByRun = candidate;
          break;
        }
      }
    }
    const run = askedByRun ? await this.execution.runStatus?.(scope.tenantId, askedByRun) : null;
    if (
      input.askedByRun &&
      (!run ||
        run.sessionId !== sessionId ||
        run.principalId !== actor.id ||
        (run.status !== 'running' && !existingQuestion))
    )
      throw new SessionError('question_authorization_required', '问题来源运行未获授权。');
    // A held queue still lets the task the user sent now ask.
    if (session.dispatchPaused && !(await this.released(scope, sessionId, askedByRun)))
      throw new SessionError('question_authorization_required', '无权向该会话提出问题。');
    const sourceInputSeq = run?.sourceInputSeq ?? Math.max(1, session.nextInputSeq - 1);
    const blocking = input.blocking ?? 'none';
    const waiting = blocking === 'none' ? [] : [...new Set(input.waitingDelegationIds ?? [])];
    for (const id of waiting) {
      const target = await this.delegations.getDelegation(scope, sessionId, id);
      if (
        !target ||
        (role !== 'owner' &&
          (target.createdByType !== actor.type || target.createdById !== actor.id)) ||
        (input.askedByRun &&
          target.parentRunId !== input.askedByRun &&
          target.childRunId !== input.askedByRun)
      )
        throw new SessionError('question_authorization_required', '问题不能阻塞其他人的任务。');
    }
    const created = await this.delegations.createQuestion(scope, sessionId, {
      questionId,
      ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
      responseMode,
      question: input.question,
      options: input.options ? [...input.options] : null,
      blocking,
      askedByRun: askedByRun ?? null,
      sourceInputSeq,
      waitingDelegationIds: waiting,
      now: this.now()
    });
    if (
      created.record.question !== input.question ||
      JSON.stringify(created.record.options) !== JSON.stringify(input.options ?? null) ||
      created.record.blocking !== blocking ||
      (created.record.responseMode ?? 'continue') !== responseMode ||
      created.record.askedByRun !== (askedByRun ?? null) ||
      canonicalJson(created.record.waitingDelegationIds) !== canonicalJson(waiting)
    )
      throw new SessionError('question_identity_conflict', '同一问题凭据不能提交不同内容。');
    for (const delegationId of waiting) {
      const record = await this.delegations.getDelegation(scope, sessionId, delegationId);
      if (record && !TERMINAL_DELEGATION_STATES.has(record.state)) {
        await this.delegations.setDelegationState(
          scope,
          sessionId,
          delegationId,
          'waiting_question',
          this.now()
        );
      }
    }
    // A question IS timeline-visible (a notice item) — members see what is
    // being asked while independent work continues.
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `question:${created.record.questionId}:asked`,
        type: 'question.asked',
        source: {
          kind: 'question',
          id: created.record.questionId,
          eventId: `question:${created.record.questionId}:asked`
        },
        actor: { type: actor.type, id: actor.id },
        itemId: `question:${created.record.questionId}`,
        payload: {
          questionId: created.record.questionId,
          question: input.question,
          options: input.options ? [...input.options] : null,
          blocking,
          responseMode,
          askedByRun: created.record.askedByRun,
          sourceInputSeq: created.record.sourceInputSeq,
          stopEpoch: session.stopEpoch
        },
        occurredAt: this.now()
      }
    ]);
    return {
      outcome: created.outcome === 'duplicate' ? 'duplicate' : 'asked',
      question: created.record
    };
  }

  /**
   * Answer a question. The first valid answer BINDS: a later divergent answer
   * conflicts, an identical one replays (答案去重绑定原问题). A valid answer
   * unblocks waiting delegations and — unless followUp is disabled — mints a
   * REAL follow-up input through admission with the deterministic token
   * `answer:{sessionId}:{questionId}`, so the answer reaches the session even
   * when the run that asked has already ended.
   */
  async answer(
    scope: SessionTenantScope & { workspaceId: string },
    actor: SessionActorRef,
    sessionId: string,
    questionId: string,
    input: { answer: unknown; followUp?: boolean }
  ): Promise<AnswerResult> {
    return this.answerBatch(
      scope,
      actor,
      sessionId,
      [{ questionId, answer: input.answer }],
      input.followUp
    );
  }

  async answerBatch(
    scope: SessionTenantScope & { workspaceId: string },
    actor: SessionActorRef,
    sessionId: string,
    answers: readonly { questionId: string; answer: unknown }[],
    followUp = true
  ): Promise<AnswerResult> {
    if (
      !answers.length ||
      answers.length > 50 ||
      new Set(answers.map((a) => a.questionId)).size !== answers.length
    )
      return { outcome: 'invalid_answer', message: '请一次提交所有问题的回答，问题不能重复。' };
    const records: SessionQuestionRecord[] = [];
    const memberships = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role || !roleAllows(role, 'interaction.respond')) {
      return { outcome: 'permission_denied', message: '无回答权限。' };
    }
    const session = await this.store.getSession(scope, sessionId);
    const position = session ? readingPositionOf(session, memberships, actor.type, actor.id) : null;
    for (const { questionId, answer } of answers) {
      const question = await this.delegations.getQuestion(scope, sessionId, questionId);
      if (!question) return { outcome: 'not_found', message: '问题不存在。' };
      if (!position || !contentVisible(position, 'members', question.sourceInputSeq ?? null))
        return { outcome: 'permission_denied', message: '无权访问问题来源。' };
      if (!roleAllows(role, 'input.submit') && !questionOffersOption(question.options, answer))
        return { outcome: 'invalid_answer', message: '当前权限仅允许选择问题预设的选项。' };
      if (question.options !== null) {
        // Options are suggestions for members who may submit conversation input.
        // The composer also offers a free-text answer; reviewer-only members
        // remain restricted to the exact choices by the permission gate above
        // and the transactional store check.
        const valid = typeof answer === 'string' && answer.trim().length > 0;
        if (!valid) {
          return { outcome: 'invalid_answer', message: '请选择一个选项或输入补充回答。' };
        }
      }
      records.push(question);
    }
    const first = records[0]!;
    if (
      records.some(
        (q) =>
          q.askedByRun !== first.askedByRun ||
          q.sourceInputSeq !== first.sourceInputSeq ||
          (q.responseMode ?? 'continue') !== (first.responseMode ?? 'continue')
      ) ||
      (records.length > 1 && !first.askedByRun)
    )
      return { outcome: 'invalid_answer', message: '请分别提交不同请求的问题。' };
    const outcome = await this.delegations.answerQuestions(
      scope,
      sessionId,
      answers,
      { type: actor.type, id: actor.id },
      this.now(),
      followUp
    );
    if (outcome === 'not_found') return { outcome: 'not_found', message: '问题不存在。' };
    if (outcome === 'permission_denied')
      return { outcome: 'permission_denied', message: '回答权限已变化，请刷新后重试。' };
    if (outcome === 'answer_conflict') {
      return { outcome: 'answer_conflict', message: '该问题已绑定不同回答。' };
    }
    let followUpInputId: string | null = null;
    for (const { questionId } of answers) {
      const current = await this.delegations.getQuestion(scope, sessionId, questionId);
      if (current)
        followUpInputId = (await this.applyQuestionAnswer(scope, current)) ?? followUpInputId;
    }
    const answered = await this.delegations.getQuestion(scope, sessionId, first.questionId);
    return outcome === 'replay'
      ? { outcome: 'replay', question: answered! }
      : { outcome: 'answered', question: answered!, followUpInputId };
  }

  /** Resume only the consequences of the persisted first answer. The receipt
   * and deterministic admission token make concurrent recovery idempotent. */
  private async applyQuestionAnswer(
    scope: SessionTenantScope,
    question: SessionQuestionRecord
  ): Promise<string | null> {
    if (
      question.status !== 'answered' ||
      !question.answeredByType ||
      !question.answeredById ||
      !question.answeredAt
    )
      return question.followUpInputId;
    const sessionId = question.sessionId;
    const questionId = question.questionId;
    if (!question.answerEffectsPending) return question.followUpInputId;
    // Back off before attempting effects, including when a process dies here.
    await this.delegations.markQuestionEffects(
      scope,
      sessionId,
      questionId,
      false,
      new Date(this.now().getTime() + 30_000)
    );
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `question:${questionId}:answered`,
        type: 'question.answered',
        source: { kind: 'question', id: questionId, eventId: `question:${questionId}:answered` },
        actor: { type: question.answeredByType, id: question.answeredById },
        itemId: `question:${questionId}`,
        payload: {
          questionId,
          answer: question.answer,
          askedByRun: question.askedByRun,
          sourceInputSeq: question.sourceInputSeq,
          followUp: question.followUpRequested === true
        },
        occurredAt: question.answeredAt
      }
    ]);
    const session = await this.store.getSession(scope, sessionId);
    // A held queue drops an answer's continuation, unless the question belongs
    // to the task the user sent now.
    if (
      !session ||
      session.lifecycle !== 'open' ||
      (session.dispatchPaused && !(await this.questionReleased(scope, question)))
    ) {
      await this.delegations.markQuestionEffects(scope, sessionId, questionId, true, null);
      return question.followUpInputId;
    }
    const remainingQuestions = await this.delegations.listQuestions(scope, sessionId, {
      status: 'asked'
    });
    for (const delegationId of question.waitingDelegationIds) {
      const record = await this.delegations.getDelegation(scope, sessionId, delegationId);
      if (
        record?.state === 'waiting_question' &&
        !remainingQuestions.some((open) => open.waitingDelegationIds.includes(delegationId))
      )
        await this.delegations.setDelegationState(
          scope,
          sessionId,
          delegationId,
          'pending',
          this.now()
        );
    }
    await this.dispatchJoinUnblocked(scope, sessionId);
    const complete = async (followUpInputId: string | null) => {
      // A crash may leave the follow-up persisted before its queue release.
      // Retry the idempotent release for both new and recovered inputs before
      // clearing the recovery marker, including answers sharing one input.
      if (session.dispatchPaused && followUpInputId !== null)
        await this.sessions.releaseHeldInput(scope, sessionId, followUpInputId);
      if (question.followUpRequested !== true || followUpInputId !== null)
        await this.delegations.markQuestionEffects(scope, sessionId, questionId, true, null);
      return followUpInputId;
    };
    let followUpInputId = question.followUpInputId;
    if (question.followUpRequested === true && followUpInputId === null) {
      const sameGroup = (q: SessionQuestionRecord) =>
        question.askedByRun !== null &&
        q.askedByRun === question.askedByRun &&
        q.sourceInputSeq === question.sourceInputSeq &&
        (q.responseMode ?? 'continue') === (question.responseMode ?? 'continue');
      if (remainingQuestions.some(sameGroup)) return null;
      const group = (await this.delegations.listQuestions(scope, sessionId, { status: 'answered' }))
        .filter((q) => (q.questionId === questionId || sameGroup(q)) && q.followUpRequested)
        .sort(
          (a, b) =>
            b.answeredAt!.getTime() - a.answeredAt!.getTime() ||
            a.questionId.localeCompare(b.questionId)
        );
      const leader = group[0]!;
      const existingInput = group.find((q) => q.followUpInputId)?.followUpInputId;
      if (existingInput) {
        await this.delegations.setFollowUpInput(scope, sessionId, questionId, existingInput);
        return complete(existingInput);
      }
      if (this.now().getTime() - leader.answeredAt!.getTime() >= 5 * 60_000) {
        await this.refuseFollowUp(scope, sessionId, question, {
          reason: 'follow_up_deadline',
          message: '回答已记录，续行重试超过期限，可继续提交新输入。'
        });
        return null;
      }
      // P1-03: the follow-up continues the ORIGINAL task, so it must be
      // re-authorized by that task's sealed authority — never by the
      // answerer (a reviewer may legitimately answer while holding no
      // input.submit). The answerer's provenance rides the content below
      // and the question.answered event above, not the authority ceiling.
      const authorizer = await this.continuationAuthorizer(scope, leader);
      if (!authorizer) {
        await this.refuseFollowUp(scope, sessionId, question, {
          reason: 'continuation_authorization_unavailable',
          message: '原任务授权已失效，回答已记录，但无法以原任务身份续行。'
        });
        return null;
      }
      const submitted = await this.sessions.submit(
        { tenantId: scope.tenantId, workspaceId: session.workspaceId },
        {
          ...DELEGATION_ACTOR,
          authorityCeiling: {
            tenantId: scope.tenantId,
            continuationRunId: authorizer.runId,
            questionResponseMode: leader.responseMode ?? 'continue',
            onBehalfOf: { userId: authorizer.userId, source: 'automation' }
          }
        },
        {
          submissionToken: `answer:${sessionId}:${leader.questionId}`,
          sessionId,
          kind: 'advance',
          content: {
            text: [...group]
              .sort(
                (a, b) =>
                  a.createdAt.getTime() - b.createdAt.getTime() ||
                  a.questionId.localeCompare(b.questionId)
              )
              .map(
                (q) =>
                  `${q.question}\n回应：${typeof q.answer === 'string' ? q.answer : JSON.stringify(q.answer)}`
              )
              .join('\n\n'),
            questionId: leader.questionId,
            answer: leader.answer,
            answeredBy: { type: leader.answeredByType, id: leader.answeredById }
          }
        }
      );
      if (submitted.ok) {
        followUpInputId = submitted.inputId;
        for (const q of group)
          await this.delegations.setFollowUpInput(scope, sessionId, q.questionId, followUpInputId);
      } else if (submitted.code === 'model_admission_refused') {
        // Infra-level admission trouble is transient-capable: the effect
        // stays pending and the 30s recovery pass retries (unchanged).
      } else {
        // Every other code is durable (permission, conflict, session
        // state): retrying repeats the same refusal forever. Record the
        // honest terminal fact and stop — the answer itself stands above.
        await this.refuseFollowUp(scope, sessionId, question, {
          reason:
            this.now().getTime() - question.answeredAt.getTime() >= 300_000
              ? 'follow_up_deadline'
              : submitted.code,
          message:
            submitted.code === 'unknown_side_effect'
              ? submitted.message
              : `回答已记录，但后续输入提交被拒绝（${submitted.code}），已停止续行。`
        });
        return null;
      }
    }
    return complete(followUpInputId);
  }

  /**
   * P1-03: re-derive the human the follow-up may run as, from the ORIGINAL
   * task's sealed facts — the source input's recorded actor first, then the
   * waiting delegations' creators, then the asking run's sealed principal
   * (ask() itself proved that principal held input.submit when the question
   * was raised). Delegation-lane agent ids ARE their delegating user's id,
   * so an agent candidate resolves to that user; a service candidate only
   * ever resolves through its recorded onBehalfOf. Every candidate must
   * STILL hold a live membership with input.submit against the CURRENT
   * member set — revoked original authority stops the continuation honestly
   * instead of replaying a stale grant.
   */
  private async continuationAuthorizer(
    scope: SessionTenantScope,
    question: SessionQuestionRecord
  ): Promise<{ userId: string; runId: string } | null> {
    const sourceRuns = new Set<string>();
    if (question.askedByRun) sourceRuns.add(question.askedByRun);
    const candidates: { type: PrincipalType; id: string; ceiling: unknown }[] = [];
    if (this.admission && typeof question.sourceInputSeq === 'number') {
      let afterSeq = 0;
      for (;;) {
        const page = await this.admission.listInputs(scope, question.sessionId, {
          afterSeq,
          limit: 1000,
          withAuthorityCeiling: true
        });
        const record = page.find((entry) => entry.inputSeq === question.sourceInputSeq);
        if (record) {
          const claim = record.claim as { claimedByRun?: unknown } | null;
          if (!question.askedByRun && typeof claim?.claimedByRun === 'string')
            sourceRuns.add(claim.claimedByRun);
          candidates.push({
            type: record.actorType,
            id: record.actorId,
            ceiling: record.authorityCeiling
          });
          break;
        }
        if (page.length < 1000) break;
        afterSeq = page[page.length - 1]!.inputSeq;
      }
    }
    for (const delegationId of question.waitingDelegationIds) {
      const record = await this.delegations.getDelegation(scope, question.sessionId, delegationId);
      if (record) {
        if (!question.askedByRun) sourceRuns.add(record.parentRunId);
        candidates.push({
          type: record.createdByType,
          id: record.createdById,
          ceiling: record.authorityCeiling
        });
      }
    }
    // Older questions recover only from their original input/delegation
    // lineage. Ambiguous sources never fall back to the current mainline.
    if (sourceRuns.size !== 1) return null;
    const runId = [...sourceRuns][0]!;
    if (this.execution.runStatus) {
      const run = await this.execution.runStatus(scope.tenantId, runId);
      // The ledger principal is the sealed subject the run executes as —
      // a user subject maps to the human membership lane directly.
      if (run?.sessionId === question.sessionId && typeof run.principalId === 'string')
        candidates.push({ type: 'human', id: run.principalId, ceiling: null });
    }
    const members = await this.store.listMemberships(scope, question.sessionId);
    for (const candidate of candidates) {
      const ceiling = candidate.ceiling as { onBehalfOf?: { userId?: unknown } } | null;
      const represented: string[] = [];
      if (candidate.type === 'human') represented.push(candidate.id);
      else if (candidate.type === 'agent') {
        represented.push(candidate.id);
        if (typeof ceiling?.onBehalfOf?.userId === 'string')
          represented.push(ceiling.onBehalfOf.userId);
      } else if (typeof ceiling?.onBehalfOf?.userId === 'string') {
        represented.push(ceiling.onBehalfOf.userId);
      }
      for (const userId of represented) {
        const role = effectiveRole(members, 'human', userId);
        if (role && roleAllows(role, 'input.submit')) return { userId, runId };
      }
    }
    return null;
  }

  /** Terminal P1-03 evidence: the answer stands, the continuation does not. */
  private async refuseFollowUp(
    scope: SessionTenantScope,
    sessionId: string,
    question: SessionQuestionRecord,
    failure: { reason: string; message: string }
  ): Promise<boolean> {
    return this.delegations.refuseQuestionFollowUp(
      scope,
      sessionId,
      question.questionId,
      questionFollowUpRefusal(question, failure.reason, failure.message, this.now())
    );
  }

  /** Explicit human exit for an answer whose continuation remains pending. */
  async abandonFollowUp(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    questionId: string
  ): Promise<boolean> {
    const role = effectiveRole(
      await this.store.listMemberships(scope, sessionId),
      actor.type,
      actor.id
    );
    if (!role || !roleAllows(role, 'input.submit')) return false;
    const question = await this.delegations.getQuestion(scope, sessionId, questionId);
    if (
      !question ||
      question.status !== 'answered' ||
      !question.answerEffectsPending ||
      !question.followUpRequested ||
      question.followUpInputId !== null
    )
      return false;
    return this.refuseFollowUp(scope, sessionId, question, {
      reason: 'user_abandoned',
      message: '用户已放弃本次回答的续行。'
    });
  }

  async abandonDelegation(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    delegationId: string
  ): Promise<boolean> {
    const role = effectiveRole(
      await this.store.listMemberships(scope, sessionId),
      actor.type,
      actor.id
    );
    if (!role || !roleAllows(role, 'control.stop')) return false;
    const record = await this.delegations.getDelegation(scope, sessionId, delegationId);
    if (!record) return false;
    // A REMOTE row that is still `pending` has no other exit: the target may be
    // refusing our credential permanently, so `cancel()`'s R02 can never land
    // and the row would stay pending forever (the F-A stall beat only stops
    // re-sending; it is a notice, not a terminal). Abandoning is the explicit
    // HUMAN terminal: this node stops waiting, and no network call is made.
    // It never claims the target did not run — a receipt may have been lost —
    // so the outcome is recorded as unknown, not as a failure of the work.
    const remotePending = record.state === 'pending' && record.executionScope != null;
    if (!remotePending && !['awaiting_resolution', 'waiting_question'].includes(record.state))
      return false;
    if (record.childRunId) await this.execution.cancelRun(scope.tenantId, record.childRunId);
    const settled = await this.delegations.settleDelegation(
      scope,
      sessionId,
      delegationId,
      remotePending
        ? {
            status: 'canceled',
            failure: {
              code: 'remote_outcome_unknown',
              message: '本端已停止等待；目标可能已执行，其结果不会自动回收。'
            }
          }
        : {
            status: 'canceled',
            failure: { code: 'user_abandoned', message: '用户放弃了等待中的委托。' }
          },
      this.now()
    );
    return settled !== null;
  }

  /** Called by the existing API/worker pump, independently of child scans:
   * a question without children must also recover after a lost HTTP response. */
  async recoverQuestionAnswers(
    limit: number,
    onError: (sessionId: string, error: unknown) => void = () => undefined
  ): Promise<number> {
    const targets = await this.delegations.scanPendingQuestionEffects(limit, this.now());
    for (const target of targets) {
      const scope = { tenantId: target.tenantId };
      try {
        const question = await this.delegations.getQuestion(
          scope,
          target.sessionId,
          target.questionId
        );
        if (question?.answerEffectsPending) await this.applyQuestionAnswer(scope, question);
      } catch (error) {
        onError(target.sessionId, error);
      }
    }
    return targets.length;
  }

  // ---- Recovery ----------------------------------------------------------------------

  /**
   * Converge dispatched delegations with the ledger after a crash. The ledger
   * is the only authority:
   * - no run row → the submit never committed → re-submit the SAME
   *   deterministic idempotency key (converges to one run; nothing executed);
   * - live run → the ledger holds it ('ledger_holds') — never steal;
   * - terminal run without a settlement → the settlement must come from run
   *   facts ('settlement_missing'); an unknown_writes CODE delegation instead
   *   moves to 'awaiting_resolution' on ANY terminal state — succeeded
   *   included, since a succeeded program's external writes are equally
   *   unknown — so programs with unknown external writes are never blindly
   *   replayed NOR auto-settled from the run row alone.
   */
  async recoverPending(
    scope: SessionTenantScope & { workspaceId: string },
    sessionId: string,
    onFailure?: () => void
  ): Promise<readonly RecoveryOutcome[]> {
    const results: RecoveryOutcome[] = [];
    const delegations = await this.delegations.listDelegations(scope, sessionId);
    for (const record of delegations) {
      if (record.state !== 'dispatched' || record.childRunId === null) continue;
      try {
        if (!this.execution.runStatus) {
          results.push({ delegationId: record.id, outcome: 'run_status_unavailable' });
          continue;
        }
        const run = await this.execution.runStatus(scope.tenantId, record.childRunId);
        if (run === null) {
          const childRunId = await this.submitChild(scope, sessionId, record);
          if (childRunId) {
            results.push({ delegationId: record.id, outcome: 'resubmitted', childRunId });
          } else {
            results.push({ delegationId: record.id, outcome: 'run_status_unavailable' });
          }
          continue;
        }
        if (run.status === 'pending' || run.status === 'running' || run.status === 'canceling') {
          results.push({ delegationId: record.id, outcome: 'ledger_holds', status: run.status });
          continue;
        }
        if (
          record.kind === 'code' &&
          record.recoveryCapability === 'unknown_writes' &&
          record.state === 'dispatched'
        ) {
          await this.delegations.setDelegationState(
            scope,
            sessionId,
            record.id,
            'awaiting_resolution',
            this.now()
          );
          results.push({ delegationId: record.id, outcome: 'awaiting_resolution' });
          continue;
        }
        if (
          run.sessionId !== sessionId ||
          !['succeeded', 'failed', 'canceled'].includes(run.status) ||
          (run.status === 'succeeded' && run.output === undefined)
        ) {
          results.push({
            delegationId: record.id,
            outcome: 'settlement_missing',
            status: run.status
          });
          continue;
        }
        let output = run.output;
        if (typeof output === 'string' && record.resultSchema.type !== 'string') {
          try {
            output = JSON.parse(output);
          } catch {
            /* settleChild records the actual contract failure. */
          }
        }
        const settlement = await this.settleChild(
          scope,
          DELEGATION_ACTOR,
          sessionId,
          record.id,
          run.status === 'succeeded'
            ? { status: 'succeeded', output }
            : run.status === 'canceled'
              ? { status: 'canceled' }
              : {
                  status: 'failed',
                  failure: run.failure ?? { code: 'child_failed', message: '子任务失败。' }
                }
        );
        if (settlement.outcome === 'settled') {
          results.push({
            delegationId: record.id,
            outcome: 'settled',
            status:
              settlement.delegation.state === 'settled' ? 'succeeded' : settlement.delegation.state
          });
        } else if (settlement.outcome !== 'already_terminal') {
          results.push({
            delegationId: record.id,
            outcome: 'settlement_missing',
            status: run.status
          });
        }
      } catch (error) {
        if (!onFailure) throw error;
        onFailure();
        results.push({ delegationId: record.id, outcome: 'recovery_failed' });
      }
    }
    return results;
  }

  /**
   * US11 pump entry: re-drive every pending delegation whose join (waitFor)
   * has since been satisfied — the crash window between a sibling settling
   * and its dispatchJoinUnblocked wake otherwise strands the pending row
   * forever. Idempotent: submitChild's deterministic `delegation:{id}` key
   * converges a double dispatch onto one child run.
   */
  async dispatchPending(
    scope: SessionTenantScope,
    sessionId: string,
    onFailure?: () => void
  ): Promise<void> {
    await this.dispatchJoinUnblocked(scope, sessionId, onFailure);
  }

  /**
   * Member-facing question list (US11 HTTP surface). The same projection the
   * timeline folds (`question:{id}` notice items) reads these rows; viewers
   * included — a question the session asked is visible history, answering is
   * separately gated.
   */
  async listQuestions(
    scope: SessionTenantScope,
    actor: SessionActorRef,
    sessionId: string,
    filter?: { status?: 'asked' | 'answered' }
  ): Promise<SessionQuestionRecord[] | null> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) return null;
    const memberships = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    if (!role || !roleAllows(role, 'session.read')) return null;
    const position = readingPositionOf(session, memberships, actor.type, actor.id);
    if (!position) return [];
    return (await this.delegations.listQuestions(scope, sessionId, filter)).filter((question) =>
      contentVisible(position, 'members', question.sourceInputSeq ?? null)
    );
  }

  // ---- Internals ------------------------------------------------------------------------------

  /** Stopping a Session holds its queue. Only the task the user then sent now
   * runs, together with what continues it; every other Run waits. */
  private async released(
    scope: SessionTenantScope,
    sessionId: string,
    runId: string | undefined
  ): Promise<boolean> {
    const check = this.execution.releasedFromHeldQueue;
    if (!runId || !check) return false;
    return check.call(this.execution, scope.tenantId, sessionId, runId);
  }

  /** A question is released with the Run that asked, or with a task whose
   * delegations it holds. */
  private async questionReleased(
    scope: SessionTenantScope,
    question: SessionQuestionRecord
  ): Promise<boolean> {
    if (await this.released(scope, question.sessionId, question.askedByRun ?? undefined))
      return true;
    for (const delegationId of question.waitingDelegationIds) {
      const record = await this.delegations.getDelegation(scope, question.sessionId, delegationId);
      if (record && (await this.released(scope, question.sessionId, record.parentRunId)))
        return true;
    }
    return false;
  }

  /** Dispatch when the join (waitFor) is satisfied; returns the child run id. */
  private async dispatchIfReady(
    scope: SessionTenantScope,
    sessionId: string,
    record: SessionDelegationRecord
  ): Promise<string | null> {
    if (TERMINAL_DELEGATION_STATES.has(record.state) || record.state === 'waiting_question') {
      return record.childRunId;
    }
    if (
      (await this.delegations.listQuestions(scope, sessionId, { status: 'asked' })).some(
        (question) => question.waitingDelegationIds.includes(record.id)
      )
    )
      return null;
    if (record.waitFor.length > 0) {
      const all = await this.delegations.listDelegations(scope, sessionId);
      const byId = new Map(all.map((row) => [row.id, row]));
      const unresolved = record.waitFor.filter((id) => {
        const target = byId.get(id);
        return !target || !TERMINAL_DELEGATION_STATES.has(target.state);
      });
      if (unresolved.length > 0) return null; // join not satisfied — stay pending
    }
    return this.submitChild(scope, sessionId, record);
  }

  private async submitChild(
    scope: SessionTenantScope,
    sessionId: string,
    record: SessionDelegationRecord
  ): Promise<string | null> {
    const actor: SessionActorRef = {
      type: 'agent',
      id: record.createdById,
      authorityCeiling: (record.authorityCeiling as SessionActorRef['authorityCeiling']) ?? null
    };
    // Revalidate the same parent's sealed publication and current Session
    // grant on every dispatch/recovery. Never resolve workspace defaults for
    // a child; only its declared task inputs cross the delegation boundary.
    // G1: an agent fan-out child re-binds the SAME agent the user recorded —
    // the narrowed selection in this durable ceiling is the only agent it
    // can ever resolve (the port refuses anything else).
    const agentSelection = (
      record.authorityCeiling as {
        agentSelection?: {
          agentId: string;
          installationId?: string;
          installationRevisionId?: string;
        }[];
      } | null
    )?.agentSelection;
    const agentId = agentSelection?.length === 1 ? agentSelection[0]!.agentId : undefined;
    const agentInstallationId =
      agentSelection?.length === 1 ? agentSelection[0]!.installationId : undefined;
    const agentInstallationRevisionId =
      agentSelection?.length === 1 ? agentSelection[0]!.installationRevisionId : undefined;
    const catalogTarget = (
      record.authorityCeiling as { catalogTarget?: SessionCatalogTarget } | null
    )?.catalogTarget;
    {
      const preflight = await this.execution.preflight({
        idempotencyKey: `delegation-preflight:${record.id}`,
        prompt: record.taskPrompt,
        actor,
        plugins: [],
        sessionId,
        parentRunId: record.parentRunId,
        ...(catalogTarget ? { catalogTarget } : {}),
        ...(agentId ? { agentId } : {}),
        ...(agentInstallationId ? { agentInstallationId } : {}),
        ...(agentInstallationRevisionId ? { agentInstallationRevisionId } : {})
      });
      if (!preflight.ok) {
        await this.settleChildFailed(scope, sessionId, record.id, {
          code: 'submit_refused',
          message: preflight.reason
        });
        return null;
      }
      actor.authorityCeiling = {
        ...((actor.authorityCeiling as Record<string, unknown> | null) ?? {}),
        executionBinding: preflight.executionBinding,
        ...(preflight.executionOptions ? { executionOptions: preflight.executionOptions } : {}),
        ...(preflight.historyFromInputSeq !== undefined
          ? { historyFromInputSeq: preflight.historyFromInputSeq }
          : {})
      };
    }
    const session = await this.store.getSession(scope, sessionId);
    // A held queue holds this child too, unless it continues the task the user sent now.
    if (
      !session ||
      (session.dispatchPaused && !(await this.released(scope, sessionId, record.parentRunId)))
    )
      return null;
    const submitted = await this.execution.submitRun({
      idempotencyKey: `delegation:${record.id}`,
      sessionId,
      inputId: record.id,
      prompt: record.taskPrompt,
      actor,
      kind: 'advance',
      runRole: 'child',
      parentRunId: record.parentRunId,
      ...((record.authorityCeiling as { sessionPlan?: unknown } | null)?.sessionPlan
        ? {
            sessionPlan: (
              record.authorityCeiling as {
                sessionPlan: import('@keeco/contracts').SessionPlanSubmission;
              }
            ).sessionPlan
          }
        : {}),
      contextInputs: record.context.inputs,
      stopEpoch: session.stopEpoch
    });
    if (submitted.outcome === 'refused') {
      await this.settleChildFailed(scope, sessionId, record.id, {
        code: 'submit_refused',
        message: submitted.reason
      });
      return null;
    }
    if (submitted.outcome === 'deferred') {
      // Honest deferral: the delivery seam owns the run; the delegation stays
      // pending and the fact is recorded (never a fake childRunId).
      await this.store.appendEvents(scope, sessionId, [
        {
          eventId: `delegation:${record.id}:deferred`,
          type: 'delegation.deferred',
          source: {
            kind: 'delegation',
            id: record.id,
            eventId: `delegation:${record.id}:deferred`
          },
          actor: { type: 'service', id: 'delegation' },
          payload: { delegationId: record.id, reason: submitted.reason },
          occurredAt: this.now()
        }
      ]);
      return null;
    }
    const attached = await this.delegations.attachChildRun(
      scope,
      sessionId,
      record.id,
      submitted.runId,
      this.now()
    );
    if (attached === 'not_found') return null;
    if (!submitted.sessionBound)
      await this.store.bindRun(
        scope,
        {
          sessionId,
          runId: submitted.runId,
          runRole: 'child',
          parentRunId: record.parentRunId,
          stopEpoch: null
        },
        this.now()
      );
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `delegation:${record.id}:dispatched`,
        type: 'delegation.dispatched',
        source: {
          kind: 'delegation',
          id: record.id,
          eventId: `delegation:${record.id}:dispatched`
        },
        actor: { type: 'service', id: 'delegation' },
        payload: { delegationId: record.id, childRunId: submitted.runId },
        occurredAt: this.now()
      }
    ]);
    return submitted.runId;
  }

  /** Terminal failed settlement for one child that could not be submitted. */
  private async settleChildFailed(
    scope: SessionTenantScope,
    sessionId: string,
    delegationId: string,
    failure: { code: string; message: string }
  ): Promise<void> {
    await this.delegations.settleDelegation(
      scope,
      sessionId,
      delegationId,
      { status: 'failed', failure },
      this.now()
    );
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId: `delegation:${delegationId}:settled`,
        type: 'delegation.settled',
        source: {
          kind: 'delegation',
          id: delegationId,
          eventId: `delegation:${delegationId}:settled`
        },
        actor: { type: 'service', id: 'delegation' },
        payload: { delegationId, status: 'failed', failure },
        occurredAt: this.now()
      }
    ]);
  }

  /** After a settlement/answer, dispatch every pending delegation whose join completed. */
  private async dispatchJoinUnblocked(
    scope: SessionTenantScope,
    sessionId: string,
    onFailure?: () => void
  ): Promise<void> {
    const all = await this.delegations.listDelegations(scope, sessionId);
    for (const record of all) {
      if (record.state !== 'pending') continue;
      try {
        await this.dispatchIfReady(scope, sessionId, record);
      } catch (error) {
        if (!onFailure) throw error;
        onFailure();
      }
    }
  }
}

// ---- Pure helpers ---------------------------------------------------------------------------

function digestOf(value: unknown): string {
  return `sha256:${requireDefaultSessionsHash().sha256Hex(JSON.stringify(value) ?? 'null')}`;
}

function lengthOf(value: unknown): number {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text === undefined ? 0 : text.length;
}
