import providers, {
  type PersonalAnalysis
} from '@keeco/plugins/composition/bindings/personal.analysis';

import { optionalProvider } from '@keeco/plugins/composition/libraries/provider';
import { isRecordedDataSelection } from '@keeco/plugins/composition/libraries/analysis/binding';
import type { SessionPluginSelection } from '@keeco/contracts';
export function resolvePersonalAnalysis(entries: readonly PersonalAnalysis[]) {
  return optionalProvider(entries, 'personal.analysis');
}

export const personalAnalysis = resolvePersonalAnalysis(providers);
export const isDataSelection = (selection: SessionPluginSelection) =>
  isRecordedDataSelection(selection) || personalAnalysis?.matches(selection) === true;
export const analysisOperations = new Set(
  personalAnalysis?.capabilities.map((capability) => capability.id)
);

export function requirePersonalAnalysis() {
  if (!personalAnalysis) throw new Error('data_plugin_unavailable');
  return personalAnalysis;
}
