/** Typed, versioned decisions. Providers choose; only the caller executes. */
import { decisionRequestDigest } from './decision-protocol.js';
export { decisionRequestDigest } from './decision-protocol.js';
import { Context, Service, type Plugin } from '@keeco/cordis';
import type { DecisionSupervisor } from '@keeco/contracts';
import { newEntityId, isEntityId } from '@keeco/ids';
import type { Session, SessionEvent, ProjectionDefinition } from './session.js';
import { deepEqualJson, deepFreeze, snapshotJsonValue, type JsonValue } from './values.js';
import {
  assertDecisionQuestions,
  assertDecisionValues,
  type DecisionQuestions,
  type DecisionValues
} from './decision-questions.js';

export type DecisionProviderKind = 'rule' | 'human' | 'learned' | 'llm' | 'specialized';

/** Protocol keys, not entity IDs. Definitions are owned by trusted host plugins. */
export interface DecisionPoint {
  readonly id: string;
  readonly version: string;
  readonly choices: readonly string[];
  validateState(state: JsonValue): void;
  questionnaire?: {
    questions(input: Pick<DecisionRequest, 'state' | 'candidates'>): DecisionQuestions;
    suggest(
      answers: DecisionValues,
      input: Pick<DecisionRequest, 'state' | 'candidates'>
    ): readonly string[];
  };
}

export interface DecisionPolicy {
  readonly version: string;
  readonly provider: { readonly id: string; readonly version: string };
  readonly mode: 'enforce' | 'shadow';
  readonly timeoutMs: number;
}

export interface DecisionBinding {
  readonly point: {
    readonly id: string;
    readonly version: string;
    readonly choices: readonly string[];
  };
  readonly policy: DecisionPolicy;
}

export interface DecisionRequest {
  readonly point: string;
  readonly modelBinding?: string;
  readonly questions?: DecisionQuestions;
  /** Stable host-owned boundary within the session, including attempt/revision. */
  readonly occurrence: string;
  readonly turn: number;
  readonly step: number;
  readonly state: JsonValue;
  readonly candidates: readonly string[];
}

/** Preserve measure semantics; never conflate an LLM self-report with calibration. */
export interface DecisionUncertainty {
  readonly kind: 'distribution' | 'provider-confidence' | 'self-reported';
  readonly value?: number;
  readonly probabilities?: Readonly<Record<string, number>>;
  readonly calibrationVersion?: string;
}

export type DecisionAnswer =
  | { readonly status: 'answered'; readonly answers: DecisionValues }
  | {
      readonly status: 'resolved';
      readonly choice: string;
      /** Concise explanation, separate from the evidence and selected action. */
      readonly rationale?: string;
      readonly uncertainty?: DecisionUncertainty;
      readonly respondent?: (
        | { readonly accountId: string; readonly ownerId?: never }
        | { readonly ownerId: string; readonly accountId?: never }
      ) & { readonly answeredAt: string };
    }
  | { readonly status: 'pending'; readonly reason: string; readonly expiresAt: string }
  | { readonly status: 'abstained'; readonly reason: string };

export type DecisionOutcome =
  | Exclude<DecisionAnswer, { status: 'answered' }>
  | {
      readonly status: 'answered';
      readonly answers: DecisionValues;
      readonly suggestions: readonly string[];
    }
  | { readonly status: 'failed' | 'cancelled' | 'expired'; readonly reason: string };

export interface DecisionProvider {
  readonly id: string;
  /** Immutable inference revision, including prompts/features/calibration where applicable. */
  readonly version: string;
  readonly kind: DecisionProviderKind;
  /** Extension metadata for learned models, LLMs and specialized protocols such as Jev. */
  readonly model?: {
    readonly revision: string;
    readonly protocol?: string;
    readonly featureSchemaVersion?: string;
    readonly calibrationVersion?: string;
  };
  evaluate(input: {
    readonly decisionId: string;
    /** Trusted session identity; adapters resolve ownership/authorization on the backend. */
    readonly sessionId: string;
    readonly request: DecisionRequest;
    readonly binding: DecisionBinding;
    readonly signal: AbortSignal;
  }): Promise<DecisionAnswer>;
}

/** A pending answer is durable and grants no authority to act. */
export interface HumanDecisionProvider extends DecisionProvider {
  readonly kind: 'human';
}
export interface LearnedDecisionProvider extends DecisionProvider {
  readonly kind: 'learned';
  readonly model: {
    readonly revision: string;
    readonly featureSchemaVersion: string;
    readonly calibrationVersion?: string;
  };
}
export interface LlmDecisionProvider extends DecisionProvider {
  readonly kind: 'llm';
  readonly model: { readonly revision: string; readonly protocol?: string };
}
/** Transport belongs to the governed model gateway, never a credential-bearing UI plugin. */
export interface JevDecisionProvider extends DecisionProvider {
  readonly kind: 'specialized';
  readonly model: {
    readonly revision: string;
    readonly protocol: 'typesafe.system-one' | 'novita.decision';
    readonly calibrationVersion?: string;
  };
}

/** Separate labels from model suggestions and actual action selection. */
export interface DecisionFeedback {
  readonly decisionId: string;
  readonly source: 'human-correction' | 'verification' | 'weak-label';
  readonly expectedChoice?: string;
  readonly outcome: 'succeeded' | 'failed' | 'unknown';
  readonly evidenceRefs: readonly string[];
}

export interface DecisionRecord {
  readonly id: string;
  readonly request: DecisionRequest;
  readonly binding: DecisionBinding;
  readonly digest: string;
  readonly requestedAt: string;
  readonly providerKind: DecisionProviderKind;
  readonly model?: DecisionProvider['model'];
  readonly outcome?: DecisionOutcome;
  /** This acknowledges a committed caller control fact, not an exactly-once external effect. */
  readonly applied?: { readonly choice: string; readonly evidenceSeq: number };
  readonly consumed?: { readonly selected: readonly string[]; readonly evidenceSeq: number };
}

export interface DecisionProjection {
  readonly bindings: readonly DecisionBinding[];
  readonly records: readonly DecisionRecord[];
}

declare module '@keeco/cordis' {
  interface Context {
    decision: DecisionService;
  }
}
declare module './session.js' {
  interface SessionEventMap {
    'decision/bound': { readonly bindings: readonly DecisionBinding[] };
    'decision/requested': DecisionRecord;
    'decision/resolved': { readonly id: string; readonly outcome: DecisionOutcome };
    'decision/consumed': {
      readonly id: string;
      readonly selected: readonly string[];
      readonly evidenceSeq: number;
    };
    'decision/settled': {
      readonly id: string;
      readonly turn: number;
      readonly outcome: 'completed' | 'continued' | 'error';
      readonly reason?: string;
    };
    'decision/applied': {
      readonly id: string;
      readonly choice: string;
      readonly evidenceSeq: number;
    };
  }
  interface SessionProjectionStateMap {
    decisions: DecisionProjection;
  }
}

function snapshot<T>(value: T): T {
  const result = snapshotJsonValue(value);
  if (result === undefined) throw new Error('decision_invalid_json');
  return deepFreeze(result) as T;
}

function nonempty(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512)
    throw new Error('decision_invalid_identifier');
}

function validateBinding(binding: DecisionBinding): void {
  nonempty(binding.point.id);
  nonempty(binding.point.version);
  if (
    !Array.isArray(binding.point.choices) ||
    binding.point.choices.length === 0 ||
    binding.point.choices.length > 100 ||
    new Set(binding.point.choices).size !== binding.point.choices.length
  )
    throw new Error('decision_invalid_choices');
  binding.point.choices.forEach(nonempty);
  nonempty(binding.policy.version);
  nonempty(binding.policy.provider.id);
  nonempty(binding.policy.provider.version);
  if (
    !['enforce', 'shadow'].includes(binding.policy.mode) ||
    !Number.isSafeInteger(binding.policy.timeoutMs) ||
    binding.policy.timeoutMs < 1 ||
    binding.policy.timeoutMs > 60_000
  )
    throw new Error('decision_invalid_policy');
}

function validateRequest(request: DecisionRequest, binding: DecisionBinding): void {
  nonempty(request.occurrence);
  if (request.modelBinding !== undefined) nonempty(request.modelBinding);
  if (request.questions !== undefined) assertDecisionQuestions(request.questions);
  if (
    request.point !== binding.point.id ||
    !Number.isSafeInteger(request.turn) ||
    request.turn < 0 ||
    !Number.isSafeInteger(request.step) ||
    request.step < 0 ||
    !Array.isArray(request.candidates) ||
    request.candidates.length === 0 ||
    new Set(request.candidates).size !== request.candidates.length ||
    request.candidates.some((choice) => !binding.point.choices.includes(choice))
  )
    throw new Error('decision_invalid_request');
}

function subset(selected: readonly string[], candidates: readonly string[]): boolean {
  return (
    Array.isArray(selected) &&
    new Set(selected).size === selected.length &&
    selected.every((key) => candidates.includes(key))
  );
}

function validateConsumption(
  record: DecisionRecord,
  consumption: NonNullable<DecisionRecord['consumed']>
): void {
  if (
    record.binding.policy.mode !== 'enforce' ||
    record.outcome?.status !== 'answered' ||
    !subset(consumption.selected, record.outcome.suggestions) ||
    !Number.isSafeInteger(consumption.evidenceSeq) ||
    consumption.evidenceSeq < 0
  )
    throw new Error('decision_invalid_consumption');
}

function validateOutcome(outcome: DecisionOutcome, record: DecisionRecord): void {
  if (!outcome || typeof outcome !== 'object') throw new Error('decision_invalid_outcome');
  if (outcome.status === 'answered') {
    if (!record.request.questions || !subset(outcome.suggestions, record.request.candidates))
      throw new Error('decision_invalid_suggestions');
    assertDecisionValues(record.request.questions, outcome.answers);
  } else if (outcome.status === 'resolved') {
    if (record.request.questions) throw new Error('decision_answer_mismatch');
    if (!record.request.candidates.includes(outcome.choice))
      throw new Error('decision_invalid_choice');
    if (
      outcome.respondent &&
      (record.providerKind !== 'human' ||
        Boolean(outcome.respondent.ownerId) === Boolean(outcome.respondent.accountId) ||
        !isEntityId(outcome.respondent.ownerId ?? outcome.respondent.accountId) ||
        !Number.isFinite(Date.parse(outcome.respondent.answeredAt)))
    )
      throw new Error('decision_invalid_respondent');
    const uncertainty = outcome.uncertainty;
    if (uncertainty) {
      if (
        record.providerKind === 'human' ||
        !['distribution', 'provider-confidence', 'self-reported'].includes(uncertainty.kind)
      )
        throw new Error('decision_invalid_uncertainty');
      const probability = (p: number) => Number.isFinite(p) && p >= 0 && p <= 1;
      if (uncertainty.value !== undefined && !probability(uncertainty.value))
        throw new Error('decision_invalid_probability');
      if (uncertainty.kind === 'distribution' && !uncertainty.probabilities)
        throw new Error('decision_distribution_required');
      if (uncertainty.probabilities) {
        const entries = Object.entries(uncertainty.probabilities);
        if (
          entries.length !== record.request.candidates.length ||
          entries.some(([key, p]) => !record.request.candidates.includes(key) || !probability(p)) ||
          Math.abs(entries.reduce((sum, [, p]) => sum + p, 0) - 1) > 0.000001
        )
          throw new Error('decision_invalid_distribution');
      }
    }
  } else if (['pending', 'abstained', 'failed', 'cancelled', 'expired'].includes(outcome.status)) {
    nonempty(outcome.reason);
    if (outcome.status === 'pending' && !Number.isFinite(Date.parse(outcome.expiresAt)))
      throw new Error('decision_invalid_expiry');
  } else throw new Error('decision_invalid_outcome');
}

function projectionSchema(value: unknown): DecisionProjection {
  const projection = value as DecisionProjection;
  if (!projection || !Array.isArray(projection.bindings) || !Array.isArray(projection.records))
    throw new Error('decision_invalid_projection');
  for (const binding of projection.bindings) validateBinding(binding);
  if (
    new Set(projection.bindings.map((binding) => binding.point.id)).size !==
    projection.bindings.length
  )
    throw new Error('decision_duplicate_binding');
  const ids = new Set<string>();
  const boundaries = new Set<string>();
  for (const record of projection.records) {
    nonempty(record.id);
    const boundary = JSON.stringify([record.request.point, record.request.occurrence]);
    if (ids.has(record.id) || boundaries.has(boundary))
      throw new Error('decision_duplicate_request');
    ids.add(record.id);
    boundaries.add(boundary);
    validateBinding(record.binding);
    validateRequest(record.request, record.binding);
    if (record.digest !== decisionRequestDigest(record.request, record.binding))
      throw new Error('decision_digest_mismatch');
    if (record.outcome) validateOutcome(record.outcome, record);
    if (record.consumed) validateConsumption(record, record.consumed);
    if (
      record.applied &&
      (record.outcome?.status !== 'resolved' ||
        record.applied.choice !== record.outcome.choice ||
        record.binding.policy.mode !== 'enforce' ||
        !Number.isSafeInteger(record.applied.evidenceSeq) ||
        record.applied.evidenceSeq < 0)
    )
      throw new Error('decision_invalid_application');
  }
  return projection;
}

export const decisionProjectionDefinition: ProjectionDefinition<'decisions', DecisionProjection> = {
  key: 'decisions',
  stateVersion: 1,
  stateSchema: projectionSchema,
  init: () => ({ bindings: [], records: [] }),
  apply(state, event: SessionEvent) {
    if (event.type === 'decision/bound') {
      if (state.bindings.length) throw new Error('decision_already_bound');
      projectionSchema({ bindings: event.data.bindings, records: [] });
      return { ...state, bindings: event.data.bindings };
    }
    if (event.type === 'decision/requested') {
      const record = event.data;
      projectionSchema({ bindings: [], records: [record] });
      const binding = state.bindings.find((item) => item.point.id === record.request.point);
      if (
        !binding ||
        decisionRequestDigest(record.request, binding) !== record.digest ||
        record.outcome ||
        record.applied ||
        record.consumed
      )
        throw new Error('decision_unbound_request');
      if (
        state.records.some(
          (item) =>
            item.id === record.id ||
            (item.request.point === record.request.point &&
              item.request.occurrence === record.request.occurrence)
        )
      )
        throw new Error('decision_duplicate_request');
      return { ...state, records: [...state.records, record] };
    }
    if (
      event.type !== 'decision/resolved' &&
      event.type !== 'decision/applied' &&
      event.type !== 'decision/consumed'
    )
      return state;
    const record = state.records.find((item) => item.id === event.data.id);
    if (!record) throw new Error('decision_record_missing');
    let next: DecisionRecord;
    if (event.type === 'decision/consumed') {
      if (record.consumed || event.data.evidenceSeq >= event.seq)
        throw new Error('decision_invalid_consumption');
      const { selected, evidenceSeq } = event.data;
      validateConsumption(record, event.data);
      next = { ...record, consumed: { selected, evidenceSeq } };
    } else if (event.type === 'decision/resolved') {
      if (
        record.outcome &&
        !(
          record.outcome.status === 'pending' &&
          (['expired', 'cancelled'].includes(event.data.outcome.status) ||
            (record.providerKind === 'human' && event.data.outcome.status === 'resolved'))
        )
      )
        throw new Error('decision_already_resolved');
      validateOutcome(event.data.outcome, record);
      next = { ...record, outcome: event.data.outcome };
    } else {
      if (
        record.outcome?.status !== 'resolved' ||
        record.outcome.choice !== event.data.choice ||
        record.applied ||
        !Number.isSafeInteger(event.data.evidenceSeq) ||
        event.data.evidenceSeq < 0 ||
        event.data.evidenceSeq >= event.seq
      )
        throw new Error('decision_invalid_application');
      next = {
        ...record,
        applied: { choice: event.data.choice, evidenceSeq: event.data.evidenceSeq }
      };
    }
    return {
      ...state,
      records: state.records.map((item) => (item.id === record.id ? next : item))
    };
  }
};

function readProjection(
  ctx: Pick<Context, 'sessionProjections'>,
  session: Session
): DecisionProjection {
  const value = ctx.sessionProjections.stateOf(session, 'decisions');
  if (!value) throw new Error('decision_projection_unavailable');
  return value;
}

/** Recovery must still see durable waits after the inference plugin is removed. */
export function readSessionDecisions(
  ctx: Pick<Context, 'sessionProjections'>,
  session: Session
): readonly DecisionRecord[] {
  return snapshot(readProjection(ctx, session).records);
}

/** A store is scoped to an exclusively owned session. Its flush is a durability barrier. */
export interface DecisionStore {
  read(): DecisionProjection;
  bind(bindings: readonly DecisionBinding[]): Promise<void>;
  request(record: DecisionRecord): Promise<void>;
  resolve(id: string, outcome: DecisionOutcome): Promise<void>;
  applied(id: string, choice: string, evidenceSeq: number): Promise<void>;
  flush(): Promise<void>;
}

/** Uses the existing SQLite/PG session log, checkpoint, writer fence and recovery protocol. */
export class SessionDecisionStore implements DecisionStore {
  constructor(
    private readonly context: Context,
    private readonly session: Session
  ) {}
  read(): DecisionProjection {
    return snapshot(readProjection(this.context, this.session));
  }
  async bind(bindings: readonly DecisionBinding[]): Promise<void> {
    if (this.read().bindings.length) throw new Error('decision_already_bound');
    projectionSchema({ bindings, records: [] });
    this.session.append('decision/bound', { bindings });
    await this.flush();
  }
  async request(record: DecisionRecord): Promise<void> {
    const state = this.read();
    const binding = state.bindings.find((item) => item.point.id === record.request.point);
    if (
      !binding ||
      record.digest !== decisionRequestDigest(record.request, binding) ||
      record.outcome ||
      record.applied ||
      record.consumed
    )
      throw new Error('decision_unbound_request');
    projectionSchema({ bindings: state.bindings, records: [...state.records, record] });
    this.session.append('decision/requested', record);
    await this.flush();
  }
  async resolve(id: string, outcome: DecisionOutcome): Promise<void> {
    const record = this.read().records.find((item) => item.id === id);
    if (
      !record ||
      (record.outcome &&
        !(
          record.outcome.status === 'pending' &&
          (['expired', 'cancelled'].includes(outcome.status) ||
            (record.providerKind === 'human' && outcome.status === 'resolved'))
        ))
    )
      throw new Error('decision_already_resolved');
    validateOutcome(outcome, record);
    this.session.append('decision/resolved', { id, outcome });
    await this.flush();
  }
  async applied(id: string, choice: string, evidenceSeq: number): Promise<void> {
    const record = this.read().records.find((item) => item.id === id);
    if (
      !record ||
      record.outcome?.status !== 'resolved' ||
      record.outcome.choice !== choice ||
      record.applied ||
      record.binding.policy.mode !== 'enforce' ||
      !Number.isSafeInteger(evidenceSeq) ||
      evidenceSeq < 0 ||
      evidenceSeq >= this.session.seq
    )
      throw new Error('decision_invalid_application');
    this.session.append('decision/applied', { id, choice, evidenceSeq });
    await this.flush();
  }
  async flush(): Promise<void> {
    await this.context.sessions.flush(this.session);
  }
}

type ProviderRegistration = {
  readonly provider: DecisionProvider;
  readonly lifetime: AbortController;
};

/** Registration is Cordis-owned; one session pins policies before its first turn. */
export class DecisionService extends Service {
  static inject = ['sessions', 'sessionProjections'];
  private readonly providers = new Map<string, ProviderRegistration>();
  private readonly points = new Map<string, DecisionPoint>();
  private readonly policies = new Map<string, DecisionPolicy>();
  private readonly overrides = new Map<string, DecisionPolicy[]>();
  private readonly queues = new WeakMap<Session, Promise<unknown>>();
  private readonly sessionPolicies = new WeakMap<
    Session,
    Readonly<Record<string, DecisionPolicy>>
  >();

  private readonly guard: ((scope?: object) => Promise<boolean>) | undefined;
  private readonly supervisor: DecisionSupervisor | undefined;
  private stopped = false;

  async enabled(scope?: object): Promise<boolean> {
    if (this.stopped) return false;
    try {
      return (!this.guard || (await this.guard(scope))) && !this.stopped;
    } catch {
      return false;
    }
  }

  constructor(
    ctx: Context,
    config?: { guard?: (scope?: object) => Promise<boolean>; supervisor?: DecisionSupervisor }
  ) {
    super(ctx, 'decision');
    this.guard = config?.guard;
    this.supervisor = config?.supervisor;
    // Providers can be owned by longer-lived host fibers.
    ctx.effect(
      () => () => {
        this.stopped = true;
        for (const { lifetime } of this.providers.values())
          lifetime.abort(new Error('decision_provider_unloaded'));
        this.providers.clear();
      },
      'decision.providers'
    );
    ctx.on('agent/turn-starting', async ({ agent }) => {
      if (!(await this.enabled())) return;
      try {
        await this.pin(agent.session);
      } catch (cause) {
        return { reason: 'decision_binding_not_durable', cause };
      }
      return;
    });
  }

  registerPoint(point: DecisionPoint, defaultPolicy: DecisionPolicy): () => void {
    validateBinding({ point, policy: defaultPolicy });
    if (this.points.has(point.id)) throw new Error('decision_point_already_registered');
    if (typeof point.validateState !== 'function') throw new Error('decision_invalid_validator');
    const stable = Object.freeze({
      id: point.id,
      version: point.version,
      choices: snapshot(point.choices),
      ...(point.questionnaire
        ? {
            questionnaire: Object.freeze({
              questions: point.questionnaire.questions.bind(point.questionnaire),
              suggest: point.questionnaire.suggest.bind(point.questionnaire)
            })
          }
        : {}),
      validateState: point.validateState.bind(point)
    });
    this.points.set(point.id, stable);
    this.policies.set(point.id, snapshot(defaultPolicy));
    return this.ctx.effect(
      () => () => {
        this.points.delete(point.id);
        this.policies.delete(point.id);
        this.overrides.delete(point.id);
      },
      `decision.point:${point.id}`
    );
  }

  registerProvider(provider: DecisionProvider): () => void {
    nonempty(provider.id);
    nonempty(provider.version);
    if (!['rule', 'human', 'learned', 'llm', 'specialized'].includes(provider.kind))
      throw new Error('decision_invalid_provider');
    if (typeof provider.evaluate !== 'function') throw new Error('decision_invalid_provider');
    if (provider.model) {
      nonempty(provider.model.revision);
      if (provider.model.protocol !== undefined) nonempty(provider.model.protocol);
      if (provider.model.featureSchemaVersion !== undefined)
        nonempty(provider.model.featureSchemaVersion);
      if (provider.model.calibrationVersion !== undefined)
        nonempty(provider.model.calibrationVersion);
    }
    if (
      (provider.kind === 'learned' && !provider.model?.featureSchemaVersion) ||
      (provider.kind === 'llm' && !provider.model)
    )
      throw new Error('decision_model_metadata_required');
    const key = JSON.stringify([provider.id, provider.version]);
    if (this.providers.has(key)) throw new Error('decision_provider_already_registered');
    const registration = {
      provider: Object.freeze({
        id: provider.id,
        version: provider.version,
        kind: provider.kind,
        evaluate: provider.evaluate.bind(provider),
        ...(provider.model ? { model: snapshot(provider.model) } : {})
      }),
      lifetime: new AbortController()
    };
    this.providers.set(key, registration);
    return this.ctx.effect(
      () => () => {
        registration.lifetime.abort(new Error('decision_provider_unloaded'));
        this.providers.delete(key);
      },
      `decision.provider:${key}`
    );
  }

  /** Changes apply only to sessions which have not pinned this point. */
  configure(pointId: string, policy: DecisionPolicy): () => void {
    const point = this.points.get(pointId);
    if (!point) throw new Error('decision_point_unavailable');
    validateBinding({ point, policy });
    const next = snapshot(policy);
    const stack = this.overrides.get(pointId) ?? [];
    stack.push(next);
    this.overrides.set(pointId, stack);
    return this.ctx.effect(
      () => () => {
        const index = stack.indexOf(next);
        if (index >= 0) stack.splice(index, 1);
      },
      `decision.policy:${pointId}`
    );
  }

  /** Trusted run composition only; a pinned session cannot change its policy. */
  configureSession(session: Session, policies: Readonly<Record<string, DecisionPolicy>>): void {
    if (this.store(session).read().bindings.length) return;
    for (const [id, policy] of Object.entries(policies)) {
      const point = this.points.get(id);
      if (!point) throw new Error('decision_point_unavailable');
      validateBinding({ point, policy });
    }
    this.sessionPolicies.set(session, snapshot(policies));
  }

  /** Read a durable human response; never repeat machine inference for a pending request. */
  refreshHuman(
    session: Session,
    id: string,
    signal: AbortSignal,
    scope?: object
  ): Promise<DecisionRecord> {
    return this.serial(session, async () => {
      if (!(await this.enabled(scope))) throw new Error('decision_unavailable');
      const store = this.store(session);
      const record = store.read().records.find((item) => item.id === id);
      if (!record || record.providerKind !== 'human') throw new Error('decision_not_human');
      const registration = this.providers.get(
        JSON.stringify([record.binding.policy.provider.id, record.binding.policy.provider.version])
      );
      if (!registration || registration.provider.kind !== 'human')
        throw new Error('decision_provider_version_unavailable');
      await store.flush();
      if (record.outcome && !['pending', 'resolved'].includes(record.outcome.status)) return record;
      return this.performEvaluation(store, record, registration, signal, session.id, scope);
    });
  }

  records(session: Session): readonly DecisionRecord[] {
    return readSessionDecisions(this.ctx, session);
  }

  /** A proposal never authorizes an operation. The owner rechecks live constraints before consumption. */
  async ask(
    session: Session,
    input: Omit<DecisionRequest, 'questions'>,
    signal: AbortSignal,
    scope?: object
  ) {
    signal.throwIfAborted();
    try {
      const point = this.points.get(input.point);
      if (!point?.questionnaire) return;
      const frozen = snapshot(input);
      point.validateState(frozen.state);
      const questions = point.questionnaire.questions({
        state: frozen.state,
        candidates: frozen.candidates
      });
      const record = await this.evaluate(session, { ...frozen, questions }, signal, scope);
      signal.throwIfAborted();
      if (
        record.outcome?.status !== 'answered' ||
        record.binding.policy.mode !== 'enforce' ||
        !(await this.enabled(scope))
      )
        return;
      return {
        id: record.id,
        answers: record.outcome.answers,
        suggestions: record.consumed?.selected ?? record.outcome.suggestions
      };
    } catch {
      signal.throwIfAborted();
      return;
    }
  }

  consume(
    session: Session,
    id: string,
    selected: readonly string[],
    evidenceSeq: number,
    signal: AbortSignal,
    scope?: object
  ): Promise<void> {
    const consumption = snapshot({ selected, evidenceSeq });
    return this.serial(session, async () => {
      signal.throwIfAborted();
      const store = this.store(session);
      const record = store.read().records.find((item) => item.id === id);
      if (!record || evidenceSeq >= session.seq || !(await this.enabled(scope)))
        throw new Error('decision_not_applicable');
      const provider = record.binding.policy.provider;
      if (
        !this.providers.has(JSON.stringify([provider.id, provider.version])) ||
        this.points.get(record.request.point)?.version !== record.binding.point.version
      )
        throw new Error('decision_provider_version_unavailable');
      validateConsumption(record, consumption);
      signal.throwIfAborted();
      if (record.consumed) {
        if (!deepEqualJson(snapshotJsonValue(record.consumed)!, snapshotJsonValue(consumption)!))
          throw new Error('decision_application_conflict');
      } else session.append('decision/consumed', { id, ...consumption });
      await store.flush();
      signal.throwIfAborted();
    });
  }

  pin(session: Session): Promise<void> {
    return this.serial(session, () =>
      this.pinStore(this.store(session), this.sessionPolicies.get(session))
    );
  }

  evaluate(
    session: Session,
    request: DecisionRequest,
    signal: AbortSignal,
    scope?: object
  ): Promise<DecisionRecord> {
    // Snapshot before entering an async queue: caller mutation cannot alter a queued decision.
    const frozen = snapshot(request);
    return this.serial(session, () =>
      this.evaluateStored(
        this.store(session),
        frozen,
        signal,
        session.id,
        scope,
        this.sessionPolicies.get(session)
      )
    );
  }

  markApplied(
    session: Session,
    id: string,
    choice: string,
    evidenceSeq: number,
    scope?: object
  ): Promise<void> {
    return this.serial(session, async () => {
      if (!(await this.enabled(scope))) throw new Error('decision_not_applicable');
      const store = this.store(session);
      const record = store.read().records.find((item) => item.id === id);
      if (
        !record ||
        record.outcome?.status !== 'resolved' ||
        record.outcome.choice !== choice ||
        record.binding.policy.mode !== 'enforce'
      )
        throw new Error('decision_not_applicable');
      if (record.applied) {
        if (record.applied.choice !== choice || record.applied.evidenceSeq !== evidenceSeq)
          throw new Error('decision_application_conflict');
        await store.flush();
        return;
      }
      if (!Number.isSafeInteger(evidenceSeq) || evidenceSeq < 0 || evidenceSeq >= session.seq)
        throw new Error('decision_evidence_missing');
      await store.applied(id, choice, evidenceSeq);
    });
  }

  private store(session: Session): SessionDecisionStore {
    return new SessionDecisionStore(this.ctx, session);
  }

  private serial<T>(session: Session, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(session) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.queues.set(session, next);
    return next;
  }

  private async pinStore(
    store: DecisionStore,
    policies?: Readonly<Record<string, DecisionPolicy>>
  ): Promise<void> {
    const pinned = store.read().bindings;
    if (pinned.length > 0) {
      await store.flush();
      return;
    }
    const bindings = [...this.points].map(([id, point]) =>
      snapshot({
        point: { id, version: point.version, choices: point.choices },
        policy: policies?.[id] ?? this.overrides.get(id)?.at(-1) ?? this.policies.get(id)!
      })
    );
    if (bindings.length) await store.bind(bindings);
    await store.flush();
  }

  private async evaluateStored(
    store: DecisionStore,
    request: DecisionRequest,
    signal: AbortSignal,
    sessionId: string,
    scope?: object,
    policies?: Readonly<Record<string, DecisionPolicy>>
  ): Promise<DecisionRecord> {
    signal.throwIfAborted();
    if (!(await this.enabled(scope))) throw new Error('decision_unavailable');
    await this.pinStore(store, policies);
    const binding = store.read().bindings.find((item) => item.point.id === request.point);
    const point = this.points.get(request.point);
    if (
      !binding ||
      !point ||
      point.version !== binding.point.version ||
      JSON.stringify(point.choices) !== JSON.stringify(binding.point.choices)
    )
      throw new Error('decision_point_version_unavailable');
    validateRequest(request, binding);
    point.validateState(request.state);
    if (point.questionnaire) {
      const expected = point.questionnaire.questions({
        state: request.state,
        candidates: request.candidates
      });
      if (
        !request.questions ||
        !deepEqualJson(snapshotJsonValue(expected)!, snapshotJsonValue(request.questions)!)
      )
        throw new Error('decision_question_mismatch');
    } else if (request.questions) throw new Error('decision_question_mismatch');
    const digest = decisionRequestDigest(request, binding);
    const registration = this.providers.get(
      JSON.stringify([binding.policy.provider.id, binding.policy.provider.version])
    );
    if (!registration) throw new Error('decision_provider_version_unavailable');
    const existing = store
      .read()
      .records.find(
        (record) =>
          record.request.point === request.point && record.request.occurrence === request.occurrence
      );
    if (existing) {
      if (existing.digest !== digest) throw new Error('decision_request_conflict');
      // A crash after dispatch but before the receipt is not permission to silently invoke again.
      if (!existing.outcome)
        await store.resolve(existing.id, { status: 'failed', reason: 'decision_outcome_unknown' });
      else if (
        existing.outcome.status === 'pending' &&
        Date.parse(existing.outcome.expiresAt) <= Date.now()
      )
        await store.resolve(existing.id, { status: 'expired', reason: 'decision_expired' });
      await store.flush();
      return store.read().records.find((record) => record.id === existing.id)!;
    }
    const record: DecisionRecord = snapshot({
      id: newEntityId(),
      request,
      binding,
      digest,
      requestedAt: new Date().toISOString(),
      providerKind: registration.provider.kind,
      ...(registration.provider.model ? { model: registration.provider.model } : {})
    });
    await store.request(record); // Durable intent BEFORE any provider call.
    return this.performEvaluation(store, record, registration, signal, sessionId, scope);
  }

  /** A graph dispatch owns its existing call intent, replay fence and final receipt. */
  async askForDispatch(
    runId: string,
    callId: string,
    input: Omit<DecisionRequest, 'questions'>,
    signal: AbortSignal,
    scope?: object
  ) {
    signal.throwIfAborted();
    const point = this.points.get(input.point);
    const policy = this.overrides.get(input.point)?.at(-1) ?? this.policies.get(input.point);
    if (!point?.questionnaire || !policy || !(await this.enabled(scope))) return;
    const registration = this.providers.get(
      JSON.stringify([policy.provider.id, policy.provider.version])
    );
    if (!registration || registration.provider.kind === 'human') return;
    const binding = snapshot({
      point: { id: point.id, version: point.version, choices: point.choices },
      policy
    });
    const facts = snapshot(input);
    point.validateState(facts.state);
    const request = snapshot({ ...facts, questions: point.questionnaire.questions(facts) });
    validateRequest(request, binding);
    const record: DecisionRecord = snapshot({
      id: callId,
      request,
      binding,
      providerKind: registration.provider.kind,
      requestedAt: new Date().toISOString(),
      digest: decisionRequestDigest(request, binding)
    });
    const outcome = await this.infer(record, registration, signal, runId, scope);
    signal.throwIfAborted();
    if (policy.mode !== 'enforce' || !(await this.enabled(scope))) return;
    return {
      protocol: registration.provider.model?.protocol,
      suggestions: outcome.status === 'answered' ? outcome.suggestions : [],
      reason: 'reason' in outcome ? outcome.reason : undefined
    };
  }

  private async infer(
    record: DecisionRecord,
    registration: ProviderRegistration,
    signal: AbortSignal,
    sessionId: string,
    scope?: object
  ): Promise<DecisionOutcome> {
    const { request, binding } = record;
    const timeout = new AbortController();
    const active = AbortSignal.any([signal, timeout.signal, registration.lifetime.signal]);
    const timer = setTimeout(
      () => timeout.abort(new Error('decision_timed_out')),
      binding.policy.timeoutMs
    );
    timer.unref?.();
    let listener: (() => void) | undefined;
    let outcome: DecisionOutcome;
    let observation: ReturnType<DecisionSupervisor> | undefined;
    try {
      active.throwIfAborted();
      try {
        observation = this.supervisor?.({
          point: binding.point.id,
          provider: binding.policy.provider.id,
          ...(request.modelBinding && { model: request.modelBinding }),
          optional: !!request.questions
        });
      } catch {
        // A diagnostic failure must not suppress review or change authorization.
      }
      if (observation?.blocked && request.questions) throw new Error('decision_monitor_cooldown');
      const answer = await Promise.race([
        Promise.resolve().then(async () => {
          if (!(await this.enabled(scope))) throw new Error('decision_unavailable');
          active.throwIfAborted();
          const answer = snapshot(
            await registration.provider.evaluate({
              decisionId: record.id,
              sessionId,
              request,
              binding,
              signal: active
            })
          );
          // The post-inference authority check shares the decision deadline.
          active.throwIfAborted();
          if (!(await this.enabled(scope))) throw new Error('decision_unavailable');
          return answer;
        }),
        new Promise<never>((_resolve, reject) => {
          listener = () => reject(active.reason);
          active.addEventListener('abort', listener, { once: true });
          if (active.aborted) listener();
        })
      ]);
      active.throwIfAborted();
      if (answer.status === 'answered') {
        const point = this.points.get(request.point);
        if (!request.questions || !point?.questionnaire || point.version !== binding.point.version)
          throw new Error('decision_question_mismatch');
        assertDecisionValues(request.questions, answer.answers);
        outcome = snapshot({
          status: 'answered' as const,
          answers: answer.answers,
          suggestions: point.questionnaire.suggest(answer.answers, {
            state: request.state,
            candidates: request.candidates
          })
        });
      } else outcome = answer;
      validateOutcome(outcome, record);
      if (outcome.status === 'pending' && Date.parse(outcome.expiresAt) <= Date.now())
        outcome = { status: 'expired', reason: 'decision_expired' };
    } catch (error) {
      outcome = {
        status: signal.aborted ? 'cancelled' : 'failed',
        reason: signal.aborted
          ? 'decision_cancelled'
          : timeout.signal.aborted
            ? 'decision_timed_out'
            : registration.lifetime.signal.aborted
              ? 'decision_provider_unloaded'
              : error instanceof Error && error.message.startsWith('decision_')
                ? error.message.slice(0, 512)
                : 'decision_provider_failed'
      };
    } finally {
      clearTimeout(timer);
      if (listener) active.removeEventListener('abort', listener);
    }
    try {
      observation?.finish(outcome.status, 'reason' in outcome ? outcome.reason : undefined);
    } catch {
      // Telemetry must not invalidate a provider receipt.
    }
    return outcome;
  }

  private async performEvaluation(
    store: DecisionStore,
    record: DecisionRecord,
    registration: ProviderRegistration,
    signal: AbortSignal,
    sessionId: string,
    scope?: object
  ): Promise<DecisionRecord> {
    const outcome = await this.infer(record, registration, signal, sessionId, scope);
    // A saved answer is not permanent authority: re-read the human inbox before
    // applying it after a crash, preserving the original immutable receipt.
    if (record.outcome?.status === 'resolved') {
      if (outcome.status === 'failed' || outcome.status === 'cancelled')
        throw new Error(outcome.reason);
      if (
        outcome.status !== 'resolved' ||
        outcome.choice !== record.outcome.choice ||
        JSON.stringify(outcome.respondent) !== JSON.stringify(record.outcome.respondent)
      )
        throw new Error('decision_response_no_longer_valid');
      return record;
    }
    if (record.outcome?.status === 'pending' && outcome.status === 'pending') return record;
    if (record.outcome?.status === 'pending' && outcome.status === 'failed')
      throw new Error(outcome.reason);
    await store.resolve(record.id, outcome); // Late provider replies cannot replace this receipt.
    signal.throwIfAborted();
    return store.read().records.find((item) => item.id === record.id)!;
  }
}

/** Host/installation plugins can add human, learned, LLM or Jev adapters without replacing the service. */
export function createDecisionProviderPlugin(provider: DecisionProvider): Plugin.Object {
  return {
    name: `decision-provider:${provider.id}:${provider.version}`,
    apply(ctx) {
      ctx.get('decision')?.registerProvider(provider);
    }
  };
}
