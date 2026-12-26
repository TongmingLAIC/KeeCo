import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

const preloadFile = fileURLToPath(new URL('../apps/api/dist/backend-preload.js', import.meta.url));

const writeJson = async (path: string, value: unknown) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
};

const writeText = async (path: string, value: string) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, value);
};

const runFixture = (root: string, preload: boolean) =>
  spawnSync(
    process.execPath,
    [...(preload ? ['--import', pathToFileURL(preloadFile).href] : []), join(root, 'entry.mjs')],
    { cwd: root, encoding: 'utf8' }
  );

it('cached bare resolutions keep conditions, package self-reference and nested node_modules distinct', async () => {
  expect(existsSync(preloadFile)).toBe(true);
  const root = await mkdtemp(join(tmpdir(), 'keeco-resolution-cache-'));
  try {
    await writeJson(join(root, 'package.json'), { name: 'root-pkg', type: 'module' });
    await writeJson(join(root, 'node_modules/dep/package.json'), {
      name: 'dep',
      type: 'module',
      exports: { import: './esm.js', require: './cjs.cjs' }
    });
    await writeText(join(root, 'node_modules/dep/esm.js'), "export const where = 'dep-esm';\n");
    await writeText(
      join(root, 'node_modules/dep/cjs.cjs'),
      "module.exports = { where: 'dep-cjs' };\n"
    );
    await writeJson(join(root, 'node_modules/self-pkg/package.json'), {
      name: 'self-pkg',
      type: 'module',
      exports: './external.js'
    });
    await writeText(
      join(root, 'node_modules/self-pkg/external.js'),
      "export const where = 'external';\n"
    );
    await writeJson(join(root, 'pkg-a/package.json'), {
      name: 'self-pkg',
      type: 'module',
      exports: './self.js'
    });
    await writeText(join(root, 'pkg-a/self.js'), "export const where = 'self';\n");
    await writeJson(join(root, 'pkg-a/node_modules/dep/package.json'), {
      name: 'dep',
      type: 'module',
      exports: { import: './esm.js' }
    });
    await writeText(
      join(root, 'pkg-a/node_modules/dep/esm.js'),
      "export const where = 'nested';\n"
    );
    await writeText(
      join(root, 'pkg-a/use.mjs'),
      [
        "import { where as dep } from 'dep';",
        "import { where as self } from 'self-pkg';",
        'export default { dep, self };'
      ].join('\n') + '\n'
    );
    await writeText(
      join(root, 'entry.mjs'),
      [
        "import { createRequire } from 'node:module';",
        "import { where as depEsm } from 'dep';",
        "import { where as selfExternal } from 'self-pkg';",
        "import nested from './pkg-a/use.mjs';",
        'const require = createRequire(import.meta.url);',
        "const depCjs = require('dep').where;",
        'console.log(JSON.stringify({ depEsm, depCjs, selfExternal, nested }));'
      ].join('\n') + '\n'
    );

    const plain = runFixture(root, false);
    const cached = runFixture(root, true);
    expect(plain.status, plain.stderr).toBe(0);
    expect(cached.status, cached.stderr).toBe(0);
    expect(JSON.parse(cached.stdout)).toEqual({
      depEsm: 'dep-esm',
      depCjs: 'dep-cjs',
      selfExternal: 'external',
      nested: { dep: 'nested', self: 'self' }
    });
    expect(JSON.parse(cached.stdout)).toEqual(JSON.parse(plain.stdout));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
