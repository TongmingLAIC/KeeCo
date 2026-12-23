import type { SessionDelegation, SessionDelegationStore } from './delegation.js';

/**
 * US11 delegation lane of the single-flight pump (apps/api app.ts / cli
 * worker): one bounded scan of sessions with active delegations, then per
 * session (a) re-drive pending joins whose waitFor targets settled while no
 * process was watching and (b) recoverPending's DC06 convergence — missing
 * run row resubmits on the same `delegation:{id}` key, a live ledger row is
 * never stolen, terminal-without-settlement is reported, and unknown_writes
 * code delegations go awaiting_resolution instead of blind replay.
 *
 * Per-session error isolation mirrors SessionScheduler: a failing session
 * never blocks the others and never throws the pump; its durable facts stay
 * for the next pass.
 */
export interface SessionDelegationPumpOptions {
  readonly delegations: SessionDelegation;
  readonly store: SessionDelegationStore;
  /** The process-level workspace every child submission runs under. */
  readonly workspaceId: string;
  /** Upper bound on sessions converged per pass; default 50. */
  readonly limit?: number;
  /** Fault isolation hook (monitor/record in app wiring). */
  readonly onError?: (sessionId: string, error: unknown) => void;
}

export interface DelegationPassResult {
  readonly scanned: number;
  readonly outcomes: readonly {
    sessionId: string;
    results: readonly {
      delegationId: string;
      outcome: string;
      status?: string;
    }[];
  }[];
}

export class SessionDelegationPump {
  private afterSessionId: string | undefined;
  private readonly delegations: SessionDelegation;
  private readonly store: SessionDelegationStore;
  private readonly workspaceId: string;
  private readonly limit: number;
  private readonly onError: (sessionId: string, error: unknown) => void;

  constructor(options: SessionDelegationPumpOptions) {
    this.delegations = options.delegations;
    this.store = options.store;
    this.workspaceId = options.workspaceId;
    this.limit = Math.max(1, options.limit ?? 50);
    this.onError = options.onError ?? (() => undefined);
  }

  /** One pass: scan, wake pending joins, recover dispatched children. */
  async pump(): Promise<DelegationPassResult> {
    await this.delegations.recoverQuestionAnswers(this.limit, this.onError);
    let targets = await this.store.scanSessionsWithActiveDelegations(
      this.limit,
      this.afterSessionId
    );
    if (!targets.length && this.afterSessionId !== undefined)
      targets = await this.store.scanSessionsWithActiveDelegations(this.limit);
    this.afterSessionId = targets.at(-1)?.sessionId;
    const collected: {
      sessionId: string;
      results: { delegationId: string; outcome: string; status?: string }[];
    }[] = [];
    for (const target of targets) {
      const scope = { tenantId: target.tenantId, workspaceId: this.workspaceId };
      try {
        await this.delegations.dispatchPending({ tenantId: target.tenantId }, target.sessionId);
        const recovered = await this.delegations.recoverPending(scope, target.sessionId);
        if (recovered.length > 0) {
          collected.push({
            sessionId: target.sessionId,
            results: recovered.map((entry) => ({
              delegationId: entry.delegationId,
              outcome: entry.outcome,
              ...('status' in entry ? { status: entry.status } : {})
            }))
          });
        }
      } catch (error) {
        // Durable facts are untouched; the next pass retries this session.
        this.onError(target.sessionId, error);
      }
    }
    return { scanned: targets.length, outcomes: collected };
  }
}
