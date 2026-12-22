/**
 * Computer-use service (WP08 minimal vertical) — composes the WP03
 * resource/lease/operation runtime, the WP04 four-boundary authority and a
 * computer driver provider (cua) into the surface the fixed tool whitelist
 * exposes. Same discipline as the browser family: authority facts from the
 * ledger-backed source, facts re-checked at dequeue and publish, actions
 * through the operation ledger, media through the owner-scoped attachment
 * port. Form-factor independent by construction.
 *
 * Minimal-slice scope (honest boundaries, recorded 2026-10-16):
 * - No attach/enterprise overlay: every computer resource is an isolated
 *   launch (or a desktop-scope observation resource). Enterprise device
 *   eligibility dispatch (WP12 第十片) consumes this provider at the dispatch
 *   boundary in a later slice.
 * - No wait/read/tabs/files/upload surfaces — those are browser-family
 *   driver surfaces; the cua driver's equivalents arrive with their slices.
 * - No pre-run A24 gate yet (browser has one at pre-run.ts); the open path
 *   still refuses capability/permission failures before any resource row.
 */

import { newEntityId } from '@keeco/ids';
import {
  actionReceiptSchema,
  interactionError,
  semanticActionSchema,
  type ActionReceipt,
  type Observation,
  type ProviderCapabilities,
  type ResourceBinding
} from '@keeco/interaction-contracts';
import {
  InteractionAuthority,
  LeaseManager,
  OperationController,
  ResourceManager,
  observeRequestSchema,
  type InteractionStore,
  type InteractionScope,
  type Provider,
  type ResourceStatus,
  type TrustedExecutionEnvelope,
  type TrustedResourceSpec
} from '@keeco/interaction-runtime';

export interface ComputerUseServiceDeps {
  readonly store: InteractionStore;
  /** Plain Provider — the runtime managers are form-factor independent. */
  readonly provider: Provider;
  readonly authority: InteractionAuthority;
  readonly node: { nodeId: string; authorityDomain: string };
  readonly leaseTtlMs?: number;
  /** Host-registered device target; desktop isolated launch remains the default. */
  readonly attachEndpointRef?: string;
  /**
   * WP12 step 5 capacity accounting, shared vocabulary with the browser
   * family: at most `maxLive` computer resources on this node may sit in a
   * provider-occupying status at once (a leaked app must block new work).
   */
  readonly capacity?: { maxLive: number };
}

export type OpenResult =
  | {
      opened: true;
      resourceId: string;
      binding: ResourceBinding;
      capabilities: ProviderCapabilities;
      observation: Observation;
    }
  | { opened: false; error: { code: string; message: string; recovery: string } };

export interface RunContext {
  /** Authority facts resolved by the WP04 source at the call boundary. */
  readonly runId: string;
  readonly subjectId: string;
  readonly policyRevision: string;
  readonly grantRef: string;
}

/** Honest rejection for a caller payload that failed schema validation. */
function invalidRequest(
  what: string,
  failure: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }
): { error: { code: string; message: string; recovery: string } } {
  const issue = failure.issues[0];
  const detail =
    issue === undefined
      ? 'request shape rejected'
      : (issue.path.length > 0 ? `${String(issue.path[0])}: ` : '') + issue.message;
  return {
    error: {
      code: 'invalid_request',
      message: `${what}: ${detail.slice(0, 160)}`,
      recovery: 'reconfigure'
    }
  };
}

/**
 * Capacity accounting (WP12 step 5, same vocabulary as the browser family):
 * every status here may still hold a real driver session/app process.
 * Counting quarantined rows against capacity is deliberate — a leaked app
 * must block new work until an operator or the recovery sweep clears it.
 */
export const CAPACITY_OCCUPYING_STATUSES: readonly ResourceStatus[] = [
  'provisioning',
  'ready',
  'active',
  'draining',
  'quarantined'
];

export class ComputerUseService {
  private readonly resources: ResourceManager;
  private readonly leases: LeaseManager;
  private readonly operations: OperationController;
  private readonly leaseTtlMs: number;

  constructor(private readonly deps: ComputerUseServiceDeps) {
    this.resources = new ResourceManager({ store: deps.store, provider: deps.provider });
    this.leases = new LeaseManager({ store: deps.store });
    this.operations = new OperationController({ store: deps.store, provider: deps.provider });
    this.leaseTtlMs = deps.leaseTtlMs ?? 300_000;
  }

  /**
   * computer.open — provision a computer resource: an isolated native app
   * instance (appRef names a bundle id or app name, resolved by the driver's
   * own launch surface — never a raw path), or with no appRef a desktop-scope
   * observation resource (whole display, image-only). Take the agent lease
   * and return the first observation. Authority admits the launch at the
   * call boundary like any action; capacity refuses before any row exists.
   */
  async open(input: {
    scope: InteractionScope;
    context: RunContext;
    appRef?: string;
    modes?: ReadonlyArray<'ax' | 'image'>;
  }): Promise<OpenResult> {
    const capabilities = await this.deps.provider.describe();
    if (!capabilities.available)
      return {
        opened: false,
        error: {
          code: 'capability_unavailable',
          message: capabilities.availabilityReason ?? 'provider unavailable',
          recovery: 'reconfigure'
        }
      };
    if (this.deps.capacity) {
      const live = await this.deps.store.countResourcesByNode(
        this.deps.node.nodeId,
        CAPACITY_OCCUPYING_STATUSES
      );
      if (live >= this.deps.capacity.maxLive)
        return {
          opened: false,
          error: {
            code: 'capacity_exceeded',
            message: `this node's live interaction resources are at capacity (${live}/${this.deps.capacity.maxLive}); stop one resource and retry`,
            recovery: 'retry'
          }
        };
    }
    const admitted = await this.deps.authority.admit({
      runId: input.context.runId,
      provider: capabilities,
      actionKind: 'activate'
    });
    if ('refused' in admitted) return { opened: false, error: admitted.refused.error };

    const spec: TrustedResourceSpec = {
      resourceId: newEntityId(),
      kind: 'computer',
      providerId: capabilities.providerId,
      providerVersion: capabilities.providerVersion,
      nodeId: this.deps.node.nodeId,
      launchMode: this.deps.attachEndpointRef ? 'attach' : 'isolated',
      ...(this.deps.attachEndpointRef ? { attachEndpointRef: this.deps.attachEndpointRef } : {}),
      ...(input.appRef === undefined ? {} : { appRef: input.appRef })
    };
    const provisioned = await this.resources.provision({
      scope: input.scope,
      ownerSubjectId: admitted.dispatch.subjectId,
      spec,
      exclusivityKey: null
    });
    if (provisioned.status !== 'ready')
      return {
        opened: false,
        error: {
          code: 'resource_busy',
          message: `provision ${provisioned.status}: ${'reason' in provisioned ? provisioned.reason : ''}`,
          recovery: 'retry'
        }
      };

    const lease = await this.leases.acquire({
      resourceId: spec.resourceId,
      holder: { kind: 'run', runId: input.context.runId },
      ttlMs: this.leaseTtlMs
    });
    if ('refused' in lease)
      return {
        opened: false,
        error: {
          code: 'resource_busy',
          message: `lease refused: ${lease.refused}`,
          recovery: 'retry'
        }
      };

    // First observation: an app resource defaults to both modalities (the
    // driver's own grounding rule: cross-check tree and pixels); a desktop
    // resource is image-only (its ax overview carries no actionable tokens).
    const modes =
      input.modes ??
      (input.appRef === undefined ? (['image'] as const) : (['ax', 'image'] as const));
    const observation = await this.observe({
      context: input.context,
      resourceId: spec.resourceId,
      request: { modes: [...modes] }
    });
    if ('error' in observation) {
      await this.closeResource(spec.resourceId);
      return { opened: false, error: observation.error };
    }
    return {
      opened: true,
      resourceId: spec.resourceId,
      binding: provisioned.binding,
      capabilities,
      observation: observation.observation
    };
  }

  /** computer.observe — authority-admitted observation through the driver. */
  async observe(input: {
    context: RunContext;
    resourceId: string;
    request: unknown;
  }): Promise<
    { observation: Observation } | { error: { code: string; message: string; recovery: string } }
  > {
    const parsed = observeRequestSchema.safeParse(input.request ?? { modes: ['image'] });
    if (!parsed.success) return invalidRequest('invalid observe request', parsed.error);
    const claimed = await this.requireLease(input.resourceId);
    if ('error' in claimed) return { error: claimed.error };
    const capabilities = await this.deps.provider.describe();
    if (!capabilities.available)
      return {
        error: {
          code: 'capability_unavailable',
          message: capabilities.availabilityReason ?? 'provider unavailable',
          recovery: 'reconfigure'
        }
      };
    const admitted = await this.deps.authority.admit({
      runId: input.context.runId,
      provider: capabilities,
      actionKind: 'activate'
    });
    if ('refused' in admitted) return { error: admitted.refused.error };
    const guard = await this.resourceUseGuard({
      subjectId: admitted.dispatch.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in guard) return { error: guard.refused };
    const binding = claimed.binding;
    try {
      const observation = await this.deps.provider.observe(
        binding,
        parsed.data,
        this.envelope(
          { ...input.context, ...admitted.dispatch },
          binding,
          claimed.leaseId,
          claimed.fence
        ),
        new AbortController().signal
      );
      const publish = await this.deps.authority.recheck({
        runId: input.context.runId,
        stage: 'publish',
        epoch: admitted.snapshot.epoch,
        actionKind: 'activate',
        provider: capabilities
      });
      if (publish.outcome !== 'valid') return { error: publish.error };
      const finalGuard = await this.resourceUseGuard({
        subjectId: publish.snapshot.facts.subjectId,
        resourceId: input.resourceId
      });
      if ('refused' in finalGuard) return { error: finalGuard.refused };
      return { observation };
    } catch (error) {
      return { error: driverError(error) };
    }
  }

  /**
   * computer.act — through the operation ledger: submit (dedupe key), dequeue
   * recheck, provider act, settle, publish recheck. A publish-boundary
   * revocation settles the receipt but withholds the result from the caller.
   */
  async act(input: {
    context: RunContext;
    resourceId: string;
    invocationId: string;
    action: unknown;
  }): Promise<
    | { receipt: ActionReceipt; observationId?: string; withheld?: true }
    | { error: { code: string; message: string; recovery: string } }
  > {
    const parsedAction = semanticActionSchema.safeParse(input.action);
    if (!parsedAction.success) return invalidRequest('invalid action', parsedAction.error);
    const claimed = await this.requireLease(input.resourceId, { input: true });
    if ('error' in claimed) return { error: claimed.error };
    const capabilities = await this.deps.provider.describe();
    if (!capabilities.available)
      return {
        error: {
          code: 'capability_unavailable',
          message: capabilities.availabilityReason ?? 'provider unavailable',
          recovery: 'reconfigure'
        }
      };
    const admitted = await this.deps.authority.admit({
      runId: input.context.runId,
      provider: capabilities,
      actionKind: parsedAction.data.kind
    });
    if ('refused' in admitted) return { error: admitted.refused.error };

    const guard = await this.resourceUseGuard({
      subjectId: admitted.dispatch.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in guard) return { error: guard.refused };
    const submitted = await this.operations.submit({
      authorityDomain: this.deps.node.authorityDomain,
      nodeId: this.deps.node.nodeId,
      invocationId: input.invocationId,
      runId: input.context.runId,
      resourceId: input.resourceId,
      leaseId: claimed.leaseId,
      action: parsedAction.data,
      deadlineMs: 60_000
    });
    if (submitted.outcome === 'refused')
      return { error: { code: 'resource_busy', message: submitted.reason, recovery: 'retry' } };

    if (submitted.outcome === 'digest-conflict')
      return {
        error: {
          code: 'operation_unknown',
          message: 'Invocation identity is bound to different arguments',
          recovery: 'reobserve'
        }
      };
    if (submitted.outcome === 'duplicate' && submitted.operation.state !== 'accepted') {
      const receipt = actionReceiptSchema.safeParse(submitted.operation.receipt);
      if (submitted.operation.state === 'settled' && receipt.success)
        return { receipt: receipt.data };
      return {
        error: {
          code: 'operation_unknown',
          message: 'An earlier dispatch may have executed; it will not be replayed',
          recovery: 'reobserve'
        }
      };
    }

    const dequeue = await this.deps.authority.recheck({
      runId: input.context.runId,
      stage: 'dequeue',
      epoch: admitted.snapshot.epoch,
      actionKind: parsedAction.data.kind,
      provider: capabilities
    });
    if (dequeue.outcome !== 'valid') return { error: dequeue.error };
    const dequeueGuard = await this.resourceUseGuard({
      subjectId: dequeue.snapshot.facts.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in dequeueGuard) return { error: dequeueGuard.refused };

    const dispatched = await this.operations.dispatchOne(input.resourceId, {
      workerId: `computer:${this.deps.node.nodeId}`,
      context: {
        subjectId: dequeue.snapshot.facts.subjectId,
        policyRevision: dequeue.snapshot.facts.policyRevision,
        grantRef: dequeue.snapshot.facts.grantRef
      },
      action: { action: parsedAction.data }
    });
    if (dispatched.outcome === 'stalled')
      return { error: { code: 'resource_busy', message: dispatched.reason, recovery: 'retry' } };
    if (dispatched.outcome === 'digest-mismatch')
      return {
        error: {
          code: 'result_too_large',
          message: 'digest mismatch; same key different args',
          recovery: 'reconfigure'
        }
      };
    if (dispatched.outcome === 'empty' || dispatched.outcome === 'halted')
      return {
        error: {
          code: 'resource_busy',
          message: 'queue did not serve the operation',
          recovery: 'retry'
        }
      };

    const publish = await this.deps.authority.recheck({
      runId: input.context.runId,
      stage: 'publish',
      epoch: dequeue.snapshot.epoch,
      actionKind: parsedAction.data.kind,
      provider: capabilities
    });
    // The ledger stores the receipt opaquely — parse it back before claiming it.
    const parsedReceipt = actionReceiptSchema.safeParse(dispatched.operation.receipt);
    if (!parsedReceipt.success)
      return {
        error: {
          code: 'operation_unknown',
          message: 'settled receipt did not survive the ledger round-trip',
          recovery: 'reobserve'
        }
      };
    if (publish.outcome === 'withheld') return { receipt: parsedReceipt.data, withheld: true };
    if (publish.outcome === 'refused') return { error: publish.error };
    return { receipt: parsedReceipt.data };
  }

  /** computer.close / control stop — tombstone first, then provider cleanup. */
  async stop(input: { resourceId: string; reason: string; context?: RunContext }) {
    if (input.context) {
      const admitted = await this.deps.authority.admit({
        runId: input.context.runId,
        provider: await this.deps.provider.describe(),
        actionKind: 'activate'
      });
      if ('refused' in admitted) return { error: admitted.refused.error };
      const guard = await this.resourceUseGuard({
        resourceId: input.resourceId,
        subjectId: admitted.dispatch.subjectId
      });
      if ('refused' in guard) return { error: guard.refused };
    }
    // A07 policy (same decision as the browser family): while a human
    // controller holds the resource, the agent's close queues instead of
    // pulling the app from under active human work.
    const active = (await this.deps.store.listActiveLeases()).find(
      (lease) => lease.resourceId === input.resourceId && lease.status === 'active'
    );
    if (active && active.holder.kind === 'controller')
      return {
        error: {
          code: 'resource_busy',
          message: 'a human controller holds this resource; close resumes after handback',
          recovery: 'retry'
        }
      };
    const stop = await this.operations.stop(input.resourceId, input.reason);
    const close = await this.closeResource(input.resourceId);
    return { stop, close };
  }

  /** Authoritative owner boundary shared by model, human input and viewing. */
  async resourceUseGuard(input: {
    subjectId: string;
    resourceId: string;
  }): Promise<
    { allowed: true } | { refused: { code: string; message: string; recovery: string } }
  > {
    const resource = await this.deps.store.getResource(input.resourceId);
    if (
      !resource ||
      resource.ownerSubjectId !== input.subjectId ||
      !['ready', 'active'].includes(resource.status) ||
      resource.launchSpec.kind !== 'computer' ||
      resource.launchSpec.attachTenantId ||
      resource.launchSpec.executionNodeId
    ) {
      return {
        refused: {
          code: 'authorization_revoked',
          message: 'Native resource ownership or availability is no longer valid',
          recovery: 'stop'
        }
      };
    }
    return { allowed: true };
  }

  private async closeResource(
    resourceId: string
  ): Promise<{ closed: boolean; leftovers: unknown[] }> {
    const outcome = await this.resources.close({ resourceId, reason: 'user_stop' });
    return {
      closed: outcome.status === 'closed',
      leftovers: outcome.status === 'closed' ? outcome.receipt.leftovers : outcome.leftovers
    };
  }

  private async requireLease(
    resourceId: string,
    options?: { readonly input?: boolean }
  ): Promise<
    | { binding: ResourceBinding; leaseId: string; fence: number }
    | { error: { code: string; message: string; recovery: string } }
  > {
    const resource = await this.deps.store.getResource(resourceId);
    if (!resource)
      return {
        error: { code: 'target_changed', message: 'unknown resource', recovery: 'reobserve' }
      };
    const active = (await this.deps.store.listActiveLeases()).find(
      (lease) =>
        lease.resourceId === resourceId &&
        lease.status === 'active' &&
        lease.mode !== 'paused' &&
        Date.parse(lease.deadlineAt) > Date.now() &&
        Number(lease.fence) === Number(resource.fence)
    );
    if (!active)
      return {
        error: {
          code: 'resource_busy',
          message: 'no active lease on the resource',
          recovery: 'retry'
        }
      };
    // A07 no-interleaving: agent INPUT-like calls queue while a human
    // controller holds the resource; observe stays available (both sides
    // need eyes, it never touches the surface).
    if (options?.input === true && active.holder.kind === 'controller')
      return {
        error: {
          code: 'resource_busy',
          message: 'a human controller holds this resource; agent input resumes after handback',
          recovery: 'retry'
        }
      };
    const activation = await this.deps.store.currentActivation(resourceId);
    if (!activation)
      return {
        error: { code: 'target_changed', message: 'no current activation', recovery: 'reobserve' }
      };
    return {
      binding: {
        resourceId,
        activationId: activation.id,
        generation: Number(activation.generation),
        nodeId: resource.nodeId,
        providerId: resource.launchSpec.providerId,
        providerVersion: resource.launchSpec.providerVersion
      },
      leaseId: active.id,
      fence: Number(active.fence)
    };
  }

  /** §8 envelope for the non-queued tool paths (observe). */
  private envelope(
    context: RunContext,
    binding: ResourceBinding,
    leaseId: string,
    fence: number
  ): TrustedExecutionEnvelope {
    return {
      invocationId: newEntityId(),
      operationId: newEntityId(),
      subjectId: context.subjectId,
      runId: context.runId,
      binding,
      leaseId,
      fence,
      argsDigest: '0'.repeat(64),
      policyRevision: context.policyRevision,
      deadline: new Date(Date.now() + 60_000).toISOString(),
      grantRef: context.grantRef
    };
  }
}

function driverError(error: unknown): { code: string; message: string; recovery: string } {
  if (error !== null && typeof error === 'object' && 'code' in error && 'recovery' in error) {
    const interaction = error as { code: string; message: string; recovery: string };
    if (typeof interaction.code === 'string' && typeof interaction.recovery === 'string')
      return {
        code: interaction.code,
        message: String(interaction.message ?? 'driver error').slice(0, 200),
        recovery: interaction.recovery
      };
  }
  const text = error instanceof Error ? error.message : String(error);
  const interaction = interactionError('target_changed', text.slice(0, 200), false);
  return { code: interaction.code, message: interaction.message, recovery: interaction.recovery };
}
