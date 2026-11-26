import { assetLocalizationShape } from '@keeco/contracts';
import { z } from 'zod';
import { KNOWN_PROTOCOLS, LANGUAGE_PROTOCOLS } from '@keeco/model-adapters';

const knownProtocol = z.enum(KNOWN_PROTOCOLS);

/** Operation selection, rather than catalog creation, separates language and media models. */
const routeProtocol = knownProtocol;

/** Same IDs the legacy REST contract used (admin /api/v1, self /api/self/v1). */
export const idBody = z.object({ id: z.string().min(1) });

export const providerCreateSchema = z.object({
  providerKey: z.string().min(1).max(128),
  name: z.string().min(1).max(256),
  alias: z.string().trim().min(1).max(256).optional(),
  baseUrl: z.string().url().max(2048),
  apiKey: z.string().max(4096).nullable().optional(),
  rpmLimit: z.number().int().positive().nullable().optional(),
  tpmLimit: z.number().int().positive().nullable().optional(),
  // P12/B04: daily spend ceiling in micro-units of the pricing currency.
  spendLimitMicros: z.number().int().positive().nullable().optional(),
  status: z.enum(['active', 'disabled']).optional()
});

export const providerUpdateSchema = providerCreateSchema
  .partial()
  .omit({ providerKey: true })
  .extend({ id: z.string().min(1) });

export const discoverModelsSchema = z.object({
  providerId: z.string().min(1),
  protocol: z.enum(LANGUAGE_PROTOCOLS).optional()
});

export const protocolCheckSchema = z.object({
  providerId: z.string().min(1),
  protocol: knownProtocol
});

/** First-use connection checks must exercise the user's actual language model. */
export const personalModelConnectionCheckSchema = z.object({
  providerId: z.string().min(1).max(128),
  upstreamModelId: z.string().trim().min(1).max(256),
  protocol: z.enum(['openai.chat', 'anthropic.messages'])
});

export const modelCreateSchema = z.object({
  ...assetLocalizationShape,
  providerId: z.string().min(1),
  modelId: z.string().min(1).max(256),
  legacyModelIds: z.array(z.string().min(1).max(256)).optional(),
  upstreamModelId: z.string().min(1).max(256),
  upstreamModelName: z.string().max(256).nullable().optional(),
  baseModelName: z.string().max(256).nullable().optional(),
  name: assetLocalizationShape.name.unwrap(),
  modelVendor: z.string().max(128).nullable().optional(),
  modelTypes: z.array(z.string().min(1).max(64)).optional(),
  modelFeatures: z.array(z.string().min(1).max(64)).optional(),
  protocolCapabilities: z.unknown().optional(),
  webSearchEnabled: z.boolean().optional(),
  contextLength: z.number().int().positive().nullable().optional(),
  maxOutputTokens: z.number().int().positive().nullable().optional(),
  modelSource: z.string().max(128).nullable().optional(),
  pricing: z.record(z.string(), z.unknown()).nullable().optional(),
  status: z.enum(['enabled', 'disabled']).optional(),
  protocol: routeProtocol.optional()
});

export const modelUpdateSchema = modelCreateSchema.partial().extend({ id: z.string().min(1) });

export const modelRouteCreateSchema = z.object({
  modelCatalogId: z.string().min(1),
  providerId: z.string().min(1),
  upstreamModelId: z.string().min(1).max(256),
  priority: z.number().int().optional(),
  weight: z.number().int().optional(),
  complianceTags: z.array(z.string().min(1).max(64)).optional(),
  protocol: routeProtocol.optional(),
  status: z.enum(['enabled', 'disabled']).optional()
});

export const modelRouteUpdateSchema = modelRouteCreateSchema
  .partial()
  .omit({ modelCatalogId: true })
  .extend({ id: z.string().min(1) });

export const grantCreateSchema = z.object({
  modelCatalogId: z.string().min(1),
  scope: z.enum(['tenant', 'team', 'user']),
  subjectId: z.string().min(1).max(256)
});

export const preferenceUpdateSchema = z.object({
  modelScope: z.enum(['tenant', 'personal']),
  defaultModelId: z.string().min(1).max(256),
  defaultModelName: z.string().max(256).nullable().optional()
});

export const paginationQuery = z.object({
  current: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20)
});
