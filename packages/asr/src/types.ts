/**
 * ASR domain (P15 batch 4), ported from the legacy Go `asr/domain`.
 * Streaming Speech Recognition bridging: per-tenant provider settings and
 * per-user recognition mode preferences. Provider credential fields are
 * sealed at rest and never returned in cleartext by any API.
 */

export type AsrErrorCode =
  | 'asr_invalid'
  | 'asr_settings_read'
  | 'asr_settings_write'
  | 'asr_preference_read'
  | 'asr_preference_write'
  | 'asr_not_configured'
  | 'asr_upstream_unavailable'
  | 'asr_unavailable';

/** Transient transport loss, distinct from provider rejection or revoked access. */
export class AsrTransportError extends Error {}

export class AsrError extends Error {
  constructor(
    readonly code: AsrErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'AsrError';
  }
}

export const ASR_PROVIDERS = ['xfyun_rtasr', 'aliyun_dashscope', 'openai_compatible'] as const;
export type AsrProvider = (typeof ASR_PROVIDERS)[number];

/** Legacy ValidProvider. */
export function validAsrProvider(provider: string): provider is AsrProvider {
  return (ASR_PROVIDERS as readonly string[]).includes(provider.trim());
}

/** Legacy user recognition modes; DefaultMode is browser. */
export const ASR_MODES = ['browser', 'stream'] as const;
export type AsrMode = (typeof ASR_MODES)[number];
export const ASR_DEFAULT_MODE: AsrMode = 'browser';

export function validAsrMode(mode: string): mode is AsrMode {
  return (ASR_MODES as readonly string[]).includes(mode);
}

/** Legacy SensitiveFields: credential config keys (sealed + masked). */
export const ASR_SENSITIVE_FIELDS = ['apiKey'] as const;

export function isAsrSensitiveField(key: string): boolean {
  return (ASR_SENSITIVE_FIELDS as readonly string[]).includes(key);
}

/** Legacy RequiredFields. */
export function asrRequiredFields(provider: AsrProvider): readonly string[] {
  switch (provider) {
    case 'xfyun_rtasr':
      return ['appId', 'apiKey'];
    case 'aliyun_dashscope':
      return ['apiKey'];
    case 'openai_compatible':
      return ['baseUrl', 'apiKey'];
  }
}

/** Legacy AllowedFields. */
export function asrAllowedFields(provider: AsrProvider): readonly string[] {
  switch (provider) {
    case 'xfyun_rtasr':
      return ['appId', 'apiKey'];
    case 'aliyun_dashscope':
      return ['apiKey'];
    case 'openai_compatible':
      return ['baseUrl', 'apiKey', 'model', 'language'];
  }
}

/** Legacy ConfigError. */
export class AsrConfigError extends Error {
  constructor(
    readonly provider: AsrProvider,
    readonly field: string,
    readonly reason: string
  ) {
    super(`asr: provider ${provider} field ${field}: ${reason}`);
    this.name = 'AsrConfigError';
  }
}

/** Legacy ValidateProviderConfig: required non-empty + no unknown fields. */
export function validateAsrProviderConfig(
  provider: AsrProvider,
  config: Readonly<Record<string, string>>
): void {
  for (const field of asrRequiredFields(provider)) {
    if ((config[field] ?? '').trim() === '')
      throw new AsrConfigError(provider, field, 'required field is empty');
  }
  const allowed = asrAllowedFields(provider);
  for (const field of Object.keys(config)) {
    if (!allowed.includes(field))
      throw new AsrConfigError(provider, field, 'unknown field for provider');
  }
}

/** Legacy Settings: the decrypted per-tenant streaming ASR configuration. */
export interface AsrSettings {
  readonly tenantId: string;
  readonly enabled: boolean;
  readonly provider: AsrProvider | '';
  readonly config: Record<string, string>;
  readonly updatedAt: Date | null;
}

/** Legacy Settings.Configured. */
export function asrSettingsConfigured(settings: AsrSettings): boolean {
  if (!settings.enabled || !validAsrProvider(settings.provider)) return false;
  try {
    validateAsrProviderConfig(settings.provider, settings.config);
    return true;
  } catch {
    return false;
  }
}

/**
 * Legacy UserPreference: a user's recognition mode plus an optional
 * self-managed provider configuration that takes precedence over the tenant
 * settings when complete.
 */
export interface AsrUserPreference {
  readonly tenantId: string;
  readonly userId: string;
  readonly mode: AsrMode;
  readonly provider: AsrProvider | '';
  readonly config: Record<string, string>;
}

/**
 * Legacy UserPreference.UserConfigured: personal configurations are NOT gated
 * by the tenant enabled flag — a user who seals their own credentials has
 * explicitly opted in.
 */
export function asrUserConfigured(preference: AsrUserPreference): boolean {
  if (!validAsrProvider(preference.provider)) return false;
  try {
    validateAsrProviderConfig(preference.provider, preference.config);
    return true;
  } catch {
    return false;
  }
}

/**
 * Legacy MaskedValue: the sanitized representation of a sensitive field.
 * Clients only learn whether it is set and (when it is) its last four
 * characters. Wire casing follows the frontend contract
 * (src/client/shared/api/asrStream.ts AsrSecretMask): lowercase `configured`,
 * optional `last4` present only when configured.
 */
export interface AsrMaskedValue {
  readonly configured: boolean;
  readonly last4?: string;
}

/** Legacy MaskValue. */
export function maskAsrValue(value: string): AsrMaskedValue {
  const trimmed = value.trim();
  if (trimmed === '') return { configured: false };
  return { configured: true, last4: trimmed.length > 4 ? trimmed.slice(-4) : trimmed };
}

/** Legacy MaskConfig: sensitive fields become masked objects, others pass through. */
export function maskAsrConfig(
  config: Readonly<Record<string, string>>
): Record<string, string | AsrMaskedValue> {
  const masked: Record<string, string | AsrMaskedValue> = {};
  for (const [key, value] of Object.entries(config)) {
    masked[key] = isAsrSensitiveField(key) ? maskAsrValue(value) : value;
  }
  return masked;
}

/** Legacy EventKind. */
export type AsrEventKind = 'partial' | 'final' | 'error' | 'ended' | 'usage';

/**
 * Legacy Event: one normalized upstream ASR event. `cause` carries the
 * private error of error events; transports must not stringify it downstream.
 */
export interface AsrEvent {
  readonly kind: AsrEventKind;
  readonly text?: string;
  readonly cause?: unknown;
  /** Provider-reported cumulative billable audio seconds, never a client estimate. */
  readonly audioSeconds?: number;
}

/**
 * Legacy StreamClient: the provider-neutral contract used by the relay.
 * Audio is PCM16LE/16kHz/mono. Single-connection; not safe for concurrent
 * sendAudio/finish. Events must be drained until the iterator ends (after
 * ended/error or close).
 */
export interface AsrStreamClient {
  readonly upstreamRequestId?: string;
  sendAudio(pcm: Uint8Array): Promise<void>;
  finish(): Promise<void>;
  events(): AsyncIterable<AsrEvent>;
  close(): Promise<void>;
}
