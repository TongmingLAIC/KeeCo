import { expect, it, vi } from 'vitest';
import type { NativeModelRequest } from '@keeco/agent-protocol';
import { InMemoryModelCatalogStore } from '../packages/model-gateway/src/catalog/memory.js';
import type { PersonalProviderBinding } from '../packages/model-gateway/src/native-binding.js';
import { observedOutputLimit } from '../packages/model-gateway/src/output-limits.js';
import { deferred } from './helpers/resource-deferred.js';

async function fixture() {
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
  const bindingFor = (number: number): PersonalProviderBinding => {
    const modelId = `model-${number}`;
    return {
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
  };
  return { store, bindingFor, principal };
}

it('refreshes an existing limit at capacity without evicting an unrelated route', async () => {
  const { store, bindingFor, principal } = await fixture();
  const limitFor = (number: number) => observedOutputLimit(store, bindingFor(number), principal);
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

it('isolates metadata across catalogs, callers, endpoints and model revisions', async () => {
  const { store, bindingFor, principal } = await fixture();
  const binding = bindingFor(0);
  const { provider, route } = binding;
  const read = (target = binding, actor = principal, catalog = store) =>
    observedOutputLimit(catalog, target, actor).defaultCapacity(async () => 123);
  const original = observedOutputLimit(store, binding, principal);
  await original.defaultCapacity(async () => 50);
  expect(await read()).toBe(50);
  expect(await read(binding, principal, new InMemoryModelCatalogStore())).toBe(123);
  expect(await read(binding, { ...principal, tenantId: 'other' })).toBe(123);
  expect(await read(binding, { ...principal, userId: 'other' })).toBe(123);
  expect(await read(bindingFor(1))).toBe(123);
  expect(await read({ ...binding, route: { ...route, protocol: 'openai.chat' } })).toBe(123);
  for (const change of [
    { id: 're-registered' },
    { updatedAt: new Date(provider.updatedAt.getTime() + 1) },
    { baseUrl: 'https://other.invalid' },
    { credentialRef: 'rotated-envelope' }
  ]) {
    expect(await read({ ...binding, provider: { ...provider, ...change } })).toBe(123);
    expect(await original.defaultCapacity(async () => 50)).toBe(50);
  }
});

it('expires metadata without extending its lifetime on hits or overwriting a newer correction', async () => {
  const { store, bindingFor, principal } = await fixture();
  const limit = observedOutputLimit(store, bindingFor(0), principal);
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    await limit.defaultCapacity(async () => 8192);
    now.mockReturnValue(299_999);
    expect(await limit.defaultCapacity(async () => 100)).toBe(8192);
    now.mockReturnValue(300_000);
    const lookup = deferred<number>();
    const pending = limit.defaultCapacity(() => lookup.promise);
    limit.remember(4096);
    lookup.resolve(8192);
    expect(await pending).toBe(4096);
    expect(await limit.defaultCapacity(async () => 100)).toBe(4096);
    now.mockReturnValue(600_000);
    expect(await limit.defaultCapacity(async () => 100)).toBe(100);
  } finally {
    now.mockRestore();
  }
});
