import { createHash } from 'node:crypto';
import { defineTable, type StorageEngine } from '@keeco/storage/driver';
import { z } from 'zod';
import {
  connectionModelServiceRoute,
  modelServiceDirectory
} from '@keeco/contracts/omniroute/model-service-setup';
import {
  resolveAuthorizedModelById,
  type AuthorizedModelBinding,
  type ModelAccessPolicy,
  type ModelPrincipal
} from '../resolver.js';
import type { ModelCatalogStore } from './port.js';
import { CatalogError } from './types.js';

const digestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const pinSchema = z
  .object({
    routing: z.object({ version: z.literal(1), protocol: z.string().min(1) }).optional(),
    modelId: z.string().min(1),
    catalogId: z.string().min(1),
    providerId: z.string().min(1),
    providerRouteId: z.string().min(1),
    providerKey: z.string().min(1),
    baseUrl: z.string().min(1),
    modelService: z
      .object({
        id: z.string().min(1),
        version: z.string().min(1),
        endpoint: z.string().min(1),
        digest: z.string().min(1),
        route: z.string().min(1)
      })
      .strict()
      .optional(),
    upstreamModelId: z.string().min(1),
    ingressProtocol: z.string().min(1),
    upstreamProtocol: z.string().min(1),
    routeStrategy: z.literal('native'),
    rpmLimit: z.number().int().nonnegative().nullable(),
    tpmLimit: z.number().int().nonnegative().nullable(),
    contextWindowTokens: z.number().int().nonnegative().nullable(),
    modelOutputTokens: z.number().int().nonnegative().nullable(),
    complianceTags: z.array(z.string()),
    routeRevisionDigest: digestSchema,
    policyDigest: digestSchema
  })
  .strict();

export type ModelPublicationPin = z.infer<typeof pinSchema>;
export type ModelPublicationRevision = ModelPublicationPin & { revisionDigest: string };

function digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

/** Explicit allowlist: credentials, timestamps, previews and mutable grants
 * never enter a publication snapshot. Key rotation preserves semantic identity.
 */
function pinOf({ model, route, provider }: AuthorizedModelBinding): ModelPublicationPin {
  let address: URL;
  try {
    address = new URL(provider.baseUrl);
  } catch {
    throw new CatalogError(
      'modelhub_invalid_request',
      400,
      'Publication requires a valid HTTP(S) provider base URL'
    );
  }
  if (
    !['http:', 'https:'].includes(address.protocol) ||
    address.username ||
    address.password ||
    address.search ||
    address.hash
  ) {
    throw new CatalogError(
      'modelhub_invalid_request',
      400,
      'Publication requires a provider base URL without userinfo, query or fragment; configure credentials separately'
    );
  }
  const complianceTags = [...new Set(route.complianceTags)].sort();
  const registered = connectionModelServiceRoute(provider, route.protocol);
  return pinSchema.parse({
    routing: { version: 1, protocol: route.protocol },
    modelId: model.modelId,
    catalogId: model.id,
    providerId: provider.id,
    providerRouteId: route.id,
    providerKey: provider.providerKey,
    baseUrl: provider.baseUrl,
    ...(registered && {
      modelService: {
        id: registered.modelService.id,
        version: registered.modelService.version,
        endpoint: registered.modelService.endpoint,
        digest: modelServiceDirectory
          .catalog(provider.tenantId)
          .service(registered.modelService.id)!.digest,
        route: registered.id
      }
    }),
    upstreamModelId: route.upstreamModelId,
    ingressProtocol: route.protocol,
    upstreamProtocol: route.protocol,
    routeStrategy: 'native',
    rpmLimit: provider.rpmLimit,
    tpmLimit: provider.tpmLimit,
    contextWindowTokens: model.contextLength,
    modelOutputTokens: model.maxOutputTokens,
    complianceTags,
    routeRevisionDigest: digest([
      'model-route/v1',
      route.id,
      provider.id,
      provider.baseUrl,
      route.protocol,
      route.upstreamModelId
    ]),
    policyDigest: digest([
      'model-policy/v1',
      model.ownerUserId,
      provider.ownerUserId,
      provider.rpmLimit,
      provider.tpmLimit,
      model.contextLength,
      model.maxOutputTokens,
      complianceTags
    ])
  });
}

function revisionOf(tenantId: string, pin: ModelPublicationPin): ModelPublicationRevision {
  // Parsing fixes property order after jsonb deserialization as well as checking shape.
  const normalized = pinSchema.parse(pin);
  return { ...normalized, revisionDigest: digest(['model-publication/v1', tenantId, normalized]) };
}

/**
 * Normalize a persisted snapshot back into a wire revision. Shared by every
 * revision store so digest rules cannot drift between hosts.
 */
export function modelPublicationRevisionOf(
  tenantId: string,
  snapshot: unknown
): ModelPublicationRevision {
  return revisionOf(tenantId, pinSchema.parse(snapshot));
}

export interface ModelPublicationRevisionStore {
  save(tenantId: string, revision: ModelPublicationRevision): Promise<void>;
  read(tenantId: string, revisionDigest: string): Promise<ModelPublicationRevision | null>;
}

export const modelPublicationRevisionsTable = defineTable({
  name: 'model_publication_revisions',
  columns: {
    tenant_id: { type: 'text' },
    revision_digest: { type: 'text' },
    catalog_id: { type: 'text' },
    snapshot: { type: 'json' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'revision_digest']]
});

/**
 * The publication revision store of every host; the host supplies the engine.
 * A row is written once, and every read re-derives the digest from the
 * snapshot and refuses a mismatch instead of trusting the stored key.
 */
export class SqlModelPublicationRevisionStore implements ModelPublicationRevisionStore {
  constructor(private readonly engine: StorageEngine) {}

  async save(tenantId: string, revision: ModelPublicationRevision): Promise<void> {
    const { revisionDigest, ...snapshot } = revision;
    await this.engine.query(
      `INSERT INTO model_publication_revisions (tenant_id, revision_digest, catalog_id, snapshot, created_at)
       VALUES (?,?,?,?,?) ON CONFLICT (tenant_id, revision_digest) DO NOTHING`,
      [
        tenantId,
        revisionDigest,
        revision.catalogId,
        JSON.stringify(snapshot),
        new Date().toISOString()
      ]
    );
    const persisted = await this.read(tenantId, revisionDigest);
    if (!persisted) throw new Error('Model publication revision persistence failed');
  }

  async read(tenantId: string, revisionDigest: string): Promise<ModelPublicationRevision | null> {
    const row = (
      await this.engine.query(
        'SELECT catalog_id, snapshot FROM model_publication_revisions WHERE tenant_id=? AND revision_digest=?',
        [tenantId, revisionDigest]
      )
    ).rows[0];
    if (!row) return null;
    let snapshot: unknown;
    try {
      snapshot = JSON.parse(String(row['snapshot']));
    } catch {
      throw new Error('Model publication revision integrity failure');
    }
    const revision = revisionOf(tenantId, pinSchema.parse(snapshot));
    if (
      revision.revisionDigest !== revisionDigest ||
      revision.catalogId !== String(row['catalog_id'])
    ) {
      throw new Error('Model publication revision integrity failure');
    }
    return revision;
  }
}

export class ModelPublicationRevisionService {
  constructor(
    private readonly catalog: ModelCatalogStore,
    private readonly policy: ModelAccessPolicy,
    private readonly revisions: ModelPublicationRevisionStore
  ) {}

  async capture(actor: ModelPrincipal, catalogId: string): Promise<ModelPublicationRevision> {
    const binding = await resolveAuthorizedModelById(this.catalog, this.policy, actor, catalogId);
    const revision = revisionOf(actor.tenantId, pinOf(binding));
    await this.revisions.save(actor.tenantId, revision);
    return revision;
  }

  async resolve(actor: ModelPrincipal, revisionDigest: string): Promise<ModelPublicationRevision> {
    const revision = await this.revisions.read(actor.tenantId, revisionDigest);
    if (!revision) throw new CatalogError('modelhub_not_found', 404, 'Model revision not found');
    // Even an immutable snapshot never substitutes for current permission.
    const live = await resolveAuthorizedModelById(
      this.catalog,
      this.policy,
      actor,
      revision.catalogId,
      revision.routing?.protocol ?? revision.ingressProtocol,
      true
    );
    // Published physical facts remain immutable evidence. Both old and new
    // releases authorize the same catalog identity; the gateway owns live routes.
    if (live.model.id !== revision.catalogId)
      throw new CatalogError('model_revision_drift', 409, 'Model identity changed');
    if (revision.modelService) {
      const current = connectionModelServiceRoute(live.provider, live.route.protocol)?.modelService;
      if (
        current?.id !== revision.modelService.id ||
        current.endpoint !== revision.modelService.endpoint
      )
        throw new CatalogError('model_revision_drift', 409, 'Model service registration changed');
    }
    return revision;
  }
}
