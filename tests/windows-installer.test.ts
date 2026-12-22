import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { UUID } from 'builder-util-runtime';
// @ts-expect-error plain-JS release tooling
import { configureWindowsInstaller } from '../scripts/release/windows-installer.mjs';

it.skipIf(process.platform !== 'win32')(
  'upgrades a legacy NSIS installation with long paths and completely extracts and uninstalls its replacement',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-installer-'));
    const name = `KeeCoTest-${randomUUID()}`;
    const appId = `com.keeco.test.${randomUUID()}`;
    const guid = UUID.v5(appId, UUID.parse('50e065bc-3134-11e6-9bab-38c9862bdaf3'));
    const install = join(root, 'installed');
    const userData = join(root, 'user-data', name, 'sentinel');
    const app = join(root, 'app');
    const node = join(root, 'node');
    const deep = join(
      'resources',
      ...Array.from({ length: 12 }, (_, i) => `dependency-${i}-nested`),
      'payload.txt'
    );
    const run = (command: string, args: string[], expectedExit = 0) => {
      const result = spawnSync(command, args, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 120000,
        env: {
          ...process.env,
          ELECTRON_BUILDER_CACHE: join(process.env.LOCALAPPDATA!, 'electron-builder', 'Cache'),
          APPDATA: join(root, 'user-data'),
          LOCALAPPDATA: join(root, 'local-data')
        }
      });
      expect(result.error, result.stdout + result.stderr).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(expectedExit);
    };
    const uninstall = join(install, `Uninstall ${name}.exe`);
    try {
      await mkdir(join(app, 'resources'), { recursive: true });
      await mkdir(node);
      await mkdir(dirname(userData), { recursive: true });
      await writeFile(userData, 'keep my data');
      await writeFile(join(app, 'resources', 'version'), 'old');
      await writeFile(join(app, `${name}.exe`), 'not launched');
      await copyFile(process.execPath, join(node, 'node.exe'));
      await writeFile(
        join(root, 'package.json'),
        JSON.stringify({
          name: name.toLowerCase(),
          productName: name,
          version: '0.0.1',
          description: 'Isolated installer regression',
          author: 'KeeCo'
        })
      );
      const config = {
        appId,
        productName: name,
        electronVersion: '44.9.1',
        compression: 'store',
        artifactName: 'installer.exe',
        directories: { output: join(root, 'out'), buildResources: root },
        nsis: {
          oneClick: false,
          perMachine: false,
          allowToChangeInstallationDirectory: true,
          deleteAppDataOnUninstall: false,
          runAfterFinish: false,
          createDesktopShortcut: false,
          createStartMenuShortcut: false
        },
        win: { signExecutable: false },
        extraResources: [{ from: node, to: 'node' }]
      };
      const appHooks = resolve('apps/desktop/build/windows-installer.nsh');
      const build = async (nsisWork?: string) => {
        await writeFile(join(root, 'builder.json'), JSON.stringify(config));
        const cli = nsisWork
          ? [resolve('scripts/release/windows-nsis.cjs'), nsisWork]
          : [resolve('node_modules/electron-builder/out/cli/cli.js')];
        run(process.execPath, [
          ...cli,
          '--projectDir',
          root,
          '--config',
          join(root, 'builder.json'),
          '--win',
          'nsis',
          '--x64',
          '--prepackaged',
          app,
          '--publish',
          'never'
        ]);
      };
      await build();
      run(join(root, 'out', 'installer.exe'), ['/S', '/currentuser', `/D=${install}`]);
      expect(await readFile(join(install, 'resources', 'version'), 'utf8')).toBe('old');
      await mkdir(dirname(join(install, deep)), { recursive: true });
      await writeFile(join(install, deep), 'legacy long file');
      await writeFile(join(install, `${deep}.obsolete`), 'remove on upgrade');
      await mkdir(dirname(join(app, deep)), { recursive: true });
      await writeFile(join(app, deep), 'replacement long file');
      await writeFile(join(app, 'resources', 'version'), 'new');
      const fixed = join(root, 'fixed');
      await configureWindowsInstaller(config, fixed, { appHooks });
      await build(fixed);
      run(join(root, 'out', 'installer.exe'), ['/S', '/currentuser', `/D=${install}`]);
      expect(await readFile(join(install, deep), 'utf8')).toBe('replacement long file');
      await expect(readFile(join(install, `${deep}.obsolete`))).rejects.toMatchObject({
        code: 'ENOENT'
      });
      expect(await readFile(join(install, 'resources', 'version'), 'utf8')).toBe('new');
      expect(await readFile(userData, 'utf8')).toBe('keep my data');
      const copiedUninstaller = join(root, 'uninstall.exe');
      await copyFile(uninstall, copiedUninstaller);
      run(copiedUninstaller, ['/S', '/currentuser', `_?=${install}`]);
      await expect(readFile(join(install, deep))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(userData, 'utf8')).toBe('keep my data');
      const failedExtraction = join(root, 'failed-extraction');
      await configureWindowsInstaller(config, failedExtraction, {
        appHooks,
        sevenZip: process.execPath
      });
      await build(failedExtraction);
      run(join(root, 'out', 'installer.exe'), ['/S', '/currentuser', `/D=${install}`], 2);
      await expect(readFile(join(install, 'resources', 'version'))).rejects.toMatchObject({
        code: 'ENOENT'
      });
      expect(await readFile(userData, 'utf8')).toBe('keep my data');
    } finally {
      for (const key of [
        `Software\\${guid}`,
        `Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${guid}`
      ]) {
        spawnSync('reg.exe', ['delete', `HKCU\\${key}`, '/f'], { windowsHide: true });
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  240000
);
