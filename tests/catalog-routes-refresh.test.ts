import { deferred } from './helpers/resource-deferred.js';
import { expect, it } from 'vitest';
import { HarnessBootstrap, boundCatalogRouteRegistration } from '@keeco/execution-plane';
import type { ProviderRecord } from '@keeco/model-gateway';
import type { ModelClient } from '@keeco/agent-runtime';
import type { LlmRuntime } from '@keeco/harness/runtime/models';
import { createUserMessage } from '@keeco/harness/runtime/types';
import { fixtureResolver } from './fixtures/dsh-run-path/helpers.js';

it('atomically refreshes overlapping catalog providers, preserves in-flight calls, and rolls back an invalid update', async () => {
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'catalog-test' });
  const generation = await bootstrap.mount({
    role: 'api',
    ownerId: 'catalog-test',
    publicationId: 'catalog-test',
    entries: [],
    moduleResolver: fixtureResolver(new Map())
  });
  const llm = generation.internalContext().get('llm') as LlmRuntime;
  let release!: () => void;
  let admitted!: () => void;
  const entered = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const client = (text: string, wait = false): ModelClient => ({
    id: text,
    async generate() {
      if (wait) {
        admitted();
        await gate;
      }
      return { content: text, toolCalls: [] };
    }
  });
  const read = async (provider: string) => {
    const chunks = [];
    for await (const chunk of llm.stream({
      provider,
      model: 'test',
      messages: [
        createUserMessage({ content: [{ type: 'text', text: 'test' }], source: { kind: 'user' } })
      ]
    }))
      chunks.push(chunk);
    return JSON.stringify(chunks);
  };
  try {
    bootstrap.updateCatalogRoutes({
      routes: { 'catalog:chat': { name: 'Chat' } },
      clientFor: () => client('old-stream', true)
    });
    const pending = read('catalog:chat');
    await entered;
    bootstrap.updateCatalogRoutes({
      routes: { 'catalog:chat': { name: 'Chat updated' }, 'catalog:speech': { name: 'Speech' } },
      clientFor: () => client('new-stream')
    });
    expect(await read('catalog:chat')).toContain('new-stream');
    release();
    expect(await pending).toContain('old-stream');
    expect(() =>
      bootstrap.updateCatalogRoutes({
        routes: { 'catalog:chat': { name: '' } },
        clientFor: () => client('invalid')
      })
    ).toThrow();
    expect(await read('catalog:chat')).toContain('new-stream');
    bootstrap.updateCatalogRoutes({ routes: {}, clientFor: () => client('empty') });
    expect(llm.listProviders().filter((provider) => provider.id.startsWith('catalog:'))).toEqual(
      []
    );
    bootstrap.updateCatalogRoutes({
      routes: { 'catalog:chat': { name: 'Restored' } },
      clientFor: () => client('restored')
    });
    expect(await read('catalog:chat')).toContain('restored');
  } finally {
    release?.();
    await bootstrap.close();
  }
});

it('addresses private catalog routes without discovery, alternate adapters, or unbound inference', async () => {
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'bound-routes' });
  const id = 'catalog:private-provider';
  let calls = 0;
  const client: ModelClient = {
    id: 'refuse-unbound',
    async generate() {
      calls++;
      throw new Error('unexpected model invocation');
    }
  };
  // Directory metadata is deliberately restricted to shared providers; dispatch never uses the display row.
  const registration = boundCatalogRouteRegistration(
    [
      {
        id: 'private-provider',
        name: 'Private label',
        ownerUserId: 'another-owner'
      } as ProviderRecord
    ],
    client,
    async () => null
  );
  bootstrap.updateCatalogRoutes(registration);
  try {
    const generation = await bootstrap.mount({
      role: 'api',
      ownerId: 'bound-routes',
      publicationId: 'bound-routes',
      entries: [],
      moduleResolver: fixtureResolver(new Map())
    });
    const llm = generation.internalContext().llm;
    expect(llm.listProviders()).toEqual([]);
    const prepared = await llm.prepareCall({ provider: id, model: 'private-model' });
    expect(prepared.config.provider).toBe(id);
    expect(() => llm.registerAdapter([id], llm.registration(id).adapter)).toThrow(
      /already registered/
    );
    const chunks = [];
    for await (const chunk of prepared.stream({
      provider: id,
      model: 'private-model',
      messages: [
        createUserMessage({
          content: [{ type: 'text', text: 'unbound input' }],
          source: { kind: 'user' }
        })
      ]
    })) {
      chunks.push(chunk);
    }
    expect(JSON.stringify(chunks)).toContain('native_model_dispatch_input_required');
    expect(calls).toBe(0);
    expect(llm.listProviders()).toEqual([]);
    bootstrap.updateCatalogRoutes({
      routes: { 'catalog:shared': { name: 'Shared' } },
      clientFor: () => client
    });
    expect(() => llm.registration(id)).toThrow(/no adapter registered/);
    expect(llm.listProviders()).toEqual([{ id: 'catalog:shared', name: 'Shared' }]);
    bootstrap.updateCatalogRoutes(registration);
    expect(llm.registration(id).provider).toEqual({ id, name: id });
    expect(llm.listProviders()).toEqual([]);
    bootstrap.updateCatalogRoutes({ routes: {}, clientFor: () => client });
    expect(() => llm.registration(id)).toThrow(/no adapter registered/);
  } finally {
    await bootstrap.close();
  }
});

it('retains declarations between generations and isolates routes and admission by slot', async () => {
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'route-lifetime' });
  const mount = (installationId?: string) =>
    bootstrap.mount({
      role: 'api',
      ownerId: 'route-lifetime',
      publicationId: 'same-publication',
      entries: [],
      moduleResolver: fixtureResolver(new Map()),
      ...(installationId ? { installationId } : {})
    });
  const routes = (name: string) => ({
    routes: { [name]: { name } },
    clientFor: (): never => {
      throw new Error('registration must not dispatch a model');
    }
  });
  const providers = (generation: Awaited<ReturnType<typeof mount>>) =>
    generation
      .internalContext()
      .llm.listProviders()
      .map((provider) => provider.id);
  try {
    bootstrap.registerGovernedRoutes(routes('static'));
    bootstrap.updateCatalogRoutes(routes('old'));
    const first = await mount();
    const installation = await mount('installation');
    expect(
      bootstrap
        .snapshot()
        .filter((g) => g.isDefault)
        .map((g) => g.id)
    ).toEqual([first.id]);
    expect(providers(first)).toEqual(expect.arrayContaining(['static', 'old']));
    expect(providers(installation)).not.toContain('static');
    expect(providers(installation)).not.toContain('old');
    const lease = await bootstrap.acquire({
      publicationId: first.publicationId,
      bindingId: 'binding',
      kind: 'background'
    });
    try {
      expect(first.admission.inFlightCount).toBe(1);
      expect(installation.admission.inFlightCount).toBe(0);
    } finally {
      await lease.release();
    }
    expect((await bootstrap.releaseDefault())?.released).toBe(true);
    bootstrap.updateCatalogRoutes(routes('new'));
    const next = await mount();
    expect(providers(next)).toEqual(expect.arrayContaining(['static', 'new']));
    expect(providers(next)).not.toContain('old');
    bootstrap.updateCatalogRoutes({ routes: {}, clientFor: routes('unused').clientFor });
    expect((await bootstrap.releaseDefault())?.released).toBe(true);
    expect(providers(await mount())).not.toContain('new');
    expect(bootstrap.installationGeneration('installation')).toBe(installation);
  } finally {
    await bootstrap.close();
  }
});

it('joins duplicate candidate mounts and closes resources acquired during shutdown', async () => {
  const bootstrap = new HarnessBootstrap({ role: 'api', ownerId: 'mount-close' });
  const entered = deferred<void>();
  const resume = deferred<void>();
  let releases = 0;
  const candidate = {
    role: 'api' as const,
    ownerId: 'mount-close',
    publicationId: 'publication',
    installationId: 'installation',
    candidateId: 'candidate',
    entries: [],
    moduleResolver: Object.assign(fixtureResolver(new Map()), {
      retain: async () => {
        entered.resolve();
        await resume.promise;
        return async () => {
          releases++;
        };
      }
    })
  };
  const one = bootstrap.mountCandidate(candidate);
  await entered.promise;
  const two = bootstrap.mountCandidate(candidate);
  const closing = bootstrap.close();
  try {
    await expect(bootstrap.mountCandidate(candidate)).rejects.toThrow(
      'harness 引导（api）正在关闭。'
    );
  } finally {
    resume.resolve();
  }
  expect(await one).toBe(await two);
  expect(await closing).toMatchObject([{ released: true }]);
  expect(releases).toBe(1);
  expect(bootstrap.snapshot()).toEqual([]);
});
