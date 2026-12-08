import { modelRequestUsageProtocols } from '@keeco/contracts/model-service-interfaces';
import { connectionModelService } from '@keeco/contracts/omniroute/model-service-setup';
import type { UsageLookup, UsageLookupResult } from '@keeco/usage';
import type { ModelCatalogStore } from './catalog/port.js';
import type { ProviderCredentialResolver } from './credentials.js';

export function createProviderUsageLookup(
  store: ModelCatalogStore,
  credentials: ProviderCredentialResolver
): UsageLookup {
  return async ({ context, upstreamRequestId }) => {
    const manual = (code: string): UsageLookupResult => ({ status: 'manual', code });
    const pending = (code: string): UsageLookupResult => ({ status: 'pending', code });
    if (!context.event.providerId || !/^[\x21-\x7e]{1,256}$/.test(upstreamRequestId))
      return manual('usage_lookup_identity_invalid');
    const provider = await store.getProvider(context.providerTenantId, context.event.providerId);
    if (!provider || provider.ownerUserId != null)
      return manual('usage_lookup_provider_unavailable');
    // Only a lookup the connection's registration declares, on its own origin, receives its key.
    const registered = connectionModelService(provider);
    const lookup = registered?.service.requestUsage;
    if (
      !registered ||
      !lookup ||
      new URL(lookup.baseUrl).origin !== new URL(registered.endpoint.baseUrl).origin
    )
      return manual('usage_lookup_unsupported');
    const url = new URL(lookup.baseUrl + modelRequestUsageProtocols[lookup.protocol].path);
    url.searchParams.set('requestId', upstreamRequestId);
    url.searchParams.set('size', '2');
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${credentials.resolve(provider)}` },
      redirect: 'error',
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) {
      await response.body?.cancel();
      return response.status === 401 || response.status === 403
        ? manual('usage_lookup_permission_denied')
        : pending('usage_lookup_http_error');
    }
    const reader = response.body?.getReader();
    if (!reader) return pending('usage_lookup_empty_response');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 256 * 1024) {
          await reader.cancel();
          return manual('usage_lookup_response_too_large');
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      status?: number;
      result?: { content?: Record<string, unknown>[] };
    };
    if (payload.status !== 0 || !Array.isArray(payload.result?.content))
      return pending('usage_lookup_invalid_response');
    const rows = payload.result.content;
    if (!rows.length) return pending('usage_lookup_not_found');
    if (rows.length !== 1) return manual('usage_lookup_ambiguous');
    const row = rows[0]!;
    if (row.requestId !== upstreamRequestId || row.model !== context.upstreamModel)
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
