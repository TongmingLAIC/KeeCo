import {
  LOCAL_HOST_STARTUP_FAILURE,
  LOCAL_HOST_STARTUP_MESSAGE,
  type LocalHostProofPurpose,
  type LocalHostStartupFailure,
  type LocalHostStartupStage
} from '@keeco/contracts/local-browser-access';
import { startHost } from './host-composition.js';
import { bindSystemAudio } from './desktop-system-audio.js';
import type { DesktopPluginGate } from './desktop-system-plugins.js';
import { composeManagement } from './management.js';
import { mountModelCatalog } from './model-catalog-host.js';
import { openListener, type ListenScope } from './personal/listen.js';
import { composeBoot } from './personal/boot.js';
import { composeRuntime } from './personal/runtime.js';
import { composeIdentity } from './personal/identity.js';
import { composeHostServices } from './personal/host-services.js';
import { composeSessionResources } from './personal/session-resources.js';
import { composeApplications } from './personal/applications.js';
import { composeAgentRuntime } from './personal/agent-runtime.js';
import { composeSessionPlugins } from './personal/session-plugins.js';
import { composeRunLedger, composeRunRouting } from './personal/run-ledger.js';
import { composeRunOrchestration } from './run-orchestration.js';
import { mountSessionRoutes } from './personal/session-routes.js';
import { mountAccountRoutes } from './personal/account-routes.js';
import type { PersonalConnectionOptions } from '@keeco/plugins/composition/bindings/personal.connection';
import type { PersonalProducerOptions } from '@keeco/plugins/composition/bindings/personal.producer';

import { MaterialTransfer } from '@keeco/artifacts';
import { configPath, loadConfig, type AppConfig } from '@keeco/config';
import type { LocalRuntimeCapability } from '@keeco/contracts';
import {
  AgentRunOrchestrator,
  type BridgedRunRouter,
  type PersonalLocalExecutionPump
} from '@keeco/execution-plane';
import { LocalOwnerStore } from '@keeco/identity';
import {
  type SqlCompositionPublicationStore,
  type PersonalLocalRunLedgerServices
} from '@keeco/plugins';
import {
  type RepositoryCloneRunner,
  type RepositoryPushTransportFactory
} from '@keeco/plugins/composition/libraries/repository/index';
import { SessionPreviewHub } from '@keeco/session';
import {
  SecretsAccess,
  SecretsError,
  TrustedHostIdentity,
  nodeSecretsCrypto,
  type HostMasterKeyProvider,
  type SecretsCrypto
} from '@keeco/secrets';
import {
  DelegationBudgetRecovery,
  RemoteDelegationInitiator,
  RemoteDelegationService,
  type AccountClaimStore,
  type SqlDelegationInboxStore,
  SyncService,
  type DelegationBudgetLedgerPort,
  type RemoteDelegationExecutionPort,
  type SyncResourceKind,
  type SyncSelection,
  type SyncStatusViewer
} from '@keeco/session';
import type { SqliteDatabase } from '@keeco/storage/local';
import { type PersonalDataLayout } from '@keeco/storage/local';
import type { FastifyInstance } from 'fastify';
import { resolve as resolvePath } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { type LocalActor } from './app-core.js';

import { type DelegationTargetDirectory } from './delegation-transport.js';
import { createHostKeyProviderFromArgv } from './host-key-provider.js';
import { LocalMaintenanceSweep } from './local-maintenance.js';
import { openLocalPluginHost } from './local-plugin-platform.js';
import { type PlatformRuntime } from './runtime.js';
import {
  type OutboundDelegationCredentialSource,
  type OutboundEnrollmentEndpointSource
} from './local-delegation.js';

/**
 * Personal-local entrypoint (edge-cloud stage A, interfaces.md §6–§7).
 *
 * Thin by contract: it resolves the data layout, starts ONE composition
 * (platform + personal-local rows over the single SQLite owner), opens the
 * A02 identity store and the A03 data adapters that composition exposes, and
 * mounts the shared app-core HTTP base. It never imports app.ts, never builds
 * a PG-shaped service, and never fakes a capability: every domain the A1 slice
 * does not carry is reported `unavailable` with the reason that unlocks it.
 *
 * A2 swaps the run ports inside the composition (personal-local options) and
 * widens the mounted routes; this file's shape stays.
 */

export interface PersonalLocalRuntime {
  /** In-process authority for an embedding host; never exposed over HTTP. */
  issueLocalBootstrapProof(purpose?: LocalHostProofPurpose): string;
  readonly systemAudio?: DesktopPluginGate;
  readonly app: FastifyInstance;
  readonly runtime: PlatformRuntime;
  readonly pluginPlatform: Awaited<ReturnType<typeof openLocalPluginHost>> | undefined;
  readonly layout: PersonalDataLayout;
  readonly owners: LocalOwnerStore;
  readonly publications: SqlCompositionPublicationStore;
  /**
   * EC-05 selective sync / authority handoff / account claim (§9.1) plus the
   * C-batch transport routes mounted below. The assembly is the frozen part;
   * `syncStatus` is the A05 read-only view over the same stores.
   */
  readonly sync: SyncService;
  readonly syncStatus: SyncStatusViewer;
  /** Claim plan store (A03 sync domain `account-claim` v1) + executor. */
  readonly claims: AccountClaimStore;
  /**
   * First-cloud-claim decision faces (A02 slices 16/28, identity half): the
   * proof verifier and the one-call claim driver, composed over the SAME
   * merge ledger the connection transport exposes (`accountMerge`) — one
   * receipted merge chain, never two. The route-level three-call assembly
   * (§10 recipe: verifySameHuman → planAccountClaim → authorizeClaim) mounts
   * when A03's ClaimPreferencePort names the survivor; composing now fixes
   * the exact instances that slice consumes.
   */
  /**
   * A2 run ledger (present only under `admissionRuns`): the agent-runtime
   * domain over this owner, the real binding/admission ports' table base, and
   * the delegation execution seam. Acceptance drives run transitions through
   * `store` exactly like the ledger's own suites — the host adds no second
   * driver this slice.
   */
  readonly runs?: PersonalLocalRunLedgerServices;
  /**
   * The owner's session scheduling loop. Isolated acceptance pauses it to read
   * a ledger fixture before the loop's reconciliation moves it.
   */
  readonly sessionLoop?: Pick<PersonalLocalExecutionPump, 'pause' | 'resume' | 'start'>;
  /**
   * EC-05a single-material transfer (§9.1): ArtifactService as the byte sink
   * (idempotency + digest contract), the reference index as retention, and
   * A02's HostMaterialPolicy as the source-authority gate (personal→
   * fixed-copy, organization→deny). Composed from the three real owners —
   * session-transfer/handoff consumers (A03/A04) call this service; nothing
   * here invents one.
   */
  readonly materials: MaterialTransfer;
  /**
   * Desktop host vault channel + secrets access (A05 startup protocol): the
   * --host-control argv provider, opened when the desktop supervisor launched
   * this process, plus A02's fail-closed facade over it. Absent on bare CLI
   * runs — the capability row then reports the domain honestly unavailable.
   * Later slices bind EXACTLY these instances: the A2 model slice pulls
   * `await secrets.box()` for ProviderCredentialResolver; A02's rotation slice
   * drives `hostKey.rotate` through the same channel. The ring is verified at
   * boot (fail-closed), and per-operation reads still fail closed on a keychain
   * that locks afterwards — this handle is the composition point, not a cache.
   */
  readonly hostKey?: LocalHostKeyChannel;
  readonly secrets?: SecretsAccess;
  /**
   * Trusted host identity (A02 slice 14's port, composed at this root
   * 2026-10-18): the deterministic hostId (`h1_`+64hex, derived from the
   * active master key — allocation is idempotent, no registry) and the
   * witness possession-proof primitives, over the SAME key ring `secrets`
   * reads. Lazy per call, rebuilt when a rotation changes the active keyId;
   * reads fail closed with the typed SecretsError codes. Absent on bare CLI
   * runs exactly like hostKey/secrets — a host without a key channel has no
   * identity. The hostId is an identifier, not a credential: presenting it
   * grants nothing, holding the key is proven by a witness.
   */
  readonly hostIdentity?: ProviderBackedHostIdentity;
  /**
   * EC-06a target side (§9.6), mounted only when the host provides the real
   * execution port (A04's AgentRun binding over this host's run ledger).
   * Absent ⇒ the transport routes are not mounted at all — never a fake
   * accept-and-reject surface.
   */
  readonly delegationTarget?: {
    readonly service: RemoteDelegationService;
    readonly inbox: SqlDelegationInboxStore;
    /**
     * R16/R24 budget seam (A04 round 12): the ledger this host verifies
     * referenced orders against, plus the initiator-side recovery over the
     * SAME instance (one ledger, no second). The periodic two-beat
     * (recover + collectOrphans) joins the initiator slice's timer.
     */
    readonly budget: DelegationBudgetLedgerPort;
    readonly budgetRecovery: DelegationBudgetRecovery;
    stopRecovery(): void;
  };
  /**
   * Initiator composition root (A04 request 13 second half, user 03:53
   * priority): the durable delegation initiator over the SAME outbox the
   * target block owns — one seq allocator, one order ledger, the recovery
   * below is its crash window's convergence. LAZY singleton: the
   * `initiatorScope` label needs the singleton tenant, which exists only
   * after first bootstrap — before that the accessor answers null (no
   * tenant, no initiator, no orders; a driver calling earlier gets an
   * honest null, never a placeholder scope). Who drives `delegate()` is
   * the session-execution slice's call — this root only fixes the
   * instances that slice binds.
   */
  readonly delegationInitiator?: () => Promise<{
    readonly initiator: RemoteDelegationInitiator;
    readonly initiatorScope: string;
    readonly tenantId: string;
  } | null>;
  /**
   * A04 request-18 bridge composition (2026-10-18): the orchestrator over
   * this host's own harness bootstrap + LocalRunLedger, the run router
   * that claims sealed/bridge runs onto the bridge loop, and the host's
   * SINGLE preview hub — its publish side is the orchestrator's preview
   * port; the session read side consumes the same instance, never a second
   * channel. Absent on an A1 host (no run ledger). With no generation
   * mounted every run routes 'legacy'/'unrouted' honestly — the sealed-
   * publication mount is the composition slice, tracked separately.
   */
  readonly bridge?: {
    readonly orchestrator: AgentRunOrchestrator;
    readonly router: BridgedRunRouter;
    readonly previewHub: SessionPreviewHub;
  };
  /**
   * S23 maintenance sweep: the composition that produces verified same-disk
   * snapshots, retains them, and reports the measured recovery point through
   * `GET /api/v1/system/local-runtime`. Exposed so acceptance can trigger a
   * pass deterministically (`sweepNow`) instead of waiting the 6h cadence;
   * `facts()` is the same snapshot the status route reads.
   */
  readonly maintenance: LocalMaintenanceSweep;
  waitForSessionTitles?(): Promise<void>;
  /** Actual loopback port after listen (dynamic unless configured). */
  readonly port: number;
  close(): Promise<void>;
}

export function assertPersonalLocalConfig(config: AppConfig): void {
  if (!config.personal) throw new Error('personal.dataRoot 是必填项：此配置不描述个人本地入口');
  if (!config.identity.localOrigin) throw new Error('本地宿主边界需要配置 identity.localOrigin。');
}

/**
 * The singleton actor of a personal-local host. One documented cross-domain
 * read: the host has exactly one local owner whose scoped user is the actor.
 * Before the
 * first bootstrap there is no actor and every business route answers 401.
 */
export function createLocalActorResolver(
  query: Pick<SqliteDatabase, 'query'>
): () => Promise<LocalActor | null> {
  return async () => {
    const result = await query.query(
      `SELECT u.id,u.tenant_id,h.owner_id FROM host_owners h
       JOIN identity_users u ON u.id=h.owner_user_id AND u.tenant_id=h.tenant_id AND u.status='active'
       JOIN identity_tenants t ON t.id=h.tenant_id AND t.status='active'
       WHERE h.singleton=1`,
      []
    );
    const row = result.rows[0];
    if (!row) return null;
    // The singleton pointer, not creation order among accounts, is authoritative.
    return {
      tenantId: String(row['tenant_id']),
      userId: String(row['id']),
      ownerId: String(row['owner_id'])
    };
  };
}

export function localCapabilities(
  admissionRuns: boolean,
  secretsBootState: 'available' | 'not-configured',
  modelsBound: boolean,
  maintenance: { state: 'available' } | { state: 'unavailable'; reason: string }
): LocalRuntimeCapability[] {
  return [
    { domain: 'identity', state: 'available' },
    { domain: 'sessions', state: 'available' },
    { domain: 'artifacts', state: 'available' },
    // A2 model-target binding (user priority ④, 2026-10-18): `available`
    // means the composition resolved BOTH the host vault and the run ledger,
    // so the ledger's model calls dispatch through the catalog target — the
    // same boot-snapshot contract as the secrets row below. A keychain that
    // locks LATER fails closed per generate (the target re-resolves the
    // sealed credential on every call, never caching a token), and an empty
    // catalog refuses with the typed 'No authorized default model' — the row
    // describes composition, never a promise that any model is configured.
    // Without the vault the sealed credentials have no box to resolve
    // through; without admissionRuns there is no ledger to bind a target to.
    ...(modelsBound
      ? [{ domain: 'models', state: 'available' } as const]
      : [
          {
            domain: 'models',
            state: 'unavailable',
            reason: admissionRuns ? 'host-control-not-configured' : 'a2-slice-routes'
          } as const
        ]),
    // Boot-verified snapshot: `available` means the host vault channel
    // resolved a key ring during startup (first boot created it); a keychain
    // that locks LATER still fail-closes per secrets operation — this row
    // describes the startup contract, never a promise of runtime liveness.
    ...(secretsBootState === 'available'
      ? [{ domain: 'secrets', state: 'available' } as const]
      : [
          {
            domain: 'secrets',
            state: 'unavailable',
            reason: 'host-control-not-configured'
          } as const
        ]),
    // A2 (admissionRuns): submissions land in the REAL ledger — the honest
    // claim is that execution is owned and durable here, while model-target
    // binding (later slice) still bounds how far a run can progress.
    ...(admissionRuns
      ? [{ domain: 'execution', state: 'available' } as const]
      : [
          {
            domain: 'execution',
            state: 'unavailable',
            reason: 'execution_service_conflict'
          } as const
        ]),
    ...(admissionRuns
      ? [{ domain: 'approvals', state: 'available' } as const]
      : [{ domain: 'approvals', state: 'unavailable', reason: 'execution-pending' } as const]),
    ...(modelsBound
      ? [{ domain: 'composition', state: 'available' } as const]
      : [
          { domain: 'composition', state: 'unavailable', reason: 'a2-publication-binding' } as const
        ]),
    { domain: 'connectivity', state: 'available' },
    // S23: `available` means the sweep driver is running and its last pass
    // did not fail. It never promises that a recovery point exists — the
    // `maintenance` facts carry `lastRecoveryPointAt: null` honestly.
    { domain: 'maintenance', ...maintenance }
  ];
}

/**
 * The structural slice of the desktop host vault channel this entry consumes:
 * A02's neutral port plus the channel close. A05's HostKeyProvider satisfies
 * it without a cast (their own frozen claim), and tests fake it freely — the
 * class's private fields must not leak into the composition contract.
 */
export type LocalHostKeyChannel = HostMasterKeyProvider & {
  nativeComputer?(): Promise<{ binaryPath: string; sha256: string; controllerPid: number } | null>;
  nativeBrowserAvailable?(): Promise<boolean>;
  nativeBrowserRequest?(input: import('@keeco/contracts').NativeBrowserRequest): Promise<unknown>;
  deferHeavyMaintenance?(): Promise<boolean>;
  userTerminalsAvailable?(): Promise<boolean>;
  systemAudioAvailable?(): Promise<boolean>;
  resolveSystemProxy?: import('@keeco/contracts').HostNetworkResolver;
  readonly systemProxyGeneration?: number;
  close(): Promise<void>;
  chooseProjectDirectory?(): Promise<string | null>;
  resolveOriginalFile?(
    token: string
  ): Promise<import('@keeco/contracts/desktop-host').DesktopOriginalFile | null>;
  confirmOriginalFile?(
    token: string
  ): Promise<import('@keeco/contracts/desktop-host').DesktopOriginalFile | null>;
  refreshOriginalFile?(
    file: import('@keeco/contracts/desktop-host').DesktopOriginalFile
  ): Promise<import('@keeco/contracts/desktop-host').DesktopOriginalFile | null>;
  readOriginalChunk?(
    file: import('@keeco/contracts/desktop-host').DesktopOriginalFile,
    offset: number
  ): Promise<Uint8Array>;
  openManagedDocument?: import('@keeco/contracts').OpenDesktopManagedFile;
  managedFileActions?(): Promise<import('@keeco/contracts').DesktopFileDelivery['action'][]>;
  deliverManagedFile?: import('@keeco/contracts').DeliverDesktopManagedFile;
  openMeetingUrl?(
    url: string,
    meetingCode?: string
  ): Promise<import('@keeco/contracts').MeetingLaunchReceipt | void>;
  systemRecordActions?(): Promise<readonly import('@keeco/contracts').SystemRecordAction[]>;
  systemRecords?: import('@keeco/contracts').SystemRecordsPort;
  systemNotificationsAvailable?(): Promise<boolean>;
  showNotification?(notification: import('@keeco/contracts').SystemNotification): Promise<void>;
};

export interface PersonalLocalOptions extends PersonalProducerOptions, PersonalConnectionOptions {
  /** How long the meeting organizer gathers speech before its next update; the product default when absent. */
  readonly meetingOrganizeBatchMs?: number;
  /** Host-owned home for name discovery. Isolated acceptance supplies a temporary home. */
  readonly localPathSearchHome?: string;
  /** 宿主形态（§4.5 平台事实）：桌面缺省；移动宿主显式声明。 */
  readonly hostProfile?: 'desktop' | 'mobile';
  readonly onStartupStage?: (stage: LocalHostStartupStage) => void;
  /** Trusted host's read-only protocol adapters (also isolates native profiles in acceptance). */
  nativeAgentLibrary?: import('@keeco/plugins/composition/libraries/external-protocol').DesktopExternalAgentLibrary;
  /** Trusted host adapter injection for isolated LAN acceptance; never read from config/HTTP. */
  readonly peerNetwork?: import('@keeco/connections').HostNetworkPort;
  readonly peerAdvertisement?: import('@keeco/connections').PeerAdvertisementPort;
  /** Isolated terminal acceptance home; trusted injection only, never configuration/HTTP. */
  userTerminalHome?: string;
  /** Acceptance-only scheduling control injection; never populated from configuration or HTTP. */
  readonly onSessionLoopForTesting?: (
    loop: Pick<PersonalLocalExecutionPump, 'pause' | 'resume' | 'start'>
  ) => void;
  localMcpListeners?: () => Promise<string[]>;
  /** Programmatic host transport injection for isolated provider protocol acceptance. */
  repositoryCloneRunner?: RepositoryCloneRunner;
  /** Trusted integration-test seam, never populated from application configuration. */
  repositoryPushTransport?: RepositoryPushTransportFactory;
  repositoryHosting?: Partial<
    Record<
      import('@keeco/contracts').RepositoryProvider,
      import('@keeco/repository-hosting').RepositoryHostingOptions
    >
  >;
  speechModelDial?: typeof import('@keeco/asr').dialAliyunDashScopeAt;
  /**
   * Desktop host vault channel (A05 startup protocol): the provider built
   * from the --host-control/--host-control-handshake argv. Present ⇒ the boot
   * resolves the key ring through A02's fail-closed SecretsAccess — a broken
   * or locked vault aborts startup instead of degrading to a dev key, and a
   * first boot creates the key exactly once (host is the only writer).
   * Absent (bare CLI / CI) ⇒ the historical behavior, with the capability
   * row reporting the domain honestly unavailable.
   */
  readonly hostKey?: LocalHostKeyChannel;
  /**
   * P1 outbound enrollment wire tuning (2026-10-18): the routes that drive a
   * pairing consume/credential rotate at a TARGET host. The fetch is
   * injectable for the same reason every transport in this entry is — the
   * acceptance scripts pin origin/redirect behaviour without patching
   * globals. Defaults: global fetch, 15s per call, `redirect: 'error'`.
   */
  readonly outboundEnrollment?: {
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
  };
  /**
   * UI static root override (A05 desktop protocol): the packaged host's own
   * <resources>/dist/client. Wins over the repo-relative default probe —
   * a packaged Electron bundle's renderer lives wherever its packager put
   * it, never at ../../dist/client from the compiled entry. Omitted ⇒ the
   * probe decides (built client if present, JSON-only otherwise); the
   * desktop launcher reports desktop_renderer_missing when NEITHER exists,
   * rather than serving an invented shell.
   */
  readonly staticRoot?: string;
  /**
   * EC-05b explicit subscription selection (S09, interfaces.md §9.1): the
   * exact resources this single-subscription host projects. Omitted kinds
   * stay unconstrained ("everything the principal can read"); `[]` selects
   * nothing. The choice authority is the host's user surface (A05 renders
   * it; project→workspace resolution happens there) — this entry only
   * forwards a decision already made. Changing a selection folds into the
   * domain's projection generation, so previously minted cursors are
   * invalidated and a fresh snapshot is required (by design, never a silent
   * re-use). Adapters refuse dimensions they cannot express (fail-closed).
   */
  readonly syncSelection?: Partial<Record<SyncResourceKind, SyncSelection>>;
  /**
   * A2 switch (A04 request 9, rounds 5/10/11 — the "组合换装"): mounts the
   * agent-runtime run ledger over this owner (real binding/admission ports,
   * `SqliteRunStore` schema with the one-live-root index) and composes the
   * delegation execution seam over it. With `delegationTarget` not given, the
   * target side then mounts with the REAL execution port — still one switch,
   * no fake surface: a host that stays A1 (default) keeps the honest
   * no-ledger refusals and a delegation-less 404. Model-target binding is a
   * later slice: submitted runs are durable ledger facts, pending until a
   * driver acts — never a fabricated result.
   */
  readonly admissionRuns?: boolean;
  /** Host admission control for bounded conversation plans. */
  readonly sessionPlans?: boolean;
  readonly sessionGuidanceVersion?: import('@keeco/agent-runtime').SessionGuidanceVersion;
  readonly sessionContinuityVersion?: 1;
  readonly reuseModelTransport?: boolean;
  readonly projectDependencies?: () => import('@keeco/plugins/composition/libraries/workspace/sandbox').ProjectDependencyRuntimePort;
  /**
   * EC-06a target side (interfaces.md §9.6): present ⇒ this host accepts
   * remote delegation orders over `/api/v1/delegation-orders`. The execution
   * port is the host's real run-ledger binding (A04's
   * `createAgentRunDelegationExecution` over the composed AgentRunService) —
   * injected here precisely because A04 owns that composition diff; this
   * entry never fabricates one. `recoveryIntervalMs` schedules the
   * target-side periodic recover/converge pass (crash-window convergence is
   * the TARGET's duty); omitted ⇒ no timer, the host drives `service.recover`
   * itself. Until the 03b authorized-connection layer lands, the principal
   * resolver is the local session — remote initiators cannot reach it yet,
   * and the mount says so by staying host-injected.
   */
  readonly delegationTarget?: {
    readonly execution: RemoteDelegationExecutionPort;
    readonly retentionMs?: number;
    readonly recoveryIntervalMs?: number;
    /**
     * R16/R24 budget ledger (A04 round 12): injected by hosts that own a
     * shared ledger (the Pg target wires SqlBudgetReservations). Omitted ⇒
     * this SQLite composition opens SqlBudgetReservations over
     * the same owner database — directly, no adapter (the port is
     * structural over A03's reservation surfaces).
     */
    readonly budget?: DelegationBudgetLedgerPort;
  };
  /**
   * Initiator-side routing (A04 request 13 second half): the target
   * directory consulted PER DISPATCH, so endpoint moves and credential
   * rotation land on the next order — routing always follows the durable
   * row's targetScope, never a table captured at startup. No durable
   * delegation-targets store exists yet (the §9.6 connection domain is
   * the natural backing once it exposes endpoints); hosts inject the
   * directory they know. Absent ⇒ every target answers 'unreachable':
   * orders still land durably in the outbox and R01 reconcile retries
   * them once a directory exists — never a guessed default endpoint.
   */
  readonly delegationInitiator?: {
    readonly directory: DelegationTargetDirectory;
    /**
     * 03b trusted outbound credentials (user inspection 2026-10-18): the
     * per-target credential source this host holds enrollments for,
     * consulted LIVE per call — a rotated key lands on the next request, a
     * revoked or absent enrollment refuses LOCALLY with the typed
     * `delegation_credential_unavailable` (never 'unreachable', never a
     * doomed wire round trip). The host-level source (A02 slice: consume-path
     * enrollment persistence, rotation, revocation, local deletion) slots
     * here; absent keeps the documented credential-less composition — the
     * target's fail-closed judge decides — for same-process setups.
     */
    readonly credentials?: OutboundDelegationCredentialSource;
    /**
     * Enrollment endpoints (A04 ruling (b)): learned baseUrl for cloud
     * scopes, tenant-matched, preferred over static `personal.cloudOrigin`.
     * A02's enrollment store serves this and `credentials` from one record.
     */
    readonly enrollmentEndpoints?: OutboundEnrollmentEndpointSource;
    /** R15 renewal cap, enforced initiator-side (capped renewals never wire). */
    readonly renewalPolicy?: {
      readonly maxRenewals?: number;
      readonly maxLifetimeMs?: number;
    };
    readonly fetchImpl?: typeof fetch;
    /** Per-request transport timeout (default 30s). */
    readonly timeoutMs?: number;
  };
}

export {
  createHostDelegationDirectory,
  createPersonalLocalDelegationBilling,
  type HostDelegationDirectoryDeps,
  type OutboundDelegationCredentialSource,
  type OutboundEnrollmentEndpointSource,
  type PersonalLocalDelegationBilling,
  type PersonalLocalDelegationBillingOptions
} from './local-delegation.js';

/**
 * Trusted host identity at the composition root (A02 slice 14's frozen port,
 * wired 2026-10-18 — the three-chain audit's real gap: the port existed with
 * zero composition consumers). The hostId and witness primitives read the
 * SAME host master-key ring `secrets` (SecretsAccess) reads — active slot
 * plus the rotation window's retired slots — so identity and encryption
 * always agree on which key is active.
 *
 * Lazy per call and cached by active keyId: a rotation that changes the
 * active slot rebuilds the identity on the next call (new key ⇒ new hostId,
 * deterministic derivation, no registry), and historical() keeps the retired
 * identities queryable through the window. Fail-closed exactly like
 * SecretsAccess: a provider that is not 'available' surfaces the typed
 * SecretsError — a host without its key has no identity, never a temporary
 * one.
 */
export interface ProviderBackedHostIdentity {
  /** The frozen port instance over the provider's CURRENT keyring. */
  resolve(): Promise<TrustedHostIdentity>;
  /** The active hostId only — an identifier for logs/status, never key material. */
  hostId(): Promise<string>;
}

export interface ProviderBackedHostIdentityOptions {
  /** Platform crypto capability; defaults to the Node barrel's installed default. */
  readonly crypto?: SecretsCrypto;
}

export function createProviderBackedHostIdentity(
  provider: HostMasterKeyProvider,
  options: ProviderBackedHostIdentityOptions = {}
): ProviderBackedHostIdentity {
  const crypto = options.crypto ?? nodeSecretsCrypto;
  let cache: { keyId: string; identity: TrustedHostIdentity } | undefined;
  const resolve = async (): Promise<TrustedHostIdentity> => {
    const state = await provider.state();
    if (state !== 'available') {
      const code =
        state === 'locked'
          ? 'secret_key_locked'
          : state === 'missing'
            ? 'secret_key_missing'
            : 'secret_key_unsupported';
      throw new SecretsError(
        code,
        `Host master key provider '${provider.id ?? 'host-master-key'}' is ${state}`
      );
    }
    const active = await provider.current();
    if (cache && cache.keyId === active.keyId) return cache.identity;
    // Keyring widening mirrors SecretsAccess.box(): retired slots join
    // previousMasterKeys so historical() identities stay queryable — the
    // encoded options handed to TrustedHostIdentity are the same shape the
    // box consumes, deduped by keyId (the port re-screens every material's
    // length and fail-closes on anything but 32 bytes).
    const retiredEncoded: string[] = [];
    const seen = new Set([active.keyId]);
    if (provider.retiredKeyIds) {
      for (const keyId of await provider.retiredKeyIds()) {
        if (seen.has(keyId)) continue;
        const material = await provider.historical(keyId);
        if (!material) continue;
        seen.add(keyId);
        retiredEncoded.push(crypto.base64Encode(material.key));
      }
    }
    const identity = new TrustedHostIdentity(
      {
        masterKey: crypto.base64Encode(active.key),
        previousMasterKeys: retiredEncoded
      },
      crypto
    );
    cache = { keyId: active.keyId, identity };
    return identity;
  };
  return {
    resolve,
    async hostId() {
      return (await resolve()).current().hostId;
    }
  };
}

export async function startPersonalLocal(
  config: AppConfig,
  options: PersonalLocalOptions = {}
): Promise<PersonalLocalRuntime> {
  return startHost({
    seed: { config, options },
    parts: {
      foundation: composeBoot,
      runtime: composeRuntime,
      identity: composeIdentity,
      hostServices: composeHostServices,
      sessionResources: composeSessionResources,
      applications: composeApplications,
      agentRuntime: composeAgentRuntime,
      sessionPlugins: composeSessionPlugins,
      runLedger: composeRunLedger,
      runOrchestration: composeRunOrchestration,
      runRouting: composeRunRouting,
      management: composeManagement,
      workspaceRoutes: mountSessionRoutes,
      accountRoutes: mountAccountRoutes,
      modelCatalog: mountModelCatalog,
      realtime: openListener
    },
    result: (d: ListenScope): PersonalLocalRuntime => ({
      issueLocalBootstrapProof: (purpose) => d.bootstrapProofs.issue(purpose),
      ...(d.desktopSystem.audio ? { systemAudio: d.desktopSystem.audio } : {}),
      app: d.app,
      runtime: d.runtime,
      get pluginPlatform() {
        return d.pluginPlatform;
      },
      layout: d.layout,
      owners: d.owners,
      publications: d.publications,
      sync: d.syncRuntime.service,
      syncStatus: d.syncRuntime.status,
      claims: d.claims,
      ...(d.runtime.context.personalLocalRuns === undefined
        ? {}
        : { runs: d.runtime.context.personalLocalRuns }),
      ...(d.sessionLoop === undefined ? {} : { sessionLoop: d.sessionLoop }),
      ...(d.bridge === undefined ? {} : { bridge: d.bridge }),
      materials: d.materials,
      maintenance: d.maintenance,
      waitForSessionTitles: async () => {
        await d.sessionTitleGeneration?.waitForPending();
      },
      ...(d.hostKey === null ? {} : { hostKey: d.hostKey }),
      ...(d.secrets === null ? {} : { secrets: d.secrets }),
      ...(d.hostIdentity === null ? {} : { hostIdentity: d.hostIdentity }),
      ...(d.delegation.target === undefined ? {} : { delegationTarget: d.delegation.target }),
      ...(d.delegation.initiator === undefined
        ? {}
        : { delegationInitiator: d.delegation.initiator }),
      port: d.port,
      close() {
        d.closing ??= (async () => {
          d.shutdownUpgrades.abort();
          // Pump first: stop claiming new dispatch passes and wait out the one
          // in flight before anything else closes (a pass already talking to a
          // model settles into the durable ledger either way). The session loop
          // stops on the same discipline — its schedule phase claims queued
          // inputs, so it stands down before HTTP closes. Then HTTP (stopping
          // the recovery timer with it), composition second, harness bootstrap
          // LAST (B01 order). The delegation authorization gate closes only
          // after the app stopped admitting requests, then drains the
          // judgments already in flight.
          if (d.executionPump !== undefined) await d.executionPump.stop();
          if (d.sessionLoop !== undefined) await d.sessionLoop.stop();
          d.delegation.target?.stopRecovery();
          // The sweep writes through the owner database, so it stands down
          // before the runtime closes it — a pass in flight is waited out, and
          // its half-written pair can never outlive the process.
          await d.maintenance.stop();
          await d.app.close();
          if (d.delegation.authorization) {
            d.delegation.authorization.close();
            await d.delegation.authorization.drain();
          }
          // Bridge disposal between HTTP and the composition (B01 order): the
          // orchestrator waits out in-flight starts, disposes bridged runs and
          // detaches the generation's durable-dispatch listener (R01.5) — all
          // BEFORE the harness bootstrap closes last. The router itself holds
          // no resources; the hub is plain in-memory state.
          if (d.bridge !== undefined) await d.bridge.orchestrator.dispose();
          await d.runtime.close();
          // Host vault channel LAST: composition and harness close first (B01
          // order), then the UDS channel to the desktop supervisor goes away —
          // nothing below it can still need a key.
          if (d.hostKey !== null) await d.hostKey.close().catch(() => undefined);
        })();
        return d.closing;
      }
    })
  });
}

/**
 * Process entry: `node dist/local-entry.js [--config file]
 * [--host-control <sock> --host-control-handshake <nonce>]` (A05 desktop
 * protocol). The host-control pair is all-or-nothing: a lone flag throws the
 * typed incomplete error, and a configured-but-broken vault aborts startup
 * inside startPersonalLocal — this entry never runs a desktop host that
 * pretends its secrets exist.
 */
export async function main(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  const config = await loadConfig(configPath([...args]));
  const hostKey = createHostKeyProviderFromArgv([...args]);
  // A05 Finding F channel (2026-10-18): the product entry opts into the run
  // ledger through CONFIG, keeping the frozen argv untouched. Programmatic
  // callers stay on the explicit startPersonalLocal option as their own
  // authority and never read this field; absent keeps A1 exactly as before.
  const local = await startPersonalLocal(config, {
    sessionContinuityVersion: 1,
    ...(hostKey === null
      ? {}
      : {
          hostKey,
          onStartupStage: (stage) => {
            if (process.connected)
              process.send?.({ type: LOCAL_HOST_STARTUP_MESSAGE, stage }, () => {});
          }
        }),
    admissionRuns: config.personal?.admissionRuns ?? false
  });
  const audio = bindSystemAudio(local.systemAudio, (enabled) => {
    if (process.connected) process.send?.({ type: 'local-system-audio-state', enabled }, () => {});
  });
  // The OS-created parent/child channel is independent of the public loopback
  // listener. A backend restart starts with an empty proof pool.
  const onParentMessage = (message: unknown) => {
    if (
      !message ||
      typeof message !== 'object' ||
      !('type' in message) ||
      !('id' in message) ||
      typeof message.id !== 'number' ||
      !Number.isSafeInteger(message.id)
    )
      return;
    if (message.type === 'local-system-audio') {
      void audio.authorize().then((allowed) => {
        if (process.connected)
          process.send?.({ type: 'local-system-audio', id: message.id, allowed }, () => {});
      });
      return;
    }
    if (
      message.type !== 'local-bootstrap' ||
      !('purpose' in message) ||
      message.purpose !== 'desktop-session'
    )
      return;
    let proof: string | null = null;
    try {
      proof = local.issueLocalBootstrapProof(message.purpose);
    } catch {
      // Saturation fails closed. Never log the IPC envelope or its proof.
    }
    if (process.connected)
      process.send?.({ type: 'local-bootstrap', id: message.id, proof }, () => {});
  };
  if (process.connected) process.on('message', onParentMessage);
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    process.off('disconnect', onParentDisconnect);
    process.off('message', onParentMessage);
    audio.close();
    void local
      .close()
      .catch((error) => {
        console.error('[personal-local] shutdown failed', error);
        process.exitCode = 1;
      })
      .finally(() => {
        if (process.connected) process.disconnect();
        process.stdout.write(`${signal} shutdown complete\n`);
      });
  };
  const onSigint = () => shutdown('SIGINT');
  const onSigterm = () => shutdown('SIGTERM');
  const onParentDisconnect = () => shutdown('parent-disconnect');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  if (process.connected) process.once('disconnect', onParentDisconnect);
  if (hostKey && process.connected) process.send?.({ type: 'local-ready' }, () => {});
}

function localStartupFailure(
  error: unknown,
  seen = new Set<Error>()
): LocalHostStartupFailure | null {
  if (!(error instanceof Error) || seen.has(error)) return null;
  seen.add(error);
  const code = 'code' in error ? error.code : error.message;
  switch (code) {
    case 'sqlite_owner_locked':
      return 'local_data_in_use';
    case 'ENOSPC':
    case 'EDQUOT':
    case 'sqlite_disk_full':
    case 'sqlite_write_reservation_exhausted':
      return 'local_disk_full';
    case 'EROFS':
    case 'sqlite_readonly':
      return 'local_data_readonly';
    case 'sqlite_schema_newer_than_runtime':
    case 'sqlite_domain_schema_newer_than_runtime':
      return 'local_data_newer';
    case 'sqlite_corrupt':
      return 'local_data_check_failed';
    case 'sqlite_migration_checksum_mismatch':
    case 'sqlite_domain_migration_gap':
    case 'sqlite_migration_foreign_key_violation':
      return 'local_data_upgrade_failed';
    case 'secret_key_locked':
      return 'local_key_locked';
    case 'host_key_unavailable':
    case 'secret_key_missing':
    case 'secret_key_unsupported':
    case 'secret_key_unavailable':
      return 'local_key_unavailable';
    case 'EADDRINUSE':
      return 'local_port_in_use';
    default: {
      const cause = localStartupFailure(error.cause, seen);
      if (cause) return cause;
      if (error instanceof AggregateError) {
        for (const child of error.errors) {
          const failure = localStartupFailure(child, seen);
          if (failure) return failure;
        }
      }
      return null;
    }
  }
}

// Execute only when run directly (Electron Main / CLI), never on import.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolvePath(process.argv[1])) {
  void main().catch((error) => {
    console.error('[personal-local] startup failed', error);
    const code = localStartupFailure(error);
    if (code && process.connected && process.send) {
      process.send({ type: LOCAL_HOST_STARTUP_FAILURE, code }, () => process.exit(1));
      return;
    }
    process.exit(1);
  });
}
