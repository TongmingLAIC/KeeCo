import type { Pool, QueryResultRow } from 'pg';
import {
  ChannelError,
  type RunCompletion,
  type RunLaunchRequest,
  type RunLauncher,
  type RunOutcome,
  type RunOutcomeReader
} from '@keeco/channels';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * US11 channel entry: the run launcher over the unified session ledger. The
 * starter hands out conversationId = inputId; the per-message run is the
 * agent_runs row whose idempotency key is `session-input:{inputId}` (bound
 * 1:1 at admission). This launcher drives NOTHING itself — the single-flight
 * execution pump owns advancement, the SessionScheduler claims queued
 * inputs — it converges on the ledger until that run reaches a durable
 * boundary, then hands the projected outcome to the completion exactly once.
 *
 * Semantics preserved from the collaboration launcher:
 * - launch() validates and no-ops on already-settled or already-driven runs;
 *   an unknown input rejects channel_unavailable (the inbound plane logs it,
 *   never surfaces it to the webhook).
 * - A duplicate in-process dispatch (same input id) is a silent no-op —
 *   never a double completion.
 * - Completion fires exactly once per driven run, from the drive loop.
 * - outcome() (the RunOutcomeReader port) projects the DURABLE state for the
 *   reconciler after a restart; unknown inputs throw so the route releases
 *   and retries.
 *
 * Deliberate bounded deviation from the legacy driver (documented in the
 * US11 ledger): a QUEUED input — live root busy, scheduler has not claimed
 * it yet — stays "still driving" here rather than closing the route with a
 * DEFERRED reply. Claiming is the scheduler's authority; closing the route
 * early would silence the reply the claim will eventually produce. The
 * route's fenced lease keeps the retry loop honest meanwhile.
 */

const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'canceled']);
const SILENT_INPUT_STATUSES = new Set(['withdrawn', 'rejected']);

interface ChannelLedgerFact {
  readonly inputStatus: string;
  readonly run: { id: string; status: string; output: string | null; failureCode: string } | null;
}

export interface SessionChannelRunLauncherOptions {
  pool: Pool;
  scope: { tenantId: string; workspaceId: string };
  /** Drive-loop poll interval; the pump tick is the execution floor. */
  pollIntervalMs?: number;
  /** Sleep injection for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
  onError?: (error: unknown) => void;
}

export class SessionChannelRunLauncher implements RunLauncher, RunOutcomeReader {
  private readonly pool: Pool;
  private readonly scope: { tenantId: string; workspaceId: string };
  private readonly pollIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** In-process drive dedupe: the legacy dispatcher execution-key collision. */
  private readonly driving = new Set<string>();
  private readonly pending = new Set<Promise<void>>();
  private readonly abort = new AbortController();
  private closing = false;
  private readonly onError: (error: unknown) => void;

  constructor(options: SessionChannelRunLauncherOptions) {
    if (!options.pool) {
      throw new ChannelError('channel_unavailable', 'messaging: channel is unavailable');
    }
    this.pool = options.pool;
    this.scope = options.scope;
    this.pollIntervalMs =
      options.pollIntervalMs && options.pollIntervalMs > 0 ? options.pollIntervalMs : 250;
    this.sleep = options.sleep ?? ((ms) => delay(ms, undefined, { signal: this.abort.signal }));
    this.onError = options.onError ?? (() => {});
  }

  async launch(request: RunLaunchRequest, completion: RunCompletion): Promise<void> {
    if (this.closing) throw new ChannelError('channel_unavailable', '渠道启动器已关闭。');
    const inputId = request.runId.trim();
    const tenantId = request.actor.tenantId.trim();
    if (inputId === '' || tenantId === '') {
      throw new ChannelError('channel_invalid', 'messaging: run request is invalid');
    }
    if (tenantId !== this.scope.tenantId) {
      // Single-scope composition: a tenant mismatch means corruption, never reuse.
      throw new ChannelError(
        'channel_unavailable',
        'messaging: channel run is unavailable for the actor tenant'
      );
    }
    const fact = await this.readLedger(tenantId, inputId);
    if (fact === null) {
      throw new ChannelError('channel_unavailable', 'messaging: channel run is unavailable');
    }
    if (this.closing || this.driving.has(inputId) || settled(fact)) return;
    this.driving.add(inputId);
    const task = this.drive(request, completion, inputId)
      .catch((error: unknown) => {
        if (!this.closing) {
          try {
            this.onError(error);
          } catch {
            /* Durable reconciliation remains the recovery path. */
          }
        }
      })
      .finally(() => {
        this.driving.delete(inputId);
        this.pending.delete(task);
      });
    this.pending.add(task);
  }

  async close(): Promise<void> {
    this.closing = true;
    this.abort.abort();
    await Promise.allSettled([...this.pending]);
  }

  /**
   * The background drive loop: converge one channel message against the
   * ledger until its run reaches a durable boundary (or the input is
   * withdrawn/rejected), then hand the outcome to the completion exactly
   * once. Nothing here is process-durable: a crash stops polling, and the
   * persisted completion route (registered at admission) is the recovery
   * guarantee — the reconciler's outcome() reads the same ledger facts.
   */
  private async drive(
    request: RunLaunchRequest,
    completion: RunCompletion,
    inputId: string
  ): Promise<void> {
    let fact = await this.readLedger(request.actor.tenantId.trim(), inputId);
    while (!this.closing && fact !== null && !settled(fact)) {
      await this.sleep(this.pollIntervalMs);
      if (this.closing) return;
      fact = await this.readLedger(request.actor.tenantId.trim(), inputId);
    }
    if (this.closing || fact === null) return;
    const outcome = project(fact);
    await completion.runFinished(request, outcome);
  }

  /**
   * The durable outcome projection for one admitted channel message.
   * Throws channel_unavailable for unknown inputs so the reconciler
   * releases the route and retries (the legacy outcome_read_failed path).
   */
  async outcome(request: RunLaunchRequest): Promise<RunOutcome> {
    const inputId = request.runId.trim();
    const tenantId = request.actor.tenantId.trim();
    if (inputId === '' || tenantId === '') {
      throw new ChannelError('channel_invalid', 'messaging: run request is invalid');
    }
    const fact = await this.readLedger(tenantId, inputId);
    if (fact === null) {
      throw new ChannelError('channel_unavailable', 'messaging: channel run is unavailable');
    }
    return project(fact);
  }

  /**
   * Tenant+workspace-scoped ledger read (B08/G4: a bare input id must never
   * become a cross-tenant read; the workspace pins the idempotency unique
   * key exactly). Returns null when neither the input nor its run exists.
   */
  private async readLedger(tenantId: string, inputId: string): Promise<ChannelLedgerFact | null> {
    const input = await this.pool.query<{ status: string }>(
      `SELECT status FROM session_inputs WHERE id = $1 AND tenant_id = $2`,
      [inputId, tenantId]
    );
    if ((input.rowCount ?? 0) !== 1) return null;
    const inputStatus = String(input.rows[0]!['status']);
    if (SILENT_INPUT_STATUSES.has(inputStatus)) {
      return { inputStatus, run: null };
    }
    // The per-message run: 1:1 with the input via the admission idempotency
    // key. A queued input has no run row yet (the scheduler claims it later).
    const run = await this.pool.query<QueryResultRow>(
      `SELECT id, status, output, failure FROM agent_runs
       WHERE tenant_id = $1 AND workspace_id = $2 AND idempotency_key = $3`,
      [tenantId, this.scope.workspaceId, `session-input:${inputId}`]
    );
    if ((run.rowCount ?? 0) !== 1) return { inputStatus, run: null };
    const row = run.rows[0]!;
    const failure = (row['failure'] as { code?: unknown } | null) ?? null;
    return {
      inputStatus,
      run: {
        id: String(row['id']),
        status: String(row['status']),
        output: row['output'] === null ? null : String(row['output']),
        failureCode:
          failure && typeof failure.code === 'string' && failure.code !== '' ? failure.code : ''
      }
    };
  }
}

/** A durable boundary for the drive loop: terminal run, or a dead input. */
function settled(fact: ChannelLedgerFact): boolean {
  if (SILENT_INPUT_STATUSES.has(fact.inputStatus)) return true;
  return fact.run !== null && TERMINAL_RUN_STATUSES.has(fact.run.status);
}

/**
 * Project one ledger fact into the legacy RunOutcome vocabulary:
 * - succeeded run → 'succeeded' with the output text as the answer;
 * - failed run → 'failed' with the bounded failure code;
 * - canceled run / withdrawn-rejected input → 'cancelled' (silent resolve);
 * - anything else (no run yet, pending/running/canceling) → the honest
 *   status string, which the completion treats as unresolved (route stays
 *   pending for the next reconciler pass).
 */
function project(fact: ChannelLedgerFact): RunOutcome {
  if (SILENT_INPUT_STATUSES.has(fact.inputStatus)) {
    return { state: 'cancelled', answer: '', failureCode: '' };
  }
  if (fact.run === null) {
    return {
      state: fact.inputStatus === 'queued' ? 'queued' : 'pending',
      answer: '',
      failureCode: ''
    };
  }
  switch (fact.run.status) {
    case 'succeeded':
      return { state: 'succeeded', answer: fact.run.output ?? '', failureCode: '' };
    case 'failed':
      return { state: 'failed', answer: '', failureCode: fact.run.failureCode };
    case 'canceled':
      return { state: 'cancelled', answer: '', failureCode: '' };
    default:
      // pending / running / canceling: honest, unresolved.
      return { state: fact.run.status, answer: '', failureCode: '' };
  }
}
