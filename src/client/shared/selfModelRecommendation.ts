import type {
  DiscoveredProviderModel,
  ModelProtocol,
  ModelProtocolCapability
} from './api/types/models';

export type ModelInputModality = NonNullable<ModelProtocolCapability['inputModalities']>[number];

/** What KeeCo already knows about an upstream model before anyone configures it by hand. */
export interface RecommendedModelConfig {
  displayName?: string;
  contextLength?: number;
  maxOutputTokens?: number;
  /** Only the input kinds a source declared; a missing kind means unknown, not unsupported. */
  inputModalities?: ModelInputModality[];
  modelFeatures?: string[];
}

/**
 * Only the provider directory declares a model. A missing field stays unknown;
 * a local preset table does not fill context, vision, tools, or reasoning.
 */
export function recommendedModelConfig({
  discovered
}: {
  baseUrl?: string;
  upstreamModelId: string;
  discovered?: DiscoveredProviderModel;
}): RecommendedModelConfig {
  return {
    ...(discovered?.displayName ? { displayName: discovered.displayName } : {}),
    ...(discovered?.contextLength ? { contextLength: discovered.contextLength } : {}),
    ...(discovered?.maxOutputTokens ? { maxOutputTokens: discovered.maxOutputTokens } : {})
  };
}

/** Catalog fields a new chat model takes from what KeeCo already knows about it. */
export function recommendedModelFields(
  recommendation: RecommendedModelConfig,
  protocol: ModelProtocol,
  overrides: {
    contextLength?: number | null;
    maxOutputTokens?: number | null;
    inputModalities?: ModelInputModality[];
  } = {}
) {
  const contextLength = overrides.contextLength || recommendation.contextLength;
  const maxOutputTokens = overrides.maxOutputTokens || recommendation.maxOutputTokens;
  const inputModalities = overrides.inputModalities ?? recommendation.inputModalities;
  return {
    modelFeatures: recommendation.modelFeatures ?? [],
    ...(contextLength ? { contextLength } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(inputModalities
      ? { protocolCapabilities: { [protocol]: { inputModalities: [...inputModalities] } } }
      : {})
  };
}
