import { Context } from '@keeco/cordis';
import { RuntimePluginControls } from '@keeco/plugins/composition';
import {
  createCordisInventory,
  openComposition,
  readHostBundle
} from '@keeco/plugins/composition/portable';
import { expect, it, vi } from 'vitest';

it('groups legacy connectors and calendar storage with their host apps while preserving module identity and state', async () => {
  const modules = [
    ['github', 'keeco-connector-github', '@keeco/plugins/connections/github'],
    ['gitee', 'keeco-connector-gitee', '@keeco/plugins/connections/gitee'],
    ['feishu', 'keeco-feishu-calendar-containers', '@keeco/plugins/feishu/calendar-containers']
  ] as const;
  const bundles = await Promise.all(modules.map(([name]) => readHostBundle(name)));
  const inventory = createCordisInventory(bundles);
  inventory.host(
    modules.map(([name, id, module]) => ({ id, name: module, active: name === 'feishu' }))
  );
  const withoutBundles = createCordisInventory([]).entries();
  for (const [index, [name, id, module]] of modules.entries()) {
    const bundle = bundles[index]!;
    const root = bundle.entries[0]!;
    const rootKey = JSON.stringify(['host', 'entry', root.id, root.name]);
    const key = JSON.stringify(['host', 'entry', id, module]);
    const row = inventory.entries().find((item) => item.key === key);
    expect(row).toMatchObject({
      module,
      rootKey,
      section: 'apps',
      state: name === 'feishu' ? 'loaded' : 'not-loaded',
      package: { key: bundle.supply.packageKey, digest: bundle.supply.digest }
    });
    const remote = withoutBundles.find((item) => item.key === key);
    expect(remote).toMatchObject({ rootKey, state: 'other-host' });
    expect(remote?.package).toBeUndefined();
  }
  const [, id, module] = modules[0];
  inventory.entry('installation', id, module, 'loaded');
  inventory.host([{ id, name: '@third-party/github', active: true }]);
  for (const key of [
    JSON.stringify(['installation', 'entry', id, module]),
    JSON.stringify(['host', 'entry', id, '@third-party/github'])
  ]) {
    const row = inventory.entries().find((item) => item.key === key);
    expect(row).toBeDefined();
    expect(row?.rootKey).toBeUndefined();
    expect(row?.package).toBeUndefined();
  }
});

it('lists a controlled Loader entry once while keeping its implementation link and independent children', async () => {
  const id = 'keeco-connections-auth-device-code';
  const name = '@keeco/connections/auth-device-code';
  const controls = new RuntimePluginControls({
    read: async (key) => ({ key, revision: 0, enabled: true, phase: 'idle', commandKey: null }),
    claim: vi.fn(),
    settle: vi.fn()
  });
  const ctx = new Context();
  const composition = openComposition(ctx, [{ id, name }]);
  let starts = 0;
  try {
    await composition.mount(
      controls.registration('keeco.auth.device-code', {
        name,
        plugin: {
          name,
          apply(child: Context) {
            starts++;
            child.plugin({ name, apply() {} });
          }
        }
      })
    );
    const inventory = createCordisInventory([]);
    inventory.host(composition.snapshot(), ctx);
    expect(starts).toBe(1);
    expect(inventory.entries().filter((row) => row.module === name)).toMatchObject([
      {
        entryId: id,
        state: 'loaded',
        implementationKey: JSON.stringify(['host', 'fiber', id, name])
      },
      {
        parent: id + ' / ' + name,
        rootKey: JSON.stringify(['host', 'entry', id, name]),
        state: 'loaded'
      }
    ]);
  } finally {
    await composition.dispose();
  }
});

it('lists declared, direct and nested modules with scoped identities, public fields and exact package matches', async () => {
  const bundle = await readHostBundle('directory');
  const declared = bundle.entries[0]!;
  const ctx = new Context();
  const composition = openComposition(ctx, [
    { ...declared, disabled: false, config: { token: 'private-test-value' } },
    { id: 'unmounted', name: '@test/offline' }
  ]);
  const direct = ctx.plugin({
    name: 'direct-plugin',
    apply(child: Context) {
      child.plugin({ name: 'direct-child', apply() {} });
    }
  });
  try {
    await direct;
    await composition.mount({
      name: declared.name,
      plugin: {
        name: 'runtime-alias',
        apply(child: Context) {
          child.plugin({ name: 'small-service', apply() {} });
          child.plugin({ name: 'small-service', apply() {} });
        }
      }
    });
    const inventory = createCordisInventory([bundle]);
    inventory.host(composition.snapshot(), ctx);
    const rows = inventory.entries();
    expect(rows.filter((row) => row.entryId === declared.id)).toMatchObject([
      {
        module: declared.name,
        state: 'loaded',
        package: { key: bundle.supply.packageKey, digest: bundle.supply.digest }
      }
    ]);
    expect(rows.some((row) => row.module === 'runtime-alias')).toBe(false);
    expect(
      rows.filter((row) => row.parent === declared.id && row.name === 'small-service')
    ).toHaveLength(2);
    expect(rows).toContainEqual(
      expect.objectContaining({ module: 'direct-plugin', state: 'loaded' })
    );
    expect(rows.find((row) => row.module === 'direct-child')?.rootKey).toBe(
      rows.find((row) => row.module === 'direct-plugin')!.key
    );
    expect(rows).toContainEqual(
      expect.objectContaining({ module: '@test/offline', state: 'not-loaded' })
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        entryId: 'keeco-system-ios-photos',
        state: 'other-host',
        section: 'builtin',
        localizedTags: { 'zh-CN': ['iOS', '照片', '视频'], en: ['iOS', 'Photos', 'Videos'] }
      })
    );
    expect(rows.find((row) => row.parent === declared.id)?.package).toEqual({
      key: bundle.supply.packageKey,
      digest: bundle.supply.digest
    });
    expect(JSON.stringify(rows)).not.toContain('private-test-value');
  } finally {
    await composition.dispose();
    await direct.dispose();
  }
});
