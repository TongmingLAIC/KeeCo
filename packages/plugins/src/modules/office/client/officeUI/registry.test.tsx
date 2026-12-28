import { Context } from '@keeco/cordis';
import { expect, it } from 'vitest';
import { OfficeEditorRegistry } from './registry';
import { createBundledOfficeUI, editorPlugin } from './bundled';
import type { OfficeEditorContribution } from './contracts';

const definition = (version = '1.0.0'): OfficeEditorContribution<'docx'> => ({
  pluginKey: 'test.word-editor',
  version,
  contractVersion: 1,
  kind: 'docx',
  load: async () => ({ default: () => <div>{version}</div> })
});
it('owns contributions through the Cordis plugin lifecycle', async () => {
  const root = new Context();
  const registry = new OfficeEditorRegistry(root);
  const plugin = root.plugin(editorPlugin(definition()));
  await plugin;
  expect(registry.resolve('docx').version).toBe('1.0.0');
  await plugin.dispose();
  expect(() => registry.resolve('docx')).toThrow('不可用');
});
it('admits a new release while existing bindings stay pinned and old cleanup cannot remove the new release', async () => {
  const root = new Context();
  const registry = new OfficeEditorRegistry(root);
  const oldPlugin = root.plugin(editorPlugin(definition()));
  await oldPlugin;
  const pinned = registry.resolve('docx');
  const updated = root.plugin(editorPlugin(definition('1.1.0')));
  await updated;
  expect(registry.resolve('docx').version).toBe('1.1.0');
  expect(pinned.version).toBe('1.0.0');
  expect((await pinned.load()).default).not.toBe((await registry.resolve('docx').load()).default);
  await oldPlugin.dispose();
  expect(registry.resolve('docx').version).toBe('1.1.0');
  await updated.dispose();
  expect(() => registry.resolve('docx')).toThrow('不可用');
});
it('rejects incompatible contracts, duplicate versions and competing format owners', () => {
  const root = new Context();
  const registry = new OfficeEditorRegistry(root);
  expect(() => registry.register(root, { ...definition(), contractVersion: 2 } as never)).toThrow(
    '契约'
  );
  expect(() => registry.register(root, { ...definition(), version: 'latest' })).toThrow('版本');
  const dispose = registry.register(root, definition());
  expect(() => registry.register(root, definition())).toThrow('版本');
  expect(() =>
    registry.register(root, { ...definition('2.0.0'), pluginKey: 'different.owner' })
  ).toThrow('归属');
  void dispose();
});
it('registers all bundled editors without importing their UI and removes them on disposal', async () => {
  const runtime = await createBundledOfficeUI();
  const kinds = ['docx', 'xlsx', 'pptx', 'pdf', 'source'] as const;
  expect(kinds.map((kind) => runtime.editors.resolve(kind).pluginKey)).toEqual([
    'keeco.office.word',
    'keeco.office.sheet',
    'keeco.office.slides',
    'keeco.office.pdf',
    'keeco.office.source'
  ]);
  await runtime.dispose();
  for (const kind of kinds) expect(() => runtime.editors.resolve(kind)).toThrow('不可用');
});
