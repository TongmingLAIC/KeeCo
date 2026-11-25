/**
 * Gateway-backed host speech: resolves an `openai.audio.speech` route from the
 * personal model catalog and synthesizes one utterance per request.
 *
 * Any OpenAI-compatible `/audio/speech` provider works (DashScope
 * compatible-mode qwen3-tts, OpenAI itself, …). Credentials stay inside this
 * trusted boundary; the host speech port never sees them.
 */
import {
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  resolveAuthorizedModel,
  type ModelCatalogStore,
  type ModelPrincipal
} from '@keeco/model-gateway';

/** Same normalization the runtime audio adapter uses for provider bases. */
function versionedBase(baseUrl: string, fallback = '/v1'): string {
  const trimmed = baseUrl.replace(/\/+$/, '');
  return /\/v\d+[a-z]*$/i.test(trimmed) ? trimmed : `${trimmed}${fallback}`;
}

export interface GatewayTtsOptions {
  store: ModelCatalogStore;
  credentials: ProviderCredentialResolver;
  principal: ModelPrincipal;
}

export interface GatewayTtsVoice {
  modelId: string;
  voice: string;
  synthesize(input: {
    text: string;
    model: string;
    voice: string;
    signal: AbortSignal;
  }): Promise<Uint8Array>;
}

/** Resolves the first authorized `openai.audio.speech` route for a model id. */
export async function resolveGatewayTts(
  options: GatewayTtsOptions,
  modelId: string
): Promise<{ binding: Awaited<ReturnType<typeof resolveAuthorizedModel>> } | null> {
  const policy = new PersonalLocalModelAccessPolicy(options.store, async (actor) => [actor]);
  try {
    const binding = await resolveAuthorizedModel(
      options.store,
      policy,
      options.principal,
      modelId,
      'openai.audio.speech'
    );
    return { binding };
  } catch {
    return null;
  }
}

/** Builds the one-shot synthesizer for a resolved binding. */
export function gatewayTtsSynthesize(
  options: GatewayTtsOptions,
  binding: Awaited<ReturnType<typeof resolveAuthorizedModel>>
): GatewayTtsVoice['synthesize'] {
  return async ({ text, model, voice, signal }) => {
    const [provider, route] = await Promise.all([
      options.store.getProvider(binding.model.tenantId, binding.provider.id),
      options.store.getRoute(binding.model.tenantId, binding.route.id)
    ]);
    if (!provider || provider.status !== 'active' || provider.baseUrl !== binding.provider.baseUrl)
      throw new Error('app_host_speech_route_changed');
    if (!route || route.protocol !== 'openai.audio.speech')
      throw new Error('app_host_speech_route_changed');
    const apiKey = options.credentials.resolve(provider);
    const url = new URL(`${versionedBase(provider.baseUrl)}/audio/speech`);
    if (url.protocol !== 'https:') throw new Error('app_host_speech_endpoint_invalid');
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model,
        input: text,
        voice,
        response_format: 'mp3'
      }),
      signal
    }).catch((cause: unknown) => {
      throw new Error('app_host_speech_upstream_unavailable', { cause });
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`app_host_speech_upstream_${response.status}`);
    }
    const audio = new Uint8Array(await response.arrayBuffer());
    return audio;
  };
}
