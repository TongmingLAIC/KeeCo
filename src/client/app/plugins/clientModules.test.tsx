import { afterEach, expect, it, vi } from 'vitest';
import { ClientModuleLoader, type ClientModuleDescriptor } from './clientModules';

const descriptor = (generation = 'one'): ClientModuleDescriptor => ({
  installationId: '01960d4d-6400-7000-8000-000000000001',
  moduleId: '@test/client',
  version: '1.0.0',
  generation,
  format: 'dsh-client-v1',
  entry: 'client.js',
  assets: [
    {
      path: 'client.js',
      url: '/api/v1/plugins/client-assets/approved/client.js',
      integrity: `sha256-${'A'.repeat(43)}=`,
      kind: 'script'
    }
  ],
  dependencies: [],
  external: []
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (window as unknown as { __ModuleLoader__?: unknown }).__ModuleLoader__;
});
function handoff(script: HTMLScriptElement, value: unknown) {
  const current = vi.spyOn(document, 'currentScript', 'get').mockReturnValue(script);
  (window as unknown as { __ModuleLoader__: { load(value: unknown): void } }).__ModuleLoader__.load(
    value
  );
  current.mockRestore();
  script.dispatchEvent(new Event('load'));
}
it('shares the host React instance and releases stylesheet and module ownership', async () => {
  const react = { createElement: vi.fn() };
  const loader = new ClientModuleLoader(document, { react });
  const input = descriptor();
  const loading = loader.load(input);
  const script = document.querySelector('script')!;
  expect(script.integrity).toBe(input.assets[0]!.integrity);
  handoff(script, {
    id: input.moduleId,
    factory: (require: (name: string) => unknown) => require('react'),
    meta: () => ({ stylesheets: { 'style.css': { text: () => '.plugin-fixture { color: red }' } } })
  });
  const module = await loading;
  expect(module.exports).toBe(react);
  expect(document.head.textContent).toContain('.plugin-fixture');
  await expect(loader.load(input)).rejects.toThrow('conflicting');
  module.dispose();
  expect(document.head.textContent).not.toContain('.plugin-fixture');
  const second = loader.load(descriptor('two'));
  handoff(document.querySelector('script')!, { id: input.moduleId, factory: () => ({}) });
  (await second).dispose();
  loader.dispose();
});
it('fences late registration after cancellation and refuses cross-origin or undeclared imports', async () => {
  const loader = new ClientModuleLoader(document, {});
  const signal = new AbortController();
  const input = descriptor();
  const loading = loader.load(input, signal.signal);
  const script = document.querySelector('script')!;
  const factory = vi.fn();
  signal.abort();
  handoff(script, { id: input.moduleId, factory });
  await expect(loading).rejects.toThrow('canceled');
  expect(factory).not.toHaveBeenCalled();
  const invalid = descriptor();
  invalid.assets[0]!.url = 'https://outside.test/client.js';
  await expect(loader.load(invalid)).rejects.toThrow();
  const unsupported = loader.load(input);
  handoff(document.querySelector('script')!, {
    id: input.moduleId,
    factory: (require: (name: string) => unknown) => require('unapproved-service')
  });
  await expect(unsupported).rejects.toThrow('not supported');
  loader.dispose();
});
it('rejects scripts registering another package and removes failed script elements', async () => {
  const loader = new ClientModuleLoader(document, {});
  const loading = loader.load(descriptor());
  handoff(document.querySelector('script')!, { id: '@other/package', factory: () => ({}) });
  await expect(loading).rejects.toThrow('differs');
  expect(document.querySelector('script')).toBeNull();
  loader.dispose();
});
it('shares script dispatch without exposing one loader’s imports to another', async () => {
  const host = { '@keeco/shared/auth': {} };
  const privileged = new ClientModuleLoader(document, host);
  const ordinary = new ClientModuleLoader(document, {});
  const input = { ...descriptor(), external: Object.keys(host) };
  const factory = (require: (name: string) => unknown) => require('@keeco/shared/auth');
  const first = privileged.load(input);
  const second = ordinary.load(input);
  const scripts = document.querySelectorAll('script');
  handoff(scripts[1], { id: input.moduleId, factory });
  await expect(second).rejects.toThrow('not supported');
  ordinary.dispose();
  handoff(scripts[0], { id: input.moduleId, factory });
  expect((await first).exports).toBe(host['@keeco/shared/auth']);
  privileged.dispose();
  expect('__ModuleLoader__' in window).toBe(false);
});

it('binds declared public exports and leaves unavailable optional modules undefined', async () => {
  const loader = new ClientModuleLoader(document, {});
  const input = {
    ...descriptor(),
    external: ['published', 'optional'],
    requires: [
      { id: 'published', version: '^1.0.0' },
      { id: 'optional', version: '2.x', optional: true }
    ]
  };
  try {
    const provider = { version: '1.3.0', exports: { available: true } };
    await expect(loader.load(input)).rejects.toThrow('dependency is unavailable');
    expect(document.querySelector('script')).toBeNull();
    const bindings = new Map([
      ['published', provider],
      ['optional', provider]
    ]);
    const loading = loader.load(input, undefined, 'shared', bindings);
    handoff(document.querySelector('script')!, {
      id: input.moduleId,
      factory: (require: (id: string) => unknown) => [require('published'), require('optional')]
    });
    const module = await loading;
    expect(module.exports).toEqual([provider.exports, undefined]);
  } finally {
    loader.dispose();
  }
});
