import type {
  ActivationRecord,
  ActivationStatus,
  AcquireLeaseInput,
  AcquireLeaseResult,
  DeliveryRecord,
  EnqueueResult,
  InteractionKind,
  InteractionStore,
  LeaseRecord,
  OpenResourceResult,
  OperationClaim,
  OperationRecord,
  OperationState,
  ResourceEventRow,
  ResourceRecord,
  ResourceStatus,
  SettleResult,
  StartActivationResult,
  TargetAnnotationRecord,
  TombstoneRecord
} from './store.js';
import { leaseGrantableResource, settleAdmissible, tombstoneBlocks } from './store.js';

/**
 * The volatile interaction store of one process. It is not durable and
 * cannot prove exclusivity between processes.
 */
export class InteractionState implements InteractionStore {
  private readonly resources = new Map<string, ResourceRecord>();
  private readonly activations = new Map<string, ActivationRecord>();
  private readonly leases = new Map<string, LeaseRecord>();
  private readonly operations = new Map<string, OperationRecord>();
  private readonly tombstones: TombstoneRecord[] = [];
  private readonly events = new Map<string, ResourceEventRow[]>();
  private readonly annotations = new Map<string, TargetAnnotationRecord>();
  private readonly deliveries = new Map<string, DeliveryRecord>();
  private readonly sessionLinks = new Map<
    string,
    { sessionId: string; resourceId: string; ownerSubjectId: string; associatedAt: string }
  >();
  private mutex: Promise<unknown> = Promise.resolve();

  private serialize<T>(critical: () => T): Promise<T> {
    const run = this.mutex.then(critical);
    this.mutex = run.catch(() => undefined);
    return run;
  }

  // -- resources -------------------------------------------------------------

  openResource(input: {
    resourceId: string;
    scope: { tenantId: string; workspaceId: string };
    ownerSubjectId: string;
    nodeId: string;
    kind: 'browser' | 'computer';
    exclusivityKey: string | null;
    launchSpec: import('./provider.js').TrustedResourceSpec;
    now: Date;
  }): Promise<OpenResourceResult> {
    return this.serialize(() => {
      const existing = this.resources.get(input.resourceId);
      if (existing) return { outcome: 'duplicate', resource: existing };
      const iso = input.now.toISOString();
      const record: ResourceRecord = {
        id: input.resourceId,
        scope: { tenantId: input.scope.tenantId, workspaceId: input.scope.workspaceId },
        ownerSubjectId: input.ownerSubjectId,
        nodeId: input.nodeId,
        kind: input.kind,
        exclusivityKey: input.exclusivityKey,
        launchSpec: input.launchSpec,
        status: 'requested',
        statusReason: null,
        fence: 0n,
        quiescentPending: false,
        version: 1,
        createdAt: iso,
        updatedAt: iso
      };
      this.resources.set(record.id, record);
      return { outcome: 'created', resource: record };
    });
  }

  transitionResource(
    resourceId: string,
    expectedVersion: number,
    patch: { status?: ResourceStatus; statusReason?: string | null; quiescentPending?: boolean },
    now: Date
  ): Promise<ResourceRecord | null> {
    return this.serialize(() => {
      const record = this.resources.get(resourceId);
      if (!record || record.version !== expectedVersion) return null;
      const next: ResourceRecord = {
        ...record,
        status: patch.status ?? record.status,
        statusReason: patch.statusReason !== undefined ? patch.statusReason : record.statusReason,
        quiescentPending: patch.quiescentPending ?? record.quiescentPending,
        version: record.version + 1,
        updatedAt: now.toISOString()
      };
      this.resources.set(resourceId, next);
      return next;
    });
  }

  getResource(resourceId: string): Promise<ResourceRecord | null> {
    return this.serialize(() => this.resources.get(resourceId) ?? null);
  }

  listResourcesByOwner(
    ownerSubjectId: string,
    filter?: { kind?: InteractionKind; statuses?: readonly ResourceStatus[] }
  ): Promise<ResourceRecord[]> {
    return this.serialize(() =>
      [...this.resources.values()]
        .filter(
          (row) =>
            row.ownerSubjectId === ownerSubjectId &&
            (!filter?.kind || row.kind === filter.kind) &&
            (!filter?.statuses || filter.statuses.includes(row.status))
        )
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, 32)
    );
  }

  listResourcesByStatuses(
    statuses: readonly ResourceStatus[],
    limit?: number
  ): Promise<ResourceRecord[]> {
    return this.serialize(() =>
      [...this.resources.values()]
        .filter((row) => statuses.includes(row.status))
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
        .slice(0, limit ?? 64)
    );
  }

  /**
   * Enterprise endpoint revocation sweep (AGENTS.md 企业策略): exact-entity
   * match on the sealed `attachEndpointId` — same-ref re-registered rows get a
   * new id, so only bindings of the revoked row are hit. Absent provenance
   * (personal/config ref) never matches.
   */
  listResourcesByAttachEndpoint(
    endpointId: string,
    statuses?: readonly ResourceStatus[]
  ): Promise<ResourceRecord[]> {
    return this.serialize(() =>
      [...this.resources.values()]
        .filter(
          (row) =>
            row.launchSpec.attachEndpointId === endpointId &&
            (!statuses || statuses.includes(row.status))
        )
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
        .slice(0, 128)
    );
  }

  countResourcesByNode(nodeId: string, statuses: readonly ResourceStatus[]): Promise<number> {
    return this.serialize(
      () =>
        [...this.resources.values()].filter(
          (row) => row.nodeId === nodeId && statuses.includes(row.status)
        ).length
    );
  }

  resourceStatusCountsByTenant(
    tenantId: string
  ): Promise<Array<{ status: ResourceStatus; count: number }>> {
    return this.serialize(() => {
      const counts = new Map<ResourceStatus, number>();
      for (const row of this.resources.values()) {
        if (row.scope.tenantId !== tenantId) continue;
        counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
      }
      return [...counts.entries()].map(([status, count]) => ({ status, count }));
    });
  }

  listResourcesByTenant(
    tenantId: string,
    filter?: { statuses?: readonly ResourceStatus[]; limit?: number }
  ): Promise<ResourceRecord[]> {
    return this.serialize(() =>
      [...this.resources.values()]
        .filter(
          (row) =>
            row.scope.tenantId === tenantId &&
            (!filter?.statuses || filter.statuses.includes(row.status))
        )
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .slice(0, filter?.limit ?? 32)
    );
  }

  appendResourceEvent(
    resourceId: string,
    event: { type: string; payload: Record<string, unknown> },
    now: Date
  ): Promise<ResourceEventRow> {
    return this.serialize(() => {
      const rows = this.events.get(resourceId) ?? [];
      const row: ResourceEventRow = {
        resourceId,
        seq: rows.length + 1,
        type: event.type,
        payload: event.payload,
        occurredAt: now.toISOString()
      };
      rows.push(row);
      this.events.set(resourceId, rows);
      return row;
    });
  }

  listResourceEvents(resourceId: string, limit?: number): Promise<ResourceEventRow[]> {
    return this.serialize(() => {
      const rows = this.events.get(resourceId) ?? [];
      return limit === undefined ? [...rows].reverse() : [...rows].reverse().slice(0, limit);
    });
  }

  // -- activations -------------------------------------------------------------

  startActivation(input: {
    activationId: string;
    resourceId: string;
    now: Date;
  }): Promise<StartActivationResult> {
    return this.serialize(() => {
      const resource = this.resources.get(input.resourceId);
      if (!resource) return { outcome: 'refused', reason: 'resource-closed' };
      if (resource.status === 'quarantined')
        return { outcome: 'refused', reason: 'resource-quarantined' };
      const current = this.currentActivationLocked(input.resourceId);
      if (current) return { outcome: 'refused', reason: 'activation-open' };
      if (resource.status === 'closed' || resource.status === 'unavailable')
        return { outcome: 'refused', reason: 'resource-closed' };
      let generation = 1;
      for (const activation of this.activations.values())
        if (activation.resourceId === input.resourceId && activation.generation >= generation)
          generation = activation.generation + 1;
      const record: ActivationRecord = {
        id: input.activationId,
        resourceId: input.resourceId,
        generation,
        hostLaunchGeneration: 1,
        status: 'starting',
        createdAt: input.now.toISOString(),
        closedAt: null
      };
      this.activations.set(record.id, record);
      return { outcome: 'started', activation: record };
    });
  }

  updateActivationStatus(
    activationId: string,
    status: ActivationStatus,
    now: Date
  ): Promise<ActivationRecord | null> {
    return this.serialize(() => {
      const record = this.activations.get(activationId);
      if (!record || record.status === 'closed' || record.status === 'failed') return null;
      const next: ActivationRecord = {
        ...record,
        status,
        closedAt: status === 'closed' || status === 'failed' ? now.toISOString() : null
      };
      this.activations.set(activationId, next);
      return next;
    });
  }

  currentActivation(resourceId: string): Promise<ActivationRecord | null> {
    return this.serialize(() => this.currentActivationLocked(resourceId));
  }

  private currentActivationLocked(resourceId: string): ActivationRecord | null {
    let current: ActivationRecord | null = null;
    for (const activation of this.activations.values()) {
      if (activation.resourceId !== resourceId) continue;
      if (activation.status === 'closed' || activation.status === 'failed') continue;
      if (!current || activation.generation > current.generation) current = activation;
    }
    return current;
  }

  // -- leases ------------------------------------------------------------------

  acquireLease(input: AcquireLeaseInput): Promise<AcquireLeaseResult> {
    return this.serialize(() => {
      const resource = this.resources.get(input.resourceId);
      if (!resource) return { outcome: 'refused', reason: 'resource-unavailable' as const };
      if (resource.status === 'quarantined')
        return { outcome: 'refused', reason: 'resource-quarantined' as const };
      if (!leaseGrantableResource(resource.status))
        return { outcome: 'refused', reason: 'resource-unavailable' as const };
      const activation = this.currentActivationLocked(input.resourceId);
      if (!activation) return { outcome: 'refused', reason: 'activation-missing' as const };
      if (
        input.expected &&
        (input.expected.activationId !== activation.id || input.expected.fence !== resource.fence)
      )
        return { outcome: 'refused', reason: 'transfer-stale' as const };
      if (resource.quiescentPending)
        return { outcome: 'refused', reason: 'quiescent-pending' as const };
      // One writable lease per activation, checked before the wider
      // surface scan so the same-surface refusal carries the exact reason.
      for (const lease of this.leases.values())
        if (lease.activationId === activation.id && lease.status === 'active')
          return { outcome: 'refused', reason: 'lease-active' as const };
      if (resource.exclusivityKey !== null) {
        for (const lease of this.leases.values()) {
          if (lease.status !== 'active') continue;
          const other = this.resources.get(lease.resourceId);
          if (other?.exclusivityKey === resource.exclusivityKey)
            return { outcome: 'refused', reason: 'surface-busy' as const };
        }
        // §9.2 cross-row face: a same-surface row whose lease expired but
        // whose old instance was never confirmed quiescent still owns the
        // surface — 节点失联期间不把同一物理桌面租约重新发给新 Run, whatever
        // new resource row the grant targets.
        for (const other of this.resources.values()) {
          if (other.id === resource.id) continue;
          if (
            other.exclusivityKey === resource.exclusivityKey &&
            other.quiescentPending &&
            (other.status === 'ready' || other.status === 'active')
          )
            return { outcome: 'refused', reason: 'surface-busy' as const };
        }
      }
      const record: LeaseRecord = {
        ...(input.callScoped ? { callScoped: true } : {}),
        ...(input.interruptedLeaseId ? { interruptedLeaseId: input.interruptedLeaseId } : {}),
        id: input.leaseId,
        resourceId: input.resourceId,
        activationId: activation.id,
        holder: input.holder,
        mode: input.mode,
        fence: resource.fence,
        deadlineAt: new Date(input.now.getTime() + input.ttlMs).toISOString(),
        status: 'active',
        revokedReason: null,
        createdAt: input.now.toISOString(),
        releasedAt: null,
        revokedAt: null
      };
      this.leases.set(record.id, record);
      return { outcome: 'granted', lease: record };
    });
  }

  renewLease(input: {
    leaseId: string;
    expectedFence: bigint;
    ttlMs: number;
    now: Date;
  }): Promise<boolean> {
    return this.serialize(() => {
      const lease = this.leases.get(input.leaseId);
      if (!lease || lease.status !== 'active' || lease.fence !== input.expectedFence) return false;
      if (Date.parse(lease.deadlineAt) < input.now.getTime()) return false;
      this.leases.set(lease.id, {
        ...lease,
        deadlineAt: new Date(input.now.getTime() + input.ttlMs).toISOString()
      });
      return true;
    });
  }

  releaseLease(input: { leaseId: string; expectedFence: bigint; now: Date }): Promise<boolean> {
    return this.serialize(() => {
      const lease = this.leases.get(input.leaseId);
      if (!lease || lease.status !== 'active' || lease.fence !== input.expectedFence) return false;
      this.leases.set(lease.id, {
        ...lease,
        status: 'released',
        releasedAt: input.now.toISOString()
      });
      return true;
    });
  }

  revokeLease(input: {
    leaseId: string;
    reason: string;
    now: Date;
    onlyIfActive?: boolean;
  }): Promise<LeaseRecord | null> {
    return this.serialize(() => {
      const lease = this.leases.get(input.leaseId);
      if (!lease || (input.onlyIfActive && lease.status !== 'active')) return null;
      if (lease.status === 'active') {
        this.leases.set(lease.id, {
          ...lease,
          status: 'revoked',
          revokedReason: input.reason,
          revokedAt: input.now.toISOString()
        });
        // Fence bump invalidates every node-side token of this control epoch.
        const resource = this.resources.get(lease.resourceId);
        if (resource)
          this.resources.set(resource.id, {
            ...resource,
            fence: resource.fence + 1n,
            version: resource.version + 1,
            updatedAt: input.now.toISOString()
          });
      }
      return this.leases.get(lease.id) ?? lease;
    });
  }

  pauseLease(input: { leaseId: string; now: Date }): Promise<LeaseRecord | null> {
    return this.serialize(() => {
      const lease = this.leases.get(input.leaseId);
      if (!lease || lease.status !== 'active') return null;
      const next: LeaseRecord = { ...lease, mode: 'paused' };
      this.leases.set(lease.id, next);
      return next;
    });
  }

  expireLease(input: {
    leaseId: string;
    now: Date;
    expectedDeadlineAt?: string;
  }): Promise<LeaseRecord | null> {
    return this.serialize(() => {
      const lease = this.leases.get(input.leaseId);
      if (
        !lease ||
        lease.status !== 'active' ||
        (input.expectedDeadlineAt !== undefined && lease.deadlineAt !== input.expectedDeadlineAt)
      )
        return null;
      this.leases.set(lease.id, {
        ...lease,
        status: 'expired',
        revokedReason: 'deadline-expired',
        revokedAt: input.now.toISOString()
      });
      const resource = this.resources.get(lease.resourceId);
      if (resource)
        this.resources.set(resource.id, {
          ...resource,
          fence: resource.fence + 1n,
          quiescentPending: resource.exclusivityKey !== null,
          version: resource.version + 1,
          updatedAt: input.now.toISOString()
        });
      return this.leases.get(lease.id) ?? lease;
    });
  }

  getLease(leaseId: string): Promise<LeaseRecord | null> {
    return this.serialize(() => this.leases.get(leaseId) ?? null);
  }

  listActiveLeases(): Promise<LeaseRecord[]> {
    return this.serialize(() =>
      [...this.leases.values()].filter((lease) => lease.status === 'active')
    );
  }

  listResourceLeases(resourceId: string): Promise<LeaseRecord[]> {
    return this.serialize(() =>
      [...this.leases.values()]
        .filter((lease) => lease.resourceId === resourceId)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    );
  }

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
  }): Promise<EnqueueResult> {
    return this.serialize(() => {
      const existing = this.operationByKeyLocked(
        input.authorityDomain,
        input.nodeId,
        input.invocationId
      );
      if (existing) {
        return existing.argsDigest === input.argsDigest
          ? { outcome: 'duplicate', operation: existing }
          : { outcome: 'digest-conflict', operation: existing };
      }
      const lease = this.leases.get(input.leaseId);
      if (!lease || lease.resourceId !== input.resourceId || lease.status !== 'active')
        return { outcome: 'refused', reason: 'lease-inactive' as const };
      if (lease.mode === 'paused') return { outcome: 'refused', reason: 'lease-paused' as const };
      const resource = this.resources.get(input.resourceId);
      if (!resource || !leaseGrantableResource(resource.status))
        return { outcome: 'refused', reason: 'resource-inactive' as const };
      if (lease.fence !== resource.fence)
        return { outcome: 'refused', reason: 'fence-stale' as const };
      if (input.deadlineAt.getTime() <= input.now.getTime())
        return { outcome: 'refused', reason: 'deadline-past' as const };
      const tombstones = this.tombstones.filter(
        (stone) =>
          stone.leaseId === lease.id ||
          stone.resourceId === lease.resourceId ||
          stone.operationId === input.operationId
      );
      if (tombstoneBlocks(tombstones, lease, input.operationId))
        return { outcome: 'refused', reason: 'tombstoned' as const };
      const record: OperationRecord = {
        id: input.operationId,
        authorityDomain: input.authorityDomain,
        nodeId: input.nodeId,
        invocationId: input.invocationId,
        runId: input.runId,
        resourceId: input.resourceId,
        leaseId: input.leaseId,
        fence: lease.fence,
        argsDigest: input.argsDigest,
        kind: input.kind,
        state: 'accepted',
        stateReason: null,
        deadlineAt: input.deadlineAt.toISOString(),
        enqueuedAt: input.now.toISOString(),
        dispatchedAt: null,
        executingAt: null,
        settledAt: null,
        receipt: null
      };
      this.operations.set(record.id, record);
      return { outcome: 'accepted', operation: record };
    });
  }

  claimNextOperation(
    resourceId: string,
    input: { workerId: string; now: Date }
  ): Promise<OperationClaim | { stalled: string } | null> {
    return this.serialize(() => {
      const queued = [...this.operations.values()]
        .filter(
          (operation) => operation.resourceId === resourceId && operation.state === 'accepted'
        )
        // FIFO: enqueuedAt + id tiebreak
        .sort((a, b) => {
          const byTime = Date.parse(a.enqueuedAt) - Date.parse(b.enqueuedAt);
          return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
        });
      const operation = queued[0];
      if (!operation) return null;
      const stall = this.preDispatchRecheckLocked(operation, input.now);
      if (stall) return { stalled: stall };
      const next: OperationRecord = {
        ...operation,
        state: 'dispatched',
        dispatchedAt: input.now.toISOString()
      };
      this.operations.set(operation.id, next);
      const lease = this.leases.get(next.leaseId)!;
      const activation = this.activations.get(lease.activationId)!;
      const resource = this.resources.get(next.resourceId)!;
      return { operation: next, lease, activation, resource };
    });
  }

  /** §9.3 pre-dispatch recheck; a non-null return is the stalled reason. */
  private preDispatchRecheckLocked(operation: OperationRecord, now: Date): string | null {
    const lease = this.leases.get(operation.leaseId);
    if (!lease || lease.status !== 'active') return 'lease-inactive';
    if (lease.mode === 'paused') return 'lease-paused';
    const resource = this.resources.get(operation.resourceId);
    if (!resource || !leaseGrantableResource(resource.status)) return 'resource-inactive';
    if (operation.fence !== resource.fence) return 'fence-stale';
    if (Date.parse(operation.deadlineAt) < now.getTime()) return 'deadline-past';
    const tombstones = this.tombstones.filter(
      (stone) =>
        stone.leaseId === lease.id ||
        stone.resourceId === lease.resourceId ||
        stone.operationId === operation.id
    );
    if (tombstoneBlocks(tombstones, lease, operation.id)) return 'tombstoned';
    return null;
  }

  markExecuting(operationId: string, now: Date): Promise<boolean> {
    return this.serialize(() => {
      const operation = this.operations.get(operationId);
      if (!operation || operation.state !== 'dispatched') return false;
      this.operations.set(operationId, {
        ...operation,
        state: 'executing',
        executingAt: now.toISOString()
      });
      return true;
    });
  }

  settleOperation(input: {
    operationId: string;
    receipt: unknown;
    now: Date;
    journalEvidence?: boolean;
  }): Promise<SettleResult> {
    return this.serialize(() => {
      const operation = this.operations.get(input.operationId);
      if (!operation) throw new Error(`settleOperation: unknown operation ${input.operationId}`);
      if (operation.state === 'settled') return { outcome: 'duplicate', operation };
      if (!input.journalEvidence) {
        const lease = this.leases.get(operation.leaseId);
        const resource = this.resources.get(operation.resourceId);
        if (!lease || !resource)
          return { outcome: 'archived', operation, reason: 'record-missing' };
        const guard = settleAdmissible(operation, lease, resource, input.now);
        if (!guard.admit) {
          const archived: OperationRecord = {
            ...operation,
            state: 'archived',
            stateReason: guard.reason
          };
          this.operations.set(operation.id, archived);
          return { outcome: 'archived', operation: archived, reason: guard.reason };
        }
      }
      const settled: OperationRecord = {
        ...operation,
        state: 'settled',
        // Journal evidence settles regardless of lease state — stamp WHY so the
        // incident stays visible instead of looking like a live receipt.
        stateReason: input.journalEvidence ? 'resolved-from-journal' : operation.stateReason,
        settledAt: input.now.toISOString(),
        receipt: input.receipt
      };
      this.operations.set(operation.id, settled);
      return { outcome: 'settled', operation: settled };
    });
  }

  markUnknown(operationId: string, reason: string, now: Date): Promise<OperationRecord | null> {
    return this.serialize(() => {
      const operation = this.operations.get(operationId);
      if (!operation || operation.state === 'settled') return operation ?? null;
      const next: OperationRecord = {
        ...operation,
        state: 'unknown',
        stateReason: reason,
        settledAt: now.toISOString()
      };
      this.operations.set(operation.id, next);
      return next;
    });
  }

  archiveOperation(
    operationId: string,
    reason: string,
    now: Date
  ): Promise<OperationRecord | null> {
    return this.serialize(() => {
      const operation = this.operations.get(operationId);
      if (!operation || (operation.state !== 'accepted' && operation.state !== 'dispatched'))
        return operation ?? null;
      const next: OperationRecord = {
        ...operation,
        state: 'archived',
        stateReason: reason,
        settledAt: now.toISOString()
      };
      this.operations.set(operation.id, next);
      return next;
    });
  }

  getOperation(operationId: string): Promise<OperationRecord | null> {
    return this.serialize(() => this.operations.get(operationId) ?? null);
  }

  getOperationByKey(input: {
    authorityDomain: string;
    nodeId: string;
    invocationId: string;
  }): Promise<OperationRecord | null> {
    return this.serialize(() =>
      this.operationByKeyLocked(input.authorityDomain, input.nodeId, input.invocationId)
    );
  }

  private operationByKeyLocked(
    authorityDomain: string,
    nodeId: string,
    invocationId: string
  ): OperationRecord | null {
    for (const operation of this.operations.values())
      if (
        operation.authorityDomain === authorityDomain &&
        operation.nodeId === nodeId &&
        operation.invocationId === invocationId
      )
        return operation;
    return null;
  }

  listOperations(input: {
    resourceId?: string;
    states?: readonly OperationState[];
    limit?: number;
  }): Promise<OperationRecord[]> {
    return this.serialize(() => {
      const rows = [...this.operations.values()]
        .filter(
          (operation) =>
            (input.resourceId === undefined || operation.resourceId === input.resourceId) &&
            (input.states === undefined || input.states.includes(operation.state))
        )
        .sort((a, b) => {
          const byTime = Date.parse(a.enqueuedAt) - Date.parse(b.enqueuedAt);
          return byTime !== 0 ? byTime : a.id.localeCompare(b.id);
        });
      return input.limit === undefined ? rows : rows.slice(0, input.limit);
    });
  }

  operationStateCountsByTenant(
    tenantId: string
  ): Promise<Array<{ state: OperationState; count: number }>> {
    return this.serialize(() => {
      const counts = new Map<OperationState, number>();
      for (const operation of this.operations.values()) {
        const resource = this.resources.get(operation.resourceId);
        if (!resource || resource.scope.tenantId !== tenantId) continue;
        counts.set(operation.state, (counts.get(operation.state) ?? 0) + 1);
      }
      return [...counts.entries()].map(([state, count]) => ({ state, count }));
    });
  }

  // -- tombstones -----------------------------------------------------------------

  writeTombstone(input: {
    tombstoneId: string;
    operationId?: string | null;
    resourceId?: string | null;
    leaseId?: string | null;
    reason: string;
    now: Date;
  }): Promise<TombstoneRecord> {
    return this.serialize(() => {
      const existing = this.tombstones.find((stone) => stone.id === input.tombstoneId);
      if (existing) return existing;
      const resource =
        input.resourceId !== null && input.resourceId !== undefined
          ? this.resources.get(input.resourceId)
          : undefined;
      if (input.resourceId && !resource)
        throw new Error(`writeTombstone: unknown resource ${input.resourceId}`);
      // Resource-scoped stones bump the fence in the same critical section and
      // record the epoch being killed (store.ts port contract, §9.4).
      const resourceFence = resource ? resource.fence : 0n;
      const resourceScoped =
        resource !== undefined && (input.leaseId === null || input.leaseId === undefined);
      if (resource && resourceScoped) {
        this.resources.set(resource.id, {
          ...resource,
          fence: resource.fence + 1n,
          version: resource.version + 1,
          updatedAt: input.now.toISOString()
        });
      }
      const record: TombstoneRecord = {
        id: input.tombstoneId,
        operationId: input.operationId ?? null,
        resourceId: input.resourceId ?? null,
        leaseId: input.leaseId ?? null,
        resourceFence,
        reason: input.reason,
        createdAt: input.now.toISOString()
      };
      this.tombstones.push(record);
      return record;
    });
  }

  listTombstones(input: {
    resourceId?: string;
    leaseId?: string;
    operationId?: string;
    since?: Date;
    limit?: number;
  }): Promise<TombstoneRecord[]> {
    return this.serialize(() => {
      const rows = this.tombstones.filter(
        (stone) =>
          (input.resourceId === undefined || stone.resourceId === input.resourceId) &&
          (input.leaseId === undefined || stone.leaseId === input.leaseId) &&
          (input.operationId === undefined || stone.operationId === input.operationId) &&
          (input.since === undefined || Date.parse(stone.createdAt) >= input.since.getTime())
      );
      const limited = input.limit === undefined ? rows : rows.slice(0, input.limit);
      return [...limited].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    });
  }

  // -- target annotations / deliveries ----------------------------------------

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
  }): Promise<TargetAnnotationRecord> {
    return this.serialize(() => {
      const record: TargetAnnotationRecord = {
        id: input.annotationId,
        resourceId: input.resourceId,
        ownerSubjectId: input.ownerSubjectId,
        targetRef: input.targetRef,
        observationId: input.observationId,
        revision: input.revision,
        transformRevision: input.transformRevision,
        note: input.note,
        createdAt: input.now.toISOString()
      };
      this.annotations.set(record.id, record);
      return record;
    });
  }

  listAnnotations(input: {
    ownerSubjectId: string;
    resourceId?: string;
    limit?: number;
  }): Promise<TargetAnnotationRecord[]> {
    return this.serialize(() => {
      const rows = [...this.annotations.values()].filter(
        (row) =>
          row.ownerSubjectId === input.ownerSubjectId &&
          (input.resourceId === undefined || row.resourceId === input.resourceId)
      );
      const limited = input.limit === undefined ? rows : rows.slice(0, input.limit);
      return limited.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    });
  }

  recordDelivery(input: {
    deliveryId: string;
    callId: string;
    resourceId: string;
    ownerSubjectId: string;
    attachmentId: string;
    filename: string;
    byteSize: number;
    now: Date;
  }): Promise<DeliveryRecord> {
    return this.serialize(() => {
      const record: DeliveryRecord = {
        id: input.deliveryId,
        callId: input.callId,
        resourceId: input.resourceId,
        ownerSubjectId: input.ownerSubjectId,
        attachmentId: input.attachmentId,
        filename: input.filename,
        byteSize: input.byteSize,
        createdAt: input.now.toISOString()
      };
      this.deliveries.set(record.id, record);
      return record;
    });
  }

  deliveriesForCall(input: { callId: string; ownerSubjectId: string }): Promise<DeliveryRecord[]> {
    return this.serialize(() =>
      [...this.deliveries.values()]
        .filter((row) => row.callId === input.callId && row.ownerSubjectId === input.ownerSubjectId)
        .sort((a, b) => a.attachmentId.localeCompare(b.attachmentId))
    );
  }

  listDeliveries(input: {
    ownerSubjectId: string;
    resourceId?: string;
    limit?: number;
  }): Promise<DeliveryRecord[]> {
    return this.serialize(() => {
      const rows = [...this.deliveries.values()].filter(
        (row) =>
          row.ownerSubjectId === input.ownerSubjectId &&
          (input.resourceId === undefined || row.resourceId === input.resourceId)
      );
      const limited = input.limit === undefined ? rows : rows.slice(0, input.limit);
      return limited.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    });
  }

  associateSessionResource(input: {
    sessionId: string;
    resourceId: string;
    ownerSubjectId: string;
    now: Date;
  }): Promise<void> {
    return this.serialize(() => {
      const key = `${input.sessionId}:${input.resourceId}`;
      // Idempotent; the first association timestamp survives a replayed open.
      if (this.sessionLinks.has(key)) return;
      this.sessionLinks.set(key, {
        sessionId: input.sessionId,
        resourceId: input.resourceId,
        ownerSubjectId: input.ownerSubjectId,
        associatedAt: input.now.toISOString()
      });
    });
  }

  listSessionResources(input: {
    ownerSubjectId: string;
    sessionId: string;
    limit?: number;
  }): Promise<ResourceRecord[]> {
    return this.serialize(() => {
      const links = [...this.sessionLinks.values()]
        .filter(
          (link) =>
            link.sessionId === input.sessionId && link.ownerSubjectId === input.ownerSubjectId
        )
        .sort((a, b) => Date.parse(b.associatedAt) - Date.parse(a.associatedAt));
      const limited = input.limit === undefined ? links : links.slice(0, input.limit);
      // A link whose resource row is gone (never possible today — resources
      // are closed, not deleted) simply drops out of the face.
      return limited.flatMap((link) => {
        const resource = this.resources.get(link.resourceId);
        return resource ? [resource] : [];
      });
    });
  }

  listResourceSessions(ownerSubjectId: string, resourceId: string): Promise<string[]> {
    return this.serialize(() =>
      [...this.sessionLinks.values()]
        .filter((link) => link.ownerSubjectId === ownerSubjectId && link.resourceId === resourceId)
        .map((link) => link.sessionId)
    );
  }
}
