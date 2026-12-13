import {
  selfMaasProvidersApi,
  selfMaasCatalogApi,
  type SelfMaasProviderView
} from '@keeco/shared/api';
import { apiCommand } from '@keeco/shared/api/client';
import type { DiscoveredProviderModel } from '@keeco/shared/api/types';
import { isChatModelCandidate, type LanguageProtocol } from '@keeco/contracts/language-protocol';
import type { SetupProvider } from '@keeco/contracts/omniroute/setup-providers';
import { requiresManualModelRegistration } from '@keeco/contracts/omniroute/model-service-setup';
import { providerCatalogModel } from '@keeco/contracts/provider-catalog-model';
import {
  recommendedModelConfig,
  recommendedModelFields
} from '@keeco/shared/selfModelRecommendation';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { checkModelReadiness, modelCheckFailure } from './modelReadiness';

export class SetupConnectionError extends Error {}
export interface ModelSetupValues {
  name: string;
  alias?: string;
  baseUrl: string;
  apiKey: string;
  upstreamModelId: string;
  protocol: LanguageProtocol;
  maxOutputTokens?: number;
}
/** Successful writes survive retries in memory; credentials never enter browser storage. */
export interface SetupProgress {
  providerKey: string;
  providerId?: string;
  savedProvider?: SelfMaasProviderView;
  modelId?: string;
}

/** Discovery uses the same persisted, encrypted connection contract as submission. */
export async function saveModelSetupConnection(values: ModelSetupValues, progress: SetupProgress) {
  const baseUrl = values.baseUrl.trim().replace(/\/+$/, '');
  const name = values.name?.trim() || progress.savedProvider?.name || new URL(baseUrl).hostname;
  const provider = {
    name,
    ...(values.alias !== undefined ? { alias: values.alias.trim() || name } : {}),
    baseUrl,
    ...(values.apiKey?.trim() ? { apiKey: values.apiKey.trim() } : {})
  };
  const saved = progress.providerId
    ? await selfMaasProvidersApi.update(progress.providerId, provider)
    : await selfMaasProvidersApi.create({
        ...provider,
        providerKey: progress.providerKey,
        apiKey: values.apiKey?.trim() ?? ''
      });
  progress.providerId = saved.id;
  progress.savedProvider = saved;
  return progress.providerId;
}

export async function saveModelSetup(
  values: ModelSetupValues,
  progress: SetupProgress,
  onStage: (stage: string) => void,
  isCurrent: () => boolean = () => true,
  preset?: SetupProvider,
  loadedModels: DiscoveredProviderModel[] = []
) {
  const checkCurrent = () => {
    if (!isCurrent()) throw new Error('setup_context_changed');
  };
  checkCurrent();
  if (
    requiresManualModelRegistration(values.baseUrl, values.protocol) &&
    !values.upstreamModelId?.trim()
  )
    throw new SetupConnectionError(interfaceCopy('请填写模型 ID'));
  onStage('保存连接…');
  const providerId = await saveModelSetupConnection(values, progress);
  checkCurrent();
  let candidates = [values.upstreamModelId?.trim()].filter(Boolean);
  let discoveredModels = loadedModels;
  if (!candidates.length) {
    onStage('读取可用模型…');
    try {
      const discovered = await selfMaasProvidersApi.discoverModels(providerId, values.protocol);
      discoveredModels = discovered.data;
      // Discovery is advisory. Only real language inference can mark a candidate usable.
      const listed = discovered.data.map((model) => model.id);
      const suggested = preset?.suggestedModel;
      const preferred =
        suggested && listed.includes(suggested)
          ? [suggested, ...listed.filter((id) => id !== suggested)]
          : listed;
      candidates = [...new Set(preferred)].filter(isChatModelCandidate).slice(0, 3);
    } catch {
      if (!preset)
        throw new SetupConnectionError(interfaceCopy('无法读取模型列表，请输入模型名称后重试。'));
    }
    if (!candidates.length && preset?.suggestedModel) candidates = [preset.suggestedModel];
    if (!candidates.length)
      throw new SetupConnectionError(interfaceCopy('未找到对话模型，请输入模型名称后重试。'));
  }
  let failure = '';
  // The manual capacity binds to the model the user explicitly chose; an
  // auto-selected candidate keeps its own reported capacity and only falls
  // back to the manual value when it reports none, so a fallback model never
  // inherits a limit meant for the preferred one.
  const explicitModel = Boolean(values.upstreamModelId?.trim());
  for (const upstreamModelId of candidates) {
    checkCurrent();
    const metadata = discoveredModels.find((model) => model.id === upstreamModelId);
    const capacity = explicitModel
      ? (values.maxOutputTokens ?? metadata?.maxOutputTokens)
      : (metadata?.maxOutputTokens ?? values.maxOutputTokens);
    const model = {
      ...providerCatalogModel({
        providerId,
        providerKey: progress.providerKey,
        // First-use verification can move this same draft to the next candidate.
        modelId: progress.providerKey,
        upstreamModelId,
        displayName: metadata?.displayName,
        protocol: values.protocol
      }),
      ...recommendedModelFields(
        recommendedModelConfig({
          baseUrl: values.baseUrl,
          upstreamModelId,
          discovered: metadata
        }),
        values.protocol,
        { maxOutputTokens: capacity }
      )
    };
    onStage('添加模型');
    if (progress.modelId) await selfMaasCatalogApi.update(progress.modelId, model);
    else progress.modelId = (await selfMaasCatalogApi.create(model)).id;
    checkCurrent();
    onStage('验证模型…');
    const checked = await checkModelReadiness(progress.modelId);
    checkCurrent();
    if (checked.status !== 'available') {
      failure = modelCheckFailure(checked);
      // Trying another model cannot fix credentials, throttling or a connection outage.
      if (
        checked.failure &&
        ([
          'provider_authentication_failed',
          'provider_subscription_invalid',
          'provider_unreachable',
          'provider_timeout',
          'modelhub_credential_unavailable'
        ].includes(checked.failure.code) ||
          checked.failure.status === 429)
      )
        break;
      continue;
    }
    onStage('设置默认模型…');
    await apiCommand('/api/self/v1/models/default', {
      defaultModelId: progress.modelId
    });
    checkCurrent();
    return;
  }
  throw new SetupConnectionError(failure);
}
