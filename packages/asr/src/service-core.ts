import {
  AsrError,
  type AsrMaskedValue,
  type AsrProvider,
  type AsrSettings,
  type AsrStreamClient,
  type AsrUserPreference,
  asrAllowedFields,
  asrSettingsConfigured,
  asrUserConfigured,
  isAsrSensitiveField,
  maskAsrConfig,
  validAsrMode,
  validAsrProvider,
  validateAsrProviderConfig
} from './types.js';
import type { AsrStore } from './store.js';

/**
 * ASR use cases, ported from the legacy Go `asr/service`:
 * tenant settings management with credential sealing, user preference
 * management, and stream client resolution. Error codes and Chinese messages
 * are byte-identical to the legacy apperr values.
 */

/** Legacy service.ClientFactory; injected for tests. */
export type AsrClientFactory = (settings: AsrSettings) => Promise<AsrStreamClient>;

/** Legacy service.SettingsView: sanitized management view of tenant settings. */
export interface AsrSettingsView {
  readonly enabled: boolean;
  readonly provider: string;
  readonly providerConfig: Record<string, string | AsrMaskedValue>;
  readonly configured: boolean;
}

/** Legacy service.UpdateSettingsInput. */
export interface UpdateAsrSettingsInput {
  readonly enabled: boolean;
  readonly provider: string;
  readonly providerConfig: Readonly<Record<string, string>>;
}

/** Legacy service.PreferenceView: sanitized self-service view. */
export interface AsrPreferenceView {
  readonly mode: string;
  readonly provider: string;
  readonly providerConfig: Record<string, string | AsrMaskedValue>;
  readonly configured: boolean;
}

/**
 * Legacy service.UpdatePreferenceInput. `provider` uses pointer semantics:
 * `undefined` keeps the stored personal provider configuration untouched;
 * an empty string clears it.
 */
export interface UpdateAsrPreferenceInput {
  readonly mode: string;
  readonly provider?: string;
  readonly providerConfig?: Readonly<Record<string, string>>;
}

function invalid(message: string): AsrError {
  return new AsrError('asr_invalid', message);
}

function assertOpenAiCompatibleBaseUrl(baseUrl: string): void {
  const target = URL.parse(baseUrl);
  if (!target || !['ws:', 'wss:'].includes(target.protocol) || target.username || target.password) {
    throw invalid('服务地址须使用 ws:// 或 wss:// 且不能包含用户名或密码。');
  }
}

export class AsrService {
  private dial: AsrClientFactory;

  constructor(
    private readonly store: AsrStore,
    dial: AsrClientFactory
  ) {
    this.dial = dial;
  }

  /** Legacy SetClientFactory (tests only). */
  setClientFactory(factory: AsrClientFactory): void {
    this.dial = factory;
  }

  /** Legacy GetSettingsView. */
  async getSettingsView(tenantId: string): Promise<AsrSettingsView> {
    let settings: AsrSettings;
    try {
      settings = await this.store.getSettings(tenantId);
    } catch (cause) {
      throw new AsrError('asr_settings_read', '无法读取语音识别配置。', { cause });
    }
    return {
      enabled: settings.enabled,
      provider: settings.provider,
      providerConfig: maskAsrConfig(settings.config),
      configured: asrSettingsConfigured(settings)
    };
  }

  /**
   * Legacy UpdateSettings: sensitive fields that are absent or empty keep
   * their previously stored values so a redacted management UI can round-trip
   * the form without resealing credentials.
   */
  async updateSettings(tenantId: string, input: UpdateAsrSettingsInput): Promise<AsrSettingsView> {
    const provider = input.provider.trim();
    if (!validAsrProvider(provider)) {
      throw invalid('不支持的语音识别供应商。');
    }
    let current: AsrSettings;
    try {
      current = await this.store.getSettings(tenantId);
    } catch (cause) {
      throw new AsrError('asr_settings_read', '无法读取语音识别配置。', { cause });
    }
    const allowed = asrAllowedFields(provider);
    if (
      Object.entries(input.providerConfig).some(
        ([name, value]) => !allowed.includes(name) || typeof value !== 'string'
      )
    ) {
      throw invalid('供应商配置缺少必填字段或包含未知字段。');
    }
    const merged: Record<string, string> = {};
    for (const field of allowed) {
      let value =
        input.providerConfig[field] ??
        (current.provider === provider ? current.config[field] : '') ??
        '';
      if (current.provider === provider && isAsrSensitiveField(field) && value === '') {
        value = current.config[field] ?? '';
      }
      if (value !== '') {
        merged[field] = value;
      }
    }
    try {
      validateAsrProviderConfig(provider, merged);
    } catch {
      throw invalid('供应商配置缺少必填字段或包含未知字段。');
    }
    if (provider === 'openai_compatible') {
      assertOpenAiCompatibleBaseUrl(merged.baseUrl!);
    }
    const settings: AsrSettings = {
      tenantId,
      enabled: input.enabled,
      provider,
      config: merged,
      updatedAt: null
    };
    try {
      await this.store.upsertSettings(tenantId, settings);
    } catch (cause) {
      throw new AsrError('asr_settings_write', '无法保存语音识别配置。', { cause });
    }
    return {
      enabled: settings.enabled,
      provider: settings.provider,
      providerConfig: maskAsrConfig(settings.config),
      configured: asrSettingsConfigured(settings)
    };
  }

  /** Legacy GetPreferenceView. */
  async getPreferenceView(tenantId: string, userId: string): Promise<AsrPreferenceView> {
    const preference = await this.getPreference(tenantId, userId);
    return {
      mode: preference.mode,
      provider: preference.provider,
      providerConfig: maskAsrConfig(preference.config),
      configured: asrUserConfigured(preference)
    };
  }

  /** Legacy GetPreference: the user's recognition mode (default browser). */
  async getPreference(tenantId: string, userId: string): Promise<AsrUserPreference> {
    try {
      return await this.store.getPreference(tenantId, userId);
    } catch (cause) {
      if (cause instanceof AsrError) throw cause;
      throw new AsrError('asr_preference_read', '无法读取语音识别偏好。', { cause });
    }
  }

  /**
   * Legacy UpdatePreference. When only the mode changes (provider undefined),
   * the stored configuration is preserved untouched. When a provider is
   * supplied, sensitive fields left empty keep their previously stored values
   * (only while the provider is unchanged).
   */
  async updatePreference(
    tenantId: string,
    userId: string,
    input: UpdateAsrPreferenceInput
  ): Promise<void> {
    const mode = input.mode.trim();
    if (!validAsrMode(mode)) {
      throw invalid('无效的语音识别模式。');
    }
    let current: AsrUserPreference;
    try {
      current = await this.store.getPreference(tenantId, userId);
    } catch (cause) {
      if (cause instanceof AsrError) throw cause;
      throw new AsrError('asr_preference_read', '无法读取语音识别偏好。', { cause });
    }
    let provider: AsrProvider | '' = current.provider;
    let config: Record<string, string> = { ...current.config };
    if (input.provider !== undefined) {
      const nextProvider = input.provider.trim();
      if (nextProvider !== '' && !validAsrProvider(nextProvider)) {
        throw invalid('不支持的语音识别供应商。');
      }
      const merged: Record<string, string> = {};
      const allowed = nextProvider === '' ? [] : asrAllowedFields(nextProvider as AsrProvider);
      const inputConfig = input.providerConfig ?? {};
      for (const [field, value] of Object.entries(inputConfig)) {
        if (!allowed.includes(field) || typeof value !== 'string') {
          throw invalid('供应商配置包含未知字段。');
        }
      }
      for (const field of allowed) {
        let value = inputConfig[field] ?? '';
        // An empty credential keeps the previously stored value; other empty
        // values simply drop out of the stored configuration.
        if (isAsrSensitiveField(field) && value === '' && nextProvider === current.provider) {
          value = current.config[field] ?? '';
        }
        if (value !== '') {
          merged[field] = value;
        }
      }
      if (nextProvider === 'openai_compatible' && merged.baseUrl !== undefined) {
        assertOpenAiCompatibleBaseUrl(merged.baseUrl);
      }
      provider = nextProvider as AsrProvider | '';
      config = merged;
    }
    const preference: AsrUserPreference = {
      tenantId,
      userId,
      mode,
      provider,
      config
    };
    try {
      await this.store.upsertPreference(tenantId, userId, preference);
    } catch (cause) {
      throw new AsrError('asr_preference_write', '无法保存语音识别偏好。', { cause });
    }
  }

  /**
   * Legacy OpenStream: resolve the effective configuration and open an
   * upstream client. A complete personal configuration (provider set with all
   * required fields) wins over the tenant settings and is NOT gated by the
   * tenant enabled flag; an incomplete personal configuration falls back to
   * the tenant configuration. When neither is usable the caller receives the
   * "not configured" error.
   */
  async openStream(
    tenantId: string,
    userId: string
  ): Promise<{ client: AsrStreamClient; settings: AsrSettings }> {
    let preference: AsrUserPreference;
    try {
      preference = await this.store.getPreference(tenantId, userId);
    } catch (cause) {
      if (cause instanceof AsrError) throw cause;
      throw new AsrError('asr_preference_read', '无法读取语音识别偏好。', { cause });
    }
    let settings: AsrSettings;
    try {
      settings = await this.store.getSettings(tenantId);
    } catch (cause) {
      throw new AsrError('asr_settings_read', '无法读取语音识别配置。', { cause });
    }
    if (asrUserConfigured(preference)) {
      settings = {
        tenantId,
        enabled: true,
        provider: preference.provider as AsrProvider,
        config: preference.config,
        updatedAt: null
      };
    }
    if (!asrSettingsConfigured(settings)) {
      throw new AsrError('asr_not_configured', '流式语音识别未配置');
    }
    try {
      const client = await this.dial(settings);
      return { client, settings };
    } catch (cause) {
      throw new AsrError('asr_upstream_unavailable', '语音识别上游连接失败。', { cause });
    }
  }
}
