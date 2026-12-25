/**
 * Shared fixtures for the DSH run-path verification suites (handoff §21.3;
 * §27 R11): an in-memory RunLedgerPort with production semantics, a scripted
 * governed ModelClient, a REAL dsh session-persistence backend (in-memory
 * storage implementing the upstream abstract service contract), and small
 * generation helpers. Extracted so the V35–V60 and V39–V59 suites drive the
 * SAME fixtures — one authoritative copy, no per-suite drift.
 *
 * Everything here is a fixture for REAL upstream machinery: the persistence
 * backend implements the pinned @deepseek-ai/dsh-session-persistence abstract
 * Service with its own validators (single-writer ownership, contiguity,
 * create/append materialization), so upstream agent-loop create/resume paths
 * exercise the REAL persistence protocol.
 */
import type { Context, Plugin } from '@keeco/cordis';
import { validNativeReferenceRevision } from '@keeco/agent-runtime';
import type {
  SessionId,
  SessionEvent,
  SessionHeader,
  SessionLogOffset
} from '@keeco/harness/runtime/session';
import type { ToolRuntime } from '@keeco/harness/runtime/tools';
import {
  SessionPersistence,
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistenceNotFoundError,
  SessionReadOnlyError,
  SessionPersistenceRevision,
  assertContiguous,
  assertStoredId,
  materializeAppendBatch,
  materializeCreateHeader
} from '@keeco/harness/runtime/session';
import type {
  SessionAccess,
  SessionHandle,
  SessionHandleReadResult,
  SessionPersistenceCreateOptions,
  SessionPersistenceSnapshot
} from '@keeco/harness/runtime/session';
import {
  AcceptRunInputRefusalError,
  foldInputProcessing,
  HarnessHost,
  LateWriteError,
  cancelledFinishReceipt,
  cancelledStreamedReadReceipt,
  ModuleResolver,
  RunInputConflictError,
  mintWriterFence,
  sameModelDispatchInput,
  validNativeModelEntry,
  validNativeInputContinuation,
  validNativeInputSuccessor,
  validModelDispatchInput,
  nativeModelBoundary
} from '@keeco/harness';
import type {
  BeginDispatchResult,
  CallCorrelationRecord,
  DispatchReceipt,
  HarnessGeneration,
  RunInputResult,
  RunLedgerPort,
  SessionClaimInput,
  SessionOwnershipRecord,
  WriterClaim
} from '@keeco/harness';
import type {
  InvocationContext,
  ModelClient,
  ModelGenerateRequest,
  ModelResponse
} from '@keeco/agent-runtime';
import type {
  AcceptRunInputInput,
  AcceptRunInputResult,
  QueuedRunClaim,
  RunInputRecord
} from '@keeco/harness';

/** A resolver that serves no modules — for generations with no entries. */
export const stubResolver: ModuleResolver = new Proxy(new ModuleResolver({ mode: 'release' }), {
  get(t, p) {
    if (p === 'import') return () => Promise.reject(new Error('no modules'));
    if (p === 'add') return async () => undefined;
    const v = Reflect.get(t, p);
    return typeof v === 'function' ? v.bind(t) : v;
  }
}) as ModuleResolver;

/**
 * A resolver whose import() serves fixture plugins (same pattern as the
 * V17–V34 suite): `add` registers the descriptor on the REAL resolver so host
 * bookkeeping holds, `import` resolves from the plugin map.
 */
export function fixtureResolver(plugins: Map<string, Plugin>): ModuleResolver {
  const real = new ModuleResolver({ mode: 'release' });
  return new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === 'import')
        return (name: string) => {
          const plugin = plugins.get(name);
          if (!plugin) return Promise.reject(new Error(`unknown ${name}`));
          return Promise.resolve({ default: plugin });
        };
      if (prop === 'add')
        return (descriptor: never, dir: string) => {
          const add = Reflect.get(target, 'add') as (d: never, dir: string) => Promise<unknown>;
          return add.call(target, descriptor, dir);
        };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  }) as ModuleResolver;
}

export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Poll until the check passes (bounded). */
export async function until(check: () => boolean, attempts = 200): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (check()) return;
    await delay(5);
  }
  throw new Error('fixture condition not reached');
}

/** A real generation with core services mounted (tools runtime included). */
export async function preparedGeneration(publicationId: string): Promise<{
  readonly host: HarnessHost;
  readonly generation: HarnessGeneration;
  readonly tools: ToolRuntime;
}> {
  const host = new HarnessHost();
  const generation = await host.prepare({
    publicationId,
    entries: [],
    moduleResolver: stubResolver
  });
  const tools = generation.internalContext().get('tools') as ToolRuntime;
  return { host, generation, tools };
}

// ---------------------------------------------------------------------------
// Governed run-path fixtures (V57/V60 and the raw agent lifecycle suite)
// ---------------------------------------------------------------------------

/**
 * In-memory RunLedgerPort with PRODUCTION semantics: fresh writer fences per
 * hold, lease expiry on claims, dispatch correlation states, and receipt
 * writes that verify the caller still holds the LIVE fence (LateWriteError
 * for a fenced-out or released writer). It deliberately mirrors the PgRunStore
 * contract, not a happy-path stub.
 */
export interface CorrelationRow {
  runtimeCallId?: string;
  runId: string;
  callId: string;
  attemptId: string;
  providerOrTool: string;
  kind: 'model' | 'tool';
  intent?: import('@keeco/harness').ToolDispatchIntent;
  modelInput?: import('@keeco/harness').ModelDispatchInput;
  dispatchState: import('@keeco/harness').DispatchState;
  writerFence?: string;
  intentRecordedAt?: string;
  receiptRecordedAt?: string;
  receipt?: DispatchReceipt;
  /**
   * The attempt id the RECEIPT write carried: one dispatch mints one
   * attempt id before the intent and reuses it at the receipt — a value
   * differing from `attemptId` is exactly the reminted-at-receipt defect.
   */
  receiptAttemptId?: string;
}

/**
 * The run-row facts the atomic claim decides on: the ledger status
 * and the sealed composition publication. Tests seed these the way an
 * entry's durable accept leaves them — pending with a null seal is the
 * 'legacy-or-bridge' route the API's store produces for fresh submissions.
 */
export interface MemoryRunFacts {
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled';
  compositionPublicationId: string | null;
}

/**
 * One agent_run_inputs row after migration 0153 (P05 three-state form): the
 * fake mirrors the PG ledger's durable fields exactly, including the legacy
 * delivered/processed unification (processedAt is the single read field).
 */
export interface FixtureInputRow {
  deliveryBoundary?: 'tool';
  runId: string;
  inputId: string;
  inputSeq: number;
  role: string;
  content: string;
  sessionEventSeq: number | null;
  acceptedAt: string | null;
  processedAt: string | null;
  createdAt: string;
}

/**
 * The ONE physical stored-session log behind both sides of the run path
 * (P06): in PostgreSQL a single `agent_session_logs` table serves the
 * ledger's `acceptRunInput` transaction AND the session-persistence backend's
 * stat/read/append — the accepted input event is visible to both because it
 * IS the same row. The previous fixture kept two disjoint stores, which the
 * P06 loop-path handoff (flush → stat → accept → read-back-adoption) exposes
 * as a false miss. Tests that drive both sides construct one table and pass
 * it to {@link MemoryRunLedger} and {@link createMemoryPersistencePlugin};
 * ledger-only suites may keep a private one.
 */
export class FixtureSessionTable {
  private readonly logs = new Map<string, SessionEvent[]>();

  /** The stored events array for one session, created empty on first use. */
  ensure(runtimeSessionId: string): SessionEvent[] {
    let log = this.logs.get(runtimeSessionId);
    if (!log) {
      log = [];
      this.logs.set(runtimeSessionId, log);
    }
    return log;
  }

  /** The stored events array, or undefined when no log row exists. */
  peek(runtimeSessionId: string): SessionEvent[] | undefined {
    return this.logs.get(runtimeSessionId);
  }

  /**
   * Seed one log row exactly as a prior durable writer left it: the count is
   * the CAS fact; slots below it may be holes (ledger-only suites never read
   * them back — the persistence side owns real rows).
   */
  seed(runtimeSessionId: string, eventCount = 0): void {
    const log = this.ensure(runtimeSessionId);
    log.length = Math.max(log.length, eventCount);
  }
}

/** A minimal valid user/message envelope carrying a durable inputId. */
export function fixtureUserEvent(seq: number, inputId: string, text: string): SessionEvent {
  return {
    type: 'user/message',
    seq,
    time: Date.now(),
    data: {
      id: `msg-${inputId}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user', inputId }
    },
    surfaceOp: 'append'
  } as unknown as SessionEvent;
}

export class MemoryRunLedger implements RunLedgerPort {
  readonly modelInputProtocol = 'native-model-input-v1' as const;
  readonly modelEntryProtocol = 'native-model-entry-v1' as const;
  readonly modelInputContinuationProtocol = 'native-input-continuation-v1' as const;
  /** Ordered trace shared with the scripted client: begin:new < provider < receipt. */
  readonly events: string[] = [];
  /**
   * Renewals that a released or re-fenced claim REFUSED: the S04
   * suites poll this to observe lease-loss convergence while a start() is
   * still inside its preparing phase (no run object exists yet to read
   * holdState() from).
   */
  renewRefusals = 0;
  /**
   * One-shot accept gates (P06 steering/divergence suites): the next FRESH
   * accept for the armed inputId awaits its release before the CAS. With
   * `inject-foreign` a concurrent fenced writer's user/message commits at the
   * stored tail during that window and the CAS refuses `session-seq-stale`
   * with the fresh count — the exact mid-turn steering convergence input.
   * `plain` releases into an ordinary CAS (the residual accept-await race).
   */
  private acceptGate: {
    inputId: string;
    mode: 'inject-foreign' | 'plain';
    gate: Promise<void>;
    release: () => void;
  } | null = null;
  /** InputIds whose NEXT processing receipt throws once (crash-after-commit). */
  readonly failAcknowledgeOnce = new Set<string>();
  private readonly table: FixtureSessionTable;
  private readonly claims = new Map<
    string,
    { ownership: SessionOwnershipRecord; leaseExpiresAt: number; released: boolean }
  >();
  private readonly correlations = new Map<string, CorrelationRow>();
  private readonly inputs = new Map<string, FixtureInputRow>();
  /** Per-run monotonic input order — assigned at record time. */
  private readonly inputSeqByRun = new Map<string, number>();
  private readonly runToSession = new Map<string, string>();
  private readonly runs = new Map<string, MemoryRunFacts>();
  /** Optional run-status probe; null allows every dispatch. */
  private readonly runStatusOf: ((runId: string) => string | undefined) | null;

  constructor(
    options: {
      table?: FixtureSessionTable;
      /**
       * P11/V94 run-liveness mirror of PgRunLedgerPort.beginDispatch: the
       * PG port refuses FRESH dispatch intents when the run row is not
       * 'running' (a user cancel settles it directly). The fixture keeps no
       * run table of its own, so the probe is injected; when absent the
       * fixture allows (the historical behavior — suites that never cancel
       * keep their assertions).
       */
      runStatusOf?: (runId: string) => string | undefined;
    } = {}
  ) {
    this.table = options.table ?? new FixtureSessionTable();
    this.runStatusOf = options.runStatusOf ?? null;
  }

  /** The shared stored-log table this ledger commits accepts into. */
  get sessionTable(): FixtureSessionTable {
    return this.table;
  }

  /** Arm the one-shot accept gate; the returned fn opens it. */
  armAcceptGate(inputId: string, mode: 'inject-foreign' | 'plain'): () => void {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.acceptGate = { inputId, mode, gate, release };
    return release;
  }

  /** The live claim facts (fence, lease deadline, release flag) for one session. */
  claimFacts(
    runtimeSessionId: string
  ): { fence: string; leaseExpiresAt: number; released: boolean } | undefined {
    const claim = this.claims.get(runtimeSessionId);
    return claim
      ? {
          fence: claim.ownership.writerFence,
          leaseExpiresAt: claim.leaseExpiresAt,
          released: claim.released
        }
      : undefined;
  }

  /** Seed one run row exactly as a durable accept leaves it. */
  seedRun(runId: string, facts: Partial<MemoryRunFacts> = {}): void {
    this.runs.set(runId, {
      status: facts.status ?? 'pending',
      compositionPublicationId: facts.compositionPublicationId ?? null
    });
  }

  /** The run row's current facts — assertions read the claim's transitions. */
  runFacts(runId: string): Readonly<MemoryRunFacts> | undefined {
    return this.runs.get(runId);
  }

  correlationsOf(runId: string): readonly CallCorrelationRecord[] {
    return [...this.correlations.values()].filter((row) => row.runId === runId);
  }

  /**
   * Seed one stored session log row (agent_session_logs) — the durable fact
   * acceptRunInput CAS-checks against. S-suite tests prime this after a
   * claim so the accept transaction has a log to append to.
   */
  seedSessionLog(runtimeSessionId: string, eventCount = 0): void {
    this.table.seed(runtimeSessionId, eventCount);
  }

  /** The stored session log facts, for assertions on accept outcomes. */
  sessionLogFacts(runtimeSessionId: string): { eventCount: number } | undefined {
    const log = this.table.peek(runtimeSessionId);
    return log ? { eventCount: log.length } : undefined;
  }

  inputState(
    runId: string,
    inputId: string
  ): { created: boolean; accepted: boolean; processed: boolean } {
    const row = this.inputs.get(`${runId}|${inputId}`);
    return row
      ? {
          created: true,
          accepted: row.sessionEventSeq !== null,
          processed: row.processedAt !== null
        }
      : { created: false, accepted: false, processed: false };
  }

  async claimWriter(
    record: SessionClaimInput,
    options?: { readonly leaseMs?: number }
  ): Promise<WriterClaim> {
    const leaseMs = options?.leaseMs ?? 30_000;
    const existing = this.claims.get(record.runtimeSessionId);
    // Live = unreleased with an unexpired lease (the PG row's released_at /
    // lease_expires_at guard); released or expired rows stay readable and are
    // claimable — the durable mapping survives release, exactly like
    // agent_session_mappings.
    if (existing && !existing.released && existing.leaseExpiresAt > Date.now())
      return {
        claimed: false,
        fence: mintWriterFence('refused'),
        leaseExpiresAt: new Date(existing.leaseExpiresAt).toISOString(),
        currentFence: existing.ownership.writerFence
      };
    const fence = mintWriterFence('memory');
    const leaseExpiresAt = Date.now() + leaseMs;
    this.claims.set(record.runtimeSessionId, {
      ownership: { ...record, writerFence: fence },
      leaseExpiresAt,
      released: false
    });
    this.runToSession.set(record.runId, record.runtimeSessionId);
    return { claimed: true, fence, leaseExpiresAt: new Date(leaseExpiresAt).toISOString() };
  }

  /**
   * F02.1 — the atomic queued-run claim, mirroring PgRunLedgerPort exactly:
   * under one "row lock" the run facts are validated (not-found / terminal /
   * wrong-publication / mapping-less advancing), the writer fence commits,
   * the legal `pending → running` transition lands with its `run.started`
   * event, and the dead holder's in-flight intents demote to
   * external-unknown. Refusals mutate nothing (the in-memory equivalent of
   * the ROLLBACK a writer conflict triggers).
   */
  async claimQueuedRun(
    record: SessionClaimInput,
    options?: {
      readonly leaseMs?: number;
      readonly expectedExecution?: { readonly generation: number; readonly bindingDigest: string };
    }
  ): Promise<QueuedRunClaim> {
    const leaseMs = options?.leaseMs ?? 30_000;
    const run = this.runs.get(record.runId);
    if (!run) return { claimed: false, reason: 'not-found' };
    if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'canceled')
      return { claimed: false, reason: 'terminal' };
    if (
      run.compositionPublicationId !== null &&
      run.compositionPublicationId !== record.publicationId
    )
      return {
        claimed: false,
        reason: 'wrong-publication',
        sealedPublicationId: run.compositionPublicationId
      };
    // Mapping rows survive release (claimWriter never deletes) — a mapped run
    // in any lease state is bridge authority; dead-fence takeover is legal.
    const mapping = this.claims.get(record.runtimeSessionId);
    const mapped = mapping !== undefined && mapping.ownership.runId === record.runId;
    if (run.status !== 'pending' && !mapped) return { claimed: false, reason: 'already-advancing' };
    // The writer claim inside the same "transaction": a live foreign fence
    // refuses everything atomically — nothing above mutated state, so the
    // refusal IS the rollback.
    if (mapping && !mapping.released && mapping.leaseExpiresAt > Date.now())
      return {
        claimed: false,
        reason: 'writer-conflict',
        currentFence: mapping.ownership.writerFence
      };
    const fence = mintWriterFence('memory');
    const leaseExpiresAt = Date.now() + leaseMs;
    this.claims.set(record.runtimeSessionId, {
      ownership: { ...record, writerFence: fence },
      leaseExpiresAt,
      released: false
    });
    this.runToSession.set(record.runId, record.runtimeSessionId);
    let transitioned = false;
    if (run.status === 'pending') {
      run.status = 'running';
      transitioned = true;
      // Event parity with initializeRun: bridged starts are visible on the
      // same monotonic run event tail the UI reads.
      this.events.push(`run:started:${record.runId}`);
    }
    // The dead holder's unsettled intents are unknowable, not retryable.
    for (const row of this.correlations.values()) {
      if (
        row.runId === record.runId &&
        row.dispatchState === 'in-flight' &&
        row.writerFence !== fence
      )
        row.dispatchState = 'external-unknown';
    }
    return {
      claimed: true,
      fence,
      leaseExpiresAt: new Date(leaseExpiresAt).toISOString(),
      ...(options?.expectedExecution
        ? {
            executionSeal: {
              ...options.expectedExecution,
              generation: options.expectedExecution.generation + 1
            }
          }
        : {}),
      transitioned
    };
  }

  async renewWriter(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId'> & {
      readonly writerFence: string;
    },
    leaseMs?: number
  ): Promise<boolean> {
    const claim = this.claims.get(record.runtimeSessionId);
    if (!claim || claim.released || claim.ownership.writerFence !== record.writerFence) {
      this.renewRefusals += 1;
      return false;
    }
    claim.leaseExpiresAt = Date.now() + (leaseMs ?? 30_000);
    return true;
  }

  async isRunCancellationRequested(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId' | 'writerFence'>
  ): Promise<boolean> {
    const claim = this.claims.get(record.runtimeSessionId);
    const status = this.runStatusOf?.(record.runId) ?? this.runs.get(record.runId)?.status;
    return (
      !!claim &&
      !claim.released &&
      claim.ownership.runId === record.runId &&
      claim.ownership.writerFence === record.writerFence &&
      (status === 'canceling' || status === 'canceled')
    );
  }

  async releaseWriter(
    record: Pick<SessionOwnershipRecord, 'runId' | 'runtimeSessionId'> & {
      readonly writerFence: string;
    }
  ): Promise<void> {
    const claim = this.claims.get(record.runtimeSessionId);
    if (claim && claim.ownership.writerFence === record.writerFence) claim.released = true;
  }

  async resolveRunForSession(runtimeSessionId: string): Promise<SessionOwnershipRecord | null> {
    // The durable record, released or not — agent_session_mappings rows keep
    // serving reads after release (the create-vs-resume fact, C10.14).
    return this.claims.get(runtimeSessionId)?.ownership ?? null;
  }

  async beginDispatch(input: {
    readonly ownership: SessionOwnershipRecord;
    readonly callId: string;
    readonly attemptId: string;
    readonly providerOrTool: string;
    readonly toolProposalSeq?: number;
    readonly kind: 'model' | 'tool';
    readonly intent?: import('@keeco/harness').ToolDispatchIntent;
    readonly modelInput?: import('@keeco/harness').ModelDispatchInput;
    readonly deferModelEntry?: boolean;
    readonly continuedFrom?: import('@keeco/harness').NativeInputContinuation;
  }): Promise<BeginDispatchResult> {
    if (
      input.modelInput &&
      (!validModelDispatchInput(input.modelInput) || input.modelInput.entry !== undefined)
    )
      return { state: 'refused', reason: 'dispatch_model_input_invalid' };
    const existing = this.correlations.get(input.callId);
    if (existing) {
      if (existing.dispatchState === 'superseded')
        return { state: 'refused', reason: 'native_model_superseded' };
      if (
        existing.providerOrTool !== input.providerOrTool ||
        existing.kind !== input.kind ||
        (input.intent && JSON.stringify(existing.intent) !== JSON.stringify(input.intent)) ||
        (input.modelInput && !sameModelDispatchInput(existing.modelInput, input.modelInput)) ||
        (existing.modelInput && !input.modelInput)
      )
        return { state: 'refused', reason: 'dispatch_identity_conflict' };
      if (
        input.deferModelEntry &&
        existing.writerFence !== input.ownership.writerFence &&
        existing.receipt === undefined &&
        validNativeModelEntry(existing.modelInput) &&
        existing.modelInput.entry.phase === 'prepared'
      ) {
        existing.modelInput = {
          ...existing.modelInput,
          entry: {
            ...existing.modelInput.entry,
            attempts: existing.modelInput.entry.attempts + 1,
            priorAttempts: [
              ...existing.modelInput.entry.priorAttempts,
              { attemptId: existing.attemptId, writerFence: existing.writerFence ?? null }
            ]
          }
        };
        existing.writerFence = input.ownership.writerFence;
        existing.attemptId = input.attemptId;
        existing.dispatchState = 'in-flight';
        return { state: 'new', fence: input.ownership.writerFence };
      }
      if (existing.dispatchState === 'completed')
        return { state: 'completed', receipt: existing.receipt! };
      if (existing.dispatchState === 'in-flight')
        return { state: 'in-flight', holderFence: existing.writerFence! };
      if (existing.dispatchState === 'external-unknown')
        return { state: 'external-unknown', intentRecordedAt: existing.intentRecordedAt! };
      return { state: 'refused', reason: 'policy refused (fixture)' };
    }
    // P11/V94 mirror: a terminal run row refuses FRESH intents (existing
    // rows replayed above — the external effect already happened).
    if (this.runStatusOf) {
      const status = this.runStatusOf(input.ownership.runId);
      if (status !== undefined && status !== 'running')
        return { state: 'refused', reason: 'run-not-running' };
    }
    if (input.kind === 'tool' && input.toolProposalSeq !== undefined) {
      const seq = input.toolProposalSeq;
      const inputs = await this.loadRunInputs(input.ownership.runId);
      if (
        inputs.some(
          (row) =>
            row.deliveryBoundary === 'tool' &&
            (row.sessionEventSeq === undefined || row.sessionEventSeq > seq)
        )
      )
        return { state: 'refused', reason: 'tool-input-changed' };
    }
    if (input.continuedFrom) {
      const link = input.continuedFrom;
      const old = this.correlations.get(link.callId);
      if (
        !input.deferModelEntry ||
        !input.modelInput ||
        !validNativeInputContinuation(link) ||
        !old ||
        old.kind !== 'model' ||
        !['in-flight', 'external-unknown'].includes(old.dispatchState) ||
        old.receipt ||
        !validNativeModelEntry(old.modelInput) ||
        old.modelInput.entry.phase !== 'prepared' ||
        old.modelInput.requestDigest !== link.requestDigest ||
        [...this.correlations.values()].some(
          (row) =>
            row.callId !== link.callId &&
            row.runId === input.ownership.runId &&
            !['completed', 'superseded'].includes(row.dispatchState)
        )
      )
        return { state: 'refused', reason: 'native_model_continuation_unproven' };
      const inputs = await this.loadRunInputs(input.ownership.runId);
      const seq = (old.modelInput.request.boundary as { seq: number }).seq;
      const accepted = inputs.filter(
        (row) =>
          row.sessionEventSeq !== undefined &&
          row.sessionEventSeq > seq &&
          !row.processedAt &&
          !row.recoveryRequired
      );
      const events = accepted.map(
        (row) => this.table.peek(input.ownership.runtimeSessionId)![row.sessionEventSeq!]!
      );
      if (
        JSON.stringify(accepted.map((row) => row.inputId)) !== JSON.stringify(link.inputIds) ||
        !validNativeInputSuccessor(old.modelInput, input.modelInput, events)
      )
        return { state: 'refused', reason: 'native_model_continuation_inputs_invalid' };
      old.modelInput = {
        ...old.modelInput,
        entry: { ...old.modelInput.entry, supersededBy: input.callId }
      };
      old.dispatchState = 'superseded';
    }
    this.correlations.set(input.callId, {
      runId: input.ownership.runId,
      callId: input.callId,
      attemptId: input.attemptId,
      providerOrTool: input.providerOrTool,
      kind: input.kind,
      ...(input.intent ? { intent: input.intent } : {}),
      ...(input.modelInput
        ? {
            modelInput: {
              ...structuredClone(input.modelInput),
              ...(input.deferModelEntry
                ? {
                    entry: {
                      version: 'native-model-entry-v1' as const,
                      phase: 'prepared' as const,
                      attempts: 1,
                      priorAttempts: [],
                      ...(input.continuedFrom
                        ? { continuedFrom: structuredClone(input.continuedFrom) }
                        : {})
                    }
                  }
                : {})
            }
          }
        : {}),
      dispatchState: 'in-flight',
      writerFence: input.ownership.writerFence,
      intentRecordedAt: new Date().toISOString()
    });
    this.events.push(`begin:new:${input.callId}`);
    return { state: 'new', fence: input.ownership.writerFence };
  }

  async enterModelDispatch(input: {
    ownership: SessionOwnershipRecord;
    callId: string;
    attemptId: string;
    requestDigest: string;
  }): Promise<boolean> {
    const row = this.correlations.get(input.callId);
    const claim = this.claims.get(input.ownership.runtimeSessionId);
    const boundary = row?.modelInput?.request.boundary as
      import('@keeco/harness').NativeModelBoundary | undefined;
    const event = boundary
      ? this.table.peek(input.ownership.runtimeSessionId)?.[boundary.seq]
      : undefined;
    if (
      !claim ||
      claim.released ||
      claim.leaseExpiresAt <= Date.now() ||
      claim.ownership.writerFence !== input.ownership.writerFence ||
      !row ||
      row.attemptId !== input.attemptId ||
      row.writerFence !== input.ownership.writerFence ||
      row.dispatchState !== 'in-flight' ||
      !validNativeModelEntry(row.modelInput) ||
      row.modelInput.entry.phase !== 'prepared' ||
      row.modelInput.requestDigest !== input.requestDigest ||
      !event ||
      nativeModelBoundary([event])?.messageId !== boundary?.messageId
    )
      return false;
    row.modelInput = { ...row.modelInput, entry: { ...row.modelInput.entry, phase: 'entered' } };
    return true;
  }

  async replacePreparedModelInput(input: {
    ownership: SessionOwnershipRecord;
    callId: string;
    expectedDigest: string;
    sourceId: string;
    attemptId?: string;
    modelInput: import('@keeco/harness').ModelDispatchInput;
  }): Promise<boolean> {
    const claim = this.claims.get(input.ownership.runtimeSessionId);
    const row = this.correlations.get(input.callId);
    if (
      !claim ||
      claim.released ||
      claim.leaseExpiresAt <= Date.now() ||
      claim.ownership.writerFence !== input.ownership.writerFence ||
      !row ||
      row.runId !== input.ownership.runId ||
      row.kind !== 'model' ||
      row.receipt ||
      (input.attemptId === undefined
        ? row.writerFence === input.ownership.writerFence
        : row.writerFence !== input.ownership.writerFence ||
          row.attemptId !== input.attemptId ||
          row.dispatchState !== 'in-flight') ||
      !validNativeModelEntry(row.modelInput) ||
      row.modelInput.entry.phase !== 'prepared' ||
      row.modelInput.requestDigest !== input.expectedDigest ||
      (row.modelInput.entry.revisions?.length ?? 0) >= 2 ||
      !validModelDispatchInput(input.modelInput) ||
      input.modelInput.entry !== undefined ||
      !validNativeReferenceRevision(
        row.modelInput.request,
        input.modelInput.request,
        input.sourceId
      )
    )
      return false;
    const { entry, ...previous } = row.modelInput;
    row.modelInput = {
      ...structuredClone(input.modelInput),
      entry: {
        ...entry,
        revisions: [...(entry.revisions ?? []), { sourceId: input.sourceId, input: previous }]
      }
    };
    return true;
  }

  async recordFinishReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt
  ) {
    const seq = record.intent?.finishProposalSeq;
    if (seq === undefined) throw new Error('invalid_finish_proposal');
    return this.recordProvisionalReceipt(record, receipt, seq, cancelledFinishReceipt());
  }

  async recordStreamedReadReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt,
    boundarySeq: number
  ) {
    return this.recordProvisionalReceipt(
      record,
      receipt,
      boundarySeq,
      cancelledStreamedReadReceipt()
    );
  }

  private async recordProvisionalReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt,
    boundarySeq: number,
    cancelled: DispatchReceipt
  ) {
    const saved = this.correlations.get(record.callId)?.receipt;
    const inputs = await this.loadRunInputs(record.runId);
    const changed = inputs.some(
      (row) =>
        row.deliveryBoundary === 'tool' &&
        (row.sessionEventSeq === undefined || row.sessionEventSeq > boundarySeq)
    );
    const actual = saved ?? (changed ? cancelled : receipt);
    await this.recordReceipt(record, actual);
    return actual;
  }

  async recordReceipt(
    record: CallCorrelationRecord & { readonly writerFence: string },
    receipt: DispatchReceipt
  ): Promise<void> {
    const correlation = this.correlations.get(record.callId);
    if (!correlation)
      throw new LateWriteError({
        runId: record.runId,
        callId: record.callId,
        expectedFence: record.writerFence,
        cause: 'row-missing'
      });
    const sessionId = this.runToSession.get(record.runId);
    const claim = sessionId ? this.claims.get(sessionId) : undefined;
    const currentFence = claim?.ownership.writerFence;
    if (!claim || claim.released || currentFence !== record.writerFence)
      throw new LateWriteError({
        runId: record.runId,
        callId: record.callId,
        expectedFence: record.writerFence,
        ...(currentFence !== undefined ? { currentFence } : {}),
        cause: !claim ? 'row-missing' : claim.released ? 'released' : 'fence-mismatch'
      });
    correlation.dispatchState =
      receipt.outcome === 'external-unknown' ? 'external-unknown' : 'completed';
    correlation.receipt = receipt;
    correlation.receiptRecordedAt = new Date().toISOString();
    correlation.receiptAttemptId = record.attemptId;
    if (record.runtimeCallId !== undefined) correlation.runtimeCallId = record.runtimeCallId;
    this.events.push(`receipt:${record.callId}`);
  }

  async settleInterruptedCalls(
    ownership: SessionOwnershipRecord,
    receipts: ReadonlyMap<string, DispatchReceipt>
  ): Promise<void> {
    for (const [callId, receipt] of receipts) {
      const row = this.correlations.get(callId);
      if (!row || row.receipt || row.writerFence === ownership.writerFence) continue;
      row.dispatchState = receipt.outcome === 'external-unknown' ? 'external-unknown' : 'completed';
      row.receipt = receipt;
      row.receiptRecordedAt = new Date().toISOString();
      if (callId.startsWith('tool:')) row.runtimeCallId ??= callId.slice(5);
    }
  }

  async loadCorrelations(
    runId: string,
    callIds?: readonly string[]
  ): Promise<readonly CallCorrelationRecord[]> {
    return this.correlationsOf(runId).filter((call) => !callIds || callIds.includes(call.callId));
  }

  /**
   * P05 mirror of PgRunLedgerPort.recordRunInput: identity first, monotonic
   * inputSeq per run, and a same-inputId replay COMPARED — identical
   * role/content returns the original record, divergent throws
   * RunInputConflictError (never silently re-delivers different text).
   */
  async recordRunInput(input: {
    readonly deliveryBoundary?: 'tool';
    readonly runId: string;
    readonly inputId: string;
    readonly content: string;
    readonly role?: string;
  }): Promise<RunInputResult> {
    const key = `${input.runId}|${input.inputId}`;
    const role = input.role ?? 'user';
    const existing = this.inputs.get(key);
    if (existing) {
      if (existing.deliveryBoundary !== input.deliveryBoundary)
        throw new Error('run_input_delivery_boundary_conflict');
      if (existing.role !== role || existing.content !== input.content) {
        throw new RunInputConflictError({
          runId: input.runId,
          inputId: input.inputId,
          conflict: existing.role !== role ? 'role' : 'content',
          recorded: { role: existing.role, content: existing.content },
          replayed: { role, content: input.content }
        });
      }
      return {
        created: false,
        inputSeq: existing.inputSeq,
        role: existing.role,
        content: existing.content,
        ...(existing.deliveryBoundary ? { deliveryBoundary: existing.deliveryBoundary } : {}),
        ...(existing.sessionEventSeq !== null ? { sessionEventSeq: existing.sessionEventSeq } : {}),
        ...(existing.processedAt !== null ? { processedAt: existing.processedAt } : {})
      };
    }
    const inputSeq = (this.inputSeqByRun.get(input.runId) ?? 0) + 1;
    this.inputSeqByRun.set(input.runId, inputSeq);
    this.inputs.set(key, {
      runId: input.runId,
      inputId: input.inputId,
      inputSeq,
      role,
      content: input.content,
      ...(input.deliveryBoundary ? { deliveryBoundary: input.deliveryBoundary } : {}),
      sessionEventSeq: null,
      acceptedAt: null,
      processedAt: null,
      createdAt: new Date().toISOString()
    });
    this.events.push(`input:recorded:${input.inputId}`);
    return {
      created: true,
      inputSeq,
      role,
      content: input.content,
      ...(input.deliveryBoundary ? { deliveryBoundary: input.deliveryBoundary } : {})
    };
  }

  /**
   * P05/S01–S03 mirror of the PG accept transaction: tenant check, mapping
   * fence + lease liveness (LateWriteError), the stored-count CAS
   * (session-seq-stale with the fresh count), the unique-slot event insert,
   * and the acceptance receipt on the input row — one visible commit. The
   * stored log is the shared {@link FixtureSessionTable} (one physical
   * `agent_session_logs`), so a committed accept is immediately visible to
   * the persistence backend's stat/read — exactly the PG visibility the P06
   * loop-path handoff adopts against.
   */
  async acceptRunInput(input: AcceptRunInputInput): Promise<AcceptRunInputResult> {
    const event = input.event as {
      type?: string;
      seq?: number;
      data?: { source?: { kind?: string; inputId?: string } };
    };
    if (
      event.type !== 'user/message' ||
      event.seq !== input.expectedSessionEventCount ||
      event.data?.source?.kind !== 'user' ||
      event.data.source.inputId !== input.inputId
    ) {
      throw new Error(
        `accept input ${input.inputId} on run ${input.runId}: event envelope must be user/message` +
          ` at seq ${String(input.expectedSessionEventCount)} carrying this inputId`
      );
    }
    const row = this.inputs.get(`${input.runId}|${input.inputId}`);
    if (!row)
      throw new AcceptRunInputRefusalError({
        runId: input.runId,
        runtimeSessionId: input.runtimeSessionId,
        inputId: input.inputId,
        reason: 'run-input-missing'
      });
    const claim = this.claims.get(input.runtimeSessionId);
    if (claim && claim.ownership.tenantId !== input.tenantId)
      throw new AcceptRunInputRefusalError({
        runId: input.runId,
        runtimeSessionId: input.runtimeSessionId,
        inputId: input.inputId,
        reason: 'tenant-mismatch',
        mappingTenantId: claim.ownership.tenantId
      });
    if (!claim)
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        cause: 'row-missing'
      });
    if (claim.ownership.writerFence !== input.writerFence)
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        currentFence: claim.ownership.writerFence,
        cause: 'fence-mismatch'
      });
    if (claim.released)
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        cause: 'released'
      });
    if (claim.leaseExpiresAt <= Date.now())
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        cause: 'lease-expired'
      });
    const log = this.table.peek(input.runtimeSessionId);
    if (!log)
      throw new AcceptRunInputRefusalError({
        runId: input.runId,
        runtimeSessionId: input.runtimeSessionId,
        inputId: input.inputId,
        reason: 'session-log-missing'
      });
    if (row.sessionEventSeq !== null) {
      const stored = log[row.sessionEventSeq] as
        { type?: string; data?: { source?: { inputId?: string } } } | undefined;
      if (stored?.type !== 'user/message' || stored.data?.source?.inputId !== input.inputId)
        throw new AcceptRunInputRefusalError({
          runId: input.runId,
          runtimeSessionId: input.runtimeSessionId,
          inputId: input.inputId,
          reason: 'session-event-conflict'
        });
      return {
        inputSeq: row.inputSeq,
        sessionEventSeq: row.sessionEventSeq,
        replay: true,
        nextSessionEventCount: log.length
      };
    }
    // The one-shot accept gate: hold the fresh path inside its transaction
    // window so a test can move the live loop (or a concurrent fenced writer)
    // underneath the awaiting bridge (P06 steering/divergence scenarios).
    if (this.acceptGate !== null && this.acceptGate.inputId === input.inputId) {
      const gate = this.acceptGate;
      this.acceptGate = null;
      await gate.gate;
      if (gate.mode === 'inject-foreign') {
        // A concurrent fenced writer commits a foreign user/message at the
        // stored tail during the window: the caller's CAS must now refuse.
        log.push(
          fixtureUserEvent(log.length, `foreign-${input.inputId}`, 'concurrent fenced writer')
        );
        this.events.push(`input:foreign:${input.inputId}`);
        throw new AcceptRunInputRefusalError({
          runId: input.runId,
          runtimeSessionId: input.runtimeSessionId,
          inputId: input.inputId,
          reason: 'session-seq-stale',
          actualEventCount: log.length
        });
      }
    }
    if (log.length !== input.expectedSessionEventCount)
      throw new AcceptRunInputRefusalError({
        runId: input.runId,
        runtimeSessionId: input.runtimeSessionId,
        inputId: input.inputId,
        reason: 'session-seq-stale',
        actualEventCount: log.length
      });
    if (log[input.expectedSessionEventCount] !== undefined)
      throw new AcceptRunInputRefusalError({
        runId: input.runId,
        runtimeSessionId: input.runtimeSessionId,
        inputId: input.inputId,
        reason: 'session-event-conflict'
      });
    log[input.expectedSessionEventCount] = input.event as unknown as SessionEvent;
    row.sessionEventSeq = input.expectedSessionEventCount;
    row.acceptedAt = new Date().toISOString();
    this.events.push(`input:accepted:${input.inputId}`);
    return {
      inputSeq: row.inputSeq,
      sessionEventSeq: input.expectedSessionEventCount,
      replay: false,
      nextSessionEventCount: log.length
    };
  }

  /**
   * P05 mirror of the fenced processing receipt: the mapping must still be
   * held live by this fence; a missing or already-processed input is a no-op
   * returning false. (Replaces the unfenced markInputDelivered.) The
   * one-shot {@link failAcknowledgeOnce} knob simulates the S01
   * crash-after-commit window: the accept landed durably, the receipt never
   * did — the input row stays accepted-but-unprocessed for the next holder.
   */
  async acknowledgeInputProcessed(input: {
    readonly runId: string;
    readonly runtimeSessionId: string;
    readonly inputId: string;
    readonly writerFence: string;
  }): Promise<boolean> {
    if (this.failAcknowledgeOnce.delete(input.inputId))
      throw new Error(
        `simulated crash after commit: the processing receipt for input ${input.inputId} never landed (fixture)`
      );
    const row = this.inputs.get(`${input.runId}|${input.inputId}`);
    if (!row || row.processedAt !== null) return false;
    const claim = this.claims.get(input.runtimeSessionId);
    if (!claim)
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        cause: 'row-missing'
      });
    if (claim.ownership.writerFence !== input.writerFence)
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        currentFence: claim.ownership.writerFence,
        cause: 'fence-mismatch'
      });
    if (claim.released)
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        cause: 'released'
      });
    if (claim.leaseExpiresAt <= Date.now())
      throw new LateWriteError({
        runId: input.runId,
        expectedFence: input.writerFence,
        cause: 'lease-expired'
      });
    if (
      !foldInputProcessing(
        this.table.peek(input.runtimeSessionId)?.filter(Boolean) ?? []
      ).completed.has(input.inputId)
    )
      return false;
    row.processedAt = new Date().toISOString();
    this.events.push(`input:processed:${input.inputId}`);
    return true;
  }

  /** Ordered as recovery reads them back: input_seq (P05 real arrival order). */
  async loadRunInputs(runId: string): Promise<readonly RunInputRecord[]> {
    return [...this.inputs.values()]
      .filter((row) => row.runId === runId)
      .map((row) => ({
        inputId: row.inputId,
        inputSeq: row.inputSeq,
        role: row.role,
        content: row.content,
        ...(row.deliveryBoundary ? { deliveryBoundary: row.deliveryBoundary } : {}),
        ...(row.sessionEventSeq !== null ? { sessionEventSeq: row.sessionEventSeq } : {}),
        ...(row.acceptedAt !== null ? { acceptedAt: row.acceptedAt } : {}),
        ...(row.processedAt !== null ? { processedAt: row.processedAt } : {}),
        createdAt: row.createdAt
      }))
      .sort((a, b) => a.inputSeq - b.inputSeq);
  }
}

/** The governed ModelClient the route dispatches to; records every call. */
export class ScriptedGovernedClient implements ModelClient {
  readonly id = 'governed-scripted';
  readonly calls: ModelGenerateRequest[] = [];
  constructor(private readonly trace: string[]) {}
  async generate(request: ModelGenerateRequest): Promise<ModelResponse> {
    this.calls.push(request);
    this.trace.push('provider');
    request.onDelta?.({ text: 'governed reply' });
    return {
      content: 'governed reply',
      toolCalls: [],
      usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 }
    };
  }
}

/**
 * A one-flight-at-a-time gated client (F03/F02.3 suites): generate() blocks
 * until release() so a test can move the durable world (fences, holds,
 * settlements) while one dispatch sits between its intent and its receipt —
 * the exact late-write / late-settlement window.
 */
export class GatedGovernedClient implements ModelClient {
  readonly id = 'governed-gated';
  readonly calls: ModelGenerateRequest[] = [];
  private resolveGate: (() => void) | null = null;
  private inFlightCount = 0;
  constructor(private readonly trace: string[]) {}
  get inFlight(): boolean {
    return this.inFlightCount > 0;
  }
  release(): void {
    this.resolveGate?.();
    this.resolveGate = null;
  }
  async generate(request: ModelGenerateRequest): Promise<ModelResponse> {
    this.calls.push(request);
    this.trace.push('provider');
    this.inFlightCount += 1;
    try {
      await new Promise<void>((resolve) => {
        this.resolveGate = resolve;
      });
    } finally {
      this.inFlightCount -= 1;
    }
    return {
      content: 'gated reply',
      toolCalls: [],
      usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8 }
    };
  }
}

/** A valid InvocationContext for one governed dispatch (model call: tool null). */
export function invocationFor(
  ownership: SessionOwnershipRecord,
  callId: string
): InvocationContext {
  return {
    runId: ownership.runId,
    callId,
    attemptId: `attempt:${callId}`,
    generation: 1,
    bindingDigest: null,
    principal: {
      tenantId: ownership.tenantId,
      workspaceId: ownership.workspaceId ?? '',
      subjectId: 'subject-v57',
      subjectKind: 'user',
      source: 'trusted-local'
    },
    modelIdentifier: null,
    modelCatalogId: null,
    modelSemanticDigest: null,
    agentReleaseId: null,
    tool: null
  };
}

// --- a REAL dsh session-persistence backend (in-memory storage) -----------

export interface StoredSessionRow {
  header: SessionHeader;
  inheritedEventCount: SessionLogOffset;
  events: SessionEvent[];
  owner: MemorySessionHandle | null;
  revision: number;
}

export class MemorySessionHandle implements SessionHandle {
  private closed = false;
  constructor(
    private readonly backend: MemorySessionPersistence,
    readonly id: SessionId,
    readonly access: SessionAccess
  ) {}

  private row(): StoredSessionRow {
    const row = this.backend.rows.get(String(this.id));
    if (!row) throw new SessionPersistenceNotFoundError(this.id);
    return row;
  }

  get header(): SessionHeader {
    return this.row().header;
  }

  get inheritedEventCount(): SessionLogOffset {
    return this.row().inheritedEventCount;
  }

  private assertOpen(operation: string): void {
    if (this.closed) throw new SessionHandleClosedError(this.id, operation);
  }

  async read(offset?: number, length?: number): Promise<SessionHandleReadResult> {
    this.assertOpen('read');
    const row = this.row();
    const from = Math.max(0, offset ?? 0);
    const until = length === undefined ? undefined : from + length;
    return {
      eventState: 'detached',
      events: row.events.slice(from, until).map((event) => structuredClone(event) as SessionEvent)
    };
  }

  async append(events: readonly SessionEvent[]): Promise<void> {
    this.assertOpen('append');
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'append');
    const row = this.row();
    if (row.owner !== this) throw new SessionOwnershipLostError(this.id);
    const batch = materializeAppendBatch(events);
    assertContiguous(this.id, batch as readonly SessionEvent[], row.events.length);
    row.events.push(...batch);
    row.revision += 1;
  }

  async flush(): Promise<void> {
    this.assertOpen('flush');
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'flush');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.access === 'write') {
      const row = this.backend.rows.get(String(this.id));
      if (row?.owner === this) row.owner = null;
    }
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/**
 * A faithful in-memory backend: single-writer ownership, contiguity, and the
 * package's own create/append materialization validators — so the upstream
 * agent-loop's create/resume paths exercise the REAL persistence protocol.
 */
export class MemorySessionPersistence extends SessionPersistence {
  readonly rows = new Map<string, StoredSessionRow>();
  /**
   * P06 post-commit cursor syncs observed through
   * `observeExternalAppend`, newest last (`${sessionId}:${throughSeq}`) —
   * the bridge calls it between the accept commit and the live-log adoption.
   */
  readonly externalObservations: string[] = [];
  /** Session ids whose NEXT `session/flush` checkpoint throws (dispose suites). */
  readonly failFlushFor = new Set<string>();
  private readonly table: FixtureSessionTable;

  constructor(ctx: Context, options: { table?: FixtureSessionTable } = {}) {
    super(ctx);
    this.table = options.table ?? new FixtureSessionTable();
  }

  private snapshotOf(row: StoredSessionRow): SessionPersistenceSnapshot {
    return {
      header: row.header,
      revision: SessionPersistenceRevision(`memory:${row.revision}`),
      eventCount: row.events.length
    };
  }

  async create(
    header: SessionHeader,
    options?: SessionPersistenceCreateOptions
  ): Promise<SessionHandle> {
    const key = String(header.id);
    if (this.rows.has(key)) throw new SessionAlreadyExistsError(header.id);
    const meta = materializeCreateHeader(header);
    const row: StoredSessionRow = {
      header: meta,
      inheritedEventCount: (options?.inheritedEventCount ?? 0) as SessionLogOffset,
      // The ONE physical stored log: the ledger's accept transaction
      // and this backend read and write the same event array, exactly as
      // SqlSessionPersistence and the run ledger share agent_session_logs.
      events: this.table.ensure(key),
      owner: null,
      revision: 0
    };
    this.rows.set(key, row);
    const handle = new MemorySessionHandle(this, meta.id, 'write');
    row.owner = handle;
    return handle;
  }

  async open(id: SessionId, access: SessionAccess): Promise<SessionHandle> {
    const key = String(id);
    const row = this.rows.get(key);
    if (!row) throw new SessionPersistenceNotFoundError(id);
    assertStoredId(id, row.header);
    const handle = new MemorySessionHandle(this, row.header.id, access);
    if (access === 'write') {
      if (row.owner) throw new SessionAlreadyOwnedError(id);
      row.owner = handle;
    }
    return handle;
  }

  async flush(): Promise<void> {
    // In-memory appends are visible immediately; there is nothing to barrier.
  }

  async stat(id: SessionId): Promise<SessionPersistenceSnapshot | undefined> {
    const row = this.rows.get(String(id));
    return row ? this.snapshotOf(row) : undefined;
  }

  async list(): Promise<readonly SessionPersistenceSnapshot[]> {
    return [...this.rows.values()].map((row) => this.snapshotOf(row));
  }

  /**
   * P06: an external fenced writer committed through `throughSeq`. The shared
   * table already holds those events (the row's array grew in place), so the
   * write-behind buffer needs no eager pruning — the flush checkpoint's own
   * filter (`event.seq >= row.events.length`) already bounds every batch by
   * the externally committed tail. A count beyond the stored tail is a loud
   * divergence, never a silent skip.
   */
  observeExternalAppend(id: SessionId, throughSeq: number): void {
    this.externalObservations.push(`${String(id)}:${String(throughSeq)}`);
    const row = this.rows.get(String(id));
    if (!row) return;
    if (throughSeq > row.events.length)
      throw new Error(
        `observed external append through seq ${String(throughSeq)} but stored session ${String(id)} holds ${String(row.events.length)} events`
      );
  }
}

/**
 * A Cordis plugin mounting one MemorySessionPersistence under the given entry
 * name; every mounted backend lands in `backends` for test-side observation.
 * Pass the SAME {@link FixtureSessionTable} the MemoryRunLedger commits into
 * (P06): one physical stored log behind both sides of the run path.
 *
 * The plugin is the upstream durability bridge, not just the service: the
 * dsh-session contract ("Sessions remain in memory unless a persistence
 * backend is added… durable storage is layered on by a persistence plugin
 * that subscribes to the `session/event` feed") routes LIVE post-publication
 * events to storage through listeners — the agent loop itself persists only
 * the PRE-publication suffix through its write handle (`appendUnstoredSuffix`).
 * Here `session/event` buffers per live session and `session/flush` — the
 * store's THE durability checkpoint — commits the buffered suffix into the
 * stored row: append is best-effort, flush is the barrier. Sessions this
 * backend never stored (no row) and events the stored log already covers are
 * ignored; a session disposed without flushing loses its buffer, exactly as
 * a crashed write-behind that never materialized never existed.
 */
export function createMemoryPersistencePlugin(
  name: string,
  backends: MemorySessionPersistence[],
  table: FixtureSessionTable
): Plugin {
  return {
    name,
    apply(ctx: Context) {
      const backend = new MemorySessionPersistence(ctx, { table });
      backends.push(backend);
      const buffered = new WeakMap<object, SessionEvent[]>();
      ctx.on('session/event', (session: { id: unknown }, event: SessionEvent) => {
        const row = backend.rows.get(String(session.id));
        // Only sessions this backend stored (the loop's create/resume paths)
        // and only events beyond the stored cursor. The cursor is the SHARED
        // array's length, so a ledger-side acceptRunInput commit or an
        // external fenced writer already covers those seqs — never re-buffer.
        if (!row || event.seq < row.events.length) return;
        const pending = buffered.get(session) ?? [];
        pending.push(event);
        buffered.set(session, pending);
      });
      ctx.on('session/flush', async (session: { id: unknown }) => {
        const row = backend.rows.get(String(session.id));
        const pending = buffered.get(session);
        if (!row || !pending || pending.length === 0) return;
        // P06 dispose suites: a durability checkpoint that fails must surface
        // through SessionStore.flush — drainSession collects the rejection.
        if (backend.failFlushFor.has(String(session.id)))
          throw new Error(
            `simulated durability checkpoint failure for session ${String(session.id)} (fixture)`
          );
        const next = row.events.length;
        const batch = pending.filter((event) => event.seq >= next);
        if (batch.length === 0) return;
        assertContiguous(row.header.id, batch, next);
        row.events.push(...(structuredClone(batch) as SessionEvent[]));
        row.revision += 1;
        buffered.set(
          session,
          pending.filter((event) => event.seq < next)
        );
      });
    }
  };
}
