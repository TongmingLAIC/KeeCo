import type { SessionExecutionOptions } from '@keeco/contracts';
import type {
  ModelParameterControl,
  ModelParameterProfile,
  ModelParameterValue
} from './api/types/models';
import type { AgentInputComposerModelSource } from './pluginUI/composer';

export function resolveModelParameterProfile(
  model?: AgentInputComposerModelSource
): ModelParameterProfile | undefined {
  const protocol = model?.sessionProtocol ?? model?.nativeProtocols?.[0];
  if (protocol)
    return (
      model?.protocolCapabilities?.[protocol]?.parameterProfile ?? model?.sessionParameterProfile
    );
  // Older directories omitted the session protocol. Never choose between competing profiles.
  const profiles = Object.values(model?.protocolCapabilities ?? {}).flatMap(
    (entry) => entry?.parameterProfile ?? []
  );
  if (model?.sessionParameterProfile) profiles.push(model.sessionParameterProfile);
  return profiles.length === 1 ? profiles[0] : undefined;
}

function accepts(
  control: ModelParameterControl,
  value?: ModelParameterValue
): value is ModelParameterValue {
  if (control.widget === 'select')
    return typeof value === 'string' && !!control.options?.some((option) => option.value === value);
  if (control.widget === 'toggle') return typeof value === 'boolean';
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    (control.minimum === undefined || value >= control.minimum) &&
    (control.maximum === undefined || value <= control.maximum)
  );
}

type Preferences = Pick<
  SessionExecutionOptions,
  'thinkingEffort' | 'speedPreference' | 'modelParameters'
>;

/** A service advertising optional controls must not change a previously unconfigured request. */
export function composerModelParameters(
  model: AgentInputComposerModelSource | undefined,
  preferences: Preferences
) {
  const profile = resolveModelParameterProfile(model);
  const inherited = !!profile && profile === model?.sessionParameterProfile;
  const controls = profile?.controls ?? [];
  const values: Record<string, ModelParameterValue> = {};
  const modelParameters: Record<string, ModelParameterValue> = {};
  const request: Preferences = { modelParameters };
  for (const control of controls) {
    const selected = preferences.modelParameters?.[control.id];
    if (accepts(control, selected)) {
      modelParameters[control.id] = selected;
      values[control.id] = selected;
    } else if (accepts(control, control.default)) {
      values[control.id] = control.default;
    } else if (!inherited) {
      if (control.id === 'reasoning.effort') {
        const effort =
          preferences.thinkingEffort === 'standard' ? 'medium' : preferences.thinkingEffort;
        if (accepts(control, effort)) {
          values[control.id] = effort;
          request.thinkingEffort = preferences.thinkingEffort;
        }
      } else if (
        control.id === 'execution.speed' &&
        accepts(control, preferences.speedPreference)
      ) {
        values[control.id] = preferences.speedPreference;
        request.speedPreference = preferences.speedPreference;
      }
    }
  }
  return { controls, inherited, values, request };
}
