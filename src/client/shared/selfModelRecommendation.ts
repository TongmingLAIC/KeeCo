import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { omniRouteModelDeclaration } from '@keeco/contracts/omniroute/model-declarations';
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
 * Bundled declarations cover the exact upstream IDs of a preset provider. A live directory
 * covers everything else and wins wherever both speak.
 */
export function recommendedModelConfig({
  baseUrl,
  upstreamModelId,
  discovered
}: {
  baseUrl?: string;
  upstreamModelId: string;
  discovered?: DiscoveredProviderModel;
}): RecommendedModelConfig {
  const preset = matchSetupProvider(baseUrl);
  const declared = preset && omniRouteModelDeclaration(preset.id, upstreamModelId);
  const inputModalities: ModelInputModality[] = ['text'];
  if (declared?.vision) inputModalities.push('image');
  if (declared?.video) inputModalities.push('video');
  if (declared?.audio) inputModalities.push('audio');
  const modelFeatures = [
    ...(declared?.tools ? ['tools'] : []),
    ...(declared?.reasoning ? ['reasoning'] : [])
  ];
  const contextLength = discovered?.contextLength || declared?.contextLength;
  return {
    ...(discovered?.displayName ? { displayName: discovered.displayName } : {}),
    ...(contextLength ? { contextLength } : {}),
    ...(discovered?.maxOutputTokens ? { maxOutputTokens: discovered.maxOutputTokens } : {}),
    // Text alone is the default every chat model has, so it is not worth storing as a declaration.
    ...(inputModalities.length > 1 ? { inputModalities } : {}),
    ...(modelFeatures.length ? { modelFeatures } : {})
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
