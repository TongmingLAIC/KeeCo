import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import { localizedAssetField, type AppStoreOwner } from '@keeco/contracts';
import { lookupProtocol } from '@keeco/model-adapters/providers/catalog';
import { parameterProfileOf } from '@keeco/model-adapters/providers/parameters';
import type { ModelCatalogStore } from './port.js';
import { CatalogError } from './types.js';
import type {
  ModelCatalogSourceStore,
  ModelDescriptorRevision,
  ModelDescriptorSelection,
  ModelSourceAuthor,
  ModelSourceEvidence,
  ModelSourceKind,
  ModelSourceRow
} from './source-types.js';
import {
  modelSourceDigest,
  modelSourceSemantic,
  sourceCanonical,
  sourceDrift,
  validateModelSourceEvidence
} from './source-evidence.js';

const modalities = z.array(z.enum(['text', 'image', 'audio', 'video', 'document']));
const capability = z.strictObject({
  inputModalities: modalities.optional(),
  outputModalities: modalities.optional(),
  toolResultModalities: modalities.optional(),
  webSearch: z
    .enum([
      '',
      'web_search',
      'web_search_20250305',
      'google_search',
      'web_search_options',
      'enable_search',
      'web_search_tool'
    ])
    .optional(),
  streaming: z.boolean().optional(),
  nonStreaming: z.boolean().optional(),
  tools: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  idempotentReplay: z.boolean().optional(),
  evidence: z.string().optional(),
  parameterProfile: z.unknown().optional()
});
function invalid(): never {
  throw new CatalogError(
    'modelhub_invalid_request',
    409,
    '模型描述符包含不支持或不完整的声明，已保留现有目录数据。'
  );
}
/** Validate every declaration, not merely the preferred execution route. */
export function validateDescriptorCapabilities(
  value: unknown,
  routeProtocols: readonly string[]
): Record<string, Record<string, unknown>> {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) invalid();
  const entries = value as Record<string, unknown>;
  const map = Object.keys(entries).some((key) => key.includes('.'));
  const selected: Record<string, Record<string, unknown>> = {};
  const protocols = map ? Object.keys(entries) : [...new Set(routeProtocols)];
  for (const protocol of protocols) {
    if (!lookupProtocol(protocol)) invalid();
    const raw = map ? entries[protocol] : entries;
    const parsed = capability.safeParse(raw);
    if (!parsed.success) invalid();
    try {
      parameterProfileOf(protocol, value);
    } catch {
      invalid();
    }
    selected[protocol] = parsed.data;
  }
  return selected;
}
const sameOwner = (a: AppStoreOwner, b: AppStoreOwner) => a.kind === b.kind && a.id === b.id;
export function modelDescriptorDigest(revision: Omit<ModelDescriptorRevision, 'digest'>): string {
  return modelSourceDigest(['model-descriptor/v1', revision]);
}
export class ModelDescriptorRevisionService {
  constructor(private readonly catalog: ModelCatalogStore & ModelCatalogSourceStore) {}
  async originalOwner(tenantId: string, modelId: string) {
    const proof = await this.catalog.getSourceEvidence(tenantId, 'model', modelId);
    if (!proof) sourceDrift();
    return proof.owner;
  }
  private async selection(
    tenantId: string,
    modelId: string,
    owner: AppStoreOwner
  ): Promise<ModelDescriptorSelection> {
    const model = await this.catalog.getModel(tenantId, modelId);
    if (!model || model.status !== 'enabled') sourceDrift();
    const routes = (await this.catalog.listRoutes(tenantId, modelId)).sort((a, b) =>
      a.id.localeCompare(b.id)
    );
    if (!routes.length || routes.filter((r) => r.routeKind === 'catalog_default').length !== 1)
      invalid();
    const evidence: ModelSourceEvidence[] = [];
    const add = async (kind: ModelSourceKind, row: ModelSourceRow) => {
      const e = await this.catalog.getSourceEvidence(tenantId, kind, row.id);
      if (!e) sourceDrift();
      validateModelSourceEvidence(e);
      if (
        e.deleted ||
        !sameOwner(e.owner, owner) ||
        sourceCanonical(e.semantic) !== sourceCanonical(modelSourceSemantic(kind, row))
      )
        sourceDrift();
      evidence.push(e);
    };
    await add('model', model);
    const inventory = await this.catalog.listRouteSourceEvidence(tenantId, modelId);
    if (inventory.filter((e) => !e.deleted).length !== routes.length) sourceDrift();
    for (const route of routes) {
      await add('route', route);
      if (!lookupProtocol(route.protocol)) invalid();
      validateDescriptorCapabilities(route.protocolCapabilities, [route.protocol]);
    }
    for (const deleted of inventory.filter((e) => e.deleted)) {
      if (!sameOwner(deleted.owner, owner) || routes.some((r) => r.id === deleted.resourceId))
        sourceDrift();
      evidence.push(deleted);
    }
    const providers = [];
    for (const id of [...new Set([model.providerId, ...routes.map((r) => r.providerId)])].sort()) {
      const provider = await this.catalog.getProvider(tenantId, id);
      if (!provider || provider.status !== 'active') sourceDrift();
      let address: URL;
      try {
        address = new URL(provider.baseUrl);
      } catch {
        invalid();
      }
      if (
        !['https:', 'http:'].includes(address.protocol) ||
        address.username ||
        address.password ||
        address.search ||
        address.hash
      )
        invalid();
      await add('provider', provider);
      providers.push(provider);
    }
    validateDescriptorCapabilities(
      model.protocolCapabilities,
      routes.map((r) => r.protocol)
    );
    return {
      model,
      routes,
      providers,
      evidence: evidence.sort((a, b) => a.id.localeCompare(b.id))
    };
  }
  private contents(selection: ModelDescriptorSelection) {
    const { model, routes, providers, evidence } = selection;
    const declarations = validateDescriptorCapabilities(
      model.protocolCapabilities,
      routes.map((r) => r.protocol)
    );
    const protocols = [
      ...new Set([...routes.map((r) => r.protocol), ...Object.keys(declarations)])
    ].sort();
    return {
      closure: {
        model: {
          ...modelSourceSemantic('model', model),
          protocolCapabilities: model.protocolCapabilities
        },
        routes: routes.map((r) => ({
          ...modelSourceSemantic('route', r),
          protocolCapabilities: r.protocolCapabilities
        })),
        providers: providers.map((p) => modelSourceSemantic('provider', p)),
        evidence
      },
      publicDescriptor: {
        schemaVersion: 1 as const,
        name: localizedAssetField(model, 'name', 'zh-CN', model.modelId),
        description: localizedAssetField(model, 'description', 'zh-CN', ''),
        modelTypes: model.modelTypes,
        modelFeatures: model.modelFeatures,
        contextLength: model.contextLength,
        maxOutputTokens: model.maxOutputTokens,
        protocols: protocols.map((protocol) => {
          const declared = declarations[protocol];
          const { parameterProfile: _profile, evidence: _evidence, ...safe } = declared ?? {};
          const gateway = lookupProtocol(protocol)!;
          return {
            protocol,
            declaration: declared ? safe : null,
            gatewayOperations: gateway.operations.map((op) => op.name),
            gatewayRole: gateway.role
          };
        }),
        configuration: 'consumer-binding-required' as const,
        upstreamVerification: 'not-verified' as const,
        inferenceVerification: 'not-performed' as const,
        pricingVerification: 'declared-unverified' as const
      }
    };
  }
  async capture(author: ModelSourceAuthor, modelId: string) {
    const selection = await this.selection(author.scope.tenantId, modelId, author.owner);
    const original = selection.evidence.find((e) => e.kind === 'model')!;
    const body = {
      id: newEntityId(),
      tenantId: author.scope.tenantId,
      modelId,
      owner: author.owner,
      creator: original.creator,
      author: author.author,
      ...this.contents(selection)
    };
    const revision = { ...body, digest: modelDescriptorDigest(body) };
    await this.catalog.saveDescriptor(revision, selection);
    return revision;
  }
  async read(tenantId: string, id: string) {
    const r = await this.catalog.getDescriptor(tenantId, id);
    if (!r) throw new CatalogError('modelhub_not_found', 404, '未找到模型描述符。');
    const { digest, ...body } = r;
    if (modelDescriptorDigest(body) !== digest) sourceDrift();
    return r;
  }
  async resolve(tenantId: string, id: string, owner: AppStoreOwner) {
    const revision = await this.read(tenantId, id);
    if (!sameOwner(revision.owner, owner)) sourceDrift();
    const live = this.contents(await this.selection(tenantId, revision.modelId, owner));
    if (
      sourceCanonical(live) !==
      sourceCanonical({ closure: revision.closure, publicDescriptor: revision.publicDescriptor })
    )
      sourceDrift();
    return revision;
  }
}
