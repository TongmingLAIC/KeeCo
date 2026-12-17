/**
 * ClientPort composition — the server-side object the
 * API routes drive. This is where the WP03 store/lease truth, the WP06 view
 * gateway and the WP06 control channel meet behind the one interface every
 * client form (web/desktop/mobile/cli) already speaks.
 *
 * Scoping comes from the authenticated principal: construct one service per
 * (request) account — the object is cheap and holds no per-account state
 * beyond the bound subjectId. Authority-derived facts the composition cannot
 * derive from the ledger (surface revision from a live capture, fresh
 * observations after handback, view transport availability) enter through
 * explicit ports — nothing here invents them.
 */

import {
  browserViewportSchema,
  type BrowserPageTab,
  type BrowserViewport
} from '@keeco/interaction-contracts';
import { newEntityId } from '@keeco/ids';
import { negotiateView, type StateFacts, type ViewFacts } from '@keeco/interaction-client';
import type {
  ClientEventPage,
  ClientPort,
  ClientState,
  ResumeResult,
  StopResult,
  TakeoverResult,
  ViewSession
} from '@keeco/interaction-runtime';
import type {
  InteractionStore,
  LeaseManager,
  OperationRecord,
  ResourceRecord
} from '@keeco/interaction-runtime';
import { RESOURCE_ACTIVE_SET } from '@keeco/interaction-runtime';
import type { ViewGateway } from './gateway.js';
import type { ControlChannel } from './control.js';
import { HANDOFF_PENDING_STATES } from './control.js';

/** Typed refusals the API layer maps onto honest status codes. */
export type ClientPortErrorCode =
  | 'resource_not_found'
  | 'already_human_controlled'
  | 'not_controller'
  | 'handoff_pending'
  | 'handback_observation_failed'
  | 'observer_missing'
  | 'view_not_negotiable'
  | 'observation_stale'
  | 'annotation_invalid'
  | 'delivery_not_found'
  | 'resource_use_forbidden'
  | 'not_implemented';

export class ClientPortError extends Error {
  constructor(
    readonly code: ClientPortErrorCode,
    message: string,
    readonly detail?: unknown
  ) {
    super(message);
    this.name = 'ClientPortError';
  }
}

/** Ports the composition requires for facts outside the ledger. */
export interface ClientPortContext {
  browserPage?(
    resourceId: string,
    resource: ResourceRecord
  ): Promise<NonNullable<StateFacts['browserPage']>>;
  closeResource?(resourceId: string): Promise<{ confirmed: boolean; leftovers: string[] }>;
  resizeViewport?(resourceId: string, viewport: BrowserViewport): Promise<void>;
  navigate?(resourceId: string, url: string): Promise<void>;
  pageInfo?(resourceId: string): Promise<{
    url: string;
    title: string;
    canGoBack?: boolean;
    canGoForward?: boolean;
    tabs?: BrowserPageTab[];
  }>;
  navigateHistory?(resourceId: string, command: 'back' | 'forward' | 'reload'): Promise<void>;

  /** View facts for negotiation (transports, availability, grants, fence). */
  viewFacts(resourceId: string, subjectId: string): Promise<ViewFacts>;
  /**
   * Use-boundary guard invoked before takeover hands a human the resource
   * (AGENTS.md 企业策略跟随具体资源及操作): a resource sealed to an enterprise
   * attach endpoint re-verifies the exact registry row + live membership
   * before controller control is granted. Refused → the takeover refuses
   * with `resource_use_forbidden`. Absent = this composition has no
   * enterprise overlay (nothing to check). resume/stop stay open by design —
   * handback and the owner's kill switch must keep working on a revoked
   * enterprise resource so it can be closed cleanly.
   */
  authorizeResourceUse?(input: {
    subjectId: string;
    resourceId: string;
  }): Promise<{ allowed: true } | { refused: { code: string; message: string; recovery: string } }>;
  /**
   * Fresh observation after handback — resume's contract requires the
   * observationId the agent continues from. Supplied by the composition that
   * owns a provider; when absent, resume refuses honestly instead of
   * inventing an id.
   */
  observeFresh?(resourceId: string): Promise<{ observationId: string }>;
  desktopRunActive?(runId: string): Promise<boolean>;
  desktopMode?(
    resourceId: string,
    fence: number,
    runId?: string
  ): Promise<StateFacts['desktopMode']>;
  prepareRealtime?(
    resourceId: string,
    fence: number
  ): ((nextFence: number, runId?: string) => Promise<void>) | null;
  /** A transferred run lease can only return to a run still able to drive the resource. */
  canResumeRun?(runId: string): Promise<boolean | { onGranted(resource: ResourceRecord): void }>;
  /**
   * Full live observation for the owner's picker/target surface (§12.3 目标
   * 标注). Same provider path the agent's observe rides; read-only, so it
   * stays available during human control (A07 keeps both sides' eyes on).
   */
  observeLive?(
    resourceId: string,
    modes: readonly ('dom' | 'image')[]
  ): Promise<import('@keeco/interaction-contracts').Observation>;
  /**
   * Owner-scoped frame byte fetch: the lane carries only dataRef metadata;
   * pixels come through here. Refusals mirror the attachment port (no
   * existence leak across accounts).
   */
  openAttachment?(input: {
    attachmentId: string;
    asSubjectId: string;
  }): Promise<{ bytes: Uint8Array; mimeType: string } | { refused: 'not-found' | 'not-owner' }>;
  /** Proves this attachment belongs to this resource's current live frame ring. */
  frameAvailable?(resourceId: string, attachmentId: string): boolean;
  liveFramePixels?(
    resourceId: string,
    dataRef: string
  ): { bytes: Uint8Array; mimeType: string } | undefined;
  /** Watch-ticket audience policy; default 'account'. */
  audience?: 'account' | 'session_share';
  /** Controller lease TTL (ms); default 5 minutes. */
  controllerTtlMs?: number;
  /** Watch ticket TTL (ms); default 60 seconds (§13.4 short-lived bound). */
  ticketTtlMs?: number;
  /**
   * Fence moved (takeover/handback/stop): the composition drops dead watch
   * tickets and live view lanes here — proactive disconnect, not
   * pixel-drift until each viewer happens to re-check.
   */
  onFenceMoved?(resourceId: string, fence: number, discardFrames?: boolean): void | Promise<void>;
  nativePresentation?(
    resourceId: string,
    interactive: boolean,
    expiresAt: number
  ): Promise<import('@keeco/contracts').NativeBrowserGrant | null>;
  /**
   * Live surface revision (the number observations quote) — the freshness
   * predicate for target annotations (§12.3: page changed → prompt
   * re-selection). Null when no live session exists; absent when this
   * composition has no provider surface at all (annotations refuse
   * honestly instead of recording unprovable marks).
   */
  currentSurfaceRevision?(resourceId: string): number | null;
}

const DEFAULT_LEASE_TTL_MS = 300_000;
const DEFAULT_TICKET_TTL_MS = 60_000;
const IN_FLIGHT_STATES = [
  'accepted',
  'dispatched',
  'executing',
  'awaiting_verification',
  'unknown'
] as const;
const EVENT_WINDOW = 100;

export interface ClientPortServiceDeps {
  readonly store: InteractionStore;
  readonly leases: LeaseManager;
  readonly gateway: ViewGateway;
  readonly control: ControlChannel;
  readonly context: ClientPortContext;
  /** The authenticated principal this service acts for. */
  readonly subjectId: string;
}

function isLocalDesktop(resource: ResourceRecord) {
  const spec = resource.launchSpec;
  return (
    resource.kind === 'computer' &&
    spec.launchMode === 'attach' &&
    !spec.attachEndpointRef &&
    !spec.attachTenantId &&
    !spec.attachEndpointId &&
    !spec.attachEndpointUrl &&
    !spec.executionNodeId
  );
}

export class ClientPortService implements ClientPort {
  constructor(private readonly deps: ClientPortServiceDeps) {}

  async nativePresentation(resourceId: string, controllerToken?: string) {
    return this.deps.control.withResourceControl(resourceId, async () => {
      const { lease } = await this.resourceAndLease(resourceId);
      const guard = await this.deps.context.authorizeResourceUse?.({
        subjectId: this.deps.subjectId,
        resourceId
      });
      if (guard && 'refused' in guard)
        throw new ClientPortError('resource_use_forbidden', guard.refused.message);
      if (!this.deps.context.nativePresentation) return null;
      if (controllerToken) {
        const allowed = await this.deps.control.authorize(controllerToken);
        if (
          'refused' in allowed ||
          allowed.token.resourceId !== resourceId ||
          allowed.token.subjectId !== this.deps.subjectId
        )
          throw new ClientPortError('not_controller', '浏览器控制权已改变。');
      }
      return this.deps.context.nativePresentation(
        resourceId,
        !!controllerToken,
        Math.min(
          Date.now() + 10_000,
          controllerToken && lease ? Date.parse(lease.deadlineAt) : Infinity
        )
      );
    });
  }

  /** Full wire facts (state plus fence/cursor/revision for resync detection). */
  async stateFacts(resourceId: string): Promise<StateFacts> {
    const { resource, lease } = await this.resourceAndLease(resourceId);
    const inFlight = await this.inFlightOperations(resourceId, lease?.mode === 'human');
    const controlMode = lease ? lease.mode : 'agent';
    const waitingOn =
      controlMode === 'human'
        ? inFlight.length > 0
          ? 'agent_step'
          : 'human_input'
        : controlMode === 'agent' && inFlight.length > 0
          ? 'agent_step'
          : 'nothing';
    const guarded = await this.deps.context.authorizeResourceUse?.({
      subjectId: this.deps.subjectId,
      resourceId
    });
    if (guarded && 'refused' in guarded)
      throw new ClientPortError('resource_use_forbidden', guarded.refused.message);
    const events = await this.deps.store.listResourceEvents(resourceId, 1);
    const desktop = isLocalDesktop(resource);
    const agentRun =
      lease?.holder.kind === 'run' &&
      controlMode === 'agent' &&
      (!desktop ||
        (Date.parse(lease.deadlineAt) > Date.now() &&
          ((await this.deps.context.desktopRunActive?.(lease.holder.runId)) ?? true)))
        ? lease.holder.runId
        : undefined;
    const desktopMode =
      desktop && controlMode === 'agent'
        ? await this.deps.context.desktopMode?.(resourceId, Number(resource.fence), agentRun)
        : undefined;
    return {
      resourceId,
      status: resource.status,
      ...(desktop ? { desktop: true as const } : {}),
      ...(desktopMode ? { desktopMode } : {}),
      ...(agentRun ? { agentHasControl: true } : {}),
      hostRestarted: resource.statusReason === 'local_host_restarted',
      ...(resource.kind === 'browser' && this.deps.context.browserPage
        ? { browserPage: await this.deps.context.browserPage(resourceId, resource) }
        : {}),
      controlMode,
      controller:
        lease && lease.holder.kind === 'controller'
          ? { subjectId: lease.holder.subjectId, since: lease.createdAt }
          : null,
      // Target tracking is an observation-layer concern; the ledger
      // has no current-target truth to report yet — null is honest.
      currentTarget: null,
      waitingOn:
        desktopMode === 'blocked' || desktopMode === 'interrupted' ? 'human_input' : waitingOn,
      // No frame source is wired in this slice; a live capture updates this.
      lastFrameAt: null,
      /**
       * Resync revision: the ledger's monotonic resource version (moves on
       * every status transition). The surface/pixel revision lives with the
       * capture transform (transformRevision) — a live frame source overrides
       * this via its own facts when wired.
       */
      revision: resource.version,
      fence: Number(resource.fence),
      eventCursor: events.length > 0 ? String(events[0]!.seq) : '0'
    };
  }

  async state(resourceId: string): Promise<ClientState> {
    const { resource, lease } = await this.resourceAndLease(resourceId);
    const inFlight = await this.inFlightOperations(resourceId, lease?.mode === 'human');
    const controlMode = lease ? lease.mode : 'agent';
    return {
      resourceId,
      controlMode,
      controller:
        lease && lease.holder.kind === 'controller'
          ? { subjectId: lease.holder.subjectId, since: lease.createdAt }
          : null,
      currentTarget: null,
      waitingOn:
        controlMode === 'human'
          ? inFlight.length > 0
            ? 'agent_step'
            : 'human_input'
          : controlMode === 'agent' && inFlight.length > 0
            ? 'agent_step'
            : 'nothing',
      lastFrameAt: null,
      resyncRequired: resource.quiescentPending
    };
  }

  /**
   * Discovery (design §8.3 `/resources`): the bound account's live resources,
   * newest first. Owner-scoped by construction — the store filter is
   * the whole authorization.
   *
   * With sessionId (Browser Use ④-2): the explicit session face — resources
   * this session's runs opened (recorded by the tool invoker at
   * browser.open), newest association first. Same owner scoping: another
   * account's session id lists nothing.
   */
  async listResources(
    kind?: 'browser' | 'computer',
    sessionId?: string
  ): Promise<
    Array<{
      resourceId: string;
      kind: 'browser' | 'computer';
      status: string;
      fence: number;
      createdAt: string;
      updatedAt: string;
      replacesResourceId?: string;
      desktop?: true;
      url?: string;
    }>
  > {
    const discoveryStatuses = RESOURCE_ACTIVE_SET;
    const rows =
      sessionId === undefined
        ? await this.deps.store.listResourcesByOwner(this.deps.subjectId, {
            statuses: discoveryStatuses,
            ...(kind === undefined ? {} : { kind })
          })
        : (
            await this.deps.store.listSessionResources({
              ownerSubjectId: this.deps.subjectId,
              sessionId
            })
          ).filter(
            (row) =>
              discoveryStatuses.includes(row.status) && (kind === undefined || row.kind === kind)
          );
    const visible = rows.filter((row) => !row.launchSpec.temporary);
    return Promise.all(
      visible.map(async (row) => {
        const guard =
          sessionId && row.kind === 'browser' && this.deps.context.browserPage
            ? await this.deps.context.authorizeResourceUse?.({
                resourceId: row.id,
                subjectId: this.deps.subjectId
              })
            : undefined;
        const page =
          sessionId &&
          row.kind === 'browser' &&
          this.deps.context.browserPage &&
          !(guard && 'refused' in guard)
            ? await this.deps.context.browserPage(row.id, row)
            : undefined;
        return {
          ...(page?.replacesResourceId ? { replacesResourceId: page.replacesResourceId } : {}),
          ...(page?.url ? { url: page.url } : {}),
          resourceId: row.id,
          ...(isLocalDesktop(row) ? { desktop: true as const } : {}),
          kind: row.kind,
          status: row.status,
          fence: Number(row.fence),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt
        };
      })
    );
  }

  /**
   * Live observation for the owner's target surface. Read-only: it
   * stays available while a human controller holds the resource — both sides
   * need eyes.
   */
  async observe(
    resourceId: string,
    modes: readonly ('dom' | 'image')[]
  ): Promise<import('@keeco/interaction-contracts').Observation> {
    await this.resourceAndLease(resourceId);
    const observe = this.deps.context.observeLive;
    if (!observe)
      throw new ClientPortError('observer_missing', 'no live observer is wired for observations');
    return observe(resourceId, modes);
  }

  /**
   * Frame pixels by dataRef: the lanes carry metadata only. The
   * attachment port enforces owner scoping; unknown/cross-account both map
   * to the same 404 so neither existence nor ownership leaks. On top of
   * owner identity, an enterprise-sealed resource re-verifies use
   * authorization (2026-10-16 revocation gap): frame pixels are the
   * resource's live content — owner equality must not substitute for
   * enterprise use entitlement. Personal (unsealed) resources pass the
   * guard by construction and are unaffected.
   */
  async frameBytes(
    resourceId: string,
    attachmentId: string
  ): Promise<{ bytes: Uint8Array; mimeType: string }> {
    const { resource } = await this.resourceAndLease(resourceId);
    const authorize = this.deps.context.authorizeResourceUse;
    if (authorize) {
      const verdict = await authorize({ subjectId: this.deps.subjectId, resourceId });
      if ('refused' in verdict)
        throw new ClientPortError('resource_use_forbidden', verdict.refused.message, {
          code: verdict.refused.code,
          recovery: verdict.refused.recovery
        });
    }
    const open = this.deps.context.openAttachment;
    const frameAvailable = this.deps.context.frameAvailable;
    if (!open || !frameAvailable)
      throw new ClientPortError('not_implemented', 'no attachment plane is wired for frames');
    if (!frameAvailable(resourceId, attachmentId))
      throw new ClientPortError('resource_not_found', 'no such live frame');
    const opened =
      this.deps.context.liveFramePixels?.(resourceId, attachmentId) ??
      (await open({ attachmentId, asSubjectId: resource.ownerSubjectId }));
    if ('refused' in opened)
      throw new ClientPortError('resource_not_found', 'no such frame attachment');
    const current = await this.resourceAndLease(resourceId);
    if (current.resource.fence !== resource.fence || !frameAvailable(resourceId, attachmentId))
      throw new ClientPortError('resource_not_found', 'frame authority changed');
    if (authorize && 'refused' in (await authorize({ subjectId: this.deps.subjectId, resourceId })))
      throw new ClientPortError('resource_use_forbidden', 'resource authorization changed');
    return opened;
  }

  async events(input: {
    resourceId: string;
    cursor?: string;
    limit?: number;
    kind?: 'business';
  }): Promise<ClientEventPage> {
    // Owner scoping first: the event tail is resource data.
    const { resource } = await this.resourceAndLease(input.resourceId);
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    // The store returns newest-first; walk a bounded window back to ascending.
    // A 64-step contract also emits lease/operation events. Its history must not
    // disappear from the ordinary 100-event resync tail after a few actions.
    const window = await this.deps.store.listResourceEvents(
      input.resourceId,
      input.kind === 'business' ? 4096 : EVENT_WINDOW
    );
    const after = input.cursor === undefined ? -1 : Number(input.cursor);
    const ascending = window
      .filter(
        (row) => row.seq > after && (input.kind !== 'business' || row.type === 'business.step')
      )
      .reverse();
    const page = ascending.slice(0, limit);
    const more = ascending.length > page.length;
    return {
      events: page.map((row) => ({
        eventId: String(row.seq),
        type: clientEventType(row.type),
        at: row.occurredAt,
        // The client vocabulary is the port union; the raw ledger type rides
        // in the payload so nothing is silently re-labelled.
        payload: { ...row.payload, rawType: row.type, fence: Number(resource.fence) }
      })),
      // null = caught up within the fetched window; older history beyond the
      // window is paged by an earlier cursor, never re-sent.
      nextCursor: page.length > 0 && more ? String(page[page.length - 1]!.seq) : null
    };
  }

  async view(input: {
    resourceId: string;
    clientKind: 'web' | 'desktop' | 'mobile' | 'cli';
    presentation: import('@keeco/interaction-contracts').ClientPresentation;
    wants?: readonly string[];
  }): Promise<ViewSession> {
    // Owner scoping first: watch tickets are never issued cross-account.
    await this.resourceAndLease(input.resourceId);
    const facts = await this.deps.context.viewFacts(input.resourceId, this.deps.subjectId);
    const ttl = this.deps.context.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS;
    const outcome = negotiateView({
      clientKind: input.clientKind,
      presentation: input.presentation,
      facts,
      wants: input.wants ?? [],
      issueTicket: (transport) => {
        const record = this.deps.gateway.issueTicket({
          subjectId: this.deps.subjectId,
          resourceId: input.resourceId,
          audience: this.deps.context.audience ?? 'account',
          fence: facts.fence,
          ttlMs: ttl,
          now: Date.now()
        });
        return {
          ticketRef: record.ticketRef,
          transport,
          audience: record.audience,
          resourceId: input.resourceId,
          fence: record.fence,
          expiresAt: new Date(record.expiresAt).toISOString()
        };
      }
    });
    if (!outcome.negotiated) {
      throw new ClientPortError(
        'view_not_negotiable',
        `view negotiation refused: ${outcome.reason}`,
        { reason: outcome.reason, detail: outcome.detail }
      );
    }
    return {
      transport: outcome.transport,
      ticketRef: outcome.ticket.ticketRef,
      expiresAt: outcome.ticket.expiresAt,
      presentationFeatures: outcome.presentationFeatures
    };
  }

  async takeover(resourceId: string): Promise<TakeoverResult> {
    // Owner scoping first: a foreign account can never grab the lease.
    await this.resourceAndLease(resourceId);
    return this.deps.control.withResourceControl(resourceId, async () => {
      // Enterprise use-boundary (AGENTS.md): a revoked endpoint must not become
      // human-drivable either — the guard runs before any controller lease is
      // granted, mirroring the tool face's call-stage refusal.
      const authorize = this.deps.context.authorizeResourceUse;
      if (authorize) {
        const verdict = await authorize({ subjectId: this.deps.subjectId, resourceId });
        if ('refused' in verdict)
          throw new ClientPortError('resource_use_forbidden', verdict.refused.message, {
            code: verdict.refused.code,
            recovery: verdict.refused.recovery
          });
      }
      const taken = await this.deps.leases.takeover({
        resourceId,
        subjectId: this.deps.subjectId,
        ttlMs: this.deps.context.controllerTtlMs ?? DEFAULT_LEASE_TTL_MS
      });
      if (taken.status === 'refused') {
        // One precise reason per refusal — 'already-human-controlled' is the
        // user-actionable one; anything else is a genuine race.
        throw new ClientPortError('already_human_controlled', `takeover refused: ${taken.reason}`, {
          reason: taken.reason
        });
      }
      const inFlightUnknown = await this.inFlightOperations(resourceId, true);
      // Revoking the interrupted lease moves the fence. Viewers must negotiate
      // a fresh ticket even though the resource and its browser remain alive.
      const refreshed = await this.deps.store.getResource(resourceId);
      if (refreshed) await this.deps.context.onFenceMoved?.(resourceId, Number(refreshed.fence));
      return {
        controlMode: 'human',
        nodeConfirmed: inFlightUnknown.length === 0,
        inFlightUnknown: inFlightUnknown.map((operation) => operation.id)
      };
    });
  }

  async resume(
    resourceId: string,
    expectedFence?: number,
    workflow?: {
      prepare(fence: number): Promise<boolean>;
      isPrepared(fence: number): Promise<boolean>;
    },
    desktopMode?: 'background' | 'realtime'
  ): Promise<ResumeResult> {
    return this.deps.control.withResourceControl(resourceId, async () => {
      const { resource, lease: active } = await this.resourceAndLease(resourceId);
      const lease =
        active ??
        (workflow && RESOURCE_ACTIVE_SET.includes(resource.status)
          ? (await this.deps.store.listResourceLeases(resourceId))[0]
          : undefined);
      if (!lease || lease.holder.kind !== 'controller')
        throw new ClientPortError('not_controller', 'no controller lease to hand back');
      if (lease.holder.subjectId !== this.deps.subjectId)
        throw new ClientPortError('not_controller', 'controller lease held by another account');
      if (expectedFence !== undefined && expectedFence !== Number(lease.fence))
        throw new ClientPortError('not_controller', '此标签页的控制权已改变，请确认当前状态。');
      const recovering = !active;
      if (!recovering && resource.fence !== lease.fence)
        throw new ClientPortError('not_controller', 'handback raced a transfer');
      if (
        recovering &&
        (lease.status !== 'revoked' ||
          lease.revokedReason !== 'handback' ||
          resource.fence !== lease.fence + 1n ||
          !(await workflow?.isPrepared(Number(lease.fence))))
      )
        throw new ClientPortError('not_controller', 'no prepared workflow return to retry');
      if ((await this.inFlightOperations(resourceId, true)).length)
        throw new ClientPortError('handoff_pending', '先前操作尚未结束，请稍后再交还控制权。');
      const observe = this.deps.context.observeFresh;
      if (!observe)
        throw new ClientPortError(
          'observer_missing',
          'resume requires a fresh observation; no observer is wired'
        );
      if (
        desktopMode &&
        (!isLocalDesktop(resource) || expectedFence === undefined || recovering || workflow)
      )
        throw new ClientPortError('not_controller', '请在当前桌面重新选择交接模式。');
      const commit =
        desktopMode === 'realtime'
          ? this.deps.context.prepareRealtime?.(resourceId, Number(lease.fence))
          : undefined;
      if (desktopMode === 'realtime' && !commit)
        throw new ClientPortError('not_controller', '实时接管许可已失效，请重新确认。');
      const prepared = recovering || (await workflow?.prepare(Number(lease.fence)));
      let fence = Number(resource.fence);
      if (!recovering) {
        // Revoke so queued input and view tickets at the human fence become stale.
        const revoked = await this.deps.leases.revoke({
          leaseId: lease.id,
          reason: 'handback',
          onlyIfActive: true
        });
        if (!revoked) throw new ClientPortError('not_controller', 'handback raced a transfer');
        const refreshed = await this.deps.store.getResource(resourceId);
        fence = Number((refreshed ?? resource).fence);
        await this.deps.context.onFenceMoved?.(resourceId, fence);
        if ((prepared || commit) && refreshed?.fence !== lease.fence + 1n)
          throw new ClientPortError('not_controller', 'handback raced a transfer');
      }
      const observed = await observe(resourceId).catch((error: unknown) => {
        if (!prepared) throw error;
        throw new ClientPortError('handback_observation_failed', '网页暂时无法读取，请重试交还。');
      });
      // An idle tab stays available for the next run. A one-call borrow ends
      // at its original fence and cannot acquire a fresh lease on handback.
      let regrantedLeaseId: string | null = null;
      let resumedRun: string | undefined;
      const interrupted = lease.interruptedLeaseId
        ? await this.deps.store.getLease(lease.interruptedLeaseId)
        : null;
      if (
        interrupted?.holder.kind === 'run' &&
        !interrupted.callScoped &&
        interrupted.mode === 'agent' &&
        interrupted.status === 'revoked' &&
        interrupted.revokedReason === 'human-takeover' &&
        interrupted.resourceId === resourceId &&
        interrupted.activationId === lease.activationId &&
        interrupted.fence + 1n === lease.fence &&
        Date.parse(interrupted.deadlineAt) > Date.now()
      ) {
        const admission = await this.deps.context.canResumeRun?.(interrupted.holder.runId);
        const granted =
          admission &&
          (await this.deps.leases.acquire({
            resourceId,
            holder: interrupted.holder,
            mode: 'agent',
            // An explicit live handoff starts a renewable lease, even if the old one is nearly due.
            ttlMs: commit ? DEFAULT_LEASE_TTL_MS : Date.parse(interrupted.deadlineAt) - Date.now(),
            expected: { activationId: lease.activationId, fence: lease.fence + 1n }
          }));
        if (granted && !('refused' in granted)) {
          regrantedLeaseId = granted.id;
          resumedRun = interrupted.holder.runId;
          if (typeof admission === 'object') admission.onGranted(resource);
        }
      }
      await commit?.(fence, resumedRun);
      return {
        controlMode: 'agent',
        fence,
        observationId: observed.observationId,
        regrantedLeaseId
      };
    });
  }

  async stop(resourceId: string, reason: string): Promise<StopResult> {
    // Owner scoping first: stop is the owner's kill switch — nobody
    // else's. (The agent-side tool close additionally queues behind an
    // active human controller; this face is the owner's, always available.)
    const { resource } = await this.resourceAndLease(resourceId);
    if (resource.status === 'closed') {
      const pending = await this.inFlightOperations(resourceId);
      return {
        stopped: true,
        stopConfirmed: pending.length === 0,
        leftovers: pending.map((operation) => operation.id)
      };
    }
    // Resource-scoped tombstone: bumps the fence in the same transaction and
    // kills every lease at or below it — new work needs a fresh epoch.
    await this.deps.store.writeTombstone({
      tombstoneId: newEntityId(),
      resourceId,
      reason: `stop:${reason}`,
      now: new Date()
    });
    const active = (await this.deps.store.listActiveLeases()).find(
      (row) => row.resourceId === resourceId
    );
    if (active) await this.deps.leases.revoke({ leaseId: active.id, reason: `stop:${reason}` });
    const inFlightUnknown = await this.inFlightOperations(resourceId);
    const stopped = await this.deps.store.getResource(resourceId);
    if (stopped) await this.deps.context.onFenceMoved?.(resourceId, Number(stopped.fence), true);
    const closed = await this.deps.context.closeResource?.(resourceId);
    return {
      stopped: true,
      stopConfirmed: inFlightUnknown.length === 0 && (closed?.confirmed ?? false),
      leftovers: [
        ...inFlightUnknown.map((operation) => operation.id),
        ...(closed?.leftovers ?? [resourceId])
      ]
    };
  }

  /**
   * File delivery: the files one browser.files call actually
   * delivered, addressed by the call id. Owner-scoped through the delivery
   * rows themselves — an unknown or cross-account call id is the same 404
   * (no existence leak, mirroring frameBytes).
   */
  async receiveFiles(
    deliveryId: string
  ): Promise<import('@keeco/interaction-runtime').DeliveredFile[]> {
    const rows = await this.deps.store.deliveriesForCall({
      callId: deliveryId,
      ownerSubjectId: this.deps.subjectId
    });
    if (rows.length === 0)
      throw new ClientPortError('delivery_not_found', 'no delivered files for this delivery id');
    return rows.map((row) => ({
      attachmentRef: row.attachmentId,
      displayName: row.filename,
      byteSize: row.byteSize
    }));
  }

  /**
   * Delivery listing for the owner's surfaces — the form-independent index
   * (a mobile/desktop view does not ride the session transcript).
   */
  async listDeliveries(resourceId?: string): Promise<
    Array<
      {
        deliveryId: string;
        resourceId: string;
      } & import('@keeco/interaction-runtime').DeliveredFile & { createdAt: string }
    >
  > {
    if (resourceId !== undefined) await this.resourceAndLease(resourceId);
    const rows = await this.deps.store.listDeliveries({
      ownerSubjectId: this.deps.subjectId,
      ...(resourceId === undefined ? {} : { resourceId })
    });
    return rows.map((row) => ({
      deliveryId: row.callId,
      resourceId: row.resourceId,
      attachmentRef: row.attachmentId,
      displayName: row.filename,
      byteSize: row.byteSize,
      createdAt: row.createdAt
    }));
  }

  /**
   * Target annotations: owner-scoped element marks
   * recorded against the observation revision they were made in. Freshness
   * is proven against the live surface revision — the design's own predicate
   * (页面变化时提示重新选择): a mark quoting an older revision is refused with
   * the current one so the picker can re-observe and prompt re-selection.
   * Recording is the audit trail; the Session steer pipeline stays the only
   * path the marks reach a model through (不通过旁路直接修改 Agent 内存).
   */
  async annotateTargets(
    resourceId: string,
    annotations: Array<{
      targetRef: string;
      observationId: string;
      revision: number;
      note: string;
      transformRevision?: number;
    }>
  ): Promise<void> {
    const { resource } = await this.resourceAndLease(resourceId);
    if (annotations.length === 0 || annotations.length > 16)
      throw new ClientPortError(
        'annotation_invalid',
        'annotations must carry between 1 and 16 marks'
      );
    const seen = new Set<string>();
    for (const mark of annotations) {
      if (
        !mark.targetRef ||
        mark.targetRef.length > 200 ||
        !mark.observationId ||
        mark.observationId.length > 128 ||
        !Number.isInteger(mark.revision) ||
        mark.revision < 1 ||
        mark.note.length > 2000
      )
        throw new ClientPortError('annotation_invalid', 'annotation shape is out of bounds');
      const key = `${mark.observationId}:${mark.targetRef}`;
      if (seen.has(key)) throw new ClientPortError('annotation_invalid', 'duplicate target mark');
      seen.add(key);
    }
    const surfaceRevision = this.deps.context.currentSurfaceRevision;
    if (!surfaceRevision)
      throw new ClientPortError(
        'observer_missing',
        'no live surface is wired to prove annotation freshness'
      );
    const current = surfaceRevision(resourceId);
    if (current === null)
      throw new ClientPortError('observer_missing', 'no live browser session for this resource');
    for (const mark of annotations) {
      if (mark.revision !== current)
        throw new ClientPortError('observation_stale', '页面已变化，请重新观察后标注。', {
          currentRevision: current,
          annotationRevision: mark.revision
        });
    }
    const now = new Date();
    for (const mark of annotations) {
      await this.deps.store.recordAnnotation({
        annotationId: newEntityId(),
        resourceId,
        ownerSubjectId: resource.ownerSubjectId,
        targetRef: mark.targetRef,
        observationId: mark.observationId,
        revision: mark.revision,
        transformRevision: mark.transformRevision === undefined ? null : mark.transformRevision,
        note: mark.note,
        now
      });
    }
  }

  /** The owner's recorded marks, newest first — audit/回显 surface. */
  async listAnnotations(resourceId?: string): Promise<
    Array<
      {
        annotationId: string;
        resourceId: string;
        createdAt: string;
      } & import('@keeco/interaction-runtime').TargetAnnotationRecord
    >
  > {
    if (resourceId !== undefined) await this.resourceAndLease(resourceId);
    const rows = await this.deps.store.listAnnotations({
      ownerSubjectId: this.deps.subjectId,
      ...(resourceId === undefined ? {} : { resourceId })
    });
    return rows.map((row) => ({ annotationId: row.id, ...row }));
  }

  /** Submit one human action through the control channel boundary. */
  async submitAction(input: {
    resourceId: string;
    action: import('@keeco/interaction-contracts').HumanControlAction;
    controllerToken: string;
  }): Promise<Awaited<ReturnType<ControlChannel['submit']>>> {
    await this.resourceAndLease(input.resourceId);
    const authorized = await this.deps.control.authorize(input.controllerToken);
    if ('refused' in authorized) return authorized;
    if (
      authorized.token.subjectId !== this.deps.subjectId ||
      authorized.token.resourceId !== input.resourceId
    )
      return {
        refused: {
          at: 'control_boundary',
          code: 'resource_mismatch',
          message: 'controller token does not belong to this resource and account'
        }
      };
    const guard = await this.deps.context.authorizeResourceUse?.({
      resourceId: input.resourceId,
      subjectId: this.deps.subjectId
    });
    if (guard && 'refused' in guard)
      throw new ClientPortError('resource_use_forbidden', guard.refused.message);
    return this.deps.control.submit({
      token: input.controllerToken,
      action: input.action
    });
  }

  private async requireController(resourceId: string, tokenRef: string) {
    await this.resourceAndLease(resourceId);
    const authorized = await this.deps.control.authorize(tokenRef);
    if ('refused' in authorized && authorized.refused.code === 'handoff_pending')
      throw new ClientPortError('handoff_pending', authorized.refused.message);
    if (
      'refused' in authorized ||
      authorized.token.subjectId !== this.deps.subjectId ||
      authorized.token.resourceId !== resourceId
    )
      throw new ClientPortError('not_controller', '此标签页的控制权已失效，请重新接管。');
    const guard = await this.deps.context.authorizeResourceUse?.({
      resourceId,
      subjectId: this.deps.subjectId
    });
    if (guard && 'refused' in guard)
      throw new ClientPortError('resource_use_forbidden', guard.refused.message);
    return authorized.token;
  }

  async pageInfo(resourceId: string) {
    const { resource } = await this.resourceAndLease(resourceId);
    const check = async () => {
      const verdict = await this.deps.context.authorizeResourceUse?.({
        resourceId,
        subjectId: this.deps.subjectId
      });
      if (verdict && 'refused' in verdict)
        throw new ClientPortError('resource_use_forbidden', verdict.refused.message);
      const current = await this.deps.store.getResource(resourceId);
      if (
        !current ||
        current.fence !== resource.fence ||
        !['ready', 'active'].includes(current.status)
      )
        throw new ClientPortError('resource_not_found', 'page is no longer active');
    };
    await check();
    if (resource.kind !== 'browser' || !this.deps.context.pageInfo)
      throw new ClientPortError('not_implemented', '此资源不是浏览器。');
    const info = await this.deps.context.pageInfo(resourceId);
    await check();
    return info;
  }

  async browserActivity(): Promise<
    import('@keeco/contracts/interaction').BrowserBackgroundActivity[]
  > {
    const resources = await this.deps.store.listResourcesByOwner(this.deps.subjectId, {
      kind: 'browser',
      statuses: ['ready', 'active']
    });
    const rows = await Promise.all(
      resources.map(async (resource) => {
        if (resource.launchSpec.temporary) return [];
        try {
          // Reuse the normal per-resource authorization and fence recheck; this
          // roster must not turn discovery into a second page-access path.
          const info = await this.pageInfo(resource.id);
          const facts = await this.stateFacts(resource.id);
          const pages = (info.tabs ?? [])
            .map(({ activity, ...page }) => ({
              ...page,
              ...(facts.controlMode === 'agent' && activity?.fence === facts.fence
                ? { activity }
                : {})
            }))
            .filter((page) => page.media?.audio || page.media?.video || page.activity);
          if (!pages.length) return [];
          const sessionIds = await this.deps.store.listResourceSessions(
            this.deps.subjectId,
            resource.id
          );
          return [{ resourceId: resource.id, sessionIds, pages }];
        } catch {
          // A closing or newly denied page disappears instead of leaving a live badge.
          return [];
        }
      })
    );
    return rows.flat();
  }

  async resizeViewport(resourceId: string, viewport: BrowserViewport, controllerToken: string) {
    const requested = browserViewportSchema.parse(viewport);
    return this.deps.control.withResourceControl(resourceId, async () => {
      const token = await this.requireController(resourceId, controllerToken);
      const { resource } = await this.resourceAndLease(resourceId);
      if (resource.kind !== 'browser' || !this.deps.context.resizeViewport)
        throw new ClientPortError('not_implemented', '此浏览器暂不支持调整窗口大小。');
      await this.requireController(resourceId, controllerToken);
      await this.deps.context.resizeViewport(resourceId, requested);
      const current = await this.requireController(resourceId, controllerToken);
      if (current.fence !== token.fence)
        throw new ClientPortError('not_controller', '调整窗口期间控制权已改变。');
      return { resized: true };
    });
  }

  async navigate(resourceId: string, url: string, controllerToken: string) {
    return this.deps.control.withResourceControl(resourceId, async () => {
      const token = await this.requireController(resourceId, controllerToken);
      const { resource } = await this.resourceAndLease(resourceId);
      if (resource.kind !== 'browser' || !this.deps.context.navigate)
        throw new ClientPortError('not_implemented', '此资源不支持网页导航。');
      await this.requireController(resourceId, controllerToken);
      await this.deps.context.navigate(resourceId, url);
      const current = await this.requireController(resourceId, controllerToken);
      if (current.fence !== token.fence)
        throw new ClientPortError('not_controller', '导航期间控制权已改变。');
      return { navigated: true };
    });
  }

  async navigateHistory(
    resourceId: string,
    command: 'back' | 'forward' | 'reload',
    controllerToken: string
  ) {
    return this.deps.control.withResourceControl(resourceId, async () => {
      const token = await this.requireController(resourceId, controllerToken);
      const { resource } = await this.resourceAndLease(resourceId);
      if (resource.kind !== 'browser' || !this.deps.context.navigateHistory)
        throw new ClientPortError('not_implemented', '此浏览器暂不支持历史导航。');
      await this.requireController(resourceId, controllerToken);
      await this.deps.context.navigateHistory(resourceId, command);
      const current = await this.requireController(resourceId, controllerToken);
      if (current.fence !== token.fence)
        throw new ClientPortError('not_controller', '导航期间控制权已改变。');
      return { navigated: true };
    });
  }

  /** The controller token this account should present after takeover. */
  async controllerToken(resourceId: string): Promise<string> {
    const { lease } = await this.resourceAndLease(resourceId);
    const guarded = await this.deps.context.authorizeResourceUse?.({
      resourceId,
      subjectId: this.deps.subjectId
    });
    if (guarded && 'refused' in guarded)
      throw new ClientPortError('resource_use_forbidden', guarded.refused.message);
    if (
      !lease ||
      lease.status !== 'active' ||
      lease.deadlineAt <= new Date().toISOString() ||
      lease.holder.kind !== 'controller' ||
      lease.holder.subjectId !== this.deps.subjectId
    )
      throw new ClientPortError('not_controller', 'this account holds no controller lease');
    if (
      !(await this.deps.leases.renew({
        leaseId: lease.id,
        expectedFence: lease.fence,
        ttlMs: this.deps.context.controllerTtlMs ?? DEFAULT_LEASE_TTL_MS
      }))
    )
      throw new ClientPortError('not_controller', 'controller lease expired');
    return this.deps.control.grantToken({
      leaseId: lease.id,
      subjectId: this.deps.subjectId,
      resourceId,
      fence: Number(lease.fence)
    }).token;
  }

  private async resourceAndLease(resourceId: string): Promise<{
    resource: ResourceRecord;
    lease: import('@keeco/interaction-runtime').LeaseRecord | null;
  }> {
    const resource = await this.deps.store.getResource(resourceId);
    // A11 at the port boundary: a foreign account learns nothing — not even
    // existence. Same discipline as the attachment port's not-found refusal.
    if (
      !resource ||
      resource.launchSpec.temporary ||
      resource.ownerSubjectId !== this.deps.subjectId
    )
      throw new ClientPortError('resource_not_found', 'no such resource');
    const lease =
      (await this.deps.store.listActiveLeases()).find((row) => row.resourceId === resourceId) ??
      null;
    if (
      lease?.holder.kind === 'controller' &&
      isLocalDesktop(resource) &&
      Date.parse(lease.deadlineAt) <= Date.now()
    ) {
      const expired = await this.deps.store.expireLease({
        leaseId: lease.id,
        now: new Date(),
        expectedDeadlineAt: lease.deadlineAt
      });
      if (expired) await this.deps.context.onFenceMoved?.(resourceId, Number(lease.fence + 1n));
      return this.resourceAndLease(resourceId);
    }
    return { resource, lease };
  }

  private async inFlightOperations(
    resourceId: string,
    executingOnly = false
  ): Promise<OperationRecord[]> {
    return this.deps.store.listOperations({
      resourceId,
      states: executingOnly ? HANDOFF_PENDING_STATES : IN_FLIGHT_STATES,
      limit: 64
    });
  }
}

/** Map a ledger event type onto the client vocabulary (raw type preserved). */
function clientEventType(raw: string): ClientEventPage['events'][number]['type'] {
  if (raw.startsWith('lease.')) return 'control.changed';
  if (raw.startsWith('operation.')) {
    return raw === 'operation.started' ? 'operation.started' : 'operation.settled';
  }
  if (raw === 'resource.ready') return 'resource.ready';
  if (raw === 'resource.quarantined') return 'resource.quarantined';
  if (raw.startsWith('resource.')) return 'resync.required';
  return 'resync.required';
}
