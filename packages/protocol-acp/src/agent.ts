import {
  PROTOCOL_VERSION,
  RequestError,
  agent,
  methods,
  ndJsonStream
} from '@agentclientprotocol/sdk';
import type {
  AgentApp,
  AgentConnection,
  CancelNotification,
  CloseSessionRequest,
  CloseSessionResponse,
  ContentBlock,
  InitializeRequest,
  InitializeResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  NewSessionRequest,
  NewSessionResponse,
  PromptRequest,
  PromptResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SessionNotification,
  Stream,
  ToolCallStatus,
  ToolKind
} from '@agentclientprotocol/sdk';
import type {
  AgentRunService,
  CallRecord,
  DriverTranscriptEntry,
  RunHistoryReference,
  RunHistoryReader,
  RunRecord,
  RunStore
} from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { referenceOfRun, referencesDigest } from '@keeco/agent-runtime';
import type { AcpAuthorizationPort, AcpTransportPrincipal } from './authz.js';
import { acpScopeKey, executionPrincipalFromTransport } from './authz.js';
import {
  AcpAdmissionAuthority,
  admissionPrincipalOf,
  type AcpAdmissionGrant
} from './admission.js';
import {
  agentTurnDigest,
  agentTurnSubmitKey,
  externalId,
  isAbsolutePath,
  isTerminalRunStatus,
  promptTextOf,
  sleep,
  stopReasonOfRun,
  chunkOutput
} from './mapping.js';
import type { AcpProtocolStore } from './store.js';
import { ACP_ERROR, ACP_PROTOCOL_VERSION } from './types.js';
import type {
  AcpConnectionRecord,
  AcpObservationSink,
  AcpScope,
  AcpSessionRecord,
  AcpStopReason,
  AcpTurnRecord
} from './types.js';
import { isTerminalTurnState } from './types.js';
import { ACP_TRANSPORT_DEFAULTS, boundedLineLength } from './transport.js';

/**
 * ACP v1 AGENT role: serves external ACP clients through the
 * official SDK stable app. One SDK AgentApp per connection (the SDK mints a
 * fresh AgentContext per inbound request, so per-connection state lives in
 * closures, never in context identity). Every prompt turn claims an atomic
 * per-session slot and binds to ONE real AgentRunService/RunStore run with a
 * deterministic idempotency key — no run reuse across turns, no echo
 * pretend-agent, no memory-only transcript: turn facts land in the protocol
 * store, run facts in the run ledger.
 */

export interface AcpAgentProfile {
  /** Stable key of the published agent this process serves. */
  readonly agentKey: string;
  /** Tool set submitted with every run (run-declared tool policy). */
  readonly tools: readonly string[];
  /** E01 installed-agent context pinned by the publication; null = free runs. */
  readonly agent: { readonly agentId: string; readonly installationId: string } | null;
}

export interface AcpAgentRoleConfig {
  readonly agentInfo: { readonly name: string; readonly title?: string; readonly version: string };
  readonly profile: AcpAgentProfile;
  readonly pollIntervalMs?: number;
  readonly maxLineBytes?: number;
  /**
   * Bound on how long close() waits for in-flight request handlers to finish
   * (their abort-aware followers throw the honest unknown-outcome errors,
   * which the SDK must still be able to DELIVER). Default 5000ms.
   */
  readonly closeGraceMs?: number;
  /** Local turn policy timeout (a REAL run cancel); null = run-budget-bound only. */
  readonly turnTimeoutMs?: number | null;
  /** App-owned dispatch pump, called after a durable accept (non-blocking). */
  readonly kickExecution?: () => void;
  readonly makeSessionId?: (seed: string) => string;
  readonly now?: () => Date;
}

/**
 * US11 inbound peer-protocol entry projection (migration map §2, the ACP half
 * of the A2A/ACP row): every durably accepted editor turn projects into the
 * unified Session for its ACP conversation — the turn's run binds as a CHILD
 * run (an inbound editor turn never competes for the human mainline's single
 * live-root slot) and the conversation converges on one Session keyed by the
 * (agent, admission scope, protocol session) composite. The protocol adapter
 * keeps its own turn/run facts; this port carries product identity only.
 * Failure discipline (same as `AgentRuntimeTrigger.record` / the A2A entry):
 * a projection failure throws AFTER the durable turn↔run binding, so the
 * protocol request fails honestly and the retry — or restart recovery, which
 * re-projects every open turn — converges idempotently.
 */
export interface AcpSessionProjection {
  projectEditorTurn(input: {
    readonly run: { readonly id: string; readonly tenantId: string; readonly workspaceId: string };
    readonly agentKey: string;
    readonly agent: { readonly agentId: string; readonly installationId: string } | null;
    readonly sessionKey: string;
    readonly sessionId: string;
    /** Unambiguous admission-scope encoding (`acpScopeKey` of the session scope). */
    readonly scopeKey: string;
    readonly ownerSubject: { readonly kind: 'user' | 'service'; readonly id: string };
    readonly prompt: string;
  }): Promise<void>;
}

export interface AcpAgentRoleDeps {
  /** REQUIRED: trusted auth port; principals never come from the stream. */
  readonly authorization: AcpAuthorizationPort;
  /** REQUIRED: the real run ledger service. */
  readonly runService: AgentRunService;
  /** REQUIRED: run store for reads/events. */
  readonly runStore: RunStore;
  /** REQUIRED: protocol fact store. */
  readonly protocolStore: AcpProtocolStore;
  /**
   * E01 H1 public port (`createRunHistoryReader(runStore)`): the single
   * authority for prior-run history. Present = multi-turn turns submit with
   * validated run-history REFERENCES (role-preserving transcripts, never
   * protocol text copies) and session/load projects from the ledger.
   * Absent = single-turn sessions still work, but a turn with run-bound
   * priors is REFUSED (never a silent empty-history continuation) and
   * loadSession is not advertised.
   */
  readonly history?: RunHistoryReader | null;
  /**
   * The tenant/workspace of the injected runService (bootstrap fact). When
   * set, connections whose principal lives in another scope are refused —
   * per-operation scope consistency the adapter can check on its own. The
   * service's own scope field is private (see P25c.md gaps).
   */
  readonly executionScope?: { readonly tenantId: string; readonly workspaceId: string } | null;
  /**
   * B08 single-loop routing (I-12 either/or; §27.3 R09.2): called after a
   * durable accept. 'bridge' → the orchestrator's DSH loop advances the run;
   * 'legacy' → the ledger loop as before; 'unrouted' → refused or awaiting a
   * matching execution owner, never a silent legacy handoff. Absent = always
   * legacy.
   */
  readonly routeRun?: (run: {
    readonly id: string;
    readonly tenantId: string;
  }) => Promise<'bridge' | 'legacy' | 'unrouted'>;
  /**
   * P11/V94 cancel convergence for bridge-served runs in THIS process: after
   * the durable runService.cancel flips the row terminal, this stops the
   * bridged agent loop promptly and releases its orchestrator bookkeeping
   * (an unarmed bridged run has no settlement watcher to clean it up, and an
   * armed one would otherwise wait for the loop's next dispatch refusal).
   * Best-effort beside the authoritative row: absent or false (run not held
   * here) never fails the protocol cancel — a remote holder converges
   * through the ledger's beginDispatch `run-not-running` refusal.
   */
  readonly cancelBridgedRun?: (runId: string) => Promise<boolean>;
  /**
   * C4 admission (P01c §4 ACP): stdio connections present a host-minted,
   * protocol-stream-unforgeable admission handle that resolves to the acting
   * subject (with credential refs / user-session reference). With
   * `required: true` a connection without a handle is refused — a local
   * stdio process is NOT a trusted principal by itself.
   */
  readonly admission?: {
    readonly authority: AcpAdmissionAuthority;
    readonly required?: boolean;
  } | null;
  /**
   * US11 unified-Session projection port: after the durable turn↔run binding
   * (prompt path, crash-window resubmit and restart recovery alike) the turn
   * projects into the neutral Session for this ACP conversation. Absent = no
   * projection (protocol facts only, pre-US11 behavior). A failure throws
   * after the durable accept; the next attempt or recovery re-projects
   * idempotently.
   */
  readonly sessionProjection?: AcpSessionProjection | null;
  readonly config: AcpAgentRoleConfig;
  readonly observe?: AcpObservationSink | null;
}

interface LiveSession {
  readonly sessionKey: string;
  activeTurnId: string | null;
}

/** Follow outcome before mapping to a protocol response. */
type TurnOutcome =
  { outcome: 'settled'; run: RunRecord; stopReason: AcpStopReason } | { outcome: 'aborted' };

/** Maps a terminal run onto the turn facts (shared by prompt path + recovery). */
async function settleTurnFromRun(
  store: AcpProtocolStore,
  turn: AcpTurnRecord,
  run: RunRecord,
  now: Date
): Promise<void> {
  await store.updateTurn({
    turnId: turn.turnId,
    state:
      run.status === 'succeeded' ? 'succeeded' : run.status === 'canceled' ? 'cancelled' : 'failed',
    stopReason: stopReasonOfRun(run),
    outputText: run.output ?? null,
    failureDetail: run.failure ? `${run.failure.code}: ${run.failure.message}` : null,
    now
  });
}

export class AcpAgentRole {
  private readonly deps: AcpAgentRoleDeps;
  private readonly now: () => Date;
  private readonly makeSessionIdFn: (seed: string) => string;
  private readonly connections = new Set<AcpAgentConnection>();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly abortController = new AbortController();
  private closed = false;
  private closing: Promise<void> | null = null;

  constructor(deps: AcpAgentRoleDeps) {
    this.deps = deps;
    this.now = deps.config.now ?? (() => new Date());
    this.makeSessionIdFn =
      deps.config.makeSessionId ??
      ((seed) => externalId('acps', seed, `${Math.random()}${Date.now()}`));
  }

  isClosed(): boolean {
    return this.closed;
  }

  abortSignal(): AbortSignal {
    return this.abortController.signal;
  }

  pollInterval(): number {
    return this.deps.config.pollIntervalMs ?? ACP_TRANSPORT_DEFAULTS.pollIntervalMs;
  }

  mintSessionId(seed: string): string {
    return this.makeSessionIdFn(seed);
  }

  /** Registers an in-flight handler so close() waits for it to settle. */
  track<T>(promise: Promise<T>): Promise<T> {
    this.inflight.add(promise);
    void promise
      .catch(() => undefined)
      .finally(() => this.inflight.delete(promise))
      .catch(() => undefined);
    return promise;
  }

  forget(connection: AcpAgentConnection): void {
    this.connections.delete(connection);
  }

  /**
   * Authenticates a new inbound connection and persists the connection fact
   * BEFORE any protocol method is served. Identity precedence: a
   * host-minted admission handle resolves to its subject through the
   * admission authority — the protocol stream had no say in it; only without
   * a handle does the trusted metadata port run, and when admission is
   * REQUIRED a handleless connection is refused outright (a local stdio
   * process is not a trusted principal by itself). A null principal may
   * still initialize (protocol handshake) but every session method fails
   * authRequired — there is no anonymous session path.
   */
  async openConnection(input: {
    transport: string;
    metadata: Readonly<Record<string, string>>;
    /** Host-minted opaque admission handle (out-of-band, single connection). */
    admission?: { readonly handle: string };
  }): Promise<AcpAgentConnection> {
    if (this.closed)
      throw new RequestError(ACP_ERROR.ADMISSION_CLOSED, 'ACP agent role admission is closed');
    const admissionDeps = this.deps.admission ?? null;
    let admissionGrant: AcpAdmissionGrant | null = null;
    let principal: AcpTransportPrincipal | null = null;
    if (input.admission !== undefined) {
      if (!admissionDeps) {
        this.deps.observe?.observe({ kind: 'admission-refused', reason: 'admission-unavailable' });
        throw new RequestError(
          ACP_ERROR.FORBIDDEN,
          'an admission handle was presented but no admission authority is wired (fail closed)',
          { reason: 'admission-unavailable' }
        );
      }
      const claimed = admissionDeps.authority.claim(input.admission.handle);
      if (!claimed.ok) {
        this.deps.observe?.observe({ kind: 'admission-refused', reason: claimed.reason });
        throw RequestError.authRequired(
          { reason: claimed.reason },
          `admission handle refused (${claimed.reason})`
        );
      }
      admissionGrant = claimed.grant;
      principal = admissionPrincipalOf(claimed.grant);
    } else if (admissionDeps?.required === true) {
      this.deps.observe?.observe({ kind: 'admission-refused', reason: 'admission-required' });
      throw RequestError.authRequired(
        { reason: 'admission-required' },
        'this adapter requires a host admission handle; a local stdio process is not a trusted principal by itself'
      );
    }
    if (admissionGrant === null) {
      try {
        principal = await this.deps.authorization.authenticate({
          transport: input.transport,
          metadata: input.metadata
        });
      } catch (error) {
        // Fail closed: an auth dependency failure refuses the whole connection.
        throw new RequestError(
          ACP_ERROR.FORBIDDEN,
          'authentication dependency failed (fail closed)',
          {
            detail: error instanceof Error ? error.message : String(error)
          }
        );
      }
    }
    const revokeClaimedAdmission = (): void => {
      if (admissionGrant !== null && admissionDeps) {
        admissionDeps.authority.revoke(admissionGrant.handle);
      }
    };
    if (this.closed) {
      revokeClaimedAdmission();
      throw new RequestError(ACP_ERROR.ADMISSION_CLOSED, 'ACP agent role admission is closed');
    }
    // Per-connection scope consistency: this role is bound to ONE
    // scoped run service; a principal from another tenant/workspace would
    // submit runs into the wrong ledger scope, so it is refused outright.
    const bound = this.deps.executionScope ?? null;
    if (
      principal &&
      bound &&
      (principal.tenantId !== bound.tenantId || principal.workspaceId !== bound.workspaceId)
    ) {
      revokeClaimedAdmission();
      throw new RequestError(
        ACP_ERROR.FORBIDDEN,
        'connection principal belongs to another execution scope; this adapter serves one scoped run service',
        { tenantId: bound.tenantId, workspaceId: bound.workspaceId }
      );
    }
    return this.track(
      (async () => {
        let record: AcpConnectionRecord;
        try {
          record = await this.deps.protocolStore.openConnection({
            role: 'agent',
            scope: principal
              ? {
                  tenantId: principal.tenantId,
                  workspaceId: principal.workspaceId,
                  ownerSubjectKind: principal.kind,
                  ownerSubjectId: principal.id
                }
              : {
                  tenantId: '__unauthenticated__',
                  workspaceId: '__unauthenticated__',
                  ownerSubjectKind: 'user',
                  ownerSubjectId: '__unauthenticated__'
                },
            peerId: null,
            transport: input.transport,
            now: this.now()
          });
        } catch (error) {
          revokeClaimedAdmission();
          throw error;
        }
        if (this.closed) {
          revokeClaimedAdmission();
          await this.deps.protocolStore.closeConnection({
            connectionId: record.connectionId,
            now: this.now()
          });
          throw new RequestError(ACP_ERROR.ADMISSION_CLOSED, 'ACP agent role admission is closed');
        }
        if (admissionGrant !== null && admissionDeps) {
          const boundAdmission = admissionDeps.authority.bind(
            admissionGrant.handle,
            record.connectionId
          );
          if (!boundAdmission.ok) {
            await this.deps.protocolStore.closeConnection({
              connectionId: record.connectionId,
              now: this.now()
            });
            this.deps.observe?.observe({
              kind: 'admission-refused',
              reason: boundAdmission.reason
            });
            throw RequestError.authRequired(
              { reason: boundAdmission.reason },
              `admission handle refused (${boundAdmission.reason})`
            );
          }
        }
        const connection = new AcpAgentConnection(
          this,
          this.deps,
          record,
          principal,
          admissionGrant !== null ? admissionGrant.handle : null
        );
        this.connections.add(connection);
        this.deps.observe?.observe({
          kind: 'connection-open',
          connectionId: record.connectionId,
          role: 'agent',
          peerId: null
        });
        return connection;
      })()
    );
  }

  /**
   * Restart recovery (P25c items 3-4): reconciles non-terminal agent-role
   * turns from the EXISTING authoritative associations. Crash-window turns
   * (claimed, never submitted) are re-submitted under the deterministic key
   * derived from (sessionKey, turnSeq) — the run ledger dedups, so replicas
   * and restarts can never double-submit a turn. Turns already bound to a
   * run are settled from the run status (immediately when terminal, via a
   * ledger-only background follower otherwise). Nothing is re-sent
   * externally: the run ledger IS the authority.
   */
  async recover(): Promise<{ resubmitted: number; settled: number; refused: number }> {
    const openTurns = await this.deps.protocolStore.listOpenTurns({ role: 'agent' });
    let resubmitted = 0;
    let settled = 0;
    let refused = 0;
    for (const turn of openTurns) {
      const session = await this.deps.protocolStore.getSession(turn.sessionKey);
      if (!session) continue;
      if (turn.runId === null) {
        const outcome = await this.resubmitCrashWindowTurn(turn, session);
        if (outcome === 'refused') refused += 1;
        else if (outcome === 'submitted') resubmitted += 1;
        continue;
      }
      const run = await this.deps.runStore.getRun(turn.runId);
      // US11: re-project BEFORE settlement — a projection failure keeps the
      // turn open (this loop throws), so the next recover() retries the same
      // idempotent projection instead of settling a turn whose Session fact
      // never landed. Already-projected turns converge as no-ops.
      if (run) await this.projectEditorTurn(session, turn, run);
      if (run && isTerminalRunStatus(run.status)) {
        await settleTurnFromRun(this.deps.protocolStore, turn, run, this.now());
        settled += 1;
      } else if (run) {
        // Still active: follow in the background purely to settle the ledger
        // (no connection to emit to). The dispatch pump owns progress.
        void this.followRunUntilTerminal(turn.turnId, turn.runId);
      } else {
        // Ledger row vanished (store split): the honest state is refused,
        // never a fabricated success.
        await this.deps.protocolStore.updateTurn({
          turnId: turn.turnId,
          state: 'refused',
          failureDetail: 'bound run missing from ledger during recovery',
          now: this.now()
        });
        refused += 1;
      }
    }
    return { resubmitted, settled, refused };
  }

  /**
   * US11 unified-Session projection: maps one durably bound editor turn into
   * the neutral Session for its ACP conversation. Module-internal: shared by
   * the connection's turn path, crash-window resubmission and restart
   * recovery — every path that lands a turn↔run binding projects through this
   * single method, so re-deriving the input from persisted facts (session
   * scope, turn prompt) keeps all three lanes identical. The session's scope
   * IS the owning principal's scope (checked at session creation), so the
   * projection owner is never elevated above what admission admitted.
   */
  async projectEditorTurn(
    session: AcpSessionRecord,
    turn: Readonly<Pick<AcpTurnRecord, 'promptText'>>,
    run: { readonly id: string; readonly tenantId: string; readonly workspaceId: string }
  ): Promise<void> {
    const projection = this.deps.sessionProjection;
    if (!projection) return;
    await projection.projectEditorTurn({
      run: { id: run.id, tenantId: run.tenantId, workspaceId: run.workspaceId },
      agentKey: this.deps.config.profile.agentKey,
      agent: this.deps.config.profile.agent,
      sessionKey: session.sessionKey,
      sessionId: session.sessionId,
      scopeKey: acpScopeKey(session.scope),
      ownerSubject: { kind: session.scope.ownerSubjectKind, id: session.scope.ownerSubjectId },
      prompt: turn.promptText
    });
  }

  /**
   * Builds the ordered prior-run history REFERENCES for a turn from the
   * session's own turn→run association facts (never from protocol text
   * copies). Every run-bound prior turn contributes the run's CURRENT
   * reference pin; the E01 reader inside the run service validates each one
   * (scope/owner/settled/generation/version/digest) at submit time — an
   * unsettled or drifted prior run refuses this turn instead of silently
   * continuing with degraded history (plan §2.2: never step over unfinished
   * predecessors).
   */
  /** Module-internal: shared by the connection's prompt path and recovery. */
  async prepareHistory(
    sessionKey: string
  ): Promise<
    | { outcome: 'none' }
    | { outcome: 'ready'; references: RunHistoryReference[]; digest: string }
    | { outcome: 'refused'; reason: string; message: string }
  > {
    const turns = await this.deps.protocolStore.listTurns(sessionKey);
    const references: RunHistoryReference[] = [];
    for (const turn of turns) {
      if (turn.runId === null) continue; // refused/never-submitted: no ledger history
      const run = await this.deps.runStore.getRun(turn.runId);
      if (!run)
        return {
          outcome: 'refused',
          reason: 'history_run_missing',
          message: `prior run ${turn.runId} of turn ${turn.turnSeq} is missing from the ledger; refusing to continue the session on a split store`
        };
      const reference = referenceOfRun(run);
      if (reference) references.push(reference);
      // A run with no valid driver state has no transcript to contribute —
      // the ledger says "nothing was transcribed"; that is a fact, not a gap.
    }
    if (references.length === 0) return { outcome: 'none' };
    if (!this.deps.history)
      return {
        outcome: 'refused',
        reason: 'history_unavailable',
        message:
          'this session has prior runs but no run history authority is wired; refusing an empty-history continuation (fail closed)'
      };
    return { outcome: 'ready', references, digest: referencesDigest(references) };
  }

  private async resubmitCrashWindowTurn(
    turn: AcpTurnRecord,
    session: AcpSessionRecord
  ): Promise<'submitted' | 'refused'> {
    const history = await this.prepareHistory(turn.sessionKey);
    if (history.outcome === 'refused') {
      await this.deps.protocolStore.updateTurn({
        turnId: turn.turnId,
        idempotencyKey: agentTurnSubmitKey(turn.sessionKey, turn.turnSeq),
        state: 'refused',
        failureDetail: `recovery history refused (${history.reason}): ${history.message}`,
        now: this.now()
      });
      return 'refused';
    }
    // The session scope is a persisted fact of the trusted principal that
    // created the session — recovery rebuilds the same execution principal,
    // never an elevated one.
    const principal: AcpTransportPrincipal = {
      kind: session.scope.ownerSubjectKind,
      id: session.scope.ownerSubjectId,
      tenantId: session.scope.tenantId,
      workspaceId: session.scope.workspaceId
    };
    const submission = await this.deps.runService.submit(
      {
        idempotencyKey: agentTurnSubmitKey(turn.sessionKey, turn.turnSeq),
        prompt: turn.promptText,
        tools: [...this.deps.config.profile.tools]
      },
      {
        principal: executionPrincipalFromTransport(principal),
        agent: this.deps.config.profile.agent,
        ...(history.outcome === 'ready' ? { history: { references: history.references } } : {})
      }
    );
    if (submission.outcome === 'refused' || submission.outcome === 'conflict') {
      await this.deps.protocolStore.updateTurn({
        turnId: turn.turnId,
        idempotencyKey: agentTurnSubmitKey(turn.sessionKey, turn.turnSeq),
        state: 'refused',
        failureDetail:
          submission.outcome === 'refused'
            ? `recovery submission refused (${submission.reason}): ${submission.message}`
            : 'recovery submit key exists with a different digest',
        now: this.now()
      });
      return 'refused';
    }
    await this.deps.protocolStore.updateTurn({
      turnId: turn.turnId,
      runId: submission.run.id,
      idempotencyKey: agentTurnSubmitKey(turn.sessionKey, turn.turnSeq),
      ...(history.outcome === 'ready' ? { historyDigest: history.digest } : {}),
      state: 'running',
      now: this.now()
    });
    // US11: durable turn↔run binding first, projection second — a failure
    // here throws with the turn left open, and the next recover() re-derives
    // the same input and re-projects idempotently.
    await this.projectEditorTurn(session, turn, submission.run);
    if (this.deps.routeRun)
      await this.deps.routeRun({ id: submission.run.id, tenantId: submission.run.tenantId });
    this.deps.config.kickExecution?.();
    void this.followRunUntilTerminal(turn.turnId, submission.run.id);
    return 'submitted';
  }

  /** Ledger-only follower: settles the turn record when the run ends. */
  private async followRunUntilTerminal(turnId: string, runId: string): Promise<void> {
    for (;;) {
      if (this.abortController.signal.aborted) return;
      const run = await this.deps.runStore.getRun(runId);
      if (!run) return;
      if (isTerminalRunStatus(run.status)) {
        const turn = await this.deps.protocolStore.getTurn(turnId);
        if (turn && !isTerminalTurnState(turn.state))
          await settleTurnFromRun(this.deps.protocolStore, turn, run, this.now());
        return;
      }
      try {
        await sleep(this.pollInterval(), this.abortController.signal);
      } catch {
        return;
      }
    }
  }

  /**
   * Close (idempotent): stop admission, abort in-flight followers (their
   * prompt requests get an explicit unknown-outcome error — the run keeps
   * running in the ledger; dispose never cancels persisted runs), close live
   * connections and wait for tracked handlers. Borrowed run service/stores
   * are NOT closed here.
   */
  async close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true;
      this.abortController.abort(new Error('acp agent role closed'));
      // Abort-aware followers now throw their honest unknown-outcome errors
      // WHILE their SDK connections can still deliver the responses: wait for
      // the tracked handlers first (bounded — a wedged handler never hangs
      // dispose), then let the queued error responses flush into the pipes
      // (SDK response writes are handler-then continuations) before the
      // connections — and with them the outbound mailboxes — are torn down.
      if (this.inflight.size > 0) {
        const graceMs = this.deps.config.closeGraceMs ?? 5_000;
        await Promise.race([
          Promise.allSettled([...this.inflight]),
          sleep(graceMs, undefined).catch(() => undefined)
        ]);
        await sleep(0, undefined).catch(() => undefined);
        await sleep(0, undefined).catch(() => undefined);
      }
      for (const connection of [...this.connections]) {
        await connection.markClosed('role-close');
      }
    })();
    return this.closing;
  }
}

/**
 * One served ACP client connection. Owns its SDK app + per-connection
 * protocol state (initialize handshake, live session registry). CONNECTION
 * and SESSION records outlive it in the protocol store.
 */
export class AcpAgentConnection {
  private readonly role: AcpAgentRole;
  private readonly deps: AcpAgentRoleDeps;
  private readonly now: () => Date;
  private readonly liveSessions = new Map<string, LiveSession>();
  private initialized: {
    clientInfo: { name: string; version: string } | null;
    protocolVersion: number;
  } | null = null;
  private sdk: AgentConnection | null = null;
  private emitting = true;
  private markedClosed = false;
  private closing: Promise<void> | null = null;
  /** Byte streams this connection owns (set by serveStdio, closed on markClosed). */
  private ownedStreams: {
    output: WritableStream<Uint8Array>;
    input: ReadableStream<Uint8Array>;
  } | null = null;

  constructor(
    role: AcpAgentRole,
    deps: AcpAgentRoleDeps,
    public readonly record: AcpConnectionRecord,
    public readonly principal: AcpTransportPrincipal | null,
    private readonly admissionHandle: string | null = null
  ) {
    this.role = role;
    this.deps = deps;
    this.now = deps.config.now ?? (() => new Date());
  }

  get connectionId(): string {
    return this.record.connectionId;
  }

  /**
   * C4 per-operation revalidation: an admission-bound connection must STILL
   * hold a valid, connection-bound, unexpired handle on every session
   * operation — expiry or revocation takes effect on the very next call.
   */
  private revalidateAdmission(): void {
    if (this.admissionHandle === null) return;
    const admission = this.deps.admission;
    if (!admission)
      throw RequestError.authRequired(
        { reason: 'admission-unavailable' },
        'admission authority is gone (fail closed)'
      );
    const check = admission.authority.revalidate(this.admissionHandle, this.record.connectionId);
    if (!check.ok)
      throw RequestError.authRequired(
        { reason: check.reason },
        `admission no longer valid (${check.reason})`
      );
  }

  /** Serves this connection over byte-level ndjson stdio streams. */
  serveStdio(input: {
    output: WritableStream<Uint8Array>;
    input: ReadableStream<Uint8Array>;
  }): AgentConnection {
    // The SDK's ndjson writable only ever `write`s the underlying output (its
    // close()/abort() path stops the internal mailbox, NOT the peer-facing
    // stream), so THIS side owns closing them — without it the peer's pipe
    // never sees EOF and hangs on a dead connection.
    this.ownedStreams = input;
    return this.serve(
      ndJsonStream(input.output, boundedLineLength(input.input, this.maxLineBytes()))
    );
  }

  /** Serves over an SDK-level stream (in-process loopback or prebuilt). */
  serve(stream: Stream): AgentConnection {
    if (this.markedClosed || this.role.isClosed())
      throw new Error('acp agent connection: refusing to serve a closed connection');
    const app = this.buildApp();
    const sdk = app.connect(stream);
    this.sdk = sdk;
    void sdk.closed
      .then(() => this.markClosed('stream-end'))
      .catch(() => this.markClosed('stream-error'));
    return sdk;
  }

  private maxLineBytes(): number {
    return this.deps.config.maxLineBytes ?? ACP_TRANSPORT_DEFAULTS.maxLineBytes;
  }

  /**
   * Builds the per-connection SDK app. One app per connection: the SDK hands
   * handlers a fresh AgentContext per request, so all per-connection state
   * is captured here in closures over `this`.
   */
  private buildApp(): AgentApp {
    const app = agent({ name: 'keeco-acp-agent' });
    app.onRequest(methods.agent.initialize, (ctx) =>
      this.role.track(this.handleInitialize(ctx.params))
    );
    app.onRequest(methods.agent.session.new, (ctx) =>
      this.role.track(this.handleSessionNew(ctx.params))
    );
    app.onRequest(methods.agent.session.prompt, (ctx) =>
      this.role.track(this.handlePrompt(ctx.params))
    );
    app.onRequest(methods.agent.session.load, (ctx) =>
      this.role.track(this.handleLoad(ctx.params))
    );
    app.onRequest(methods.agent.session.resume, (ctx) =>
      this.role.track(this.handleResume(ctx.params))
    );
    app.onRequest(methods.agent.session.close, (ctx) =>
      this.role.track(this.handleSessionClose(ctx.params))
    );
    app.onRequest(methods.agent.authenticate, () => {
      throw new RequestError(
        RequestError.invalidRequest('').code,
        'no authentication methods are advertised; the transport principal comes from the host handshake',
        { reason: 'no-auth-methods-advertised' }
      );
    });
    app.onNotification(methods.agent.session.cancel, (ctx) => {
      void this.handleCancel(ctx.params).catch(() => undefined);
    });
    return app;
  }

  // ---- handshake -----------------------------------------------------------

  private async handleInitialize(params: InitializeRequest): Promise<InitializeResponse> {
    if (this.initialized)
      throw new RequestError(
        RequestError.invalidRequest('').code,
        'initialize already completed on this connection'
      );
    if (params.protocolVersion !== ACP_PROTOCOL_VERSION)
      throw new RequestError(
        RequestError.invalidRequest('').code,
        `unsupported protocolVersion ${String(params.protocolVersion)}; this agent serves ${ACP_PROTOCOL_VERSION}`,
        { expected: ACP_PROTOCOL_VERSION, received: params.protocolVersion }
      );
    this.initialized = {
      clientInfo: params.clientInfo
        ? {
            name: params.clientInfo.name,
            version: typeof params.clientInfo.version === 'string' ? params.clientInfo.version : ''
          }
        : null,
      protocolVersion: params.protocolVersion
    };
    await this.deps.protocolStore.updateConnectionPeer({
      connectionId: this.record.connectionId,
      peerAgentInfo: this.initialized.clientInfo,
      peerProtocolVersion: params.protocolVersion,
      now: this.now()
    });
    return {
      protocolVersion: PROTOCOL_VERSION,
      // ONLY capabilities actually implemented AND restart-verified. H2:
      // loadSession requires the E01 history authority (ledger projection,
      // tests/acp-protocol.test.ts + tests/acp-recovery.test.ts); without it
      // the capability is honestly NOT advertised.
      agentCapabilities: {
        loadSession: this.deps.history !== null && this.deps.history !== undefined,
        promptCapabilities: {},
        sessionCapabilities: { resume: {}, close: {} }
      },
      agentInfo: {
        name: this.deps.config.agentInfo.name,
        version: this.deps.config.agentInfo.version,
        ...(this.deps.config.agentInfo.title !== undefined
          ? { title: this.deps.config.agentInfo.title }
          : {})
      }
    };
  }

  private requireInitialized(): void {
    if (!this.initialized)
      throw new RequestError(
        ACP_ERROR.UNINITIALIZED,
        'initialize must complete before session methods'
      );
  }

  private requirePrincipal(): AcpTransportPrincipal {
    if (!this.principal)
      throw RequestError.authRequired(
        {},
        'this connection has no authenticated principal; sessions are refused'
      );
    return this.principal;
  }

  private async requireAuthorized(
    principal: AcpTransportPrincipal,
    operation: Parameters<AcpAuthorizationPort['authorize']>[1]
  ): Promise<void> {
    this.revalidateAdmission();
    let decision;
    try {
      decision = await this.deps.authorization.authorize(principal, operation);
    } catch {
      throw new RequestError(ACP_ERROR.FORBIDDEN, 'authorization dependency failed (fail closed)');
    }
    if (!decision.allowed)
      throw new RequestError(ACP_ERROR.FORBIDDEN, 'operation forbidden by policy', {
        code: decision.code
      });
  }

  private scopeOf(principal: AcpTransportPrincipal): AcpScope {
    return {
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      ownerSubjectKind: principal.kind,
      ownerSubjectId: principal.id
    };
  }

  // ---- sessions ------------------------------------------------------------

  private async handleSessionNew(params: NewSessionRequest): Promise<NewSessionResponse> {
    this.requireInitialized();
    const principal = this.requirePrincipal();
    await this.requireAuthorized(principal, { kind: 'session-new' });
    if (typeof params.cwd !== 'string' || !isAbsolutePath(params.cwd))
      throw RequestError.invalidParams(
        { field: 'cwd' },
        `cwd must be an absolute path, got ${JSON.stringify(params.cwd)}`
      );
    for (const directory of params.additionalDirectories ?? [])
      if (!isAbsolutePath(directory))
        throw RequestError.invalidParams(
          { field: 'additionalDirectories' },
          `additionalDirectories entries must be absolute, got ${JSON.stringify(directory)}`
        );
    const sessionId = this.role.mintSessionId(acpScopeKey(this.scopeOf(principal)));
    const sessionKey = `a:${sessionId}`;
    const outcome = await this.deps.protocolStore.createSession({
      sessionKey,
      role: 'agent',
      sessionId,
      peerId: null,
      scope: this.scopeOf(principal),
      connectionId: this.record.connectionId,
      cwd: params.cwd,
      additionalDirectories: params.additionalDirectories ?? [],
      // MCP servers are RECORDED as facts but never connected here: this
      // adapter has no MCP client. Honest per spec — we do not pretend to.
      mcpServerNames: (params.mcpServers ?? []).map((server) => server.name),
      now: this.now()
    });
    if (outcome.outcome === 'exists')
      throw RequestError.internalError({}, 'session id collision; refusing to reuse');
    this.liveSessions.set(sessionId, { sessionKey, activeTurnId: null });
    return { sessionId };
  }

  /**
   * Resolves the session FOR THIS connection: the store record must exist,
   * belong to this principal's scope, and be owned by THIS connection id.
   * Cross-connection or cross-principal use is indistinguishable from a
   * missing session (no existence leak) unless load/resume adopted it first.
   */
  private async requireOwnedSession(sessionId: string): Promise<AcpSessionRecord> {
    const principal = this.requirePrincipal();
    const session = await this.deps.protocolStore.findSession({
      role: 'agent',
      scope: this.scopeOf(principal),
      peerId: null,
      sessionId
    });
    if (!session || session.connectionId !== this.record.connectionId || session.state === 'closed')
      throw RequestError.resourceNotFound(`a:${sessionId}`);
    return session;
  }

  private async handleLoad(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    this.requireInitialized();
    const principal = this.requirePrincipal();
    if (!this.deps.history)
      throw new RequestError(
        RequestError.invalidRequest('').code,
        'session/load requires the run history authority; this adapter does not advertise loadSession',
        { reason: 'history-projection-unavailable' }
      );
    const session = await this.deps.protocolStore.findSession({
      role: 'agent',
      scope: this.scopeOf(principal),
      peerId: null,
      sessionId: params.sessionId
    });
    if (!session) throw RequestError.resourceNotFound(`a:${params.sessionId}`);
    await this.requireAuthorized(principal, {
      kind: 'session-load',
      sessionKey: session.sessionKey
    });
    if (params.cwd !== session.cwd)
      throw RequestError.invalidParams(
        { field: 'cwd' },
        'session/load cwd must match the session cwd'
      );
    const adopt = await this.deps.protocolStore.adoptSession({
      sessionKey: session.sessionKey,
      scope: this.scopeOf(principal),
      connectionId: this.record.connectionId,
      additionalDirectories: params.additionalDirectories ?? [],
      now: this.now()
    });
    if (adopt.outcome !== 'adopted') throw RequestError.resourceNotFound(`a:${params.sessionId}`);
    this.liveSessions.set(params.sessionId, { sessionKey: session.sessionKey, activeTurnId: null });
    // H2: the replay is projected from the RUN LEDGER through the E01 history
    // authority (roles, tool calls and tool results verbatim), revalidated
    // against the CURRENT ledger state per run — the protocol rows'
    // promptText/outputText are display caches and are never the authority.
    const execution = executionPrincipalFromTransport(principal);
    const turns = await this.deps.protocolStore.listTurns(session.sessionKey);
    for (const turn of turns) {
      if (turn.runId === null) continue; // never executed: no ledger history
      const run = await this.deps.runStore.getRun(turn.runId);
      if (!run)
        throw new RequestError(
          ACP_ERROR.UNKNOWN_OUTCOME,
          `session/load: prior run ${turn.runId} is missing from the ledger; refusing to replay a split store`,
          { turnId: turn.turnId }
        );
      const reference = referenceOfRun(run);
      if (!reference) continue; // no driver state ⇒ nothing was transcribed
      const projection = await this.deps.history.readRunProjection({
        principal: execution,
        scope: { tenantId: session.scope.tenantId, workspaceId: session.scope.workspaceId },
        reference
      });
      if (!projection.ok)
        throw new RequestError(
          ACP_ERROR.UNKNOWN_OUTCOME,
          `session/load: history projection refused (${projection.reason}): ${projection.message}`,
          { reason: projection.reason, turnId: turn.turnId }
        );
      for (const entry of projection.value.entries)
        await this.emitTranscriptEntry(params.sessionId, entry);
      // E01 driver contract: a round's FINAL reply lands in run.output, not in
      // the transcript (only tool-carrying assistant turns become entries).
      // Projecting it here is a pure ledger read — the run's own output fact,
      // never a protocol text cache.
      const finalReply = projection.value.run.output;
      if (typeof finalReply === 'string' && finalReply.length > 0)
        await this.emitUpdate(params.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: finalReply }
        });
    }
    return {};
  }

  /** Projects ONE ledger transcript entry as protocol session updates. */
  private async emitTranscriptEntry(
    sessionId: string,
    entry: DriverTranscriptEntry
  ): Promise<void> {
    if (entry.role === 'user') {
      if (entry.content.length > 0)
        await this.emitUpdate(sessionId, {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: entry.content }
        });
      return;
    }
    if (entry.role === 'assistant') {
      if (entry.content.length > 0)
        await this.emitUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: entry.content }
        });
      return;
    }
    // tool: the call itself, then its recorded result — the same shape a live
    // turn emitted, with the ledger's toolCallId/toolName verbatim.
    await this.emitUpdate(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: entry.toolCallId ?? 'unknown',
      title: entry.toolName ?? entry.toolCallId ?? 'tool',
      kind: 'other',
      status: 'completed'
    });
    await this.emitUpdate(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: entry.toolCallId ?? 'unknown',
      content: [{ type: 'content', content: { type: 'text', text: entry.content } }],
      status: 'completed'
    });
  }

  private async handleResume(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    this.requireInitialized();
    const principal = this.requirePrincipal();
    const session = await this.deps.protocolStore.findSession({
      role: 'agent',
      scope: this.scopeOf(principal),
      peerId: null,
      sessionId: params.sessionId
    });
    if (!session) throw RequestError.resourceNotFound(`a:${params.sessionId}`);
    await this.requireAuthorized(principal, {
      kind: 'session-resume',
      sessionKey: session.sessionKey
    });
    if (params.cwd !== session.cwd)
      throw RequestError.invalidParams(
        { field: 'cwd' },
        'session/resume cwd must match the session cwd'
      );
    const adopt = await this.deps.protocolStore.adoptSession({
      sessionKey: session.sessionKey,
      scope: this.scopeOf(principal),
      connectionId: this.record.connectionId,
      additionalDirectories: params.additionalDirectories ?? [],
      now: this.now()
    });
    if (adopt.outcome !== 'adopted') throw RequestError.resourceNotFound(`a:${params.sessionId}`);
    this.liveSessions.set(params.sessionId, { sessionKey: session.sessionKey, activeTurnId: null });
    // resume deliberately does NOT replay history (load does).
    return {};
  }

  private async handleSessionClose(params: CloseSessionRequest): Promise<CloseSessionResponse> {
    this.requireInitialized();
    const principal = this.requirePrincipal();
    const live = this.liveSessions.get(params.sessionId);
    if (!live) throw RequestError.resourceNotFound(`a:${params.sessionId}`);
    const session = await this.deps.protocolStore.getSession(live.sessionKey);
    if (!session) throw RequestError.resourceNotFound(`a:${params.sessionId}`);
    await this.requireAuthorized(principal, {
      kind: 'session-close',
      sessionKey: session.sessionKey
    });
    // Spec: close behaves like session/cancel for ongoing work first — a
    // REAL run cancel, never a silent drop.
    await this.cancelActiveTurn(session);
    await this.deps.protocolStore.closeSession({
      sessionKey: session.sessionKey,
      scope: this.scopeOf(principal),
      now: this.now()
    });
    this.liveSessions.delete(params.sessionId);
    return {};
  }

  private async cancelActiveTurn(session: AcpSessionRecord): Promise<void> {
    const turns = await this.deps.protocolStore.listTurns(session.sessionKey);
    const open = [...turns].reverse().find((turn) => !isTerminalTurnState(turn.state));
    if (!open || !open.runId) return;
    try {
      await this.deps.runService.cancel(open.runId);
    } catch {
      /* cancel of an already-terminal run is not an error */
    }
    // P11/V94: converge the in-process bridge loop after the durable cancel.
    if (this.deps.cancelBridgedRun) {
      try {
        await this.deps.cancelBridgedRun(open.runId);
      } catch {
        /* the ledger refusal converges a holder this hook could not stop */
      }
    }
  }

  private async handleCancel(params: CancelNotification): Promise<void> {
    if (!this.initialized || !this.principal) return;
    // Cancel is revalidated like every other session operation.
    this.revalidateAdmission();
    const session = await this.deps.protocolStore.findSession({
      role: 'agent',
      scope: this.scopeOf(this.principal),
      peerId: null,
      sessionId: params.sessionId
    });
    if (!session || session.connectionId !== this.record.connectionId) return;
    // Cancel of a session with no open turn is a no-op (spec).
    await this.cancelActiveTurn(session);
  }

  // ---- prompt turns ---------------------------------------------------------

  private async handlePrompt(params: PromptRequest): Promise<PromptResponse> {
    this.requireInitialized();
    const principal = this.requirePrincipal();
    if (this.role.isClosed())
      throw new RequestError(ACP_ERROR.ADMISSION_CLOSED, 'ACP agent role admission is closed');
    const session = await this.requireOwnedSession(params.sessionId);
    // Revalidated on EVERY prompt — never once per session.
    await this.requireAuthorized(principal, {
      kind: 'session-prompt',
      sessionKey: session.sessionKey
    });
    const extraction = promptTextOf(params.prompt as readonly ContentBlock[]);
    if (!extraction.ok)
      throw RequestError.invalidParams({ reason: extraction.reason }, extraction.reason);
    const digest = agentTurnDigest({
      agentKey: this.deps.config.profile.agentKey,
      promptText: extraction.text,
      tools: this.deps.config.profile.tools
    });
    const claim = await this.deps.protocolStore.claimTurn({
      sessionKey: session.sessionKey,
      scope: this.scopeOf(principal),
      connectionId: this.record.connectionId,
      role: 'agent',
      // Unique per-claim placeholder until the real key is derived from the
      // MINTED turnSeq right after the claim: never use a shared constant like
      // '' that could collide on UNIQUE(session_key, idempotency_key) after a
      // crash window.
      idempotencyKey: `pending:${newEntityId()}`,
      promptDigest: digest,
      promptText: extraction.text,
      now: this.now()
    });
    if (claim.outcome === 'missing' || claim.outcome === 'scope-mismatch')
      throw RequestError.resourceNotFound(session.sessionKey);
    if (claim.outcome === 'busy')
      throw new RequestError(
        ACP_ERROR.SESSION_BUSY,
        'this session already has an open turn; ACP prompt turns are serial',
        { openTurnId: claim.openTurn.turnId }
      );
    const turn = claim.record;
    await this.deps.protocolStore.updateTurn({
      turnId: turn.turnId,
      idempotencyKey: agentTurnSubmitKey(session.sessionKey, turn.turnSeq),
      now: this.now()
    });
    const live = this.liveSessions.get(params.sessionId);
    if (live) live.activeTurnId = turn.turnId;
    try {
      return await this.runTurn(session, turn, principal);
    } finally {
      const liveEnd = this.liveSessions.get(params.sessionId);
      if (liveEnd && liveEnd.activeTurnId === turn.turnId) liveEnd.activeTurnId = null;
    }
  }

  private async runTurn(
    session: AcpSessionRecord,
    turn: AcpTurnRecord,
    principal: AcpTransportPrincipal
  ): Promise<PromptResponse> {
    const sessionId = session.sessionId;
    // Echo the accepted user message (acceptance fact, one chunk).
    await this.emitUpdate(sessionId, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: turn.promptText }
    });
    // H1/H2: multi-turn context is ORDERED RUN-HISTORY REFERENCES, not a
    // flattened text copy. The current prompt travels alone; the E01 history
    // authority validates every reference and the model call prepends the
    // role-preserving prior transcripts inside the run service.
    const history = await this.role.prepareHistory(session.sessionKey);
    if (history.outcome === 'refused') {
      await this.deps.protocolStore.updateTurn({
        turnId: turn.turnId,
        state: 'refused',
        failureDetail: `history refused (${history.reason}): ${history.message}`,
        now: this.now()
      });
      throw new RequestError(
        ACP_ERROR.SUBMISSION_REFUSED,
        `run history refused (${history.reason})`,
        { reason: history.reason, detail: history.message }
      );
    }
    // Persist the PREPARED history digest before submitting:
    // a crash between here and the run binding retries with these exact facts.
    if (history.outcome === 'ready') {
      await this.deps.protocolStore.updateTurn({
        turnId: turn.turnId,
        historyDigest: history.digest,
        now: this.now()
      });
    }
    const submission = await this.deps.runService.submit(
      {
        idempotencyKey: agentTurnSubmitKey(session.sessionKey, turn.turnSeq),
        prompt: turn.promptText,
        tools: [...this.deps.config.profile.tools]
      },
      {
        principal: executionPrincipalFromTransport(principal),
        agent: this.deps.config.profile.agent,
        ...(history.outcome === 'ready' ? { history: { references: history.references } } : {})
      }
    );
    if (submission.outcome === 'refused') {
      await this.deps.protocolStore.updateTurn({
        turnId: turn.turnId,
        state: 'refused',
        failureDetail: `submission refused (${submission.reason}): ${submission.message}`,
        now: this.now()
      });
      throw new RequestError(
        ACP_ERROR.SUBMISSION_REFUSED,
        `run submission refused (${submission.reason})`,
        { reason: submission.reason }
      );
    }
    if (submission.outcome === 'conflict') {
      await this.deps.protocolStore.updateTurn({
        turnId: turn.turnId,
        state: 'refused',
        failureDetail: 'submit key exists with a different digest',
        now: this.now()
      });
      throw new RequestError(
        ACP_ERROR.IDEMPOTENCY_CONFLICT,
        'turn submit key exists with a different digest'
      );
    }
    const run = submission.run;
    await this.deps.protocolStore.updateTurn({
      turnId: turn.turnId,
      runId: run.id,
      state: 'running',
      now: this.now()
    });
    // US11: durable turn↔run binding first, projection second (same lane as
    // routeRun/kick below) — a projection failure rejects the request AFTER
    // the durable accept; the editor's retry replays the turn's deterministic
    // submit key and re-projects idempotently. The rejection names the
    // projection failure honestly (never a generic internal error): the turn
    // stands run-bound and recovery settles it from the ledger.
    try {
      await this.role.projectEditorTurn(session, turn, run);
    } catch (error) {
      throw new RequestError(
        ACP_ERROR.UNKNOWN_OUTCOME,
        `turn projection failed after the durable accept: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { runId: run.id, sessionKey: session.sessionKey, turnSeq: turn.turnSeq }
      );
    }
    if (this.deps.routeRun) await this.deps.routeRun({ id: run.id, tenantId: run.tenantId });
    this.deps.config.kickExecution?.();
    const outcome = await this.followRun(sessionId, turn.turnId, run.id);
    if (outcome.outcome === 'aborted') {
      // Honest unknown: the run keeps running in the ledger; the response
      // cannot claim an outcome it does not know. Recovery settles the turn.
      throw new RequestError(
        ACP_ERROR.UNKNOWN_OUTCOME,
        'adapter closing mid-turn; the run continues in the run ledger and the session can be resumed',
        { runId: run.id, sessionKey: session.sessionKey, turnSeq: turn.turnSeq }
      );
    }
    const settledRun = outcome.run;
    const finalText =
      settledRun.output ?? (settledRun.failure ? `run failed: ${settledRun.failure.message}` : '');
    for (const chunk of chunkOutput(finalText))
      await this.emitUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: chunk }
      });
    await this.deps.protocolStore.updateTurn({
      turnId: turn.turnId,
      state:
        settledRun.status === 'succeeded'
          ? 'succeeded'
          : settledRun.status === 'canceled'
            ? 'cancelled'
            : 'failed',
      stopReason: outcome.stopReason,
      outputText: settledRun.output ?? null,
      failureDetail: settledRun.failure
        ? `${settledRun.failure.code}: ${settledRun.failure.message}`
        : null,
      now: this.now()
    });
    return { stopReason: outcome.stopReason };
  }

  /**
   * Follows the run through the REAL event log (RunStore.listEvents with a
   * monotonic cursor) and emits session updates. Backpressure: every emit
   * awaits the SDK writer, so a slow consumer slows this loop without losing
   * or duplicating updates. Connection loss stops emission but keeps
   * following until the run settles (the ledger stays authoritative).
   */
  private async followRun(sessionId: string, turnId: string, runId: string): Promise<TurnOutcome> {
    let cursor = 0;
    const seenCalls = new Map<string, { status: string }>();
    const deadline =
      this.deps.config.turnTimeoutMs !== undefined && this.deps.config.turnTimeoutMs !== null
        ? this.now().getTime() + this.deps.config.turnTimeoutMs
        : null;
    for (;;) {
      if (this.role.abortSignal().aborted) return { outcome: 'aborted' };
      const run = await this.deps.runStore.getRun(runId);
      if (!run) return { outcome: 'aborted' };
      if (isTerminalRunStatus(run.status))
        return { outcome: 'settled', run, stopReason: stopReasonOfRun(run) };
      if (deadline !== null && this.now().getTime() > deadline) {
        // Local policy timeout = a REAL cancel of the run, then report it.
        try {
          await this.deps.runService.cancel(runId);
        } catch {
          /* racing terminal states are fine */
        }
        // P11/V94: same convergence as cancelActiveTurn — stop the local
        // bridge loop promptly; a remote holder converges via the ledger.
        if (this.deps.cancelBridgedRun) {
          try {
            await this.deps.cancelBridgedRun(runId);
          } catch {
            /* the ledger refusal converges a remote holder */
          }
        }
        continue;
      }
      try {
        const page = await this.deps.runStore.listEvents(runId, cursor, 100);
        cursor = page.cursor;
        if (page.gap) {
          // Event horizon lost (compaction): resync the call diff wholesale.
          seenCalls.clear();
        }
        if (this.emitting && (page.events.length > 0 || seenCalls.size === 0)) {
          await this.emitCallDiff(sessionId, runId, seenCalls);
        }
      } catch {
        /* transient store read failure: next iteration retries */
      }
      try {
        await sleep(this.role.pollInterval(), this.role.abortSignal());
      } catch {
        return { outcome: 'aborted' };
      }
    }
  }

  private async emitCallDiff(
    sessionId: string,
    runId: string,
    seenCalls: Map<string, { status: string }>
  ): Promise<void> {
    const calls = await this.deps.runStore.listCalls(runId);
    for (const call of calls) {
      const previous = seenCalls.get(call.id);
      if (previous && previous.status === call.status) continue;
      seenCalls.set(call.id, { status: call.status });
      const status = toolCallStatusOf(call);
      const update: SessionNotification['update'] = previous
        ? {
            sessionUpdate: 'tool_call_update',
            toolCallId: call.id,
            ...(call.result !== null || call.error !== null
              ? { rawOutput: call.error ?? call.result }
              : {}),
            status
          }
        : {
            sessionUpdate: 'tool_call',
            toolCallId: call.id,
            title: call.capabilityId,
            kind: toolKindOf(call),
            status
          };
      await this.emitUpdate(sessionId, update);
    }
  }

  private async emitUpdate(
    sessionId: string,
    update: SessionNotification['update']
  ): Promise<void> {
    if (!this.sdk || !this.emitting) return;
    try {
      await this.sdk.client.notify(methods.client.session.update, { sessionId, update });
    } catch {
      // Writer broke (connection gone): stop emitting; the follower keeps
      // settling the ledger. Emission failures never cancel the run.
      this.emitting = false;
    }
  }

  /** Marks the connection closed: connection fact persisted, sessions stay. */
  async markClosed(reason: string): Promise<void> {
    this.closing ??= (async () => {
      this.markedClosed = true;
      this.emitting = false;
      // An admission handle dies with its connection: it can never be reused
      // by (or re-bind to) another one.
      if (this.admissionHandle !== null)
        this.deps.admission?.authority.revoke(this.admissionHandle);
      try {
        this.sdk?.close();
      } catch {
        /* already closed */
      }
      this.sdk = null;
      if (this.ownedStreams) {
        // Close the byte streams WE own so the peer observes the dead
        // connection (EOF on its read side) instead of hanging forever.
        const owned = this.ownedStreams;
        this.ownedStreams = null;
        try {
          await owned.output.close();
        } catch {
          /* peer already went away */
        }
        try {
          await owned.input.cancel(new Error(`acp connection closed: ${reason}`));
        } catch {
          /* already cancelled */
        }
      }
      await this.deps.protocolStore.closeConnection({
        connectionId: this.record.connectionId,
        now: this.now()
      });
      this.role.forget(this);
      this.deps.observe?.observe({
        kind: 'connection-close',
        connectionId: this.record.connectionId,
        role: 'agent',
        reason
      });
    })();
    return this.closing;
  }
}

function toolCallStatusOf(call: CallRecord): ToolCallStatus {
  switch (call.status) {
    case 'intended':
      return 'pending';
    case 'dispatched':
      return 'in_progress';
    case 'succeeded':
      return 'completed';
    default:
      return 'failed';
  }
}

function toolKindOf(_call: CallRecord): ToolKind {
  // The run ledger records capability ids, not ACP tool taxonomy; 'other'
  // is the honest non-specific kind (no invented read/edit/execute claims).
  return 'other';
}
