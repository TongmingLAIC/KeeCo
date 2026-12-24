import assert from 'node:assert/strict';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { discoverPluginTools, openPluginTools } from '../lib/plugin-tools.mjs';
import { collectCapabilities, renderCapabilityBinding } from '../plugin-capabilities.mjs';

test('removing any plugin drops only its own tooling registrations', async () => {
  const plugins = await discoverPluginTools();
  for (const removed of plugins) {
    const registry = openPluginTools(plugins.filter((plugin) => plugin !== removed));
    for (const plugin of plugins)
      for (const key of Object.keys(plugin.contributions))
        assert.equal(registry.has(key), plugin !== removed, key);
    for (const key of Object.keys(removed.contributions))
      await assert.rejects(registry.load(key), { code: 'PLUGIN_TOOL_UNAVAILABLE' });
  }
});

test('catalog consumers can run without providers and never skip a broken provider', async () => {
  const old = { file: 'old', contributions: { 'catalog.items': () => ['previous'] } };
  const replacement = { file: 'new', contributions: { 'catalog.items': () => ['new'] } };
  assert.deepEqual(await openPluginTools([]).collect('catalog'), []);
  assert.deepEqual(await openPluginTools([replacement]).collect('catalog'), [['new']]);
  assert.throws(() => openPluginTools([old, replacement]), /Duplicate plugin tool/);
  const defect = Error('initialization failed');
  const failed = openPluginTools([
    {
      file: 'broken',
      contributions: {
        'catalog.items': () => {
          throw defect;
        }
      }
    }
  ]);
  await assert.rejects(failed.collect('catalog'), (error) => error === defect);
});

test('legacy entry points expose only the remaining contributions, including an empty module', () => {
  const root = resolve(import.meta.dirname, '../..');
  const slots = 'packages/plugins/src/composition/slots/';
  for (const slot of globSync(slots + 'compatibility.*.ts', { cwd: root })) {
    const name = slot.replaceAll('\\', '/').slice(slots.length, -3);
    const files = globSync('packages/plugins/src/modules/*/contributions/' + name + '.ts', {
      cwd: root
    }).map((file) => file.replaceAll('\\', '/'));
    const render = (entries) =>
      renderCapabilityBinding(
        root,
        collectCapabilities([slots + name + '.ts', ...entries]).get('server/' + name)
      );
    assert.equal(render([]).trim(), 'export {};');
    for (const removed of files) {
      const source = render(files.filter((file) => file !== removed));
      for (const file of files)
        assert.equal(
          source.includes(file.slice('packages/plugins/src/'.length, -3) + '.js'),
          file !== removed
        );
    }
  }
});
