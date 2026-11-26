import { expect, it } from 'vitest';
import type { NativeModelRequest } from '@keeco/agent-protocol';
import { InMemoryModelCatalogStore } from '../packages/model-gateway/src/catalog/memory.js';
import type { PersonalProviderBinding } from '../packages/model-gateway/src/native-binding.js';
import { observedOutputLimit } from '../packages/model-gateway/src/output-limits.js';

it('refreshes an existing limit at capacity without evicting an unrelated route', async () => {
  const store = new InMemoryModelCatalogStore();
  const principal = { tenantId: 'tenant', userId: 'owner' };
  const created = await store.createProvider({
    id: 'provider',
    tenantId: principal.tenantId,
    ownerUserId: principal.userId,
    providerKey: 'test-provider',
    name: 'Test provider',
    baseUrl: 'https://provider.invalid',
    credentialRef: '',
    rpmLimit: null,
    tpmLimit: null,
    spendLimitMicros: null,
    status: 'active'
  });
  if (created.outcome !== 'created') throw new Error('Expected a new provider');
  const limitFor = (number: number) => {
    const modelId = `model-${number}`;
    const binding: PersonalProviderBinding = {
      kind: 'personal-provider',
      provider: created.provider,
      model: {
        id: null,
        tenantId: principal.tenantId,
        modelId,
        contextLength: null,
        maxOutputTokens: null,
        pricing: null,
        protocolCapabilities: null
      },
      route: { id: null, protocol: 'anthropic.messages', upstreamModelId: modelId }
    };
    return observedOutputLimit(store, binding, principal);
  };
  const request: NativeModelRequest = {
    protocol: 'anthropic.messages',
    body: { max_tokens: 100 }
  };

  for (let index = 0; index < 1024; index++) limitFor(index).remember(50);
  limitFor(500).remember(40);
  expect(limitFor(0).apply(request).body).toEqual({ max_tokens: 50 });
  expect(limitFor(500).apply(request).body).toEqual({ max_tokens: 40 });
  limitFor(1024).remember(30);
  expect(limitFor(0).apply(request)).toBe(request);
});
