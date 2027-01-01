import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { UISurfaceRegistry } from '@keeco/shared/pluginUI';
import { dshClientPlugin } from './dshClientAdapter';
import type { ClientModuleDescriptor } from './clientModules';

const descriptor: ClientModuleDescriptor = {
  installationId: '01960d4d-6400-7000-8000-000000000002',
  moduleId: '@test/decoration',
  version: '1.0.0',
  generation: 'one',
  format: 'dsh-client-v1',
  entry: 'client.js',
  assets: [],
  dependencies: [],
  external: []
};
it('mounts a DSH list-slot contribution on the local Cordis lifecycle and releases it', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const Decoration = () => <span>DSH decoration</span>;
  const fiber = root.plugin(
    dshClientPlugin(
      {
        inject: ['slots'],
        apply(ctx: {
          slots: {
            inject(name: string, effect: () => unknown): void;
            register(options: unknown, component: unknown): () => void;
          };
        }) {
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register(
              {
                name: 'conversation.composer.dock',
                id: 'decoration',
                order: 5
              },
              Decoration
            )
          );
        }
      },
      descriptor,
      registry
    )
  );
  await fiber;
  const binding = registry.snapshot()[0]!;
  expect(binding.slot).toBe('session.composer.dock');
  expect(await binding.load()).toBe(Decoration);
  await fiber.dispose();
  expect(binding.signal.aborted).toBe(true);
  expect(registry.snapshot()).toEqual([]);
});
it('does not silently drop unknown DSH service contracts', () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  expect(() => dshClientPlugin({ inject: ['account'], apply() {} }, descriptor, registry)).toThrow(
    'DSH Client 插件需要不受支持的服务契约'
  );
});

it.each(['priority', 'children', 'store', 'inject', 'locale'])(
  'keeps the v1 decoration contract explicit and rejects %s',
  async (field) => {
    const root = new Context();
    const registry = new UISurfaceRegistry(root);
    const fiber = root.plugin(
      dshClientPlugin(
        {
          apply(ctx: { slots: { register(options: unknown, view: unknown): unknown } }) {
            ctx.slots.register(
              { name: 'conversation.composer.dock', id: 'decoration', [field]: 1 },
              () => null
            );
          }
        },
        descriptor,
        registry
      )
    );
    try {
      await expect(Promise.resolve(fiber)).rejects.toThrow('DSH Client 插槽注册需要不受支持的契约');
      expect(registry.core.snapshot()).toEqual([]);
    } finally {
      await fiber.dispose();
    }
  }
);
