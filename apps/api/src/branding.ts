import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ASSET_SLOTS,
  BRANDING_ERROR_STATUS,
  BrandingError,
  assetByteLimit,
  normalizeHostname,
  parseAssetSlot,
  type BrandingActor,
  type BrandingService,
  type Asset,
  type AssetMetadata,
  type Profile
} from '@keeco/branding';

/**
 * P21a legacy-interface adapters for the Branding domain: the two anonymous
 * public reads and the tenant.manage management endpoints, wired to the
 * domain service. Behavior mirrors the legacy Go transport: host attribution
 * from Host/X-Forwarded-Host, ETag/304 caching, the anonymous fallback
 * profile, RAW (non-multipart) asset bytes, and the legacy problem envelope.
 */

export interface BrandingRoutesOptions {
  service: BrandingService;
  /** Session→actor mapping from the composition root; null/absent principal
   * resolves to an anonymous actor and the manage surface answers 401. */
  resolveActor?: (request: FastifyRequest) => BrandingActor | null;
  /** Legacy fixed-window upload limiter: N per user+slot. */
  uploadRateLimit?: number;
  uploadRateWindowMs?: number;
}

/** Legacy profile body cap (256 KiB of JSON). */
const PROFILE_BODY_LIMIT = 256 * 1024;
/** Default legacy limiter: 10 uploads per user+slot per minute. */
const DEFAULT_UPLOAD_RATE_LIMIT = 10;
const DEFAULT_UPLOAD_RATE_WINDOW_MS = 60_000;

const ANONYMOUS_ACTOR: BrandingActor = {
  tenantId: '',
  userId: '',
  ipAddress: '',
  userAgent: ''
};

function actorOf(options: BrandingRoutesOptions, request: FastifyRequest): BrandingActor {
  const resolved = options.resolveActor?.(request) ?? null;
  if (!resolved)
    return {
      ...ANONYMOUS_ACTOR,
      ipAddress: request.ip,
      userAgent: request.headers['user-agent'] ?? ''
    };
  return resolved;
}

/** Legacy RFC 9457-ish problem envelope: `error` duplicates `detail` as the
 * string the old client's readErrorMessage expects. */
function problem(reply: FastifyReply, request: FastifyRequest, error: BrandingError): FastifyReply {
  const status = BRANDING_ERROR_STATUS[error.kind];
  const detail = `${error.message} [${error.code}]`;
  return reply.code(status).send({
    type: 'about:blank',
    title: error.message,
    status,
    code: error.code,
    detail,
    error: detail,
    requestId: request.id
  });
}

function hostnameOf(request: FastifyRequest): string {
  const forwarded = request.headers['x-forwarded-host'];
  const forwardedHost = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return normalizeHostname(forwardedHost ?? request.headers.host ?? '');
}

function matchesIfNoneMatch(request: FastifyRequest, etag: string): boolean {
  const header = request.headers['if-none-match'];
  if (!header) return false;
  const candidates = Array.isArray(header) ? header.join(',') : header;
  // If-None-Match compares weakly: a compressing proxy returns the tag as W/"…".
  return candidates.split(',').some((candidate) => candidate.trim().replace(/^W\//, '') === etag);
}

function sendAsset(reply: FastifyReply, asset: Asset): FastifyReply {
  return reply
    .type(asset.contentType)
    .header('content-length', asset.byteSize)
    .header('x-content-type-options', 'nosniff')
    .send(Buffer.from(asset.content));
}

function assetMetadataDto(meta: AssetMetadata) {
  return {
    slot: meta.slot,
    contentType: meta.contentType,
    byteSize: meta.byteSize,
    revision: meta.revision,
    updatedAt: meta.updatedAt.toISOString()
  };
}

export function profileDto(profile: Profile) {
  const assets: Record<string, ReturnType<typeof assetMetadataDto>> = {};
  for (const slot of ASSET_SLOTS) {
    const meta = profile.assets[slot];
    if (meta) assets[slot] = assetMetadataDto(meta);
  }
  return {
    profileKey: profile.profileKey,
    companyName: profile.companyName,
    companyShortName: profile.companyShortName,
    productName: profile.productName,
    productShortName: profile.productShortName,
    loginCardSubtitle: profile.loginCardSubtitle,
    loginStoryLines: [...profile.loginStoryLines],
    adminTitle: profile.adminTitle,
    appTitle: profile.appTitle,
    defaultLocale: profile.defaultLocale,
    themeColor: profile.themeColor,
    copyrightText: profile.copyrightText,
    supportEmail: profile.supportEmail,
    supportUrl: profile.supportUrl,
    privacyUrl: profile.privacyUrl,
    termsUrl: profile.termsUrl,
    icpNumber: profile.icpNumber,
    revision: profile.revision,
    assets,
    updatedAt: profile.updatedAt.toISOString()
  };
}

/** Profile ETag: revision plus every slot revision, slots sorted. */
function profileETag(profile: Profile): string {
  let etag = `branding-${profile.revision}`;
  for (const slot of ASSET_SLOTS) {
    const meta = profile.assets[slot];
    if (meta) etag += `-${slot}-${meta.revision}`;
  }
  return `"${etag}"`;
}

const updateBodySchema = z.strictObject({
  companyName: z.string(),
  companyShortName: z.string(),
  productName: z.string(),
  productShortName: z.string(),
  loginCardSubtitle: z.string(),
  loginStoryLines: z.array(z.string()),
  adminTitle: z.string(),
  appTitle: z.string(),
  defaultLocale: z.string(),
  themeColor: z.string(),
  copyrightText: z.string(),
  supportEmail: z.string(),
  supportUrl: z.string(),
  privacyUrl: z.string(),
  termsUrl: z.string(),
  icpNumber: z.string()
});

/** Fixed-window limiter keyed by user+slot, like the legacy rate_limiter.go. */
class UploadRateLimiter {
  private readonly hits = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number
  ) {}

  allow(key: string, now: number): boolean {
    const entry = this.hits.get(key);
    if (entry === undefined || now - entry.windowStart >= this.windowMs) {
      if (this.hits.size >= 10_000) this.dropExpired(now);
      this.hits.set(key, { windowStart: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }

  private dropExpired(now: number): void {
    for (const [key, entry] of this.hits) {
      if (now - entry.windowStart >= this.windowMs) this.hits.delete(key);
    }
  }
}

export function registerBrandingRoutes(app: FastifyInstance, options: BrandingRoutesOptions): void {
  const { service } = options;
  const limiter = new UploadRateLimiter(
    options.uploadRateLimit ?? DEFAULT_UPLOAD_RATE_LIMIT,
    options.uploadRateWindowMs ?? DEFAULT_UPLOAD_RATE_WINDOW_MS
  );

  app.get('/api/public/v1/branding', async (request, reply) => {
    const result = await service.publicProfile(hostnameOf(request));
    const etag = profileETag(result.profile);
    if (result.fallback) reply.header('x-tlaic-branding-fallback', 'default');
    reply.header('etag', etag);
    reply.header('cache-control', 'no-cache');
    if (matchesIfNoneMatch(request, etag)) return reply.code(304).send();
    return reply.send(profileDto(result.profile));
  });

  app.get('/api/public/v1/branding/assets', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    const slot = parseAssetSlot(query['slot'] ?? '');
    if (!slot) {
      return problem(
        reply,
        request,
        new BrandingError(
          'not_found',
          'branding_asset_slot_invalid',
          'Branding asset slot is invalid.'
        )
      );
    }
    let asset;
    try {
      asset = await service.publicAsset(hostnameOf(request), slot);
    } catch (error) {
      // The anonymous surface never leaks internals: missing or unreadable
      // assets answer the legacy 404 problem, like the legacy handler.
      if (error instanceof BrandingError) return problem(reply, request, error);
      return problem(
        reply,
        request,
        new BrandingError('not_found', 'branding_asset_not_found', 'Branding asset not found.')
      );
    }
    const etag = `"${asset.sha256}"`;
    reply.header('etag', etag);
    reply.header('cache-control', 'public, max-age=300, stale-while-revalidate=86400');
    if (matchesIfNoneMatch(request, etag)) return reply.code(304).send();
    return sendAsset(reply, asset);
  });

  app.get('/api/center/v1/branding', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    try {
      const profile = await service.manageProfile(query['hostId'] ?? '', actorOf(options, request));
      return reply.send(profileDto(profile));
    } catch (error) {
      if (error instanceof BrandingError) return problem(reply, request, error);
      throw error;
    }
  });

  app.get('/api/center/v1/branding/assets', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const query = request.query as Record<string, unknown>;
    const slot = typeof query.slot === 'string' && parseAssetSlot(query.slot);
    try {
      if (!slot) {
        throw new BrandingError(
          'invalid',
          'branding_asset_slot_invalid',
          'Branding asset slot is invalid.'
        );
      }
      if (query.hostId !== undefined && typeof query.hostId !== 'string') {
        throw new BrandingError('invalid', 'branding_asset_invalid', 'Branding host is invalid.');
      }
      const asset = await service.manageAsset(query.hostId ?? '', actorOf(options, request), slot);
      return sendAsset(reply, asset);
    } catch (error) {
      if (error instanceof BrandingError) return problem(reply, request, error);
      throw error;
    }
  });

  app.post(
    '/api/center/v1/branding/update',
    { bodyLimit: PROFILE_BODY_LIMIT },
    async (request, reply) => {
      const query = request.query as Record<string, string | undefined>;
      try {
        const parsed = updateBodySchema.safeParse(request.body);
        if (!parsed.success) {
          throw new BrandingError(
            'invalid',
            'branding_profile_invalid',
            'Branding profile payload is invalid.'
          );
        }
        const profile = await service.updateProfile(
          query['hostId'] ?? '',
          actorOf(options, request),
          parsed.data
        );
        return reply.send(profileDto(profile));
      } catch (error) {
        if (error instanceof BrandingError) return problem(reply, request, error);
        throw error;
      }
    }
  );

  // RAW asset bytes (never multipart): a scoped content-type parser keeps the
  // buffer handling inside the upsert route only.
  app.register(async (scope) => {
    const maxBytes = assetByteLimit('login_background') + 1024;
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: maxBytes },
      (_request, body, done) => done(null, body)
    );
    scope.post(
      '/api/center/v1/branding/assets/upsert',
      { bodyLimit: maxBytes },
      async (request, reply) => {
        const query = request.query as Record<string, string | undefined>;
        const actor = actorOf(options, request);
        const slotName = query['slot'] ?? '';
        const slot = parseAssetSlot(slotName);
        if (!slot) {
          return problem(
            reply,
            request,
            new BrandingError(
              'invalid',
              'branding_asset_slot_invalid',
              'Branding asset slot is invalid.'
            )
          );
        }
        const content = request.body as Buffer;
        if (content.byteLength > assetByteLimit(slot)) {
          return problem(
            reply,
            request,
            new BrandingError(
              'payload_too_large',
              'branding_asset_too_large',
              'Branding asset exceeds the slot byte limit.'
            )
          );
        }
        const limitKey = `${actor.userId}|${slot}`;
        if (!limiter.allow(limitKey, Date.now())) {
          return problem(
            reply,
            request,
            new BrandingError(
              'rate_limited',
              'branding_upload_rate_limited',
              'Branding asset upload rate limit exceeded.'
            )
          );
        }
        try {
          const metadata = await service.uploadAsset(query['hostId'] ?? '', actor, {
            slot,
            declaredContentType: request.headers['content-type'] ?? '',
            content: new Uint8Array(content)
          });
          return reply.send(assetMetadataDto(metadata));
        } catch (error) {
          if (error instanceof BrandingError) return problem(reply, request, error);
          throw error;
        }
      }
    );
  });

  app.post('/api/center/v1/branding/assets/delete', async (request, reply) => {
    const query = request.query as Record<string, string | undefined>;
    const slot = parseAssetSlot(query['slot'] ?? '');
    if (!slot) {
      return problem(
        reply,
        request,
        new BrandingError(
          'invalid',
          'branding_asset_slot_invalid',
          'Branding asset slot is invalid.'
        )
      );
    }
    try {
      await service.resetAsset(query['hostId'] ?? '', actorOf(options, request), slot);
      return reply.code(204).send();
    } catch (error) {
      if (error instanceof BrandingError) return problem(reply, request, error);
      throw error;
    }
  });
}
