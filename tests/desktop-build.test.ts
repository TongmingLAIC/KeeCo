import { spawnSync } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  symlink,
  rm,
  lstat,
  copyFile
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';

// @ts-expect-error plain-JS release tooling
import { materializeWorkspaceLinks } from '../scripts/release/desktop-build.mjs';

it('checks the Windows computer helper before signing the packaged copy', async () => {
  const afterPack = createRequire(import.meta.url)('../scripts/release/desktop-after-pack.cjs');
  const root = await mkdtemp(join(tmpdir(), 'keeco-windows-helper-'));
  try {
    const stage = join(root, 'staging');
    const resources = join(root, 'resources');
    for (const dir of [stage, resources]) {
      for (const part of ['backend', 'node', 'native'])
        await mkdir(join(dir, part), { recursive: true });
    }
    const helper = 'native/computer-use.exe';
    const packaged = join(resources, helper);
    const signIf = vi.fn(async () => true);
    const context = {
      electronPlatformName: 'win32',
      appOutDir: root,
      arch: 'x64',
      packager: {
        appInfo: { version: '0.1.0' },
        config: {
          extraResources: ['backend', 'node', helper].map((to) => ({ from: join(stage, to), to })),
          forceCodeSigning: true
        },
        signIf
      }
    };
    await writeFile(join(stage, helper), 'compiled');
    await writeFile(packaged, 'stale');
    await expect(afterPack(context)).rejects.toThrow('native/computer-use.exe differs');
    expect(signIf).not.toHaveBeenCalled();
    await copyFile(join(stage, helper), packaged);
    await afterPack(context);
    expect(signIf).toHaveBeenCalledWith(packaged);
    signIf.mockResolvedValueOnce(false);
    await expect(afterPack(context)).rejects.toThrow('native/computer-use.exe was not signed');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('applies the Windows installer patch without modifying electron-builder templates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-nsis-'));
  const require = createRequire(import.meta.url);
  const builderRequire = createRequire(require.resolve('electron-builder/package.json'));
  const upstream = join(
    dirname(builderRequire.resolve('app-builder-lib/package.json')),
    'templates/nsis/include/extractAppPackage.nsh'
  );
  try {
    const original = await readFile(upstream, 'utf8');
    const build = spawnSync(
      process.execPath,
      ['scripts/release/windows-nsis.cjs', root, '--version'],
      { encoding: 'utf8' }
    );
    expect(build.status, build.stderr).toBe(0);
    const extraction = await readFile(
      join(root, 'nsis-templates/include/extractAppPackage.nsh'),
      'utf8'
    );
    expect(extraction).toContain('$(keecoExtractFailed)');
    expect(extraction).not.toContain('$(appCannotBeClosed)');
    expect(await readFile(upstream, 'utf8')).toBe(original);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('packages workspaces without links while preserving module identity and manifest assets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-package-'));
  try {
    await mkdir(join(root, 'packages/example/dist'), { recursive: true });
    await mkdir(join(root, 'packages/example/assets/skills/demo'), { recursive: true });
    await mkdir(join(root, 'packages/example/dist/host'), { recursive: true });
    await mkdir(join(root, 'packages/example/dist/releases/demo/references'), { recursive: true });
    await writeFile(join(root, 'packages/example/dist/package.json'), '{"type":"module"}');
    await writeFile(join(root, 'packages/example/dist/releases/demo/keeco.yaml'), 'demo');
    await writeFile(join(root, 'packages/example/dist/releases/demo/references/help.md'), 'help');
    await mkdir(join(root, 'node_modules/@keeco'), { recursive: true });
    await writeFile(
      join(root, 'packages/example/package.json'),
      JSON.stringify({
        name: '@keeco/example',
        version: '0.1.0',
        type: 'module',
        exports: {
          '.': './dist/index.js',
          './keeco.yaml': './assets/keeco.yaml',
          './demo': './dist/releases/demo/keeco.yaml',
          './icon.svg': './assets/icon.svg'
        },
        files: ['dist', 'assets', 'dist/host/serve.py', 'dist/host/library.tar.gz']
      })
    );
    await writeFile(
      join(root, 'packages/example/dist/index.js'),
      "export const url = import.meta.url; export const singleton = {}; export default singleton; export const demo = import.meta.resolve('@keeco/example/demo');"
    );
    await writeFile(join(root, 'packages/example/assets/keeco.yaml'), 'icon: icon.svg');
    await writeFile(join(root, 'packages/example/assets/icon.svg'), '<svg/>');
    await writeFile(join(root, 'packages/example/assets/skills/demo/SKILL.md'), '# Demo');
    await writeFile(join(root, 'packages/example/dist/host/serve.py'), '# fixture\n');
    await writeFile(
      join(root, 'packages/example/dist/host/library.tar.gz'),
      Buffer.from([1, 2, 3])
    );
    await symlink('../../packages/example', join(root, 'node_modules/@keeco/example'));
    await materializeWorkspaceLinks(root, {
      packages: {
        'node_modules/@keeco/example': { link: true, resolved: 'packages/example' }
      }
    });
    expect((await lstat(join(root, 'node_modules/@keeco/example'))).isSymbolicLink()).toBe(false);
    const check = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
       import { readFileSync } from 'node:fs';
       import value, { singleton, url, demo } from '@keeco/example';
       assert.equal(readFileSync(new URL('references/help.md', demo), 'utf8'), 'help');
       import original from './packages/example/dist/index.js';
       assert.equal(value, original); assert.equal(singleton, original);
       assert.ok(url.endsWith('/packages/example/dist/index.js'));
       const manifest = new URL(import.meta.resolve('@keeco/example/keeco.yaml'));
       assert.equal(readFileSync(manifest, 'utf8'), 'icon: icon.svg');
       assert.equal(import.meta.resolve('@keeco/example/icon.svg'), new URL('icon.svg', manifest).href);
       assert.equal(readFileSync(new URL('icon.svg', manifest), 'utf8'), '<svg/>');
       assert.equal(readFileSync(new URL('skills/demo/SKILL.md', manifest), 'utf8'), '# Demo');
       assert.equal(readFileSync(new URL('../dist/host/serve.py', manifest), 'utf8'), '# fixture\\n');
       assert.deepEqual(readFileSync(new URL('../dist/host/library.tar.gz', manifest)), Buffer.from([1, 2, 3]));`
      ],
      { cwd: root, encoding: 'utf8' }
    );
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  [
    'packages/plugins',
    '@keeco/plugins/agenda/occurrences',
    'dist/modules/meeting-agenda/occurrences.js'
  ],
  ['packages/plugins', '@keeco/plugins/whiteboard/model', 'dist/modules/whiteboard/model.js'],
  [
    'packages/plugins',
    '@keeco/plugins/feishu/authorization-url',
    'dist/releases/feishu/dist/authorization-url.mjs'
  ]
])('resolves a compiled desktop export from %s (%s)', async (directory, specifier, compiled) => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-plugin-export-'));
  try {
    const plugin = join(root, 'node_modules', ...specifier.split('/').slice(0, 2));
    await mkdir(dirname(join(plugin, compiled)), { recursive: true });
    await copyFile(join(directory, 'package.json'), join(plugin, 'package.json'));
    await copyFile(join(directory, compiled), join(plugin, compiled));
    const check = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
         import { accessSync } from 'node:fs';
         const target = import.meta.resolve(${JSON.stringify(specifier)});
         accessSync(new URL(target));
         assert.ok(target.endsWith(${JSON.stringify(`/${compiled}`)}), target);`
      ],
      { cwd: root, encoding: 'utf8' }
    );
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
