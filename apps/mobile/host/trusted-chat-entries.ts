import type { BuiltinToolContribution } from '@keeco/plugins/catalog';
import type { ContextPolicyService } from '@keeco/harness';
import { boundedNativeEventPage, boundedNativeSnapshot } from './native-event-page.js';
import { sha256Hex } from '@keeco/contracts/sha256';
import {
  memoryTools,
  type ResourceMemoryProvider,
  type MemoryCommands,
  type MemoryWritePolicySource
} from '@keeco/plugins/memory/portable';
import type { MemoryCallReader } from '@keeco/execution-plane/memory-portable';
import { z } from 'zod';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  SystemCapabilityCatalog,
  withCapabilityApprovalPolicy
} from '@keeco/execution-plane/harness-portable';
import { buildTrustedCapabilityEntries } from './trusted-capability-entries.js';
/**
 * Mobile hosts compose the shared session admission, execution ledger, model
 * gateway and message hydration owners over one SQLite driver. Credentials
 * are resolved from native secure storage on every call; transport runs in
 * native facilities. Session-scoped meeting tools share the desktop tool
 * declarations and authoritative dispatch fence.
 *
 * The shared Harness owns new runs. Preinstalled tool contributions are the
 * available inventory; desktop dynamic module loading is not installed.
 */
import {
  SessionService,
  SessionPreviewHub,
  SessionEventReader,
  SessionItemProjection,
  readingPositionOf,
  answerContinuationOf,
  type SessionAdmissionStore,
  type SessionActorRef,
  type SessionExecutionPort,
  type ServiceSubmitResult
} from '@keeco/session/portable';
import { sessionSubmissionRequestSchema } from '@keeco/contracts/session-inputs';
import { AgentRunService, type RunRecord } from '@keeco/agent-runtime/portable';
import { meetingToolContributions, type MeetingService } from '@keeco/plugins/meeting/portable';
import {
  createPersonalLocalModelTarget,
  createPersonalLocalModelClient,
  createPersonalLocalSubmissionResolver,
  createAgentRunSessionExecutionPort,
  createPersonalLocalSessionLoop,
  createSqliteRunFactsPort,
  sessionModelDeltaToPreviewFrame,
  SessionModelMessages,
  SqliteSessionMessageEvidenceSource,
  PortableSessionTools,
  SESSION_INTERNAL_TOOLS,
  modelAuthorityOf,
  LocalConnectedSpeechModels,
  type PersonalLocalExecutionPump
} from '@keeco/execution-plane/portable';
import { buildTrustedControlEntries } from './trusted-control-entries.js';
import { openMobileHarness } from './harness-runtime.js';
import { createSessionSteerDelivery } from '@keeco/execution-plane/harness-portable';
import { capabilityDiscoveryTool, recordedSessionPreset } from '@keeco/plugins/sessions';
import { PersonalLocalModelAccessPolicy } from '@keeco/model-gateway/portable';
import { SqliteRunLedgerPort } from '@keeco/plugin-platform/portable';
import type { SqliteAccountConnections, SqliteDeviceTrustStore } from '@keeco/identity/portable';

import { TrustedEntryFailure, type TrustedEntryHandler } from './trusted-engine-core.js';
import type { MobileSqliteDriver } from './sqlite-driver.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { TrustedSessionStores } from './trusted-session-entries.js';

/**
 * The trusted domain's typed session-read refusal — desktop `readRole` parity.
 * A missing or tombstoned row answers 404 `session_not_found`; a row owned by
 * another user answers 403 `permission_denied`. Crossing as the entry's OWN
 * result verdict (never a generic `trusted_entry_failed` throw) lets the
 * transport answer the SAME status and code the desktop session routes do,
 * so the shared reader takes its revoked-stop path instead of retrying a
 * 503 transport failure forever. NOT every refusal means revoked: the code
 * distinguishes them exactly like the desktop wire.
 */
export interface TrustedSessionReadRefusal {
  ok: false;
  code: 'session_not_found' | 'permission_denied';
  status: 404 | 403;
  message: string;
}

/** One honest refusal value per verdict, shared by every owner read below. */
const sessionNotFound = (): TrustedSessionReadRefusal => ({
  ok: false,
  code: 'session_not_found',
  status: 404,
  message: '会话不存在。'
});
const sessionForbidden = (): TrustedSessionReadRefusal => ({
  ok: false,
  code: 'permission_denied',
  status: 403,
  message: '无权访问该会话。'
});

/** Narrow an unknown read result to the typed refusal verdict. */
const isSessionReadRefusal = (value: unknown): value is TrustedSessionReadRefusal =>
  typeof value === 'object' && value !== null && (value as Record<string, unknown>)['ok'] === false;

/** The session row type every owner read below shares (null already split). */
type TrustedSessionRecord = NonNullable<
  Awaited<ReturnType<TrustedSessionStores['sessions']['getSession']>>
>;

/**
 * The enterprise connection lane's OWNERS, handed to the chat composition so
 * it federates enterprise models through the SAME links/credentials the
 * `account.connection.*` entries drive — the mobile twin of the desktop
 * local-entry's `LocalConnectedModels` construction (links + deviceTrust +
 * live actor). Pure reference passing: no credential data is copied, and the
 * registrar re-resolves the live actor and connection rows on every call.
 */
export interface TrustedEnterpriseConnections {
  readonly links: SqliteAccountConnections;
  readonly credentials: SqliteDeviceTrustStore;
}

/** The chat lane opened on the same driver (admission + REAL execution). */
export interface TrustedChatServices {
  registerDeviceCapabilities(
    definitions: Parameters<SystemCapabilityCatalog['register']>[0]
  ): () => void;
  readonly authorizeResultTransfer: (
    entry: string,
    payload: unknown
  ) => Promise<null | (() => Promise<void>)>;
  readonly controlEntries: Map<string, TrustedEntryHandler>;
  readonly peerControlEntries: (
    binding: import('@keeco/session/portable').SessionPeerBinding
  ) => Map<string, TrustedEntryHandler>;
  readonly permissions: CapabilityPermissions;
  readonly memoryCalls: MemoryCallReader | undefined;
  readonly memorySelection: Pick<ContextPolicyService, 'select'>;
  readonly admission: SessionAdmissionStore;
  readonly service: SessionService;
  readonly submitLocalInput: (
    scope: Parameters<SessionService['submit']>[0],
    actor: SessionActorRef,
    body: Parameters<SessionService['submit']>[2]
  ) => Promise<ServiceSubmitResult>;
  /** US06 transient preview frames; the bridge subscription lane reads here. */
  readonly previewHub: SessionPreviewHub;
  /** The single-flight execution loop (schedule → recover → dispatch). */
  readonly pump: PersonalLocalExecutionPump;
  /** Arm the execution lane (interval + first kick) once the owner is live. */
  readonly begin: () => void;
  /**
   * The SAME session stores the composition runs over — the catalog service
   * the model-authority entries (next increment) read the authorized
   * execution catalog and the personal default through.
   */
  readonly stores: TrustedSessionStores;
  /**
   * The shared enterprise connected-models registrar over the SAME
   * connection links/credentials, or null on a host without the AAD secrets
   * face (there is then no honest enterprise credential path and the lane
   * composes personal-local only — never a degraded stand-in).
   */
  readonly connectedModels: LocalConnectedSpeechModels | null;
  /**
   * Synchronous close-time FENCE (R6 ordering): refuses to compose a NEW run
   * service, and — when one exists — starts the AgentRunService
   * process-shutdown fence, whose synchronous part sets the service's
   * closing flag (no new claim can be admitted) and aborts every inflight
   * dispatch controller with PROCESS_SHUTDOWN_ABORT. A service still under
   * single-flight construction is fenced too. The returned promise is what
   * `quiesce` later awaits. The engine MUST call this BEFORE disposing the
   * realm transport AND before clearing any identity/store ownership, so
   * aborted HTTP continuations already see the shutdown authority and an
   * in-flight revalidation cannot misread the closing realm as revoked.
   */
  readonly fence: () => Promise<void>;
  /**
   * Close-time quiescence AFTER `fence`: stop the admission ticks, wait out
   * the in-flight single-flight pass, then await the fenced run service's
   * dispatch chains (`pump.stop` alone never owns those background tasks).
   * No Run is marked canceled — unfinished leases stay recovery-owned for
   * the next engine over the same durable ledger. No SQLite resource is
   * released here; the caller owns that ordering.
   */
  readonly quiesce: () => Promise<void>;
  readonly suspend: () => Promise<void>;
  readonly resume: () => void;
  /**
   * The cross-ABI event lane: ONE poll merges the DURABLE event page (cursor
   * paging, owner access, same reader the desktop serves) with the BOUNDED
   * preview tail (live assistant text before settlement). A session that is
   * missing/foreign for this owner answers the typed refusal (desktop
   * readRole parity — see `TrustedSessionReadRefusal`), never null. The
   * mobile collaborationRuntime adapter dedups previews by frame identity
   * and replays from durable events.
   */
  readonly pollEvents: (input: {
    sessionId: string;
    cursor?: string;
    previewSeq?: number;
    limit?: number;
    /** Stream-lane start: mint the cursor AT the durable head (no replay). */
    from?: 'head';
  }) => Promise<
    | {
        events: readonly unknown[];
        cursor: string;
        resyncRequired: boolean;
        policyRevision: number;
        /** Oldest-first bounded batch; nextPreviewSeq covers ONLY these frames. */
        previews: readonly { seq: number; frame: unknown }[];
        nextPreviewSeq: number;
        /** More frames remain past the batch — poll again immediately. */
        previewPending: boolean;
        eventsPending: boolean;
        /** Ring overflow past the cursor: resync from the committed projection. */
        previewsTruncated: boolean;
      }
    | TrustedSessionReadRefusal
  >;
  /**
   * The authoritative session page (GET /api/v1/sessions/:id semantics): the
   * SAME store/admission owners the desktop reads, shaped to the shared
   * SessionDetail view — owner role, live run, pending/after inputs, event
   * head. Missing/foreign sessions answer the typed refusal.
   */
  readonly readDetail: (input: {
    sessionId: string;
    afterInputSeq?: number;
    limit?: number;
    pendingOnly?: boolean;
  }) => Promise<
    | {
        session: Record<string, unknown>;
        role: string;
        liveRun: { runId: string; status: string } | null;
        inputs: readonly unknown[];
        hasMoreInputs: boolean;
        eventHead: number;
      }
    | TrustedSessionReadRefusal
  >;
  /**
   * The semantic timeline page (GET /api/v1/sessions/:id/items semantics):
   * projection advance BEFORE the read (items must never trail the log the
   * client just paged through), then the SAME reader page with a resumable
   * cursor. Missing/foreign sessions answer the typed refusal.
   */
  readonly readItems: (input: {
    sessionId: string;
    after?: number;
    before?: number;
    limit?: number;
  }) => Promise<
    | {
        items: readonly unknown[];
        through: number;
        hasMore: boolean;
        before?: number;
        policyRevision: number;
        cursor: string;
      }
    | TrustedSessionReadRefusal
  >;
}

/**
 * Opens the REAL chat composition: admission + SessionService over the same
 * stores, plus the personal-local execution lane (model target, binding
 * authority, run service, session execution port, session loop pump) built
 * LAZILY on first submission over the live owner — the same lifetime rule
 * the desktop composition applies, because the run scope exists only after
 * bootstrap. Call AFTER `openTrustedSessionStores` succeeded (the sessions
 * domain v2 DDL and the agent_runs schema must exist).
 *
 * `connections` carries the enterprise connection owners (links +
 * device-trust credentials) when the host opened the account-connection
 * lane; the registrar built over them is the SAME shared
 * `LocalConnectedModels` the desktop local host composes, and it wraps BOTH
 * the target's dispatch client (`composeClient`) and the resolver's model
 * authority — so a `connected/…` identifier is admitted, bound and
 * dispatched through one enterprise wire, with no second authority. Null
 * (or omitted) keeps the lane personal-local only.
 */
export async function openTrustedChatServices(
  driver: MobileSqliteDriver,
  stores: TrustedSessionStores,
  resolveOwner: () => Promise<TrustedLocalOwnerView | null>,
  now: () => number,
  connections: TrustedEnterpriseConnections | null = null,
  meeting: () => MeetingService | null = () => null,
  dialSpeech?: (
    url: URL,
    deviceKey: string
  ) => Promise<import('@keeco/asr/portable').AsrStreamClient>,
  runtimeOptions: {
    deviceTools?: readonly BuiltinToolContribution[];
    components?: import('@keeco/agent-runtime/portable').ExecutionBindingAuthorityDeps['components'];
    onUnhandledRejection?: () => void;
    memory?: ResourceMemoryProvider & MemoryCommands & MemoryWritePolicySource;
  } = {}
): Promise<TrustedChatServices> {
  const projects = stores.projects;
  const admission = stores.admission;
  const ledger = new SqliteRunLedgerPort(driver, { now: () => new Date(now()) });
  const messages = new SessionModelMessages(
    new SqliteSessionMessageEvidenceSource(driver, stores.runs),
    ledger,
    stores.sessions
  );
  const meetingContext = async (run: RunRecord) => {
    const localOwner = await resolveOwner();
    const principal = run.input.principal;
    const sessionId = run.input.sessionContext?.sessionId;
    if (
      !localOwner?.scope ||
      !sessionId ||
      principal?.subject.kind !== 'user' ||
      principal.subject.id !== localOwner.scope.userId ||
      run.tenantId !== localOwner.scope.tenantId ||
      !(await stores.runs.revalidateSessionRun(run.id)).ok
    )
      throw new Error('meeting_session_authority_required');
    const service = meeting();
    if (!service) throw new Error('会议服务暂不可用。');
    const actor = {
      ownerId: localOwner.ownerId,
      tenantId: localOwner.scope.tenantId,
      userId: localOwner.scope.userId
    };
    await service.get(actor, sessionId);
    return { service, actor, sessionId };
  };
  const meetingTools = meetingToolContributions(() => ({
    meetingEvidence: async (run, query, signal) => {
      signal?.throwIfAborted();
      const { service, actor, sessionId } = await meetingContext(run);
      return service.evidence(actor, sessionId, query);
    },
    meetingTask: {
      next: async (run, after, signal) => {
        const { service, actor, sessionId } = await meetingContext(run);
        return service.next(
          actor,
          sessionId,
          after,
          signal,
          async () => {
            await meetingContext(run);
          },
          run.id
        );
      },
      update: async (run, input, signal, callId) => {
        signal.throwIfAborted();
        const { service, actor, sessionId } = await meetingContext(run);
        return service.update(actor, sessionId, input, {
          runId: run.id,
          callId,
          modelId: run.binding?.model?.identifier ?? 'unknown'
        });
      }
    }
  }));
  const tools = [
    ...meetingTools,
    ...(runtimeOptions.deviceTools ?? []),
    ...(runtimeOptions.memory
      ? memoryTools({
          memory: () => runtimeOptions.memory!,
          memoryCommands: () => runtimeOptions.memory!
        })
      : [])
  ];
  const toolTarget = new PortableSessionTools(
    stores.runs,
    tools,
    async (run, tool, args, callId) => {
      await permissions.assertCall(run, tool, args, callId);
      if (tool.startsWith('session.meeting.')) await meetingContext(run);
      else {
        const live = await resolveOwner();
        if (
          !live?.scope ||
          run.tenantId !== live.scope.tenantId ||
          run.input.principal?.subject.id !== live.scope.userId ||
          !(await stores.runs.revalidateSessionRun(run.id)).ok
        )
          throw new Error('session_authorization_revoked');
      }
    }
  );
  tools.unshift(capabilityDiscoveryTool(toolTarget));
  const permissionCatalog = new SystemCapabilityCatalog();
  const permissions = new CapabilityPermissions(
    await SqliteCapabilityPermissionStorage.open(driver, stores.runs),
    permissionCatalog.list
  );
  // US06: ONE hub — the publish side is the run service's session-delta
  // callback below; the subscribe side (bridge event lane) reads the same
  // instance. Single process, so the plain hub is exactly the desktop's.
  const previewHub = new SessionPreviewHub();
  // The cross-ABI preview tail: the hub is droppable by contract and serves
  // live subscribers only, but the bridge lane POLLS — so the publish site
  // also appends to this bounded, ordered ring (frames carry their own
  // identity for client-side dedup; a tail loss is repaired by the next
  // committed item, exactly like a dropped hub frame).
  const previewTail: { seq: number; frame: ReturnType<typeof sessionModelDeltaToPreviewFrame> }[] =
    [];
  let previewSeq = 0;
  const PREVIEW_TAIL_MAX = 512;
  /** Ordered preview frames per poll — oldest-first, never a newest-only slice. */
  const PREVIEW_BATCH_MAX = 24;
  const recordPreview = (frame: ReturnType<typeof sessionModelDeltaToPreviewFrame>): void => {
    previewSeq += 1;
    previewTail.push({ seq: previewSeq, frame });
    if (previewTail.length > PREVIEW_TAIL_MAX) {
      previewTail.splice(0, previewTail.length - PREVIEW_TAIL_MAX);
    }
  };
  // The durable lane: the SAME reader the desktop serves, over the same
  // session_events rows this composition's projections append to.
  const eventReader = new SessionEventReader({ store: stores.sessions });

  // LANE ADMISSION (restart reconciliation): the pump's schedule phase
  // (SessionAdvance → reconcileAuthorization) must NEVER run before a live
  // owner session exists — with no owner the execution port honestly reads
  // `missing_service`, and reconcileAuthorization would treat that as a
  // revocation and CANCEL the durable run a restart is supposed to recover.
  // The lane therefore begins (interval + first kick) only once the local owner
  // resolves live — through this wrapper every chat-lane identity resolution
  // passes — or an explicit `begin()` from a successful bootstrap.
  let beginLane: () => void = () => undefined;
  const resolveOwnerLive = async (): Promise<TrustedLocalOwnerView | null> => {
    const localOwner = await resolveOwner();
    if (localOwner !== null) beginLane();
    return localOwner;
  };

  // The enterprise federation registrar (phase 5d): the SAME shared
  // `LocalConnectedModels` the desktop local host composes, over the SAME
  // account-connection links and device-trust credentials the
  // `account.connection.*` entries drive. The actor is resolved LIVE on every
  // registrar call — through the same identity authority wrapper the chat
  // lane uses — so a revoked or expired session immediately loses enterprise
  // model authority, exactly like its personal authority. Null on hosts
  // without the connection lane: the composition below then stays
  // personal-local (no degraded enterprise stand-in).
  const connectedModels =
    connections === null
      ? null
      : new LocalConnectedSpeechModels({
          dialSpeech:
            dialSpeech ??
            (async () => {
              throw new Error('speech_transport_unavailable');
            }),
          links: connections.links,
          credentials: connections.credentials,
          actor: async () => {
            const localOwner = await resolveOwnerLive();
            if (localOwner === null) return null;
            const owner = localOwner.scope;
            if (owner === null) return null;
            return {
              tenantId: owner.tenantId,
              userId: owner.userId,
              ownerId: localOwner.ownerId
            };
          }
        });

  // The run service composes once, on the first submission after bootstrap —
  // the desktop `resolveAgent` lifetime: `null` until an owner user exists,
  // and every port layered over it keeps refusing `missing_service` then.
  // Construction is SINGLE-FLIGHT: concurrent callers join one in-flight
  // initialization (two live services would mean two claim loops over one
  // ledger), a no-owner outcome is not memoized (the next call retries —
  // bootstrap may land between passes), and once `fence()` ran composition
  // is FROZEN at whatever exists: closing can never mint a fresh unfenced
  // service out of a late submission racing the shutdown.
  let harness: Awaited<ReturnType<typeof openMobileHarness>> | null = null;
  let agent: AgentRunService | null = null;
  let agentInit: Promise<AgentRunService | null> | null = null;
  let closing = false;
  let suspended = false;
  let fencedAgent: Promise<void> | null = null;
  const resolveAgent = (): Promise<AgentRunService | null> => {
    if (suspended) return Promise.resolve(null);
    if (agent !== null || closing) return Promise.resolve(agent);
    if (agentInit === null) {
      agentInit = (async (): Promise<AgentRunService | null> => {
        try {
          const localOwner = await resolveOwnerLive();
          const owner = localOwner?.scope ?? null;
          if (owner === null) return null;
          const principal = { tenantId: owner.tenantId, userId: owner.userId };
          const scope = { tenantId: owner.tenantId, workspaceId: 'personal' };
          // The SAME target instance joins the service and the binding authority —
          // a binding can never seal a capability this runtime cannot execute. The
          // enterprise lane wraps BOTH seams exactly like the desktop composition:
          // `composeClient` federates `connected/…` identifiers through the real
          // device-model wire (per-call connection + credential re-resolution,
          // semantic digest verification, remote 401 → durable connection finish),
          // and `modelAuthority` resolves `connected/…` identifiers plus the
          // preferred-enterprise default when no personal default resolves — the
          // SAME registrar instance on both seams, so admission, binding and
          // dispatch agree on one enterprise authority.
          const target = createPersonalLocalModelTarget({
            store: stores.catalog,
            ...(connectedModels !== null
              ? {
                  composeClient: (local, governance) => connectedModels.client(local, governance)
                }
              : {}),
            credentials: stores.credentials,
            principal
          });
          const resolver = createPersonalLocalSubmissionResolver({
            catalog: stores.catalog,
            credentials: stores.credentials,
            ...(connectedModels !== null
              ? {
                  modelAuthority: connectedModels.authority(
                    modelAuthorityOf(
                      stores.catalog,
                      new PersonalLocalModelAccessPolicy(stores.catalog, async (principal) => [
                        principal
                      ]),
                      stores.credentials
                    ),
                    stores.catalog
                  )
                }
              : {}),
            // Account liveness through the identity authority itself: the live
            // session's REAL owner-user projection (status from the persisted row,
            // never assumed). Any other subject honestly reads null → the
            // authority's own `account_disabled` refusal.
            identity: {
              getUser: async (userId: string) => {
                const live = await resolveOwnerLive();
                return live !== null && live.scope !== null && live.scope.userId === userId
                  ? { status: live.scope.status }
                  : null;
              }
            },
            ...(runtimeOptions.components ? { components: runtimeOptions.components } : {}),
            pluginEnabled: async () => true,
            targets: [target, toolTarget],
            scope
          });
          harness = await openMobileHarness({
            driver,
            stores,
            ledger,
            tools,
            target: toolTarget,
            instructions: resolver,
            now,
            permissions,
            capabilityCatalog: permissionCatalog,
            messages,
            memory: runtimeOptions.memory,
            onUnhandledRejection: runtimeOptions.onUnhandledRejection,
            client: createPersonalLocalModelClient({
              store: stores.catalog,
              credentials: stores.credentials,
              principal,
              ...(connectedModels
                ? {
                    composeClient: (local, governance) => connectedModels.client(local, governance)
                  }
                : {})
            }),
            publish: (frame) => {
              previewHub.publish(frame);
              recordPreview(frame);
            }
          });
          const service = new AgentRunService({
            defaultExecutionKind: () => 'harness',
            store: stores.runs,
            targets: [target, toolTarget],
            approvalPolicy: withCapabilityApprovalPolicy(
              {
                waiver: async ({ capabilityId }) =>
                  SESSION_INTERNAL_TOOLS.has(capabilityId) ? 'session-owned' : null
              },
              stores.runs,
              permissions
            ),
            resolver,
            // The authority IS the revalidator/instruction provider (its
            // class implements all three) — the same wiring the desktop
            // composition performs through its optional seams, minus the
            // optionality a differently-typed host variable needs.
            revalidator: {
              revalidateForDispatch: (claim) => resolver.revalidateForDispatch(claim)
            },
            instructions: {
              instructionsFor: (binding, context) => resolver.instructionsFor(binding, context),
              referenceFor: (...args) => resolver.referenceFor(...args)
            },
            authority: 'personal-local',
            scope,
            // The native clock owns every ledger decision (leases, deadlines,
            // recovery), exactly as the identity authority's clock does.
            now: () => new Date(now()),
            // US06 live assistant text: the ONE shared frame mapping; the hub
            // is droppable by contract and the committed projection repairs
            // misses.
            onSessionModelDelta: async (frame) => {
              const mapped = sessionModelDeltaToPreviewFrame(frame);
              previewHub.publish(mapped);
              recordPreview(mapped);
            }
          });
          agent = service;
          // A concurrent suspend/fence awaits agentInit and owns disposal.
          // Do not start an unobserved second disposal chain here.
          return service;
        } finally {
          agentInit = null;
        }
      })();
    }
    return agentInit;
  };

  // The REAL session execution port, layered lazily over the run service —
  // the desktop lazySessionExecution shape verbatim: pre-bootstrap refusals
  // retry on the NEXT call (never cached), and a created/duplicate run wakes
  // the pump so the durable admit converges immediately.
  let realPort: SessionExecutionPort | null = null;
  const portOf = async (): Promise<SessionExecutionPort | null> => {
    if (closing || suspended) return null;
    if (realPort !== null) return realPort;
    const service = await resolveAgent();
    // The lifecycle gate can close while lazy construction is pending.
    if (service === null || closing || suspended || service !== agent) return null;
    realPort = createAgentRunSessionExecutionPort({
      runs: service,
      runStore: stores.runs,
      workspaceId: 'personal',
      messages,
      // Model-only target: no native tool capabilities exist on this host,
      // and the port seals exactly what the targets declare — never more.
      nativeTools: tools.map((tool) => tool.id),
      session: {
        store: stores.sessions,
        admission
      }
    });
    return realPort;
  };
  const execution: SessionExecutionPort = {
    async preflight(input) {
      const port = await portOf();
      return port === null ? { ok: false, reason: 'missing_service' } : port.preflight(input);
    },
    async submitRun(input) {
      const port = await portOf();
      if (port === null) return { outcome: 'refused', reason: 'missing_service' };
      const outcome = await port.submitRun(input);
      if (outcome.outcome === 'created' || outcome.outcome === 'duplicate') {
        pump.kick();
      }
      return outcome;
    },
    async cancelRun(tenantId: string, runId: string) {
      const port = await portOf();
      if (port === null) return false;
      const canceled = await port.cancelRun(tenantId, runId);
      if (canceled) await harness?.orchestrator.cancelBridgedRun(runId);
      return canceled;
    },
    // Optional members of the frozen interface: absent ones would forward as
    // honest refusal/null; the real port implements both.
    async revalidateRun(tenantId: string, runId: string) {
      const port = await portOf();
      return (
        port?.revalidateRun?.(tenantId, runId) ?? {
          ok: false,
          reason: port === null ? 'missing_service' : 'revalidate_unavailable'
        }
      );
    },
    async runStatus(tenantId: string, runId: string) {
      const port = await portOf();
      return port?.runStatus?.(tenantId, runId) ?? null;
    }
  };

  // The service's kick and the port's wake both target the pump; the pump is
  // created after the service (its schedule lane advances the service), so a
  // late-bound kick holder closes the cycle.
  let kickLoop: () => void = () => undefined;
  const service = new SessionService({
    store: stores.sessions,
    admission,
    execution,
    now: () => new Date(now()),
    kick: () => kickLoop()
  });

  // A scheduled input already has a durable receipt. Delivery may still be
  // opening the model connection when the renderer's request deadline expires.
  const localDeliveries = new Set<Promise<ServiceSubmitResult>>();
  const submitLocalInput: TrustedChatServices['submitLocalInput'] = (scope, actor, body) =>
    new Promise((resolve, reject) => {
      const delivery = service.submit(scope, actor, body, undefined, resolve);
      localDeliveries.add(delivery);
      void delivery.then(resolve, reject).finally(() => localDeliveries.delete(delivery));
    });

  // The single-flight loop: SessionAdvance + SessionScheduler claim queued
  // input, submit the run, then recover and dispatch its model-call intents
  // in the SAME pass — over the same SQLite run-ledger facts twin the
  // desktop reads (T11). Goals ride the same sessions store; skill display
  // metadata stays honestly unpinned (no skills owner on this host).
  const loop = createPersonalLocalSessionLoop({
    runs: {
      recover: async (limit?: number) => {
        const service = await resolveAgent();
        if (!service) return 0;
        let count = await service.recover(limit);
        if (harness) {
          for (const runId of await harness.decisions.readyRunIds())
            await harness.router.route(runId);
          count += await harness.router.adopt(limit);
        }
        return count;
      },
      dispatchReady: async (limit?: number) => {
        const service = await resolveAgent();
        return service === null ? 0 : service.dispatchReady(limit);
      }
    },
    service,
    admission,
    store: stores.sessions,
    goals: stores.sessions,
    unref: false,
    steer: createSessionSteerDelivery({
      getRun: (id) => stores.runs.getRun(id),
      legacy: () => agent,
      bridge: {
        deliver: async (...args) => (harness ? harness.orchestrator.deliver(...args) : false)
      }
    }),
    runFacts: createSqliteRunFactsPort({
      runs: stores.runs,
      ledger,
      approvals: {
        listApprovals: async (id) => (harness ? harness.approvals.listApprovals(id) : [])
      }
    })
  });
  const pump = {
    ...loop,
    kick: () => driver.independentWork(() => loop.kick()),
    start: () => driver.independentWork(() => loop.start()),
    resume: () => driver.independentWork(() => loop.resume())
  };
  kickLoop = () => pump.kick();

  // The close-time lane (documented on TrustedChatServices): the fence runs
  // the run service's process-shutdown authority SYNCHRONOUSLY (closing flag
  // + controller aborts) before anything is disposed — including a service
  // still under SINGLE-FLIGHT construction, which the fence waits for and
  // fences too; quiesce then stops the admission ticks and awaits both the
  // in-flight pass and the background dispatch chains `pump.stop` alone
  // never owns.
  const fence = (): Promise<void> => {
    if (fencedAgent) return fencedAgent;
    closing = true;
    realPort = null;
    fencedAgent = (async (): Promise<void> => {
      const composed = agent ?? (await agentInit?.catch(() => null)) ?? null;
      await Promise.all([composed?.quiesce({ abort: true }), harness?.close()]);
    })().catch((error) => {
      fencedAgent = null;
      throw error;
    });
    return fencedAgent;
  };
  const quiesce = async (): Promise<void> => {
    const fenced = fence();
    await pump.stop();
    await fenced;
    await Promise.allSettled(localDeliveries);
  };
  // LANE ADMISSION (see resolveOwnerLive): the interval and the first kick
  // arm ONLY once a live owner exists — never at open, or a restart's first
  // schedule pass would run before the local owner session is re-established and
  // revoke the very runs it exists to recover. Once begun, interval passes
  // keep recovery converging (the desktop starts and kicks its loop the same
  // way); every pass is single-flight, so ticks can never stack. The interval
  // needs the realm timer facility — on a host without it (an ABI 1.0 shell
  // that injects no timers) convergence stays kick-driven only: submissions
  // still settle durably through the same single pass, honestly without
  // background ticks.
  let laneBegun = false;
  const begin = (): void => {
    if (laneBegun || suspended || closing) return;
    laneBegun = true;
    if (typeof (globalThis as { setInterval?: unknown }).setInterval === 'function') {
      pump.start();
    }
    pump.kick();
  };
  beginLane = begin;
  const suspend = async (): Promise<void> => {
    suspended = true;
    // The port captures a specific service generation. A resumed lane must
    // bind to its new service, never retain the disposed generation.
    realPort = null;
    // Stop new ticks now, then abort active dispatch before waiting for the
    // pass to drain. A stalled native stream can otherwise hold pause forever.
    const paused = pump.pause();
    const composed = agent ?? (await agentInit);
    await Promise.all([paused, composed?.quiesce({ abort: true }), harness?.close()]);
    await Promise.allSettled(localDeliveries);
    agent = null;
    harness = null;
    laneBegun = false;
  };
  const resume = (): void => {
    pump.resume();
    suspended = false;
    begin();
  };

  // The poll the bridge lane drives: durable page + preview tail in ONE
  // settlement. Ownership is checked against the session row with the SAME
  // verdict split the desktop readRole answers: missing/tombstoned → 404,
  // foreign owner → 403 — typed verdicts the transport maps to the honest
  // status/code, never a generic trusted_entry_failed 503.
  const pollEvents = async (input: {
    sessionId: string;
    cursor?: string;
    previewSeq?: number;
    limit?: number;
    from?: 'head';
  }) => {
    const owned = await readOwnedSession(input.sessionId);
    if (!owned.ok) return owned.refusal;
    await pump.refreshActivity(owned.scope, input.sessionId);
    const owner = { tenantId: owned.scope.tenantId };
    const access = owned.access;
    // Stream-lane start (`from: 'head'`): the cursor the desktop stream route
    // mints at the durable head — a reader that loads its item snapshot after
    // subscribing must not replay the whole log first.
    const cursor =
      input.from === 'head' && input.cursor === undefined
        ? await eventReader.cursorAt(
            { tenantId: owner.tenantId },
            input.sessionId,
            access,
            // The first event has seq 0; an empty log starts at -1.
            owned.record.nextEventSeq - 1
          )
        : input.cursor;
    const page = await eventReader.page({ tenantId: owner.tenantId }, input.sessionId, access, {
      ...(cursor !== undefined ? { cursor } : {}),
      limit: Math.min(Math.max(input.limit ?? 50, 1), 100)
    });
    const after = input.from === 'head' ? previewSeq : (input.previewSeq ?? 0);
    const mine = previewTail.filter(
      (entry) => entry.seq > after && entry.frame.sessionId === input.sessionId
    );
    // Ordered bounded delivery from the cursor: the OLDEST pending frames go
    // first and `nextPreviewSeq` advances only past frames actually DELIVERED
    // — frames carry incremental deltas, so a newest-only slice would skip
    // early text with no way back. `previewPending` tells the client another
    // immediate poll drains more; `previewsTruncated` reports ring overflow
    // PAST the cursor (evicted before delivery): the client resyncs from the
    // committed projection instead of silently rendering a hole.
    const batch = mine.slice(0, PREVIEW_BATCH_MAX);
    const previews = batch.map((entry) => ({ seq: entry.seq, frame: entry.frame }));
    const previewsTruncated =
      previewTail.length > 0 &&
      previewTail[0]!.seq > after + 1 &&
      mine.length > 0 &&
      mine[0]!.seq > after + 1;
    return boundedNativeEventPage({
      events: page.events,
      cursor: page.cursor,
      resyncRequired: page.resyncRequired,
      policyRevision: page.policyRevision,
      previews,
      afterPreview: after,
      previewPending: mine.length > batch.length,
      previewsTruncated,
      cursorAt: (seq) => eventReader.cursorAt(owned.scope, input.sessionId, access, seq)
    });
  };

  // The item projection the items lane advances — the SAME class the desktop
  // items route advances before every read (created once; advance is
  // idempotent reconciliation over the durable log).
  const itemProjection = new SessionItemProjection({ store: stores.sessions });

  // Ownership with the desktop readRole verdict split: missing/tombstoned →
  // 404 session_not_found, foreign owner → 403 permission_denied, no live
  // owner → 403 (nothing is readable for this local owner; the entries normally
  // refuse earlier through requireActor). Every owner read below shares this
  // one honest verdict.
  const readOwnedSession = async (
    sessionId: string
  ): Promise<
    | {
        ok: true;
        scope: { tenantId: string };
        record: TrustedSessionRecord;
        userId: string;
        access: NonNullable<ReturnType<typeof readingPositionOf>>;
      }
    | { ok: false; refusal: TrustedSessionReadRefusal }
  > => {
    const localOwner = await resolveOwnerLive();
    const owner = localOwner?.scope ?? null;
    if (owner === null) return { ok: false, refusal: sessionForbidden() };
    const scope = { tenantId: owner.tenantId };
    const record = await stores.sessions.getSession(scope, sessionId);
    if (record === null || record.lifecycle === 'tombstoned') {
      return { ok: false, refusal: sessionNotFound() };
    }
    if (record.ownerId !== owner.userId) {
      return { ok: false, refusal: sessionForbidden() };
    }
    const access = readingPositionOf(
      record,
      await stores.sessions.listMemberships(scope, sessionId),
      'human',
      owner.userId
    );
    if (!access) return { ok: false, refusal: sessionForbidden() };
    return { ok: true, scope, record, userId: owner.userId, access };
  };

  // The authoritative detail page the shared SessionPage loads first: the
  // SAME inputs/liveRun/eventHead the desktop GET /sessions/:id serves. Fork
  // origin, external-agent source/history and personal companion are absent
  // here. Project membership comes from the same authorized SQLite owner.
  const readDetail = async (input: {
    sessionId: string;
    afterInputSeq?: number;
    limit?: number;
    pendingOnly?: boolean;
  }) => {
    const owned = await readOwnedSession(input.sessionId);
    if (!owned.ok) return owned.refusal;
    return boundedNativeSnapshot(async (limit) => {
      // A page must not acknowledge events newer than the facts it read.
      // In particular, settlement during this read requires another detail
      // refresh instead of preserving an earlier liveRun at the settled head.
      const eventHead = await stores.sessions.eventHead(owned.scope, input.sessionId);
      const current = await readOwnedSession(input.sessionId);
      if (!current.ok) return current.refusal;
      const { scope, record } = current;
      const inputs = await admission.listInputs(scope, input.sessionId, {
        pendingOnly: input.pendingOnly === true,
        afterSeq: Math.max(input.afterInputSeq ?? 0, current.access.historyFromInputSeq - 1, 0),
        limit,
        withAuthorityCeiling: true
      });
      const lastAuthorityInput = (
        await admission.listInputs(scope, input.sessionId, {
          afterSeq: record.nextInputSeq - 2,
          historyFromInputSeq: current.access.historyFromInputSeq,
          limit: 1,
          withAuthorityCeiling: true
        })
      )[0];
      const taskModeOf = (ceiling: unknown) =>
        (ceiling as { executionOptions?: { taskMode?: string } } | null | undefined)
          ?.executionOptions?.taskMode;
      const liveRun = await admission.liveRootRun(scope, input.sessionId);
      const projectIds = await projects.sessionProjects(
        { tenantId: scope.tenantId, userId: current.userId },
        [record.id]
      );
      return {
        session: {
          id: record.id,
          // The mode the next send continues from — the same desktop derivation.
          lastTaskMode: lastAuthorityInput
            ? ((await service.turnTaskMode(
                scope,
                lastAuthorityInput,
                current.access.historyFromInputSeq
              )) ?? null)
            : null,
          sessionPreset: await recordedSessionPreset(
            admission,
            record,
            current.userId,
            current.access.historyFromInputSeq,
            lastAuthorityInput
          ),
          projectId: projectIds[record.id] ?? null,
          title: record.title,
          lifecycle: record.lifecycle,
          revision: record.revision,
          controlRevision: record.controlRevision,
          policyRevision: record.policyRevision,
          stopEpoch: record.stopEpoch,
          dispatchPaused: record.dispatchPaused ?? false,
          mainRunId: record.mainRunId,
          createdAt: record.createdAt.toISOString(),
          updatedAt: record.updatedAt.toISOString()
        },
        role: 'owner',
        liveRun,
        hasMoreInputs: inputs.length === limit,
        inputs: inputs.map((row) => ({
          taskMode: taskModeOf(row.authorityCeiling) ?? null,
          id: row.id,
          inputSeq: row.inputSeq,
          kind: row.kind,
          text:
            typeof row.content === 'string'
              ? row.content
              : ((row.content as { text?: string } | null)?.text ?? ''),
          attachmentVersionIds: row.attachmentVersionIds,
          status: row.status,
          targetRunId: row.targetRunId,
          claim: row.claim,
          questionContinuation:
            answerContinuationOf(
              {
                type: row.actorType,
                id: row.actorId,
                authorityCeiling: row.authorityCeiling
              },
              row.content
            ) ?? null,
          blockedReason: row.blockedReason,
          createdAt: row.createdAt.toISOString()
        })),
        eventHead
      };
    }, input.limit ?? 100);
  };

  const readItems = async (input: {
    sessionId: string;
    after?: number;
    before?: number;
    limit?: number;
  }) => {
    const owned = await readOwnedSession(input.sessionId);
    if (!owned.ok) return owned.refusal;
    const { scope, record } = owned;
    const access = owned.access;
    // Items must never trail the log the client just paged through: advance
    // the rebuildable projection BEFORE reading (the desktop items route's
    // invariant, over the same projection class and store).
    const projected = await itemProjection.advance(scope, input.sessionId);
    return boundedNativeSnapshot(async (limit) => {
      const page = await eventReader.items(scope, input.sessionId, access, stores.sessions, {
        ...(input.after !== undefined ? { afterSeq: input.after } : {}),
        ...(input.before !== undefined ? { beforeSeq: input.before } : {}),
        limit
      });
      return {
        items: await stores.hydrateItems(scope, page.items),
        through:
          input.before !== undefined ? Math.max(page.through, projected.throughSeq) : page.through,
        hasMore: page.hasMore,
        ...(page.before !== undefined ? { before: page.before } : {}),
        policyRevision: record.policyRevision,
        cursor: await eventReader.cursorAt(scope, input.sessionId, access, projected.throughSeq)
      };
    }, input.limit ?? 100);
  };

  const authorizeResultTransfer = async (
    entry: string,
    payload: unknown
  ): Promise<null | (() => Promise<void>)> => {
    if (
      !['session.events.poll', 'session.items', 'session.detail', 'run.approvals'].includes(entry)
    )
      return null;
    // Reading retains the existing identifier contract; allocation remains v7.
    const raw = z
      .object({ sessionId: z.string().min(1).optional(), runId: z.string().min(1).optional() })
      .parse(payload);
    const fingerprint = async () => {
      const localOwner = await resolveOwnerLive();
      if (!localOwner?.scope || closing)
        throw new TrustedEntryFailure('trusted_entry_failed', 'result_transfer_authority_changed');
      let sessionId = raw.sessionId;
      let approvalState: unknown = null;
      if (entry === 'run.approvals') {
        if (!raw.runId)
          throw new TrustedEntryFailure('trusted_payload_invalid', 'invalid result transfer scope');
        const run = await stores.runs.getRun(raw.runId);
        if (
          !run ||
          run.tenantId !== localOwner.scope.tenantId ||
          run.input.principal?.subject.kind !== 'user' ||
          run.input.principal.subject.id !== localOwner.scope.userId ||
          (run.input.sessionContext && !(await stores.runs.revalidateSessionRun(run.id)).ok)
        )
          throw new TrustedEntryFailure(
            'trusted_entry_failed',
            'result_transfer_authority_changed'
          );
        sessionId = run.input.sessionContext?.sessionId;
        await resolveAgent();
        const calls = await stores.runs.listCalls(run.id);
        approvalState = {
          status: run.status,
          generation: run.leaseGeneration,
          barrier: run.barrier,
          legacy: calls
            .filter((call) => call.approval)
            .map((call) => ({
              id: call.id,
              generation: call.generation,
              status: call.status,
              approval: call.approval
            })),
          native: (await harness!.approvals.listApprovals(run.id)).map(
            ({ callId, argumentsDigest, status, expiresAt, decidedAt }) => ({
              callId,
              argumentsDigest,
              status,
              expiresAt,
              decidedAt,
              expired: Date.parse(expiresAt) <= now()
            })
          )
        };
      }
      if (!sessionId)
        throw new TrustedEntryFailure('trusted_entry_failed', 'result_transfer_scope_missing');
      const owned = await readOwnedSession(sessionId);
      if (!owned.ok)
        throw new TrustedEntryFailure('trusted_entry_failed', 'result_transfer_authority_changed');
      const position = readingPositionOf(
        owned.record,
        await stores.sessions.listMemberships(owned.scope, sessionId),
        'human',
        owned.userId
      );
      if (!position)
        throw new TrustedEntryFailure('trusted_entry_failed', 'result_transfer_authority_changed');
      return sha256Hex(
        JSON.stringify({
          ownerId: localOwner.ownerId,
          tenantId: owned.scope.tenantId,
          userId: owned.userId,
          sessionId,
          sessionOwnerId: owned.record.ownerId,
          policyRevision: owned.record.policyRevision,
          lifecycle: owned.record.lifecycle,
          position,
          approvalState
        })
      );
    };
    const expected = await fingerprint();
    return async () => {
      if ((await fingerprint()) !== expected)
        throw new TrustedEntryFailure('trusted_entry_failed', 'result_transfer_authority_changed');
    };
  };

  return {
    authorizeResultTransfer,
    registerDeviceCapabilities: (definitions) => permissionCatalog.register(definitions),
    permissions,
    get memoryCalls() {
      return harness?.memoryCalls;
    },
    memorySelection: {
      async select(...args) {
        await resolveAgent();
        if (closing || !harness?.memorySelection) throw new Error('context_policy_unavailable');
        return harness.memorySelection.select(...args);
      }
    },
    peerControlEntries: (peerAccess) =>
      buildTrustedControlEntries({
        resolveOwner,
        stores: () => stores,
        now,
        peerAccess,
        runtime: async () => {
          await resolveAgent();
          return harness;
        },
        refresh: (tenantId, sessionId) => pump.refreshActivity({ tenantId }, sessionId),
        kick: () => pump.kick()
      }),
    controlEntries: new Map([
      ...buildTrustedCapabilityEntries(permissions, resolveOwnerLive),
      ...buildTrustedControlEntries({
        resolveOwner,
        stores: () => stores,
        now,
        runtime: async () => {
          await resolveAgent();
          return harness;
        },
        refresh: (tenantId, sessionId) => pump.refreshActivity({ tenantId }, sessionId),
        kick: () => pump.kick()
      })
    ]),
    admission,
    service,
    submitLocalInput,
    previewHub,
    pump,
    stores,
    connectedModels,
    fence,
    quiesce,
    suspend,
    resume,
    begin,
    pollEvents,
    readDetail,
    readItems
  };
}

// -- view sanitation ---------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function failInvalid(detail: string): never {
  throw new TrustedEntryFailure('trusted_payload_invalid', detail);
}

const TOKEN_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const SESSION_ID_PATTERN = /^[0-9a-f][0-9a-f-]{7,63}$/u;
const TEXT_MAX = 100_000;

/** null and absent mean the same thing for every optional field (3-layer rule). */
function optionalString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string') failInvalid(`${key} must be a string when present`);
  return value;
}

function requireToken(payload: Record<string, unknown>, key: string): string {
  const value = optionalString(payload, key);
  if (value === undefined || !TOKEN_PATTERN.test(value)) {
    failInvalid(`${key} is required and must be a bounded token string`);
  }
  return value;
}

function optionalSessionId(payload: Record<string, unknown>): string | undefined {
  const value = optionalString(payload, 'sessionId');
  if (value === undefined) return undefined;
  if (!SESSION_ID_PATTERN.test(value)) failInvalid('sessionId must be an entity id');
  return value;
}

// -- the entries -------------------------------------------------------------

/**
 * Builds the chat admission entries. `services` is a GETTER (the engine may
 * suspend/close between calls); `resolveOwner` revalidates the live
 * session on EVERY call — the actor is always derived from the identity
 * authority, never from the payload.
 */
export function buildTrustedChatEntries(
  services: () => TrustedChatServices,
  resolveOwner: () => Promise<TrustedLocalOwnerView | null>,
  workspaceId: string,
  authority?: () => Promise<SessionActorRef['authorityCeiling']>
): Map<string, TrustedEntryHandler> {
  const requireActor = async (): Promise<{
    tenantId: string;
    userId: string;
    actor: SessionActorRef;
  }> => {
    const localOwner = await resolveOwner();
    if (localOwner === null) {
      throw new TrustedEntryFailure(
        'trusted_entry_failed',
        'no live local owner session; bootstrap first'
      );
    }
    if (localOwner.scope === null) {
      throw new TrustedEntryFailure(
        'trusted_entry_failed',
        'the local owner has no user scope; the conversation slice requires one'
      );
    }
    return {
      tenantId: localOwner.scope.tenantId,
      userId: localOwner.scope.userId,
      actor: {
        type: 'human',
        id: localOwner.scope.userId,
        ...(authority ? { authorityCeiling: await authority() } : {})
      }
    };
  };

  const sessionDraftCreate: TrustedEntryHandler = async (payload) => {
    if (payload !== null && payload !== undefined) {
      failInvalid('session.draft.create takes no payload');
    }
    const { tenantId, actor } = await requireActor();
    const draft = await services().service.createDraft(tenantId, actor);
    return {
      draftId: draft.draftId,
      submissionToken: draft.submissionToken,
      expiresAt: draft.expiresAt
    };
  };

  const sessionInputSubmit: TrustedEntryHandler = async (raw) => {
    if (!isObject(raw)) failInvalid('session.input.submit requires an object payload');
    // The ONE canonical parser (the SAME zod contract the desktop API route
    // validates against): every supported field is admitted, every
    // cross-field rule (steer targets, content presence, debug isolation,
    // external-agent exclusivity, unique skills/agents) is enforced HERE at
    // the boundary, and NOTHING is stripped or defaulted. `kind` is REQUIRED
    // (the shared composer always sends it; there is no pre-v1.5 submit wire
    // to default for), and text is uncapped by policy — the 256 KiB
    // whole-envelope budget is the honest wire bound.
    const parsed = sessionSubmissionRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path?.length ? ` at ${issue.path.join('.')}` : '';
      failInvalid(
        `session.input.submit failed the canonical submission contract${where}: ${issue?.message ?? 'unknown'}`
      );
    }
    const submission = parsed.data;
    // The SAME admission normalization the desktop route performs after its
    // canonical parse (apps/api/src/sessions.ts): interactions are answered
    // through their own owner (a block cannot claim a response credential),
    // text is derived from whichever content shape carried it, and the run
    // body seals ONE content object + merged attachment ids — one canonical
    // semantic path, not a mobile variant.
    const blocks = Array.isArray(submission.content) ? submission.content : [];
    if (blocks.some((block) => block.type === 'interaction_response')) {
      failInvalid('interaction responses are submitted through their own interaction owner');
    }
    const blockText = blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    const contentObject = Array.isArray(submission.content) ? undefined : submission.content;
    const text =
      submission.text ??
      (Array.isArray(submission.content) ? blockText : contentObject?.text) ??
      '';
    if (
      !text.trim() &&
      !(submission.kind === 'steer' && (contentObject?.annotations?.length ?? 0) > 0)
    ) {
      failInvalid('session.input.submit input content is empty');
    }
    const normalized = {
      ...submission,
      text,
      content: {
        text,
        ...(contentObject?.annotations?.length ? { annotations: contentObject.annotations } : {})
      },
      attachmentVersionIds: [
        ...new Set([
          ...submission.attachmentVersionIds,
          ...blocks.filter((block) => block.type === 'attachment').map((block) => block.versionId)
        ])
      ]
    };
    const { tenantId, actor } = await requireActor();
    // The full canonical body forwards VERBATIM: plugins/connectors/skills/
    // resources/documents/external agents are refused by the REAL preflight
    // authority (null plugin/skill/service authorities compose the honest
    // typed verdicts) — never silently dropped here. The service's own typed
    // verdict crosses unsoftened.
    const chat = services();
    const scope = { tenantId, workspaceId };
    // Remote access keeps its authorization/commit guard until delivery settles.
    const result = authority
      ? await chat.service.submit(scope, actor, normalized)
      : await chat.submitLocalInput(scope, actor, normalized);
    if (!result.ok) {
      // The service's OWN typed verdict, verbatim — the entry invents no
      // policy and never softens a refusal into success.
      return { ok: false, code: result.code, status: result.status, message: result.message };
    }
    return {
      ok: true,
      sessionId: result.sessionId,
      inputId: result.inputId,
      inputSeq: result.inputSeq,
      disposition: result.disposition,
      cursor: result.cursor,
      replayed: result.replayed
    };
  };

  const sessionSubmissionStatus: TrustedEntryHandler = async (raw) => {
    if (!isObject(raw)) failInvalid('session.submission.status requires { token }');
    for (const key of Object.keys(raw)) {
      if (key !== 'token') failInvalid('session.submission.status accepts only a token field');
    }
    const token = requireToken(raw, 'token');
    const { tenantId, userId } = await requireActor();
    return services().service.submissionStatus(tenantId, userId, token);
  };

  const sessionControl: TrustedEntryHandler = async (raw) => {
    if (!isObject(raw)) failInvalid('session.control requires an object payload');
    const allowed = [
      'sessionId',
      'controlToken',
      'action',
      'expectedControlRevision',
      'inputId',
      'targetRunId',
      'text',
      'scope',
      'beforeInputId'
    ];
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) {
        failInvalid(
          'session.control accepts only sessionId/controlToken/action/expectedControlRevision/inputId/targetRunId/text/scope/beforeInputId'
        );
      }
    }
    const sessionId = optionalSessionId(raw);
    if (sessionId === undefined) failInvalid('session.control requires sessionId');
    const controlToken = requireToken(raw, 'controlToken');
    const action = optionalString(raw, 'action');
    if (
      action === undefined ||
      ![
        'stop',
        'continue',
        'cancel_queued',
        'edit_queued',
        'steer_queued',
        'send_queued',
        'reorder_queued'
      ].includes(action)
    ) {
      failInvalid(
        'session.control action must be stop, continue, cancel_queued, edit_queued, steer_queued, send_queued or reorder_queued'
      );
    }
    const expectedControlRevision = raw['expectedControlRevision'];
    if (
      expectedControlRevision !== undefined &&
      expectedControlRevision !== null &&
      (!Number.isSafeInteger(expectedControlRevision) || (expectedControlRevision as number) < 0)
    ) {
      failInvalid('session.control expectedControlRevision must be a non-negative integer');
    }
    const inputId = optionalString(raw, 'inputId');
    if (inputId !== undefined && !TOKEN_PATTERN.test(inputId)) {
      failInvalid('session.control inputId must be a bounded id string');
    }
    const targetRunId = optionalString(raw, 'targetRunId');
    if (
      action === 'steer_queued' &&
      (!targetRunId ||
        !TOKEN_PATTERN.test(targetRunId) ||
        !inputId ||
        expectedControlRevision == null)
    )
      failInvalid(
        'session.control steer_queued requires inputId, targetRunId and expectedControlRevision'
      );
    const text = optionalString(raw, 'text');
    if (text !== undefined && (text.trim().length === 0 || text.length > TEXT_MAX)) {
      failInvalid('session.control text must be 1..100000 characters when present');
    }
    const scope = optionalString(raw, 'scope');
    if (scope !== undefined && scope !== 'session' && scope !== 'run') {
      failInvalid('session.control scope must be session or run');
    }
    if (['cancel_queued', 'edit_queued'].includes(action!) && inputId === undefined) {
      failInvalid('session.control requires inputId for cancel_queued/edit_queued');
    }
    if (action === 'edit_queued' && text === undefined) {
      failInvalid('session.control requires text for edit_queued');
    }
    if (
      (action === 'send_queued' || action === 'reorder_queued') &&
      (!inputId || expectedControlRevision == null)
    )
      failInvalid(`session.control ${action} requires inputId and expectedControlRevision`);
    // Omitted or null both mean the end of the queue.
    const beforeInputId = optionalString(raw, 'beforeInputId');
    if (
      action === 'reorder_queued' &&
      beforeInputId !== undefined &&
      !TOKEN_PATTERN.test(beforeInputId)
    )
      failInvalid('session.control beforeInputId must be a bounded id string or null');
    const { tenantId, actor } = await requireActor();
    const result = await services().service.control({ tenantId }, actor, sessionId, {
      controlToken,
      action: action as Parameters<SessionService['control']>[3]['action'],
      ...(expectedControlRevision !== undefined && expectedControlRevision !== null
        ? { expectedControlRevision: expectedControlRevision as number }
        : {}),
      ...(inputId ? { inputId } : {}),
      ...(targetRunId ? { targetRunId } : {}),
      ...(text ? { text } : {}),
      ...(action === 'reorder_queued' ? { beforeInputId: beforeInputId ?? null } : {}),
      ...(scope ? { scope: scope as 'session' | 'run' } : {})
    });
    if (!result.ok) {
      return { ok: false, code: result.code, status: result.status, message: result.message };
    }
    return {
      ok: true,
      outcome: result.outcome,
      runId: result.runId,
      controlRevision: result.controlRevision,
      stopEpoch: result.stopEpoch
    };
  };

  const sessionEventsPoll: TrustedEntryHandler = async (raw) => {
    if (!isObject(raw)) failInvalid('session.events.poll requires an object payload');
    const allowed = ['sessionId', 'cursor', 'previewSeq', 'limit', 'from'];
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) {
        failInvalid('session.events.poll accepts only sessionId/cursor/previewSeq/limit/from');
      }
    }
    const sessionId = optionalSessionId(raw);
    if (sessionId === undefined) failInvalid('session.events.poll requires sessionId');
    const from = optionalString(raw, 'from');
    if (from !== undefined && from !== 'head') {
      failInvalid('session.events.poll from must be head when present');
    }
    const cursor = optionalString(raw, 'cursor');
    if (cursor !== undefined && (cursor.length === 0 || cursor.length > 512)) {
      failInvalid('session.events.poll cursor must be a bounded non-empty string');
    }
    const previewSeq = raw['previewSeq'];
    if (
      previewSeq !== undefined &&
      previewSeq !== null &&
      (!Number.isSafeInteger(previewSeq) || (previewSeq as number) < 0)
    ) {
      failInvalid('session.events.poll previewSeq must be a non-negative integer');
    }
    const rawLimit = raw['limit'];
    if (
      rawLimit !== undefined &&
      rawLimit !== null &&
      (!Number.isSafeInteger(rawLimit) || (rawLimit as number) < 1 || (rawLimit as number) > 100)
    ) {
      failInvalid('session.events.poll limit must be an integer between 1 and 100');
    }
    await requireActor();
    const outcome = await services().pollEvents({
      sessionId,
      ...(cursor !== undefined ? { cursor } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(previewSeq !== undefined && previewSeq !== null
        ? { previewSeq: previewSeq as number }
        : {}),
      ...(rawLimit !== undefined && rawLimit !== null ? { limit: rawLimit as number } : {})
    });
    // Missing/foreign session: the domain's OWN typed verdict (404/403) crosses
    // as the entry's result — the transport maps the honest status/code, never
    // a generic trusted_entry_failed the shared reader could only retry.
    if (isSessionReadRefusal(outcome)) return outcome;
    return outcome;
  };

  const sessionDetail: TrustedEntryHandler = async (raw) => {
    if (!isObject(raw)) failInvalid('session.detail requires { sessionId }');
    for (const key of Object.keys(raw)) {
      if (
        key !== 'sessionId' &&
        key !== 'afterInputSeq' &&
        key !== 'limit' &&
        key !== 'pendingOnly'
      ) {
        failInvalid('session.detail accepts only sessionId/afterInputSeq/limit/pendingOnly');
      }
    }
    const sessionId = optionalSessionId(raw);
    if (sessionId === undefined) failInvalid('session.detail requires sessionId');
    const optionalCount = (key: string): number | undefined => {
      const value = raw[key];
      if (value === undefined || value === null) return undefined;
      if (!Number.isSafeInteger(value) || (value as number) < 0) {
        failInvalid(`session.detail ${key} must be a non-negative integer when present`);
      }
      return value as number;
    };
    const afterInputSeq = optionalCount('afterInputSeq');
    const limit = optionalCount('limit');
    if (limit !== undefined && (limit < 1 || limit > 1000)) {
      failInvalid('session.detail limit must be an integer between 1 and 1000');
    }
    const pendingOnly = raw['pendingOnly'];
    if (pendingOnly !== undefined && pendingOnly !== null && typeof pendingOnly !== 'boolean') {
      failInvalid('session.detail pendingOnly must be a boolean when present');
    }
    await requireActor();
    const detail = await services().readDetail({
      sessionId,
      ...(afterInputSeq !== undefined ? { afterInputSeq } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(pendingOnly !== undefined && pendingOnly !== null
        ? { pendingOnly: pendingOnly as boolean }
        : {})
    });
    if (isSessionReadRefusal(detail)) return detail;
    return detail;
  };

  const sessionItems: TrustedEntryHandler = async (raw) => {
    if (!isObject(raw)) failInvalid('session.items requires { sessionId }');
    for (const key of Object.keys(raw)) {
      if (key !== 'sessionId' && key !== 'after' && key !== 'before' && key !== 'limit') {
        failInvalid('session.items accepts only sessionId/after/before/limit');
      }
    }
    const sessionId = optionalSessionId(raw);
    if (sessionId === undefined) failInvalid('session.items requires sessionId');
    const optionalCount = (key: string): number | undefined => {
      const value = raw[key];
      if (value === undefined || value === null) return undefined;
      if (!Number.isSafeInteger(value) || (value as number) < 0) {
        failInvalid(`session.items ${key} must be a non-negative integer when present`);
      }
      return value as number;
    };
    const after = optionalCount('after');
    const before = optionalCount('before');
    const limit = optionalCount('limit');
    if (limit !== undefined && (limit < 1 || limit > 1000)) {
      failInvalid('session.items limit must be an integer between 1 and 1000');
    }
    await requireActor();
    const page = await services().readItems({
      sessionId,
      ...(after !== undefined ? { after } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(limit !== undefined ? { limit } : {})
    });
    if (isSessionReadRefusal(page)) return page;
    return page;
  };

  return new Map<string, TrustedEntryHandler>([
    ['session.draft.create', sessionDraftCreate],
    ['session.input.submit', sessionInputSubmit],
    ['session.submission.status', sessionSubmissionStatus],
    ['session.control', sessionControl],
    ['session.events.poll', sessionEventsPoll],
    ['session.detail', sessionDetail],
    ['session.items', sessionItems],
    ...services().controlEntries
  ]);
}
