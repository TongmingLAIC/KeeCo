import { personalDataOwnerId, type PersonalDataOwner } from '@keeco/identity';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { SqliteStatement } from '@keeco/storage';
import {
  AuthorityHandoffCoordinator,
  buildManifest,
  SyncError,
  type OwnedHandoffStore,
  type HandoffRecord,
  type HandoffManifestEntry,
  type HandoffProof,
  type HandoffLocalOwner,
  type HandoffGovernancePort
} from '@keeco/session';

const sealed = new Set(['source-sealed', 'target-active', 'completed']);
const frozen = new Set(['freezing', 'snapshot-ready', 'target-prepared', ...sealed]);
const digest = (snapshot: string) =>
  `sha256:${createHash('sha256').update(snapshot).digest('hex')}`;
const fail = (message: string): never => {
  throw new SyncError('sync_phase_invalid', 409, message);
};
export type HandoffActor = { tenantId: string; userId: string };
export interface ResourceHandoffPort {
  assertQuiescent?(actor: HandoffActor, id: string): Promise<void>;
  bindAccess(
    check: (actor: HandoffActor, id: string, write: boolean) => Promise<void>,
    involved?: (actor: HandoffActor, ids: readonly string[]) => Promise<ReadonlySet<string>>
  ): void;
  coordinate<T>(actor: HandoffActor, id: string, work: () => Promise<T>): Promise<T>;
  snapshot(actor: HandoffActor, id: string, expectedDigest?: string): Promise<string>;
  assertVacant(actor: HandoffActor, id: string): Promise<void>;
  stage(actor: HandoffActor, id: string, transferId: string, snapshot: string): Promise<string>;
  activation(
    actor: HandoffActor,
    id: string,
    transferId: string,
    digest: string
  ): Promise<SqliteStatement[]>;
  discard(actor: HandoffActor, transferId: string): Promise<void>;
}
export type HandoffKind = 'document' | 'session' | 'artifact' | 'memory';
type Owner = Omit<HandoffLocalOwner, 'transferId' | 'role' | 'ownerId' | 'accountId'> &
  PersonalDataOwner;

/** Coordinates existing resource and handoff owners; credentials and resource policy stay outside. */
export class LocalResourceHandoff {
  private readonly resources;
  constructor(
    private readonly deps: {
      store: OwnedHandoffStore;
      kind: HandoffKind;
      resources: ResourceHandoffPort;
      read(actor: HandoffActor, id: string): Promise<unknown>;
      authorizeSource?<T>(actor: HandoffActor, id: string, task: () => Promise<T>): Promise<T>;
      describe(
        actor: HandoffActor,
        id: string,
        snapshot: string
      ): { revision: number; dedup: string[]; dependencies?: HandoffManifestEntry[] };
      nodeId(): string | null;
      governance: HandoffGovernancePort;
    }
  ) {
    const resources = deps.resources;

    this.resources = resources;
    resources.bindAccess(
      async (actor, id, write) => {
        const rows = await deps.store.localResource(actor.tenantId, actor.userId, deps.kind, id);
        for (const { record, owner } of rows) {
          if (owner.role === 'source' && write && frozen.has(record.phase))
            fail('Resource authority is frozen or sealed');
          if (
            owner.role === 'target' &&
            record.phase !== 'aborted' &&
            (!['target-active', 'completed'].includes(record.phase) || record.supersededBy)
          )
            fail('Resource authority is not active here');
        }
        // Historical HTTP handoff records also fence the original owner, even without a new peer binding.
        if (write)
          for (const r of await deps.store.listByResource(actor.tenantId, deps.kind, id)) {
            if (r.source.nodeId === deps.nodeId() && frozen.has(r.phase))
              fail('Resource authority is frozen or sealed');
          }
      },
      (actor, ids) => deps.store.localResourceIds(actor.tenantId, actor.userId, deps.kind, ids)
    );
    deps.store.bindResourceOwner(
      {
        coordinate: async (record, work) => {
          const owner = await deps.store.localOwner(record.transferId);
          return record.resourceKind === deps.kind && owner
            ? resources.coordinate(owner, record.resourceId, async () => {
                if (owner.role === 'source' && record.phase === 'validated')
                  await resources.assertQuiescent?.(owner, record.resourceId);
                return work();
              })
            : work();
        },
        activation: async (record) => {
          const owner = await deps.store.localOwner(record.transferId);
          if (record.resourceKind !== this.deps.kind) return [];
          if (owner?.role !== 'target') {
            if (record.target.nodeId === deps.nodeId())
              return fail('No verified local target preparation');
            return [];
          }
          return resources.activation(
            owner,
            record.resourceId,
            record.transferId,
            this.snapshotDigest(record).slice(7)
          );
        }
      },
      deps.kind
    );
  }
  private snapshotDigest(record: HandoffRecord): string {
    const entries = record.manifest?.entries;
    if (
      !entries ||
      entries.length < 1 ||
      new Set(entries.map((e) => e.resourceId)).size !== entries.length ||
      entries.slice(1).some((e) => e.disposition !== 'external-authority') ||
      entries[0]?.resourceId !== record.resourceId ||
      entries[0].disposition !== 'migrate' ||
      !/^sha256:[a-f0-9]{64}$/.test(entries[0].digest ?? '') ||
      record.manifest?.pendingIntents.length ||
      record.manifest?.deletions.length
    )
      return fail('Unsupported resource manifest');
    return entries[0].digest!;
  }
  private coordinator(owner?: Owner) {
    const store = this.deps.store;
    return new AuthorityHandoffCoordinator(
      {
        create: (record) =>
          store.create(
            record,
            owner ? { ...owner, transferId: record.transferId, role: 'source' } : undefined
          ),
        read: (id) => store.read(id),
        update: (...args) => store.update(...args),
        listByResource: async (tenantId, kind, id) => {
          const rows = await store.listByResource(tenantId, kind, id);
          if (!owner) return rows;
          // The incoming proof retains its source tenant; the verified local owner links the authority chain across independent accounts.
          const local = await store.localResource(owner.tenantId, owner.userId, kind, id);
          return [
            ...new Map(
              [...rows, ...local.map((row) => row.record)].map((record) => [
                record.transferId,
                record
              ])
            ).values()
          ];
        }
      },
      {
        governance: {
          verify: async (input) => {
            // Policy is checked against this host's verified actor, not the remote tenant text.
            const bound = (
              await store.localResource(
                owner?.tenantId ?? input.tenantId,
                owner?.userId ?? '',
                this.deps.kind,
                input.resourceId
              )
            ).find((row) => row.record.manifest?.digest === input.manifest.digest);
            const tenantId = owner?.tenantId ?? bound?.owner.tenantId ?? input.tenantId;
            return this.deps.governance.verify({ ...input, tenantId });
          }
        }
      }
    );
  }
  async prepare(
    owner: Owner,
    resourceId: string,
    targetNodeId: string
  ): Promise<{ record: HandoffRecord; snapshot: string }> {
    const action = () => this.prepareSource(owner, resourceId, targetNodeId);
    return this.deps.authorizeSource
      ? this.deps.authorizeSource(owner, resourceId, action)
      : action();
  }
  private async prepareSource(
    owner: Owner,
    resourceId: string,
    targetNodeId: string
  ): Promise<{ record: HandoffRecord; snapshot: string }> {
    const nodeId = this.deps.nodeId();
    if (!nodeId || targetNodeId === nodeId) return fail('Invalid handoff target');
    const policy = await this.deps.governance.verify({
      tenantId: owner.tenantId,
      resourceKind: this.deps.kind,
      resourceId,
      target: { nodeId: targetNodeId, epoch: 0 },
      manifest: buildManifest({ governance: { policyRevision: 0, source: owner.grantId } })
    });
    if (!policy.allowed)
      throw new SyncError('sync_governance_stale', 409, policy.reason ?? 'Migration denied');
    // Reads use the original owner and cannot resolve another local user's document by UUID alone.
    await this.deps.read(owner, resourceId);
    const records = await this.deps.store.localResource(
      owner.tenantId,
      owner.userId,
      this.deps.kind,
      resourceId
    );
    let record = records.find(
      (r) =>
        r.owner.role === 'source' &&
        r.owner.pairingId === owner.pairingId &&
        r.record.phase !== 'aborted'
    )?.record;
    const coordinator = this.coordinator(owner);
    if (!record) {
      if (records.some((row) => row.owner.role === 'source' && sealed.has(row.record.phase)))
        return fail('Resource authority was already sealed out');
      record = await coordinator.request({
        transferId: newEntityId(),
        tenantId: owner.tenantId,
        resourceKind: this.deps.kind,
        resourceId,
        source: {
          nodeId,
          epoch: Math.max(
            0,
            ...records
              .filter((r) => r.owner.role === 'target' && r.record.activation)
              .map((r) => r.record.epoch)
          )
        },
        target: { nodeId: targetNodeId, epoch: 0 }
      });
    }
    if (record.target.nodeId !== targetNodeId) return fail('Handoff target differs');
    if (record.phase === 'requested') record = await coordinator.validate(record.transferId);
    if (record.phase === 'validated') record = await coordinator.freeze(record.transferId);
    const snapshot = await this.resources.snapshot(
      owner,
      resourceId,
      record.manifest ? this.snapshotDigest(record) : undefined
    );
    const body = this.deps.describe(owner, resourceId, snapshot);
    if (record.phase === 'freezing')
      record = await coordinator.snapshotReady(record.transferId, {
        finalCursor: null,
        finalRevision: body.revision,
        manifest: buildManifest({
          entries: [
            {
              resourceId,
              version: String(body.revision),
              digest: digest(snapshot),
              disposition: 'migrate'
            },
            ...(body.dependencies ?? [])
          ],
          dedup: body.dedup,
          governance: { policyRevision: policy.policyRevision, source: owner.grantId }
        })
      });
    if (this.snapshotDigest(record) !== digest(snapshot)) return fail('Frozen resource changed');
    return { record, snapshot };
  }
  async stage(owner: Owner, record: HandoffRecord, snapshot: string): Promise<HandoffRecord> {
    if (
      record.resourceKind !== this.deps.kind ||
      record.target.nodeId !== this.deps.nodeId() ||
      ![
        'snapshot-ready',
        'target-prepared',
        'source-sealed',
        'target-active',
        'completed'
      ].includes(record.phase) ||
      this.snapshotDigest(record) !== digest(snapshot)
    )
      return fail('Resource snapshot does not match handoff');
    const described = this.deps.describe(owner, record.resourceId, snapshot);
    const comparable = (entries: readonly HandoffManifestEntry[]) =>
      entries.map((e) => [e.resourceId, e.version, e.digest, e.disposition, e.note ?? null]);
    if (
      JSON.stringify(comparable(record.manifest!.entries.slice(1))) !==
      JSON.stringify(comparable(described.dependencies ?? []))
    )
      return fail('Resource dependency manifest differs');
    const local = await this.resources.coordinate(owner, record.resourceId, async () => {
      const existing = await this.deps.store.read(record.transferId);
      if (existing) {
        const bound = await this.deps.store.localOwner(record.transferId);
        if (
          !bound ||
          personalDataOwnerId(bound) !== personalDataOwnerId(owner) ||
          Boolean(bound.ownerId) !== Boolean(owner.ownerId) ||
          bound.userId !== owner.userId ||
          bound.tenantId !== owner.tenantId ||
          bound.pairingId !== owner.pairingId ||
          bound.grantId !== owner.grantId ||
          bound.role !== 'target' ||
          existing.manifest?.digest !== record.manifest?.digest ||
          existing.source.nodeId !== record.source.nodeId ||
          existing.target.nodeId !== record.target.nodeId
        )
          return fail('Handoff binding conflict');
        if (existing.activation) return existing;
      } else {
        await this.resources.assertVacant(owner, record.resourceId);
        // A local prepared fact is mandatory even if the source is already sealed after a retry.
        await this.deps.store.create(
          {
            ...record,
            phase: 'snapshot-ready',
            revision: 0,
            prepared: null,
            sealed: null,
            activation: null
          },
          { ...owner, transferId: record.transferId, role: 'target' }
        );
      }
      await this.resources.stage(owner, record.resourceId, record.transferId, snapshot);
      const local = (await this.deps.store.read(record.transferId))!;
      return local;
    });
    return local.phase === 'snapshot-ready' || local.phase === 'source-sealed'
      ? this.coordinator(owner).prepare(record.transferId)
      : local;
  }
  async seal(transferId: string): Promise<{ record: HandoffRecord; proof: HandoffProof }> {
    const record = await this.deps.store.read(transferId);
    if (!record) return fail('Handoff not found');
    const owner = await this.deps.store.localOwner(transferId);
    if (!owner || owner.role !== 'source') return fail('Not the source owner');
    const decision = await this.deps.governance.verify({
      tenantId: owner.tenantId,
      resourceKind: record.resourceKind,
      resourceId: record.resourceId,
      target: record.target,
      manifest: record.manifest!
    });
    if (!decision.allowed || decision.policyRevision < record.manifest!.governance.policyRevision)
      throw new SyncError(
        'sync_governance_stale',
        409,
        decision.reason ?? 'Migration policy changed'
      );
    const coordinator = this.coordinator(owner);
    if (record.phase === 'snapshot-ready') await coordinator.prepare(transferId);
    if (sealed.has(record.phase)) return { record, proof: await coordinator.proof(transferId) };
    return coordinator.seal(transferId);
  }
  async activate(owner: Owner, source: HandoffRecord, proof: HandoffProof): Promise<HandoffRecord> {
    const store = this.deps.store;
    const local = await store.read(source.transferId);
    const bound = await store.localOwner(source.transferId);
    if (
      !local ||
      !bound ||
      bound.role !== 'target' ||
      personalDataOwnerId(bound) !== personalDataOwnerId(owner) ||
      Boolean(bound.ownerId) !== Boolean(owner.ownerId) ||
      bound.pairingId !== owner.pairingId ||
      bound.grantId !== owner.grantId ||
      source.source.nodeId !== local.source.nodeId ||
      source.target.nodeId !== local.target.nodeId ||
      source.epoch !== local.epoch ||
      source.tenantId !== local.tenantId ||
      source.resourceId !== local.resourceId ||
      source.manifest?.digest !== local.manifest?.digest ||
      source.snapshotDigest !== local.snapshotDigest ||
      source.finalRevision !== local.finalRevision ||
      !source.sealed ||
      !sealed.has(source.phase)
    )
      return fail('Unproven source seal');
    if (local.phase === 'target-prepared') {
      await store.update(local.transferId, local.revision, (r) => ({
        ...r,
        phase: 'source-sealed',
        sealed: source.sealed
      }));
    }
    return this.coordinator(owner).activate(local.transferId, proof);
  }
  async complete(transferId: string, proof: HandoffProof): Promise<HandoffRecord> {
    const owner = await this.deps.store.localOwner(transferId);
    if (!owner) return fail('Handoff owner unavailable');
    const coordinator = this.coordinator(owner);
    await coordinator.activate(transferId, proof);
    return coordinator.complete(transferId);
  }
  async abort(transferId: string): Promise<HandoffRecord> {
    const owner = await this.deps.store.localOwner(transferId);
    if (!owner) return fail('Handoff owner unavailable');
    const result = await this.coordinator(owner).abort(transferId, 'explicit-cancellation');
    if (owner.role === 'target') await this.resources.discard(owner, transferId);
    return result;
  }
}
