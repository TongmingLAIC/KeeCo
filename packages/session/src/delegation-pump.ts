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
  private active: Promise<DelegationPassResult> | undefined;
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

  pump(): Promise<DelegationPassResult> {
    this.active ??= this.runPass().finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private async runPass(): Promise<DelegationPassResult> {
    let observerFailed = false;
    const report = (sessionId: string, code: string) => {
      try {
        this.onError(sessionId, new Error(code));
      } catch {
        observerFailed = true;
      }
    };
    let questionScanFailed = false;
    try {
      await this.delegations.recoverQuestionAnswers(this.limit, (id) =>
        report(id, 'delegation_answer_recovery_failed')
      );
    } catch {
      questionScanFailed = true;
    }
    const scan = async (after?: string) => {
      try {
        return await this.store.scanSessionsWithActiveDelegations(this.limit, after);
      } catch {
        throw new Error('delegation_session_scan_failed');
      }
    };
    let targets = await scan(this.afterSessionId);
    if (!targets.length && this.afterSessionId !== undefined) targets = await scan();
    this.afterSessionId = targets.at(-1)?.sessionId;
    const collected: DelegationPassResult['outcomes'][number][] = [];
    for (const { tenantId, sessionId } of targets) {
      const dispatchFailed = () => report(sessionId, 'delegation_dispatch_failed');
      try {
        await this.delegations.dispatchPending({ tenantId }, sessionId, dispatchFailed);
      } catch {
        dispatchFailed();
      }
      try {
        const recovered = await this.delegations.recoverPending(
          { tenantId, workspaceId: this.workspaceId },
          sessionId,
          () => report(sessionId, 'delegation_child_recovery_failed')
        );
        if (recovered.length > 0) {
          collected.push({
            sessionId,
            results: recovered.map((entry) => ({
              delegationId: entry.delegationId,
              outcome: entry.outcome,
              ...('status' in entry ? { status: entry.status } : {})
            }))
          });
        }
      } catch {
        report(sessionId, 'delegation_recovery_failed');
      }
    }
    if (questionScanFailed) throw new Error('delegation_question_scan_failed');
    if (observerFailed) throw new Error('delegation_recovery_observer_failed');
    return { scanned: targets.length, outcomes: collected };
  }
}
