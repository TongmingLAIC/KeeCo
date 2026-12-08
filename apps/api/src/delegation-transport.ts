import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  DELEGATION_TRANSPORT_PROTOCOL_VERSION,
  SUPPORTED_DELEGATION_TRANSPORT_PROTOCOL_VERSIONS,
  delegationReceiveCancelRequestSchema,
  delegationReceiveOrderRequestSchema,
  delegationRenewRequestSchema
} from '@keeco/contracts';
import type {
  DelegationInboxReceipt,
  DelegationOrderIdentity,
  DelegationOrderPayload,
  DelegationTransportPort,
  ReceiveCancelOutcome,
  RemoteDelegationService,
  RemoteOrderResult,
  RenewOrderOutcome,
  TargetTransportResolver
} from '@keeco/session';
import type { DeviceAuthorizationPort, DeviceSubjectAuthorizer } from '@keeco/identity';

/**
 * EC-06a remote-delegation transport (edge-cloud, interfaces.md §9.6): the
 * target-side wire over A04's frozen `RemoteDelegationService` facade.
 *
 * Thin by the same discipline as the sync transport: validate against the
 * contracts DTOs, check the explicit protocol version FIRST (H09 — an
 * unlisted version fails visibly with the supported list, never a guessed
 * interpretation), refuse a body tenant that is not the authenticated
 * principal's, then hand the frozen facade its three entries. Every response
 * carries a real inbox receipt — the routes never invent durable state.
 *
 * Authorization: the caller is the CONNECTED initiator principal — either the
 * host's local session (cookie) or, since the 03b pairing surfaces landed, a
 * paired device credential presented as `Authorization: Bearer <deviceKey>`.
 * The routes do not judge credentials themselves: `deviceSubjects` (one call,
 * A02's `DeviceSubjectAuthorizer` seam behind it) decides allow + tenant; a
 * deny is a typed 403 with the reason, never a silent fallback that would
 * reinterpret the request under a different principal.
 */

/** The authenticated caller every tenant-bearing body must agree with. */
export interface DelegationTransportPrincipal {
  readonly tenantId: string;
}

/** One device-credential judgment for this transport (§9.6 amendment). */
export interface DelegationDeviceSubjectVerdict {
  readonly allowed: boolean;
  readonly reason: string;
  /** Present iff allowed: the tenant this credential speaks for on this host. */
  readonly tenantId?: string;
}

export interface DelegationTransportOptions {
  readonly service: RemoteDelegationService;
  /** Throws (or 401s via its caller) when no authenticated principal. */
  readonly resolvePrincipal: (request: FastifyRequest) => DelegationTransportPrincipal;
  /**
   * 03b device-credential path: present ⇒ a Bearer key is judged here (with
   * the body tenant when the request carries one, else the credential's own
   * owner-tenant on this host — receipt/result polling carries no body).
   * Absent ⇒ Bearer requests find no session either and answer 401
   * (fail-closed; a credential this host cannot judge never gains access).
   */
  readonly deviceSubjects?: {
    judge(input: { deviceKey: string; tenantId?: string }): Promise<DelegationDeviceSubjectVerdict>;
  };
}

/**
 * A device credential speaks for its owner's tenant. A tenant named by the request is judged
 * as given, never swapped for the owner's; the directory is read only when the request names
 * none, since a poll must still be answered with a tenant.
 */
export function delegationDeviceJudge(deps: {
  devices: Pick<DeviceAuthorizationPort, 'resolveDevicePrincipal'>;
  users: { getUser(id: string): Promise<{ tenantId: string } | null | undefined> };
  subjects: Pick<DeviceSubjectAuthorizer, 'authorize'>;
}): NonNullable<DelegationTransportOptions['deviceSubjects']> {
  return {
    judge: async ({ deviceKey, tenantId }) => {
      const principal = await deps.devices.resolveDevicePrincipal({ deviceKey });
      if (!principal) return { allowed: false, reason: 'unknown_credential' };
      if (!principal.ownerUserId) return { allowed: false, reason: 'no_owner_user' };
      let scopeTenantId = tenantId;
      if (scopeTenantId === undefined) {
        const owner = await deps.users.getUser(principal.ownerUserId);
        if (!owner) return { allowed: false, reason: 'no_owner_user' };
        scopeTenantId = owner.tenantId;
      }
      const decision = await deps.subjects.authorize({
        deviceKey,
        scope: { kind: 'tenant', tenantId: scopeTenantId },
        permission: 'workspace.access'
      });
      return decision.allowed
        ? { allowed: true, reason: 'allowed', tenantId: scopeTenantId }
        : { allowed: false, reason: decision.reason };
    }
  };
}

type CallerResolution =
  { kind: 'ok'; tenantId: string } | { kind: 'denied'; reason: string } | { kind: 'anonymous' };

const bearerDeviceKey = (request: FastifyRequest): string | null => {
  const header = request.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const key = header.slice('Bearer '.length).trim();
  return key.length > 0 ? key : null;
};

const errorBody = (code: string, message: string) => ({ error: { code, message } });

export function registerDelegationTransportRoutes(
  app: FastifyInstance,
  options: DelegationTransportOptions
): void {
  /**
   * Who is calling: the device credential when one is presented and this
   * host can judge it, else the local session, else anonymous (401). The
   * session resolver's "no principal" throw is the anonymous fact — mapped
   * here, not leaked as a 500.
   */
  const resolveCaller = async (
    request: FastifyRequest,
    bodyTenantId?: string
  ): Promise<CallerResolution> => {
    const deviceKey = bearerDeviceKey(request);
    if (deviceKey !== null && options.deviceSubjects) {
      const verdict = await options.deviceSubjects.judge(
        bodyTenantId === undefined ? { deviceKey } : { deviceKey, tenantId: bodyTenantId }
      );
      if (!verdict.allowed) return { kind: 'denied', reason: verdict.reason };
      return { kind: 'ok', tenantId: verdict.tenantId ?? bodyTenantId! };
    }
    try {
      return { kind: 'ok', tenantId: options.resolvePrincipal(request).tenantId };
    } catch {
      return { kind: 'anonymous' };
    }
  };

  const callerError = (
    reply: { code: (status: number) => { send: (body: unknown) => void } },
    resolution: CallerResolution
  ): resolution is Exclude<CallerResolution, { kind: 'ok' }> => {
    if (resolution.kind === 'denied') {
      reply.code(403).send({
        error: {
          code: 'delegation_principal_denied',
          message: `Delegation credential denied: ${resolution.reason}`,
          reason: resolution.reason
        }
      });
      return true;
    }
    if (resolution.kind === 'anonymous') {
      reply
        .code(401)
        .send(
          errorBody('delegation_authentication_required', 'No authenticated delegation principal')
        );
      return true;
    }
    return false;
  };

  app.post('/api/v1/delegation-orders', async (request, reply) => {
    const parsed = delegationReceiveOrderRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send(errorBody('INVALID_REQUEST', 'Invalid delegation order request'));
      return reply;
    }
    // H09: version check precedes everything — an unlisted version gets the
    // supported list, never a partial parse of the payload behind it.
    if (
      !SUPPORTED_DELEGATION_TRANSPORT_PROTOCOL_VERSIONS.includes(parsed.data.protocolVersion as 1)
    ) {
      reply.code(400).send({
        error: {
          code: 'delegation_version_unsupported',
          message: `Protocol version ${parsed.data.protocolVersion} is not supported`,
          supportedProtocolVersions: SUPPORTED_DELEGATION_TRANSPORT_PROTOCOL_VERSIONS
        }
      });
      return reply;
    }
    const caller = await resolveCaller(request, parsed.data.tenantId);
    if (callerError(reply, caller)) return reply;
    if (parsed.data.tenantId !== caller.tenantId) {
      reply
        .code(403)
        .send(errorBody('delegation_scope_mismatch', 'Delegation tenant is not the caller'));
      return reply;
    }
    const result = await options.service.receiveOrder(
      caller.tenantId,
      parsed.data.identity,
      parsed.data.payload
    );
    // The facade's result is the wire body verbatim (the cancel face's
    // discipline): receipt-bearing kinds carry the receipt, and the R13
    // transient pause carries its reason instead — never a fabricated
    // receipt-shaped body for a state that wrote no row.
    if (result.kind === 'paused') {
      return { kind: 'paused', reason: result.reason };
    }
    return { kind: result.kind, receipt: result.receipt };
  });

  app.post('/api/v1/delegation-orders/:orderKey/cancel', async (request, reply) => {
    const orderKey = (request.params as { orderKey: string }).orderKey;
    const parsed = delegationReceiveCancelRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send(errorBody('INVALID_REQUEST', 'Invalid delegation cancel request'));
      return reply;
    }
    if (
      !SUPPORTED_DELEGATION_TRANSPORT_PROTOCOL_VERSIONS.includes(parsed.data.protocolVersion as 1)
    ) {
      reply.code(400).send({
        error: {
          code: 'delegation_version_unsupported',
          message: `Protocol version ${parsed.data.protocolVersion} is not supported`,
          supportedProtocolVersions: SUPPORTED_DELEGATION_TRANSPORT_PROTOCOL_VERSIONS
        }
      });
      return reply;
    }
    if (parsed.data.orderKey !== orderKey) {
      reply
        .code(400)
        .send(errorBody('INVALID_REQUEST', 'Cancel body and path name different orders'));
      return reply;
    }
    const caller = await resolveCaller(request, parsed.data.tenantId);
    if (callerError(reply, caller)) return reply;
    if (parsed.data.tenantId !== caller.tenantId) {
      reply
        .code(403)
        .send(errorBody('delegation_scope_mismatch', 'Delegation tenant is not the caller'));
      return reply;
    }
    // R17/R05: barrier first, facts second — the facade's outcome is the wire
    // body verbatim; unknown_order (post-GC) is 404, a fact to surface.
    const outcome: ReceiveCancelOutcome = await options.service.receiveCancel(
      caller.tenantId,
      orderKey
    );
    if (outcome.outcome === 'unknown_order') {
      reply.code(404).send(errorBody('delegation_order_not_found', 'No such delegation order'));
      return reply;
    }
    return outcome;
  });

  app.post('/api/v1/delegation-orders/:orderKey/renew', async (request, reply) => {
    const orderKey = (request.params as { orderKey: string }).orderKey;
    const parsed = delegationRenewRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400).send(errorBody('INVALID_REQUEST', 'Invalid delegation renewal request'));
      return reply;
    }
    if (
      !SUPPORTED_DELEGATION_TRANSPORT_PROTOCOL_VERSIONS.includes(parsed.data.protocolVersion as 1)
    ) {
      reply.code(400).send({
        error: {
          code: 'delegation_version_unsupported',
          message: `Protocol version ${parsed.data.protocolVersion} is not supported`,
          supportedProtocolVersions: SUPPORTED_DELEGATION_TRANSPORT_PROTOCOL_VERSIONS
        }
      });
      return reply;
    }
    if (parsed.data.orderKey !== orderKey) {
      reply
        .code(400)
        .send(errorBody('INVALID_REQUEST', 'Renewal body and path name different orders'));
      return reply;
    }
    const caller = await resolveCaller(request, parsed.data.tenantId);
    if (callerError(reply, caller)) return reply;
    if (parsed.data.tenantId !== caller.tenantId) {
      reply
        .code(403)
        .send(errorBody('delegation_scope_mismatch', 'Delegation tenant is not the caller'));
      return reply;
    }
    // R15: applied/replay/conflict and the non-existence rejections are all
    // facts with a receipt; only unknown_order (post-GC) is a 404. The seq is
    // the initiator's server-allocated counter — the facade's (orderKey, seq)
    // idempotency settles replays and divergent-deadline conflicts.
    const outcome: RenewOrderOutcome = await options.service.renew(caller.tenantId, orderKey, {
      renewalSeq: parsed.data.renewalSeq,
      extendedDeadline: parsed.data.extendedDeadline,
      requestedAt: parsed.data.requestedAt
    });
    if (outcome.outcome === 'rejected' && outcome.reason === 'unknown_order') {
      reply.code(404).send(errorBody('delegation_order_not_found', 'No such delegation order'));
      return reply;
    }
    return outcome;
  });

  app.get('/api/v1/delegation-orders/:orderKey/receipt', async (request, reply) => {
    const orderKey = (request.params as { orderKey: string }).orderKey;
    const caller = await resolveCaller(request);
    if (callerError(reply, caller)) return reply;
    const receipt = await options.service.readReceipt(caller.tenantId, orderKey);
    if (!receipt) {
      reply.code(404).send(errorBody('delegation_order_not_found', 'No such delegation order'));
      return reply;
    }
    return { receipt };
  });

  app.get('/api/v1/delegation-orders/:orderKey/result', async (request, reply) => {
    const orderKey = (request.params as { orderKey: string }).orderKey;
    const caller = await resolveCaller(request);
    if (callerError(reply, caller)) return reply;
    const value = await options.service.readResult(caller.tenantId, orderKey);
    // 'unavailable' is an R19/R20 FACT (outside retention, never succeeded),
    // not an error — 200 either way, the receipt vocabulary tells the story.
    return value === null ? { status: 'unavailable' } : { status: 'loaded', value };
  });
}

// ---- initiator-side wire (DelegationTransportPort over HTTP) ------------------
//
// The other half of the seam: A04's `RemoteDelegationInitiator` consumes this
// port; the target side is the routes above. 'unreachable' is reserved for
// connectivity (fetch rejected / timed out) — everything the target ANSWERED
// is a real response or a typed failure the initiator wiring must surface,
// never a retryable silence.

export class DelegationVersionUnsupportedError extends Error {
  constructor(readonly supported: readonly number[]) {
    super(`Target supports delegation protocol versions: ${supported.join(', ')}`);
    this.name = 'DelegationVersionUnsupportedError';
  }
}

export class DelegationTransportError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'DelegationTransportError';
  }
}

/**
 * Initiator-side trusted credential source (A04 request 13, resume item 2).
 * LIVE per call by contract: the transport asks before every request, so a
 * rotated key lands on the next call and a revoked one refuses here — never a
 * static token captured at construction. 'unavailable' fails the call LOCALLY
 * with the typed `delegation_credential_unavailable` error: the request must
 * not go out (the target would only echo a denial we already know), and the
 * refusal must not masquerade as connectivity ('unreachable' stays
 * fetch-only).
 */
export interface DelegationTargetCredentialProvider {
  credential(): Promise<
    { kind: 'ok'; deviceKey: string } | { kind: 'unavailable'; reason: string }
  >;
}

export interface HttpDelegationTransportOptions {
  readonly baseUrl: string;
  readonly tenantId: string;
  readonly fetchImpl?: typeof fetch;
  /** Request timeout per call (default 30s). */
  readonly timeoutMs?: number;
  /**
   * Present ⇒ every request carries `Authorization: Bearer <deviceKey>` from
   * this provider (rotation/revocation live per call). Absent ⇒ no auth header
   * is sent and the TARGET's own fail-closed judge decides — an honest
   * composition choice for same-process/same-origin setups, never a bypass:
   * no client-side code path can forge or outlive a credential.
   */
  readonly credential?: DelegationTargetCredentialProvider;
}

export function createHttpDelegationTransport(
  options: HttpDelegationTransportOptions
): DelegationTransportPort {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;

  const call = async (path: string, init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (options.credential) {
      // Ask EVERY time: rotation lands on the next call, revocation refuses
      // before any bytes leave. A local refusal is a typed failure, not
      // 'unreachable' (that word stays reserved for fetch-level outcomes).
      // A source that THROWS (sealed row it cannot open, locked vault, store
      // failure) is still "no usable credential": classify it here so it can
      // never fall through the fetch-level catch below and masquerade as
      // connectivity. The reason keeps the underlying message for operators.
      let outcome: { kind: 'ok'; deviceKey: string } | { kind: 'unavailable'; reason: string };
      try {
        outcome = await options.credential.credential();
      } catch (error) {
        throw new DelegationTransportError(
          0,
          'delegation_credential_unavailable',
          `Delegation credential lookup failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
          // The typed source error (A02's DeviceTrustError carries
          // OUTBOUND_SECRETS_UNAVAILABLE / OUTBOUND_CREDENTIAL_UNREADABLE /
          // OUTBOUND_CREDENTIAL_UNSEALED) travels as `cause` so operators and
          // the UI can tell a locked vault from a tampered row without a new
          // wire code.
          { cause: error }
        );
      }
      if (outcome.kind !== 'ok') {
        throw new DelegationTransportError(
          0,
          'delegation_credential_unavailable',
          `No usable delegation credential: ${outcome.reason}`
        );
      }
      headers.set('authorization', `Bearer ${outcome.deviceKey}`);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await doFetch(`${options.baseUrl.replace(/\/+$/, '')}${path}`, {
        ...init,
        headers,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
  };

  const failTyped = async (response: Response): Promise<never> => {
    let code = 'transport_error';
    let message = `Delegation transport failed with ${response.status}`;
    let supported: number[] = [];
    try {
      // ONE body read (a Response answers json() once) carrying every field
      // the typed failures need — code, message and the H09 supported list.
      const body = (await response.json()) as {
        error?: { code?: unknown; message?: unknown; supportedProtocolVersions?: unknown };
      };
      if (typeof body?.error?.code === 'string') code = body.error.code;
      if (typeof body?.error?.message === 'string') message = body.error.message;
      if (Array.isArray(body?.error?.supportedProtocolVersions)) {
        supported = body.error.supportedProtocolVersions.filter(
          (v): v is number => typeof v === 'number'
        );
      }
    } catch {
      // Non-JSON error body — the status line is all the truth we have.
    }
    if (code === 'delegation_version_unsupported') {
      // H09: visible failure with the supported list — NEVER 'unreachable'.
      throw new DelegationVersionUnsupportedError(supported);
    }
    throw new DelegationTransportError(response.status, code, message);
  };

  const requestVersion = (body: Record<string, unknown>): string =>
    JSON.stringify({
      ...body,
      protocolVersion: DELEGATION_TRANSPORT_PROTOCOL_VERSION,
      tenantId: options.tenantId
    });

  return {
    async receiveOrder(
      tenantId: string,
      identity: DelegationOrderIdentity,
      payload: DelegationOrderPayload
    ): Promise<RemoteOrderResult | { kind: 'unreachable' }> {
      if (tenantId !== options.tenantId) {
        throw new DelegationTransportError(
          0,
          'delegation_scope_mismatch',
          'Transport is scoped to a different tenant'
        );
      }
      try {
        const response = await call('/api/v1/delegation-orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: requestVersion({ identity, payload })
        });
        if (!response.ok) return failTyped(response);
        return (await response.json()) as RemoteOrderResult;
      } catch (error) {
        if (
          error instanceof DelegationTransportError ||
          error instanceof DelegationVersionUnsupportedError
        )
          throw error;
        return { kind: 'unreachable' }; // fetch-level failure only
      }
    },

    async receiveCancel(
      tenantId: string,
      orderKey: string
    ): Promise<ReceiveCancelOutcome | { outcome: 'unreachable' }> {
      if (tenantId !== options.tenantId) {
        throw new DelegationTransportError(
          0,
          'delegation_scope_mismatch',
          'Transport is scoped to a different tenant'
        );
      }
      try {
        const response = await call(
          `/api/v1/delegation-orders/${encodeURIComponent(orderKey)}/cancel`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: requestVersion({ orderKey })
          }
        );
        if (!response.ok) return failTyped(response);
        return (await response.json()) as ReceiveCancelOutcome;
      } catch (error) {
        if (
          error instanceof DelegationTransportError ||
          error instanceof DelegationVersionUnsupportedError
        )
          throw error;
        return { outcome: 'unreachable' };
      }
    },

    async renewOrder(
      tenantId: string,
      orderKey: string,
      renewal: { renewalSeq: number; extendedDeadline: number; requestedAt: number }
    ): Promise<RenewOrderOutcome | { outcome: 'unreachable' }> {
      if (tenantId !== options.tenantId) {
        throw new DelegationTransportError(
          0,
          'delegation_scope_mismatch',
          'Transport is scoped to a different tenant'
        );
      }
      try {
        const response = await call(
          `/api/v1/delegation-orders/${encodeURIComponent(orderKey)}/renew`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: requestVersion({ orderKey, ...renewal })
          }
        );
        if (!response.ok) return failTyped(response);
        return (await response.json()) as RenewOrderOutcome;
      } catch (error) {
        if (
          error instanceof DelegationTransportError ||
          error instanceof DelegationVersionUnsupportedError
        )
          throw error;
        return { outcome: 'unreachable' };
      }
    },

    async readReceipt(
      tenantId: string,
      orderKey: string
    ): Promise<DelegationInboxReceipt | null | 'unreachable'> {
      if (tenantId !== options.tenantId) {
        throw new DelegationTransportError(
          0,
          'delegation_scope_mismatch',
          'Transport is scoped to a different tenant'
        );
      }
      try {
        const response = await call(
          `/api/v1/delegation-orders/${encodeURIComponent(orderKey)}/receipt`,
          { method: 'GET' }
        );
        if (response.status === 404) return null;
        if (!response.ok) return failTyped(response);
        const body = (await response.json()) as { receipt: DelegationInboxReceipt };
        return body.receipt;
      } catch (error) {
        if (
          error instanceof DelegationTransportError ||
          error instanceof DelegationVersionUnsupportedError
        )
          throw error;
        return 'unreachable';
      }
    },

    async readResult(
      tenantId: string,
      orderKey: string
    ): Promise<{ status: 'loaded'; value: unknown } | { status: 'unavailable' } | 'unreachable'> {
      if (tenantId !== options.tenantId) {
        throw new DelegationTransportError(
          0,
          'delegation_scope_mismatch',
          'Transport is scoped to a different tenant'
        );
      }
      try {
        const response = await call(
          `/api/v1/delegation-orders/${encodeURIComponent(orderKey)}/result`,
          {
            method: 'GET'
          }
        );
        if (!response.ok) return failTyped(response);
        return (await response.json()) as
          { status: 'loaded'; value: unknown } | { status: 'unavailable' };
      } catch (error) {
        if (
          error instanceof DelegationTransportError ||
          error instanceof DelegationVersionUnsupportedError
        )
          throw error;
        return 'unreachable';
      }
    }
  };
}

// ---- multi-target initiator routing (A04 request 13, resume item 2) ---------

/**
 * A routable delegation target: where its transport points and which
 * credential speaks for THIS initiator there. The directory is consulted per
 * dispatch, so endpoint and credential changes take effect on the next order —
 * routing always follows the durable delegation row's targetScope, never a
 * static table captured at startup.
 */
export interface DelegationTargetEndpoint {
  readonly baseUrl: string;
  readonly tenantId: string;
  readonly credential?: DelegationTargetCredentialProvider;
}

export interface DelegationTargetDirectory {
  resolve(targetScope: string): Promise<DelegationTargetEndpoint | null>;
}

/** Every entry answers 'unreachable' — an unrouted target is transport state
 *  (R01 reconcile retries later with the durable facts intact), never a
 *  fabricated denial and never a guess at some default endpoint. */
const unroutedTransport = (): DelegationTransportPort => ({
  async receiveOrder(): Promise<RemoteOrderResult | { kind: 'unreachable' }> {
    return { kind: 'unreachable' };
  },
  async receiveCancel(): Promise<ReceiveCancelOutcome | { outcome: 'unreachable' }> {
    return { outcome: 'unreachable' };
  },
  async renewOrder(): Promise<RenewOrderOutcome | { outcome: 'unreachable' }> {
    return { outcome: 'unreachable' };
  },
  async readReceipt(): Promise<DelegationInboxReceipt | null | 'unreachable'> {
    return 'unreachable';
  },
  async readResult(): Promise<
    { status: 'loaded'; value: unknown } | { status: 'unavailable' } | 'unreachable'
  > {
    return 'unreachable';
  }
});

/**
 * Build the `TargetTransportResolver` A04's `RemoteDelegationInitiator` takes:
 * durable targetScope → live endpoint lookup → per-target HTTP transport with
 * that target's credential. Unknown target ⇒ the unrouted port above. This is
 * the ONLY initiator-side routing rule — the composition root supplies the
 * directory (cloud: the connection/enterprise-device domain once it exposes
 * endpoints; personal: the configured cloud origin, which is infrastructure
 * YAML, never a business credential).
 */
export function createDelegationTargetResolver(
  directory: DelegationTargetDirectory,
  defaults: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    resolveSourceTenant?: () => Promise<string | null>;
  } = {}
): TargetTransportResolver {
  // Per-target memoization of the transport object only — the endpoint and
  // credential are re-resolved per dispatch below, so rotation/revocation and
  // endpoint moves stay live. The memo keeps the object identity stable for
  // callers that key on it.
  const transports = new Map<string, DelegationTransportPort>();
  return (targetScope: string): DelegationTransportPort => {
    const cached = transports.get(targetScope);
    if (cached) return cached;
    const remoteTenant = async (tenantId: string, endpoint: DelegationTargetEndpoint) => {
      if (!defaults.resolveSourceTenant) return tenantId;
      // The caller belongs to this host; the enrolled credential belongs to
      // the target host. Their local account scopes are deliberately distinct.
      if (tenantId !== (await defaults.resolveSourceTenant())) {
        throw new DelegationTransportError(
          0,
          'delegation_scope_mismatch',
          'Caller is outside this host account'
        );
      }
      return endpoint.tenantId;
    };
    const transport: DelegationTransportPort = {
      async receiveOrder(tenantId, identity, payload) {
        const endpoint = await directory.resolve(targetScope);
        if (!endpoint) return unroutedTransport().receiveOrder(tenantId, identity, payload);
        return createHttpDelegationTransport({ ...defaults, ...endpoint }).receiveOrder(
          await remoteTenant(tenantId, endpoint),
          identity,
          payload
        );
      },
      async receiveCancel(tenantId, orderKey) {
        const endpoint = await directory.resolve(targetScope);
        if (!endpoint) return unroutedTransport().receiveCancel(tenantId, orderKey);
        return createHttpDelegationTransport({ ...defaults, ...endpoint }).receiveCancel(
          await remoteTenant(tenantId, endpoint),
          orderKey
        );
      },
      async renewOrder(tenantId, orderKey, renewal) {
        const endpoint = await directory.resolve(targetScope);
        if (!endpoint) return unroutedTransport().renewOrder(tenantId, orderKey, renewal);
        return createHttpDelegationTransport({ ...defaults, ...endpoint }).renewOrder(
          await remoteTenant(tenantId, endpoint),
          orderKey,
          renewal
        );
      },
      async readReceipt(tenantId, orderKey) {
        const endpoint = await directory.resolve(targetScope);
        if (!endpoint) return unroutedTransport().readReceipt(tenantId, orderKey);
        return createHttpDelegationTransport({ ...defaults, ...endpoint }).readReceipt(
          await remoteTenant(tenantId, endpoint),
          orderKey
        );
      },
      async readResult(tenantId, orderKey) {
        const endpoint = await directory.resolve(targetScope);
        if (!endpoint) return unroutedTransport().readResult(tenantId, orderKey);
        return createHttpDelegationTransport({ ...defaults, ...endpoint }).readResult(
          await remoteTenant(tenantId, endpoint),
          orderKey
        );
      }
    };
    transports.set(targetScope, transport);
    return transport;
  };
}
