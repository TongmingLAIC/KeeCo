import { sha256Hex as portableSha256Hex } from '@keeco/contracts/sha256';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import {
  modelParameterProfileSchema,
  modelParameterSelectionsSchema,
  type ModelParameterProfile
} from '@keeco/contracts/omniroute/model-parameters';
import type { ModelParameterSelections } from '@keeco/agent-protocol';

export type { ModelParameterProfile, ModelParameterSelections };
export interface ModelExecutionPreferences {
  modelParameters?: ModelParameterSelections | undefined;
  thinkingEffort?: 'low' | 'standard' | 'high' | undefined;
  speedPreference?: 'fast' | 'balanced' | 'stable' | undefined;
}

/** Explicit canonical selections override shorthand preferences, as in the original planner. */
export function requestedModelParameters(
  input: ModelExecutionPreferences
): ModelParameterSelections | undefined {
  if (
    input.thinkingEffort !== undefined &&
    !['low', 'standard', 'high'].includes(input.thinkingEffort)
  )
    invalid();
  if (
    input.speedPreference !== undefined &&
    !['fast', 'balanced', 'stable'].includes(input.speedPreference)
  )
    invalid();
  if (
    !input.modelParameters &&
    input.thinkingEffort === undefined &&
    input.speedPreference === undefined
  )
    return undefined;
  return {
    ...(input.thinkingEffort
      ? {
          'reasoning.effort': input.thinkingEffort === 'standard' ? 'medium' : input.thinkingEffort
        }
      : {}),
    ...(input.speedPreference ? { 'execution.speed': input.speedPreference } : {}),
    ...input.modelParameters
  };
}
type Destination = ModelParameterProfile['controls'][number]['bindings'][number];

export class ModelParameterError extends Error {
  constructor(readonly code: 'model_parameters_invalid' | 'model_parameter_profile_drift') {
    super(code);
    this.name = 'ModelParameterError';
  }
}

function invalid(): never {
  // Never include arbitrary catalog values or upstream credentials in errors.
  throw new ModelParameterError('model_parameters_invalid');
}

const BODY_PATHS: Readonly<Record<string, readonly string[]>> = {
  'openai.chat': [
    'reasoning_effort',
    'verbosity',
    'service_tier',
    'thinking.type',
    'enable_thinking',
    'thinking_budget',
    'chat_template_kwargs.enable_thinking',
    'modalities',
    'audio.format',
    'audio.voice'
  ],
  'openai.responses': ['reasoning.effort', 'reasoning.summary', 'text.verbosity', 'service_tier'],
  'anthropic.messages': ['thinking.type', 'thinking.budget_tokens', 'output_config.effort'],
  'gemini.generate_content': [
    'generationConfig.thinkingConfig.thinkingLevel',
    'generationConfig.thinkingConfig.thinkingBudget',
    'generationConfig.thinkingConfig.includeThoughts',
    'generationConfig.responseModalities',
    'generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName',
    'generationConfig.imageConfig.aspectRatio',
    'generationConfig.imageConfig.imageSize'
  ],
  'ark.chat': ['thinking.type']
};

function validateDestination(protocol: string, binding: Destination): void {
  if (binding.target === 'body') {
    if (!BODY_PATHS[protocol]?.includes(binding.path)) invalid();
    return;
  }
  const path = binding.path.toLowerCase();
  const normalized = path.replace(/[^a-z0-9]/g, '');
  if (
    !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(path) ||
    /authorization|apikey|token|credential|signature|secret|cookie/.test(normalized) ||
    [
      'key',
      'host',
      'connection',
      'contentlength',
      'contenttype',
      'transferencoding',
      'trailer',
      'upgrade',
      'te',
      'accept',
      'acceptencoding',
      'proxyconnection'
    ].includes(normalized) ||
    normalized.startsWith('proxy') ||
    normalized.startsWith('forwarded') ||
    normalized.startsWith('xforwarded') ||
    normalized.startsWith('sec')
  )
    invalid();
}

function validateValue(control: ModelParameterProfile['controls'][number], value: unknown): void {
  if (control.widget === 'select') {
    if (typeof value !== 'string' || !control.options?.some((option) => option.value === value))
      invalid();
  } else if (control.widget === 'toggle') {
    if (typeof value !== 'boolean') invalid();
  } else if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    (control.minimum !== undefined && value < control.minimum) ||
    (control.maximum !== undefined && value > control.maximum)
  )
    invalid();
}

function validateWireValue(target: string, value: unknown): void {
  if (target !== 'body' && Array.isArray(value)) invalid();
  if (
    target !== 'body' &&
    typeof value === 'string' &&
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 || (target === 'header' && code > 126);
    })
  )
    invalid();
}

/** Model capabilities use the original protocol-keyed catalog contract. */
export function parameterProfileOf(
  protocol: string,
  capabilities: unknown
): ModelParameterProfile | null {
  if (capabilities == null) return null;
  if (typeof capabilities !== 'object' || Array.isArray(capabilities)) invalid();
  const entries = capabilities as Record<string, unknown>;
  // Retain the earlier Node flat representation for persisted catalogs. Mixing
  // representations has no unambiguous authority and must never pick by order.
  const protocolMap = Object.keys(entries).some((key) => key.includes('.'));
  if (protocolMap && entries['parameterProfile'] != null) invalid();
  let selected: Record<string, unknown> = entries;
  if (protocolMap) {
    if (!Object.hasOwn(entries, protocol)) return null;
    const capability = entries[protocol];
    if (!capability || typeof capability !== 'object' || Array.isArray(capability)) invalid();
    selected = capability as Record<string, unknown>;
  }
  const raw = selected['parameterProfile'];
  if (raw === undefined || raw === null) return null;
  if (utf8ByteLength(JSON.stringify(raw)) > 64 * 1024) invalid();
  const parsed = modelParameterProfileSchema.safeParse(raw);
  if (!parsed.success) invalid();
  const profile = parsed.data;
  if (profile.assistantReasoning !== undefined && !['openai.chat', 'ark.chat'].includes(protocol))
    invalid();
  const ids = new Set<string>();
  for (const control of profile.controls) {
    if (ids.has(control.id)) invalid();
    ids.add(control.id);
    if (control.widget === 'select') {
      if (
        !control.options?.length ||
        new Set(control.options.map((o) => o.value)).size !== control.options.length ||
        control.minimum !== undefined ||
        control.maximum !== undefined
      )
        invalid();
    } else if (control.options !== undefined) invalid();
    if (
      control.widget !== 'integer' &&
      (control.minimum !== undefined || control.maximum !== undefined)
    )
      invalid();
    if (
      control.minimum !== undefined &&
      control.maximum !== undefined &&
      control.minimum > control.maximum
    )
      invalid();
    if (control.default !== undefined) validateValue(control, control.default);
    for (const binding of control.bindings) {
      validateDestination(protocol, binding);
      for (const [key, value] of Object.entries(binding.values ?? {})) {
        if (control.widget === 'select' && !control.options?.some((o) => o.value === key))
          invalid();
        if (control.widget === 'toggle' && key !== 'true' && key !== 'false') invalid();
        validateWireValue(binding.target, value);
      }
    }
  }
  for (const rule of profile.compatibilityRules ?? []) {
    for (const action of rule.actions) {
      validateDestination(protocol, action);
      if (action.operation !== 'remove' && action.value === undefined) invalid();
      validateWireValue(action.target, action.value);
    }
  }
  return profile;
}

/** Stable across JSONB key ordering, including values maps; array order is meaningful. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)])
    );
  return value;
}

export function parameterProfileDigest(profile: ModelParameterProfile | null): string | undefined {
  // Byte-identical portable SHA-256 (audited @noble/hashes over UTF-8):
  // the same digest node:crypto produced, with no Node builtin in the graph
  // (mobile trusted closure; parity pinned by the contracts tests).
  return profile ? `sha256:${portableSha256Hex(JSON.stringify(canonical(profile)))}` : undefined;
}

/** The same selections with the least reasoning the service offers short of turning it off. */
export function lowestEffort(
  profile: ModelParameterProfile | null,
  selections: ModelParameterSelections
): ModelParameterSelections {
  const control = profile?.controls.find(({ id }) => id === 'reasoning.effort');
  const level = control?.options?.find(({ value }) => value === 'minimal' || value === 'low');
  return control?.widget === 'select' && control.default === undefined && level
    ? { ...selections, [control.id]: level.value }
    : selections;
}

export function resolveModelParameters(
  profile: ModelParameterProfile | null,
  selections: ModelParameterSelections = {},
  expectedRevision?: string
): ModelParameterSelections {
  if (expectedRevision !== undefined && profile?.revision !== expectedRevision)
    throw new ModelParameterError('model_parameter_profile_drift');
  const parsed = modelParameterSelectionsSchema.safeParse(selections);
  if (!parsed.success || utf8ByteLength(JSON.stringify(parsed.data)) > 32 * 1024) invalid();
  const values: Record<string, string | number | boolean> = {};
  for (const key of Object.keys(parsed.data)) {
    if (utf8ByteLength(JSON.stringify(parsed.data[key])) > 1024) invalid();
    if (!profile?.controls.some((control) => control.id === key)) invalid();
  }
  for (const control of profile?.controls ?? []) {
    const value = parsed.data[control.id] ?? control.default;
    if (value === undefined) continue;
    validateValue(control, value);
    for (const binding of control.bindings) {
      if (
        binding.values &&
        Object.keys(binding.values).length > 0 &&
        !Object.hasOwn(binding.values, String(value))
      )
        invalid();
      validateWireValue(binding.target, binding.values?.[String(value)] ?? value);
    }
    values[control.id] = value;
  }
  return canonical(values) as ModelParameterSelections;
}

function forcedToolChoice(body: Record<string, unknown>): boolean {
  const choice = body['tool_choice'];
  if (choice === 'required') return true;
  if (choice && typeof choice === 'object' && !Array.isArray(choice)) {
    const type = (choice as Record<string, unknown>)['type'];
    if (type === 'function' || type === 'tool' || type === 'any') return true;
  }
  const config = body['toolConfig'] as { functionCallingConfig?: { mode?: string } } | undefined;
  return config?.functionCallingConfig?.mode?.toUpperCase() === 'ANY';
}

/** Called after protocol serialization, never before translation or tool-name mapping. */
export function compileModelParameters(input: {
  protocol: string;
  profile: ModelParameterProfile | null;
  selections?: ModelParameterSelections;
  expectedRevision?: string;
  body: unknown;
  headers: Readonly<Record<string, string>>;
  url: string;
}): { body: Record<string, unknown>; headers: Record<string, string>; url: string } {
  const profile = parameterProfileOf(input.protocol, { parameterProfile: input.profile });
  const values = resolveModelParameters(profile, input.selections, input.expectedRevision);
  if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body)) invalid();
  const body = structuredClone(input.body) as Record<string, unknown>;
  const headers = { ...input.headers };
  const url = new URL(input.url);
  const apply = (binding: Destination, value: unknown): void => {
    validateWireValue(binding.target, value);
    const remove = binding.operation === 'remove';
    if (binding.target === 'body') {
      const parts = binding.path.split('.');
      const leaf = parts.pop()!;
      let parent = body;
      for (const part of parts) {
        const child = parent[part];
        if (child === undefined) {
          if (remove) return;
          parent[part] = {};
        } else if (child === null || typeof child !== 'object' || Array.isArray(child)) invalid();
        parent = parent[part] as Record<string, unknown>;
      }
      if (remove) delete parent[leaf];
      else parent[leaf] = value;
    } else if (binding.target === 'header') {
      for (const key of Object.keys(headers))
        if (key.toLowerCase() === binding.path.toLowerCase()) delete headers[key];
      if (!remove) headers[binding.path] = String(value);
    } else if (remove) url.searchParams.delete(binding.path);
    else url.searchParams.set(binding.path, String(value));
  };
  for (const control of profile?.controls ?? []) {
    const value = values[control.id];
    if (value === undefined) continue;
    for (const binding of control.bindings) {
      if (binding.values && Object.keys(binding.values).length > 0) {
        if (!Object.hasOwn(binding.values, String(value))) invalid();
        apply(binding, binding.values[String(value)]);
      } else apply(binding, value);
    }
  }
  if (forcedToolChoice(body))
    for (const rule of profile?.compatibilityRules ?? []) {
      for (const action of rule.actions) apply(action, action.value);
    }
  return { body, headers, url: url.toString() };
}
