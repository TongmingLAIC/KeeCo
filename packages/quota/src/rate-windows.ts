import type { FairScheduler, StorageEngine } from '@keeco/storage';
import type { RateWindowFactory, RateWindowStatus } from './index.js';
import { SqlBudgetReservations } from './reservations.js';

function positive(...values: number[]): boolean {
  return values.every((value) => Number.isSafeInteger(value) && value >= 1);
}

/**
 * Fixed windows shared by every process on one database. Each process
 * places a call in a window by its own clock, so a stored window only ever
 * moves forward: a process whose clock lags counts its calls against the
 * newer window instead of reopening the older one.
 *
 * The engine must commit each statement on its own: a hold or a spent unit
 * outlives the request that took it, since the upstream call may already
 * have run.
 */
export function createSqlRateWindows(
  engine: StorageEngine,
  scheduler?: FairScheduler,
  now: () => number = Date.now
): RateWindowFactory {
  return {
    ...(scheduler ? { scheduler } : {}),
    reservations: new SqlBudgetReservations(engine, now),
    forTenant: (tenantId) => ({
      async consume(bucket, limit, windowMs, amount = 1) {
        if (!positive(limit, windowMs, amount))
          throw new Error('Quota limit, window and amount must be positive integers');
        // The counter cap keeps a refused window's growth bounded (limit +
        // one full spend) while `consumed <= limit` stays the decision —
        // with amounts, a single call larger than the whole limit refuses.
        // Never shrink an existing higher `consumed` value within the same
        // window when a tighter limit or smaller amount hits the cap.
        const cap = limit + amount;
        const { rows } = await engine.query(
          `INSERT INTO quota_rate_windows (tenant_id,bucket,window_ms,window_start,consumed)
           VALUES (?,?,?,?,?)
           ON CONFLICT (tenant_id,bucket,window_ms) DO UPDATE SET
             consumed=CASE WHEN quota_rate_windows.window_start>=excluded.window_start
               THEN CASE WHEN quota_rate_windows.consumed+excluded.consumed<?
                 THEN quota_rate_windows.consumed+excluded.consumed
                 ELSE CASE WHEN quota_rate_windows.consumed>? THEN quota_rate_windows.consumed ELSE ? END END
               ELSE excluded.consumed END,
             window_start=CASE WHEN quota_rate_windows.window_start>=excluded.window_start
               THEN quota_rate_windows.window_start ELSE excluded.window_start END
           RETURNING consumed,window_start`,
          [
            tenantId,
            bucket,
            windowMs,
            Math.floor(now() / windowMs) * windowMs,
            amount,
            cap,
            cap,
            cap
          ]
        );
        const consumed = Number(rows[0]!['consumed']);
        return {
          allowed: consumed <= limit,
          remaining: Math.max(0, limit - consumed),
          resetAtMs: Number(rows[0]!['window_start']) + windowMs
        };
      },
      async status(bucket, limit, windowMs): Promise<RateWindowStatus> {
        if (!positive(limit, windowMs))
          throw new Error('Quota limit and window must be positive integers');
        const at = now();
        // Read-only: the row may not exist yet (never consumed) or belong to
        // an expired window (lazily reset on the next consume) — both read as
        // an empty, fully available window.
        const row = (
          await engine.query(
            `SELECT consumed,window_start FROM quota_rate_windows
              WHERE tenant_id=? AND bucket=? AND window_ms=? AND window_start+window_ms>?`,
            [tenantId, bucket, windowMs, at]
          )
        ).rows[0];
        if (!row) {
          const windowStart = Math.floor(at / windowMs) * windowMs;
          return {
            allowed: true,
            remaining: limit,
            resetAtMs: windowStart + windowMs,
            consumed: 0
          };
        }
        const consumed = Number(row['consumed']);
        return {
          allowed: consumed < limit,
          remaining: Math.max(0, limit - consumed),
          resetAtMs: Number(row['window_start']) + windowMs,
          consumed
        };
      }
    })
  };
}
