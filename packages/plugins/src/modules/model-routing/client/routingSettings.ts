import { useContext, useSyncExternalStore } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ModelRoutingSettings, ModelRoutingRecord } from '@keeco/contracts';
import { apiQuery } from '@keeco/shared/api/client';
import { RegistryContext, UIAvailabilityContext } from '@keeco/shared/pluginUI/index';
import { modelRoutingManagement } from '../public.js';

export const modelRoutingSettingsPath = '/api/self/v1/models/routing';
export const modelRoutingSettingsKey = (subjectId: string | undefined) =>
  ['model-routing', subjectId] as const;

export interface ModelRoutingView {
  settings: ModelRoutingSettings;
  defaultKey: string | null;
  decisionModels?: { value: string; label: string; provider: string }[];
  models: {
    value: string;
    label: string;
    provider?: string;
    modelOrigin?: string;
    capacityKnown: boolean;
    comparablePrice: boolean;
    missingFeatures: string[];
  }[];
  recent: ModelRoutingRecord[];
}

export function useModelRoutingRecords(subjectId: string | undefined) {
  return useQuery({
    queryKey: ['model-routing-records', subjectId],
    enabled: Boolean(subjectId),
    queryFn: ({ signal }) =>
      apiQuery<{ records: ModelRoutingRecord[] }>(modelRoutingSettingsPath + '/records', { signal })
  });
}

export function useModelRoutingSettings(subjectId: string | undefined) {
  return useQuery({
    queryKey: modelRoutingSettingsKey(subjectId),
    enabled: Boolean(subjectId),
    queryFn: ({ signal }) => apiQuery<ModelRoutingView>(modelRoutingSettingsPath, { signal })
  });
}

const noSubscribe = () => () => {};
const noVersion = () => 0;

export function useAutomaticModelChoice(
  subjectId: string | undefined,
  browsing = true
): {
  mode: 'auto' | 'observe' | undefined;
  pending: boolean;
} {
  const registry = useContext(RegistryContext);
  const availability = useContext(UIAvailabilityContext);
  useSyncExternalStore(
    registry?.core.subscribe ?? noSubscribe,
    registry?.core.version ?? noVersion
  );
  const checkingPlugin = Boolean(
    subjectId && availability && !availability.ready && !availability.error
  );
  const active = Boolean(
    subjectId &&
    (!availability || (availability.ready && !availability.error)) &&
    registry?.core
      .snapshot()
      .some((entry) => entry.source?.bundledPluginKey === modelRoutingManagement.key)
  );
  const routing = useQuery({
    queryKey: [...modelRoutingSettingsKey(subjectId), 'choice'],
    enabled: browsing && active,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) =>
      apiQuery<{
        settings: Pick<ModelRoutingSettings, 'mode' | 'candidates'>;
        defaultKey: string | null;
        models: Pick<ModelRoutingView['models'][number], 'value' | 'missingFeatures'>[];
      }>(modelRoutingSettingsPath, { signal, query: { view: 'choice' } })
  });
  const view = routing.data;
  const configured =
    active &&
    !routing.isError &&
    view?.defaultKey &&
    view.models.some(
      (model) =>
        model.value !== view.defaultKey &&
        view.settings.candidates.includes(model.value) &&
        !model.missingFeatures.length
    );
  return {
    mode: configured && view.settings.mode !== 'off' ? view.settings.mode : undefined,
    pending: browsing && (checkingPlugin || (active && routing.isPending))
  };
}
