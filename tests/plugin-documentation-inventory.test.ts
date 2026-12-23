import { readFileSync, realpathSync, statSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import {
  bundledPluginDocumentation as documentation,
  bundledPluginUsageDocumentation as usage
} from '../apps/api/src/bundled-plugin-documentation.js';

vi.mock('node:fs', { spy: true });
vi.mock('@keeco/plugins/composition/bindings/catalog.documentation', async (original) => {
  const { default: entries } =
    await original<typeof import('@keeco/plugins/composition/bindings/catalog.documentation')>();
  return {
    default: [
      ...entries,
      [
        { key: 'invalid-folder', guide: { root: { module: '..' }, files: [] } },
        { key: 'invalid-file', guide: { root: 'workspace', files: [{ path: '../README.md' }] } },
        { key: 'private-file', guide: { root: 'module', files: [{ path: 'package.json' }] } }
      ]
    ]
  };
});

it('rejects unknown keys and invalid declared paths before accessing files', () => {
  vi.clearAllMocks();
  for (const key of ['unknown-product', '../private', 'harness.core.host-adapter:1/../secret']) {
    expect(documentation(key)).toEqual([]);
    expect(usage(key)).toEqual([]);
  }
  expect(() => documentation('invalid-folder')).toThrow('invalid_documentation_directory');
  expect(() => documentation('invalid-file')).toThrow('invalid_documentation_file');
  expect(() => documentation('private-file')).toThrow('invalid_documentation_file');
  for (const read of [readFileSync, realpathSync, statSync]) expect(read).not.toHaveBeenCalled();
});

it('rejects a public file redirected outside its declared directory before reading it', () => {
  vi.clearAllMocks();
  vi.mocked(realpathSync).mockReturnValueOnce('/outside/README.md');
  expect(() => documentation('foundation')).toThrow('invalid_documentation_file');
  expect(readFileSync).not.toHaveBeenCalled();
});

it('resolves exact and numbered aliases and keeps the public and usage inventories separate', () => {
  expect(documentation('harness.core.host-adapter:17')).toEqual(
    documentation('harness.host-adapter')
  );
  expect(usage('automation').map((file) => file.path)).toEqual(['usage.md', 'en/usage.md']);
  for (const alias of ['automation-creator', 'automation-skills']) {
    expect(documentation(alias)).toEqual(documentation('automation'));
    expect(usage(alias)).toEqual(usage('automation'));
  }
});
