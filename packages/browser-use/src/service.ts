/**
 * Browser-use service — composes the WP03 resource/lease/operation
 * runtime, the WP04 four-boundary authority and a browser driver provider
 * into the surface the fixed tool whitelist exposes. Every tool path runs
 * the same discipline: authority facts from the ledger-backed source, facts
 * re-checked at dequeue and publish, actions through the operation ledger,
 * media through the owner-scoped attachment port.
 *
 * This service is form-factor independent by construction:
 * it never sees a client kind, only grants and run context.
 */

import { newEntityId } from '@keeco/ids';
import {
  actionReceiptSchema,
  interactionError,
  semanticActionSchema,
  waitRequestSchema,
  type ActionReceipt,
  type Observation,
  type ProviderCapabilities,
  type ResourceBinding,
  type WaitRequest
} from '@keeco/interaction-contracts';
import {
  InteractionAuthority,
  LeaseManager,
  OperationController,
  ResourceManager,
  observeRequestSchema,
  type BrowserDriverProvider,
  type InteractionStore,
  type InteractionScope,
  type ProvisionResult,
  type ResourceStatus,
  type TrustedExecutionEnvelope,
  type TrustedResourceSpec
} from '@keeco/interaction-runtime';

export interface BrowserUseServiceDeps {
  readonly store: InteractionStore;
  readonly provider: BrowserDriverProvider;
  /**
   * WP11 remote-provider routing: resolve the provider an alias names (the
   * ProviderRouter the plugin composes). Omitted = deps.provider is the only
   * provider (single-driver composition, unchanged behavior).
   */
  readonly resolveProvider?: (alias: string | undefined) => BrowserDriverProvider | null;
  readonly authority: InteractionAuthority;
  readonly node: { nodeId: string; authorityDomain: string };
  readonly leaseTtlMs?: number;
  /**
   * WP12 step 1 enterprise overlay: resolves attach refs the caller's
   * account may use through LIVE team/organization memberships. Compose
   * wires the DB-backed source; omitted (or a miss) falls back to the host
   * config registry exactly as before — personal behavior never changes.
   */
  readonly enterpriseAttach?: EnterpriseAttachResolver;
  /**
   * WP12 step 2 device-eligibility overlay: the LIVE node-id entitlement set
   * of an account — its own live paired nodes ∪ active enterprise devices
   * across its live memberships. Every remote-node boundary (open, observe,
   * tabs/read, act pre-submit/dequeue/publish) re-asks live, so an
   * enterprise exit, a revoked device row, a revoked node credential or a
   * cross-enterprise grant change reaches in-flight and recovered work with
   * no frozen binding to outlive it. Omitted in compositions that
   * never serve remote nodes; a REMOTE resource under an omitted resolver
   * fails closed exactly like a sealed attach endpoint without its registry.
   */
  readonly remoteNodeEntitlement?: RemoteNodeEntitlementResolver;
  /**
   * Alias → owning node id of a REGISTERED remote provider (null = local or
   * unknown). The open boundary needs the target node before any driver
   * session exists; the composition passes the router's lookup here.
   */
  readonly remoteNodeOf?: (alias: string) => string | null;
  /**
   * WP12 step 5 capacity limit: at most `maxLive` resources on this node may
   * sit in a provider-occupying status at once. Both launch and attach count
   * (each holds a real driver session); omitted = unlimited (the pre-step-5
   * behavior, e.g. single-resource test setups).
   */
  readonly capacity?: { maxLive: number };
}

/**
 * An enterprise endpoint as the service consumes it: the connection URL plus
 * the registry row's authoritative identity (entity id + owning tenant). The
 * identity pair is what every later use-boundary recheck quotes — the URL
 * alone can never prove which registered entity a binding belongs to.
 */
export interface EnterpriseAttachEndpoint {
  readonly ref: string;
  readonly url: string;
  readonly endpointId: string;
  readonly tenantId: string;
}

/**
 * Narrow resolution port the service consumes at the open boundary. Exactly
 * one active match resolves; zero means "not an enterprise ref of this
 * account" (config fallback); more than one is an honest ambiguity — the
 * model quotes a bare ref, so two enterprises registering the same ref must
 * be renamed by an admin, never silently picked between.
 *
 * `recheck` is the use-boundary half (AGENTS.md 企业策略跟随具体资源及操作):
 * given the sealed (endpointId, tenantId) of an ALREADY-OPEN resource it
 * answers whether that exact registry row is still active AND the account
 * still holds live membership. A revoked row — or a same-ref re-registered
 * row, which is a new entity with a new id — answers false, so an old
 * binding never falls back to a personal/config ref of the same name and
 * never auto-revives.
 */
export interface EnterpriseAttachResolver {
  resolve(input: {
    subjectId: string;
    ref: string;
  }): Promise<{ endpoint: EnterpriseAttachEndpoint | null; ambiguous: boolean }>;
  recheck(input: { subjectId: string; endpointId: string; tenantId: string }): Promise<boolean>;
}

/**
 * Narrow eligibility port for remote-node dispatch (WP12 step 2, design §13
 * A23 设备): one method answering the account's LIVE entitled node ids. The
 * composition joins existing authorities — the pairing registry (own nodes,
 * credential liveness) and the enterprise device registry over live
 * memberships — so this port adds no second permission database. Union
 * semantics by design: the same node granted by two tenants (or owned AND
 * dispatched) is simply entitled; nothing here is ambiguous because node
 * identity is not a per-enterprise alias.
 */
export interface RemoteNodeEntitlementResolver {
  entitledNodeIds(subjectId: string): Promise<readonly string[]>;
}

export type OpenResult =
  | {
      opened: true;
      resourceId: string;
      binding: ResourceBinding;
      capabilities: ProviderCapabilities;
      navigation: { url: string; revision: number } | null;
      observation: Observation;
      closed?: true;
    }
  | {
      opened: false;
      dispatchRefused?: true;
      error: { code: string; message: string; recovery: string };
    };

export interface RunContext {
  /** Authority facts resolved by the WP04 source at the call boundary. */
  readonly runId: string;
  readonly subjectId: string;
  readonly policyRevision: string;
  readonly grantRef: string;
}

/**
 * Honest rejection for a caller payload that failed schema validation. The
 * 2026-10-15 real-model run showed why the code must be exact: a set_text
 * shape error surfaced as `result_too_large` and the model spent four calls
 * reformatting against size advice it could never satisfy. The message quotes
 * the first Zod issue (bounded, secret-free) so one resubmission can fix it.
 */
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
 * WP12 step 5 capacity accounting: every status here may still hold a real
 * driver session — provisioning is mid-open, quarantined means cleanup FAILED
 * (the browser may literally still be running), draining closes but has not
 * finished. Only closed/unavailable rows are proven off the node. Counting
 * quarantined rows against capacity is deliberate: a leaked session must
 * block new work until an operator or the recovery sweep clears it, not let
 * failures buy more capacity.
 */
export const CAPACITY_OCCUPYING_STATUSES: readonly ResourceStatus[] = [
  'provisioning',
  'ready',
  'active',
  'draining',
  'quarantined'
];

/** A page nobody used for this long may give its place to a new one. */
const IDLE_PAGE_MS = 30 * 60_000;

export class BrowserUseService {
  private readonly resources: ResourceManager;
  private readonly leases: LeaseManager;
  private readonly operations: OperationController;
  private readonly leaseTtlMs: number;
  private provisioning = 0;
  private activeLookups = 0;
  private capacityChanged = new AbortController();

  private notifyCapacityChange() {
    const previous = this.capacityChanged;
    this.capacityChanged = new AbortController();
    previous.abort();
  }

  constructor(private readonly deps: BrowserUseServiceDeps) {
    this.resources = new ResourceManager({ store: deps.store, provider: deps.provider });
    this.leases = new LeaseManager({ store: deps.store });
    this.operations = new OperationController({
      store: deps.store,
      provider: deps.provider
    });
    this.leaseTtlMs = deps.leaseTtlMs ?? 300_000;
  }

  /** Capabilities of the provider owning one alias (default when unrouted). */
  private async capabilitiesOf(alias: string | undefined): Promise<ProviderCapabilities> {
    const provider = this.deps.resolveProvider?.(alias) ?? null;
    return await (provider ?? this.deps.provider).describe();
  }

  /**
   * browser.open — provision a browser resource (isolated launch, or attach
   * to a host-registered endpoint when `attachRef` names one), take the agent
   * lease, optionally navigate, and return the first observation. Authority
   * admits the launch at the call boundary like any action. Attach refs are
   * validated BEFORE provisioning (the live enterprise overlay first, then
   * the host config registry) so a config or membership mistake never leaves
   * a quarantined resource row.
   */
  async open(input: {
    scope: InteractionScope;
    context: RunContext;
    url?: string;
    temporary?: boolean;
    signal?: AbortSignal;
    attachRef?: string;
    devServices?: ReadonlyArray<{ host: string; port: number; label: string }>;
    /**
     * WP11: the provider alias to open on — the local driver when omitted, a
     * pairing-scoped remote-node alias when named. The router owns alias
     * validity; an unregistered alias refuses before anything is provisioned.
     */
    providerId?: string;
  }): Promise<OpenResult> {
    if (
      input.temporary &&
      (!input.url || input.attachRef !== undefined || input.providerId !== undefined)
    )
      return {
        opened: false,
        dispatchRefused: true,
        error: {
          code: 'invalid_request',
          message: 'Temporary pages require a public URL and the isolated local browser.',
          recovery: 'reconfigure'
        }
      };
    const opener =
      input.providerId === undefined
        ? this.deps.provider
        : (this.deps.resolveProvider?.(input.providerId) ?? null);
    if (opener === null)
      return {
        opened: false,
        dispatchRefused: true,
        error: {
          code: 'capability_unavailable',
          message: `provider alias not registered on this host: ${input.providerId}`,
          recovery: 'reconfigure'
        }
      };
    const capabilities = await opener.describe();
    if (!capabilities.available)
      return {
        opened: false,
        dispatchRefused: true,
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
    if ('refused' in admitted)
      return { opened: false, dispatchRefused: true, error: admitted.refused.error };
    if (admitted.dispatch.subjectId !== input.context.subjectId)
      return {
        opened: false,
        dispatchRefused: true,
        error: {
          code: 'authorization_revoked',
          message: 'Run account does not match the caller identity',
          recovery: 'stop'
        }
      };
    // WP12 step 2 open boundary: a REMOTE alias may only launch while the
    // account is entitled to its node — checked before authority admission,
    // the resource row, or any Chromium the node would start (provision is a
    // real side effect). Local aliases resolve to no node and skip; the
    // entitlement set is LIVE, so enterprise exit, device revocation or a
    // revoked node credential refuses new opens the same way it stops
    // in-flight uses.
    const executionNodeId = this.deps.remoteNodeOf?.(capabilities.providerId) ?? null;
    const openGuard = await this.remoteNodeUseGuard({
      subjectId: input.context.subjectId,
      alias: capabilities.providerId
    });
    if ('refused' in openGuard)
      return { opened: false, dispatchRefused: true, error: openGuard.refused };
    // WP12 step 1: an enterprise-resolved attach carries the server-looked-up
    // URL in the spec (the provider connects to it directly); config refs
    // leave it absent and resolve as before.
    let attachUrl: string | undefined;
    let attachEndpointId: string | undefined;
    let attachTenantId: string | undefined;
    if (input.attachRef !== undefined) {
      // The enterprise overlay resolves first, LIVE — membership at this open
      // is the entitlement. A miss falls through to the host config
      // registry, so personal/config behavior is byte-identical.
      let enterpriseEndpoint: EnterpriseAttachEndpoint | null = null;
      if (this.deps.enterpriseAttach) {
        const resolved = await this.deps.enterpriseAttach.resolve({
          subjectId: input.context.subjectId,
          ref: input.attachRef
        });
        if (resolved.ambiguous)
          return {
            opened: false,
            dispatchRefused: true,
            error: {
              code: 'capability_unavailable',
              message: `attach endpoint ref is registered by more than one of your enterprises: ${input.attachRef}; an enterprise admin must rename one`,
              recovery: 'reconfigure'
            }
          };
        enterpriseEndpoint = resolved.endpoint;
      }
      if (!enterpriseEndpoint) {
        const registered = this.deps.provider.registeredAttachRefs();
        if (!registered.includes(input.attachRef))
          return {
            opened: false,
            dispatchRefused: true,
            error: {
              code: 'capability_unavailable',
              message: `attach endpoint ref not registered on this host: ${input.attachRef} (registered: ${
                registered.length === 0 ? 'none' : registered.join(', ')
              })`,
              recovery: 'reconfigure'
            }
          };
      }
      attachUrl = enterpriseEndpoint?.url;
      // Seal the authoritative association (AGENTS.md): the registry row's
      // entity id + owning tenant ride the spec next to the URL, so every
      // later use-boundary recheck quotes the EXACT entity — a revoked or
      // re-registered row can never be revived by ref matching.
      attachEndpointId = enterpriseEndpoint?.endpointId;
      attachTenantId = enterpriseEndpoint?.tenantId;
    }

    const spec: TrustedResourceSpec = {
      resourceId: newEntityId(),
      kind: 'browser',
      // WP09: the spec names the COMPOSED provider's own identity — the SDK
      // adapter and the stateful MCP adapter answer different providerIds and
      // both serve resources through this same service.
      providerId: capabilities.providerId,
      providerVersion: capabilities.providerVersion,
      nodeId: this.deps.node.nodeId,
      ...(executionNodeId ? { executionNodeId } : {}),
      launchMode: input.attachRef === undefined ? 'isolated' : 'attach',
      ...(input.temporary ? { temporary: true } : {}),
      ...(input.attachRef === undefined ? {} : { attachEndpointRef: input.attachRef }),
      ...(attachUrl === undefined ? {} : { attachEndpointUrl: attachUrl }),
      ...(attachEndpointId === undefined ? {} : { attachEndpointId }),
      ...(attachTenantId === undefined ? {} : { attachTenantId })
    };
    if (this.deps.capacity) {
      // A sibling may hold a slot before its row becomes visible. Once provisioning
      // settles the store alone accounts for it, including failed cleanup.
      const changed = this.capacityChanged.signal;
      const live = await this.deps.store.countResourcesByNode(
        this.deps.node.nodeId,
        CAPACITY_OCCUPYING_STATUSES
      );
      input.signal?.throwIfAborted();
      if (changed.aborted) return this.open(input);
      if (live + this.provisioning >= this.deps.capacity.maxLive) {
        if (this.provisioning || (input.temporary && this.activeLookups)) {
          const wake = input.signal ? AbortSignal.any([changed, input.signal]) : changed;
          await new Promise<void>((resolve) =>
            wake.addEventListener('abort', () => resolve(), { once: true })
          );
          input.signal?.throwIfAborted();
          return this.open(input);
        }
        if (await this.closeIdlePage(admitted.dispatch.subjectId)) return this.open(input);
        return {
          opened: false,
          dispatchRefused: true,
          error: {
            code: 'capacity_exceeded',
            message: `All ${this.deps.capacity.maxLive} pages of this node are in use, so nothing was opened. Leave existing tabs open. Continue in a page this session already has, or read a public page with web.fetch.`,
            recovery: input.temporary ? 'stop' : 'retry'
          }
        };
      }
    }
    if (spec.temporary) input.signal?.throwIfAborted();
    let provisioned: ProvisionResult;
    this.provisioning++;
    try {
      provisioned = await this.resources.provision({
        scope: input.scope,
        ownerSubjectId: admitted.dispatch.subjectId,
        spec,
        exclusivityKey: null
      });
    } finally {
      this.provisioning--;
      this.notifyCapacityChange();
    }
    if (provisioned.status !== 'ready')
      return {
        opened: false,
        error: {
          code: 'resource_busy',
          message: `provision ${provisioned.status}: ${'reason' in provisioned ? provisioned.reason : ''}`,
          recovery: 'retry'
        }
      };
    if (!spec.temporary) return this.activate(input, provisioned, capabilities);
    this.activeLookups++;
    let result: OpenResult | undefined;
    let closed: boolean;
    let cleanup: ReturnType<ResourceManager['close']> | undefined;
    const release = () =>
      (cleanup ??= this.resources.close({
        resourceId: spec.resourceId,
        reason: result?.opened ? 'drain' : 'error'
      }));
    // Closing the isolated page interrupts a pending driver navigation. Await the same cleanup below.
    const abort = () => void release().catch(() => {});
    try {
      input.signal?.throwIfAborted();
      input.signal?.addEventListener('abort', abort, { once: true });
      result = await this.activate(input, provisioned, capabilities);
      input.signal?.throwIfAborted();
    } finally {
      input.signal?.removeEventListener('abort', abort);
      try {
        closed = (await release()).status === 'closed';
      } finally {
        this.activeLookups--;
        this.notifyCapacityChange();
      }
    }
    if (!result.opened) return result;
    if (!closed)
      return {
        opened: false,
        error: {
          code: 'resource_busy',
          message: 'Temporary browser cleanup could not be confirmed.',
          recovery: 'stop'
        }
      };
    return { ...result, closed: true };
  }

  /** Closes the page of this person that was unused for longest. A page they ever controlled,
   * an attached browser and a page some Run still holds always stay. */
  private async closeIdlePage(subjectId: string): Promise<boolean> {
    const { store, node } = this.deps;
    const now = Date.now();
    const pages = await store.listResourcesByOwner(subjectId, {
      kind: 'browser',
      statuses: ['ready', 'active']
    });
    let oldest: { id: string; usedAt: number } | undefined;
    for (const page of pages) {
      if (page.nodeId !== node.nodeId || page.launchSpec.launchMode !== 'isolated') continue;
      const leases = await store.listResourceLeases(page.id);
      if (!leases.length || leases.some((lease) => lease.holder.kind !== 'run')) continue;
      const usedAt = Math.max(
        Date.parse(page.updatedAt),
        ...leases.map((lease) =>
          Date.parse(lease.releasedAt ?? lease.revokedAt ?? lease.deadlineAt)
        )
      );
      if (now - usedAt >= IDLE_PAGE_MS && (!oldest || usedAt < oldest.usedAt))
        oldest = { id: page.id, usedAt };
    }
    if (!oldest) return false;
    const closed = await this.resources.close({ resourceId: oldest.id, reason: 'idle_timeout' });
    return closed.status === 'closed';
  }

  private async activate(
    input: { context: RunContext; url?: string },
    provisioned: Extract<ProvisionResult, { status: 'ready' }>,
    capabilities: ProviderCapabilities
  ): Promise<OpenResult> {
    const spec = provisioned.resource.launchSpec;
    this.deps.provider.noteBinding(spec.resourceId, {
      activationId: provisioned.activation.id,
      generation: Number(provisioned.activation.generation)
    });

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

    let navigation: { url: string; revision: number } | null = null;
    if (input.url) {
      try {
        navigation = await this.deps.provider.navigate(provisioned.binding, input.url);
      } catch (error) {
        if (!spec.temporary) await this.closeResource(spec.resourceId);
        return {
          opened: false,
          error: {
            code: 'capability_unavailable',
            // Remote-provider refusals are plain interaction-error OBJECTS —
            // collapsing them to 'blocked' loses the node's real message.
            message: `navigation refused: ${
              error instanceof Error
                ? error.message.slice(0, 200)
                : (JSON.stringify(error)?.slice(0, 200) ?? 'blocked')
            }`,
            recovery: 'reconfigure'
          }
        };
      }
    }

    const observation = await this.observe({
      context: input.context,
      resourceId: spec.resourceId,
      request: { modes: ['dom'] }
    });
    if ('error' in observation) {
      if (!spec.temporary) await this.closeResource(spec.resourceId);
      return { opened: false, error: observation.error };
    }
    return {
      opened: true,
      resourceId: spec.resourceId,
      binding: provisioned.binding,
      capabilities,
      navigation,
      observation: observation.observation
    };
  }

  /**
   * Enterprise use-boundary recheck (AGENTS.md 企业策略跟随具体资源及操作):
   * a resource sealed at open to an enterprise attach endpoint re-verifies
   * the EXACT registry row's liveness plus the caller's live membership
   * before any content-bearing use — revocation between open and use must
   * stop execution, not merely block new opens. Resources without the seal
   * (isolated launches, personal/config attach refs) are never touched:
   * absent provenance is out of scope for enterprise checks by construction.
   *
   * Refusal mirrors the authority vocabulary (`authorization_revoked`,
   * recovery 'stop'): the run's authorizations changed mid-flight.
   */
  async enterpriseUseGuard(input: {
    subjectId: string;
    resourceId: string;
  }): Promise<
    { allowed: true } | { refused: { code: string; message: string; recovery: string } }
  > {
    const resource = await this.deps.store.getResource(input.resourceId);
    const seal = resource?.launchSpec;
    if (!seal || seal.attachEndpointId === undefined || seal.attachTenantId === undefined)
      return { allowed: true };
    const ref = seal.attachEndpointRef ?? seal.attachEndpointId;
    // Fail closed: an enterprise-sealed resource in a composition that can no
    // longer resolve the registry cannot prove the entitlement.
    if (!this.deps.enterpriseAttach)
      return {
        refused: {
          code: 'authorization_revoked',
          message: `resource is bound to enterprise attach endpoint ${ref} but the enterprise resolver is unavailable`,
          recovery: 'stop'
        }
      };
    const live = await this.deps.enterpriseAttach.recheck({
      subjectId: input.subjectId,
      endpointId: seal.attachEndpointId,
      tenantId: seal.attachTenantId
    });
    if (live) return { allowed: true };
    return {
      refused: {
        code: 'authorization_revoked',
        message: `enterprise attach endpoint ${ref} was revoked or the account's membership is no longer active`,
        recovery: 'stop'
      }
    };
  }

  /**
   * Remote-node use-boundary recheck: a resource whose PROVIDER
   * ALIAS routes to a remote node re-verifies the live entitlement set before
   * every content-bearing use. The persisted binding carries the composition's
   * own node id (spec.nodeId is this node by construction) — the dispatch
   * provenance of a remote resource is its alias, resolved through the same
   * router registry the dispatch itself routes on, so what guards the call is
   * exactly what executes it. Local aliases (and aliases nothing serves — the
   * router refuses those at dispatch anyway) are out of scope: personal
   * isolated launches never change behavior. A remote alias in a composition
   * that wired the router but not the entitlement resolver fails closed,
   * mirroring the sealed-attach rule above; a composition without the router
   * seam cannot host remote aliases at all, so its resources pass.
   */
  async remoteNodeUseGuard(input: {
    subjectId: string;
    alias: string;
  }): Promise<
    { allowed: true } | { refused: { code: string; message: string; recovery: string } }
  > {
    if (this.deps.remoteNodeOf === undefined) return { allowed: true };
    const nodeId = this.deps.remoteNodeOf(input.alias);
    if (nodeId === null) return { allowed: true };
    if (!this.deps.remoteNodeEntitlement)
      return {
        refused: {
          code: 'authorization_revoked',
          message: `resource routes to remote node ${nodeId} but the node entitlement resolver is unavailable`,
          recovery: 'stop'
        }
      };
    const entitled = await this.deps.remoteNodeEntitlement.entitledNodeIds(input.subjectId);
    if (entitled.includes(nodeId)) return { allowed: true };
    return {
      refused: {
        code: 'authorization_revoked',
        message: `remote node ${nodeId} is no longer entitled to this account (enterprise membership, device registration or node credential changed)`,
        recovery: 'stop'
      }
    };
  }

  /** Shared live authorization for tools, human control and view lanes. */
  async resourceUseGuard(input: { subjectId: string; resourceId: string }) {
    const resource = await this.deps.store.getResource(input.resourceId);
    if (!resource || resource.ownerSubjectId !== input.subjectId)
      return {
        refused: {
          code: 'authorization_revoked',
          message: 'Resource ownership is unavailable',
          recovery: 'stop'
        }
      };
    const enterprise = await this.enterpriseUseGuard(input);
    if ('refused' in enterprise) return enterprise;
    const remote = this.deps.remoteNodeOf?.(resource.launchSpec.providerId) ?? null;
    if ((resource.launchSpec.executionNodeId ?? null) !== remote)
      return {
        refused: {
          code: 'authorization_revoked',
          message:
            'Execution node no longer matches the resource binding; reopen after authorization',
          recovery: 'stop'
        }
      };
    return this.remoteNodeUseGuard({
      subjectId: input.subjectId,
      alias: resource.launchSpec.providerId
    });
  }

  /** browser.observe — authority-admitted observation through the driver. */
  async observe(input: {
    context: RunContext;
    resourceId: string;
    request: unknown;
  }): Promise<
    { observation: Observation } | { error: { code: string; message: string; recovery: string } }
  > {
    const parsed = observeRequestSchema.safeParse(input.request ?? { modes: ['dom'] });
    if (!parsed.success) return invalidRequest('invalid observe request', parsed.error);
    const claimed = await this.requireLease(input.resourceId, {
      runId: input.context.runId
    });
    if ('error' in claimed) return { error: claimed.error };
    const guarded = await this.resourceUseGuard({
      subjectId: input.context.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in guarded) return { error: guarded.refused };
    // Admit against the provider that OWNS this resource: a remote
    // alias resource is checked by the remote's capabilities, not the local
    // driver's — which may not even be installed on this host.
    const capabilities = await this.capabilitiesOf(claimed.binding.providerId);
    const admitted = await this.deps.authority.admit({
      runId: input.context.runId,
      provider: capabilities,
      actionKind: 'activate'
    });
    if ('refused' in admitted) return { error: admitted.refused.error };
    if (admitted.dispatch.subjectId !== input.context.subjectId)
      return {
        error: {
          code: 'authorization_revoked',
          message: 'Run account does not match the caller identity',
          recovery: 'stop'
        }
      };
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
   * browser.act — through the operation ledger: submit (dedupe key), dequeue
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
    const claimed = await this.requireLease(input.resourceId, {
      input: true,
      runId: input.context.runId
    });
    if ('error' in claimed) return { error: claimed.error };
    const capabilities = await this.capabilitiesOf(claimed.binding.providerId);
    // Enterprise use-boundary at the call stage: a revoked endpoint refuses
    // BEFORE the operation is submitted — nothing new enters the ledger.
    const useGuard = await this.resourceUseGuard({
      subjectId: input.context.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in useGuard) return { error: useGuard.refused };
    const admitted = await this.deps.authority.admit({
      runId: input.context.runId,
      provider: capabilities,
      actionKind: parsedAction.data.kind
    });
    if ('refused' in admitted) return { error: admitted.refused.error };
    if (admitted.dispatch.subjectId !== input.context.subjectId)
      return {
        error: {
          code: 'authorization_revoked',
          message: 'Run account does not match the caller identity',
          recovery: 'stop'
        }
      };

    const submitted = await this.operations.submit({
      authorityDomain: this.deps.node.authorityDomain,
      nodeId: this.deps.node.nodeId,
      invocationId: input.invocationId,
      runId: input.context.runId,
      resourceId: input.resourceId,
      leaseId: claimed.leaseId,
      action: parsedAction.data,
      // The operation deadline is a LIFECYCLE bound, not an execution budget:
      // the remote provider may consume its full dispatch budget (60s,
      // remote-provider defaultDeadlineMs) plus the result grace (5s) before
      // an honest failure receipt settles. Run-10 lesson: with an equal 60s
      // op deadline, a node killed mid-dispatch produced its honest
      // node_offline receipt exactly at budget exhaustion and settleAdmissible
      // archived it 'deadline-past' — the receipt was discarded and the
      // caller saw resource_busy instead of the truthful failure.
      deadlineMs: 90_000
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

    // Dequeue boundary: authority re-check inside the dispatch cycle, plus
    // the enterprise use-boundary — revocation after submit but before the
    // driver touches the page stops the execution here (the queued row stays
    // in the ledger as the honest record; it is never dispatched).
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
      workerId: `browser:${this.deps.node.nodeId}`,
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

    // Publish boundary: revocation withholds the result. The
    // enterprise use-boundary withholds the same way — the action already
    // reached the page, so the receipt settles in the ledger (the honest
    // record of what the world saw) but is not returned to the caller.
    const publish = await this.deps.authority.recheck({
      runId: input.context.runId,
      stage: 'publish',
      epoch: dequeue.snapshot.epoch,
      actionKind: parsedAction.data.kind,
      provider: capabilities
    });
    const publishGuard = await this.resourceUseGuard({
      subjectId: input.context.subjectId,
      resourceId: input.resourceId
    });
    // The ledger stores the receipt opaquely — parse it back before claiming it.
    const parsedReceipt = actionReceiptSchema.safeParse(dispatched.operation.receipt);
    if (!parsedReceipt.success)
      return {
        error: {
          // Canonical operation_unknown → reobserve pair: the settled state
          // cannot be re-read, so the caller reobserves before retrying.
          code: 'operation_unknown',
          message: 'settled receipt did not survive the ledger round-trip',
          recovery: 'reobserve'
        }
      };
    if (publish.outcome === 'withheld') return { receipt: parsedReceipt.data, withheld: true };
    if (publish.outcome === 'refused') return { error: publish.error };
    if ('refused' in publishGuard) return { receipt: parsedReceipt.data, withheld: true };
    return { receipt: parsedReceipt.data };
  }

  /** browser.wait — bounded wait, direct driver path (no side effect). */
  async wait(input: {
    context: RunContext;
    resourceId: string;
    request: unknown;
  }): Promise<
    | { outcome: 'met' | 'timeout' | 'cancelled'; condition: WaitRequest['condition'] }
    | { error: { code: string; message: string; recovery: string } }
  > {
    const parsed = waitRequestSchema.safeParse(input.request);
    if (!parsed.success) return invalidRequest('invalid wait request', parsed.error);
    const claimed = await this.requireLease(input.resourceId, { runId: input.context.runId });
    if ('error' in claimed) return { error: claimed.error };
    const guard = await this.resourceUseGuard({
      subjectId: input.context.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in guard) return { error: guard.refused };
    const controller = new AbortController();
    const current = async () => {
      const lease = await this.deps.store.getLease(claimed.leaseId);
      return (
        lease?.status === 'active' &&
        Number(lease.fence) === claimed.fence &&
        Date.parse(lease.deadlineAt) > Date.now()
      );
    };
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      if (!(await current().catch(() => false))) controller.abort();
      if (!controller.signal.aborted) timer = setTimeout(() => void check(), 200);
    };
    timer = setTimeout(() => void check(), 200);
    try {
      const result = await this.deps.provider.wait(
        claimed.binding,
        parsed.data,
        this.envelope(input.context, claimed.binding, claimed.leaseId, claimed.fence),
        controller.signal
      );
      return {
        outcome: (await current()) ? result.outcome : ('cancelled' as const),
        condition: result.condition
      };
    } catch (error) {
      return { error: driverError(error) };
    } finally {
      controller.abort();
      clearTimeout(timer);
    }
  }

  /**
   * browser.tabs / browser.read / browser.files / browser.diagnostics. The
   * first three are content-bearing and run the enterprise use-boundary
   * guard; wait/diagnostics flow no page content and stay unguarded (the
   * run's own authority rechecks still apply) — recorded as the boundary
   * decision for this surface.
   */
  async tabs(input: { context: RunContext; resourceId: string }) {
    const claimed = await this.requireLease(input.resourceId, { runId: input.context.runId });
    if ('error' in claimed) return claimed;
    const guarded = await this.resourceUseGuard({
      subjectId: input.context.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in guarded) return { error: guarded.refused };
    return { tabs: await this.deps.provider.tabs(claimed.binding) };
  }

  async read(input: { context: RunContext; resourceId: string; budgetChars?: number }) {
    const claimed = await this.requireLease(input.resourceId, { runId: input.context.runId });
    if ('error' in claimed) return claimed;
    const guarded = await this.resourceUseGuard({
      subjectId: input.context.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in guarded) return { error: guarded.refused };
    return this.deps.provider.read(
      claimed.binding,
      this.envelope(input.context, claimed.binding, claimed.leaseId, claimed.fence),
      input.budgetChars
    );
  }

  async files(input: { context: RunContext; resourceId: string }) {
    const claimed = await this.requireLease(input.resourceId, { runId: input.context.runId });
    if ('error' in claimed) return claimed;
    const guarded = await this.resourceUseGuard({
      subjectId: input.context.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in guarded) return { error: guarded.refused };
    const envelope = this.envelope(input.context, claimed.binding, claimed.leaseId, claimed.fence);
    return { deliveries: await this.deps.provider.collectDeliveries(claimed.binding, envelope) };
  }

  async upload(input: {
    context: RunContext;
    resourceId: string;
    attachmentId: string;
    targetRef: string;
    observationRevision: number;
  }) {
    const claimed = await this.requireLease(input.resourceId, {
      input: true,
      runId: input.context.runId
    });
    if ('error' in claimed) return claimed;
    const guarded = await this.resourceUseGuard({
      subjectId: input.context.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in guarded) return { error: guarded.refused };
    const refused = await this.deps.provider.uploadFromAttachment(
      claimed.binding,
      this.envelope(input.context, claimed.binding, claimed.leaseId, claimed.fence),
      {
        attachmentId: input.attachmentId,
        targetRef: input.targetRef,
        observationRevision: input.observationRevision
      }
    );
    if (refused)
      return {
        error: { code: refused.code, message: refused.message, recovery: refused.recovery }
      };
    return { uploaded: true };
  }

  async diagnostics(input: { context: RunContext; resourceId: string }) {
    const claimed = await this.requireLease(input.resourceId, { runId: input.context.runId });
    if ('error' in claimed) return claimed;
    const guard = await this.resourceUseGuard({
      subjectId: input.context.subjectId,
      resourceId: input.resourceId
    });
    if ('refused' in guard) return { error: guard.refused };
    return this.deps.provider.diagnostics(claimed.binding);
  }

  /** browser.close / control stop — tombstone first, then provider cleanup. */
  async stop(input: { resourceId: string; reason: string }) {
    // A07 policy decision (recorded in the WP07 ledger): closing is the
    // biggest surface mutation — while a human controller holds the resource,
    // the agent's close queues like any other input instead of pulling the
    // browser from under active human work. The owner can still stop through
    // the ClientPort stop face (UI/Esc) at any time.
    const active = (await this.deps.store.listActiveLeases()).find(
      (lease) => lease.resourceId === input.resourceId && lease.status === 'active'
    );
    if (active && active.holder.kind === 'controller')
      return {
        error: {
          code: 'resource_busy',
          message:
            'A human is controlling this browser. Ask them to hand it back before closing the resource.',
          recovery: 'wait_for_browser_handback'
        }
      };
    const stop = await this.operations.stop(input.resourceId, input.reason);
    const close = await this.closeResource(input.resourceId);
    return { stop, close };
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

  /** A session-selected plugin may borrow an idle tab for the admitted run.
   * Keep an existing human controller exclusive for input. A new temporary
   * lease is fenced and released through the same store as browser.open. */
  async withApplicationRunLease<T>(
    input: { subjectId: string; resourceId: string; runId: string; readOnly: boolean },
    work: (leaseId: string) => Promise<T>
  ): Promise<T> {
    const guard = await this.resourceUseGuard(input);
    if ('refused' in guard) throw Error(guard.refused.code);
    const active = (await this.deps.store.listActiveLeases()).find(
      (lease) => lease.resourceId === input.resourceId
    );
    if (active) {
      if (
        active.mode === 'paused' ||
        (!input.readOnly && (active.holder.kind !== 'run' || active.holder.runId !== input.runId))
      )
        throw Error('resource_busy');
      return work(active.id);
    }
    const granted = await this.leases.acquire({
      resourceId: input.resourceId,
      holder: { kind: 'run', runId: input.runId },
      callScoped: true,
      ttlMs: this.leaseTtlMs
    });
    if ('refused' in granted) throw Error('resource_busy');
    try {
      return await work(granted.id);
    } finally {
      await this.leases.release({ leaseId: granted.id, expectedFence: granted.fence });
    }
  }

  /** Original App invocation and same-session association are attested by the
   * desktop composition before this port is used. No raw Page is returned. */
  async applicationResourceAdmission(input: {
    subjectId: string;
    resourceId: string;
    readOnly?: boolean;
    expectedLeaseId?: string;
  }) {
    const initial = await this.requireLease(input.resourceId, { input: !input.readOnly });
    if ('error' in initial) throw new Error(initial.error.code);
    if (input.expectedLeaseId && initial.leaseId !== input.expectedLeaseId)
      throw Error('authorization_revoked');
    const assertCurrent = async () => {
      const guarded = await this.resourceUseGuard(input);
      if ('refused' in guarded) throw new Error(guarded.refused.code);
      const current = await this.requireLease(input.resourceId, { input: !input.readOnly });
      if ('error' in current) throw new Error(current.error.code);
      if (
        current.leaseId !== initial.leaseId ||
        current.fence !== initial.fence ||
        current.binding.activationId !== initial.binding.activationId ||
        current.binding.generation !== initial.binding.generation ||
        current.binding.providerId !== initial.binding.providerId
      )
        throw new Error('authorization_revoked');
    };
    await assertCurrent();
    return { binding: initial.binding, fence: initial.fence, assertCurrent };
  }

  /** The honest refusal for a lease that cannot be restored in place. */
  private static leaseRestoreError(): {
    code: string;
    message: string;
    recovery: string;
  } {
    return {
      code: 'resource_busy',
      message:
        'This browser connection has no active lease. Restore the connection to the current tab, or open a fresh resource if the task can use a different tab. Do not repeat the same call until the connection changes.',
      recovery: 'restore_browser_connection'
    };
  }

  /**
   * Self-heal: re-grant a dead run lease for the SAME run on a resource that
   * is still alive. Allowed only when the newest lease on the resource is
   * (a) this run's own terminated lease (TTL expiry, sweep), or (b) a
   * controller lease that ended through a clean handback (the UI's 交还给智能体
   * path) — so a takeover the human has not handed back, or one that died
   * abnormally, is never auto-revived by the agent. Returns null when the
   * preconditions fail; the caller falls back to the manual-restore refusal.
   */
  private async reacquireRunLease(resourceId: string, runId: string) {
    const resource = await this.deps.store.getResource(resourceId);
    if (!resource || resource.quiescentPending) return null;
    if (resource.status !== 'ready' && resource.status !== 'active') return null;
    if (!(await this.deps.store.currentActivation(resourceId))) return null;
    const leases = await this.deps.store.listResourceLeases(resourceId);
    const latest = leases[0];
    if (!latest) return null;
    const resumable =
      (latest.holder.kind === 'run' &&
        latest.holder.runId === runId &&
        latest.status !== 'active' &&
        !latest.callScoped) ||
      (latest.holder.kind === 'controller' &&
        latest.status !== 'active' &&
        latest.revokedReason === 'handback');
    if (!resumable) return null;
    const granted = await this.leases.acquire({
      resourceId,
      holder: { kind: 'run', runId },
      ttlMs: this.leaseTtlMs
    });
    return 'refused' in granted ? null : granted;
  }

  private async requireLease(
    resourceId: string,
    options?: { readonly input?: boolean; readonly runId?: string }
  ): Promise<
    | { binding: ResourceBinding; leaseId: string; fence: number }
    | { error: { code: string; message: string; recovery: string } }
  > {
    const resource = await this.deps.store.getResource(resourceId);
    if (!resource)
      return {
        error: { code: 'target_changed', message: 'unknown resource', recovery: 'reobserve' }
      };
    let active = (await this.deps.store.listActiveLeases()).find(
      (lease) => lease.resourceId === resourceId && lease.mode !== 'paused'
    );
    if (!active) {
      // Connection-loss self-heal: the run's lease died (TTL expiry, or a
      // human handback after the interrupted lease had already expired) while
      // the resource itself is still alive. Re-acquire for the SAME run
      // instead of demanding a manual reconnect. A controller-held past (a
      // takeover the human has not handed back, or one that died abnormally)
      // never auto-revives — control transfer stays exclusive by holder kind.
      const healed =
        options?.runId !== undefined
          ? await this.reacquireRunLease(resourceId, options.runId)
          : null;
      if (healed === null) return { error: BrowserUseService.leaseRestoreError() };
      active = healed;
    } else if (
      options?.runId !== undefined &&
      active.holder.kind === 'run' &&
      active.holder.runId === options.runId
    ) {
      // Heartbeat: every run-side tool use extends the lease to the full TTL,
      // so continuous multi-tool work never ages out mid-task. A renew that
      // races an expiry loses its CAS; the next call takes the self-heal path.
      await this.leases
        .renew({ leaseId: active.id, expectedFence: active.fence, ttlMs: this.leaseTtlMs })
        .catch(() => false);
    }
    if (Date.parse(active.deadlineAt) <= Date.now()) {
      // Past-deadline but not yet swept: expire it here and self-heal the same
      // way, instead of driving the provider with a dead lease envelope. A
      // foreign or controller-held dead lease refuses honestly.
      const sameRun =
        options?.runId !== undefined &&
        active.holder.kind === 'run' &&
        active.holder.runId === options.runId;
      if (!sameRun) return { error: BrowserUseService.leaseRestoreError() };
      await this.leases.expirePastDeadline({ leaseId: active.id });
      const healed = await this.reacquireRunLease(resourceId, options.runId!);
      if (healed === null) return { error: BrowserUseService.leaseRestoreError() };
      active = healed;
    }
    // A07 no-interleaving: while a human controller holds the resource, the
    // agent's INPUT-like calls queue (retry) instead of riding the controller
    // lease — control transfer is exclusive by holder kind, not by good
    // timing. Read-only calls (observe/read/tabs/wait/files) stay available:
    // they never touch the page and both sides need eyes.
    if (options?.input === true && active.holder.kind === 'controller')
      return {
        error: {
          code: 'resource_busy',
          message:
            'A human is controlling this browser. Ask them to hand it back before continuing page input. Read-only observation is still available.',
          recovery: 'wait_for_browser_handback'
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
      // The lease row's fence is the SAME source the queued-act path's
      // operation fence comes from — the envelope must quote it, not invent a
      // constant (run-9 lesson: the fence domain is 0-based per resource).
      fence: Number(active.fence)
    };
  }

  /** §8 envelope for the non-queued tool paths (observe/wait/read/files). */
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
  const text = error instanceof Error ? error.message : String(error);
  const interaction = interactionError('target_changed', text.slice(0, 200), false);
  return { code: interaction.code, message: interaction.message, recovery: interaction.recovery };
}
