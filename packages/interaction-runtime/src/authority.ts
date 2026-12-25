import type {
  CapabilitySelection,
  InteractionError,
  ProviderCapabilities
} from '@keeco/interaction-contracts';
import { effectiveCapabilities } from '@keeco/interaction-contracts';
import type { DispatchContext } from './controller.js';

/**
 * Interaction authority — the ONLY source of envelope
 * authority facts. subjectId, policyRevision and grantRef are resolved from
 * the ledger-backed authority source (the same discipline as the native run
 * resolver: run binding + session revalidation), never accepted from a model
 * payload, a client call or a provider capability list.
 *
 * The effective grant is re-checked at four boundaries — call admission,
 * queue dequeue, node execution and result publication — and a cached
 * snapshot may only live as long as its revocation epoch: every stage
 * re-reads the epoch and re-resolves when it moved.
 */

/** The four §13.1 boundaries, in execution order. */
export const AUTHORITY_STAGES = ['call', 'dequeue', 'node-execute', 'publish'] as const;
export type AuthorityStage = (typeof AUTHORITY_STAGES)[number];

/** Envelope authority facts — server-injected, per §8 "模型只提交业务动作参数". */
export interface AuthorityFacts {
  readonly subjectId: string;
  readonly policyRevision: string;
  readonly grantRef: string;
  /** Grant-derived routing selection: never client/model-reported. */
  readonly selection: CapabilitySelection;
}

/**
 * A resolved authority state. `epoch` is the revocation generation of every
 * fact in `facts`: any authority-side change (session revoked, grant narrowed,
 * policy revision bumped) must move it.
 */
export interface AuthoritySnapshot {
  readonly facts: AuthorityFacts;
  readonly epoch: string;
}

export type AuthorityRefusal =
  { kind: 'revoked'; error: InteractionError } | { kind: 'capability'; error: InteractionError };

/**
 * The authority port. Production wires this to the run ledger and session
 * revalidation (createLedgerNativeRunResolver's checks): a run outside
 * `running`, a revoked session or a withdrawn grant refuses here.
 */
export interface AuthoritySource {
  /** Full fact resolution — stage `call` and any epoch movement after it. */
  resolve(input: { runId: string }): Promise<AuthoritySnapshot | { refused: AuthorityRefusal }>;
  /**
   * Cheap current epoch, re-read at every later stage. The epoch is the only
   * thing a cache may trust (§13.1 "缓存只能带有效期/撤销代").
   */
  currentEpoch(runId: string): Promise<string>;
}

export interface AuthorityAdmission {
  readonly stage: AuthorityStage;
  readonly snapshot: AuthoritySnapshot;
  readonly dispatch: DispatchContext;
}

export type StageVerdict =
  | { outcome: 'valid'; snapshot: AuthoritySnapshot }
  | { outcome: 'refused'; error: InteractionError }
  /**
   * Publish-boundary revocation: the effect already happened, so the receipt
   * stays a ledger fact, but it is withheld from the run's published results
   * (§13.1 — publication is its own boundary; revocation there must not
   * rewrite history, and must not surface the result either).
   */
  | { outcome: 'withheld'; error: InteractionError };

const DEFAULT_MAX_CACHE_ENTRIES = 4_096;

export interface InteractionAuthorityDeps {
  readonly source: AuthoritySource;
  /** Cached-fact lifetime; the epoch check runs at every stage regardless. */
  readonly cacheTtlMs?: number;
  /** Upper bound on cached runs to prevent unbounded growth in long-lived hosts. */
  readonly maxCacheEntries?: number;
  readonly now?: () => Date;
}

interface CacheEntry {
  readonly snapshot: AuthoritySnapshot;
  readonly resolvedAt: number;
}

export class InteractionAuthority {
  private readonly source: AuthoritySource;
  private readonly cacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly now: () => Date;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(deps: InteractionAuthorityDeps) {
    this.source = deps.source;
    this.cacheTtlMs = deps.cacheTtlMs ?? 30_000;
    this.maxCacheEntries = Math.max(
      0,
      Math.floor(deps.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES)
    );
    this.now = deps.now ?? (() => new Date());
  }

  /** Number of run snapshots currently retained in the in-process cache. */
  get cacheSize(): number {
    return this.cache.size;
  }

  /**
   * Stage `call`: resolve facts and intersect the requested action with the
   * provider's current capabilities. A grant-narrowed action refuses with the
   * precise exclusion, never a generic "tool failed".
   */
  async admit(input: {
    runId: string;
    provider: ProviderCapabilities;
    actionKind: string;
  }): Promise<AuthorityAdmission | { refused: AuthorityRefusal }> {
    const resolved = await this.snapshotFor(input.runId);
    if ('refused' in resolved) return resolved;
    const snapshot = resolved;
    const effective = effectiveCapabilities(input.provider, snapshot.facts.selection);
    if (!(effective.actions as readonly string[]).includes(input.actionKind)) {
      const exclusion = effective.exclusions.find((entry) => entry.capability === input.actionKind);
      return {
        refused: {
          kind: 'capability',
          error: {
            code:
              exclusion?.reason === 'permission_missing'
                ? 'permission_required'
                : 'capability_unavailable',
            message: `action ${input.actionKind} excluded: ${exclusion?.reason ?? 'grant_missing'}`,
            recovery: exclusion?.reason === 'permission_missing' ? 'takeover' : 'reconfigure',
            retryable: false
          }
        }
      };
    }
    return {
      stage: 'call',
      snapshot,
      dispatch: {
        subjectId: snapshot.facts.subjectId,
        policyRevision: snapshot.facts.policyRevision,
        grantRef: snapshot.facts.grantRef
      }
    };
  }

  /**
   * Stages `dequeue` / `node-execute` / `publish`: epoch re-read first; a
   * moved epoch re-resolves the facts (and refuses if the new resolution
   * does). Publication revocation withholds instead of refusing — the input
   * already reached the world.
   */
  async recheck(input: {
    runId: string;
    stage: Exclude<AuthorityStage, 'call'>;
    epoch: string;
    actionKind?: string;
    provider?: ProviderCapabilities;
  }): Promise<StageVerdict> {
    const current = await this.source.currentEpoch(input.runId);
    const nowMs = this.now().getTime();
    const cached = this.cache.get(input.runId);
    let snapshot: AuthoritySnapshot;
    // Reuse a cached snapshot only when BOTH the caller epoch and the cached
    // snapshot epoch match the live authority epoch and the entry is still
    // within its non-negative TTL window.
    if (
      current === input.epoch &&
      cached !== undefined &&
      cached.snapshot.epoch === current &&
      this.isFresh(cached, nowMs)
    ) {
      snapshot = cached.snapshot;
    } else {
      const resolved = await this.snapshotFor(input.runId, true);
      if ('refused' in resolved) return this.stageRefusal(input.stage, resolved.refused);
      snapshot = resolved;
    }
    if (input.actionKind !== undefined && input.provider !== undefined) {
      const effective = effectiveCapabilities(input.provider, snapshot.facts.selection);
      if (!(effective.actions as readonly string[]).includes(input.actionKind))
        return this.stageRefusal(input.stage, {
          kind: 'revoked',
          error: {
            code: 'authorization_revoked',
            message: `action ${input.actionKind} left the grant set before ${input.stage}`,
            recovery: 'stop',
            retryable: false
          }
        });
    }
    return { outcome: 'valid', snapshot };
  }

  /** Drops cached facts for a run (shutdown/eviction hygiene). */
  forget(runId: string): void {
    this.cache.delete(runId);
  }

  private stageRefusal(stage: AuthorityStage, refusal: AuthorityRefusal): StageVerdict {
    if (stage === 'publish' && refusal.kind === 'revoked')
      return { outcome: 'withheld', error: refusal.error };
    return { outcome: 'refused', error: refusal.error };
  }

  private isFresh(entry: CacheEntry, nowMs: number): boolean {
    if (this.cacheTtlMs <= 0) return false;
    const age = nowMs - entry.resolvedAt;
    return age >= 0 && age < this.cacheTtlMs;
  }

  private remember(runId: string, snapshot: AuthoritySnapshot, nowMs: number): void {
    this.cache.delete(runId);
    if (this.cacheTtlMs <= 0 || this.maxCacheEntries <= 0) return;
    if (this.cache.size >= this.maxCacheEntries) {
      for (const [key, entry] of this.cache) {
        if (!this.isFresh(entry, nowMs)) this.cache.delete(key);
      }
    }
    while (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(runId, { snapshot, resolvedAt: nowMs });
  }

  private async snapshotFor(
    runId: string,
    force = false
  ): Promise<AuthoritySnapshot | { refused: AuthorityRefusal }> {
    const cached = this.cache.get(runId);
    if (!force && cached && this.isFresh(cached, this.now().getTime())) {
      const epoch = await this.source.currentEpoch(runId);
      if (epoch === cached.snapshot.epoch) return cached.snapshot;
    }
    const resolved = await this.source.resolve({ runId });
    if ('refused' in resolved) {
      this.cache.delete(runId);
      return resolved;
    }
    this.remember(runId, resolved, this.now().getTime());
    return resolved;
  }
}
