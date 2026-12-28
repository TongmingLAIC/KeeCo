import { newEntityId } from '@keeco/ids';
import type { CloseReceipt, ResourceBinding } from '@keeco/interaction-contracts';
import type { Provider, TrustedResourceSpec } from './provider.js';
import type {
  ActivationRecord,
  InteractionScope,
  InteractionStore,
  ResourceRecord
} from './store.js';
import { leaseGrantableResource } from './store.js';

/**
 * Resource lifecycle owner — the only writer of resource
 * status transitions. One activation per resource at any time; reopening
 * after close is a NEW activation with a fresh generation, never a mutation
 * of the closed one.
 *
 * Failure honesty: a provider that fails to open or to clean up moves the
 * resource to `quarantined` with the exact leftovers recorded — never back to
 * `ready` on the assumption that "probably nothing is running".
 */

/** Live per-activation binding derived from the launch spec + activation. */
export function activationBinding(
  resource: ResourceRecord,
  activation: ActivationRecord
): ResourceBinding {
  return {
    resourceId: resource.id,
    activationId: activation.id,
    generation: Number(activation.generation),
    nodeId: resource.nodeId,
    providerId: resource.launchSpec.providerId,
    providerVersion: resource.launchSpec.providerVersion
  };
}

export interface ResourceManagerDeps {
  store: InteractionStore;
  provider: Provider;
  newId?: () => string;
}

/**
 * Provider failures cross the node bridge as plain interaction-error OBJECTS
 * (schema-parsed, not Error instances) — String() would collapse those to
 * '[object Object]' and the quarantine reason would lose the node's real
 * message, the one fact an operator needs from a quarantined resource.
 */
function providerFailureReason(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200);
  try {
    return JSON.stringify(error)?.slice(0, 200) ?? 'unknown';
  } catch {
    return 'unserializable';
  }
}

export type ProvisionResult =
  | {
      status: 'ready';
      resource: ResourceRecord;
      activation: ActivationRecord;
      binding: ResourceBinding;
    }
  | { status: 'duplicate'; resource: ResourceRecord }
  | { status: 'quarantined'; resource: ResourceRecord; reason: string };

export type CloseOutcome =
  | { status: 'closed'; receipt: CloseReceipt }
  | { status: 'quarantined'; resource: ResourceRecord; leftovers: CloseReceipt['leftovers'] };

export class ResourceManager {
  private readonly store: InteractionStore;
  private readonly provider: Provider;
  private readonly newId: () => string;

  constructor(deps: ResourceManagerDeps) {
    this.store = deps.store;
    this.provider = deps.provider;
    this.newId = deps.newId ?? newEntityId;
  }

  /**
   * Idempotent by resourceId: a second call for the same id returns the
   * existing record without touching the provider.
   */
  async provision(input: {
    resourceId?: string;
    scope: InteractionScope;
    ownerSubjectId: string;
    spec: TrustedResourceSpec;
    exclusivityKey: string | null;
  }): Promise<ProvisionResult> {
    // The trusted spec carries the resource identity; an explicit override
    // exists for callers that pre-allocate ids.
    const resourceId = input.resourceId ?? input.spec.resourceId;
    const opened = await this.store.openResource({
      resourceId,
      scope: input.scope,
      ownerSubjectId: input.ownerSubjectId,
      nodeId: input.spec.nodeId,
      kind: input.spec.kind,
      exclusivityKey: input.exclusivityKey,
      launchSpec: input.spec,
      now: new Date()
    });
    if (opened.outcome === 'duplicate') return { status: 'duplicate', resource: opened.resource };
    let resource = opened.resource;
    await this.store.appendResourceEvent(
      resource.id,
      {
        type: 'resource.requested',
        payload: { providerId: input.spec.providerId, launchMode: input.spec.launchMode }
      },
      new Date()
    );

    // requested → provisioning (commit the launch intent before doing work)
    const provisioning = await this.store.transitionResource(
      resource.id,
      resource.version,
      { status: 'provisioning' },
      new Date()
    );
    if (!provisioning) return this.failQuarantine(resource.id, null, 'cas-lost-requested');
    resource = provisioning;

    const started = await this.store.startActivation({
      activationId: this.newId(),
      resourceId: resource.id,
      now: new Date()
    });
    if (started.outcome === 'refused')
      return this.failQuarantine(resource.id, null, `activation-refused:${started.reason}`);
    const activation = started.activation;

    try {
      await this.provider.open(
        input.spec,
        new AbortController().signal,
        activationBinding(resource, activation)
      );
    } catch (error) {
      return this.failQuarantine(
        resource.id,
        activation.id,
        `provider-open-failed:${providerFailureReason(error)}`
      );
    }

    await this.store.updateActivationStatus(activation.id, 'ready', new Date());
    const ready = await this.store.transitionResource(
      resource.id,
      resource.version,
      { status: 'ready' },
      new Date()
    );
    if (!ready) return this.failQuarantine(resource.id, activation.id, 'cas-lost-provisioning');
    await this.store.appendResourceEvent(
      resource.id,
      {
        type: 'resource.ready',
        payload: { activationId: activation.id, generation: Number(activation.generation) }
      },
      new Date()
    );
    return {
      status: 'ready',
      resource: ready,
      activation,
      binding: activationBinding(ready, activation)
    };
  }

  /**
   * Close: drain first, tombstone the resource, revoke any live lease, then
   * ask the provider to clean up. Cleanup failure = quarantined + leftovers,
   * never `closed` (A20: no leftover control port may be reported as freed).
   */
  async close(input: {
    resourceId: string;
    reason: CloseReceipt['reason'];
  }): Promise<CloseOutcome> {
    const resource = await this.store.getResource(input.resourceId);
    if (!resource) throw new Error(`close：未知资源 ${input.resourceId}。`);
    // An unavailable host may still own an activation (for example after a
    // restart). Let its provider confirm cleanup through the normal close
    // path; unavailable alone is neither proof of cleanup nor a reason to
    // make the owner's stop permanently impossible.
    const unavailableActivation =
      resource.status === 'unavailable' && (await this.store.currentActivation(resource.id));
    if (
      !leaseGrantableResource(resource.status) &&
      resource.status !== 'draining' &&
      !unavailableActivation
    )
      return {
        status: 'quarantined',
        resource,
        leftovers: [{ kind: 'other', ref: resource.id, note: `already ${resource.status}` }]
      };

    // High-priority stop channel first: the tombstone blocks queued
    // input of every lease that predates it, whatever happens next.
    await this.store.writeTombstone({
      tombstoneId: this.newId(),
      resourceId: resource.id,
      reason: `close:${input.reason}`,
      now: new Date()
    });
    const active = (await this.store.listActiveLeases()).find(
      (lease) => lease.resourceId === resource.id
    );
    if (active)
      await this.store.revokeLease({ leaseId: active.id, reason: 'close', now: new Date() });

    const current = await this.store.getResource(resource.id);
    if (current)
      await this.store.transitionResource(
        current.id,
        current.version,
        { status: 'draining' },
        new Date()
      );
    const activation = await this.store.currentActivation(resource.id);
    // Every accepted close owns a current activation — losing it mid-close
    // is an invariant breach.
    if (!activation) throw new Error('close：没有处于可关闭状态的当前激活。');
    await this.store.updateActivationStatus(activation.id, 'draining', new Date());

    let receipt: CloseReceipt;
    try {
      receipt = await this.provider.close(
        activationBinding(current ?? resource, activation),
        input.reason
      );
    } catch (error) {
      const quarantined = await this.failQuarantine(
        resource.id,
        activation?.id ?? null,
        `provider-close-failed:${providerFailureReason(error)}`
      );
      return {
        status: 'quarantined',
        resource: quarantined.resource,
        leftovers: [{ kind: 'other', ref: resource.id, note: 'provider.close threw' }]
      };
    }

    if (activation) await this.store.updateActivationStatus(activation.id, 'closed', new Date());
    if (!receipt.cleanedUp) {
      const quarantined = await this.failQuarantine(
        resource.id,
        activation?.id ?? null,
        `cleanup-leftovers:${receipt.leftovers.map((leftover) => leftover.ref).join(',')}`
      );
      await this.store.appendResourceEvent(
        resource.id,
        { type: 'resource.quarantined', payload: { leftovers: receipt.leftovers } },
        new Date()
      );
      return {
        status: 'quarantined',
        resource: quarantined.resource,
        leftovers: receipt.leftovers
      };
    }
    const beforeClosed = await this.store.getResource(resource.id);
    if (beforeClosed)
      await this.store.transitionResource(
        beforeClosed.id,
        beforeClosed.version,
        { status: 'closed' },
        new Date()
      );
    await this.store.appendResourceEvent(
      resource.id,
      { type: 'resource.closed', payload: { reason: input.reason } },
      new Date()
    );
    return { status: 'closed', receipt };
  }

  /**
   * Recovery callback: the old desktop-class instance is confirmed quiescent,
   * so the surface may be re-granted. Callers must only invoke this
   * with node/journal evidence — never a timer guess.
   */
  async confirmQuiescent(resourceId: string): Promise<ResourceRecord | null> {
    const resource = await this.store.getResource(resourceId);
    if (!resource) return null;
    return this.store.transitionResource(
      resourceId,
      resource.version,
      { quiescentPending: false },
      new Date()
    );
  }

  private async failQuarantine(
    resourceId: string,
    activationId: string | null,
    reason: string
  ): Promise<ProvisionResult> {
    const resource = await this.store.getResource(resourceId);
    if (!resource) throw new Error(`quarantine：未知资源 ${resourceId}。`);
    if (activationId) await this.store.updateActivationStatus(activationId, 'failed', new Date());
    const quarantined =
      (await this.store.transitionResource(
        resourceId,
        resource.version,
        { status: 'quarantined', statusReason: reason },
        new Date()
      )) ?? resource;
    await this.store.appendResourceEvent(
      resourceId,
      { type: 'resource.quarantined', payload: { reason } },
      new Date()
    );
    return { status: 'quarantined', resource: quarantined, reason };
  }
}
