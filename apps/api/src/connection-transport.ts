import { ConnectionError, type ConnectionOperations } from '@keeco/connections';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  accountMergeCancelRequestSchema,
  accountMergeConfirmRequestSchema,
  accountMergeProposeRequestSchema,
  connectionLeaseRequestSchema,
  connectionReleaseRequestSchema,
  deviceCredentialRotateRequestSchema,
  deviceCredentialStatusRequestSchema,
  identityClaimStateSchema,
  pairingConsumeRequestSchema,
  pairingInvitationIssueRequestSchema,
  pairingInvitationRevokeRequestSchema,
  SUPPORTED_CONNECTION_TRANSPORT_PROTOCOL_VERSIONS,
  type IdentityClaimState
} from '@keeco/contracts';
import {
  AccountMergeError,
  DeviceTrustError,
  type AccountMergePort,
  type DeviceTrustPort
} from '@keeco/identity';
import { AccountClaimStateError } from '@keeco/session';

/**
 * B-batch connection transport routes (EC-03b/EC-04, interfaces.md §9.3).
 *
 * Thin by construction: validate against the contracts DTOs, pull the
 * presented proof from the right place, call the frozen identity port, map
 * typed errors to their status. Every identity decision — token validity,
 * invitation burn order, generation rotation, merge state — stays in
 * @keeco/identity; this file decides nothing about trust.
 *
 * Proof placement (frozen in the DTO header comment):
 * - Management routes (issue/revoke/rotate/lease) take the session token from
 *   the host's `readToken` (Authorization header or session cookie) — never
 *   from a body field. The port re-validates it internally, so these routes
 *   rely on no host pre-authentication.
 * - Rotate additionally accepts the device credential as its own proof (03b:
 *   the outbound enrollment flow holds only the key the target issued, never an
 *   account session). The presented Bearer value is routed by the identity
 *   port's own `acs_` rule — session twin or credential twin — and the port
 *   judges eligibility in both branches.
 * - Pre-session routes (consume, credential status) carry their own proof in
 *   the body: the invitation code and the device key ARE the authentication.
 * - Account merge carries both sides' proofs in the body per the port's
 *   dual-confirmation contract; the host gate only ensures the caller sits
 *   behind SOME live session.
 */

export interface ConnectionTransportOptions {
  readonly connections: ConnectionOperations;
  /** Present ⇒ the account-merge surface is mounted alongside pairing. */
  readonly accountMerge?: AccountMergePort;
  /**
   * §9.7 `IdentityClaimState` read view (A05 render surface): present ⇒ GET
   * /api/v1/connections/identity-claim serves the frozen connection-view DTO.
   * The gatherer (composition root) owns every fact — A03's pure projection
   * over A02's identity/merge facts — and throws A03's typed
   * AccountClaimStateError when a fact is not honestly derivable on this
   * host (mapped here to 503, never guessed around).
   */
  readonly identityClaim?: {
    // A02 R48 (2026-10-18): the subject is the route's authenticated session,
    // so the transport hands the request through — a host-level actor would
    // have no tenant/account on a multi-account cloud host.
    view(request: FastifyRequest): Promise<IdentityClaimState>;
  };
  /** Reads the presented session token; the port is the sole authority. */
  readonly readToken: (request: FastifyRequest) => string | null;
}

const invalid = (
  request: FastifyRequest,
  message: string
): {
  readonly error: { readonly code: string; readonly message: string; readonly requestId: string };
} => ({
  error: { code: 'INVALID_REQUEST', message, requestId: request.id }
});

type ReplyLike = { code: (status: number) => { send: (body: unknown) => void } };

function parse<T>(
  request: FastifyRequest,
  reply: ReplyLike,
  schema: { safeParse: (input: unknown) => { success: boolean; data?: T } },
  body: unknown
): T | undefined {
  const parsed = schema.safeParse(body);
  if (!parsed.success || parsed.data === undefined) {
    reply.code(400).send(invalid(request, 'Request body failed schema validation'));
    return undefined;
  }
  // H09 envelope gate (D batch, §9.3): absent protocolVersion means v1 — the
  // common case stays fieldless. An explicitly declared but unlisted version
  // is rejected here, before requireToken or any port call, with the
  // supported list so the caller can downgrade deliberately.
  const declared = (parsed.data as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  if (
    declared !== undefined &&
    !SUPPORTED_CONNECTION_TRANSPORT_PROTOCOL_VERSIONS.includes(declared as 1)
  ) {
    reply.code(400).send({
      error: {
        code: 'connection_version_unsupported',
        message: `Connection transport protocol version ${String(declared)} is not supported`,
        supportedProtocolVersions: SUPPORTED_CONNECTION_TRANSPORT_PROTOCOL_VERSIONS
      }
    });
    return undefined;
  }
  return parsed.data;
}

/** 401 with the port's own taxonomy when no token was presented. */
function requireToken(
  request: FastifyRequest,
  reply: FastifyReply,
  readToken: (request: FastifyRequest) => string | null
): string | undefined {
  const token = readToken(request);
  if (!token) {
    reply.code(401).send({
      error: {
        code: 'DEVICE_AUTH_REQUIRED',
        message: '请重新登录后管理设备。',
        requestId: request.id
      }
    });
    return undefined;
  }
  return token;
}

/** Maps DeviceTrustError/AccountMergeError to their frozen status + envelope. */
function failWith(request: FastifyRequest, reply: FastifyReply, error: unknown): void {
  if (error instanceof ConnectionError) {
    reply.code(503).send({ error: { code: error.code, message: '设备连接器暂时不可用。' } });
    return;
  }
  if (error instanceof DeviceTrustError || error instanceof AccountMergeError) {
    reply
      .code(error.statusCode)
      .send({ error: { code: error.code, message: error.message, requestId: request.id } });
    return;
  }
  throw error;
}

export function registerConnectionTransportRoutes(
  app: FastifyInstance,
  options: ConnectionTransportOptions
): void {
  const { connections, accountMerge, readToken } = options;
  const deviceTrust = connections.managementPort<DeviceTrustPort>('devices');

  // §9.7 IdentityClaimState read view (A05 renderer request, assembled
  // 2026-10-18): the frozen identityClaimStateSchema straight from the
  // composition root's gatherer — A03's pure projection over A02's identity
  // and merge facts. The route decides nothing: a typed
  // AccountClaimStateError means a fact is not honestly derivable on this
  // host, and that answers 503 with the code, never a guessed view. Belt-
  // and-braces: the served body is parsed against the frozen DTO so a
  // projection drift cannot reach a renderer as a valid row.
  if (options.identityClaim !== undefined) {
    app.get('/api/v1/connections/identity-claim', async (request, reply) => {
      try {
        const view = await options.identityClaim!.view(request);
        const parsed = identityClaimStateSchema.safeParse(view);
        if (!parsed.success) {
          app.log.error(
            { requestId: request.id, issues: parsed.error.issues.length },
            'identity claim view drifted from the frozen DTO'
          );
          return reply.code(500).send({
            error: {
              code: 'INTERNAL_ERROR',
              message: 'Request could not be completed',
              requestId: request.id
            }
          });
        }
        return reply.send(parsed.data);
      } catch (error) {
        if (error instanceof AccountClaimStateError) {
          return reply.code(503).send({
            error: { code: error.code, message: error.message, requestId: request.id }
          });
        }
        throw error;
      }
    });
  }

  app.post('/api/v1/connectors/devices/pairing/invitations', async (request, reply) => {
    const token = requireToken(request, reply, readToken);
    if (!token) return reply;
    const body = parse(request, reply, pairingInvitationIssueRequestSchema, request.body);
    if (!body) return reply;
    try {
      return await deviceTrust.createPairingInvitation({
        token,
        purpose: body.purpose,
        ...(body.ttlMs === undefined ? {} : { ttlMs: body.ttlMs }),
        ...(body.maxAttempts === undefined ? {} : { maxAttempts: body.maxAttempts })
      });
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/connectors/devices/pairing/invitations/revoke', async (request, reply) => {
    const token = requireToken(request, reply, readToken);
    if (!token) return reply;
    const body = parse(request, reply, pairingInvitationRevokeRequestSchema, request.body);
    if (!body) return reply;
    try {
      await deviceTrust.revokePairingInvitation({ token, invitationId: body.invitationId });
      return reply.code(204).send();
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/connectors/devices/pairing/consume', async (request, reply) => {
    const body = parse(request, reply, pairingConsumeRequestSchema, request.body);
    if (!body) return reply;
    try {
      return await deviceTrust.consumePairingInvitation({
        code: body.code,
        deviceKey: body.deviceKey,
        metadata: body.metadata,
        // endpointHint passthrough (A02 batch 8 ruling (b), 03b wiring): the
        // port validates it before the attempt burn and learns it as
        // source='pairing' with the identity it creates — the route never
        // interprets the value, it only forwards it.
        ...(body.endpointHint === undefined ? {} : { endpointHint: body.endpointHint })
      });
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/connectors/devices/credentials/rotate', async (request, reply) => {
    const token = requireToken(request, reply, readToken);
    if (!token) return reply;
    const body = parse(request, reply, deviceCredentialRotateRequestSchema, request.body);
    if (!body) return reply;
    try {
      // Two sanctioned proofs (03b production rotation closure, 2026-10-18):
      // an account session (`acs_…`, the management proof) keeps the session
      // twin; anything else presented as a Bearer credential is judged by the
      // credential twin, whose contract is exactly "the presented CURRENT
      // device key is the whole proof". The discriminator is the identity
      // port's own rule (`deviceSession` refuses every non-`acs_` token), so
      // the route adds no trust decision of its own — an unknown proof fails
      // typed 401 in either branch.
      const rotateWithCredential = () =>
        deviceTrust.rotateDeviceCredentialWithKey({
          currentDeviceKey: token,
          nextDeviceKey: body.nextDeviceKey
        });
      if (!token.startsWith('acs_')) return await rotateWithCredential();
      try {
        return await deviceTrust.rotateDeviceCredential({
          token,
          nextDeviceKey: body.nextDeviceKey
        });
      } catch (error) {
        // A raw device credential that happens to begin with the session
        // prefix is still a credential: retry the credential twin once. Its
        // generic 401 is the honest answer for every other `acs_` value that
        // names no live session, so this never widens the accepted set.
        if (!(error instanceof DeviceTrustError) || error.code !== 'DEVICE_AUTH_REQUIRED')
          throw error;
      }
      return await rotateWithCredential();
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/connectors/devices/credentials/status', async (request, reply) => {
    const body = parse(request, reply, deviceCredentialStatusRequestSchema, request.body);
    if (!body) return reply;
    try {
      // Unknown key ⇒ null with 200: no existence leak either way.
      return await deviceTrust.deviceCredentialStatus({ deviceKey: body.deviceKey });
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/connectors/devices/lease', async (request, reply) => {
    const token = requireToken(request, reply, readToken);
    if (!token) return reply;
    const body = parse(request, reply, connectionLeaseRequestSchema, request.body);
    if (!body) return reply;
    try {
      return {
        leased: await deviceTrust.leaseDeviceConnection({ token, connectionId: body.connectionId })
      };
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/connectors/devices/release', async (request, reply) => {
    const token = requireToken(request, reply, readToken);
    if (!token) return reply;
    const body = parse(request, reply, connectionReleaseRequestSchema, request.body);
    if (!body) return reply;
    try {
      // A public connection id is not a secret or authority to disconnect.
      await deviceTrust.releaseDeviceConnection(body.connectionId, token);
      return reply.code(204).send();
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  if (!accountMerge) return;

  app.post('/api/v1/account-merges', async (request, reply) => {
    const body = parse(request, reply, accountMergeProposeRequestSchema, request.body);
    if (!body) return reply;
    try {
      return await accountMerge.propose({
        sourceProof: body.sourceProof,
        targetProof: body.targetProof,
        ...(body.note == null ? {} : { note: body.note })
      });
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.get('/api/v1/account-merges/:planId', async (request, reply) => {
    const { planId } = request.params as { planId: string };
    try {
      const plan = await accountMerge.plan(planId);
      if (!plan) {
        reply.code(404).send({
          error: {
            code: 'MERGE_PLAN_NOT_FOUND',
            message: '未找到该账号合并计划。',
            requestId: request.id
          }
        });
        return;
      }
      return plan;
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/account-merges/:planId/confirm', async (request, reply) => {
    const body = parse(request, reply, accountMergeConfirmRequestSchema, request.body);
    if (!body) return reply;
    const { planId } = request.params as { planId: string };
    try {
      return await accountMerge.confirm({
        planId,
        sourceProof: body.sourceProof,
        targetProof: body.targetProof
      });
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/account-merges/:planId/cancel', async (request, reply) => {
    const body = parse(request, reply, accountMergeCancelRequestSchema, request.body);
    if (!body) return reply;
    const { planId } = request.params as { planId: string };
    try {
      return await accountMerge.cancel({ planId, proof: body.proof });
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.post('/api/v1/account-merges/:planId/execute', async (request, reply) => {
    const { planId } = request.params as { planId: string };
    try {
      return await accountMerge.execute({ planId });
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });

  app.get('/api/v1/account-merges/resolve/:accountId', async (request, reply) => {
    const { accountId } = request.params as { accountId: string };
    try {
      return { resolution: await accountMerge.resolveAccountId(accountId) };
    } catch (error) {
      failWith(request, reply, error);
      return reply;
    }
  });
}
