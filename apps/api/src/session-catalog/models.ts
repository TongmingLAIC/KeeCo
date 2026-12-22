import {
  localizedAssetField,
  type CatalogCapabilityContract,
  type SessionCatalogDetail
} from '@keeco/contracts';
import type { ModelView } from '@keeco/model-gateway';
import type { CatalogRow } from '../session-catalog.js';
import { labels } from './details.js';

export type CatalogModel = Pick<
  ModelView,
  | 'name'
  | 'description'
  | 'i18n'
  | 'id'
  | 'modelId'
  | 'status'
  | 'upstreamModelId'
  | 'modelTypes'
  | 'modelFeatures'
  | 'providerCapabilities'
  | 'nativeProtocols'
  | 'contextLength'
> &
  Partial<Pick<ModelView, 'maxOutputTokens' | 'webSearchEnabled' | 'pricing'>>;

function modelDetail(row: CatalogModel): SessionCatalogDetail {
  const detail: SessionCatalogDetail = {};
  if (typeof row.maxOutputTokens === 'number' && row.maxOutputTokens > 0)
    detail.maxOutputTokens = row.maxOutputTokens;
  if (typeof row.webSearchEnabled === 'boolean') detail.webSearchEnabled = row.webSearchEnabled;
  // Provider pricing is open-ended JSON. Only known scalar units may leave the gateway.
  if (row.pricing) {
    const { currency } = row.pricing;
    const pricing: NonNullable<SessionCatalogDetail['pricing']> = {};
    if (typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) pricing.currency = currency;
    for (const key of ['inputPer1k', 'outputPer1k'] as const) {
      const value = row.pricing[key];
      if (
        (typeof value === 'number' || typeof value === 'string') &&
        /^\d{1,18}(?:\.\d{1,18})?$/.test(String(value))
      )
        pricing[key] = String(value);
    }
    if (Object.keys(pricing).length) detail.pricing = pricing;
  }
  return detail;
}

function modelContract(row: CatalogModel): CatalogCapabilityContract {
  // A model type alone does not establish which direction a modality supports.
  const inputs: string[] = [];
  const outputs: string[] = [];
  const constraints = new Set<string>();
  if (row.contextLength && row.contextLength > 0)
    constraints.add('contextLength:' + row.contextLength);
  if (row.maxOutputTokens && row.maxOutputTokens > 0)
    constraints.add('maxOutputTokens:' + row.maxOutputTokens);
  if (typeof row.webSearchEnabled === 'boolean')
    constraints.add(row.webSearchEnabled ? 'web-search' : 'no-web-search');
  for (const capability of row.providerCapabilities ?? []) {
    if (capability.endsWith('-input')) inputs.push(capability.slice(0, -6));
    else if (capability.endsWith('-output')) outputs.push(capability.slice(0, -7));
    else constraints.add(capability);
  }
  for (const word of [...row.modelFeatures, ...(row.nativeProtocols ?? [])])
    if (!word.startsWith('connected/')) constraints.add(word);
  if (typeof row.webSearchEnabled === 'boolean')
    constraints.delete(row.webSearchEnabled ? 'no-web-search' : 'web-search');
  return {
    objects: labels(row.modelTypes),
    inputs,
    outputs,
    constraints: labels([...constraints])
  };
}

export function modelItems(
  models: readonly CatalogModel[],
  id?: string,
  searching = false
): CatalogRow[] {
  return models
    .filter((row) => row.status === 'enabled' && (!id || row.id === id))
    .map((row) => {
      const model = {
        types: row.modelTypes,
        features: row.modelFeatures,
        protocols: row.nativeProtocols ?? [],
        capabilities: row.providerCapabilities ?? [],
        contextLength: row.contextLength
      };
      const name = localizedAssetField(row, 'name');
      return {
        kind: 'model',
        id: row.id,
        name: name.startsWith('connected/') ? row.id : name,
        description: localizedAssetField(row, 'description'),
        model,
        ...(searching ? { contracts: [modelContract(row)] } : {}),
        ...(id ? { detail: modelDetail(row) } : {}),
        status: 'ready',
        url: '/settings/models?' + new URLSearchParams({ tab: 'services', model: row.id }),
        keywords: [
          row.modelId,
          row.upstreamModelId,
          localizedAssetField(row, 'name', 'en'),
          localizedAssetField(row, 'description', 'en'),
          ...model.types,
          ...model.features,
          ...model.protocols,
          ...model.capabilities,
          ...(model.contextLength ? [String(model.contextLength)] : [])
        ].filter((keyword) => !keyword.startsWith('connected/'))
      };
    });
}
