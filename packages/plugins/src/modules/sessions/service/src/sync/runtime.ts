/**
 * EC-05 runtime assembly shared by both hosts.
 *
 * The composition root should not have to know which store or domain
 * class a host needs: it passes a query function (plus, on the desktop, the
 * single SQLite owner) and receives the two entry points the transport pump
 * and the acceptance surfaces use — `service` (EC-05a/b/c commands) and
 * `status` (A05 read-only view). No new authority, no second registry: both
 * are constructed over the same `SyncStateStore`/`HandoffStore` instances.
 *
 * This module is still A03-owned sync code; it does not touch package indexes,
 * `app.ts`, `worker.ts` or any other author's files.
 */

import { openSqliteHandoffStore, type HandoffSqliteDatabase } from './handoff-store.js';
import { openSqliteSyncStateStore } from './sync-state-store.js';
import { SyncService } from './service.js';
import { SyncStatusViewer } from './status-view.js';
import { SessionSyncDomain } from './session-domain.js';
import { ArtifactSyncDomain } from './artifact-domain.js';
import { DocumentSyncDomain } from './document-domain.js';
import { MemorySyncDomain, type MemoryScopeRef } from './memory-domain.js';
import { ModelConfigSyncDomain } from './model-domain.js';
import type { HandoffGovernancePort, HandoffStore } from './handoff.js';
import type { SyncDomainPort, SyncResourceKind, SyncScope, SyncStateStore } from './types.js';
import type { SyncSelection } from './selection.js';
import {
  assertPgTransactionBound,
  pgDatabaseClock,
  pgTimeParam,
  sqliteTimeParam,
  SYNC_MAX_TRANSACTION_DURATION_MS,
  type SyncClock,
  type SyncClockQueryFn,
  type SyncTimeParam
} from './watermark-window.js';

/** The one query shape every domain adapter accepts (PG `$n` or SQLite `?`). */
export type SyncDomainQuery = (
  sql: string,
  params: readonly (string | number | null)[]
) => Promise<Record<string, unknown>[]>;

export interface SyncDomainWiring {
  readonly query: SyncDomainQuery;
  readonly documentSourceTable?: 'document_revisions' | 'document_sync_heads';
  /** `(index) => '$'+index` for PG (default) or `() => '?'` for SQLite. */
  readonly placeholder?: (index: number) => string;
  /**
   * Memory visibility comes from the memory engine's own authority. It is a
   * function, not a new exported port, and is only wired by the composition
   * root; without it the memory domain simply is not registered.
   */
  readonly memory?: {
    readonly visibleScopes: (scope: SyncScope) => Promise<readonly MemoryScopeRef[]>;
  };
  /**
   * Explicit per-resource selection. Omitted kinds stay unconstrained;
   * `[]` selects nothing. Each domain folds its selection into its projection
   * generation, so changing a selection rebuilds cursors instead of silently
   * reusing a stream minted for another range. `workspaceIds` (the resolved
   * project/workspace set) is accepted by the Session domain only; the other
   * adapters refuse it rather than syncing more than was selected.
   */
  readonly selection?: Partial<Record<SyncResourceKind, SyncSelection>>;
  /**
   * Kinds this host can actually serve. Omitted ⇒ the four core kinds (and
   * `memory` when it is wired). A host whose tables/projections do not cover a
   * kind MUST omit it instead of registering a domain that will fail on every
   * pull — an unregistered kind is refused by `SyncService.domain()` with an
   * explicit error, which is the honest answer. The cloud's `model-config`
   * registration is exactly this case until the PG projection is ruled on.
   *
   * `memory` additionally requires `memory.visibleScopes`; listing it without
   * that authority is a wiring mistake, so it simply stays unregistered.
   */
  readonly kinds?: readonly SyncResourceKind[];
  /**
   * S16 lagging window. Every domain reads through
   * `dbNow - maxTransactionDurationMs` and never lets a cursor pass that bound,
   * so a transaction still in flight can never commit behind an advanced
   * position. These are wiring decisions, not domain defaults:
   *
   * - The desktop host has ONE synchronous writer, so `D = 0` is provable and
   *   the in-process stamp clock (`Date.now`, which the desktop stores write)
   *   is the authority (`openSqliteSyncRuntime` defaults to exactly that).
   * - The cloud host MUST inject the value returned by `cloudSyncHorizon`
   *   (DB clock, ISO-8601 binds, declared horizon at or above the server's
   *   resolved `transaction_timeout`). It proves the bound at boot and is
   *   fail-closed. A host clock can skew against the database clock and
   *   silently break the proof; it is only the last-resort default.
   */
  readonly clock?: SyncClock;
  readonly maxTransactionDurationMs?: number;
  /** Dialect encoding of an instant: PG binds ISO-8601 text, SQLite epoch ms. */
  readonly timeParam?: SyncTimeParam;
}

/**
 * Build the domain map. Callers register only the domains their host can
 * serve (`kinds`); an unregistered kind is refused by `SyncService.domain()`
 * rather than silently answered with an empty stream or failing on a table the
 * host does not have.
 */
export function buildSyncDomains(
  input: SyncDomainWiring
): Partial<Record<SyncResourceKind, SyncDomainPort>> {
  const optionsFor = (
    kind: SyncResourceKind
  ): {
    placeholder?: (index: number) => string;
    selection?: SyncSelection;
    clock?: SyncClock;
    maxTransactionDurationMs?: number;
    timeParam?: SyncTimeParam;
  } => {
    const base = input.placeholder === undefined ? {} : { placeholder: input.placeholder };
    const horizon = input.clock === undefined ? {} : { clock: input.clock };
    const bounded =
      input.maxTransactionDurationMs === undefined
        ? {}
        : { maxTransactionDurationMs: input.maxTransactionDurationMs };
    const encoded = input.timeParam === undefined ? {} : { timeParam: input.timeParam };
    const selection = input.selection?.[kind];
    const shared = { ...base, ...horizon, ...bounded, ...encoded };
    return selection === undefined ? shared : { ...shared, selection };
  };
  const wanted = input.kinds === undefined ? null : new Set(input.kinds);
  const want = (kind: SyncResourceKind): boolean => wanted === null || wanted.has(kind);
  const domains: Partial<Record<SyncResourceKind, SyncDomainPort>> = {};
  if (want('session')) domains.session = new SessionSyncDomain(input.query, optionsFor('session'));
  if (want('artifact'))
    domains.artifact = new ArtifactSyncDomain(input.query, optionsFor('artifact'));
  if (want('document'))
    domains.document = new DocumentSyncDomain(input.query, {
      ...optionsFor('document'),
      ...(input.documentSourceTable ? { sourceTable: input.documentSourceTable } : {})
    });
  if (want('model-config'))
    domains['model-config'] = new ModelConfigSyncDomain(input.query, optionsFor('model-config'));
  if (input.memory !== undefined && want('memory')) {
    domains.memory = new MemorySyncDomain(input.query, {
      ...optionsFor('memory'),
      visibleScopes: input.memory.visibleScopes
    });
  }
  return domains;
}

/** The three horizon options a cloud host must inject, as one value. */
export interface CloudSyncHorizon {
  readonly clock: SyncClock;
  readonly maxTransactionDurationMs: number;
  readonly timeParam: SyncTimeParam;
}

/**
 * Cloud-side S16 wiring, in one call: prove the horizon, then hand back the
 * options `buildSyncDomains` needs.
 *
 * The proof is not optional. `assertPgTransactionBound` reads the server's
 * `transaction_timeout` and version and throws `SyncHorizonUnprovenError`
 * unless the server is PostgreSQL 17+ with a finite timeout no larger than
 * `maxTransactionDurationMs`. Without that bound the lagging watermark window
 * has no theorem behind it, so serving the cloud sync face anyway would be
 * silently claiming S16. A composition that cannot satisfy the bound either
 * fixes the server or leaves the sync face unmounted; it must not catch this
 * to keep booting (see the S16 note in `.local/edge-cloud-agents/A03.md`).
 *
 * The clock is the database's own `clock_timestamp()` and timestamp binds are
 * ISO-8601 — the same authority that stamps `sessions.updated_at`. A host
 * clock is never used here: it can skew against the database clock and break
 * the proof.
 */
export async function cloudSyncHorizon(
  query: SyncClockQueryFn,
  maxTransactionDurationMs: number = SYNC_MAX_TRANSACTION_DURATION_MS
): Promise<CloudSyncHorizon> {
  await assertPgTransactionBound(query, maxTransactionDurationMs);
  return {
    clock: pgDatabaseClock(query),
    maxTransactionDurationMs,
    timeParam: pgTimeParam
  };
}

export interface SyncRuntimeOptions {
  readonly state: SyncStateStore;
  readonly handoff: HandoffStore;
  readonly domains: Partial<Record<SyncResourceKind, SyncDomainPort>>;
  readonly governance?: HandoffGovernancePort;
  readonly now?: () => Date;
  readonly pageLimit?: number;
}

export interface SyncRuntime {
  /** Transport pump entry point (EC-05a/b/c). */
  readonly service: SyncService;
  /** Read-only cross-host status/conflict view. */
  readonly status: SyncStatusViewer;
}

export function createSyncRuntime(options: SyncRuntimeOptions): SyncRuntime {
  const service = new SyncService({
    state: options.state,
    handoff: options.handoff,
    domains: options.domains,
    ...(options.governance === undefined ? {} : { governance: options.governance }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.pageLimit === undefined ? {} : { pageLimit: options.pageLimit })
  });
  const status = new SyncStatusViewer({
    state: options.state,
    handoff: options.handoff,
    ...(options.now === undefined ? {} : { now: options.now })
  });
  return { service, status };
}

export interface SqliteSyncRuntimeOptions {
  readonly database: HandoffSqliteDatabase;
  readonly domains: SyncDomainWiring;
  readonly governance?: HandoffGovernancePort;
  readonly now?: () => Date;
  readonly pageLimit?: number;
}

/**
 * Desktop/host helper: opens the SQLite-owned sync state (migrations included)
 * and returns the same runtime. The SQLite owner is borrowed, never created
 * here; a second owner would violate the single-writer rule.
 */
export async function openSqliteSyncRuntime(
  options: SqliteSyncRuntimeOptions
): Promise<SyncRuntime> {
  const state = await openSqliteSyncStateStore(options.database);
  const handoff = await openSqliteHandoffStore(options.database);
  // S16 defaults for THIS host: one synchronous writer (the SQLite worker
  // runs a whole transaction with no interleaving) ⇒ `commit - stamp = 0` is
  // provable, so the horizon is 0. The clock must be the one that STAMPS the
  // rows: the desktop stores in this process write `Date.now()` values, so the
  // host clock is the authority here (the database clock is a different
  // implementation and can be a fraction of a millisecond behind — that would
  // only withhold, never skip, but it would also make freshly committed rows
  // briefly invisible). A caller that stamps rows with SQLite's own clock
  // injects `sqliteDatabaseClock` explicitly.
  const wiring: SyncDomainWiring =
    options.domains.clock === undefined && options.domains.maxTransactionDurationMs === undefined
      ? {
          ...options.domains,
          clock: () => Promise.resolve(Date.now()),
          maxTransactionDurationMs: 0,
          timeParam: options.domains.timeParam ?? sqliteTimeParam
        }
      : options.domains;
  return createSyncRuntime({
    state,
    handoff,
    domains: buildSyncDomains(wiring),
    ...(options.governance === undefined ? {} : { governance: options.governance }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.pageLimit === undefined ? {} : { pageLimit: options.pageLimit })
  });
}
