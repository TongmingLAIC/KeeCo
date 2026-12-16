import {
  defineTable,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import type { TrustedResourceSpec } from './provider.js';
import type {
  ActivationRecord,
  ActivationStatus,
  AcquireLeaseInput,
  AcquireLeaseResult,
  DeliveryRecord,
  EnqueueResult,
  InteractionKind,
  InteractionScope,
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

export const interactionResourcesTable = defineTable({
  name: 'interaction_resources',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    workspace_id: { type: 'text' },
    owner_account_id: { type: 'text' },
    node_id: { type: 'text' },
    kind: { type: 'text' },
    exclusivity_key: { type: 'text', nullable: true },
    launch_spec: { type: 'json' },
    attach_endpoint_id: { type: 'text', nullable: true },
    status: { type: 'text' },
    status_reason: { type: 'text', nullable: true },
    fence: { type: 'integer' },
    quiescent_pending: { type: 'boolean' },
    version: { type: 'integer' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  indexes: [{ name: 'interaction_resources_attach_endpoint_idx', columns: ['attach_endpoint_id'] }]
});

export const interactionActivationsTable = defineTable({
  name: 'interaction_activations',
  columns: {
    id: { type: 'text', primaryKey: true },
    resource_id: { type: 'text' },
    generation: { type: 'integer' },
    host_launch_generation: { type: 'integer' },
    status: { type: 'text' },
    created_at: { type: 'timestamp' },
    closed_at: { type: 'timestamp', nullable: true }
  },
  unique: [['resource_id', 'generation']]
});

export const interactionLeasesTable = defineTable({
  name: 'interaction_leases',
  columns: {
    id: { type: 'text', primaryKey: true },
    resource_id: { type: 'text' },
    activation_id: { type: 'text' },
    holder_kind: { type: 'text' },
    holder_run_id: { type: 'text', nullable: true },
    controller_account_id: { type: 'text', nullable: true },
    mode: { type: 'text' },
    fence: { type: 'integer' },
    deadline_at: { type: 'timestamp' },
    status: { type: 'text' },
    revoked_reason: { type: 'text', nullable: true },
    created_at: { type: 'timestamp' },
    released_at: { type: 'timestamp', nullable: true },
    revoked_at: { type: 'timestamp', nullable: true },
    call_scoped: { type: 'boolean' },
    interrupted_lease_id: { type: 'text', nullable: true }
  }
});

export const interactionOperationBindingsTable = defineTable({
  name: 'interaction_operation_bindings',
  columns: {
    id: { type: 'text', primaryKey: true },
    authority_domain: { type: 'text' },
    node_id: { type: 'text' },
    invocation_id: { type: 'text' },
    run_id: { type: 'text' },
    resource_id: { type: 'text' },
    lease_id: { type: 'text' },
    fence: { type: 'integer' },
    args_digest: { type: 'text' },
    kind: { type: 'text' },
    state: { type: 'text' },
    state_reason: { type: 'text', nullable: true },
    queue_seq: { type: 'integer' },
    deadline_at: { type: 'timestamp' },
    enqueued_at: { type: 'timestamp' },
    dispatched_at: { type: 'timestamp', nullable: true },
    executing_at: { type: 'timestamp', nullable: true },
    settled_at: { type: 'timestamp', nullable: true },
    receipt: { type: 'json', nullable: true }
  },
  unique: [['authority_domain', 'node_id', 'invocation_id']]
});

export const interactionCancelTombstonesTable = defineTable({
  name: 'interaction_cancel_tombstones',
  columns: {
    id: { type: 'text', primaryKey: true },
    operation_id: { type: 'text', nullable: true },
    resource_id: { type: 'text', nullable: true },
    lease_id: { type: 'text', nullable: true },
    resource_fence: { type: 'integer' },
    reason: { type: 'text' },
    created_at: { type: 'timestamp' }
  }
});

export const interactionResourceEventsTable = defineTable({
  name: 'interaction_resource_events',
  columns: {
    resource_id: { type: 'text' },
    seq: { type: 'integer' },
    type: { type: 'text' },
    payload: { type: 'json' },
    occurred_at: { type: 'timestamp' }
  },
  unique: [['resource_id', 'seq']]
});

export const interactionTargetAnnotationsTable = defineTable({
  name: 'interaction_target_annotations',
  columns: {
    id: { type: 'text', primaryKey: true },
    resource_id: { type: 'text' },
    owner_account_id: { type: 'text' },
    target_ref: { type: 'text' },
    observation_id: { type: 'text' },
    revision: { type: 'integer' },
    transform_revision: { type: 'integer', nullable: true },
    note: { type: 'text' },
    created_at: { type: 'timestamp' }
  }
});

export const interactionDeliveriesTable = defineTable({
  name: 'interaction_deliveries',
  columns: {
    id: { type: 'text', primaryKey: true },
    call_id: { type: 'text' },
    resource_id: { type: 'text' },
    owner_account_id: { type: 'text' },
    attachment_id: { type: 'text' },
    filename: { type: 'text' },
    byte_size: { type: 'integer' },
    created_at: { type: 'timestamp' }
  },
  unique: [['call_id', 'attachment_id']]
});

export const interactionSessionResourcesTable = defineTable({
  name: 'interaction_session_resources',
  columns: {
    session_id: { type: 'text' },
    resource_id: { type: 'text' },
    owner_account_id: { type: 'text' },
    associated_at: { type: 'timestamp' }
  },
  unique: [['session_id', 'resource_id']]
});

export const interactionStoreTables = [
  interactionResourcesTable,
  interactionActivationsTable,
  interactionLeasesTable,
  interactionOperationBindingsTable,
  interactionCancelTombstonesTable,
  interactionResourceEventsTable,
  interactionTargetAnnotationsTable,
  interactionDeliveriesTable,
  interactionSessionResourcesTable
] as const;

type Row = Record<string, EngineValue>;
type Executor = Pick<StorageTransaction, 'query'>;

const CURRENT_ACTIVATION = "('starting','ready','active','draining')";

const text = (value: EngineValue): string => String(value);
const optionalText = (value: EngineValue): string | null => (value === null ? null : String(value));
const instant = (value: EngineValue): string => new Date(String(value)).toISOString();
const optionalInstant = (value: EngineValue): string | null =>
  value === null ? null : instant(value);
const json = (value: EngineValue): unknown => (value === null ? null : JSON.parse(String(value)));
const flag = (value: boolean): number => (value ? 1 : 0);
const placeholders = (values: readonly unknown[]): string => values.map(() => '?').join(',');

function resourceOf(row: Row): ResourceRecord {
  return {
    id: text(row['id']!),
    scope: { tenantId: text(row['tenant_id']!), workspaceId: text(row['workspace_id']!) },
    ownerSubjectId: text(row['owner_account_id']!),
    nodeId: text(row['node_id']!),
    kind: text(row['kind']!) as InteractionKind,
    exclusivityKey: optionalText(row['exclusivity_key']!),
    launchSpec: json(row['launch_spec']!) as TrustedResourceSpec,
    status: text(row['status']!) as ResourceStatus,
    statusReason: optionalText(row['status_reason']!),
    fence: BigInt(row['fence'] as number),
    quiescentPending: row['quiescent_pending'] === 1,
    version: Number(row['version']),
    createdAt: instant(row['created_at']!),
    updatedAt: instant(row['updated_at']!)
  };
}

function activationOf(row: Row): ActivationRecord {
  return {
    id: text(row['id']!),
    resourceId: text(row['resource_id']!),
    generation: Number(row['generation']),
    hostLaunchGeneration: Number(row['host_launch_generation']),
    status: text(row['status']!) as ActivationStatus,
    createdAt: instant(row['created_at']!),
    closedAt: optionalInstant(row['closed_at']!)
  };
}

function leaseOf(row: Row): LeaseRecord {
  return {
    ...(row['call_scoped'] === 1 ? { callScoped: true as const } : {}),
    ...(row['interrupted_lease_id'] !== null
      ? { interruptedLeaseId: text(row['interrupted_lease_id']!) }
      : {}),
    id: text(row['id']!),
    resourceId: text(row['resource_id']!),
    activationId: text(row['activation_id']!),
    holder:
      row['holder_kind'] === 'run'
        ? { kind: 'run', runId: text(row['holder_run_id']!) }
        : { kind: 'controller', subjectId: text(row['controller_account_id']!) },
    mode: text(row['mode']!) as LeaseRecord['mode'],
    fence: BigInt(row['fence'] as number),
    deadlineAt: instant(row['deadline_at']!),
    status: text(row['status']!) as LeaseRecord['status'],
    revokedReason: optionalText(row['revoked_reason']!),
    createdAt: instant(row['created_at']!),
    releasedAt: optionalInstant(row['released_at']!),
    revokedAt: optionalInstant(row['revoked_at']!)
  };
}

function operationOf(row: Row): OperationRecord {
  return {
    id: text(row['id']!),
    authorityDomain: text(row['authority_domain']!),
    nodeId: text(row['node_id']!),
    invocationId: text(row['invocation_id']!),
    runId: text(row['run_id']!),
    resourceId: text(row['resource_id']!),
    leaseId: text(row['lease_id']!),
    fence: BigInt(row['fence'] as number),
    argsDigest: text(row['args_digest']!),
    kind: text(row['kind']!) as OperationRecord['kind'],
    state: text(row['state']!) as OperationState,
    stateReason: optionalText(row['state_reason']!),
    deadlineAt: instant(row['deadline_at']!),
    enqueuedAt: instant(row['enqueued_at']!),
    dispatchedAt: optionalInstant(row['dispatched_at']!),
    executingAt: optionalInstant(row['executing_at']!),
    settledAt: optionalInstant(row['settled_at']!),
    receipt: json(row['receipt']!)
  };
}

function tombstoneOf(row: Row): TombstoneRecord {
  return {
    id: text(row['id']!),
    operationId: optionalText(row['operation_id']!),
    resourceId: optionalText(row['resource_id']!),
    leaseId: optionalText(row['lease_id']!),
    resourceFence: BigInt(row['resource_fence'] as number),
    reason: text(row['reason']!),
    createdAt: instant(row['created_at']!)
  };
}

function annotationOf(row: Row): TargetAnnotationRecord {
  return {
    id: text(row['id']!),
    resourceId: text(row['resource_id']!),
    ownerSubjectId: text(row['owner_account_id']!),
    targetRef: text(row['target_ref']!),
    observationId: text(row['observation_id']!),
    revision: Number(row['revision']),
    transformRevision:
      row['transform_revision'] === null ? null : Number(row['transform_revision']),
    note: text(row['note']!),
    createdAt: instant(row['created_at']!)
  };
}

function deliveryOf(row: Row): DeliveryRecord {
  return {
    id: text(row['id']!),
    callId: text(row['call_id']!),
    resourceId: text(row['resource_id']!),
    ownerSubjectId: text(row['owner_account_id']!),
    attachmentId: text(row['attachment_id']!),
    filename: text(row['filename']!),
    byteSize: Number(row['byte_size']),
    createdAt: instant(row['created_at']!)
  };
}

/**
 * A row decision is taken only after the transaction has written the row it
 * depends on: the no-op write holds it against every other writer until
 * commit, including processes that still lock it with SELECT … FOR UPDATE.
 */
async function holdResource(tx: Executor, resourceId: string): Promise<ResourceRecord | null> {
  const row = (
    await tx.query('UPDATE interaction_resources SET version = version WHERE id = ? RETURNING *', [
      resourceId
    ])
  ).rows[0];
  return row ? resourceOf(row) : null;
}

async function holdLease(tx: Executor, leaseId: string): Promise<LeaseRecord | null> {
  const row = (
    await tx.query('UPDATE interaction_leases SET status = status WHERE id = ? RETURNING *', [
      leaseId
    ])
  ).rows[0];
  return row ? leaseOf(row) : null;
}

async function holdOperation(
  tx: Executor,
  operationId: string,
  state?: OperationState
): Promise<OperationRecord | null> {
  const row = (
    await tx.query(
      `UPDATE interaction_operation_bindings SET state = state
        WHERE id = ? AND (CAST(? AS TEXT) IS NULL OR state = ?) RETURNING *`,
      [operationId, state ?? null, state ?? null]
    )
  ).rows[0];
  return row ? operationOf(row) : null;
}

async function one<T>(
  tx: Executor,
  sql: string,
  params: readonly EngineValue[],
  map: (row: Row) => T
): Promise<T | null> {
  const row = (await tx.query(sql, params)).rows[0];
  return row ? map(row) : null;
}

/** Every stone that could block `lease` or `operationId`; `tombstoneBlocks` decides. */
async function blockingTombstones(
  tx: Executor,
  lease: LeaseRecord,
  operationId: string
): Promise<TombstoneRecord[]> {
  const { rows } = await tx.query(
    `SELECT * FROM interaction_cancel_tombstones
      WHERE operation_id = ? OR lease_id = ? OR (resource_id = ? AND resource_fence >= ?)`,
    [operationId, lease.id, lease.resourceId, Number(lease.fence)]
  );
  return rows.map(tombstoneOf);
}

async function currentActivationOf(
  tx: Executor,
  resourceId: string
): Promise<ActivationRecord | null> {
  return one(
    tx,
    `SELECT * FROM interaction_activations WHERE resource_id = ?
        AND status IN ${CURRENT_ACTIVATION}
      ORDER BY generation DESC LIMIT 1`,
    [resourceId],
    activationOf
  );
}

/**
 * The interaction resource, lease and operation ledger, written once for
 * every host. Each mutating method is one transaction; surface exclusivity,
 * lease compare-and-set and the operation-queue claim hold the resource row
 * first, so competing control processes serialize in the database.
 */
export class SqlInteractionStore implements InteractionStore {
  constructor(private readonly engine: StorageEngine) {}

  async openResource(input: {
    resourceId: string;
    scope: InteractionScope;
    ownerSubjectId: string;
    nodeId: string;
    kind: InteractionKind;
    exclusivityKey: string | null;
    launchSpec: TrustedResourceSpec;
    now: Date;
  }): Promise<OpenResourceResult> {
    const now = input.now.toISOString();
    return this.engine.transact(async (tx) => {
      const inserted = (
        await tx.query(
          `INSERT INTO interaction_resources
             (id, tenant_id, workspace_id, owner_account_id, node_id, kind, exclusivity_key,
              launch_spec, attach_endpoint_id, status, status_reason, fence, quiescent_pending,
              version, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,'requested',NULL,0,?,1,?,?)
           ON CONFLICT (id) DO NOTHING RETURNING *`,
          [
            input.resourceId,
            input.scope.tenantId,
            input.scope.workspaceId,
            input.ownerSubjectId,
            input.nodeId,
            input.kind,
            input.exclusivityKey,
            JSON.stringify(input.launchSpec),
            input.launchSpec.attachEndpointId ?? null,
            flag(false),
            now,
            now
          ]
        )
      ).rows[0];
      if (inserted) return { outcome: 'created' as const, resource: resourceOf(inserted) };
      const existing = await one(
        tx,
        'SELECT * FROM interaction_resources WHERE id = ?',
        [input.resourceId],
        resourceOf
      );
      return { outcome: 'duplicate' as const, resource: existing! };
    });
  }

  async transitionResource(
    resourceId: string,
    expectedVersion: number,
    patch: { status?: ResourceStatus; statusReason?: string | null; quiescentPending?: boolean },
    now: Date
  ): Promise<ResourceRecord | null> {
    return one(
      this.engine,
      `UPDATE interaction_resources SET
         status = COALESCE(?, status),
         status_reason = ?,
         quiescent_pending = COALESCE(?, quiescent_pending),
         version = version + 1,
         updated_at = ?
       WHERE id = ? AND version = ?
       RETURNING *`,
      [
        patch.status ?? null,
        patch.statusReason ?? null,
        patch.quiescentPending === undefined ? null : flag(patch.quiescentPending),
        now.toISOString(),
        resourceId,
        expectedVersion
      ],
      resourceOf
    );
  }

  getResource(resourceId: string): Promise<ResourceRecord | null> {
    return one(
      this.engine,
      'SELECT * FROM interaction_resources WHERE id = ?',
      [resourceId],
      resourceOf
    );
  }

  private async resources(sql: string, params: readonly EngineValue[]): Promise<ResourceRecord[]> {
    return (await this.engine.query(sql, params)).rows.map(resourceOf);
  }

  async listResourcesByOwner(
    ownerSubjectId: string,
    filter?: { kind?: InteractionKind; statuses?: readonly ResourceStatus[] }
  ): Promise<ResourceRecord[]> {
    const statuses = filter?.statuses;
    if (statuses?.length === 0) return [];
    return this.resources(
      `SELECT * FROM interaction_resources
        WHERE owner_account_id = ?
          AND (CAST(? AS TEXT) IS NULL OR kind = ?)
          ${statuses ? `AND status IN (${placeholders(statuses)})` : ''}
        ORDER BY created_at DESC LIMIT 32`,
      [ownerSubjectId, filter?.kind ?? null, filter?.kind ?? null, ...(statuses ?? [])]
    );
  }

  async listResourcesByStatuses(
    statuses: readonly ResourceStatus[],
    limit?: number
  ): Promise<ResourceRecord[]> {
    if (statuses.length === 0) return [];
    return this.resources(
      `SELECT * FROM interaction_resources WHERE status IN (${placeholders(statuses)})
        ORDER BY created_at ASC LIMIT ?`,
      [...statuses, limit ?? 64]
    );
  }

  /**
   * Exact-id match on the sealed endpoint: a re-registered row of the same
   * ref has a new id, so only resources sealed to the revoked row are listed.
   */
  async listResourcesByAttachEndpoint(
    endpointId: string,
    statuses?: readonly ResourceStatus[]
  ): Promise<ResourceRecord[]> {
    if (statuses?.length === 0) return [];
    return this.resources(
      `SELECT * FROM interaction_resources WHERE attach_endpoint_id = ?
          ${statuses ? `AND status IN (${placeholders(statuses)})` : ''}
        ORDER BY created_at ASC LIMIT 128`,
      [endpointId, ...(statuses ?? [])]
    );
  }

  async countResourcesByNode(nodeId: string, statuses: readonly ResourceStatus[]): Promise<number> {
    if (statuses.length === 0) return 0;
    const { rows } = await this.engine.query(
      `SELECT COUNT(*) AS count FROM interaction_resources
        WHERE node_id = ? AND status IN (${placeholders(statuses)})`,
      [nodeId, ...statuses]
    );
    return Number(rows[0]?.['count'] ?? 0);
  }

  async resourceStatusCountsByTenant(
    tenantId: string
  ): Promise<Array<{ status: ResourceStatus; count: number }>> {
    const { rows } = await this.engine.query(
      `SELECT status, COUNT(*) AS count FROM interaction_resources
        WHERE tenant_id = ? GROUP BY status`,
      [tenantId]
    );
    return rows.map((row) => ({
      status: text(row['status']!) as ResourceStatus,
      count: Number(row['count'])
    }));
  }

  async listResourcesByTenant(
    tenantId: string,
    filter?: { statuses?: readonly ResourceStatus[]; limit?: number }
  ): Promise<ResourceRecord[]> {
    const statuses = filter?.statuses;
    if (statuses?.length === 0) return [];
    return this.resources(
      `SELECT * FROM interaction_resources WHERE tenant_id = ?
          ${statuses ? `AND status IN (${placeholders(statuses)})` : ''}
        ORDER BY created_at DESC LIMIT ?`,
      [tenantId, ...(statuses ?? []), filter?.limit ?? 32]
    );
  }

  async appendResourceEvent(
    resourceId: string,
    event: { type: string; payload: Record<string, unknown> },
    now: Date
  ): Promise<ResourceEventRow> {
    const occurredAt = now.toISOString();
    return this.engine.transact(async (tx) => {
      await holdResource(tx, resourceId);
      const seq =
        Number(
          (
            await tx.query(
              'SELECT MAX(seq) AS seq FROM interaction_resource_events WHERE resource_id = ?',
              [resourceId]
            )
          ).rows[0]?.['seq'] ?? 0
        ) + 1;
      await tx.query(
        `INSERT INTO interaction_resource_events (resource_id, seq, type, payload, occurred_at)
         VALUES (?,?,?,?,?)`,
        [resourceId, seq, event.type, JSON.stringify(event.payload), occurredAt]
      );
      return {
        resourceId,
        seq,
        type: event.type,
        payload: event.payload,
        occurredAt
      };
    });
  }

  async listResourceEvents(resourceId: string, limit?: number): Promise<ResourceEventRow[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM interaction_resource_events WHERE resource_id = ?
        ORDER BY seq DESC LIMIT ?`,
      [resourceId, limit ?? 1000]
    );
    return rows.map((row) => ({
      resourceId: text(row['resource_id']!),
      seq: Number(row['seq']),
      type: text(row['type']!),
      payload: json(row['payload']!) as Record<string, unknown>,
      occurredAt: instant(row['occurred_at']!)
    }));
  }

  async startActivation(input: {
    activationId: string;
    resourceId: string;
    now: Date;
  }): Promise<StartActivationResult> {
    return this.engine.transact(async (tx) => {
      const resource = await holdResource(tx, input.resourceId);
      if (!resource) return { outcome: 'refused' as const, reason: 'resource-closed' as const };
      if (resource.status === 'quarantined')
        return { outcome: 'refused' as const, reason: 'resource-quarantined' as const };
      if (resource.status === 'closed' || resource.status === 'unavailable')
        return { outcome: 'refused' as const, reason: 'resource-closed' as const };
      if (await currentActivationOf(tx, input.resourceId))
        return { outcome: 'refused' as const, reason: 'activation-open' as const };
      const generation =
        Number(
          (
            await tx.query(
              'SELECT MAX(generation) AS generation FROM interaction_activations WHERE resource_id = ?',
              [input.resourceId]
            )
          ).rows[0]?.['generation'] ?? 0
        ) + 1;
      const activation = await one(
        tx,
        `INSERT INTO interaction_activations
           (id, resource_id, generation, host_launch_generation, status, created_at, closed_at)
         VALUES (?,?,?,1,'starting',?,NULL)
         RETURNING *`,
        [input.activationId, input.resourceId, generation, input.now.toISOString()],
        activationOf
      );
      return { outcome: 'started' as const, activation: activation! };
    });
  }

  updateActivationStatus(
    activationId: string,
    status: ActivationStatus,
    now: Date
  ): Promise<ActivationRecord | null> {
    const closing = status === 'closed' || status === 'failed';
    return one(
      this.engine,
      `UPDATE interaction_activations SET status = ?, closed_at = COALESCE(?, closed_at)
        WHERE id = ? AND status NOT IN ('closed','failed')
        RETURNING *`,
      [status, closing ? now.toISOString() : null, activationId],
      activationOf
    );
  }

  currentActivation(resourceId: string): Promise<ActivationRecord | null> {
    return currentActivationOf(this.engine, resourceId);
  }

  async acquireLease(input: AcquireLeaseInput): Promise<AcquireLeaseResult> {
    return this.engine.transact(async (tx) => {
      const resource = await holdResource(tx, input.resourceId);
      if (!resource)
        return { outcome: 'refused' as const, reason: 'resource-unavailable' as const };
      if (resource.status === 'quarantined')
        return { outcome: 'refused' as const, reason: 'resource-quarantined' as const };
      if (!leaseGrantableResource(resource.status))
        return { outcome: 'refused' as const, reason: 'resource-unavailable' as const };
      if (resource.quiescentPending)
        return { outcome: 'refused' as const, reason: 'quiescent-pending' as const };
      const activation = await currentActivationOf(tx, input.resourceId);
      if (!activation)
        return { outcome: 'refused' as const, reason: 'activation-missing' as const };
      if (
        input.expected &&
        (input.expected.activationId !== activation.id || input.expected.fence !== resource.fence)
      )
        return { outcome: 'refused' as const, reason: 'transfer-stale' as const };
      // Resources of one physical surface are different rows; their grants
      // serialize on the surface itself.
      if (resource.exclusivityKey !== null)
        await tx.lock(`interaction-surface/${resource.exclusivityKey}`);
      const clash = (
        await tx.query(
          `SELECT l.activation_id FROM interaction_leases l
             JOIN interaction_resources r ON r.id = l.resource_id
            WHERE l.status = 'active'
              AND (l.activation_id = ?
                   OR (r.exclusivity_key IS NOT NULL AND r.exclusivity_key = ?))
            LIMIT 1`,
          [activation.id, resource.exclusivityKey]
        )
      ).rows[0];
      if (clash)
        return {
          outcome: 'refused' as const,
          reason:
            clash['activation_id'] === activation.id
              ? ('lease-active' as const)
              : ('surface-busy' as const)
        };
      // A same-surface row whose lease expired while its old instance was
      // never confirmed quiescent still owns the surface.
      if (resource.exclusivityKey !== null) {
        const pending = await tx.query(
          `SELECT id FROM interaction_resources
            WHERE id <> ? AND exclusivity_key = ?
              AND quiescent_pending AND status IN ('ready','active')
            LIMIT 1`,
          [resource.id, resource.exclusivityKey]
        );
        if (pending.rows.length > 0)
          return { outcome: 'refused' as const, reason: 'surface-busy' as const };
      }
      const lease = await one(
        tx,
        `INSERT INTO interaction_leases
           (id, resource_id, activation_id, holder_kind, holder_run_id, controller_account_id,
            mode, fence, deadline_at, status, revoked_reason, created_at, released_at, revoked_at,
            call_scoped, interrupted_lease_id)
         VALUES (?,?,?,?,?,?,?,?,?,'active',NULL,?,NULL,NULL,?,?)
         RETURNING *`,
        [
          input.leaseId,
          input.resourceId,
          activation.id,
          input.holder.kind,
          input.holder.kind === 'run' ? input.holder.runId : null,
          input.holder.kind === 'controller' ? input.holder.subjectId : null,
          input.mode,
          Number(resource.fence),
          new Date(input.now.getTime() + input.ttlMs).toISOString(),
          input.now.toISOString(),
          flag(input.callScoped === true),
          input.interruptedLeaseId ?? null
        ],
        leaseOf
      );
      return { outcome: 'granted' as const, lease: lease! };
    });
  }

  async renewLease(input: {
    leaseId: string;
    expectedFence: bigint;
    ttlMs: number;
    now: Date;
  }): Promise<boolean> {
    const { changes } = await this.engine.query(
      `UPDATE interaction_leases SET deadline_at = ?
        WHERE id = ? AND status = 'active' AND fence = ? AND deadline_at >= ?`,
      [
        new Date(input.now.getTime() + input.ttlMs).toISOString(),
        input.leaseId,
        Number(input.expectedFence),
        input.now.toISOString()
      ]
    );
    return changes > 0;
  }

  async releaseLease(input: {
    leaseId: string;
    expectedFence: bigint;
    now: Date;
  }): Promise<boolean> {
    const { changes } = await this.engine.query(
      `UPDATE interaction_leases SET status = 'released', released_at = ?
        WHERE id = ? AND status = 'active' AND fence = ?`,
      [input.now.toISOString(), input.leaseId, Number(input.expectedFence)]
    );
    return changes > 0;
  }

  async revokeLease(input: {
    leaseId: string;
    reason: string;
    now: Date;
    onlyIfActive?: boolean;
  }): Promise<LeaseRecord | null> {
    const now = input.now.toISOString();
    return this.engine.transact(async (tx) => {
      const lease = await holdLease(tx, input.leaseId);
      if (!lease) return null;
      if (input.onlyIfActive && lease.status !== 'active') return null;
      if (lease.status !== 'active') return lease;
      const revoked = await one(
        tx,
        `UPDATE interaction_leases SET status = 'revoked', revoked_reason = ?, revoked_at = ?
          WHERE id = ? RETURNING *`,
        [input.reason, now, input.leaseId],
        leaseOf
      );
      // The fence bump invalidates every node-side token of this control epoch.
      await tx.query(
        `UPDATE interaction_resources SET fence = fence + 1, version = version + 1, updated_at = ?
          WHERE id = ?`,
        [now, lease.resourceId]
      );
      return revoked;
    });
  }

  pauseLease(input: { leaseId: string; now: Date }): Promise<LeaseRecord | null> {
    return one(
      this.engine,
      `UPDATE interaction_leases SET mode = 'paused' WHERE id = ? AND status = 'active' RETURNING *`,
      [input.leaseId],
      leaseOf
    );
  }

  async expireLease(input: {
    leaseId: string;
    now: Date;
    expectedDeadlineAt?: string;
  }): Promise<LeaseRecord | null> {
    const now = input.now.toISOString();
    return this.engine.transact(async (tx) => {
      const lease = await one(
        tx,
        `UPDATE interaction_leases SET status = 'expired', revoked_reason = 'deadline-expired',
            revoked_at = ?
          WHERE id = ? AND status = 'active' AND deadline_at = COALESCE(?, deadline_at) RETURNING *`,
        [now, input.leaseId, input.expectedDeadlineAt ?? null],
        leaseOf
      );
      if (!lease) return null;
      await tx.query(
        `UPDATE interaction_resources SET fence = fence + 1, version = version + 1,
            quiescent_pending = (exclusivity_key IS NOT NULL), updated_at = ?
          WHERE id = ?`,
        [now, lease.resourceId]
      );
      return lease;
    });
  }

  getLease(leaseId: string): Promise<LeaseRecord | null> {
    return one(this.engine, 'SELECT * FROM interaction_leases WHERE id = ?', [leaseId], leaseOf);
  }

  async listActiveLeases(): Promise<LeaseRecord[]> {
    const { rows } = await this.engine.query(
      "SELECT * FROM interaction_leases WHERE status = 'active' ORDER BY created_at, id"
    );
    return rows.map(leaseOf);
  }

  async listResourceLeases(resourceId: string): Promise<LeaseRecord[]> {
    const { rows } = await this.engine.query(
      'SELECT * FROM interaction_leases WHERE resource_id = ? ORDER BY created_at DESC, id DESC',
      [resourceId]
    );
    return rows.map(leaseOf);
  }

  async enqueueOperation(input: {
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
    const byKey = (tx: Executor) => this.operationByKey(tx, input);
    return this.engine.transact(async (tx) => {
      const existing = await byKey(tx);
      if (existing)
        return existing.argsDigest === input.argsDigest
          ? { outcome: 'duplicate' as const, operation: existing }
          : { outcome: 'digest-conflict' as const, operation: existing };
      const lease = await holdLease(tx, input.leaseId);
      const resource = await holdResource(tx, input.resourceId);
      if (!lease || !resource)
        return { outcome: 'refused' as const, reason: 'lease-inactive' as const };
      if (lease.resourceId !== input.resourceId || lease.status !== 'active')
        return { outcome: 'refused' as const, reason: 'lease-inactive' as const };
      if (lease.mode === 'paused')
        return { outcome: 'refused' as const, reason: 'lease-paused' as const };
      if (!leaseGrantableResource(resource.status))
        return { outcome: 'refused' as const, reason: 'resource-inactive' as const };
      if (lease.fence !== resource.fence)
        return { outcome: 'refused' as const, reason: 'fence-stale' as const };
      if (input.deadlineAt.getTime() <= input.now.getTime())
        return { outcome: 'refused' as const, reason: 'deadline-past' as const };
      if (
        tombstoneBlocks(
          await blockingTombstones(tx, lease, input.operationId),
          lease,
          input.operationId
        )
      )
        return { outcome: 'refused' as const, reason: 'tombstoned' as const };
      // The dedupe key is the final arbiter between two enqueues that both
      // passed the check above; the loser reads the winner.
      const inserted = await one(
        tx,
        `INSERT INTO interaction_operation_bindings
           (id, authority_domain, node_id, invocation_id, run_id, resource_id, lease_id, fence,
            args_digest, kind, state, deadline_at, enqueued_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,'accepted',?,?)
         ON CONFLICT (authority_domain, node_id, invocation_id) DO NOTHING RETURNING *`,
        [
          input.operationId,
          input.authorityDomain,
          input.nodeId,
          input.invocationId,
          input.runId,
          input.resourceId,
          input.leaseId,
          Number(lease.fence),
          input.argsDigest,
          input.kind,
          input.deadlineAt.toISOString(),
          input.now.toISOString()
        ],
        operationOf
      );
      if (inserted) return { outcome: 'accepted' as const, operation: inserted };
      const winner = await byKey(tx);
      if (!winner) throw new Error('enqueueOperation: conflict vanished before re-select');
      return winner.argsDigest === input.argsDigest
        ? { outcome: 'duplicate' as const, operation: winner }
        : { outcome: 'digest-conflict' as const, operation: winner };
    });
  }

  async claimNextOperation(
    resourceId: string,
    input: { workerId: string; now: Date }
  ): Promise<OperationClaim | { stalled: string } | null> {
    return this.engine.transact(async (tx) => {
      const resource = await holdResource(tx, resourceId);
      const head = (
        await tx.query(
          `SELECT id FROM interaction_operation_bindings
            WHERE resource_id = ? AND state = 'accepted'
            ORDER BY queue_seq, id LIMIT 1`,
          [resourceId]
        )
      ).rows[0];
      if (!head) return null;
      const operation = await holdOperation(tx, text(head['id']!), 'accepted');
      if (!operation) return null;
      const lease = await one(
        tx,
        'SELECT * FROM interaction_leases WHERE id = ?',
        [operation.leaseId],
        leaseOf
      );
      if (!lease || lease.status !== 'active') return { stalled: 'lease-inactive' };
      if (lease.mode === 'paused') return { stalled: 'lease-paused' };
      if (!resource || !leaseGrantableResource(resource.status))
        return { stalled: 'resource-inactive' };
      if (operation.fence !== resource.fence) return { stalled: 'fence-stale' };
      if (Date.parse(operation.deadlineAt) < input.now.getTime())
        return { stalled: 'deadline-past' };
      if (tombstoneBlocks(await blockingTombstones(tx, lease, operation.id), lease, operation.id))
        return { stalled: 'tombstoned' };
      const dispatched = await one(
        tx,
        `UPDATE interaction_operation_bindings SET state = 'dispatched', dispatched_at = ?
          WHERE id = ? AND state = 'accepted' RETURNING *`,
        [input.now.toISOString(), operation.id],
        operationOf
      );
      const activation = await one(
        tx,
        'SELECT * FROM interaction_activations WHERE id = ?',
        [lease.activationId],
        activationOf
      );
      return { operation: dispatched!, lease, activation: activation!, resource };
    });
  }

  async markExecuting(operationId: string, now: Date): Promise<boolean> {
    const { changes } = await this.engine.query(
      `UPDATE interaction_operation_bindings SET state = 'executing', executing_at = ?
        WHERE id = ? AND state = 'dispatched'`,
      [now.toISOString(), operationId]
    );
    return changes > 0;
  }

  async settleOperation(input: {
    operationId: string;
    receipt: unknown;
    now: Date;
    journalEvidence?: boolean;
  }): Promise<SettleResult> {
    return this.engine.transact(async (tx) => {
      const operation = await holdOperation(tx, input.operationId);
      if (!operation) throw new Error(`settleOperation: unknown operation ${input.operationId}`);
      if (operation.state === 'settled') return { outcome: 'duplicate' as const, operation };
      if (!input.journalEvidence) {
        const lease = await one(
          tx,
          'SELECT * FROM interaction_leases WHERE id = ?',
          [operation.leaseId],
          leaseOf
        );
        const resource = await holdResource(tx, operation.resourceId);
        if (!lease || !resource)
          return { outcome: 'archived' as const, operation, reason: 'record-missing' };
        const guard = settleAdmissible(operation, lease, resource, input.now);
        if (!guard.admit) {
          const archived = await one(
            tx,
            `UPDATE interaction_operation_bindings SET state = 'archived', state_reason = ?
              WHERE id = ? RETURNING *`,
            [guard.reason, operation.id],
            operationOf
          );
          return { outcome: 'archived' as const, operation: archived!, reason: guard.reason };
        }
      }
      const settled = await one(
        tx,
        `UPDATE interaction_operation_bindings
            SET state = 'settled', state_reason = ?, settled_at = ?, receipt = ?
          WHERE id = ? RETURNING *`,
        [
          // Journal evidence settles regardless of the lease; the reason
          // keeps the incident visible.
          input.journalEvidence ? 'resolved-from-journal' : operation.stateReason,
          input.now.toISOString(),
          JSON.stringify(input.receipt ?? null),
          operation.id
        ],
        operationOf
      );
      return { outcome: 'settled' as const, operation: settled! };
    });
  }

  markUnknown(operationId: string, reason: string, now: Date): Promise<OperationRecord | null> {
    return one(
      this.engine,
      `UPDATE interaction_operation_bindings SET state = 'unknown', state_reason = ?, settled_at = ?
        WHERE id = ? AND state <> 'settled' RETURNING *`,
      [reason, now.toISOString(), operationId],
      operationOf
    );
  }

  archiveOperation(
    operationId: string,
    reason: string,
    now: Date
  ): Promise<OperationRecord | null> {
    return one(
      this.engine,
      `UPDATE interaction_operation_bindings SET state = 'archived', state_reason = ?, settled_at = ?
        WHERE id = ? AND state IN ('accepted','dispatched') RETURNING *`,
      [reason, now.toISOString(), operationId],
      operationOf
    );
  }

  getOperation(operationId: string): Promise<OperationRecord | null> {
    return one(
      this.engine,
      'SELECT * FROM interaction_operation_bindings WHERE id = ?',
      [operationId],
      operationOf
    );
  }

  private operationByKey(
    executor: Executor,
    input: { authorityDomain: string; nodeId: string; invocationId: string }
  ): Promise<OperationRecord | null> {
    return one(
      executor,
      `SELECT * FROM interaction_operation_bindings
        WHERE authority_domain = ? AND node_id = ? AND invocation_id = ?`,
      [input.authorityDomain, input.nodeId, input.invocationId],
      operationOf
    );
  }

  getOperationByKey(input: {
    authorityDomain: string;
    nodeId: string;
    invocationId: string;
  }): Promise<OperationRecord | null> {
    return this.operationByKey(this.engine, input);
  }

  async listOperations(input: {
    resourceId?: string;
    states?: readonly OperationState[];
    limit?: number;
  }): Promise<OperationRecord[]> {
    const states = input.states?.length ? input.states : undefined;
    const { rows } = await this.engine.query(
      `SELECT * FROM interaction_operation_bindings
        WHERE (CAST(? AS TEXT) IS NULL OR resource_id = ?)
          ${states ? `AND state IN (${placeholders(states)})` : ''}
        ORDER BY enqueued_at, id LIMIT ?`,
      [input.resourceId ?? null, input.resourceId ?? null, ...(states ?? []), input.limit ?? 1000]
    );
    return rows.map(operationOf);
  }

  async operationStateCountsByTenant(
    tenantId: string
  ): Promise<Array<{ state: OperationState; count: number }>> {
    const { rows } = await this.engine.query(
      `SELECT o.state, COUNT(*) AS count
         FROM interaction_operation_bindings o
         JOIN interaction_resources r ON r.id = o.resource_id
        WHERE r.tenant_id = ?
        GROUP BY o.state`,
      [tenantId]
    );
    return rows.map((row) => ({
      state: text(row['state']!) as OperationState,
      count: Number(row['count'])
    }));
  }

  async writeTombstone(input: {
    tombstoneId: string;
    operationId?: string | null;
    resourceId?: string | null;
    leaseId?: string | null;
    reason: string;
    now: Date;
  }): Promise<TombstoneRecord> {
    const now = input.now.toISOString();
    const byId = (tx: Executor) =>
      one(
        tx,
        'SELECT * FROM interaction_cancel_tombstones WHERE id = ?',
        [input.tombstoneId],
        tombstoneOf
      );
    return this.engine.transact(async (tx) => {
      const existing = await byId(tx);
      if (existing) return existing;
      let resourceFence = 0n;
      if (input.resourceId) {
        const resource = await holdResource(tx, input.resourceId);
        if (!resource) throw new Error(`writeTombstone: unknown resource ${input.resourceId}`);
        resourceFence = resource.fence;
        // A resource-scoped stone records the epoch it kills and raises the
        // fence in the same transaction, so a later grant is fresh work.
        if (!input.leaseId)
          await tx.query(
            `UPDATE interaction_resources SET fence = fence + 1, version = version + 1, updated_at = ?
              WHERE id = ?`,
            [now, input.resourceId]
          );
      }
      const inserted = await one(
        tx,
        `INSERT INTO interaction_cancel_tombstones
           (id, operation_id, resource_id, lease_id, resource_fence, reason, created_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT (id) DO NOTHING RETURNING *`,
        [
          input.tombstoneId,
          input.operationId ?? null,
          input.resourceId ?? null,
          input.leaseId ?? null,
          Number(resourceFence),
          input.reason,
          now
        ],
        tombstoneOf
      );
      return inserted ?? (await byId(tx))!;
    });
  }

  async listTombstones(input: {
    resourceId?: string;
    leaseId?: string;
    operationId?: string;
    since?: Date;
    limit?: number;
  }): Promise<TombstoneRecord[]> {
    const optional = (value: string | undefined) => [value ?? null, value ?? null];
    const { rows } = await this.engine.query(
      `SELECT * FROM interaction_cancel_tombstones
        WHERE (CAST(? AS TEXT) IS NULL OR resource_id = ?)
          AND (CAST(? AS TEXT) IS NULL OR lease_id = ?)
          AND (CAST(? AS TEXT) IS NULL OR operation_id = ?)
          AND (CAST(? AS TEXT) IS NULL OR created_at >= ?)
        ORDER BY created_at DESC, id DESC LIMIT ?`,
      [
        ...optional(input.resourceId),
        ...optional(input.leaseId),
        ...optional(input.operationId),
        ...optional(input.since?.toISOString()),
        input.limit ?? 100
      ]
    );
    return rows.map(tombstoneOf);
  }

  async recordAnnotation(input: {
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
    const recorded = await one(
      this.engine,
      `INSERT INTO interaction_target_annotations
         (id, resource_id, owner_account_id, target_ref, observation_id, revision,
          transform_revision, note, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT (id) DO UPDATE SET created_at = interaction_target_annotations.created_at
       RETURNING *`,
      [
        input.annotationId,
        input.resourceId,
        input.ownerSubjectId,
        input.targetRef,
        input.observationId,
        input.revision,
        input.transformRevision,
        input.note,
        input.now.toISOString()
      ],
      annotationOf
    );
    return recorded!;
  }

  async listAnnotations(input: {
    ownerSubjectId: string;
    resourceId?: string;
    limit?: number;
  }): Promise<TargetAnnotationRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM interaction_target_annotations
        WHERE owner_account_id = ? AND (CAST(? AS TEXT) IS NULL OR resource_id = ?)
        ORDER BY created_at DESC, id DESC LIMIT ?`,
      [input.ownerSubjectId, input.resourceId ?? null, input.resourceId ?? null, input.limit ?? 100]
    );
    return rows.map(annotationOf);
  }

  async recordDelivery(input: {
    deliveryId: string;
    callId: string;
    resourceId: string;
    ownerSubjectId: string;
    attachmentId: string;
    filename: string;
    byteSize: number;
    now: Date;
  }): Promise<DeliveryRecord> {
    const recorded = await one(
      this.engine,
      `INSERT INTO interaction_deliveries
         (id, call_id, resource_id, owner_account_id, attachment_id, filename, byte_size, created_at)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT (call_id, attachment_id) DO UPDATE SET
         filename = excluded.filename,
         byte_size = excluded.byte_size,
         created_at = excluded.created_at
       RETURNING *`,
      [
        input.deliveryId,
        input.callId,
        input.resourceId,
        input.ownerSubjectId,
        input.attachmentId,
        input.filename,
        input.byteSize,
        input.now.toISOString()
      ],
      deliveryOf
    );
    return recorded!;
  }

  async deliveriesForCall(input: {
    callId: string;
    ownerSubjectId: string;
  }): Promise<DeliveryRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM interaction_deliveries WHERE call_id = ? AND owner_account_id = ?
        ORDER BY attachment_id`,
      [input.callId, input.ownerSubjectId]
    );
    return rows.map(deliveryOf);
  }

  async listDeliveries(input: {
    ownerSubjectId: string;
    resourceId?: string;
    limit?: number;
  }): Promise<DeliveryRecord[]> {
    const { rows } = await this.engine.query(
      `SELECT * FROM interaction_deliveries
        WHERE owner_account_id = ? AND (CAST(? AS TEXT) IS NULL OR resource_id = ?)
        ORDER BY created_at DESC, id DESC LIMIT ?`,
      [input.ownerSubjectId, input.resourceId ?? null, input.resourceId ?? null, input.limit ?? 100]
    );
    return rows.map(deliveryOf);
  }

  async associateSessionResource(input: {
    sessionId: string;
    resourceId: string;
    ownerSubjectId: string;
    now: Date;
  }): Promise<void> {
    // A replayed open keeps the first association.
    await this.engine.query(
      `INSERT INTO interaction_session_resources
         (session_id, resource_id, owner_account_id, associated_at)
       VALUES (?,?,?,?)
       ON CONFLICT (session_id, resource_id) DO NOTHING`,
      [input.sessionId, input.resourceId, input.ownerSubjectId, input.now.toISOString()]
    );
  }

  listSessionResources(input: {
    ownerSubjectId: string;
    sessionId: string;
    limit?: number;
  }): Promise<ResourceRecord[]> {
    return this.resources(
      `SELECT r.* FROM interaction_resources r
         JOIN interaction_session_resources l
           ON l.resource_id = r.id AND l.owner_account_id = ? AND l.session_id = ?
        ORDER BY l.associated_at DESC
        LIMIT ?`,
      [input.ownerSubjectId, input.sessionId, input.limit ?? 32]
    );
  }

  async listResourceSessions(ownerSubjectId: string, resourceId: string): Promise<string[]> {
    const { rows } = await this.engine.query(
      `SELECT session_id FROM interaction_session_resources
        WHERE owner_account_id = ? AND resource_id = ? ORDER BY associated_at DESC`,
      [ownerSubjectId, resourceId]
    );
    return rows.map((row) => text(row['session_id']!));
  }
}
