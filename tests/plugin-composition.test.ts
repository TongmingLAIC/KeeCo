import { Context, type Plugin } from '@keeco/cordis';
import producers from '@keeco/plugins/composition/bindings/personal.producer';
import { Loader } from '@keeco/cordis-plugin-loader';
import { describe, expect, it, vi } from 'vitest';
import {
  apiProfile,
  composeProfile,
  monitorRegistration,
  officeScopeProfile,
  openComposition,
  platformProfile,
  workerProfile
} from '@keeco/plugins';

const plugin = (id: string): Plugin => ({
  name: id,
  apply() {}
});

describe('Cordis composition profiles', () => {
  it('revokes the producer bridge with its owning Cordis activation', async () => {
    for (const producer of producers) {
      const context = new Context();
      const closed = vi.fn();
      const activate = vi.fn((signal: AbortSignal) => async () => closed(signal.aborted));
      const fiber = await context.plugin(producer.createPlugin([], '', activate));
      const [signal] = activate.mock.calls[0]!;
      expect(context.get(producer.name)?.signal).toBe(signal);
      expect(signal.aborted).toBe(false);
      await fiber.dispose();
      expect(closed).toHaveBeenCalledExactlyOnceWith(true);
    }
  });

  it('applies replacement config through Loader without mutating the base', async () => {
    const base = [{ id: 'config-test', name: '@test/config', config: { tools: ['a', 'b'] } }];
    const profile = composeProfile(base, [{ id: 'config-test', config: { tools: ['c'] } }]);
    const composition = openComposition(new Context(), profile);
    let received: unknown;
    await composition.mount({
      name: '@test/config',
      config: { tools: ['fallback'] },
      plugin: {
        name: 'config-test',
        apply(_ctx: Context, config: unknown) {
          received = config;
        }
      }
    });
    expect(received).toEqual({ tools: ['c'] });
    expect(base[0]!.config.tools).toEqual(['a', 'b']);
    await composition.dispose();
  });

  it('keeps disabled rows for later overlays and never activates them', async () => {
    const disabled = composeProfile(officeScopeProfile, [{ id: 'keeco-office', disabled: true }]);
    const composition = openComposition(new Context(), disabled);
    await expect(
      composition.mount({ name: '@keeco/plugins/documents', plugin: plugin('keeco-office') })
    ).rejects.toThrow('disabled');
    await composition.dispose();
    expect(composeProfile(disabled, [{ id: 'keeco-office', disabled: null }])[0]?.disabled).toBe(
      false
    );
    expect(() =>
      composeProfile(officeScopeProfile, [{ id: 'keeco-office', unknown: true } as never])
    ).toThrow('unsupported field');
  });
  it('keeps package specifiers unique and ordered', () => {
    const profiles = [platformProfile, apiProfile, workerProfile, officeScopeProfile];
    for (const profile of profiles) {
      expect(new Set(profile.map((entry) => entry.id)).size).toBe(profile.length);
      expect(new Set(profile.map((entry) => entry.name)).size).toBe(profile.length);
    }
    expect(apiProfile.map((entry) => entry.name)).toContain('@keeco/plugins/documents');
    expect(apiProfile.map((entry) => entry.name)).toContain('@keeco/plugins/starmap');
    expect(
      apiProfile.some(({ id }) => ['keeco-device-link', 'keeco-enterprise-link'].includes(id))
    ).toBe(false);
    expect(workerProfile.map((entry) => entry.id)).toEqual(['keeco-automation', 'keeco-office']);
  });

  it('mounts a registered package and refuses an unknown specifier', async () => {
    const ctx = new Context();
    const composition = openComposition(ctx, platformProfile);
    const fiber = await composition.mount(monitorRegistration(8));
    expect(ctx.monitor.subscriberCount).toBe(0);
    await expect(
      composition.mount({
        name: '@example/not-trusted',
        plugin: plugin('example')
      })
    ).rejects.toThrow('not in this profile');
    await fiber.dispose();
    await composition.dispose();
  });

  it('fails closed when an enabled plugin does not activate', async () => {
    const ctx = new Context();
    const composition = openComposition(ctx, officeScopeProfile);
    await expect(
      composition.mount({
        name: '@keeco/plugins/documents',
        plugin: {
          name: 'keeco-office',
          apply() {
            throw new Error('activation failed');
          }
        }
      })
    ).rejects.toThrow(/is not active|activation failed/);
    await composition.dispose();
  });

  it('continues candidate cleanup after one Fiber refuses disposal', async () => {
    const released: string[] = [];
    const good = (name: string): Plugin => ({
      apply(ctx) {
        ctx.effect(() => () => {
          released.push(name);
        });
      }
    });
    const composition = openComposition(new Context(), [
      { id: 'first', name: '@test/first' },
      { id: 'second', name: '@test/second' },
      { id: 'broken', name: '@test/broken' }
    ]);
    const resolve = Loader.prototype.resolve;
    let restoreFiber: (() => void) | undefined;
    const spy = vi.spyOn(Loader.prototype, 'resolve').mockImplementation(function (
      this: Loader,
      id
    ) {
      const entry = resolve.call(this, id);
      if (id === 'second' && entry?.fiber && !restoreFiber) {
        const fiber = entry.fiber;
        const dispose = fiber.dispose;
        Object.defineProperty(fiber, 'dispose', {
          configurable: true,
          value: () => Promise.reject(new Error('second release failed'))
        });
        restoreFiber = () => Object.defineProperty(fiber, 'dispose', { value: dispose });
      }
      return entry;
    });
    try {
      await expect(
        composition.mountAll([
          { name: '@test/first', plugin: good('first') },
          { name: '@test/second', plugin: good('second') },
          {
            name: '@test/broken',
            plugin: {
              apply() {
                throw new Error('candidate activation failed');
              }
            }
          }
        ])
      ).rejects.toThrow('resources were not fully released');
      expect(released).toContain('first');
      expect(released).not.toContain('second');
      await expect(
        composition.mount({ name: '@test/first', plugin: good('retry') })
      ).rejects.toThrow('closed');
    } finally {
      restoreFiber?.();
      spy.mockRestore();
      await composition.dispose();
    }
    expect(released).toContain('second');
  });

  it('treats plugin names as metadata, independently of instance ids', async () => {
    const ctx = new Context();
    const composition = openComposition(ctx, officeScopeProfile);
    const fiber = await composition.mount({
      name: '@keeco/plugins/documents',
      plugin: plugin('someone-else')
    });
    expect(fiber.name).toBe('someone-else');
    expect(fiber.state).toBe(2);
    await composition.dispose();
  });

  it('does not impose a second activation order over Cordis', async () => {
    const ctx = new Context();
    const composition = openComposition(ctx, workerProfile);
    const office = await composition.mount({
      name: '@keeco/plugins/documents',
      plugin: plugin('keeco-office')
    });
    const automation = await composition.mount({
      name: '@keeco/plugins/automation',
      plugin: plugin('keeco-automation')
    });
    expect(automation.state).toBe(2);
    await automation.dispose();
    await office.dispose();
    await composition.dispose();
  });

  it('isolates a second Loader from the parent profile', async () => {
    const root = new Context();
    const parent = openComposition(root, platformProfile);
    await parent.mount(monitorRegistration(4));
    const scope = root.isolate('office');
    const child = openComposition(scope, officeScopeProfile);
    let childApplied = false;
    await child.mount({
      name: '@keeco/plugins/documents',
      plugin: {
        name: 'keeco-office',
        apply() {
          childApplied = true;
        }
      }
    });
    expect(childApplied).toBe(true);
    expect(scope.monitor.instanceId).toBe(root.monitor.instanceId);
    await child.dispose();
    expect(root.monitor.subscriberCount).toBe(0);
    await parent.dispose();
  });

  it('appends an ecosystem row and refuses a patch aimed at a missing id', () => {
    const next = composeProfile(apiProfile, [
      {
        insert: [{ id: 'acme.search', name: '@acme/search' }]
      }
    ]);
    expect(next.at(-1)).toEqual({ id: 'acme.search', name: '@acme/search' });
    expect(() => composeProfile(apiProfile, [{ id: 'missing', disabled: true }])).toThrow(
      'Composition patch refused'
    );
    expect(() =>
      composeProfile(apiProfile, [{ insert: [{ id: 'builtin', name: 'cordis:group' }] }])
    ).toThrow('cordis:');
  });
});
