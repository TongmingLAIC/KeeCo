import {
  modelApiKeyHeaders,
  modelRequestUsageProtocols
} from '@keeco/contracts/model-service-interfaces';
import {
  connectionModelService,
  modelServiceBinding
} from '@keeco/contracts/omniroute/model-service-setup';
import type { UsageLookup, UsageLookupResult } from '@keeco/usage';
import type { ModelCatalogStore } from './catalog/port.js';
import type { ProviderCredentialResolver } from './credentials.js';

import { readResponseLimited } from '@keeco/model-adapters/providers/http';
import { canReconcileRequestUsage } from './catalog/provider-interfaces.js';
import { syncModelServicePolicy } from './model-service-policy.js';
import { createModelProviderFetch } from './provider-transport.js';

export function createProviderUsageLookup(
  store: ModelCatalogStore,
  credentials: ProviderCredentialResolver,
  fetchImpl: typeof fetch = createModelProviderFetch({ allowPrivate: false })
): UsageLookup {
  return async ({ context, upstreamRequestId }) => {
    const manual = (code: string): UsageLookupResult => ({ status: 'manual', code });
    const pending = (code: string): UsageLookupResult => ({ status: 'pending', code });
    if (!context.event.providerId || !/^[\x21-\x7e]{1,256}$/.test(upstreamRequestId))
      return manual('usage_lookup_identity_invalid');
    await syncModelServicePolicy(store, context.providerTenantId, true);
    const provider = await store.getProvider(context.providerTenantId, context.event.providerId);
    if (!provider || provider.ownerUserId !== null || provider.status !== 'active')
      return manual('usage_lookup_provider_unavailable');
    // Only a lookup the connection's registration declares, on its own origin, receives its key.
    const registered = connectionModelService(provider);
    const lookup = registered?.service.requestUsage;
    if (
      !lookup ||
      modelServiceBinding(provider)?.state !== 'registered' ||
      !canReconcileRequestUsage(provider, registered)
    )
      return manual('usage_lookup_unsupported');
    const codec = modelRequestUsageProtocols[lookup.protocol];
    const url = new URL(lookup.baseUrl + codec.path);
    url.searchParams.set('requestId', upstreamRequestId);
    url.searchParams.set('size', '2');
    let payload: {
      status?: number;
      result?: { content?: Record<string, unknown>[] };
    };
    try {
      const response = await fetchImpl(url, {
        method: codec.method,
        headers: modelApiKeyHeaders(codec.authentication, credentials.resolve(provider)),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) {
        await response.body?.cancel();
        return response.status === 401 || response.status === 403
          ? manual('usage_lookup_permission_denied')
          : pending('usage_lookup_http_error');
      }
      const bytes = await readResponseLimited(response, 256 * 1024);
      if (!bytes.length) return pending('usage_lookup_empty_response');
      payload = JSON.parse(Buffer.from(bytes).toString('utf8'));
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'provider_response_too_large')
        return manual('usage_lookup_response_too_large');
      return pending(
        error instanceof SyntaxError ? 'usage_lookup_invalid_response' : 'usage_lookup_http_error'
      );
    }
    if (payload?.status !== 0 || !Array.isArray(payload.result?.content))
      return pending('usage_lookup_invalid_response');
    const rows = payload.result.content;
    if (!rows.length) return pending('usage_lookup_not_found');
    if (rows.length !== 1) return manual('usage_lookup_ambiguous');
    const row = rows[0]!;
    if (row?.requestId !== upstreamRequestId || row.model !== context.upstreamModel)
      return manual('usage_lookup_identity_conflict');
    if (typeof row.finishTime !== 'string' || !Number.isFinite(Date.parse(row.finishTime)))
      return pending('usage_lookup_incomplete');
    const fields = [
      'inputTokens',
      'outputTokens',
      'inputCachedTokens',
      'inputExplicitCachedTokens',
      'cacheCreationTokens',
      'outputReasoningTokens',
      'outputImageTokens'
    ] as const;
    for (const field of fields)
      if (typeof row[field] !== 'number' || !Number.isSafeInteger(row[field]) || row[field] < 0)
        return manual('usage_lookup_invalid_tokens');
    if (typeof row.costInCny !== 'number' || !Number.isFinite(row.costInCny) || row.costInCny < 0)
      return manual('usage_lookup_invalid_amount');
    const promptTokens = row.inputTokens as number;
    const completionTokens = row.outputTokens as number;
    const cached = row.inputCachedTokens as number;
    const explicit = row.inputExplicitCachedTokens as number;
    const creation = row.cacheCreationTokens as number;
    const totalTokens = promptTokens + completionTokens;
    if (
      !Number.isSafeInteger(totalTokens) ||
      cached + explicit + creation > promptTokens ||
      (row.outputReasoningTokens as number) + (row.outputImageTokens as number) > completionTokens
    )
      return manual('usage_lookup_invalid_tokens');
    if (cached > 0 && explicit > 0) return manual('usage_lookup_cache_semantics_ambiguous');
    if ((row.costInCny === 0) !== (totalTokens === 0))
      return manual('usage_lookup_amount_requires_review');
    return {
      status: 'confirmed',
      evidence: 'supplier_request_confirmed',
      usage: {
        promptTokens,
        completionTokens,
        totalTokens,
        cacheReadTokens: cached + explicit,
        implicitCacheHitTokens: cached,
        explicitCacheReadTokens: explicit,
        cacheWriteTokens: creation,
        reasoningTokens: row.outputReasoningTokens as number,
        outputImageTokens: row.outputImageTokens as number
      }
    };
  };
}
