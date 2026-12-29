import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CONNECTION_TRANSPORT_PROTOCOL_VERSION,
  deviceCredentialRotatedSchema,
  pairingConsumedSchema
} from '@keeco/contracts';
import {
  DeviceTrustError,
  newSessionToken,
  type OutboundCredentialPort,
  type OutboundCredentialSealer
} from '@keeco/identity';
import type { SecretsAccess, SecretsBox } from '@keeco/secrets';

/**
 * Production outbound enrollment. Until this module,
 * `OutboundCredentialPort`'s write side (record/rotate/forget) had ZERO
 * production callers: the read faces fed delegation dispatch, but nothing on
 * a real matching path ever wrote the row they read. That made every
 * enrollment story test-injected only.
 *
 * The flow this module owns is the CONSUMING side of pairing: this host
 * generates a fresh device key, presents a pairing code to the TARGET's
 * `/api/v1/connectors/devices/pairing/consume`, verifies the target's answer
 * (strict schema + tenant match) and only then records the sealed credential
 * under the delegation scope. Facts are never taken from the caller — the
 * caller supplies WHICH target (scope + base URL) and the one-shot code; the
 * credential, generation, expiry and target tenant are the target's answer.
 *
 * Wire/durability honesty: the invitation burns at the target BEFORE the
 * local row exists. If the durable write then fails, the response says
 * exactly that (`remoteConsumed: true`, `enrolled: false`) instead of
 * pretending either half; recovery is a new invitation, never a replay of
 * the burned one. Rotation has the mirror window (`remoteRotated: true`,
 * `rotationPersisted: false`) and recovers by revoking and re-enrolling.
 */

/**
 * The adapter A02's sealed store takes: its `OutboundCredentialSealer` port
 * over the host's fail-closed `SecretsAccess`. Every method delegates — the
 * keyring semantics (locked/missing/unsupported, retired-slot window,
 * bounded refresh-on-miss) stay exactly where A02 froze them; this class
 * only names the port. No plaintext or dev-key fallback exists here.
 */
export class SecretsAccessOutboundSealer implements OutboundCredentialSealer {
  constructor(private readonly access: SecretsAccess) {}

  async activeKeyId(): Promise<string> {
    return (await this.access.box()).activeKeyId;
  }

  seal(plaintext: string, aad?: Uint8Array): Promise<string> {
    return this.access.seal(plaintext, aad);
  }

  unseal(ciphertext: string, aad?: Uint8Array): Promise<string> {
    return this.access.unseal(ciphertext, aad);
  }

  sealedByActiveKey(ciphertext: string, aad?: Uint8Array): Promise<boolean> {
    return this.access.sealedByActiveKey(ciphertext, aad);
  }
}

/**
 * The same adapter shape over the host's `SecretsBox` (A01's cloud
 * composition): app.ts already holds a fail-closed box for provider-credential
 * sealing, and A02's store takes the structural sealer port, so ONE keyring
 * serves both — no second key hierarchy and no plaintext fallback. Strings
 * and AAD pass through verbatim; every `SecretsError` bubbles unchanged so
 * the store's typed refusals keep their codes.
 */
export class SecretsBoxOutboundSealer implements OutboundCredentialSealer {
  constructor(private readonly box: SecretsBox) {}

  async activeKeyId(): Promise<string> {
    return this.box.activeKeyId;
  }

  async seal(plaintext: string, aad?: Uint8Array): Promise<string> {
    return this.box.encrypt(plaintext, aad);
  }

  async unseal(ciphertext: string, aad?: Uint8Array): Promise<string> {
    return this.box.decrypt(ciphertext, aad);
  }

  async sealedByActiveKey(ciphertext: string, aad?: Uint8Array): Promise<boolean> {
    return this.box.sealedByActiveKey(ciphertext, aad);
  }
}

/** Typed, explainable enrollment failures (mapped to HTTP by the routes). */
export class OutboundEnrollmentError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    message: string,
    readonly facts: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'OutboundEnrollmentError';
  }
}

/**
 * A target's answer is untrusted input. `expiresAt` must name an UNAMBIGUOUS
 * instant — a `Z` or an explicit `±HH:MM` suffix. A bare local date-time is
 * refused at this ingress (A02 W5-N1 boundary ruling, 2026-10-18): ECMAScript
 * interprets it in the HOST's timezone, so the same wire value would mean
 * different instants on different machines. Refusing here keeps the PG and
 * SQLite twins byte-identical on validation (neither needs its own strict
 * gate) while ensuring neither ever sees a timezone-ambiguous value.
 */
const CANONICAL_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function assertCanonicalInstant(
  value: string | null,
  field: string,
  facts: Record<string, unknown> = {}
): void {
  if (value === null) return;
  if (!CANONICAL_INSTANT.test(value) || Number.isNaN(Date.parse(value)))
    throw new OutboundEnrollmentError(
      'outbound_pairing_protocol_invalid',
      502,
      `目标返回的 ${field} 不是明确的时间点；在任何持久化写入前拒绝。`,
      facts
    );
}

/**
 * Scope gate: only `cloud:<tenantId>` scopes are enrollable through pairing.
 * A `device:<id>` scope names a device this host already knows from its OWN
 * inbound registry, and pairing-consume answers the joining device's id AT
 * the target — not the target's id here — so deriving a device scope from it
 * would be a guess. `local:` is never an HTTP hop. Anything else refuses
 * before any wire.
 */
function scopeTenant(targetScope: string): string {
  const prefix = 'cloud:';
  if (targetScope.startsWith(prefix)) {
    const tenantId = targetScope.slice(prefix.length);
    const characters = [...tenantId];
    const printable = !characters.some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f;
    });
    if (characters.length > 0 && characters.length <= 200 && printable) return tenantId;
  }
  throw new OutboundEnrollmentError(
    'outbound_enrollment_scope_unsupported',
    400,
    '只能通过配对注册 cloud:<tenantId> 范围的设备。'
  );
}

/**
 * The same five-gate endpoint validation the identity store applies
 * (`validateEndpointBaseUrl`): absolute http(s), a host, no userinfo, no
 * query/hash, bounded. Both the fetch and the recorded row use this exact
 * spelling, so the learned base URL can never differ from the one dialed.
 */
function normalizeTargetBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OutboundEnrollmentError('ENDPOINT_INVALID', 400, 'targetBaseUrl 必须是绝对地址。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new OutboundEnrollmentError(
      'ENDPOINT_INVALID',
      400,
      'targetBaseUrl 必须是 http(s) 地址。'
    );
  if (!url.hostname || url.username || url.password || url.search || url.hash)
    throw new OutboundEnrollmentError(
      'ENDPOINT_INVALID',
      400,
      'targetBaseUrl 必须包含主机名，且不能带凭据或查询串。'
    );
  const normalized = url.toString();
  if (normalized.length > 2048)
    throw new OutboundEnrollmentError('ENDPOINT_INVALID', 400, 'targetBaseUrl 过长。');
  return normalized;
}

const enrollRequestSchema = z
  .object({
    protocolVersion: z.number().int().positive().optional(),
    targetScope: z.string().min(1).max(200),
    targetBaseUrl: z.string().min(1).max(2048),
    /** The target-issued, one-shot pairing code. Never persisted. */
    code: z.string().min(1).max(512)
  })
  .strict();

const rotateRequestSchema = z
  .object({
    protocolVersion: z.number().int().positive().optional(),
    targetScope: z.string().min(1).max(200)
  })
  .strict();

export interface OutboundEnrollmentDeps {
  requireActive?(request: FastifyRequest): Promise<void> | void;
  /** The host's durable outbound registry (A02's sealed store). */
  readonly credentials: Pick<
    OutboundCredentialPort,
    | 'recordOutboundCredential'
    | 'rotateOutboundCredential'
    | 'forgetOutboundCredential'
    | 'outboundCredentialOf'
  >;
  /** This host's configured local origin — the `endpointHint` it teaches. */
  readonly localOrigin: string;
  readonly fetchImpl?: typeof fetch;
  /** Per-request timeout (default 15s). */
  readonly timeoutMs?: number;
}

const invalid = (requestId: string, code: string, message: string) => ({
  error: { code, message, requestId }
});

export function registerOutboundEnrollmentRoutes(
  app: FastifyInstance,
  deps: OutboundEnrollmentDeps
): void {
  const doFetch = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 15_000;

  const callTarget = async (
    baseUrl: string,
    path: string,
    init: RequestInit
  ): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await doFetch(`${baseUrl.replace(/\/+$/u, '')}${path}`, {
        ...init,
        // A redirect is origin drift: the request must reach the target the
        // enrollment names, never wherever a 3xx points. Fail closed.
        redirect: 'error',
        signal: controller.signal
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError')
        throw new OutboundEnrollmentError(
          'outbound_target_timeout',
          504,
          '目标未在注册超时时间内响应。'
        );
      throw new OutboundEnrollmentError(
        'outbound_target_unreachable',
        502,
        `无法连接目标：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * Read the target's answer ONCE and surface its typed refusal. The target's
   * own error code rides through so the caller sees the real reason
   * (PAIRING_EXPIRED, PAIRING_ALREADY_USED, …), never a flattened 500.
   */
  const refuseAnswered = async (response: Response): Promise<never> => {
    let code = 'outbound_target_refused';
    let message = `目标返回状态码 ${response.status}。`;
    try {
      const body = (await response.json()) as {
        error?: { code?: unknown; message?: unknown };
      };
      if (typeof body?.error?.code === 'string') code = body.error.code;
      if (typeof body?.error?.message === 'string') message = body.error.message;
    } catch {
      // Non-JSON refusal: the status line is all the truth there is.
    }
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw new OutboundEnrollmentError(code, status, message);
  };

  const readJson = async (response: Response): Promise<unknown> => {
    try {
      return await response.json();
    } catch {
      return null;
    }
  };

  const mapFailure = (reply: FastifyReply, error: unknown, requestId: string): FastifyReply => {
    if (error instanceof DeviceTrustError)
      return reply.code(error.statusCode).send(invalid(requestId, error.code, error.message));
    if (error instanceof OutboundEnrollmentError)
      return reply
        .code(error.statusCode)
        .send({ error: { code: error.code, message: error.message, requestId, ...error.facts } });
    throw error;
  };

  app.post('/api/v1/connectors/devices/enrollments', async (request, reply) => {
    await deps.requireActive?.(request);
    const parsed = enrollRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send(invalid(request.id, 'INVALID_REQUEST', '注册请求正文无效。'));
    const { targetScope, targetBaseUrl, code } = parsed.data;
    try {
      const expectedTenant = scopeTenant(targetScope);
      const baseUrl = normalizeTargetBaseUrl(targetBaseUrl);
      const deviceKey = newSessionToken();
      const response = await callTarget(baseUrl, '/api/v1/connectors/devices/pairing/consume', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          protocolVersion: CONNECTION_TRANSPORT_PROTOCOL_VERSION,
          code,
          deviceKey,
          metadata: { ip: null, userAgent: 'keeco-outbound-enrollment/1' },
          endpointHint: deps.localOrigin
        })
      });
      if (!response.ok) await refuseAnswered(response);
      const consumed = pairingConsumedSchema.safeParse(await readJson(response));
      if (!consumed.success)
        throw new OutboundEnrollmentError(
          'outbound_pairing_protocol_invalid',
          502,
          '目标返回的配对响应无法通过本主机校验。'
        );
      // Tenant binding BEFORE any durable write: a credential learned from a
      // target that is not the scope's tenant is never stored — the sealed
      // row must never become a cross-tenant send. The invitation is already
      // burned at the target; say so rather than implying a clean failure.
      if (consumed.data.tenantId !== expectedTenant)
        throw new OutboundEnrollmentError(
          'outbound_enrollment_tenant_mismatch',
          409,
          '目标把本设备配对到了与注册范围不同的租户。',
          { remoteConsumed: true, enrolled: false }
        );
      assertCanonicalInstant(consumed.data.expiresAt, 'credential expiry', {
        remoteConsumed: true,
        enrolled: false
      });
      try {
        const recorded = await deps.credentials.recordOutboundCredential({
          targetScope,
          deviceKey,
          generation: consumed.data.generation,
          expiresAt: consumed.data.expiresAt,
          baseUrl,
          targetTenantId: consumed.data.tenantId
        });
        return {
          state: 'enrolled',
          targetScope: recorded.targetScope,
          tenantId: recorded.targetTenantId,
          deviceId: consumed.data.deviceId,
          generation: recorded.generation,
          expiresAt: recorded.expiresAt,
          baseUrl: recorded.baseUrl
        };
      } catch (error) {
        if (error instanceof DeviceTrustError)
          throw new OutboundEnrollmentError(
            error.code,
            error.statusCode,
            `目标端配对成功，但本地注册未保存：${error.message}`,
            { remoteConsumed: true, enrolled: false, recovery: 'issue a new pairing invitation' }
          );
        throw error;
      }
    } catch (error) {
      return mapFailure(reply, error, request.id);
    }
  });

  app.post('/api/v1/connectors/devices/enrollments/rotate', async (request, reply) => {
    await deps.requireActive?.(request);
    const parsed = rotateRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send(invalid(request.id, 'INVALID_REQUEST', '轮换请求正文无效。'));
    const { targetScope } = parsed.data;
    try {
      const current = await deps.credentials.outboundCredentialOf(targetScope);
      if (current === null)
        throw new OutboundEnrollmentError(
          'outbound_enrollment_missing',
          404,
          '该范围尚无出站注册记录。'
        );
      if (current.kind !== 'ok')
        throw new OutboundEnrollmentError('outbound_credential_unavailable', 409, current.reason);
      const nextDeviceKey = newSessionToken();
      const response = await callTarget(
        current.baseUrl,
        '/api/v1/connectors/devices/credentials/rotate',
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${current.deviceKey}`
          },
          body: JSON.stringify({
            protocolVersion: CONNECTION_TRANSPORT_PROTOCOL_VERSION,
            nextDeviceKey
          })
        }
      );
      if (!response.ok) await refuseAnswered(response);
      const rotated = deviceCredentialRotatedSchema.safeParse(await readJson(response));
      if (!rotated.success)
        throw new OutboundEnrollmentError(
          'outbound_pairing_protocol_invalid',
          502,
          '目标返回的轮换响应无法通过本主机校验。'
        );
      // The target's generation is its own counter: rotation must advance it
      // by exactly one. A regression would let a stale key overwrite a newer
      // generation locally — refuse instead of trusting the answer.
      if (rotated.data.generation !== current.generation + 1)
        throw new OutboundEnrollmentError(
          'outbound_rotation_invalid',
          502,
          '目标返回的代数未能推进本次注册。',
          { remoteRotated: true, rotationPersisted: false }
        );
      assertCanonicalInstant(rotated.data.expiresAt, 'rotated credential expiry', {
        remoteRotated: true,
        rotationPersisted: false
      });
      try {
        const persisted = await deps.credentials.rotateOutboundCredential({
          expected: current,
          targetScope,
          deviceKey: nextDeviceKey,
          generation: rotated.data.generation,
          expiresAt: rotated.data.expiresAt
        });
        return {
          state: 'rotated',
          targetScope: persisted.targetScope,
          generation: persisted.generation,
          expiresAt: persisted.expiresAt
        };
      } catch (error) {
        if (error instanceof DeviceTrustError)
          throw new OutboundEnrollmentError(
            error.code,
            error.statusCode,
            `目标端已轮换凭据，但本地注册未更新：${error.message}`,
            { remoteRotated: true, rotationPersisted: false, recovery: 'revoke and re-enroll' }
          );
        throw error;
      }
    } catch (error) {
      return mapFailure(reply, error, request.id);
    }
  });

  app.post('/api/v1/connectors/devices/enrollments/revoke', async (request, reply) => {
    await deps.requireActive?.(request);
    const parsed = rotateRequestSchema.safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send(invalid(request.id, 'INVALID_REQUEST', '撤销请求正文无效。'));
    try {
      // Operator revocation is local and idempotent by the port's contract:
      // the row and its sealed key are gone, audit rows remain. The target
      // side keeps its own record until its revocation/expiry — this host can
      // no longer authenticate there, which is the fact that matters here.
      await deps.credentials.forgetOutboundCredential(parsed.data.targetScope);
      return { state: 'revoked', targetScope: parsed.data.targetScope };
    } catch (error) {
      return mapFailure(reply, error, request.id);
    }
  });
}
