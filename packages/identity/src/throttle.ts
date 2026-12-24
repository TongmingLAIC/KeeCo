export interface LoginAttemptInfo {
  remaining: number;
  maximum: number;
  retryAfterSeconds: number;
}

interface FailureState {
  count: number;
  lockedUntil: number;
}

/**
 * Bounded in-memory login-failure throttle. Keyed by email+IP so a lockout
 * follows the account under attack, not the whole gateway. Process-local by
 * design; a shared/multi-replica throttle belongs to the S2/S3 hardening work
 * and must not be silently assumed from this implementation.
 */
export class LoginThrottle {
  private readonly failures = new Map<string, FailureState>();
  private readonly maximum: number;
  private readonly lockoutMs: number;
  private readonly now: () => number;

  constructor(options: { maxAttempts: number; lockoutMs: number; now?: () => number }) {
    this.maximum = options.maxAttempts;
    this.lockoutMs = options.lockoutMs;
    this.now = options.now ?? Date.now;
  }

  /** Current attempt budget for the key; locked keys report remaining 0. */
  status(key: string): { locked: boolean; attempt: LoginAttemptInfo } {
    const state = this.failures.get(key);
    if (!state) {
      return {
        locked: false,
        attempt: { remaining: this.maximum, maximum: this.maximum, retryAfterSeconds: 0 }
      };
    }
    const now = this.now();
    if (state.lockedUntil > now) {
      return {
        locked: true,
        attempt: {
          remaining: 0,
          maximum: this.maximum,
          retryAfterSeconds: Math.ceil((state.lockedUntil - now) / 1000)
        }
      };
    }
    if (state.lockedUntil > 0) {
      // Lockout window passed: the next attempt starts a fresh budget.
      this.failures.delete(key);
      return {
        locked: false,
        attempt: { remaining: this.maximum, maximum: this.maximum, retryAfterSeconds: 0 }
      };
    }
    return {
      locked: false,
      attempt: {
        remaining: Math.max(0, this.maximum - state.count),
        maximum: this.maximum,
        retryAfterSeconds: 0
      }
    };
  }

  /** Record one failed attempt; returns the resulting budget (possibly locked). */
  recordFailure(key: string): { locked: boolean; attempt: LoginAttemptInfo } {
    const current = this.status(key);
    if (current.locked) return current;
    const existing = this.failures.get(key);
    if (!existing) this.evictIfNeeded();
    const state = existing ?? { count: 0, lockedUntil: 0 };
    state.count += 1;
    if (state.count >= this.maximum) state.lockedUntil = this.now() + this.lockoutMs;
    this.failures.set(key, state);
    return this.status(key);
  }

  reset(key: string): void {
    this.failures.delete(key);
  }

  private evictIfNeeded(): void {
    if (this.failures.size < 10_000) return;
    const now = this.now();
    let oldestUnlocked: string | undefined;
    let soonestLocked: string | undefined;
    let soonestLockedUntil = Number.POSITIVE_INFINITY;
    for (const [key, state] of this.failures) {
      if (state.lockedUntil > 0 && state.lockedUntil <= now) {
        this.failures.delete(key);
        continue;
      }
      if (state.lockedUntil === 0) {
        if (oldestUnlocked === undefined) oldestUnlocked = key;
      } else if (state.lockedUntil < soonestLockedUntil) {
        soonestLockedUntil = state.lockedUntil;
        soonestLocked = key;
      }
    }
    if (this.failures.size >= 10_000) {
      const victim = oldestUnlocked ?? soonestLocked;
      if (victim !== undefined) this.failures.delete(victim);
    }
  }
}
