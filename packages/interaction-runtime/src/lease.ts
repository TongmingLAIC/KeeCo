import { newEntityId } from '@keeco/ids';
import type { AcquireLeaseInput, InteractionStore, LeaseMode, LeaseRecord } from './store.js';

/**
 * Lease manager — one writable control lease per
 * activation, surface exclusivity decided in the store transaction, fences
 * raised by revoke (never by voluntary release). Managers add the audit
 * events; all exclusivity truth lives in the store.
 *
 * Transfer = revoke + grant: the old holder's fence dies with the bump, the
 * new holder's lease carries the new fence value. There is no in-place
 * mutation of a live lease's holder.
 */
export interface LeaseManagerDeps {
  store: InteractionStore;
  newId?: () => string;
}

export class LeaseManager {
  private readonly store: InteractionStore;
  private readonly newId: () => string;

  constructor(deps: LeaseManagerDeps) {
    this.store = deps.store;
    this.newId = deps.newId ?? newEntityId;
  }

  async acquire(
    input: Omit<AcquireLeaseInput, 'leaseId' | 'now' | 'mode'> & { mode?: LeaseMode }
  ): Promise<LeaseRecord | { refused: string }> {
    const result = await this.store.acquireLease({
      ...input,
      leaseId: this.newId(),
      mode: input.mode ?? 'agent',
      now: new Date()
    });
    if (result.outcome === 'refused') return { refused: result.reason };
    await this.store.appendResourceEvent(
      input.resourceId,
      {
        type: 'lease.granted',
        payload: {
          leaseId: result.lease.id,
          holder: result.lease.holder,
          mode: result.lease.mode,
          fence: Number(result.lease.fence)
        }
      },
      new Date()
    );
    // First lease on a `ready` resource marks it `active`.
    const resource = await this.store.getResource(input.resourceId);
    if (resource?.status === 'ready')
      await this.store.transitionResource(
        resource.id,
        resource.version,
        { status: 'active' },
        new Date()
      );
    return result.lease;
  }

  async renew(input: { leaseId: string; expectedFence: bigint; ttlMs: number }): Promise<boolean> {
    return this.store.renewLease({ ...input, now: new Date() });
  }

  /**
   * Expire an ACTIVE lease whose deadline has already passed — the same
   * outcome the recovery sweep produces, callable inline at a use boundary so
   * the caller can immediately re-acquire instead of failing with "no active
   * lease" while the dead row still reads active. Never touches a live lease.
   */
  async expirePastDeadline(input: { leaseId: string }): Promise<boolean> {
    const lease = await this.store.getLease(input.leaseId);
    if (!lease || lease.status !== 'active') return false;
    if (Date.parse(lease.deadlineAt) > Date.now()) return false;
    return (await this.store.expireLease({ leaseId: lease.id, now: new Date() })) !== null;
  }

  /** Voluntary give-up by the current holder (end of turn). No fence bump. */
  async release(input: { leaseId: string; expectedFence: bigint }): Promise<boolean> {
    const released = await this.store.releaseLease({ ...input, now: new Date() });
    if (released)
      await this.store.appendResourceEvent(
        (await this.store.getLease(input.leaseId))?.resourceId ?? input.leaseId,
        { type: 'lease.released', payload: { leaseId: input.leaseId } },
        new Date()
      );
    return released;
  }

  /**
   * Revoke (stop/takeover/close): tombstone first so queued input of this
   * lease dies even if the revoke races an enqueue, then revoke + fence bump.
   */
  async revoke(input: {
    leaseId: string;
    reason: string;
    onlyIfActive?: boolean;
  }): Promise<LeaseRecord | null> {
    const lease = await this.store.getLease(input.leaseId);
    if (!lease) return null;
    await this.store.writeTombstone({
      tombstoneId: this.newId(),
      leaseId: lease.id,
      resourceId: lease.resourceId,
      reason: `revoke:${input.reason}`,
      now: new Date()
    });
    const revoked = await this.store.revokeLease({ ...input, now: new Date() });
    if (!revoked) return null;
    await this.store.appendResourceEvent(
      lease.resourceId,
      { type: 'lease.revoked', payload: { leaseId: lease.id, reason: input.reason } },
      new Date()
    );
    return revoked;
  }

  /** Pause: keep the lease, stop input. Mode-only change, no fence bump. */
  async pause(input: { leaseId: string }): Promise<LeaseRecord | null> {
    const lease = await this.store.getLease(input.leaseId);
    if (!lease || lease.status !== 'active') return null;
    await this.store.writeTombstone({
      tombstoneId: this.newId(),
      leaseId: lease.id,
      resourceId: lease.resourceId,
      reason: 'pause',
      now: new Date()
    });
    const paused = await this.store.pauseLease({ leaseId: input.leaseId, now: new Date() });
    if (!paused) return null;
    await this.store.appendResourceEvent(
      lease.resourceId,
      { type: 'lease.paused', payload: { leaseId: lease.id } },
      new Date()
    );
    return paused;
  }

  /**
   * Human takeover (§9.2 transfer): pause agent admission via tombstone,
   * revoke the agent lease (fence bump kills its node tokens), grant a human
   * lease to the controller. Returns the in-flight operation ids that are
   * not yet confirmed stopped — honest, possibly non-empty.
   */
  async takeover(input: {
    resourceId: string;
    subjectId: string;
    ttlMs: number;
  }): Promise<
    | { status: 'granted'; lease: LeaseRecord; revokedLeaseId: string | null }
    | { status: 'refused'; reason: string }
  > {
    const active = (await this.store.listActiveLeases()).find(
      (lease) => lease.resourceId === input.resourceId
    );
    if (active?.holder.kind === 'controller')
      return { status: 'refused', reason: 'already-human-controlled' };
    let revokedLeaseId: string | null = null;
    if (active) {
      const revoked = await this.revoke({
        leaseId: active.id,
        reason: 'human-takeover',
        onlyIfActive: true
      });
      if (!revoked) return { status: 'refused', reason: 'revoke-raced' };
      revokedLeaseId = revoked.id;
    }
    const granted = await this.acquire({
      resourceId: input.resourceId,
      holder: { kind: 'controller', subjectId: input.subjectId },
      ...(revokedLeaseId ? { interruptedLeaseId: revokedLeaseId } : {}),
      ...(active
        ? { expected: { activationId: active.activationId, fence: active.fence + 1n } }
        : {}),
      mode: 'human',
      ttlMs: input.ttlMs
    });
    if ('refused' in granted) return { status: 'refused', reason: granted.refused };
    return { status: 'granted', lease: granted, revokedLeaseId };
  }
}
