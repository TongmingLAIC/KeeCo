import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  createProviderUsageLookup,
  type ModelCatalogStore,
  type ProviderCredentialResolver
} from '@keeco/model-gateway';
import type { UsageLookupRequest } from '@keeco/usage';

const request: UsageLookupRequest = {
  upstreamRequestId: 'exact-supplier-request',
  context: {
    providerTenantId: newEntityId(),
    upstreamModel: 'synthetic',
    event: {
      id: newEntityId(),
      tenantId: newEntityId(),
      requestId: newEntityId(),
      providerId: newEntityId(),
      modelId: 'synthetic',
      protocol: 'openai.chat'
    }
  }
};
const record = {
  requestId: request.upstreamRequestId,
  model: 'synthetic',
  finishTime: '2026-10-19T00:00:00Z',
  inputTokens: 10,
  outputTokens: 2,
  inputCachedTokens: 3,
  inputExplicitCachedTokens: 0,
  cacheCreationTokens: 0,
  outputReasoningTokens: 0,
  outputImageTokens: 0,
  costInCny: 0.1
};
function setup(rows: unknown[], baseUrl = 'https://www.sophnet.com/api/open-apis/v1') {
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify({ status: 0, result: { content: rows } })));
  const getProvider = vi.fn().mockResolvedValue({
    baseUrl,
    ownerUserId: null,
    status: 'active',
    tenantId: request.context.providerTenantId
  });
  const credentials = { resolve: vi.fn().mockReturnValue('synthetic-test-secret') };
  const lookup = createProviderUsageLookup(
    {
      getProvider,
      getSecurityPolicy: async () => ({ disabledModelServices: [] })
    } as unknown as ModelCatalogStore,
    credentials as unknown as ProviderCredentialResolver,
    fetchMock
  );
  return { fetchMock, getProvider, credentials, lookup };
}

describe('supplier reconciliation is exact, bounded and fail-closed', () => {
  it('uses trusted provider credentials and exact request ID, not fuzzy time matching', async () => {
    const fixture = setup([record]);
    expect(await fixture.lookup(request)).toMatchObject({
      status: 'confirmed',
      usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12, implicitCacheHitTokens: 3 }
    });
    expect(fixture.getProvider).toHaveBeenCalledWith(
      request.context.providerTenantId,
      request.context.event.providerId
    );
    const [url, options] = fixture.fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://www.sophnet.com/api/open-apis/usages/detail?requestId=exact-supplier-request&size=2'
    );
    expect(options).toMatchObject({
      redirect: 'error',
      headers: { authorization: 'Bearer synthetic-test-secret' }
    });
  });
  it('treats a missing supplier record as unknown, never free', async () => {
    expect(await setup([]).lookup(request)).toEqual({
      status: 'pending',
      code: 'usage_lookup_not_found'
    });
  });
  it.each([
    [{ ...record, requestId: 'other' }, 'usage_lookup_identity_conflict'],
    [{ ...record, model: 'other' }, 'usage_lookup_identity_conflict'],
    [{ ...record, inputTokens: -1 }, 'usage_lookup_invalid_tokens'],
    [{ ...record, inputTokens: null }, 'usage_lookup_invalid_tokens'],
    [{ ...record, costInCny: 0 }, 'usage_lookup_amount_requires_review'],
    [{ ...record, inputExplicitCachedTokens: 2 }, 'usage_lookup_cache_semantics_ambiguous']
  ])('rejects unsafe supplier evidence %#', async (row, code) => {
    expect(await setup([row]).lookup(request)).toEqual({ status: 'manual', code });
  });
  it('accepts affirmative zero-consumption evidence', async () => {
    expect(
      await setup([
        { ...record, inputTokens: 0, outputTokens: 0, inputCachedTokens: 0, costInCny: 0 }
      ]).lookup(request)
    ).toMatchObject({ status: 'confirmed', usage: { totalTokens: 0 } });
  });
  it('does not send credentials to unsupported hosts', async () => {
    const fixture = setup([record], 'https://www.sophnet.com.attacker.invalid/api/open-apis/v1');
    expect(await fixture.lookup(request)).toEqual({
      status: 'manual',
      code: 'usage_lookup_unsupported'
    });
    expect(fixture.fetchMock).not.toHaveBeenCalled();
    expect(fixture.credentials.resolve).not.toHaveBeenCalled();
  });
  it('does not forward an inference key across origins', async () => {
    const fixture = setup([record], 'https://api.sophnet.com/v1');
    expect(await fixture.lookup(request)).toMatchObject({
      status: 'manual',
      code: 'usage_lookup_unsupported'
    });
    expect(fixture.fetchMock).not.toHaveBeenCalled();
    expect(fixture.credentials.resolve).not.toHaveBeenCalled();
  });
  it('surfaces missing administrator permission without exposing the response body', async () => {
    const fixture = setup([]);
    fixture.fetchMock.mockResolvedValue(
      new Response('sensitive supplier diagnostic', { status: 403 })
    );
    expect(await fixture.lookup(request)).toEqual({
      status: 'manual',
      code: 'usage_lookup_permission_denied'
    });
  });
});
