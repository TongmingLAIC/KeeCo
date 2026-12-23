import providers, {
  type PersonalAnalysis
} from '@keeco/plugins/composition/bindings/personal.analysis';

export function resolvePersonalAnalysis(entries: readonly PersonalAnalysis[]) {
  if (entries.length > 1) throw new Error('Conflicting personal analysis providers');
  return entries[0];
}

export const personalAnalysis = resolvePersonalAnalysis(providers);
export const analysisOperations = new Set(
  personalAnalysis?.capabilities.map((capability) => capability.id)
);

export function requirePersonalAnalysis() {
  if (!personalAnalysis) throw new Error('data_plugin_unavailable');
  return personalAnalysis;
}
