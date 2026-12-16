import type { RunRecord } from '@keeco/agent-runtime';
import { type AppConfig } from '@keeco/config';
import {
  governedModelRequestId,
  prepareAttachmentInput,
  verifyConnectionInstance,
  type PersonalLocalModelTargetOptions
} from '@keeco/execution-plane';
import {
  DeviceSubjectAuthorizer,
  DeviceTrustError,
  IdentityAuthorizationService,
  openSqliteDeviceAuthorizationStore,
  DeviceTrustStore,
  SqlIdentityAuditWriter,
  openSqliteIdentityStore,
  PeerTrustError,
  SqlIdentityTransactor,
  SqlRoleDirectoryStore,
  type DeviceEndpointPort
} from '@keeco/identity';
import { isEntityId } from '@keeco/ids';
import { createMeteredModelClient, type ModelCatalogStore } from '@keeco/model-gateway';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { openSqliteBudgetReservations } from '@keeco/quota';
import {
  DelegationBudgetReconciler,
  DelegationBudgetRecovery,
  RemoteDelegationInitiator,
  RemoteDelegationService,
  openSqliteDelegationCommands,
  type DelegationCommands,
  openSqliteDelegationInboxStore,
  type SqlDelegationInboxStore,
  openSqliteDelegationOutboxStore,
  type SqlDelegationOutboxStore,
  openSqliteDelegationUsageStore,
  type SqlDelegationUsageStore,
  SqlHandoffStore,
  createDelegationActualBillRecorder,
  settleDelegationBudgetActual,
  type DelegationActualBillRecorder,
  type DelegationBudgetLedgerPort,
  type DelegationModelBillPort
} from '@keeco/session';
import type { SqliteDatabase } from '@keeco/storage/local';
import { sqliteEngine } from '@keeco/storage/driver';
import { computeCostMicros, resolvePricingAt } from '@keeco/usage';
import type { FastifyInstance } from 'fastify';
import { type LocalActor } from './app-core.js';
import {
  createDelegationTargetResolver,
  delegationDeviceJudge,
  type DelegationTargetDirectory
} from './delegation-transport.js';
import type { mountLocalDocumentFiles } from './local-document-files.js';
import type { PersonalLocalOptions, PersonalLocalRuntime } from './local-entry.js';
import { LocalPeerDelegation } from './local-peer-delegation.js';
import type { SecretsAccessOutboundSealer } from './outbound-enrollment.js';
import type { createLocalPlatformRuntime } from './runtime.js';
import type { ProductDomains } from './shared-domains.js';

/**
 * The host's own delegation target directory (A04 request 13 second half —
 * the A02 endpoint registry consumed at composition). The routing rule, kept
 * here so it is pinnable without booting the whole host:
 *
 * - `device:<id>` → DeviceEndpointPort over the owner DB. endpointOf's total
 *   null contract (unpaired, blocked, every credential generation past its
 *   offline hard deadline, nothing learned) IS the unrouted verdict — never
 *   a guess. The tenant is the host's singleton tenant: the registry lives
 *   on this owner DB, so every device it knows belongs to it, and the
 *   transport's tenant scope-check (delegation_scope_mismatch) requires the
 *   endpoint tenant to equal the delegation row's own tenant.
 * - `cloud:<tenantId>` → the configured cloud origin (infrastructure YAML
 *   only, never a business credential). Absent config ⇒ honestly unrouted.
 *   The cloud's own credential kind arrives with the authorized-connection
 *   layer; a `credentials` source that knows no cloud enrollment refuses
 *   that scope locally rather than sending a doomed request.
 * - `local:<tenantId>` and anything unrecognized → unrouted. A local target
 *   is a local owner, never an HTTP hop; R01 reconcile holds the durable
 *   facts and retries later.
 *
 * Credentials (03b, user inspection 2026-10-18): when a `credentials` source
 * is composed, every routed endpoint carries the per-call provider — an
 * enrollment's live key rides as `Authorization: Bearer <deviceKey>` (the
 * target's deviceSubjects judge is the sole authority), and a scope with no
 * enrollment refuses LOCALLY with the typed
 * `delegation_credential_unavailable` instead of burning a wire round trip
 * to hear the 401 we already know is coming. Absent source keeps the
 * documented credential-less composition (same-process setups; the target's
 * fail-closed judge decides) — never a bypass.
 */
export interface HostDelegationDirectoryDeps {
  readonly fetchImpl?: typeof fetch;
  /** The endpoint registry this host already opened (its owner DB). */
  readonly endpoints: Pick<DeviceEndpointPort, 'endpointOf'>;
  /**
   * The host's singleton tenant, or null before first bootstrap — an actor
   * that does not exist yet honestly routes nowhere.
   */
  readonly resolveTenant: () => Promise<string | null>;
  /** Infrastructure YAML `personal.cloudOrigin`; absent ⇒ cloud scopes stay unrouted. */
  readonly cloudOrigin?: string;
  /**
   * 03b outbound enrollments: the per-target credentials this host HOLDS
   * (issued by each target at pairing-consume). Live per call by contract.
   */
  readonly credentials?: OutboundDelegationCredentialSource;
  /**
   * Enrollment endpoints for cloud scopes (A04 ruling (b)): learned baseUrl
   * with a tenant match beats `cloudOrigin`; mismatched or absent falls to
   * config — never a cross-tenant endpoint or credential.
   */
  readonly enrollmentEndpoints?: OutboundEnrollmentEndpointSource;
}

/**
 * The host's trusted outbound credential source (03b): the durable record of
 * "which deviceKey THIS host holds toward which target", as granted by that
 * target's pairing flow. Structural on purpose — A02's enrollment store (the
 * consume-path persistence twin) satisfies it without an import edge, and
 * tests compose real consume facts over it while that twin lands.
 *
 * Three answers, three honest meanings:
 * - `ok` — the enrolled key rides the next request as the Bearer credential.
 * - `unavailable` — an enrollment exists (or the store is unreadable) but no
 *   usable key: the transport refuses locally with the typed
 *   `delegation_credential_unavailable`, never 'unreachable' (connectivity
 *   is not the problem) and never a keyless request that would only collect
 *   the target's 401.
 * - `null` — no enrollment known for this scope at all: the endpoint
 *   resolves WITHOUT a credential (credential-less composition; the target's
 *   fail-closed judge decides) — reserved for topology the host deliberately
 *   does not enroll toward, never a silent fallback for a store failure.
 */
export interface OutboundDelegationCredentialSource {
  credentialFor(
    targetScope: string
  ): Promise<
    | { readonly kind: 'ok'; readonly deviceKey: string }
    | { readonly kind: 'unavailable'; readonly reason: string }
    | null
  >;
}

/**
 * The endpoint half of the same enrollments (A04 ruling on the executionScope
 * vocabulary, interfaces §10 eighth batch addendum): for a cloud scope the
 * LEARNED baseUrl of a tenant-matched outbound enrollment takes precedence
 * over static config `personal.cloudOrigin` — enrollment changes how this
 * host ARRIVES and how it AUTHENTICATES, never the scope's identity, so the
 * scope spelling stays `cloud:<tenantId>` (no `target:`/`peer:` kinds).
 * Credential attachment is orthogonal to kind: any routed endpoint may carry
 * a per-call provider when the credential source knows the scope.
 */
export interface OutboundEnrollmentEndpointSource {
  endpointFor(
    targetScope: string
  ): Promise<{ readonly baseUrl: string; readonly tenantId: string } | null>;
}

export function createHostDelegationDirectory(
  deps: HostDelegationDirectoryDeps
): DelegationTargetDirectory {
  const deviceScopePrefix = 'device:';
  const cloudScopePrefix = 'cloud:';
  const source = deps.credentials;
  return {
    async resolve(targetScope) {
      /**
       * Live per call: the transport asks before EVERY request, so rotation
       * lands on the next call and revocation refuses before bytes leave.
       * A null (no enrollment for this scope) maps to the typed local
       * refusal — a real remote target would only answer 401, and the
       * reason string is the honest, cheaper fact.
       */
      const credential =
        source === undefined
          ? undefined
          : {
              credential: async () =>
                (await source.credentialFor(targetScope)) ?? {
                  kind: 'unavailable' as const,
                  reason: 'no outbound enrollment toward this target'
                }
            };
      if (targetScope.startsWith(deviceScopePrefix)) {
        const enrolled = await deps.enrollmentEndpoints?.endpointFor(targetScope);
        if (enrolled) return { ...enrolled, ...(credential ? { credential } : {}) };
        const tenantId = await deps.resolveTenant();
        if (tenantId === null) return null; // pre-bootstrap: no tenant, honestly unrouted
        const endpoint = await deps.endpoints.endpointOf(
          targetScope.slice(deviceScopePrefix.length)
        );
        return endpoint === null
          ? null
          : { baseUrl: endpoint.baseUrl, tenantId, ...(credential ? { credential } : {}) };
      }
      // Qualified instance scopes never fall back to a global cloud origin or another issuer.
      const qualified = /^cloud:([a-f0-9-]{36}):([A-Za-z0-9_-]+)$/.exec(targetScope);
      if (qualified && !isEntityId(qualified[1]!)) throw new Error('connection_scope_invalid');
      if (qualified) {
        const enrolled = await deps.enrollmentEndpoints?.endpointFor(targetScope);
        if (!enrolled || enrolled.tenantId !== qualified[2]) return null;
        return {
          ...enrolled,
          ...(credential
            ? {
                credential: {
                  credential: async () => {
                    await verifyConnectionInstance(
                      { baseUrl: enrolled.baseUrl, instanceId: qualified[1]! },
                      deps.fetchImpl ?? fetch
                    );
                    return credential.credential();
                  }
                }
              }
            : {})
        };
      }
      if (targetScope.startsWith(cloudScopePrefix)) {
        // A04 ruling (b): outbound enrollment (tenant-matched) > config
        // cloudOrigin > null. A tenant-mismatched enrollment is not this
        // scope's enrollment — fall to config, never route or credential
        // across tenants (outbound-side twin of delegation_scope_mismatch).
        const scopeTenantId = targetScope.slice(cloudScopePrefix.length);
        // An empty tenant is not a cloud scope: `cloud:` names no tenant, so
        // there is nothing to route or authenticate toward. Never fall back to
        // the configured origin for it (the empty-tenant defect E-DIR pinned).
        if (scopeTenantId.length === 0 || scopeTenantId.includes(':')) return null;
        let baseUrl: string | undefined;
        let registrationTenantId: string | undefined;
        if (deps.enrollmentEndpoints !== undefined) {
          const enrolled = await deps.enrollmentEndpoints.endpointFor(targetScope);
          if (enrolled !== null) {
            registrationTenantId = enrolled.tenantId;
            if (enrolled.tenantId === scopeTenantId) {
              baseUrl = enrolled.baseUrl;
            }
          }
        }
        if (baseUrl === undefined) baseUrl = deps.cloudOrigin;
        if (baseUrl === undefined) return null;
        // A registration that names ANOTHER tenant is never credential-carried
        // (defense in depth, 2026-10-18 A04's defensive observation): the write
        // path already refuses to persist such a row (outbound-enrollment
        // enforces targetTenantId === scope tenant), so this only guards
        // migrated/externally written rows — but a mismatched row's key must
        // never ride a config-routed request toward `cloudOrigin` (a different
        // deployment could receive a credential it should not see). The target
        // would refuse with delegation_scope_mismatch anyway; withholding the
        // key keeps the refusal free of any bytes. `undefined` (no enrollment
        // row / no endpoint port) keeps the provider: the closure answers
        // `unavailable` locally when the source knows nothing.
        const tenantMatched =
          registrationTenantId === undefined || registrationTenantId === scopeTenantId;
        return {
          baseUrl,
          tenantId: scopeTenantId,
          ...(credential && tenantMatched ? { credential } : {})
        };
      }
      return null;
    }
  };
}

/**
 * A04 request 17 (R21 账单桥, composed 2026-10-18): the composition-level
 * bridge between the personal-local model lane and the delegation usage
 * ledger — the one layer above both model-gateway and the sessions domain,
 * exactly where delegation-usage-actual's frozen seams declared it must
 * live. Two duties, both keyed on durable facts only:
 *
 * - `wrap` (threaded into createPersonalLocalModelTarget): every settled
 *   model call first meters through model-gateway's createMeteredModelClient
 *   (governedModelRequestId = the attempt's durable key), then the metered
 *   event is correlated — invocation.runId → inbox.findOrderByRun — and only
 *   a DELEGATED run with a sealed budgetReference produces an actual-bill
 *   fact. Unpriced ⇒ no fact (the seam's own honesty rule); own-session runs
 *   and reference-less orders meter nothing into the delegation ledger.
 * - `convergeBudgetActuals`: the terminal true-up beat over PENDING
 *   reservations. When the order's run reached a terminal state, the
 *   reservation settles with the REAL total read back from the usage ledger
 *   (settleDelegationBudgetActual — never caller numbers); when no actual
 *   fact ever arrived, the conservative end proof charges the FULL amount
 *   instead of guessing zero. Non-terminal runs are never touched (R16: no
 *   release on time alone).
 */
export interface PersonalLocalDelegationBillingOptions {
  readonly inbox: Pick<SqlDelegationInboxStore, 'findOrderByRun' | 'getOrder'>;
  readonly usage: Pick<
    SqlDelegationUsageStore,
    'record' | 'adjustmentFor' | 'markUnpriced' | 'hasUnpricedCalls'
  >;
  readonly budget: DelegationBudgetLedgerPort;
  readonly budgetRecovery: Pick<
    DelegationBudgetRecovery,
    'collectOrphans' | 'settleOnEndProof' | 'orphanBasis'
  >;
  /** Run-ledger read; A1 hosts answer null forever (every face no-ops). */
  readonly runs: {
    getRun(runId: string): Promise<RunRecord | null>;
    findDelegatedRun?(tenantId: string, orderKey: string): Promise<RunRecord | null>;
  };
  /** Live catalog accessor, resolved per call — absent ⇒ unpriced. */
  readonly catalog: () => ModelCatalogStore | null;
  readonly onError?: (message: string) => void;
}

export interface PersonalLocalDelegationBilling {
  /** The wrap handed to createPersonalLocalModelTarget (composition seam). */
  readonly wrap: NonNullable<PersonalLocalModelTargetOptions['wrap']>;
  /** Terminal true-up pass over pending reservations (idempotent). */
  convergeBudgetActuals(tenantId: string): Promise<void>;
}

export function createPersonalLocalDelegationBilling(
  options: PersonalLocalDelegationBillingOptions
): PersonalLocalDelegationBilling {
  // Per-tenant bill recorder: DelegationModelBillPort's subject carries no
  // tenant, so the composition closes it over the catalog read at bill time.
  const recorders = new Map<string, DelegationActualBillRecorder>();
  const billFor = (tenantId: string): DelegationActualBillRecorder => {
    const memo = recorders.get(tenantId);
    if (memo) return memo;
    const pricing: DelegationModelBillPort = {
      costMicrosFor: async (subject, counts) => {
        const catalog = options.catalog();
        if (!catalog) return null;
        const matches = await catalog.findModelsByIdentifier(tenantId, subject.modelId);
        const costs = await Promise.all(
          matches.map(async (model) =>
            computeCostMicros(resolvePricingAt(model.pricing, subject.at), {
              ...counts,
              totalTokens: counts.totalTokens ?? counts.promptTokens + counts.completionTokens
            })
          )
        );
        const first = costs.find((cost) => cost !== null);
        if (first === undefined) return null;
        // Divergent pricing under one identifier (legacy ids colliding) is
        // an integrity anomaly: stand UNPRICED — no fact — never pick a
        // winner between money numbers.
        const agree = costs.every(
          (cost) =>
            cost === null || (cost.currency === first.currency && cost.micros === first.micros)
        );
        return agree ? first.micros : null;
      }
    };
    const recorder = createDelegationActualBillRecorder({ usage: options.usage, pricing });
    recorders.set(tenantId, recorder);
    return recorder;
  };

  return {
    wrap: (inner, binding, _principal, request) => {
      const invocation = request.invocation;
      // Without the trusted invocation facts there is nothing to correlate a
      // bill to — return the client untouched, exactly as the seam rules.
      if (!invocation) return inner;
      return createMeteredModelClient(
        inner,
        {
          record: async (event, usageReported) => {
            const order = await options.inbox.findOrderByRun(event.tenantId, invocation.runId);
            if (order === null || order.budgetReference === null) return;
            const reference = order.budgetReference;
            const markUnpriced = () =>
              options.usage.markUnpriced(event.tenantId, reference, `usage:${event.requestId}`);
            if (!usageReported) return markUnpriced();
            const outcome = await billFor(event.tenantId)
              .recordCallBill({
                association: {
                  tenantId: event.tenantId,
                  budgetReference: reference,
                  orderKey: order.orderKey
                },
                requestId: event.requestId,
                subject: { modelId: event.modelId, at: new Date() },
                counts: event.usage
              })
              .catch(async (error: unknown) => {
                // Pricing can fail independently after another attempt has already been billed.
                await markUnpriced();
                throw error;
              });
            if (outcome.outcome === 'unpriced') await markUnpriced();
            if (outcome.outcome === 'conflict') {
              options.onError?.(
                `delegation bill conflict for request ${event.requestId} under ${order.budgetReference}`
              );
            }
          }
        },
        {
          tenantId: invocation.principal.tenantId,
          requestId: governedModelRequestId(request),
          modelCatalogId: binding.model.id,
          modelId: binding.model.modelId,
          routeId: binding.route.id,
          providerId: binding.provider.id,
          protocol: binding.route.protocol
        },
        { onError: options.onError }
      );
    },
    async convergeBudgetActuals(tenantId) {
      const orphans = await options.budgetRecovery.collectOrphans(50);
      for (const report of orphans) {
        // This pass serves the host's own tenant only — other tenants'
        // reservations stay pending for their own hosts' passes.
        if (report.tenantId !== tenantId) continue;
        // requestId carries the order key the reservation was asserted
        // under; null ⇒ nothing to correlate — report only, never release.
        if (report.requestId === null) continue;
        const order = await options.inbox.getOrder(tenantId, report.requestId);
        if (order === null) continue;
        const peerWithoutRun = order.orderKey.startsWith('peer:') && order.runId === null;
        const run =
          order.runId !== null
            ? await options.runs.getRun(order.runId)
            : peerWithoutRun && options.runs.findDelegatedRun
              ? await options.runs.findDelegatedRun(tenantId, order.orderKey)
              : null;
        if (run === null) {
          if (
            peerWithoutRun &&
            options.runs.findDelegatedRun &&
            ['rejected', 'cancel_barred'].includes(order.state) &&
            order.budgetReference === report.reservationId
          )
            await options.budget.settle(report.reservationId, 0);
          continue;
        }
        // Live runs are untouchable here (R16). Terminal runs get their
        // true-up — this beat is idempotent, so a crash mid-pass just
        // re-runs it on the next beat.
        if (run.status !== 'succeeded' && run.status !== 'failed' && run.status !== 'canceled') {
          continue;
        }
        // Bills land under the order's SEALED reference; settleDelegation-
        // BudgetActual queries facts and settles the ledger under the SAME
        // string, so it is only usable when the sealed reference IS the
        // reservation id (the derived-reference discipline). A divergent
        // sealed reference goes straight to the conservative proof — its
        // real bills stay recorded as the auditable adjustment.
        let reason = 'divergent-budget-reference';
        if (order.budgetReference === report.reservationId) {
          reason = 'unpriced-calls';
          if (!(await options.usage.hasUnpricedCalls(tenantId, report.reservationId))) {
            const actual = await settleDelegationBudgetActual(options.budget, options.usage, {
              tenantId,
              budgetReference: report.reservationId
            });
            if (actual.settled) continue;
            reason = actual.reason;
          }
        }
        await options.budgetRecovery.settleOnEndProof(tenantId, {
          orderKey: order.orderKey,
          budgetReference: report.reservationId,
          amountCents: report.amount,
          basis: options.budgetRecovery.orphanBasis(report, `run-terminal-${reason}`),
          reservationId: report.reservationId
        });
      }
    }
  };
}

type LocalRuntime = Awaited<ReturnType<typeof createLocalPlatformRuntime>>;

export function requirePeerConnections(runtime: LocalRuntime) {
  const peer = runtime.context.get('peerConnections')?.service;
  if (!peer) throw new PeerTrustError('peer_local_unavailable', 503);
  return peer;
}

type PeerOptions = ConstructorParameters<typeof LocalPeerDelegation>[0];
type MaterialActor = Parameters<NonNullable<PeerOptions['readMaterial']>>[0];
type AttachmentInput = Parameters<typeof prepareAttachmentInput>[0];

/** What the delegation composition publishes for the rest of the host; unset until it mounts. */
export interface LocalDelegationState {
  commands?: DelegationCommands;
  peer?: LocalPeerDelegation;
  outbox?: SqlDelegationOutboxStore;
  authorization?: IdentityAuthorizationService;
  target?: PersonalLocalRuntime['delegationTarget'];
  initiator?: PersonalLocalRuntime['delegationInitiator'];
}

export interface LocalDelegationHost {
  readonly product: Pick<ProductDomains, 'delegationTransport' | 'delegationViews'>;
  readonly app: FastifyInstance;
  readonly config: AppConfig;
  readonly database: SqliteDatabase;
  readonly runtime: LocalRuntime;
  readonly options: Pick<
    PersonalLocalOptions,
    'admissionRuns' | 'delegationInitiator' | 'delegationTarget'
  >;
  readonly state: LocalDelegationState;
  readonly billing: { billing?: PersonalLocalDelegationBilling };
  readonly outboundSealer: SecretsAccessOutboundSealer;
  readonly handoffs: SqlHandoffStore;
  readonly deviceTrust: DeviceTrustStore;
  readonly sessions: LocalRuntime['context']['personalLocalSessions'];
  readonly resolveActor: () => Promise<LocalActor | null>;
  readonly actorResolution: { resolve: () => Promise<LocalActor | null> };
  readonly capabilityAvailable: NonNullable<PeerOptions['capabilityAvailable']>;
  readonly attachments: {
    metadata(actor: MaterialActor, id: string): Promise<{ digest: string }>;
    read(actor: MaterialActor, id: string): Promise<AttachmentInput['attachment']>;
  };
  readonly attachmentParser: () =>
    | Pick<
        Awaited<ReturnType<typeof mountLocalDocumentFiles>>,
        'extractAttachmentText' | 'understandAttachment'
      >
    | undefined;
  readonly documentAccess: import('@keeco/document').DocumentConsumerGuard;
  readonly cancelBridgedRun: PeerOptions['convergeStop'];
  readonly kick: PeerOptions['kick'];
  readonly catalog: PersonalLocalDelegationBillingOptions['catalog'];
}

// EC-06a target side (§9.6): durable inbox over the owner database ('delegations'
// SQLite domain v1 — initialize after the composition's sessions v2 DDL),
// A04's facade above it, routes only when the host injected the real
// execution port. The recovery pass converges crash windows; its errors are
// logged and never take the host down.
export async function mountLocalDelegation(host: LocalDelegationHost): Promise<void> {
  const {
    app,
    config,
    database,
    runtime,
    options,
    state,
    outboundSealer,
    handoffs,
    deviceTrust,
    sessions,
    resolveActor,
    actorResolution
  } = host;
  const delegationBilling = host.billing;
  // A2 self-composition: an explicitly injected delegationTarget still wins
  // (scripted hosts, the composition contract's override face); the REAL
  // execution seam only fills the default when the run ledger is mounted.
  const delegationOptions =
    options.delegationTarget ??
    (options.admissionRuns === true && runtime.context.personalLocalRuns
      ? { execution: runtime.context.personalLocalRuns.execution }
      : undefined);
  if (delegationOptions) {
    let wakeRecovery: (() => void) | undefined;
    const withDelegationWake = <T extends object>(target: T, methods: readonly (keyof T)[]): T => {
      const methodSet = new Set<PropertyKey>(methods);
      return new Proxy(target, {
        get(t, prop) {
          const value = Reflect.get(t, prop, t);
          if (typeof value !== 'function') return value;
          if (!methodSet.has(prop)) return value.bind(t);
          return async (...args: unknown[]) => {
            const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(t, args);
            wakeRecovery?.();
            return result;
          };
        }
      });
    };
    state.commands = await openSqliteDelegationCommands(database);
    const inbox = withDelegationWake(
      await openSqliteDelegationInboxStore(database, {
        captureUnknownCancellations: Boolean(outboundSealer),
        maxLiveOrders: 50
      }),
      ['receiveOrder', 'receiveCancel', 'renewOrder']
    );
    // An injected ledger wins; otherwise the budget ledger of the same owner database.
    const budget: DelegationBudgetLedgerPort =
      delegationOptions.budget ?? (await openSqliteBudgetReservations(database));
    if (outboundSealer && runtime.context.personalLocalRuns) {
      const ledger = runtime.context.personalLocalRuns;
      state.peer = new LocalPeerDelegation({
        handoffs,
        get peer() {
          return requirePeerConnections(runtime);
        },
        inbox,
        budget,
        base: delegationOptions.execution,
        runs: ledger.store,
        approvals: new SqlRunToolApprovalPort(sqliteEngine(database)),
        files: () => runtime.context.peerFiles?.service,
        continuation: async (actor, pairingId, reference, assert) => {
          const service = runtime.context.peerSync?.service;
          if (!service?.continuation) throw new Error('peer_material_pending');
          return service.continuation(actor.ownerId, pairingId, reference, assert);
        },
        capabilityAvailable: host.capabilityAvailable,
        readMaterial: async (actor, id, digest, assert) => {
          const validate = async () => {
            await assert();
            const metadata = await host.attachments.metadata(actor, id);
            if (metadata.digest !== digest) throw new Error('attachment_version_changed');
          };
          await validate();
          const attachment = await host.attachments.read(actor, id);
          const parser = host.attachmentParser();
          const result = await prepareAttachmentInput({
            attachment,
            protocol: '',
            ...(parser
              ? {
                  understand: () =>
                    host.documentAccess(actor, 'read', validate, () =>
                      parser.understandAttachment(actor, id)
                    ),
                  extractText: () =>
                    host.documentAccess(actor, 'read', validate, () =>
                      parser.extractAttachmentText(actor, id)
                    )
                }
              : {})
          });
          if (result.contentDigest !== digest) throw new Error('attachment_version_changed');
          await validate();
          return result;
        },
        agent: () => ledger.agent(),
        convergeStop: host.cancelBridgedRun,
        actor: async () => {
          const actor = await resolveActor();
          return actor?.ownerId ? { ...actor, ownerId: actor.ownerId } : null;
        },
        workspaceId: config.runtime.workspaceId,
        kick: host.kick,
        ...(delegationOptions.retentionMs === undefined
          ? {}
          : { retentionMs: delegationOptions.retentionMs })
      });
      const fiber = runtime.context.plugin(state.peer.plugin());
      await fiber;
      app.addHook('onClose', () => fiber.dispose());
    }
    const service =
      state.peer?.service ??
      new RemoteDelegationService({
        inbox,
        execution: delegationOptions.execution,
        budget,
        ...(delegationOptions.retentionMs === undefined
          ? {}
          : { retentionMs: delegationOptions.retentionMs })
      });
    // 06b/R21 usage ledger + conservative-settlement reconciler, and the
    // initiator-side recovery over the SAME budget instance. Composed here so
    // the initiator slice (resolver + lazy initiator, below) reuses exactly
    // this recovery — no second ledger gets minted beside it. The 'delegations'
    // domain migrates strictly +1, so the outbox v2 store initializes between
    // the inbox (v1, above) and the usage ledger (v3).
    const outbox = withDelegationWake(await openSqliteDelegationOutboxStore(database), [
      'recordOrder',
      'markCancelRequested'
    ]);
    state.outbox = outbox;
    const usage = await openSqliteDelegationUsageStore(database);
    const budgetRecovery = new DelegationBudgetRecovery({
      budget,
      reconciler: new DelegationBudgetReconciler({ usage })
    });
    // A04 request 17 (R21 账单桥): the billing composition over exactly
    // these stores — one wrap (threaded into the model target above), one
    // terminal true-up beat. The run-ledger read rides the SAME ledger the
    // admission mounted; an injected-target A1 host keeps the honest no-op
    // (getRun answers null forever, nothing is ever billed or released).
    delegationBilling.billing = createPersonalLocalDelegationBilling({
      inbox,
      usage,
      budget,
      budgetRecovery,
      runs:
        runtime.context.personalLocalRuns === undefined
          ? { getRun: async () => null }
          : {
              getRun: (runId) => runtime.context.personalLocalRuns!.store.getRun(runId),
              findDelegatedRun: (tenantId, key) =>
                runtime.context.personalLocalRuns!.store.getRunByIdempotency(
                  { tenantId, workspaceId: config.runtime.workspaceId },
                  key
                )
            },
      catalog: host.catalog,
      onError: (message) => app.log.warn(message)
    });
    // 03b device-credential judge (§9.6 amendment): the SAME identity owner
    // answers "which tenant does this credential speak for, and may it work
    // here" — resolve credential → owner user → workspace.access verdict
    // (A02's DeviceSubjectAuthorizer over the seeded directory; B0 member
    // baseline). Denials stay typed all the way to the route's 403.
    const deviceCredentials = await openSqliteDeviceAuthorizationStore(database);
    const directoryUsers = await openSqliteIdentityStore(database);
    const authorization = new IdentityAuthorizationService({
      operationProfile: 'use-only',
      users: directoryUsers,
      directory: new SqlRoleDirectoryStore(sqliteEngine(database)),
      transactor: new SqlIdentityTransactor(sqliteEngine(database)),
      audit: new SqlIdentityAuditWriter()
    });
    state.authorization = authorization;
    const deviceSubjects = new DeviceSubjectAuthorizer({
      devices: deviceCredentials,
      authorization
    });
    host.product.delegationTransport({
      service,
      deviceSubjects: delegationDeviceJudge({
        devices: deviceCredentials,
        users: directoryUsers,
        subjects: deviceSubjects
      }),
      resolvePrincipal: (request) => {
        const actor = request.localActor;
        if (!actor) throw new Error('Delegation transport reached without a local session');
        return { tenantId: actor.tenantId };
      }
    });
    // A05 read-only view faces (§9.2): the joined delegation rows (sessions
    // record + initiator-side outbox facts, null where no outbox row exists)
    // and the per-reference budget summary — display facts only; this route
    // pair derives nothing, holds no second state and cannot release or
    // reserve anything. Mounted inside the delegation composition because
    // its stores live here (outbox/usage above, the sessions-domain
    // delegation store from the composition context).
    host.product.delegationViews({
      readDeps: {
        delegations: sessions.delegations,
        outbox
      },
      usage,
      resolvePrincipal: (request) => {
        const actor = request.localActor;
        if (!actor) throw new Error('Delegation view reached without a local session');
        return { tenantId: actor.tenantId };
      }
    });
    // Initiator slice (A04 request 13 second half): the durable delegation
    // initiator over the SAME outbox this block owns — one per-scope seq
    // allocator, one order ledger, and the two-beat recovery below is its
    // crash window's convergence (no second ledger minted beside them).
    // Routing is the injected directory consulted per dispatch; absent ⇒ the
    // host's OWN real directory below. The initiator itself composes lazily:
    // initiatorScope labels THIS node inside the tenant (`local:<tenantId>`),
    // and the singleton tenant exists only after first bootstrap.
    //
    // The real directory (A04 request 13 second half, the A02 endpoint
    // registry consumed): `device:<id>` resolves through DeviceEndpointPort
    // over the SAME deviceTrust this host already opened — endpointOf's
    // total null contract (unpaired, blocked, every credential generation
    // past its offline hard deadline) IS the unrouted verdict, never a guess
    // — and the tenant is this host's singleton tenant, because the registry
    // lives on this owner DB so every device it knows belongs to it.
    // `cloud:<tenantId>` resolves to the configured cloud origin
    // (infrastructure YAML only, never a business credential); absent config
    // ⇒ honestly unrouted. `local:<tenantId>` is never an HTTP hop — the
    // target is a local owner like this one — so it answers unrouted and R01
    // reconcile holds the durable facts. Credentials (03b, user inspection
    // 2026-10-18): the injected `credentials` source rides every routed
    // endpoint live per call — an enrolled key attaches the Bearer the
    // target's deviceSubjects judge is the sole authority over; a scope
    // without an enrollment refuses locally with the typed
    // `delegation_credential_unavailable` instead of a doomed wire round
    // trip. The durable source of that enrollment is now the SAME deviceTrust
    // store this host already opened (A02's 03b slice implements
    // OutboundCredentialPort): its three-answer read feeds every routed scope
    // live per call, and its endpoint face feeds cloud-scope routing — one
    // per-target record, two read faces, never a second registry. An injected
    // source (E-OCRED lane tests) overrides per seam, never both halves of
    // the durable row.
    const targetDirectory: DelegationTargetDirectory =
      options.delegationInitiator?.directory ??
      createHostDelegationDirectory({
        endpoints: deviceTrust,
        resolveTenant: async () => (await actorResolution.resolve())?.tenantId ?? null,
        ...(config.personal?.cloudOrigin === undefined
          ? {}
          : { cloudOrigin: config.personal.cloudOrigin }),
        ...(options.delegationInitiator?.credentials === undefined
          ? {
              credentials: {
                // Direct pass-through: the store's ok answer already carries
                // deviceKey, its unavailable answer is the expired-deadline
                // refusal judged on floored time inside the store, and null
                // (nothing registered toward this target) maps to the typed
                // local refusal in the factory below.
                credentialFor: async (targetScope: string) => {
                  try {
                    return await deviceTrust.outboundCredentialOf(targetScope);
                  } catch (error) {
                    // A sealed row that cannot be opened (no vault, legacy
                    // plaintext, tampered ciphertext) is an UNUSABLE
                    // enrollment, not a routing gap: answer `unavailable`
                    // with the typed code so the transport refuses locally
                    // as `delegation_credential_unavailable` — never
                    // 'unreachable', never a keyless request. Unexpected
                    // failures still propagate.
                    if (error instanceof DeviceTrustError)
                      return { kind: 'unavailable' as const, reason: error.code };
                    throw error;
                  }
                }
              }
            }
          : { credentials: options.delegationInitiator.credentials }),
        ...(options.delegationInitiator?.enrollmentEndpoints === undefined
          ? {
              enrollmentEndpoints: {
                endpointFor: (targetScope: string) => deviceTrust.endpointFor(targetScope)
              }
            }
          : { enrollmentEndpoints: options.delegationInitiator.enrollmentEndpoints })
      });
    const defaultTransportResolver = createDelegationTargetResolver(targetDirectory, {
      resolveSourceTenant: async () => (await actorResolution.resolve())?.tenantId ?? null,
      ...(options.delegationInitiator?.fetchImpl === undefined
        ? {}
        : { fetchImpl: options.delegationInitiator.fetchImpl }),
      ...(options.delegationInitiator?.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.delegationInitiator.timeoutMs })
    });
    const transportResolver =
      state.peer?.resolver(defaultTransportResolver) ?? defaultTransportResolver;
    let initiatorMemo: NonNullable<
      Awaited<ReturnType<NonNullable<PersonalLocalRuntime['delegationInitiator']>>>
    > | null = null;
    const resolveDelegationInitiator = async () => {
      if (initiatorMemo) return initiatorMemo;
      const actor = await resolveActor();
      if (!actor) return null;
      const initiatorScope = `local:${actor.tenantId}`;
      initiatorMemo = {
        initiator: new RemoteDelegationInitiator({
          delegations: sessions.delegations,
          outbox,
          transport: transportResolver,
          initiatorScope,
          ...(options.delegationInitiator?.renewalPolicy === undefined
            ? {}
            : { renewalPolicy: options.delegationInitiator.renewalPolicy }),
          // W5-RECONCILE durable "why" (gate 附则 #7-E, option B): the driver
          // below appends ONE notice per (order, reason) to the session's OWN
          // event stream. `appendEvents` is idempotent per (source.kind,
          // source.eventId), so a repeated pass — or a restart — converges on
          // the already-recorded row instead of growing the log. A sink
          // failure is swallowed by design (the row outcome is the truth):
          // `reconcile()` still returns the typed outcome, and a missing sink
          // never rewrites a refusal into a fabricated fact.
          reconcileFailures: async (record) => {
            await sessions.store.appendEvents({ tenantId: actor.tenantId }, record.sessionId, [
              {
                eventId: record.eventId,
                type:
                  record.outcome === 'refused'
                    ? 'delegation.reconcile_refused'
                    : 'delegation.reconcile_local_failure',
                source: { kind: 'delegation', id: record.orderKey, eventId: record.eventId },
                actor: { type: 'service', id: 'delegation' },
                // One stable timeline row per recorded reason (projection
                // folds an unmapped type as `notice`). Child work never
                // writes main history, so this notice is the only line a
                // refused remote order contributes.
                itemId: `notice:${record.eventId}`,
                audience: 'members',
                payload: {
                  orderKey: record.orderKey,
                  targetScope: record.targetScope,
                  outcome: record.outcome,
                  reason: record.reason,
                  observedAt: record.observedAt
                },
                occurredAt: new Date(record.observedAt)
              }
            ]);
          },
          // F-A residual 2, option (c) (A01 ruling 2026-10-18): a pending
          // order stuck under a DETERMINISTIC refusal past the grace window
          // records ONE durable stall notice per episode. The eventId embeds
          // the episode's `firstRefusedAt`, so the probe window's forget step
          // never mints a second row for the same stall, and `appendEvents`'
          // per-(source.kind, source.eventId) idempotency absorbs restarts.
          // A sink failure is swallowed by the driver (the row outcome is the
          // truth, `still_pending` stands).
          pendingStalls: async (record) => {
            await sessions.store.appendEvents({ tenantId: actor.tenantId }, record.sessionId, [
              {
                eventId: record.eventId,
                type: 'delegation.pending_stall',
                source: { kind: 'delegation', id: record.orderKey, eventId: record.eventId },
                actor: { type: 'service', id: 'delegation' },
                itemId: `notice:${record.eventId}`,
                audience: 'members',
                payload: {
                  orderKey: record.orderKey,
                  targetScope: record.targetScope,
                  reason: record.reason,
                  firstRefusedAt: record.firstRefusedAt,
                  observedAt: record.observedAt,
                  attempts: record.attempts
                },
                occurredAt: new Date(record.observedAt)
              }
            ]);
          }
        }),
        initiatorScope,
        tenantId: actor.tenantId
      };
      return initiatorMemo;
    };
    // A04 request (W5-N2/W5-RECONCILE): `.reconcile(` had NO production
    // caller — the initiator was built and exposed but never driven, so an
    // order sent durably and not yet admitted stayed pending forever. One
    // pass per beat, on the SAME single recovery timer.
    //
    // F-B (round 58, A01 ruling): the enumeration reads the delegations
    // store's outbound scan — sessions holding delegations THIS node sent
    // (non-local execution scope, state pending/dispatched) — never the
    // `listOpenDelegations` read seam. That seam is tenant-wide and serves
    // the A05 views; it neither filters by execution scope nor pages, so
    // using it here enumerated local sessions (whose rows reconcile then
    // skipped) and could starve newer ones behind older history. The scan is
    // keyset-paged by session id: one bounded page per beat, the cursor
    // advances while pages are full and restarts from the head on a short
    // page, so every outbound session is eventually visited without ever
    // loading the whole set. A per-session throw is isolated to that session
    // (the durable sink above still records per-row outcomes); the outbox is
    // per-node, so this pass can never drive another host's orders, and the
    // store's own seq locks keep concurrent passes convergent.
    //
    // The initiator memo below is built for THIS host's singleton tenant, so
    // only rows of that tenant are driven. (The scan itself is not
    // tenant-keyed; a multi-tenant host would need a tenant-scoped scan
    // rather than reaching across scopes here.)
    let outboundScanCursor: string | undefined;
    const RECONCILE_SESSION_PAGE = 50;
    const RECONCILE_ORDER_LIMIT = 50;
    const reconcileRemoteOrders = async (
      tenantId: string
    ): Promise<{ progressed: boolean; hasMore: boolean }> => {
      const resolved = await resolveDelegationInitiator();
      if (!resolved) return { progressed: false, hasMore: false };
      const page = await sessions.delegations.scanSessionsWithOutboundDelegations(
        RECONCILE_SESSION_PAGE,
        outboundScanCursor
      );
      outboundScanCursor =
        page.length === RECONCILE_SESSION_PAGE ? page[page.length - 1]!.sessionId : undefined;
      let progressed = false;
      for (const target of page) {
        if (target.tenantId !== tenantId) continue;
        try {
          const outcomes = await resolved.initiator.reconcile(
            { tenantId },
            target.sessionId,
            RECONCILE_ORDER_LIMIT
          );
          if (
            outcomes.some(
              (o) => !['still_pending', 'unreachable', 'local_failure'].includes(o.outcome)
            )
          ) {
            progressed = true;
          }
        } catch (error) {
          // One session's store/transport failure must not stop the beat for
          // its siblings; the next pass retries it from the same enumeration.
          app.log.warn(
            { sessionId: target.sessionId, err: error },
            'delegation reconcile pass failed for one session'
          );
        }
      }
      return { progressed, hasMore: outboundScanCursor !== undefined };
    };
    let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
    let recoveryScheduledAt: number | undefined;
    let recoveryPass: Promise<unknown> | undefined;
    let recoveryStopped = false;
    const stopRecoveryTimer = () => {
      recoveryStopped = true;
      if (recoveryTimer) {
        clearTimeout(recoveryTimer);
        recoveryTimer = null;
        recoveryScheduledAt = undefined;
      }
    };
    app.addHook('onClose', async () => {
      stopRecoveryTimer();
      await recoveryPass;
    });
    const recoveryIntervalMs =
      delegationOptions.recoveryIntervalMs ?? (state.peer ? 1000 : undefined);
    if (recoveryIntervalMs !== undefined) {
      const maxRecoveryIntervalMs =
        delegationOptions.recoveryIntervalMs !== undefined ? recoveryIntervalMs : 15_000;
      let recoveryDelayMs = recoveryIntervalMs;
      let recoveryWakeRequested = false;
      const scheduleRecovery = (delayMs: number) => {
        if (recoveryStopped) return;
        const bounded = Math.max(0, Math.ceil(delayMs));
        const targetAt = Date.now() + bounded;
        if (recoveryTimer && recoveryScheduledAt !== undefined && recoveryScheduledAt <= targetAt)
          return;
        if (recoveryTimer) clearTimeout(recoveryTimer);
        recoveryScheduledAt = targetAt;
        recoveryTimer = setTimeout(runRecoveryPass, bounded);
        recoveryTimer.unref?.();
      };
      wakeRecovery = () => {
        if (recoveryStopped) return;
        recoveryDelayMs = recoveryIntervalMs;
        if (recoveryPass) {
          recoveryWakeRequested = true;
          return;
        }
        scheduleRecovery(0);
      };
      const runRecoveryPass = () => {
        if (recoveryStopped || recoveryPass) return;
        if (recoveryTimer) {
          clearTimeout(recoveryTimer);
          recoveryTimer = null;
          recoveryScheduledAt = undefined;
        }
        // The passes are scoped to THIS host's singleton tenant — resolved,
        // not assumed; before first bootstrap there is no tenant and nothing
        // to do. fenceAndRecover (R09 old-owner convergence) is the second
        // beat uses the original handoff records and paired device identity.
        // A sealed source never resumes merely because its transport recovered.
        let hasWork = false;
        let hasMorePages = false;
        let failed = false;
        recoveryPass = resolveActor()
          .then(async (actor) => {
            if (!actor) return;
            const recovered = await service.recover(actor.tenantId, 50);
            if (recovered.some((r) => !['live', 'waiting', 'unverifiable'].includes(r.outcome))) {
              hasWork = true;
            }
            const fenced = await service.fenceAndRecover(actor.tenantId, 50);
            if (fenced.some((r) => !['live', 'waiting', 'unverifiable'].includes(r.outcome))) {
              hasWork = true;
            }
            // A04 request 17: the terminal true-up rides the same beat —
            // pending reservations whose runs ended settle with their real
            // (or conservatively full) totals on every pass.
            await delegationBilling.billing!.convergeBudgetActuals(actor.tenantId);
            // W5-N2/W5-RECONCILE: converge orders this host SENT that the
            // target has not admitted yet (R01-safe re-send by the same key
            // and digest). Last on the beat so a transport stall can never
            // delay the target-side recover/fence passes above.
            const outbound = await reconcileRemoteOrders(actor.tenantId);
            if (outbound.progressed) hasWork = true;
            if (outbound.hasMore) hasMorePages = true;
          })
          .catch((error) => {
            failed = true;
            app.log.warn(error, 'delegation recovery pass failed');
          })
          .finally(() => {
            recoveryPass = undefined;
            if (recoveryStopped) return;
            if (recoveryWakeRequested) {
              recoveryWakeRequested = false;
              recoveryDelayMs = recoveryIntervalMs;
              scheduleRecovery(0);
            } else if ((hasWork || hasMorePages) && !failed) {
              recoveryDelayMs = recoveryIntervalMs;
              scheduleRecovery(recoveryIntervalMs);
            } else {
              const next = recoveryDelayMs;
              recoveryDelayMs = Math.min(maxRecoveryIntervalMs, recoveryDelayMs * 2);
              scheduleRecovery(next);
            }
          });
      };
      scheduleRecovery(recoveryIntervalMs);
    }
    // A04 request 17: one true-up pass at boot, independent of the timer —
    // a restart holding a terminal run with a still-pending reservation
    // converges immediately instead of waiting the first interval. Only the
    // billing pass (recover stays on its designed timer); pre-bootstrap
    // there is no actor yet, and the pass is the same honest no-op.
    // W5-RECONCILE rides the same startup beat for the SENT side: a restart
    // re-drives orders that were never admitted instead of leaving them
    // pending until the first interval.
    void resolveActor()
      .then(async (actor) => {
        if (!actor) return;
        await delegationBilling.billing!.convergeBudgetActuals(actor.tenantId);
        await reconcileRemoteOrders(actor.tenantId);
      })
      .catch((error) => app.log.warn(error, 'delegation startup pass failed'));
    state.target = {
      service,
      inbox,
      budget,
      budgetRecovery,
      stopRecovery() {
        stopRecoveryTimer();
      }
    };
    state.initiator = resolveDelegationInitiator;
  }
}
