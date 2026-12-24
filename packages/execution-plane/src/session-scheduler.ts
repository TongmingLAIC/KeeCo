import type { SessionAdmissionStore } from '@keeco/session/portable';
import { SessionAdvance } from './session-advance.js';

/**
 * US04 session scheduler: the unified-session lane of the single-flight pump
 * (apps/api app.ts / cli worker). One bounded scan of sessions with
 * convergable work, then one advance pass per session with per-item error
 * isolation — a failing session never blocks the others and never throws the
 * pump (its facts stay durable for the next pass).
 */

export interface SessionSchedulerOptions {
  readonly admission: SessionAdmissionStore;
  readonly advance: SessionAdvance;
  /** Upper bound on sessions advanced per pass; default 50. */
  readonly limit?: number;
  /** Fault isolation hook (monitor/record in app wiring). */
  readonly onError?: (sessionId: string, error: unknown) => void;
}

export interface SchedulerPassResult {
  readonly scanned: number;
  readonly projected: number;
  readonly steersDelivered: number;
  readonly resumed: number;
}

export class SessionScheduler {
  private afterSessionId: string | undefined;
  private readonly admission: SessionAdmissionStore;
  private readonly advance: SessionAdvance;
  private readonly limit: number;
  private readonly onError: (sessionId: string, error: unknown) => void;

  constructor(options: SessionSchedulerOptions) {
    this.admission = options.admission;
    this.advance = options.advance;
    this.limit = Math.max(1, options.limit ?? 50);
    this.onError = options.onError ?? (() => undefined);
  }

  /** One pass: scan, advance each session, aggregate honest outcomes. */
  async pump(): Promise<SchedulerPassResult> {
    let targets = await this.admission.scanSessionsNeedingAdvance(this.limit, this.afterSessionId);
    if (!targets.length && this.afterSessionId !== undefined)
      targets = await this.admission.scanSessionsNeedingAdvance(this.limit);
    this.afterSessionId = targets.at(-1)?.sessionId;
    const result = {
      scanned: targets.length,
      projected: 0,
      steersDelivered: 0,
      resumed: 0
    };
    for (const target of targets) {
      try {
        const advanced = await this.advance.advanceSession(
          { tenantId: target.tenantId },
          target.sessionId
        );
        if (advanced.projected) result.projected += 1;
        result.steersDelivered += advanced.steersDelivered;
        if (advanced.resumed) result.resumed += 1;
      } catch (error) {
        // Durable facts are untouched; the next pass retries this session.
        this.onError(target.sessionId, error);
      }
    }
    return result;
  }
}
