import type { ExecutionPrincipal } from '@keeco/agent-runtime';

/**
 * Inbound identity and authorization ports. The adapter never
 * authenticates on its own and never reads credentials: it asks this port,
 * which the app composes from the server auth services. Missing
 * port, missing authentication, or a dependency failure is an explicit
 * refusal — there is no default-allow path through this adapter.
 */

/**
 * How the boundary AUTHENTICATED the caller (a server-derived fact, never a
 * client claim): a resolved user session cookie is 'http-session'; a machine
 * credential verified by the P01c authority is 'http-api-key'. The execution
 * provenance maps from THIS fact — there is no fixed converter anymore
 * (P01c §4: "user session maps to http-session, machine key to http-api-key;
 * the existing fixed http-session converter must be removed").
 */
export type A2AAuthenticationMethod = 'http-session' | 'http-api-key';

/**
 * The service-account facts the authority verified THIS request (P01c C5
 * re-reads the account on every authentication, so these are current, not
 * cached): the account identity plus its five-dim scope ceiling, exactly the
 * shape E01's machine mint re-checks before sealing execution provenance.
 */
export interface A2AMachineAccountFacts {
  readonly id: string;
  readonly status: string;
  readonly scopes: readonly string[];
  readonly endpointScope: readonly string[];
  readonly modelScope: readonly string[];
  readonly workspaceScope: readonly string[];
  readonly ipAllowlist: readonly string[];
}

/** Credential facts a machine-authenticated principal carries (never the token). */
export interface A2AMachineCredentialFacts {
  /** The gateway key row that authenticated — an audit reference only. */
  readonly credentialId: string;
  /** The key's scope facts (the ceiling this caller operates under). */
  readonly scopes: Record<string, unknown>;
  /** Live account facts as re-read by the authority for THIS authentication. */
  readonly account: A2AMachineAccountFacts;
}

/** Transport principal as derived from the authenticated request. */
export interface A2ATransportPrincipal {
  readonly kind: 'user' | 'service';
  readonly id: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly authenticatedBy: A2AAuthenticationMethod;
  /**
   * Present exactly when authenticatedBy === 'http-api-key'. Carried so
   * per-operation authorization can enforce the credential's protocol-use
   * grant from CURRENT facts — a valid bearer alone never opens the
   * protocol.
   */
  readonly machine?: A2AMachineCredentialFacts;
}

/**
 * Narrow host context the HTTP boundary injects: the trusted
 * remote address of the CONNECTING SOCKET and the routed request path.
 * Proxy headers (X-Forwarded-For etc.) are deliberately NOT facts — an
 * arbitrary client can send any value it likes there; only a deployment's
 * own trusted proxy layer may narrow this, and it does so by producing the
 * address at the boundary, not by forwarding a header through.
 */
export interface A2AHostContext {
  readonly remoteAddress: string | null;
  readonly endpoint: string | null;
}

/** Full subject reference — kind+id+tenant+workspace compare as ONE identity. */
export interface A2ASubjectRef {
  readonly kind: 'user' | 'service';
  readonly id: string;
  readonly tenantId: string;
  readonly workspaceId: string;
}

/** The caller's own subject as a full reference. */
export function subjectRefOf(principal: A2ATransportPrincipal): A2ASubjectRef {
  return {
    kind: principal.kind,
    id: principal.id,
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId
  };
}

export type A2AOperation =
  | { readonly kind: 'read-card'; readonly agentKey: string }
  | { readonly kind: 'submit'; readonly agentKey: string }
  | { readonly kind: 'read-task'; readonly agentKey: string; readonly owner: A2ASubjectRef }
  | { readonly kind: 'cancel-task'; readonly agentKey: string; readonly owner: A2ASubjectRef }
  | { readonly kind: 'list-tasks'; readonly agentKey: string }
  | { readonly kind: 'outbound-send'; readonly peerId: string }
  /**
   * Remote reads/cancels through an approved peer connection. The adapter
   * additionally anchors these to the caller's OWN outbound intents (scope
   * check inside the store key) — the peer is the destination, not a local
   * caller, so holding a Service object proves nothing here either.
   */
  | { readonly kind: 'read-remote-task'; readonly peerId: string; readonly owner: A2ASubjectRef }
  | { readonly kind: 'cancel-remote-task'; readonly peerId: string; readonly owner: A2ASubjectRef };

export type A2AAuthorizationDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: string; readonly message: string };

export interface A2AAuthorizationPort {
  /**
   * Derives the transport principal from the request headers plus the narrow
   * host context captured at the HTTP boundary (socket remote address,
   * routed path). Returns null for an unauthenticated caller. A dependency
   * failure must throw (fail closed); it must never fall back to an
   * anonymous-allow.
   */
  authenticate(input: {
    readonly headers: Readonly<Record<string, string | string[] | undefined>>;
    readonly host: A2AHostContext;
  }): Promise<A2ATransportPrincipal | null>;

  /**
   * Per-operation authorization for an AUTHENTICATED principal: tenant,
   * workspace, subject, install/publication checks. Implementations fail
   * closed (throw → deny).
   */
  authorize(
    principal: A2ATransportPrincipal,
    operation: A2AOperation
  ): Promise<A2AAuthorizationDecision>;

  /**
   * Explicit transport-principal → local-execution-principal mapping.
   * Pure derivation: client body fields (tenant, contextId, taskId, metadata)
   * never widen what this returns. The mapping follows the AUTHENTICATION
   * FACT: session-authenticated users map to the 'http-session' source; a
   * machine-authenticated service principal maps through the E01 machine
   * mint (see A2AMachineExecutionPrincipalMint) — a fixed http-session
   * converter for both is exactly what this port must NOT do.
   */
  executionPrincipalOf(principal: A2ATransportPrincipal): ExecutionPrincipal;
}

/**
 * Execution principal for a SESSION-authenticated user transport principal.
 * This is the only fixed mapping left, and it is honest: a resolved session
 * cookie is genuinely an HTTP-transport-derived session. Anything else — a
 * service principal, or a user principal without the session fact — is a
 * contract violation and throws instead of being relabeled.
 */
export function sessionExecutionPrincipalOf(principal: A2ATransportPrincipal): ExecutionPrincipal {
  if (principal.kind !== 'user' || principal.authenticatedBy !== 'http-session') {
    throw new Error(
      `execution principal requested for a non-session principal (kind=${principal.kind}, authenticatedBy=${principal.authenticatedBy})`
    );
  }
  return {
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    subject: { kind: 'user', id: principal.id },
    source: 'http-session',
    delegatedBy: null
  };
}

/**
 * The mint that derives an ExecutionPrincipal for a machine-authenticated
 * service principal: provenance 'http-api-key', subject
 * {kind:'service'}, delegatedBy null — the account OWNER is attribution,
 * never the acting subject and never a fabricated delegation. E01 landed the
 * machine PrincipalSource, so the default implementation is real
 * (principalOfMachineCredential from @keeco/agent-runtime, wired by the
 * app adapter); deployments may substitute their own, but nothing may
 * relabel a machine principal as 'http-session' or 'trusted-local'.
 */
export type A2AMachineExecutionPrincipalMint = (
  principal: A2ATransportPrincipal
) => ExecutionPrincipal;

/**
 * Runtime shape guard for values read back from a ServerCallContext state bag
 * (and for what the authorization port may return). Beyond the raw shape,
 * every identifier segment must be a NON-EMPTY string: an empty tenant,
 * workspace or subject would silently collide every such principal into one
 * scope, which the scope-key identity cannot tolerate. The authentication
 * fact must be present, and a machine-authenticated principal must carry its
 * credential facts. Character-set policy for identifiers belongs to the
 * authentication authority, not to this guard — anything non-empty and
 * string-typed is structurally admitted and unambiguously encoded by
 * scopeKeyOf.
 */
export function isA2ATransportPrincipal(value: unknown): value is A2ATransportPrincipal {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (
    (v['kind'] === 'user' || v['kind'] === 'service') &&
    typeof v['id'] === 'string' &&
    v['id'].length > 0 &&
    typeof v['tenantId'] === 'string' &&
    v['tenantId'].length > 0 &&
    typeof v['workspaceId'] === 'string' &&
    v['workspaceId'].length > 0
  ) {
    if (v['authenticatedBy'] !== 'http-session' && v['authenticatedBy'] !== 'http-api-key')
      return false;
    const machine = v['machine'];
    if (v['authenticatedBy'] === 'http-session') return machine === undefined;
    if (typeof machine !== 'object' || machine === null) return false;
    const m = machine as Record<string, unknown>;
    if (typeof m['credentialId'] !== 'string' || m['credentialId'].length === 0) return false;
    if (typeof m['scopes'] !== 'object' || m['scopes'] === null || Array.isArray(m['scopes']))
      return false;
    // Machine facts without the live account ceiling are incomplete
    // provenance — the E01 mint re-checks exactly these, so they must ride
    // along from authentication.
    const account = m['account'];
    if (typeof account !== 'object' || account === null) return false;
    const a = account as Record<string, unknown>;
    if (typeof a['id'] !== 'string' || a['id'].length === 0) return false;
    if (typeof a['status'] !== 'string') return false;
    for (const dim of ['scopes', 'endpointScope', 'modelScope', 'workspaceScope', 'ipAllowlist']) {
      const values = a[dim];
      if (!Array.isArray(values) || !values.every((item) => typeof item === 'string')) return false;
    }
    return true;
  }
  return false;
}
