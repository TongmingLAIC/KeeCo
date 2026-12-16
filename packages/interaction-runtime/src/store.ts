import type { InteractionKind, Revision } from '@keeco/interaction-contracts';

export type { InteractionKind };
import type { TrustedResourceSpec } from './provider.js';

/**
 * WP03 persistence port for interaction resources, activations, leases,
 * operation bindings and cancel tombstones — design §7/§9.
 *
 * Every mutating operation is ONE transaction: queue insert and tombstone
 * check, lease CAS and fence bump, receipt settle and event append commit or
 * roll back together. No implementation may use process memory as the source
 * of truth for exclusivity — the lease surface check must be observable from
 * two independent store connections (§9.2 "不能用内存 Map 锁作为多进程全局独占证明").
 *
 * The run ledger (agent_runs/agent_calls/agent_attempts) stays the invocation
 * authority: `interaction_operation_bindings` records only the
 * resource/lease/fence mapping and the interaction dispatch state. Bindings
 * reference the existing invocation by (authorityDomain, nodeId, invocationId)
 * — never a second success state.
 */

export interface InteractionScope {
  tenantId: string;
  workspaceId: string;
}

export const RESOURCE_STATUSES = [
  'requested',
  'provisioning',
  'ready',
  'active',
  'draining',
  'closed',
  'unavailable',
  'quarantined'
] as const;
export type ResourceStatus = (typeof RESOURCE_STATUSES)[number];

/** Statuses that own a live current activation. */
export const RESOURCE_ACTIVE_SET: readonly ResourceStatus[] = ['ready', 'active', 'draining'];

export const ACTIVATION_STATUSES = [
  'starting',
  'ready',
  'active',
  'draining',
  'closed',
  'failed'
] as const;
export type ActivationStatus = (typeof ACTIVATION_STATUSES)[number];

export const OPERATION_STATES = [
  'accepted',
  'dispatched',
  'executing',
  'awaiting_verification',
  'settled',
  'unknown',
  'archived'
] as const;
export type OperationState = (typeof OPERATION_STATES)[number];

export type LeaseMode = 'agent' | 'human' | 'paused';
export type LeaseHolder =
  | { readonly kind: 'run'; readonly runId: string }
  | { readonly kind: 'controller'; readonly subjectId: string };

export interface AcquireLeaseInput {
  callScoped?: true;
  interruptedLeaseId?: string;
  leaseId: string;
  resourceId: string;
  holder: LeaseHolder;
  mode: LeaseMode;
  ttlMs: number;
  now: Date;
  /** Pin a transfer to the same surface and control epoch inside the grant transaction. */
  expected?: { activationId: string; fence: bigint };
}

export interface ResourceRecord {
  readonly id: string;
  readonly scope: InteractionScope;
  readonly ownerSubjectId: string;
  readonly nodeId: string;
  readonly kind: InteractionKind;
  /**
   * The physical surface this resource competes on: desktop-class
   * resources share `node + OS user session + desktop`; isolated browser
   * runners carry null (their instance is the exclusive unit itself).
   */
  readonly exclusivityKey: string | null;
  /** Trusted launch recipe snapshot (§8 TrustedResourceSpec). */
  readonly launchSpec: TrustedResourceSpec;
  readonly status: ResourceStatus;
  readonly statusReason: string | null;
  /** Monotonic control counter — raised on revoke/transfer/pause-stop. */
  readonly fence: bigint;
  /** Desktop-class re-grant gate: set until the old instance is quiescent. */
  readonly quiescentPending: boolean;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ActivationRecord {
  readonly id: string;
  readonly resourceId: string;
  readonly generation: Revision;
  readonly hostLaunchGeneration: Revision;
  readonly status: ActivationStatus;
  readonly createdAt: string;
  readonly closedAt: string | null;
}

export interface LeaseRecord {
  /** An application borrow lasts for one tool call at its original fence. */
  readonly callScoped?: true;
  /** Set only on a controller lease granted after revoking this exact run lease. */
  readonly interruptedLeaseId?: string;
  readonly id: string;
  readonly resourceId: string;
  readonly activationId: string;
  readonly holder: LeaseHolder;
  readonly mode: LeaseMode;
  readonly fence: bigint;
  readonly deadlineAt: string;
  readonly status: 'active' | 'released' | 'expired' | 'revoked';
  readonly revokedReason: string | null;
  readonly createdAt: string;
  readonly releasedAt: string | null;
  readonly revokedAt: string | null;
}

export interface OperationRecord {
  readonly id: string;
  readonly authorityDomain: string;
  readonly nodeId: string;
  readonly invocationId: string;
  readonly runId: string;
  readonly resourceId: string;
  readonly leaseId: string;
  readonly fence: bigint;
  readonly argsDigest: string;
  readonly kind: 'action' | 'wait' | 'close';
  readonly state: OperationState;
  readonly stateReason: string | null;
  readonly deadlineAt: string;
  readonly enqueuedAt: string;
  readonly dispatchedAt: string | null;
  readonly executingAt: string | null;
  readonly settledAt: string | null;
  readonly receipt: unknown;
}

export interface TombstoneRecord {
  readonly id: string;
  readonly operationId: string | null;
  readonly resourceId: string | null;
  readonly leaseId: string | null;
  /**
   * The resource fence epoch this stone kills (0 when not resource-bound).
   * Wall-clock ordering cannot separate a stop from the re-grant that follows
   * it — the fence is the monotonic discriminator.
   */
  readonly resourceFence: bigint;
  readonly reason: string;
  readonly createdAt: string;
}

export interface ResourceEventRow {
  readonly resourceId: string;
  readonly seq: number;
  readonly type: string;
  readonly payload: Record<string, unknown>;
  readonly occurredAt: string;
}

/**
 * A recorded target annotation: a human element
 * mark bound to the observation (and transform) revision it was made
 * against. Audit/context record only — the Session steer pipeline remains
 * the only path it reaches a model through.
 */
export interface TargetAnnotationRecord {
  readonly id: string;
  readonly resourceId: string;
  readonly ownerSubjectId: string;
  readonly targetRef: string;
  readonly observationId: string;
  readonly revision: number;
  readonly transformRevision: number | null;
  readonly note: string;
  readonly createdAt: string;
}

/**
 * One delivered file from a browser.files tool call, keyed by the ledger
 * call id (the client-facing deliveryId). The attachment itself is an owned
 * artifact; this row is the form-independent index onto it.
 */
export interface DeliveryRecord {
  readonly id: string;
  readonly callId: string;
  readonly resourceId: string;
  readonly ownerSubjectId: string;
  readonly attachmentId: string;
  readonly filename: string;
  readonly byteSize: number;
  readonly createdAt: string;
}

export type OpenResourceResult =
  | { outcome: 'created'; resource: ResourceRecord }
  | { outcome: 'duplicate'; resource: ResourceRecord };

export type StartActivationResult =
  | { outcome: 'started'; activation: ActivationRecord }
  | { outcome: 'refused'; reason: 'resource-closed' | 'activation-open' | 'resource-quarantined' };

export type AcquireLeaseResult =
  | { outcome: 'granted'; lease: LeaseRecord }
  | {
      outcome: 'refused';
      reason:
        | 'resource-unavailable'
        | 'resource-quarantined'
        | 'surface-busy'
        | 'lease-active'
        | 'transfer-stale'
        | 'quiescent-pending'
        | 'activation-missing';
    };

export type EnqueueResult =
  | { outcome: 'accepted'; operation: OperationRecord }
  | { outcome: 'duplicate'; operation: OperationRecord }
  | { outcome: 'digest-conflict'; operation: OperationRecord }
  | {
      outcome: 'refused';
      reason:
        | 'tombstoned'
        | 'lease-inactive'
        | 'lease-paused'
        | 'fence-stale'
        | 'resource-inactive'
        | 'deadline-past';
    };

export type SettleResult =
  | { outcome: 'settled'; operation: OperationRecord }
  | { outcome: 'duplicate'; operation: OperationRecord }
  | { outcome: 'archived'; operation: OperationRecord; reason: string };

export interface OperationClaim {
  readonly operation: OperationRecord;
  readonly lease: LeaseRecord;
  readonly activation: ActivationRecord;
  readonly resource: ResourceRecord;
}

/**
 * The interaction store port. Mirror of the run ledger's discipline
 * (agent-runtime store/port.ts): transactions only, CAS via version/fence,
 * receipts archive instead of overwriting stale facts, unknown effects are
 * preserved and never retried blind.
 */
export interface InteractionStore {
  // -- resources -------------------------------------------------------------
  openResource(input: {
    resourceId: string;
    scope: InteractionScope;
    ownerSubjectId: string;
    nodeId: string;
    kind: InteractionKind;
    exclusivityKey: string | null;
    launchSpec: TrustedResourceSpec;
    now: Date;
  }): Promise<OpenResourceResult>;
  transitionResource(
    resourceId: string,
    expectedVersion: number,
    patch: {
      status?: ResourceStatus;
      statusReason?: string | null;
      quiescentPending?: boolean;
    },
    now: Date
  ): Promise<ResourceRecord | null>;
  getResource(resourceId: string): Promise<ResourceRecord | null>;
  /**
   * Owner-scoped listing: the session surface discovery face. Filters
   * by kind and/or an explicit status set; bounded, newest-first. The owner
   * column is the whole authorization — no cross-account rows ever leave.
   */
  listResourcesByOwner(
    ownerSubjectId: string,
    filter?: { kind?: InteractionKind; statuses?: readonly ResourceStatus[] }
  ): Promise<ResourceRecord[]>;
  /**
   * System-wide status listing — the recovery/reaper face, NOT
   * an owner-authorized surface: only the recovery sweep and operator
   * diagnostics may call it, never a client route. Oldest first (the oldest
   * orphan is the best reap candidate), bounded by `limit`.
   */
  listResourcesByStatuses(
    statuses: readonly ResourceStatus[],
    limit?: number
  ): Promise<ResourceRecord[]>;
  /**
   * Enterprise-provenance listing (AGENTS.md 企业资源撤销边界): resources whose
   * sealed spec quotes this exact endpoint entity id. The endpoint-revoke
   * sweep is the caller — it tombstones every match so leases, controller
   * tokens and view tickets die at the fence, then the recovery reaper closes
   * them through the real lifecycle. Exact-id semantics: a re-registered
   * same-ref row has a NEW id, so its resources never appear here.
   */
  listResourcesByAttachEndpoint(
    endpointId: string,
    statuses?: readonly ResourceStatus[]
  ): Promise<ResourceRecord[]>;
  /**
   * Per-node live count (WP12 step 5 capacity limit): how many resources on
   * this node currently sit in the given statuses. The capacity check at the
   * open boundary and the ops face are the callers; it is a COUNT, not an
   * authorization surface. Advisory under concurrent opens — the single
   * local-driver process is today's only opener per node; hard per-node
   * serialization arrives with WP08 remote nodes.
   */
  countResourcesByNode(nodeId: string, statuses: readonly ResourceStatus[]): Promise<number>;
  /**
   * Tenant-scoped status aggregate (WP12 step 5 ops face): exact per-status
   * counts for one tenant, never a bounded sample. Operator diagnostics only
   * — the route above it gates on a tenant permission, never owner scope.
   */
  resourceStatusCountsByTenant(
    tenantId: string
  ): Promise<Array<{ status: ResourceStatus; count: number }>>;
  /**
   * Tenant-scoped bounded listing (WP12 step 5 ops face): newest first, for
   * the 权限归属 view (which account holds what live resource). Same
   * operator-diagnostics-only contract as the counts above.
   */
  listResourcesByTenant(
    tenantId: string,
    filter?: { statuses?: readonly ResourceStatus[]; limit?: number }
  ): Promise<ResourceRecord[]>;
  appendResourceEvent(
    resourceId: string,
    event: { type: string; payload: Record<string, unknown> },
    now: Date
  ): Promise<ResourceEventRow>;
  listResourceEvents(resourceId: string, limit?: number): Promise<ResourceEventRow[]>;

  // -- activations -------------------------------------------------------------
  startActivation(input: {
    activationId: string;
    resourceId: string;
    now: Date;
  }): Promise<StartActivationResult>;
  /**
   * Activation lifecycle move (starting→ready→active→draining→closed/failed);
   * closed/failed stamp `closedAt` and release the one-current slot.
   */
  updateActivationStatus(
    activationId: string,
    status: ActivationStatus,
    now: Date
  ): Promise<ActivationRecord | null>;
  currentActivation(resourceId: string): Promise<ActivationRecord | null>;

  // -- leases ------------------------------------------------------------------
  acquireLease(input: AcquireLeaseInput): Promise<AcquireLeaseResult>;
  renewLease(input: {
    leaseId: string;
    expectedFence: bigint;
    ttlMs: number;
    now: Date;
  }): Promise<boolean>;
  /** Voluntary give-up by the current holder; does not raise the fence. */
  releaseLease(input: { leaseId: string; expectedFence: bigint; now: Date }): Promise<boolean>;
  /** Control-plane revocation (takeover/stop): raises the resource fence. */
  revokeLease(input: {
    leaseId: string;
    reason: string;
    now: Date;
    onlyIfActive?: boolean;
  }): Promise<LeaseRecord | null>;
  /**
   * Deadline expiry (recovery): active → expired, raises the resource fence,
   * and sets quiescent-pending on desktop-class resources so the same surface
   * is not re-granted until the old instance is confirmed quiescent.
   */
  expireLease(input: {
    leaseId: string;
    now: Date;
    expectedDeadlineAt?: string;
  }): Promise<LeaseRecord | null>;
  /** Pause keeps the lease but stops input (mode→paused); does not raise fence. */
  pauseLease(input: { leaseId: string; now: Date }): Promise<LeaseRecord | null>;
  getLease(leaseId: string): Promise<LeaseRecord | null>;
  /** Active leases only; recovery decides expiry by comparing deadlines. */
  listActiveLeases(): Promise<LeaseRecord[]>;
  /** Lease history for recovery and audit, newest first. */
  listResourceLeases(resourceId: string): Promise<LeaseRecord[]>;

  // -- operations -----------------------------------------------------------------
  enqueueOperation(input: {
    operationId: string;
    authorityDomain: string;
    nodeId: string;
    invocationId: string;
    runId: string;
    resourceId: string;
    leaseId: string;
    argsDigest: string;
    kind: 'action' | 'wait' | 'close';
    deadlineAt: Date;
    now: Date;
  }): Promise<EnqueueResult>;
  /**
   * Claims the next queueable operation of the resource in one transaction:
   * accepted → dispatched with the PRE-DISPATCH recheck (lease active and
   * unpaused, fence current, deadline future, no tombstone). A failed recheck
   * returns `{ stalled, reason }` once so the controller stops dispatching
   * instead of draining the queue into refusals.
   */
  claimNextOperation(
    resourceId: string,
    input: { workerId: string; now: Date }
  ): Promise<OperationClaim | { stalled: string } | null>;
  /** Execution marker written BEFORE the provider call. */
  markExecuting(operationId: string, now: Date): Promise<boolean>;
  settleOperation(input: {
    operationId: string;
    receipt: unknown;
    now: Date;
    /**
     * Journal reconciliation evidence (§9.3 crash recovery): a node-journal
     * proven receipt settles even under a dead/stale lease, and the incident
     * is preserved in the record instead of being overwritten silently.
     */
    journalEvidence?: boolean;
  }): Promise<SettleResult>;
  /** Preserve an undeterminable effect: never re-dispatched. */
  markUnknown(operationId: string, reason: string, now: Date): Promise<OperationRecord | null>;
  /**
   * Archive an operation that certainly never reached the provider: still
   * `accepted`, or claimed (`dispatched`) but crashed before the executing
   * marker — no provider call was possible, so unlike markUnknown no effect
   * can exist.
   */
  archiveOperation(operationId: string, reason: string, now: Date): Promise<OperationRecord | null>;
  getOperation(operationId: string): Promise<OperationRecord | null>;
  getOperationByKey(input: {
    authorityDomain: string;
    nodeId: string;
    invocationId: string;
  }): Promise<OperationRecord | null>;
  listOperations(input: {
    resourceId?: string;
    states?: readonly OperationState[];
    limit?: number;
  }): Promise<OperationRecord[]>;
  /**
   * Tenant-scoped per-state aggregate (WP12 step 5 ops face): operations
   * joined through their resource rows to one tenant, exact counts, never a
   * bounded sample. Operator diagnostics only, behind the ops route's
   * permission gate.
   */
  operationStateCountsByTenant(
    tenantId: string
  ): Promise<Array<{ state: OperationState; count: number }>>;

  // -- tombstones (high-priority control channel) ----------------------------------
  /**
   * Writes a cancel tombstone in its own transaction — never blocked by
   * other work. Scope rules:
   * - `operationId` set: single-operation cancel; blocks that operation
   *   alone, never a lease.
   * - `leaseId` set (with or without `resourceId`): blocks that exact lease.
   * - only `resourceId` set (stop/close): resource-scoped — the store bumps
   *   the resource fence in the SAME transaction and records the pre-bump
   *   fence as the killed epoch, so any lease granted later (necessarily at
   *   a higher fence) is fresh work. The bump also makes a crash between
   *   the stone and the following revoke safe: the old lease's fence goes
   *   stale even if the revoke never lands.
   */
  writeTombstone(input: {
    tombstoneId: string;
    operationId?: string | null;
    resourceId?: string | null;
    leaseId?: string | null;
    reason: string;
    now: Date;
  }): Promise<TombstoneRecord>;
  listTombstones(input: {
    resourceId?: string;
    leaseId?: string;
    operationId?: string;
    since?: Date;
    limit?: number;
  }): Promise<TombstoneRecord[]>;

  // -- target annotations ---------------------------------------------
  /**
   * Owner-scoped append of validated annotations. Idempotent per annotation
   * id; the caller has already proven freshness (revision against the live
   * surface) — the store is the record, not the validator.
   */
  recordAnnotation(input: {
    annotationId: string;
    resourceId: string;
    ownerSubjectId: string;
    targetRef: string;
    observationId: string;
    revision: number;
    transformRevision: number | null;
    note: string;
    now: Date;
  }): Promise<TargetAnnotationRecord>;
  /** Newest-first, owner column filtered — no cross-account rows leave. */
  listAnnotations(input: {
    ownerSubjectId: string;
    resourceId?: string;
    limit?: number;
  }): Promise<TargetAnnotationRecord[]>;

  // -- file deliveries (receiveFiles backing) -----------------------------------
  /**
   * Records the files one browser.files call actually delivered (outcome
   * 'delivered' entries only). Idempotent per (callId, attachmentId) — a
   * replayed tool call must not double-count a file.
   */
  recordDelivery(input: {
    deliveryId: string;
    callId: string;
    resourceId: string;
    ownerSubjectId: string;
    attachmentId: string;
    filename: string;
    byteSize: number;
    now: Date;
  }): Promise<DeliveryRecord>;
  /** Owner-scoped delivery rows for one call id (empty when none). */
  deliveriesForCall(input: { callId: string; ownerSubjectId: string }): Promise<DeliveryRecord[]>;
  /** Newest-first delivery rows across the owner's resources. */
  listDeliveries(input: {
    ownerSubjectId: string;
    resourceId?: string;
    limit?: number;
  }): Promise<DeliveryRecord[]>;

  // -- session ↔ resource association (Browser Use ④-2) ------------------------
  /**
   * Durable explicit association between a unified session and the browser
   * resource its run opened — recorded by the tool invoker at browser.open
   * when the run carries a session context; session-less runs never
   * associate. Idempotent per (sessionId, resourceId): a replayed open keeps
   * the first association timestamp.
   */
  associateSessionResource(input: {
    sessionId: string;
    resourceId: string;
    ownerSubjectId: string;
    now: Date;
  }): Promise<void>;
  /**
   * The session pane's discovery face: resources explicitly associated with
   * this session, newest association first. The owner column is the whole
   * authorization — another account's session id returns empty, with no
   * existence leak.
   */
  listSessionResources(input: {
    ownerSubjectId: string;
    sessionId: string;
    limit?: number;
  }): Promise<ResourceRecord[]>;
  listResourceSessions(ownerSubjectId: string, resourceId: string): Promise<string[]>;
}

// ---------------------------------------------------------------------------
// Pure domain rules shared by every implementation
// ---------------------------------------------------------------------------

/** Can a lease be granted on this resource state at all? */
export function leaseGrantableResource(status: ResourceStatus): boolean {
  return status === 'ready' || status === 'active';
}

/**
 * A tombstone blocks operations of the control epoch it killed (§9.4:
 * stop/pause blocks the stopped lease's queued and in-flight work).
 * Epochs, not wall-clock: an operation-scoped stone (cancel of one
 * operation) blocks that operation alone; a lease-scoped stone blocks its
 * exact lease; a resource-scoped stone blocks every lease at or below its
 * recorded fence. A lease granted at a HIGHER fence is fresh work under a
 * new epoch and is never blocked by an older stone — exclusivity itself is
 * the lease/queue's job.
 */
export function tombstoneBlocks(
  tombstones: readonly TombstoneRecord[],
  lease: LeaseRecord,
  operationId?: string
): TombstoneRecord | null {
  if (operationId !== undefined) {
    const scoped = tombstones.find((stone) => stone.operationId === operationId);
    if (scoped) return scoped;
  }
  return (
    tombstones.find(
      (stone) =>
        stone.operationId === null &&
        ((stone.leaseId !== null && stone.leaseId === lease.id) ||
          (stone.leaseId === null &&
            stone.resourceId === lease.resourceId &&
            lease.fence <= stone.resourceFence))
    ) ?? null
  );
}

/** The F2-analog settle guard: only the current control epoch advances. */
export function settleAdmissible(
  operation: OperationRecord,
  lease: LeaseRecord,
  resource: ResourceRecord,
  now: Date
): { admit: true } | { admit: false; reason: string } {
  if (operation.state === 'settled' || operation.state === 'unknown')
    return { admit: false, reason: 'already-settled' };
  if (lease.status !== 'active') return { admit: false, reason: `lease-${lease.status}` };
  if (operation.fence !== resource.fence) return { admit: false, reason: 'fence-stale' };
  if (Date.parse(operation.deadlineAt) < now.getTime())
    return { admit: false, reason: 'deadline-past' };
  return { admit: true };
}
