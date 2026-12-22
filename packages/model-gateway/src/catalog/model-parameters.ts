import { connectionModelServiceRoute } from '@keeco/contracts/omniroute/model-service-setup';
import type { ModelParameterProfile } from '@keeco/contracts/omniroute/model-parameters';
import { isLanguageProtocol } from '@keeco/model-adapters/providers/catalog';
import {
  ModelParameterError,
  parameterProfileOf
} from '@keeco/model-adapters/providers/parameters';
import type { ModelCatalogStore } from './port.js';
import {
  CatalogError,
  type DiscoveredEffort,
  type ProviderCapabilitySnapshot,
  type ProviderRecord
} from './types.js';

export interface SessionParameters {
  readonly sessionParameterProfile?: ModelParameterProfile;
}

type ParameterRoute = { readonly protocol: string; readonly upstreamModelId: string };

function explicitProfile(capabilities: unknown, protocol: string) {
  if (!capabilities || typeof capabilities !== 'object') return;
  const entries = capabilities as Record<string, { parameterProfile?: unknown }>;
  return entries[protocol]?.parameterProfile ?? entries.parameterProfile;
}

export function validateModelParameterProfiles(capabilities: unknown, defaultProtocol: string) {
  if (!capabilities || typeof capabilities !== 'object') return;
  const protocols = Object.keys(capabilities).filter((key) => key.includes('.'));
  for (const protocol of protocols.length ? protocols : [defaultProtocol]) {
    if (explicitProfile(capabilities, protocol) == null) continue;
    try {
      if (!isLanguageProtocol(protocol)) throw new ModelParameterError('model_parameters_invalid');
      parameterProfileOf(protocol, capabilities);
    } catch (error) {
      if (!(error instanceof ModelParameterError)) throw error;
      throw new CatalogError(
        'modelhub_invalid_request',
        400,
        '模型参数配置无效，请检查协议、控件、选项和绑定字段。'
      );
    }
  }
}

const effortLabels = new Map([
  ['none', '关闭'],
  ['minimal', '极低'],
  ['low', '低'],
  ['medium', '中'],
  ['high', '高'],
  ['xhigh', '极高'],
  ['max', '最高']
]);

function discoveredProfile(
  effort: DiscoveredEffort,
  preset?: ModelParameterProfile
): ModelParameterProfile {
  const controls = preset?.controls ?? [];
  const declared = controls.find((control) => control.id === 'reasoning.effort');
  const off = declared?.options?.some((option) => option.value === 'none');
  const levels = off ? ['none', ...effort.levels] : effort.levels;
  const effortControl: ModelParameterProfile['controls'][number] = {
    id: 'reasoning.effort',
    widget: 'select',
    label: declared?.label ?? '推理强度',
    options: levels.map((value) => ({
      value,
      label: (effortLabels.get(value) ?? value) + (value === effort.defaultLevel ? '（默认）' : '')
    })),
    bindings: [{ target: 'body', path: 'reasoning_effort' }]
  };
  return {
    ...preset,
    revision: preset?.revision ?? 'discovered-effort-v1',
    controls: declared
      ? controls.map((control) => (control === declared ? effortControl : control))
      : [effortControl, ...controls]
  };
}

/** Never persist a connection's discovered or shipped defaults as a model override. */
export async function sessionParameters(
  store: ModelCatalogStore,
  provider: ProviderRecord,
  route: ParameterRoute,
  capabilities: unknown,
  cached?: readonly ProviderCapabilitySnapshot[]
): Promise<SessionParameters> {
  if (explicitProfile(capabilities, route.protocol) != null) return {};
  const registration = connectionModelServiceRoute(provider, route.protocol);
  if (!registration) return {};
  const preset = registration.parameterProfiles?.find((group) =>
    group.models.includes(route.upstreamModelId)
  )?.profile;
  if (registration.discoverEffort) {
    const snapshots = cached ?? (await store.listProviderCapabilities?.(provider));
    const snapshot = snapshots?.find((entry) => entry.protocol === route.protocol);
    const entry =
      snapshot &&
      Object.hasOwn(snapshot.models, route.upstreamModelId) &&
      snapshot.models[route.upstreamModelId];
    if (entry && 'effort' in entry) {
      const profile = discoveredProfile(entry.effort, preset);
      try {
        // The merged profile must fit the same size and control limits as a saved profile.
        parameterProfileOf(route.protocol, { parameterProfile: profile });
        return { sessionParameterProfile: profile };
      } catch (error) {
        if (!(error instanceof ModelParameterError)) throw error;
      }
    }
  }
  return preset ? { sessionParameterProfile: preset } : {};
}

export function modelParameterCapabilities(
  binding: SessionParameters & {
    readonly model: { readonly protocolCapabilities: unknown };
    readonly route: ParameterRoute;
  },
  protocol = binding.route.protocol,
  useOptional = true
): unknown {
  const raw = binding.model.protocolCapabilities;
  const profile = binding.sessionParameterProfile;
  // A newly advertised option must not invalidate a previously sealed, unconfigured run.
  if (
    !profile ||
    protocol !== binding.route.protocol ||
    (!useOptional && !profile.controls.some((control) => control.default !== undefined))
  )
    return raw;
  if (parameterProfileOf(protocol, raw)) return raw;
  return { [protocol]: { parameterProfile: profile } };
}
