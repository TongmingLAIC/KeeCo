import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import type { AsrPreferenceView, AsrService } from './service-core.js';
import { AsrError } from './types.js';

export type AsrRouteService = Pick<
  AsrService,
  'getPreferenceView' | 'updatePreference' | 'getSettingsView' | 'updateSettings' | 'openStream'
>;

export interface AsrPreferenceRouteContext {
  /** The caller the host authenticated; the preference is the caller's own. */
  readonly tenantId: string;
  readonly userId: string;
  readonly service: Pick<AsrRouteService, 'getPreferenceView' | 'updatePreference'>;
  /** The speech services this host can run, when it cannot run every one the service stores. */
  readonly host?: {
    readonly availableProviders: readonly string[];
    readonly availableModes: readonly string[];
    /** Throws the AsrError for a preference this host cannot run. */
    admit(input: {
      mode: string;
      provider?: string;
      providerConfig?: Record<string, string>;
    }): void;
  };
}

const ASR_ERROR_STATUS: Record<string, number> = {
  asr_invalid: 400,
  asr_request_invalid: 400,
  asr_settings_read: 500,
  asr_settings_write: 500,
  asr_preference_read: 500,
  asr_preference_write: 500,
  asr_not_configured: 503,
  asr_upstream_unavailable: 503,
  asr_unavailable: 503
};

/** The refusal every host answers for a speech failure; provider detail never crosses. */
export function asrRefusal(error: unknown): RouteError {
  return error instanceof AsrError
    ? new RouteError(ASR_ERROR_STATUS[error.code] ?? 500, error.code, error.message)
    : new RouteError(503, 'asr_unavailable', '语音识别服务不可用。');
}

function wire(ctx: AsrPreferenceRouteContext, view: AsrPreferenceView) {
  const { host } = ctx;
  return {
    mode: host && !host.availableModes.includes(view.mode) ? host.availableModes[0] : view.mode,
    provider: view.provider,
    providerConfig: view.providerConfig,
    configured: view.configured,
    ...(host
      ? { availableProviders: host.availableProviders, availableModes: host.availableModes }
      : {})
  };
}

function preferenceBody(value: unknown) {
  const invalid = () => new RouteError(400, 'asr_request_invalid', '语音配置格式无效。');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const { mode, provider, providerConfig } = value as Record<string, unknown>;
  if (typeof mode !== 'string' || (provider !== undefined && typeof provider !== 'string'))
    throw invalid();
  if (
    providerConfig !== undefined &&
    (providerConfig === null ||
      typeof providerConfig !== 'object' ||
      Array.isArray(providerConfig) ||
      !Object.values(providerConfig).every((entry) => typeof entry === 'string'))
  )
    throw invalid();
  // An absent provider or configuration keeps what is stored.
  return {
    mode,
    ...(provider !== undefined ? { provider } : {}),
    ...(providerConfig !== undefined
      ? { providerConfig: providerConfig as Record<string, string> }
      : {})
  };
}

export const asrPreferenceRoute = {
  method: 'GET',
  path: '/api/self/v1/asr-preference',
  operation: 'speech.preference.get' as const,
  handler: async (ctx) => wire(ctx, await ctx.service.getPreferenceView(ctx.tenantId, ctx.userId))
} satisfies HostRoute<AsrPreferenceRouteContext>;

export const updateAsrPreferenceRoute = {
  method: 'POST',
  path: '/api/self/v1/asr-preference/update',
  operation: 'speech.preference.save' as const,
  async handler(ctx, { body }) {
    const input = preferenceBody(body);
    ctx.host?.admit(input);
    await ctx.service.updatePreference(ctx.tenantId, ctx.userId, input);
    return wire(ctx, await ctx.service.getPreferenceView(ctx.tenantId, ctx.userId));
  }
} satisfies HostRoute<AsrPreferenceRouteContext>;

export const asrPreferenceRoutes = [asrPreferenceRoute, updateAsrPreferenceRoute];
