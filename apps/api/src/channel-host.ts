import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  ChannelRateLimitError,
  validInboundMessage,
  ChannelError,
  type ChannelAdmissionLimiter,
  type ChannelHostClaims,
  type ChannelProvider,
  type InboundReceipt,
  type InboundService
} from '@keeco/channels';
import type { CaptureMessagingInstallation } from '@keeco/channels';

/**
 * Channel Host callback surface (P15 batch 3), ported from the legacy Go
 * `messaging/transport/http/host.go`, mounted at /host/v1/channels. Out-of-
 * process channel services authenticate with the short-lived bearer
 * capability sealed by ChannelHostTokenSigner — never the session cookie.
 * A separate service surface like document-host: no browser-session fallback,
 * no provider default, no in-memory receipt cache.
 *
 * Wire stance: single-key JSON answers ({code} / {status}) exactly as the
 * legacy writeChannelHost; JSON bodies are strictly field-checked like the
 * legacy DisallowUnknownFields decoder; the error vocabulary is 400
 * invalid_request / 401 denied / 403 denied / 404 not_found / 429
 * rate_limited / 503 unavailable, plus 200 accepted / duplicate / ignored.
 */

export interface ChannelHostTokenResolver {
  resolveHostToken(token: string): ChannelHostClaims;
}

/** Legacy HostBinder (identity.ChannelBinder via the integration adapter). */
export interface ChannelHostBinder {
  bindChannelIdentity(
    provider: ChannelProvider,
    providerUserId: string,
    displayName: string,
    code: string,
    expectedTenantId?: string,
    assertActive?: () => Promise<void>
  ): Promise<void>;
}

export interface ChannelHostRouteOptions {
  /** Production composition requires a live, pinned standard installation. */
  captureInstallation?: CaptureMessagingInstallation;
  tokens: ChannelHostTokenResolver;
  inbound: InboundService;
  /** Resolve active Cordis admission on each callback after plugin changes. */
  resolveInbound?: () => InboundService | null;
  /** Null binder/limiter = the binding branch answers 503 unavailable. */
  binder: ChannelHostBinder | null;
  limiter: ChannelAdmissionLimiter | null;
}

const MAX_CHANNEL_EVENT_BYTES = 1 << 20;

const MESSAGE_FIELDS = new Set([
  'accountId',
  'providerTenantId',
  'providerEventId',
  'providerConversation',
  'providerUserId',
  'text'
]);
const BINDING_FIELDS = new Set([
  'providerUserId',
  'providerTenantId',
  'code',
  'acknowledgeText',
  'providerConversation'
]);

function writeChannelHost(
  reply: FastifyReply,
  status: number,
  key: 'code' | 'status',
  value: string
): FastifyReply {
  return reply
    .code(status)
    .header('content-type', 'application/json')
    .send({ [key]: value });
}

function strictString(record: Record<string, unknown>, field: string): string | null {
  const value = record[field];
  return typeof value === 'string' ? value : null;
}

function strictSubObject(
  value: unknown,
  fields: Set<string>
): Record<string, unknown> | null | 'invalid' {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'invalid';
  const record = value as Record<string, unknown>;
  if (!Object.keys(record).every((key) => fields.has(key))) return 'invalid';
  // Every present field must be a string (legacy JSON struct decoding).
  for (const key of Object.keys(record)) if (typeof record[key] !== 'string') return 'invalid';
  return record;
}

export function registerChannelHostRoutes(
  app: FastifyInstance,
  options: ChannelHostRouteOptions
): void {
  const { tokens, binder, limiter } = options;

  void app.register(async (scope) => {
    const rawParser = (
      _request: unknown,
      body: unknown,
      done: (error: null, value: unknown) => void
    ) => done(null, body);
    scope.addContentTypeParser(
      'application/json',
      { parseAs: 'buffer', bodyLimit: MAX_CHANNEL_EVENT_BYTES + 1 },
      rawParser
    );
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: MAX_CHANNEL_EVENT_BYTES + 1 },
      rawParser
    );

    scope.post('/host/v1/channels/:installation/inbound', async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const authorization = request.headers.authorization ?? '';
      const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
      if (token === '' || /[ \r\n\t]/.test(token))
        return writeChannelHost(reply, 401, 'code', 'denied');
      let claims: ChannelHostClaims;
      try {
        claims = tokens.resolveHostToken(token);
      } catch {
        return writeChannelHost(reply, 401, 'code', 'denied');
      }
      const installation = (request.params as { installation: string }).installation;
      if (installation !== claims.installationId)
        return writeChannelHost(reply, 404, 'code', 'not_found');
      const key = request.headers['idempotency-key'];
      const idempotencyKey = typeof key === 'string' ? key : '';
      if (
        idempotencyKey === '' ||
        idempotencyKey !== idempotencyKey.trim() ||
        idempotencyKey.length > 256
      )
        return writeChannelHost(reply, 400, 'code', 'invalid_request');
      // Legacy: DisallowUnknownFields + single JSON value + message⊕binding.
      const body = request.body as Buffer;
      let input: unknown;
      try {
        if (!Buffer.isBuffer(body) || body.length === 0 || body.length > MAX_CHANNEL_EVENT_BYTES)
          throw new Error('bad body');
        input = JSON.parse(body.toString('utf8'));
      } catch {
        return writeChannelHost(reply, 400, 'code', 'invalid_request');
      }
      if (input === null || typeof input !== 'object' || Array.isArray(input))
        return writeChannelHost(reply, 400, 'code', 'invalid_request');
      const wire = input as Record<string, unknown>;
      if (!Object.keys(wire).every((field) => field === 'message' || field === 'binding'))
        return writeChannelHost(reply, 400, 'code', 'invalid_request');
      const hasMessage = wire.message !== undefined;
      const hasBinding = wire.binding !== undefined;
      if (hasMessage === hasBinding) return writeChannelHost(reply, 400, 'code', 'invalid_request');

      const authorize = async () => {
        if (!options.captureInstallation) return undefined;
        if (!claims.tenantId || !claims.authorizationKey)
          throw new Error('Unscoped host capability');
        const check = await options.captureInstallation(claims.provider, claims.tenantId);
        if (claims.installationId !== check.installationId || claims.authorizationKey !== check.key)
          throw new Error('Host installation changed');
        await check();
        return check;
      };

      if (hasBinding) {
        const binding = strictSubObject(wire.binding, BINDING_FIELDS);
        if (binding === 'invalid' || binding === null)
          return writeChannelHost(reply, 400, 'code', 'invalid_request');
        if (binder === null || limiter === null)
          return writeChannelHost(reply, 503, 'code', 'unavailable');
        const providerUserId = strictString(binding, 'providerUserId') ?? '';
        const code = strictString(binding, 'code') ?? '';
        if (
          providerUserId === '' ||
          providerUserId.length > 256 ||
          code.length < 4 ||
          code.length > 16
        )
          return writeChannelHost(reply, 400, 'code', 'invalid_request');
        let check;
        try {
          check = await authorize();
        } catch {
          return writeChannelHost(reply, 403, 'code', 'denied');
        }
        try {
          await limiter.allowChannelInbound(claims.provider, providerUserId);
        } catch {
          return writeChannelHost(reply, 429, 'code', 'rate_limited');
        }
        try {
          // Legacy passes the provider user id as the display name too.
          await check?.();
          await binder.bindChannelIdentity(
            claims.provider,
            providerUserId,
            providerUserId,
            code,
            claims.tenantId || undefined,
            check
          );
        } catch {
          return writeChannelHost(reply, 400, 'code', 'binding_rejected');
        }
        return writeChannelHost(reply, 200, 'status', 'accepted');
      }

      const message = strictSubObject(wire.message, MESSAGE_FIELDS);
      if (message === 'invalid' || message === null)
        return writeChannelHost(reply, 400, 'code', 'invalid_request');
      // Legacy compares the RAW event id against the idempotency key and
      // validates the raw body; AdmitChannel normalizes afterwards.
      const rawMessage = {
        provider: claims.provider,
        accountId: claims.accountId,
        ...(claims.authorizationKey ? { authorizationKey: claims.authorizationKey } : {}),
        providerTenantId: strictString(message, 'providerTenantId') ?? '',
        providerEventId: strictString(message, 'providerEventId') ?? '',
        providerConversation: strictString(message, 'providerConversation') ?? '',
        providerUserId: strictString(message, 'providerUserId') ?? '',
        text: strictString(message, 'text') ?? ''
      };
      if (
        strictString(message, 'accountId') !== claims.accountId ||
        rawMessage.providerEventId !== idempotencyKey ||
        !validInboundMessage(rawMessage)
      )
        return writeChannelHost(reply, 400, 'code', 'invalid_request');
      let receipt: InboundReceipt;
      let check;
      try {
        check = await authorize();
      } catch {
        return writeChannelHost(reply, 403, 'code', 'denied');
      }
      try {
        const inbound = options.resolveInbound ? options.resolveInbound() : options.inbound;
        if (inbound === null) return writeChannelHost(reply, 503, 'code', 'unavailable');
        receipt = await inbound.admitChannel(claims.tenantId, rawMessage, check);
      } catch (error) {
        if (error instanceof ChannelError && error.code === 'channel_identity_unbound')
          return writeChannelHost(reply, 200, 'status', 'ignored');
        if (error instanceof ChannelError && error.code === 'channel_event_unauthorized')
          return writeChannelHost(reply, 403, 'code', 'denied');
        if (error instanceof ChannelError && error.code === 'channel_invalid')
          return writeChannelHost(reply, 400, 'code', 'invalid_request');
        if (error instanceof ChannelError && error.code === 'channel_rate_limited') {
          const retryAfterMs = error instanceof ChannelRateLimitError ? error.retryAfterMs : null;
          if (retryAfterMs !== null && retryAfterMs > 0)
            reply.header('retry-after', String(Math.ceil(retryAfterMs / 1000)));
          return writeChannelHost(reply, 429, 'code', 'rate_limited');
        }
        return writeChannelHost(reply, 503, 'code', 'unavailable');
      }
      return writeChannelHost(reply, 200, 'status', receipt.created ? 'accepted' : 'duplicate');
    });
  });
}
