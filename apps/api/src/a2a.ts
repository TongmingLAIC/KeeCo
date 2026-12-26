import { localizedAsset } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { Plugin } from '@keeco/cordis';
import type { SessionGuard } from './session-auth.js';
import type { AgentLifecycleService } from '@keeco/agent-platform';
import type { AgentRunService, RunStore } from '@keeco/agent-runtime';
import { principalOfMachineCredential } from '@keeco/agent-runtime';
import { SecretsBox } from '@keeco/secrets';
import {
  LiveApprovedPeerDirectory,
  defineA2AProtocolPlugin,
  isPeerApprovalLive,
  isPeerCredentialLive,
  peerCredentialBinding,
  sessionExecutionPrincipalOf,
  type A2AAuthorizationPort,
  type A2ACardSource,
  type A2AHostContext,
  type A2AInboundBudgets,
  type A2AMachineExecutionPrincipalMint,
  type A2APeerApprovalStore,
  type A2APeerCredentialAuthority,
  type A2APeerCredentialRequest,
  type A2APeerCredentialResolver,
  type A2APeerCredentialVault,
  type A2APublishedAgent,
  type A2AProtocolStore,
  type A2ASessionProjection,
  type A2ASubjectRef,
  type A2ATransportPrincipal
} from '@keeco/protocol-a2a';
import type { MachineCredentialAuthority } from './protocol-authentication.js';
import { readSessionToken } from './session-auth.js';

/**
 * P25b production A2A assembly (thin adapter — the domain semantics live in
 * @keeco/protocol-a2a and the owning domain services). This module
 * contributes ONLY the app-edge glue the composition root (app.ts) wires:
 *
 * - CARD SOURCE: real agent-platform lifecycle — an agent is visible on an
 *   A2A card endpoint ONLY through the full installed-release chain
 *   (installation installed → pinned release not revoked → revision digest
 *   match → candidate digest match → live approving decision). No static
 *   fixtures, no draft specs, no graph specs (the chain itself refuses
 *   them). Submissions carry {agentId, installationId} so E01's
 *   ExecutionBindingAuthority re-proves the exact same chain at admission.
 *
 * - AUTHENTICATION/AUTHORIZATION (round 3): two honest paths, both re-verified
 *   on EVERY operation (idempotent replays included). USER: the browser
 *   session cookie resolved through IdentityService; an Origin header naming
 *   anything outside the trusted origins refuses the cookie outright (no
 *   cross-site rides). SERVICE: a gateway bearer credential verified by the
 *   P01c MachineCredentialAuthority against the real key store and
 *   service-account facts, narrowed by the narrow HOST CONTEXT the HTTP
 *   boundary captured (socket remote address + routed endpoint — never an
 *   arbitrary X-Forwarded-For); the subject is always the SERVICE ACCOUNT,
 *   never its owner. Machine callers additionally need an explicit
 *   protocol-use grant in the credential scopes (a valid bearer is not
 *   protocol access). Execution provenance follows the authentication fact:
 *   session → 'http-session', machine → E01's 'http-api-key' mint
 *   (principalOfMachineCredential re-checking the live account facts this
 *   authentication re-read — landed in agent-runtime, so the full service
 *   chain is real). Request bodies, query strings and proxy headers are
 *   never principal sources; task read/cancel compare the FULL subject
 *   kind+id+tenant+workspace.
 *
 * - APPROVED PEERS: the outbound half resolves peers through the persistent
 *   approval store on every operation (LiveApprovedPeerDirectory — no
 *   caching, revocation is real-time) and decrypts credentials only through
 *   a scope-aware resolver that re-verifies peer + scope + origin + the
 *   sealed reference against the CURRENT approval record before unsealing.
 *   The credential itself is an ENCRYPTED CONFIGURATION fact (review1),
 *   implemented by defineSecretsBoxPeerCredentials below: sealed with the
 *   existing secrets package, AAD-bound to tenant/workspace/peer/origin/
 *   credentialRef/revision, rotated and revoked through a narrow per-subject
 *   management authority. It is deliberately independent of the inbound
 *   machine-credential table (gateway_api_keys holds irreversible hashes of
 *   tokens presented TO this deployment; it can never yield an outbound
 *   remote-peer secret). A cached or remotely rotated card can never widen
 *   permissions; redirect responses are hard errors at the origin-pinned
 *   fetch layer.
 *
 * Fail-closed everywhere: missing required dependencies throw at factory
 * time (no InMemory defaults, no anonymous degradation, no success demo).
 */

/** The deployment's single runtime scope (same shape app.ts derives). */
export interface A2ARuntimeScope {
  readonly tenantId: string;
  readonly workspaceId: string;
}

export interface A2AProductionDeps {
  readonly mayUseRelease?: (userId: string, agentId: string, releaseId: string) => Promise<boolean>;
  /** REQUIRED: real identity service (session resolution). */
  readonly identity: { resolveSession: SessionGuard['resolve'] };
  /** REQUIRED: real agent lifecycle (installations → pinned releases). */
  readonly lifecycle: AgentLifecycleService;
  /** REQUIRED: the real run ledger service (E01-resolved submissions). */
  readonly runService: AgentRunService;
  /** B08 single-loop routing after a durable A2A accept (I-12 either/or;
   * 'unrouted' = refused or awaiting a matching execution owner, R09.2). */
  readonly routeRun?: (run: {
    readonly id: string;
    readonly tenantId: string;
  }) => Promise<'bridge' | 'legacy' | 'unrouted'>;
  /**
   * US11 unified-Session projection for accepted peer tasks (migration map
   * §2: child Run + participant facts). Absent keeps legacy behavior; the
   * composition root injects the real adapter over the session stores.
   */
  readonly sessionProjection?: A2ASessionProjection | null;
  /** REQUIRED: run store for reads/events. */
  readonly runStore: RunStore;
  /** REQUIRED: protocol fact store (InMemory or Pg over the P25b DDL). */
  readonly protocolStore: A2AProtocolStore;
  /** REQUIRED: approved-peer authorization facts (persistent directory). */
  readonly peerApprovals: A2APeerApprovalStore;
  /**
   * Unseals the OUTBOUND peer credential for an approval the caller has
   * ALREADY re-verified. The REAL implementation is defineSecretsBoxPeerCredentials
   * below: an encrypted, scope-owned configuration sealed with the existing
   * secrets package (SecretsBox AES-256-GCM, AAD-bound to
   * tenant/workspace/peer/origin/credentialRef/revision). It is deliberately
   * NOT the inbound machine-credential table (gateway_api_keys): that table
   * stores irreversible token hashes presented TO this deployment and can
   * never provide — nor be reused as — an outbound remote-peer secret
   * (review1). Absent = outbound credentials fail closed (the resolver
   * throws); it must never become an empty-header demo.
   */
  readonly unsealPeerCredential?: (
    request: A2APeerCredentialRequest
  ) => Promise<Record<string, string>>;
  /** REQUIRED: deployment scope owning installations and peer approvals. */
  readonly scope: A2ARuntimeScope;
  /**
   * OPTIONAL: P01c machine-credential authentication for the boundary
   * (service principals via gateway bearer credentials). Absent = bearer
   * credentials are refused fail-closed (no fabricated service subjects).
   */
  readonly machine?: A2AMachineAuth;
}

export interface A2AProductionConfig {
  /** Absolute base URL of this deployment's A2A endpoints (card interfaces). */
  readonly baseUrl: string;
  /** Session cookie name — the same one the session guard reads. */
  readonly cookieName: string;
  /** Extra trusted origins for the cookie Origin gate (default: baseUrl's). */
  readonly trustedOrigins?: readonly string[];
  readonly blockingWaitMs?: number;
  readonly pollIntervalMs?: number;
  readonly requestTimeoutMs?: number;
  readonly verifyListPageSize?: number;
  readonly allowAnonymousCard?: boolean;
  /** T7 inbound abuse budgets (rate / recursion / run cost); absent = unbounded. */
  readonly budgets?: A2AInboundBudgets;
  /** App-owned dispatch pump, called after a durable accept (non-blocking). */
  readonly kickExecution?: () => void;
}

// ---------------------------------------------------------------------------
// Card source: the real publication chain
// ---------------------------------------------------------------------------

/**
 * Projects A2A-visible agents from LIVE installations only. Every candidate
 * walks the full proof chain; any failure (uninstalled, revoked release,
 * digest drift, superseded approval, graph semantics) simply removes the
 * agent from the answer — the same refusal the E01 submission would get,
 * surfaced at visibility time.
 */
export function installedAgentCardSource(deps: {
  readonly lifecycle: AgentLifecycleService;
  readonly scope: A2ARuntimeScope;
  readonly security?: A2APublishedAgent['security'];
}): A2ACardSource {
  const { lifecycle, scope } = deps;
  const findPublishedAgent: NonNullable<A2ACardSource['findPublishedAgent']> = async (
    agentId,
    principal
  ) => {
    if (principal && principal.tenantId !== scope.tenantId) return null;
    try {
      const resolved = await lifecycle.resolveInstalledConfig({
        allowGraph: true,
        tenantId: scope.tenantId,
        agentId
      });
      const installation = resolved.installation;
      const spec = resolved.canonicalSpec;
      if (spec.protocolPolicy?.a2a !== true) return null;
      // T7 runtime deactivation (0226): the LIVE switch, not the immutable
      // per-revision policy, decides visibility — flipping it removes the
      // agent from discovery on the next listing, with no republish.
      if (await lifecycle.isA2ADisabled(scope.tenantId, installation.agentId)) return null;
      const publicCard =
        resolved.release.audience === 'store' && spec.protocolPolicy.publicCard === true;
      const display = localizedAsset(spec.metadata, spec.metadata.i18n?.defaultLocale ?? 'zh-CN');
      const name = display.name || installation.agentId;
      return {
        publicCard,
        ...(deps.security ? { security: deps.security } : {}),
        agentKey: installation.agentId,
        name,
        description: display.description,
        // The immutable revision identity is the honest card version.
        version: resolved.revision.revisionDigest,
        skills: publicCard
          ? [
              {
                id: installation.agentId,
                name,
                description: display.description || name,
                tags: spec.metadata.tags ?? []
              }
            ]
          : spec.dependencyRequirements
              .filter((dep) => dep.kind === 'skill')
              .map((dep) => ({
                id: dep.id,
                name: dep.id,
                description: `skill dependency ${dep.id}`,
                tags: []
              })),
        // The adapter accepts text parts only (server-side admission).
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        tools: spec.pluginBindings.flatMap((binding) => [...binding.operations]),
        agent: { agentId: installation.agentId, installationId: installation.id }
      };
    } catch {
      // Not live: uninstalled, revoked, drifted or graph-semantic —
      // invisible and non-executable, exactly like the E01 refusal.
      return null;
    }
  };
  return {
    findPublishedAgent,
    async listPublishedAgents(principal) {
      if (principal && principal.tenantId !== scope.tenantId) return [];
      const published: A2APublishedAgent[] = [];
      for (const installation of await lifecycle.listInstallations(scope.tenantId)) {
        if (installation.status !== 'installed') continue;
        const agent = await findPublishedAgent(installation.agentId, principal);
        if (agent) published.push(agent);
      }
      return published;
    }
  };
}

// ---------------------------------------------------------------------------
// Authorization: real sessions, per-operation re-verification
// ---------------------------------------------------------------------------

function headerSingleton(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string
): string | null {
  const raw = headers[name];
  if (raw === undefined) return null;
  if (Array.isArray(raw)) return raw[0] ?? null;
  return raw;
}

/**
 * The default protocol-use grant over a machine credential's scope facts
 * (P01c §2.3: a key without an explicit protocol permission never opens the
 * A2A endpoint — the legacy gateway's "no endpoints field = unrestricted"
 * semantics do NOT auto-extend here). A deployment can substitute its own
 * policy through `machine.protocolGrant`.
 */
export function a2aProtocolUseGranted(scopes: Record<string, unknown>): boolean {
  const protocols = scopes['protocols'];
  if (Array.isArray(protocols) && protocols.some((entry) => entry === 'a2a')) return true;
  return scopes['a2a'] === true;
}

/**
 * Machine-credential composition for the A2A boundary. The
 * authority is P01c's `createMachineCredentialAuthority` (apps/api/src/
 * protocol-authentication.ts): a REAL gateway bearer credential verified
 * against the key store, bound to an ACTIVE service account, narrowed by the
 * key's IP allowlist and endpoint scope using the HOST CONTEXT the boundary
 * captured (never a client-supplied proxy header). The machine subject is
 * always `{kind:'service', id: account.id}` — the account owner is
 * attribution, never the principal.
 */
export interface A2AMachineAuth {
  /** P01c C5 authority (bearer + host context → machine credential facts). */
  readonly authority: MachineCredentialAuthority;
  /**
   * Optional deployment policy over the credential's CURRENT scope facts; the
   * default requires an explicit A2A protocol-use grant (see
   * a2aProtocolUseGranted). A valid bearer alone never invokes agents.
   */
  readonly protocolGrant?: (scopes: Record<string, unknown>) => boolean;
  /**
   * Optional override of the execution-principal mint for machine callers.
   * The DEFAULT is the honest E01 C3 mint (a2aMachineExecutionPrincipalMint
   * below → principalOfMachineCredential, provenance 'http-api-key'); a
   * deployment may substitute its own, but nothing may relabel a machine
   * principal as session-authenticated.
   */
  readonly executionPrincipal?: A2AMachineExecutionPrincipalMint;
}

/**
 * The DEFAULT machine execution-principal mint (E01 C3, landed): the account
 * facts carried on the transport principal — re-read by the P01c authority
 * for THIS very authentication — are re-checked by E01's
 * principalOfMachineCredential (credential↔account binding, active status,
 * tenant match, workspace ceiling) and sealed as execution provenance
 * 'http-api-key' with subject {kind:'service'} and delegatedBy null. The
 * facts are per-request fresh: authenticate() runs on EVERY operation, so a
 * disabled account or a narrowed ceiling fails the NEXT request, not a cache
 * expiry. Sync by design — the mapping is pure derivation from verified
 * facts, exactly like sessionExecutionPrincipalOf.
 */
export function a2aMachineExecutionPrincipalMint(
  scope: A2ARuntimeScope
): A2AMachineExecutionPrincipalMint {
  return (principal) => {
    if (
      principal.authenticatedBy !== 'http-api-key' ||
      principal.kind !== 'service' ||
      !principal.machine
    ) {
      throw new Error(
        'machine execution principal requires an http-api-key service principal with credential facts'
      );
    }
    return principalOfMachineCredential(
      {
        subjectKind: 'service',
        subjectId: principal.id,
        tenantId: principal.tenantId,
        credentialId: principal.machine.credentialId,
        authenticationMethod: 'http-api-key',
        credentialScopes: principal.machine.scopes,
        account: principal.machine.account
      },
      { tenantId: scope.tenantId, workspaceId: scope.workspaceId }
    );
  };
}

/**
 * Deployment A2A authentication + authorization (round 3: the fixed
 * http-session converter is gone). Two honest authentication paths, both
 * re-verified on EVERY operation:
 *
 * - USER: a live session cookie of an ACTIVE user of this deployment's
 *   tenant. An Origin header naming anything outside the trusted origins
 *   refuses the cookie outright (no cross-site rides). Provenance:
 *   'http-session'.
 * - SERVICE: a gateway bearer credential verified by the P01c machine
 *   authority against the REAL key store + service-account facts, narrowed
 *   by the trusted host context (socket remote address, routed endpoint).
 *   Provenance: 'http-api-key'. The plaintext token lives only inside the
 *   authority call.
 *
 * Request bodies, query strings, contextId/taskId and proxy headers are
 * never principal sources; named resources only LOCATE facts whose ownership
 * is compared as the FULL subject (kind+id+tenant+workspace).
 */
export function deploymentA2AAuthorization(deps: {
  readonly mayUseRelease?: A2AProductionDeps['mayUseRelease'];
  readonly identity: { resolveSession: SessionGuard['resolve'] };
  readonly peerApprovals: A2APeerApprovalStore;
  readonly lifecycle: AgentLifecycleService;
  readonly scope: A2ARuntimeScope;
  readonly cookieName: string;
  readonly trustedOrigins: readonly string[];
  /** Absent = machine authentication is not configured; bearers fail closed. */
  readonly machine?: A2AMachineAuth;
}): A2AAuthorizationPort {
  const { identity, peerApprovals, lifecycle, scope, cookieName, trustedOrigins, machine } = deps;
  const protocolGrant = machine?.protocolGrant ?? a2aProtocolUseGranted;
  // The honest E01 mint is the DEFAULT the moment machine auth is configured;
  // an explicit override wins, and no configuration at all fails closed.
  const machineMint =
    machine === undefined
      ? undefined
      : (machine.executionPrincipal ?? a2aMachineExecutionPrincipalMint(scope));
  const sameSubject = (a: A2ASubjectRef, b: A2ATransportPrincipal): boolean =>
    a.kind === b.kind &&
    a.id === b.id &&
    a.tenantId === b.tenantId &&
    a.workspaceId === b.workspaceId;
  return {
    async authenticate({
      headers,
      host
    }: {
      headers: Readonly<Record<string, string | string[] | undefined>>;
      host: A2AHostContext;
    }) {
      const origin = headerSingleton(headers, 'origin');
      if (origin !== null && !trustedOrigins.includes(origin)) return null;
      const cookie = headerSingleton(headers, 'cookie');
      const token = readSessionToken(cookie === null ? undefined : cookie, cookieName);
      if (token !== null) {
        const resolved = await identity.resolveSession(token);
        if (resolved === null) return null;
        if (resolved.user.tenantId !== scope.tenantId) return null;
        return {
          kind: 'user',
          id: resolved.user.id,
          tenantId: resolved.user.tenantId,
          workspaceId: scope.workspaceId,
          authenticatedBy: 'http-session'
        };
      }
      const bearer = headerSingleton(headers, 'authorization');
      if (bearer === null) return null;
      if (machine === undefined) return null; // machine auth not configured: fail closed
      let credential;
      try {
        credential = await machine.authority.authenticate({
          bearer,
          remoteAddress: host.remoteAddress,
          endpoint: host.endpoint
        });
      } catch {
        // Invalid / expired / revoked key, dead account, IP or endpoint
        // outside the credential's scope — all unauthenticated. The
        // authority's message (which may carry its codes) never leaks.
        return null;
      }
      if (credential.tenantId !== scope.tenantId) return null;
      return {
        kind: 'service',
        id: credential.subjectId,
        tenantId: credential.tenantId,
        workspaceId: scope.workspaceId,
        authenticatedBy: 'http-api-key',
        machine: {
          credentialId: credential.credentialId,
          scopes: credential.credentialScopes,
          // Live account facts this authentication re-read: the
          // mint re-checks them, and they ride the principal so no later
          // trust is placed in anything older than this request.
          account: {
            id: credential.account.id,
            status: credential.account.status,
            scopes: [...credential.account.scopes],
            endpointScope: [...credential.account.endpointScope],
            modelScope: [...credential.account.modelScope],
            workspaceScope: [...credential.account.workspaceScope],
            ipAllowlist: [...credential.account.ipAllowlist]
          }
        }
      };
    },

    async authorize(principal, operation) {
      if (principal.tenantId !== scope.tenantId || principal.workspaceId !== scope.workspaceId) {
        return {
          allowed: false,
          code: 'scope-mismatch',
          message: 'principal is outside this deployment scope'
        };
      }
      // Machine principals operate ONLY under a current protocol-use grant
      // from their credential facts — a valid bearer is not protocol access,
      // and an operation-scoped narrowing never widens later (the facts are
      // re-derived on every request by the boundary authentication).
      if (principal.authenticatedBy === 'http-api-key') {
        if (principal.kind !== 'service' || !principal.machine) {
          return {
            allowed: false,
            code: 'machine-facts-missing',
            message: 'machine principal carries no verifiable credential facts'
          };
        }
        if (!protocolGrant(principal.machine.scopes)) {
          return {
            allowed: false,
            code: 'machine-protocol-unauthorized',
            message: 'the credential has no A2A protocol-use grant'
          };
        }
        if (operation.kind === 'submit' && machineMint === undefined) {
          return {
            allowed: false,
            code: 'machine-execution-unavailable',
            message:
              'service-subject execution is not wired (no machine execution-principal mint); refusing instead of relabeling'
          };
        }
      }
      switch (operation.kind) {
        case 'list-tasks':
          // Visibility itself is chain-scoped (card source / ledger owner).
          return { allowed: true };
        case 'read-card':
        case 'submit': {
          // Real-time publication gate: the SAME proof chain the card source
          // and the E01 submission walk — a revoked/uninstalled agent stops
          // accepting submissions on its next request, not at cache expiry.
          try {
            const resolved = await lifecycle.resolveInstalledConfig({
              allowGraph: true,
              tenantId: scope.tenantId,
              personalUseBy: principal.kind === 'user' ? principal.id : null,
              agentId: operation.agentKey
            });
            if (resolved.canonicalSpec.protocolPolicy?.a2a !== true) {
              return {
                allowed: false,
                code: 'agent-a2a-disabled',
                message: 'agent has not enabled A2A discovery and invocation'
              };
            }
            // T7 runtime deactivation (0226): refuse on the next request —
            // in-flight runs keep their sealed bindings; only NEW read-card
            // and submit calls see this.
            if (await lifecycle.isA2ADisabled(scope.tenantId, operation.agentKey)) {
              return {
                allowed: false,
                code: 'agent-a2a-disabled',
                message: 'agent A2A exposure is deactivated'
              };
            }
            if (
              principal.kind === 'user' &&
              resolved.release.audience === 'store' &&
              resolved.canonicalSpec.protocolPolicy.publicCard &&
              !(await deps.mayUseRelease?.(principal.id, operation.agentKey, resolved.release.id))
            ) {
              return {
                allowed: false,
                code: 'release-access-required',
                message: 'Caller has no grant for this release.'
              };
            }
            return { allowed: true };
          } catch {
            // A card for an agent without a live release is not a forbidden read:
            // the card source's own real-time lookup answers 404 for it.
            if (operation.kind === 'read-card') return { allowed: true };
            return {
              allowed: false,
              code: 'agent-not-live',
              message: 'agent has no live installed release in this deployment'
            };
          }
        }
        case 'read-task':
        case 'cancel-task':
          // FULL subject compare: kind+id+tenant+workspace as one identity —
          // a same-string user/service pair never shares a task bucket.
          if (!sameSubject(operation.owner, principal)) {
            return {
              allowed: false,
              code: 'not-task-owner',
              message: 'task belongs to another subject'
            };
          }
          return { allowed: true };
        case 'outbound-send':
        case 'read-remote-task':
        case 'cancel-remote-task': {
          // Real-time approval gate: the CURRENT persistent record decides.
          // A revocation or disable takes effect on this very operation —
          // including on an idempotent replay of an earlier accepted send.
          const record = await peerApprovals.getPeerApproval({
            peerId: operation.peerId,
            tenantId: scope.tenantId,
            workspaceId: scope.workspaceId
          });
          if (record === null || !isPeerApprovalLive(record)) {
            return {
              allowed: false,
              code: 'peer-not-approved',
              message: 'peer is not approved for this deployment scope'
            };
          }
          return { allowed: true };
        }
        default:
          return { allowed: false, code: 'unknown-operation', message: 'unsupported operation' };
      }
    },

    executionPrincipalOf(principal) {
      // The mapping follows the AUTHENTICATION FACT — there is no fixed
      // converter: session users map to http-session; machine service
      // subjects map through the E01 'http-api-key' mint (the default
      // a2aMachineExecutionPrincipalMint unless the deployment overrode it).
      if (principal.authenticatedBy === 'http-session')
        return sessionExecutionPrincipalOf(principal);
      if (principal.authenticatedBy === 'http-api-key') {
        if (machineMint === undefined)
          throw new Error('machine execution principal mint is not wired');
        return machineMint(principal);
      }
      throw new Error(`unknown authentication fact: ${String(principal.authenticatedBy)}`);
    }
  };
}

// ---------------------------------------------------------------------------
// Credentials: scope-aware unsealing behind a re-verified approval
// ---------------------------------------------------------------------------

/**
 * Credential resolver for the outbound half. Every resolution re-reads the
 * CURRENT approval record and pins the unsealing to peer + caller scope +
 * approved origin + the exact sealed reference: an approval updated to a new
 * credentialRef or origin invalidates the old decryption path immediately,
 * and a missing unseal port fails closed instead of demo-succeeding.
 */
export function scopeAwarePeerCredentials(deps: {
  readonly peerApprovals: A2APeerApprovalStore;
  readonly unsealPeerCredential:
    ((request: A2APeerCredentialRequest) => Promise<Record<string, string>>) | undefined;
}): A2APeerCredentialResolver {
  const { peerApprovals, unsealPeerCredential } = deps;
  return {
    async resolveHeaders(request) {
      const record = await peerApprovals.getPeerApproval({
        peerId: request.peerId,
        tenantId: request.scope.tenantId,
        workspaceId: request.scope.workspaceId
      });
      if (record === null || !isPeerApprovalLive(record))
        throw new Error(`peer ${request.peerId} has no live approval for this scope`);
      let approvedOrigin: string;
      try {
        approvedOrigin = new URL(record.baseUrl).origin;
      } catch {
        throw new Error(`peer ${request.peerId} approval carries an unparseable origin`);
      }
      if (approvedOrigin !== request.origin)
        throw new Error(
          `credential is pinned to the approved origin ${approvedOrigin}, not ${request.origin}`
        );
      if (record.credentialRef !== request.credentialRef)
        throw new Error(
          `sealed reference no longer matches the current approval for peer ${request.peerId}`
        );
      if (unsealPeerCredential === undefined)
        throw new Error(
          'peer credential authority unavailable (no encrypted peer-credential configuration wired); outbound credentials fail closed'
        );
      return unsealPeerCredential(request);
    }
  };
}

// ---------------------------------------------------------------------------
// Outbound peer credentials: the REAL encrypted configuration (review1)
// ---------------------------------------------------------------------------

/** Refusal by the narrow management authority (per subject + approved peer). */
export class PeerCredentialManagementRefusedError extends Error {
  constructor(
    readonly peerId: string,
    reason: string | undefined
  ) {
    super(
      `credential management for peer ${peerId} was refused for this subject${reason === undefined ? '' : `: ${reason}`}`
    );
    this.name = 'PeerCredentialManagementRefusedError';
  }
}

/** Operator-facing view of a stored configuration — ciphertext never returns. */
export interface PeerCredentialView {
  readonly peerId: string;
  readonly credentialRef: string;
  readonly origin: string;
  readonly revision: number;
  readonly updatedAt: Date;
}

export interface SecretsBoxPeerCredentialsDeps {
  /** REQUIRED: sealed configuration persistence (memory or Pg vault). */
  readonly vault: A2APeerCredentialVault;
  /**
   * REQUIRED: the EXISTING secrets package box (AES-256-GCM, AAD). No new
   * crypto, no second key vault — the deployment's SecretsBox, its master
   * key supplied through the deployment's explicit management input.
   */
  readonly box: SecretsBox;
  /** REQUIRED: approvals — management and unsealing both re-verify them. */
  readonly peerApprovals: A2APeerApprovalStore;
  /**
   * REQUIRED: the narrow subject authorization for credential management.
   * "Same deployment tenant" is never a substitute for a current decision
   * that targets THIS subject and THIS approved peer.
   */
  readonly authority: A2APeerCredentialAuthority;
  /** REQUIRED: deployment scope owning approvals and configurations. */
  readonly scope: A2ARuntimeScope;
}

/**
 * The production outbound credential boundary over the existing secrets
 * package (review1). Two sides, one storage:
 *
 * - `unseal` is the REAL `unsealPeerCredential` port: given a request the
 *   caller already re-verified against the live approval, it re-reads the
 *   CURRENT encrypted configuration for (scope, peer), re-checks liveness,
 *   origin and reference, and opens the ciphertext with SecretsBox under the
 *   AAD binding (tenant/workspace/peer/origin/credentialRef/revision). The
 *   plaintext header set exists only inside this call and only ever leaves it
 *   on the wire to the pinned peer origin.
 *
 * - `configure`/`revoke` are the management surface. Every write goes through
 *   the narrow per-subject authority AND a live approval, seals the headers
 *   under the NEXT revision's binding (so a rotation invalidates the previous
 *   ciphertext even if a stale copy were restored byte-for-byte), and links
 *   the approval's credentialRef to the configuration. Views returned to
 *   operators carry no ciphertext.
 */
export function defineSecretsBoxPeerCredentials(deps: SecretsBoxPeerCredentialsDeps): {
  readonly unseal: (request: A2APeerCredentialRequest) => Promise<Record<string, string>>;
  readonly configure: (input: {
    readonly subject: { readonly kind: string; readonly id: string };
    readonly peerId: string;
    readonly headers: Record<string, string>;
    readonly now?: Date;
  }) => Promise<PeerCredentialView>;
  readonly revoke: (input: {
    readonly subject: { readonly kind: string; readonly id: string };
    readonly peerId: string;
    readonly now?: Date;
  }) => Promise<boolean>;
} {
  const missing: string[] = [];
  if (!deps.vault) missing.push('vault');
  if (!deps.box) missing.push('box');
  if (!deps.peerApprovals) missing.push('peerApprovals');
  if (!deps.authority) missing.push('authority');
  if (!deps.scope) missing.push('scope');
  if (missing.length > 0)
    throw new Error(
      `secrets-box peer credentials: refusing activation, missing deps: ${missing.join(', ')}`
    );
  const { vault, box, peerApprovals, authority, scope } = deps;

  const requireManagementGrant = async (
    subject: { kind: string; id: string },
    peerId: string
  ): Promise<void> => {
    const decision = await authority.authorizeCredentialManagement({
      subject,
      peerId,
      scope: { tenantId: scope.tenantId, workspaceId: scope.workspaceId }
    });
    if (!decision.allowed) throw new PeerCredentialManagementRefusedError(peerId, decision.reason);
  };

  const requireLiveApproval = async (
    peerId: string
  ): Promise<{ baseUrl: string; credentialRef: string | null }> => {
    const record = await peerApprovals.getPeerApproval({
      peerId,
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId
    });
    if (record === null || !isPeerApprovalLive(record))
      throw new Error(`peer ${peerId} has no live approval for this deployment scope`);
    return { baseUrl: record.baseUrl, credentialRef: record.credentialRef };
  };

  return {
    async unseal(request) {
      const record = await vault.getCredential({
        tenantId: request.scope.tenantId,
        workspaceId: request.scope.workspaceId,
        peerId: request.peerId
      });
      if (record === null)
        throw new Error(
          `peer ${request.peerId} has no credential configuration for this scope (fail closed)`
        );
      if (!isPeerCredentialLive(record))
        throw new Error(`peer ${request.peerId} credential configuration is revoked`);
      if (record.origin !== request.origin)
        throw new Error(
          `credential is bound to the origin ${record.origin}, not ${request.origin}`
        );
      if (record.credentialRef !== request.credentialRef)
        throw new Error(
          `sealed reference no longer matches the configuration for peer ${request.peerId}`
        );
      let headers: unknown;
      try {
        // The revision in the AAD is the STORED revision — the exact context
        // the ciphertext was sealed under. Any drift (scope copy, origin move,
        // restored old ciphertext, ref swap) fails authentication here.
        const plaintext = box.decrypt(
          record.sealedHeaders,
          peerCredentialBinding({
            tenantId: record.tenantId,
            workspaceId: record.workspaceId,
            peerId: record.peerId,
            origin: record.origin,
            credentialRef: record.credentialRef,
            revision: record.revision
          })
        );
        headers = JSON.parse(plaintext) as unknown;
      } catch (error) {
        // Stable message; the cause (a SecretsError carrying key-slot ids,
        // never key material or plaintext) stays chained for operators.
        throw new Error(`peer ${request.peerId} credential could not be opened`, {
          cause: error
        });
      }
      if (
        typeof headers !== 'object' ||
        headers === null ||
        Array.isArray(headers) ||
        Object.entries(headers).some(([, value]) => typeof value !== 'string')
      )
        throw new Error(`peer ${request.peerId} credential configuration is malformed`);
      return headers as Record<string, string>;
    },

    async configure(input) {
      await requireManagementGrant(input.subject, input.peerId);
      const approval = await requireLiveApproval(input.peerId);
      for (const [name, value] of Object.entries(input.headers)) {
        if (name.trim() === '' || typeof value !== 'string')
          throw new Error('peer credential headers must be non-empty names with string values');
      }
      let origin: string;
      try {
        origin = new URL(approval.baseUrl).origin;
      } catch {
        throw new Error(`peer ${input.peerId} approval carries an unparseable origin`);
      }
      const current = await vault.getCredential({
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        peerId: input.peerId
      });
      const credentialRef = current?.credentialRef ?? newEntityId();
      const nextRevision = (current?.revision ?? 0) + 1;
      const now = input.now ?? new Date();
      const stored = await vault.setCredential({
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        peerId: input.peerId,
        credentialRef,
        origin,
        // Sealed under the NEXT revision's binding: the moment this lands,
        // the previous ciphertext no longer authenticates anywhere.
        sealedHeaders: box.encrypt(
          JSON.stringify(input.headers),
          peerCredentialBinding({
            tenantId: scope.tenantId,
            workspaceId: scope.workspaceId,
            peerId: input.peerId,
            origin,
            credentialRef,
            revision: nextRevision
          })
        ),
        sealedByKeyId: box.activeKeyId,
        createdBy: `${input.subject.kind}:${input.subject.id}`,
        now,
        expectedPriorRevision: current?.revision ?? null
      });
      // Link the approval to the configuration (an approval carrying a stale
      // reference would fail closed at unseal time; keep the pair coherent).
      if (approval.credentialRef !== stored.credentialRef) {
        const linked = await peerApprovals.updatePeer({
          peerId: input.peerId,
          tenantId: scope.tenantId,
          workspaceId: scope.workspaceId,
          credentialRef: stored.credentialRef,
          now
        });
        if (linked === null)
          throw new Error(`peer ${input.peerId} approval disappeared during credential linking`);
      }
      return {
        peerId: stored.peerId,
        credentialRef: stored.credentialRef,
        origin: stored.origin,
        revision: stored.revision,
        updatedAt: stored.updatedAt
      };
    },

    async revoke(input) {
      await requireManagementGrant(input.subject, input.peerId);
      return vault.revokeCredential({
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        peerId: input.peerId,
        now: input.now ?? new Date()
      });
    }
  };
}

// ---------------------------------------------------------------------------
// Production plugin factory
// ---------------------------------------------------------------------------

/**
 * The thin production assembly: real card source + real session
 * authorization + live approved-peer directory + scope-aware credentials,
 * wrapped in the official protocol plugin. Every required dependency must be
 * present — anything missing throws here, refusing activation before any
 * service starts (no InMemory stand-ins, no anonymous mode).
 */
export function defineA2AProductionPlugin(
  deps: A2AProductionDeps,
  config: A2AProductionConfig
): Plugin.Object<void> {
  const missing: string[] = [];
  if (!deps.identity) missing.push('identity');
  if (!deps.lifecycle) missing.push('lifecycle');
  if (!deps.runService) missing.push('runService');
  if (!deps.runStore) missing.push('runStore');
  if (!deps.protocolStore) missing.push('protocolStore');
  if (!deps.peerApprovals) missing.push('peerApprovals');
  if (!deps.scope) missing.push('scope');
  if (missing.length > 0)
    throw new Error(
      `a2a production plugin: refusing activation, missing deps: ${missing.join(', ')}`
    );
  if (!config?.cookieName) throw new Error('a2a production plugin: cookieName is required');

  const trustedOrigins = [new URL(config.baseUrl).origin, ...(config.trustedOrigins ?? [])];
  const securitySchemes: NonNullable<A2APublishedAgent['security']>['securitySchemes'] = {
    session: {
      scheme: {
        $case: 'apiKeySecurityScheme',
        value: {
          name: config.cookieName,
          location: 'cookie',
          description: 'KeeCo session at the publishing site'
        }
      }
    }
  };
  if (deps.machine)
    securitySchemes.bearer = {
      scheme: {
        $case: 'httpAuthSecurityScheme',
        value: {
          scheme: 'Bearer',
          bearerFormat: '',
          description: 'Service credential with A2A permission for this endpoint'
        }
      }
    };
  const agents = installedAgentCardSource({
    ...deps,
    security: {
      securitySchemes,
      securityRequirements: Object.keys(securitySchemes).map((name) => ({
        schemes: { [name]: { list: [] } }
      }))
    }
  });
  const authorization = deploymentA2AAuthorization({
    identity: deps.identity,
    peerApprovals: deps.peerApprovals,
    lifecycle: deps.lifecycle,
    scope: deps.scope,
    cookieName: config.cookieName,
    trustedOrigins,
    mayUseRelease: deps.mayUseRelease,
    ...(deps.machine !== undefined ? { machine: deps.machine } : {})
  });
  return defineA2AProtocolPlugin(
    {
      agents,
      authorization,
      runService: deps.runService,
      ...(deps.routeRun ? { routeRun: deps.routeRun } : {}),
      ...(deps.sessionProjection ? { sessionProjection: deps.sessionProjection } : {}),
      runStore: deps.runStore,
      protocolStore: deps.protocolStore,
      peers: new LiveApprovedPeerDirectory(deps.peerApprovals),
      credentials: scopeAwarePeerCredentials({
        peerApprovals: deps.peerApprovals,
        unsealPeerCredential: deps.unsealPeerCredential
      })
    },
    {
      baseUrl: config.baseUrl,
      ...(config.blockingWaitMs !== undefined ? { blockingWaitMs: config.blockingWaitMs } : {}),
      ...(config.pollIntervalMs !== undefined ? { pollIntervalMs: config.pollIntervalMs } : {}),
      ...(config.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: config.requestTimeoutMs }
        : {}),
      ...(config.verifyListPageSize !== undefined
        ? { verifyListPageSize: config.verifyListPageSize }
        : {}),
      ...(config.allowAnonymousCard !== undefined
        ? { allowAnonymousCard: config.allowAnonymousCard }
        : {}),
      ...(config.budgets !== undefined ? { budgets: config.budgets } : {}),
      ...(config.kickExecution !== undefined ? { kickExecution: config.kickExecution } : {})
    }
  );
}
