import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '@keeco/config';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { markUnavailableRoute } from './host-feature-availability.js';

const text = z.string().max(8000);
const strings = z.array(text).max(256);
const safeUrl = z
  .string()
  .max(2048)
  .refine((value) => !value || /^https?:\/\//i.test(value));
const assetSchema = z.object({
  id: text,
  vendor: text,
  publisher: text,
  officialName: text,
  baseModelName: text,
  displayName: text,
  modelTypes: strings,
  modelFeatures: strings,
  modalities: strings,
  contextWindow: z.number().int().nonnegative(),
  maxOutputTokens: z.number().int().nonnegative(),
  modelSource: z.enum(['open', 'closed', 'unknown']),
  description: text,
  openDocUrl: safeUrl,
  releaseDate: text.nullable(),
  status: z.enum(['stable', 'preview', 'deprecated']),
  builtin: z.boolean(),
  protocolCapabilities: z.record(z.string(), z.unknown()),
  createdAt: text,
  updatedAt: text,
  modelIds: strings,
  defaultModelId: text,
  aliases: strings,
  strengths: strings,
  pricingNote: text,
  officialPrices: z
    .array(
      z.object({
        dimension: z.enum([
          'input',
          'output',
          'cache_read',
          'cache_write',
          'image',
          'audio',
          'request'
        ]),
        amount: z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,12})?$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
        unit: z.enum(['tokens', 'images', 'seconds', 'requests']),
        unitQuantity: z.number().int().positive(),
        modelVersion: text,
        region: text,
        conditions: text,
        effectiveFrom: text.nullable(),
        effectiveTo: text.nullable(),
        sourceUrl: safeUrl,
        checkedAt: text
      })
    )
    .max(128)
    .default([]),
  sources: z
    .array(
      z.object({
        url: safeUrl,
        kind: text,
        checkedAt: text.nullable(),
        notes: text,
        supportsReleaseDate: z.boolean()
      })
    )
    .max(256)
});
export const communityCatalogSchema = z.object({
  schemaVersion: z.literal('community.model-hub/v1'),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  models: z.array(assetSchema).max(20_000),
  providers: z
    .array(
      z.object({
        id: text,
        name: text,
        company: text,
        kind: text,
        aliases: strings,
        baseUrls: z.array(safeUrl),
        websiteUrl: safeUrl,
        docsUrl: safeUrl,
        region: text,
        description: text
      })
    )
    .max(2000),
  protocols: z
    .array(
      z.object({
        id: text,
        displayName: text,
        endpointPath: text,
        sortOrder: z.number(),
        enabled: z.boolean()
      })
    )
    .max(256)
});
export type CommunityCatalog = z.infer<typeof communityCatalogSchema>;
type Config = NonNullable<AppConfig['modelHub']>;
type Snapshot = { catalog: CommunityCatalog; wireCatalog: unknown; checkedAt: number };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b, 'en'))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}
function verifiedSnapshot(wireCatalog: unknown, checkedAt: number): Snapshot {
  const catalog = communityCatalogSchema.parse(wireCatalog);
  // The publisher hashes the full wire payload, including extensions. Expose only validated fields.
  const { revision, ...payload } = wireCatalog as Record<string, unknown>;
  if (createHash('sha256').update(canonical(payload)).digest('hex') !== revision)
    throw new Error('Invalid catalog digest');
  return { catalog, wireCatalog, checkedAt };
}

export class CommunityModelHub {
  private snapshot?: Snapshot;
  private pending: Promise<void> | undefined;
  private initialized = false;
  private retryAt = 0;
  private failed = false;
  constructor(
    readonly config: Config,
    private readonly request: typeof fetch = fetch,
    private readonly now = Date.now
  ) {}
  async read() {
    if (
      !this.initialized ||
      !this.snapshot ||
      this.now() - this.snapshot.checkedAt >= this.config.freshMs
    ) {
      if (this.now() >= this.retryAt) {
        if (!this.pending)
          this.pending = this.refresh().finally(() => {
            this.pending = undefined;
          });
        await this.pending;
      }
    }
    if (!this.snapshot || this.now() - this.snapshot.checkedAt > this.config.maxStaleMs)
      throw new Error('community_model_hub_unavailable');
    return {
      catalog: this.snapshot.catalog,
      meta: {
        state:
          this.failed || this.now() - this.snapshot.checkedAt >= this.config.freshMs
            ? 'stale'
            : 'live',
        checkedAt: new Date(this.snapshot.checkedAt).toISOString(),
        publicUrl: this.config.publicUrl,
        revision: this.snapshot.catalog.revision
      }
    };
  }
  private async refresh() {
    if (!this.initialized) {
      this.initialized = true;
      try {
        const saved = JSON.parse(await readFile(this.config.cacheFile, 'utf8'));
        if (
          saved.origin === this.config.origin &&
          Number.isFinite(saved.checkedAt) &&
          saved.checkedAt <= this.now()
        )
          this.snapshot = verifiedSnapshot(saved.catalog, saved.checkedAt);
      } catch {
        /* Missing/corrupt disk cache: try authority. */
      }
    }
    try {
      const response = await this.request(
        new URL('/api/model-hub/v1/catalog', this.config.origin),
        {
          headers: this.snapshot ? { 'If-None-Match': `"${this.snapshot.catalog.revision}"` } : {},
          signal: AbortSignal.timeout(this.config.timeoutMs),
          redirect: 'error'
        }
      );
      if (response.status === 304 && this.snapshot) {
        this.snapshot = { ...this.snapshot, checkedAt: this.now() };
      } else {
        if (!response.ok) throw new Error('Hub unavailable');
        const reader = response.body?.getReader();
        if (!reader) throw new Error('Missing response');
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > 16_777_216) {
            await reader.cancel();
            throw new Error('Catalog too large');
          }
          chunks.push(part.value);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const remoteChecked = Date.parse(body.meta?.checkedAt);
        if (
          !['live', 'stale'].includes(body.meta?.state) ||
          !Number.isFinite(remoteChecked) ||
          remoteChecked > this.now() + 60_000
        )
          throw new Error('Invalid freshness');
        const checkedAt =
          body.meta.state === 'live' ? this.now() : Math.min(remoteChecked, this.now());
        if (this.now() - checkedAt > this.config.maxStaleMs)
          throw new Error('Expired upstream cache');
        const snapshot = verifiedSnapshot(body.catalog, checkedAt);
        const models = snapshot.catalog.models;
        if (new Set(models.map((model) => model.id)).size !== models.length)
          throw new Error('Duplicate asset identity');
        this.snapshot = snapshot;
        if (body.meta.state === 'stale') throw new Error('Upstream degraded');
      }
      this.failed = false;
      this.retryAt = 0;
      try {
        await mkdir(dirname(this.config.cacheFile), { recursive: true });
        const temporary = `${this.config.cacheFile}.${process.pid}.tmp`;
        await writeFile(
          temporary,
          JSON.stringify({
            catalog: this.snapshot.wireCatalog,
            checkedAt: this.snapshot.checkedAt,
            origin: this.config.origin
          }),
          { mode: 0o600 }
        );
        await rename(temporary, this.config.cacheFile);
      } catch {
        /* Serving live data is independent of cache storage availability. */
      }
    } catch {
      this.failed = true;
      this.retryAt = this.now() + 15_000;
    }
  }
}

export function registerCommunityModelHubRoutes(
  app: FastifyInstance,
  hub: CommunityModelHub | null,
  resolveActor: (request: FastifyRequest) => unknown
) {
  // Without a configured hub the routes still answer, honestly refusing, and the
  // host reports the facility absent as it does for a route it never mounted.
  if (!hub) markUnavailableRoute(app, 'GET', '/api/v1/model-hub');
  const readHub = async () => {
    if (!hub) throw new Error('community_model_hub_unconfigured');
    return hub.read();
  };
  const read =
    (kind: 'models' | 'protocols' | 'catalog') =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      if (!resolveActor(request))
        return reply
          .code(401)
          .send({ error: { code: 'authentication_required', message: '请先登录' } });
      try {
        const result = await readHub();
        reply.header('Cache-Control', 'no-store').header('X-Model-Hub-State', result.meta.state);
        return reply.send(
          kind === 'catalog' ? result : { data: result.catalog[kind], meta: result.meta }
        );
      } catch (error) {
        // The reply is the same for every cause; the host log names this one.
        request.log.warn({ err: error }, 'community model hub unavailable');
        return reply
          .code(503)
          .header('Retry-After', '15')
          .send({
            error: {
              code: 'community_model_hub_unavailable',
              message: '社区模型目录暂时不可用，请稍后重试'
            }
          });
      }
    };
  app.get('/api/v1/model-hub', read('catalog'));
  app.get('/api/center/v1/model-specs', read('models'));
  app.get('/api/v1/model-specs', read('models'));
  app.get('/api/self/v1/maas/model-specs', read('models'));
  app.get('/api/v1/protocol-specs', read('protocols'));
  app.get('/api/self/v1/maas/protocol-specs', read('protocols'));
  const moved = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!resolveActor(request))
      return reply
        .code(401)
        .send({ error: { code: 'authentication_required', message: '请先登录' } });
    return reply.code(409).send({
      error: {
        code: 'model_assets_managed_in_community',
        message: '统一模型资产已迁移至社区 Model Hub，请前往社区维护',
        publicUrl: hub?.config.publicUrl ?? null
      }
    });
  };
  app.post('/api/center/v1/model-specs', moved);
  app.post('/api/center/v1/model-specs/update', moved);
  app.post('/api/center/v1/model-specs/delete', moved);
}
