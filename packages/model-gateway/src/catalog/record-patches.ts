import { mergeAssetLocalization } from '@keeco/contracts';
import type { ModelRecord, ProviderRecord, RouteRecord } from './types.js';
import type { ModelPatch, ProviderPatch, RoutePatch } from './port.js';
export const applyProviderPatch = (
  record: ProviderRecord,
  patch: ProviderPatch
): ProviderRecord => {
  const { alias: priorAlias, ...fields } = record;
  const alias = patch.alias === undefined ? priorAlias : patch.alias;
  return {
    ...fields,
    ...(alias ? { alias } : {}),
    ...(patch.name !== undefined && patch.name !== null ? { name: patch.name } : {}),
    ...(patch.baseUrl !== undefined && patch.baseUrl !== null ? { baseUrl: patch.baseUrl } : {}),
    ...(patch.modelService !== undefined ? { modelService: patch.modelService } : {}),
    ...(patch.credentialRef !== undefined && patch.credentialRef !== null
      ? { credentialRef: patch.credentialRef }
      : {}),
    ...(patch.rpmLimit !== undefined ? { rpmLimit: patch.rpmLimit } : {}),
    ...(patch.tpmLimit !== undefined ? { tpmLimit: patch.tpmLimit } : {}),
    ...(patch.spendLimitMicros !== undefined ? { spendLimitMicros: patch.spendLimitMicros } : {}),
    ...(patch.status !== undefined && patch.status !== null ? { status: patch.status } : {})
  };
};

export const applyModelPatch = (record: ModelRecord, patch: ModelPatch): ModelRecord => ({
  ...record,
  ...(patch.providerId !== undefined && patch.providerId !== null
    ? { providerId: patch.providerId }
    : {}),
  ...(patch.modelId !== undefined && patch.modelId !== null ? { modelId: patch.modelId } : {}),
  ...(patch.legacyModelIds !== undefined ? { legacyModelIds: [...patch.legacyModelIds] } : {}),
  ...(patch.upstreamModelId !== undefined && patch.upstreamModelId !== null
    ? { upstreamModelId: patch.upstreamModelId }
    : {}),
  ...(patch.upstreamModelName !== undefined && patch.upstreamModelName !== null
    ? { upstreamModelName: patch.upstreamModelName }
    : {}),
  ...(patch.baseModelName !== undefined && patch.baseModelName !== null
    ? { baseModelName: patch.baseModelName }
    : {}),
  ...mergeAssetLocalization(record, patch),

  ...(patch.modelVendor !== undefined && patch.modelVendor !== null
    ? { modelVendor: patch.modelVendor }
    : {}),
  ...(patch.modelTypes !== undefined ? { modelTypes: [...patch.modelTypes] } : {}),
  ...(patch.modelFeatures !== undefined ? { modelFeatures: [...patch.modelFeatures] } : {}),
  ...(patch.protocolCapabilities !== undefined
    ? { protocolCapabilities: patch.protocolCapabilities }
    : {}),
  ...(patch.webSearchEnabled !== undefined ? { webSearchEnabled: patch.webSearchEnabled } : {}),
  // Capacity: omitted preserves, explicit null restores "unknown" (PG parity).
  ...(patch.contextLength !== undefined ? { contextLength: patch.contextLength } : {}),
  ...(patch.maxOutputTokens !== undefined ? { maxOutputTokens: patch.maxOutputTokens } : {}),
  ...(patch.modelSource !== undefined && patch.modelSource !== null
    ? { modelSource: patch.modelSource }
    : {}),
  ...(patch.pricing !== undefined ? { pricing: patch.pricing } : {}),
  ...(patch.status !== undefined && patch.status !== null ? { status: patch.status } : {})
});

export const applyRoutePatch = (record: RouteRecord, patch: RoutePatch): RouteRecord => ({
  ...record,
  ...(patch.providerId !== undefined && patch.providerId !== null
    ? { providerId: patch.providerId }
    : {}),
  ...(patch.upstreamModelId !== undefined && patch.upstreamModelId !== null
    ? { upstreamModelId: patch.upstreamModelId }
    : {}),
  ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
  ...(patch.weight !== undefined ? { weight: patch.weight } : {}),
  ...(patch.complianceTags !== undefined ? { complianceTags: [...patch.complianceTags] } : {}),
  ...(patch.protocolCapabilities !== undefined
    ? { protocolCapabilities: patch.protocolCapabilities }
    : {}),
  ...(patch.protocol !== undefined && patch.protocol !== null ? { protocol: patch.protocol } : {}),
  ...(patch.status !== undefined && patch.status !== null ? { status: patch.status } : {})
});
