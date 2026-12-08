import { SyncError } from './types.js';
/**
 * EC-05 host facade.
 *
 * The API layer above this file transports pages and commands; it never
 * interprets a cursor, never reads a business table and never holds authority
 * state of its own. Everything a route or the desktop owner needs is exposed
 * here as one call against the ports A03 owns.
 *
 * Composition:
 *   new SyncService({
 *     state: cloud ? new SqlSyncStateStore(engine) : await openSqliteSyncStateStore(db),
 *     handoff: cloud ? new SqlHandoffStore(engine, { owner: 'account' }) : await openSqliteHandoffStore(db),
 *     domains: {
 *       session: new SessionSyncDomain(query, { placeholder }),
 *       artifact: new ArtifactSyncDomain(query, { placeholder }),
 *       'model-config': new ModelConfigSyncDomain(query, { placeholder })
 *     },
 *     governance: enterprisePolicyPort
 *   })
 */

import { AuthorityHandoffCoordinator, type HandoffCoordinatorOptions } from './handoff.js';
import { SyncEngine } from './engine.js';
import type { SyncCursorPayload } from './cursor.js';
import type {
  SyncChange,
  SyncConflict,
  SyncDomainPort,
  SyncIncrementalPage,
  SyncPendingIntent,
  SyncPendingOutcome,
  SyncResourceKind,
  SyncScope,
  SyncStateStore,
  SyncTombstone
} from './types.js';
import type {
  HandoffGovernancePort,
  HandoffProof,
  HandoffRecord,
  HandoffStore
} from './handoff.js';
import type { SyncSnapshotResult, SyncPullOutcome } from './engine.js';

export interface SyncServiceOptions {
  readonly state: SyncStateStore;
  readonly handoff: HandoffStore;
  readonly domains: Partial<Record<SyncResourceKind, SyncDomainPort<unknown>>>;
  readonly governance?: HandoffGovernancePort;
  readonly now?: () => Date;
  readonly pageLimit?: number;
}

export interface SyncCheckpointStatus {
  readonly scope: SyncScope;
  readonly checkpointId: string;
  /** Whether an incremental baseline exists; false means "snapshot first". */
  readonly hasCursor: boolean;
  readonly cursor: string | null;
  readonly authorizationGeneration: string;
  readonly pendingIntents: number;
  readonly tombstones: number;
}

export class SyncService {
  private readonly engine: SyncEngine;
  private readonly coordinator: AuthorityHandoffCoordinator;
  private readonly state: SyncStateStore;
  private readonly domains: Partial<Record<SyncResourceKind, SyncDomainPort<unknown>>>;
  private readonly now: () => Date;

  constructor(options: SyncServiceOptions) {
    this.state = options.state;
    this.domains = options.domains;
    this.now = options.now ?? (() => new Date());
    this.engine = new SyncEngine(options.state, {
      now: this.now,
      ...(options.pageLimit !== undefined ? { pageLimit: options.pageLimit } : {})
    });
    const coordinatorOptions: HandoffCoordinatorOptions = {
      now: this.now,
      ...(options.governance ? { governance: options.governance } : {})
    };
    this.coordinator = new AuthorityHandoffCoordinator(options.handoff, coordinatorOptions);
  }

  // ---- selective sync (EC-05b) ------------------------------------------------

  async status(scope: SyncScope, checkpointId: string): Promise<SyncCheckpointStatus> {
    const cursor = await this.state.readCursor(scope, checkpointId);
    const open = await this.state.listOpenIntents(scope.tenantId, 1_000);
    const tombstones = await this.state.listTombstones(
      scope.tenantId,
      scope.resourceKind,
      new Date(0).toISOString(),
      1_000
    );
    return {
      scope,
      checkpointId,
      hasCursor: cursor !== null,
      cursor,
      authorizationGeneration: await this.state.authorizationGeneration(scope.tenantId),
      pendingIntents: open.length,
      tombstones: tombstones.length
    };
  }

  async snapshotPage<T>(scope: SyncScope, cursor: string | null): Promise<SyncSnapshotResult<T>> {
    // `async` on purpose: an unregistered domain must REJECT this promise,
    // never throw before the caller has one (a sync throw escapes
    // `.rejects` and the transport's typed-error mapping alike).
    return this.engine.snapshotPage(scope, this.domain<T>(scope), cursor);
  }

  /** Commits the snapshot baseline returned by the final `snapshotPage`. */
  async commitBaseline(
    scope: SyncScope,
    checkpointId: string,
    cursor: string
  ): Promise<'committed' | 'stale'> {
    return this.state.commitCursor(scope, checkpointId, null, cursor, this.now());
  }

  async pull<T>(
    scope: SyncScope,
    checkpointId: string,
    apply: (changes: readonly SyncChange<T>[]) => Promise<void>
  ): Promise<SyncPullOutcome> {
    return this.engine.pull(scope, this.domain<T>(scope), checkpointId, apply);
  }

  /**
   * One incremental page WITHOUT committing. The transport drives
   * page → apply → commit as separate calls, but through this one facade so
   * the clock, page limit and state store stay single (A01 §9.2: no second
   * stateless engine beside the composed service). Same contract as
   * `SyncEngine.incrementalPage`: the stored bytes are the CAS expectation,
   * and a crash after apply re-fetches the same page.
   */
  async incrementalPage<T>(
    scope: SyncScope,
    checkpointId: string
  ): Promise<{
    page: SyncIncrementalPage<T>;
    previous: SyncCursorPayload;
    stored: string;
  }> {
    return this.engine.incrementalPage(scope, this.domain<T>(scope), checkpointId);
  }

  /** Compare-and-swap of the cursor; same contract as `SyncEngine.commit`. */
  commit(
    scope: SyncScope,
    checkpointId: string,
    expected: string | null,
    next: string
  ): Promise<'committed' | 'stale'> {
    return this.engine.commit(scope, checkpointId, expected, next);
  }

  enqueueIntent(
    scope: SyncScope,
    input: {
      requestKey: string;
      resourceId: string;
      operation: 'upsert' | 'delete';
      payload: unknown;
    }
  ): Promise<{ outcome: 'queued' | 'replayed' | 'conflict'; intent: SyncPendingIntent }> {
    return this.engine.enqueueIntent(scope, input);
  }

  reconnect(
    scope: SyncScope,
    requestKey: string
  ): Promise<{
    intent: SyncPendingIntent | null;
    decision: 'open' | 'settled' | 'stale' | 'missing';
  }> {
    return this.engine.reconnect(scope, requestKey);
  }

  settleIntent(
    scope: SyncScope,
    requestKey: string,
    outcome: Omit<SyncPendingOutcome, 'settledAt'>
  ): Promise<SyncPendingIntent | null> {
    return this.engine.settleIntent(scope, requestKey, outcome);
  }

  recordDeletion(scope: SyncScope, resourceId: string, version: string): Promise<SyncTombstone> {
    return this.engine.recordDeletion(scope, resourceId, version);
  }

  sweepTombstones(): Promise<number> {
    return this.engine.sweepTombstones();
  }

  resolveConflict(
    resourceKind: SyncResourceKind,
    input: {
      resourceId: string;
      baseVersion: string | null;
      localVersion: string | null;
      remoteVersion: string | null;
    }
  ): SyncConflict | null {
    return this.engine.resolveConflict(resourceKind, input);
  }

  // ---- authority handoff (EC-05c) ---------------------------------------------

  requestHandoff(
    input: Parameters<AuthorityHandoffCoordinator['request']>[0]
  ): Promise<HandoffRecord> {
    return this.coordinator.request(input);
  }

  validateHandoff(transferId: string): Promise<HandoffRecord> {
    return this.coordinator.validate(transferId);
  }

  freezeHandoff(transferId: string): Promise<HandoffRecord> {
    return this.coordinator.freeze(transferId);
  }

  snapshotReady(
    transferId: string,
    final: Parameters<AuthorityHandoffCoordinator['snapshotReady']>[1]
  ): Promise<HandoffRecord> {
    return this.coordinator.snapshotReady(transferId, final);
  }

  prepareHandoff(transferId: string): Promise<HandoffRecord> {
    return this.coordinator.prepare(transferId);
  }

  sealHandoff(transferId: string): Promise<{ record: HandoffRecord; proof: HandoffProof }> {
    return this.coordinator.seal(transferId);
  }

  handoffProof(transferId: string): Promise<HandoffProof> {
    return this.coordinator.proof(transferId);
  }

  activateHandoff(transferId: string, proof: HandoffProof): Promise<HandoffRecord> {
    return this.coordinator.activate(transferId, proof);
  }

  completeHandoff(transferId: string): Promise<HandoffRecord> {
    return this.coordinator.complete(transferId);
  }

  abortHandoff(transferId: string, reason: string): Promise<HandoffRecord> {
    return this.coordinator.abort(transferId, reason);
  }

  freezeTimeout(
    transferId: string,
    afterMs: number
  ): ReturnType<AuthorityHandoffCoordinator['freezeTimeout']> {
    return this.coordinator.freezeTimeout(transferId, afterMs);
  }

  inspectRestore(
    tenantId: string,
    resourceKind: HandoffRecord['resourceKind'],
    resourceId: string
  ): ReturnType<AuthorityHandoffCoordinator['inspectRestore']> {
    return this.coordinator.inspectRestore(tenantId, resourceKind, resourceId);
  }

  // ---- internals --------------------------------------------------------------

  private domain<T>(scope: SyncScope): SyncDomainPort<T> {
    const domain = this.domains[scope.resourceKind] as SyncDomainPort<T> | undefined;
    if (!domain)
      throw new SyncError(
        'sync_not_found',
        404,
        `No sync domain registered for ${scope.resourceKind}`
      );
    return domain;
  }
}
