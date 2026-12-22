import { PluginUnavailableError } from './plugin-errors.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ChannelError,
  ChannelRateLimitError,
  channelProviderFromName,
  type ChannelAdmissionLimiter,
  type ChannelInteraction,
  type ChannelProvider,
  type ChannelRegistry,
  type MessagingBotLinkResolver,
  type InboundService
} from '@keeco/channels';

/**
 * Channel webhook surface, ported from the legacy Go
 * `messaging/transport/http/handler.go`.
 *
 * - POST /integrations/:provider/tenants/:tenantId/events — scoped ingress.
 * - POST /integrations/:provider/events — legacy unambiguous ingress; unknown providers
 *   are rejected with 404 channel_not_registered BEFORE any decode side
 *   effect, so a route registration alone never widens the admitted set.
 * - GET /integrations/events?provider= — admin-console URL verification echo
 *   (WeCom/WeChat), 404 unless the registered decoder is also a verifier.
 * - GET /api/center/v1/integrations/:provider/bot-link — session-guarded admin
 *   share link; an unavailable resolver returns channel_bot_link_unavailable.
 *
 * Bodies are captured raw (provider signatures cover the exact bytes) behind
 * the legacy 1MB bound. Errors use the platform {error:{code,message,
 * requestId}} envelope.
 */

const MAX_CHANNEL_EVENT_BYTES = 1 << 20;

export interface ChannelRouteOptions {
  registry: ChannelRegistry;
  /** Resolve the active Cordis registry for each request after plugin changes. */
  resolveRegistry?: () => ChannelRegistry | null;
  /** Null when the database/secrets plane is down; unreachable while no
   *  decoder is registered, but keeps the admitted path honest. */
  inbound: InboundService | null;
  /** Resolve the active Cordis admission service for each request. */
  resolveInbound?: () => InboundService | null;
  botLink: MessagingBotLinkResolver | null;
  /** Directory-backed admin judgment for the bot-link route (P01 round-23:
   *  the authorization plane judges 'model.manage'; no local role set). */
  requireAdmin: (user: { id: string; tenantId: string }) => Promise<boolean>;
  /**
   * Legacy HostBinder: the channel identity binding plane.
   * Null keeps the binding branch's legacy bounded 503
   * channel_binding_unavailable — the surface reports the gap, never fakes
   * an ack.
   */
  binder?: ChannelBindingBinder | null;
  /** Legacy ChannelAdmissionLimiter applied to binding claims per channel
   *  identity (the store lockout remains the brute-force bound of record);
   *  null = limiter-free profile, exactly like admission without Redis. */
  bindingLimiter?: ChannelAdmissionLimiter | null;
  interaction?: (input: {
    provider: ChannelProvider;
    tenantId: string;
    authorizationKey: string;
    credentialRevisionKey: string;
    interaction: ChannelInteraction;
    assertActive(): Promise<void>;
  }) => Promise<Record<string, unknown>>;
}

/** Legacy HostBinder shape (identity.ChannelBinder via the integration adapter). */
export interface ChannelBindingBinder {
  bindChannelIdentity(
    provider: ChannelProvider,
    providerUserId: string,
    displayName: string,
    code: string,
    expectedTenantId?: string,
    assertActive?: () => Promise<void>
  ): Promise<void>;
}

function fail(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

/** Legacy requestHostname: forwarded host wins; port stripped; lowercased. */
export function channelRequestHostname(request: FastifyRequest): string {
  let host = (request.headers.host ?? '').trim();
  const forwarded = (request.headers['x-forwarded-host'] ?? '').toString().trim();
  if (forwarded !== '') host = forwarded.split(',')[0]!.trim();
  const bracketed = host.includes(']');
  const colon = host.indexOf(':');
  if (colon >= 0 && !bracketed) host = host.slice(0, colon);
  return host.trim().toLowerCase();
}

export function registerChannelRoutes(app: FastifyInstance, options: ChannelRouteOptions): void {
  const { botLink } = options;

  const webhook = async (
    request: FastifyRequest,
    reply: FastifyReply,
    providerName: string
  ): Promise<FastifyReply> => {
    const provider = channelProviderFromName(providerName);
    const registry = options.resolveRegistry ? options.resolveRegistry() : options.registry;
    const decoder = provider === null || registry === null ? null : registry.decoder(provider);
    if (provider === null || decoder === null)
      return fail(
        reply,
        request,
        404,
        'channel_not_registered',
        'Channel provider is not registered.'
      );
    const body = request.body as Buffer;
    if (!Buffer.isBuffer(body) || body.length === 0 || body.length > MAX_CHANNEL_EVENT_BYTES)
      return fail(reply, request, 400, 'invalid_channel_event', 'Invalid channel event payload.');
    let outcome;
    try {
      outcome = await decoder.decode(
        channelRequestHostname(request),
        {
          timestamp: '',
          nonce: '',
          signature: '',
          headers: request.headers,
          rawHeaders: request.raw.rawHeaders,
          query: request.query as Record<string, string | string[] | undefined>,
          ...((request.params as { tenantId?: string }).tenantId
            ? { credentialScope: { tenantId: (request.params as { tenantId: string }).tenantId } }
            : {})
        },
        body
      );
    } catch (error) {
      if (error instanceof ChannelError && error.code === 'channel_event_unauthorized')
        return fail(
          reply,
          request,
          401,
          'channel_event_unauthorized',
          'Channel event authentication failed.'
        );
      if (
        error instanceof PluginUnavailableError ||
        (error instanceof ChannelError && error.code === 'channel_event_credentials')
      )
        return fail(
          reply,
          request,
          503,
          'channel_event_unavailable',
          'Channel event integration is unavailable.'
        );
      return fail(reply, request, 400, 'invalid_channel_event', 'Invalid channel event payload.');
    }
    if (outcome.challenge !== undefined && outcome.challenge !== '')
      return reply.send({ challenge: outcome.challenge });
    if (outcome.ignored !== undefined && outcome.ignored !== '')
      return reply.send({ accepted: true, provider, status: 'ignored', reason: outcome.ignored });
    if (outcome.binding !== undefined) {
      // The binding plane may still be unwired (P01 profile without the
      // database/Redis stores): the gap is reported bounded, never faked.
      if (options.binder === null || options.binder === undefined)
        return fail(
          reply,
          request,
          503,
          'channel_binding_unavailable',
          'Channel identity binding is unavailable.'
        );
      const binding = outcome.binding;
      // Legacy host flow: the admission limiter bounds binding claims per
      // channel identity before the store's failure lockout is even reached.
      if (options.bindingLimiter !== null && options.bindingLimiter !== undefined) {
        try {
          await options.bindingLimiter.allowChannelInbound(provider, binding.providerUserId);
        } catch (error) {
          if (error instanceof ChannelRateLimitError) {
            const retryAfterMs = error.retryAfterMs;
            if (retryAfterMs !== null && retryAfterMs > 0)
              reply.header('retry-after', String(Math.ceil(retryAfterMs / 1000)));
            return fail(reply, request, 429, 'channel_rate_limited', error.message);
          }
          return fail(
            reply,
            request,
            503,
            'channel_binding_unavailable',
            'Channel identity binding is unavailable.'
          );
        }
      }
      try {
        // Legacy HostBinder call: displayName defaults to the provider user
        // id on the host flow (host.go passes ProviderUserID twice).
        await options.binder.bindChannelIdentity(
          provider,
          binding.providerUserId,
          binding.providerUserId,
          binding.code,
          outcome.credentialTenantId,
          outcome.assertActive
        );
      } catch {
        // Legacy host flow: a rejected bind answers 400 binding_rejected.
        return fail(
          reply,
          request,
          400,
          'channel_binding_rejected',
          'Channel identity binding was rejected.'
        );
      }
      return reply.send({ accepted: true, provider, status: 'bound' });
    }
    if (!outcome.message && !outcome.interaction)
      return fail(reply, request, 400, 'invalid_channel_event', 'Invalid channel event payload.');
    const inbound = options.resolveInbound ? options.resolveInbound() : options.inbound;
    if (inbound === null)
      return fail(
        reply,
        request,
        503,
        'channel_admission_unavailable',
        'Channel message admission is unavailable.'
      );
    try {
      if (outcome.interaction) {
        if (
          !options.interaction ||
          !outcome.assertActive ||
          !outcome.credentialTenantId ||
          !outcome.credentialRevisionKey ||
          !outcome.authorizationKey
        )
          throw new ChannelError('channel_unavailable', 'Channel interaction is unavailable.');
        await options.bindingLimiter?.allowChannelInbound(
          provider,
          outcome.interaction.providerUserId
        );
        const result = await options.interaction({
          provider,
          tenantId: outcome.credentialTenantId,
          authorizationKey: outcome.authorizationKey,
          credentialRevisionKey: outcome.credentialRevisionKey,
          interaction: outcome.interaction,
          assertActive: outcome.assertActive
        });
        return reply.send(result);
      }
      const receipt = await inbound.admitChannel(
        outcome.credentialTenantId ?? '',
        outcome.message,
        outcome.assertActive
      );
      return reply.send({
        accepted: true,
        provider: receipt.provider,
        eventId: receipt.providerEventId,
        status: 'admitted',
        sessionId: receipt.sessionId,
        conversationId: receipt.conversationId,
        created: receipt.created
      });
    } catch (error) {
      if (error instanceof ChannelError && error.code === 'channel_identity_unbound')
        return reply.send({
          accepted: true,
          provider,
          eventId: (outcome.message ?? outcome.interaction).providerEventId,
          status: 'ignored',
          reason: 'identity_unbound'
        });
      if (error instanceof ChannelError && error.code === 'channel_invalid')
        return fail(
          reply,
          request,
          400,
          'invalid_channel_event',
          'Invalid channel command or message.'
        );
      if (error instanceof ChannelError && error.code === 'channel_rate_limited') {
        const retryAfterMs = error instanceof ChannelRateLimitError ? error.retryAfterMs : null;
        if (retryAfterMs !== null && retryAfterMs > 0)
          reply.header('retry-after', String(Math.ceil(retryAfterMs / 1000)));
        return fail(reply, request, 429, 'channel_rate_limited', error.message);
      }
      return fail(
        reply,
        request,
        503,
        'channel_admission_unavailable',
        'Channel message admission is unavailable.'
      );
    }
  };

  // Raw-body scope: provider signatures cover the exact callback bytes, so
  // these routes capture the unparsed body behind the legacy 1MB bound. The
  // exact application/json entry must be overridden too — an exact parent
  // parser match beats the '*' catch-all.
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
    scope.post('/integrations/:provider/tenants/:tenantId/events', async (request, reply) =>
      webhook(request, reply, (request.params as { provider: string }).provider)
    );
    scope.post('/integrations/:provider/events', async (request, reply) =>
      webhook(request, reply, (request.params as { provider: string }).provider)
    );
  });

  app.get('/integrations/events', async (request, reply) => {
    const name = ((request.query as { provider?: string }).provider ?? '').trim().toLowerCase();
    const provider = channelProviderFromName(name);
    const registry = options.resolveRegistry ? options.resolveRegistry() : options.registry;
    const verifier = provider === null || registry === null ? null : registry.verifier(provider);
    if (provider === null || verifier === null)
      return fail(
        reply,
        request,
        404,
        'channel_not_registered',
        'Channel provider is not registered.'
      );
    let verified;
    try {
      verified = await verifier.verify(
        channelRequestHostname(request),
        request.query as Record<string, string | string[] | undefined>,
        typeof (request.query as { tenantId?: unknown }).tenantId === 'string'
          ? { tenantId: (request.query as { tenantId: string }).tenantId }
          : undefined
      );
    } catch {
      return fail(
        reply,
        request,
        503,
        'channel_event_unavailable',
        'Application verification unavailable.'
      );
    }
    const { echo, ok } = verified;
    if (!ok)
      return fail(
        reply,
        request,
        401,
        'channel_event_unauthorized',
        'Channel event authentication failed.'
      );
    return reply.type('text/plain').send(echo);
  });

  app.get('/api/center/v1/integrations/:provider/bot-link', async (request, reply) => {
    // Session guard (PROTECTED_API_PREFIXES) answers anonymous callers first;
    // this branch only fires when identity itself is disabled.
    const principal = request.sessionPrincipal;
    if (!principal) return fail(reply, request, 401, 'unauthorized', 'Authentication required');
    if (!(await options.requireAdmin(principal.user)))
      return fail(reply, request, 403, 'channel_unauthorized', 'Tenant admin scope required');
    if (botLink === null)
      return fail(
        reply,
        request,
        503,
        'channel_bot_link_unavailable',
        'Channel bot share link is unavailable.'
      );
    try {
      const link = await botLink.botLink(
        (request.params as { provider: string }).provider,
        channelRequestHostname(request)
      );
      return reply.send({ appId: link.appId, botOpenId: link.botOpenId, link: link.link });
    } catch {
      return fail(
        reply,
        request,
        503,
        'channel_bot_link_unavailable',
        'Channel bot share link is unavailable.'
      );
    }
  });
}
