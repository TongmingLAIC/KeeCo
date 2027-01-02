import { mkdir, mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  candidateNames,
  desktopSearchDirectories,
  desktopSearchPath,
  enumerateCandidates,
  expandRegistryEnvStrings,
  nodeDiscoveryIo,
  parsePathDirectories,
  parsePathExt,
  parseRegistryPathValue,
  parseUnixShebangTarget,
  parseWindowsShimTarget,
  parseWindowsUninstallEntry,
  probeExecutable,
  windowsDesktopAppInstallation,
  WIN32_PATHEXT_DEFAULT,
  type DiscoveryIo,
  type DiscoveryPlatform
} from '../executable-discovery.js';
import { DesktopExternalAgentDiscovery } from '../discovery.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const win32System = (home: string, cwd = home): DiscoveryPlatform => ({
  platform: 'win32',
  env: {},
  homedir: home,
  cwd
});
const unixSystem = (home: string, cwd = home): DiscoveryPlatform => ({
  platform: 'linux',
  env: {},
  homedir: home,
  cwd
});

/** Real filesystem IO with a stubbed toolchain/locator: tests never spawn. */
function ioWithoutTools(platform: NodeJS.Platform, locator: string | null = null): DiscoveryIo {
  return {
    ...nodeDiscoveryIo(platform),
    runTool: async () => locator
  };
}

describe('parsePathDirectories', () => {
  it('splits with the platform separator and drops empty items', () => {
    expect(parsePathDirectories('C:\\a;;D:\\b\\', win32System('\\h'))).toEqual([
      'C:\\a',
      'D:\\b\\'
    ]);
    expect(parsePathDirectories('/usr/bin::/bin', unixSystem('\\h'))).toEqual(['/usr/bin', '/bin']);
  });

  it.each(['win32', 'linux'] as const)('strips quotes on %s', (platform) => {
    const system = platform === 'win32' ? win32System('\\h') : unixSystem('\\h');
    const raw =
      platform === 'win32' ? '"C:\\Program Files\\app";C:\\b' : '"/usr/local my"/bin:/bin';
    expect(parsePathDirectories(raw, system)[0]).not.toMatch('"');
  });

  it('expands a leading ~ against the injected home', () => {
    expect(parsePathDirectories('~/.local/bin', unixSystem('/home/u'))).toEqual([
      '/home/u/.local/bin'
    ]);
    expect(parsePathDirectories('~\\npm', win32System('C:\\Users\\u'))).toEqual([
      'C:\\Users\\u\\npm'
    ]);
  });

  it('resolves relative items against the injected cwd instead of dropping them', () => {
    expect(parsePathDirectories('bin;C:\\abs', win32System('\\h', 'C:\\cwd'))).toEqual([
      'C:\\cwd\\bin',
      'C:\\abs'
    ]);
  });

  it('deduplicates while preserving first-seen order', () => {
    expect(parsePathDirectories('/a:/b:/a', unixSystem('/h'))).toEqual(['/a', '/b']);
  });
});

describe('PATHEXT candidate expansion', () => {
  it('falls back to the documented default sequence', () => {
    expect(parsePathExt(undefined)).toEqual(WIN32_PATHEXT_DEFAULT);
    expect(parsePathExt('')).toEqual(WIN32_PATHEXT_DEFAULT);
  });

  it('normalizes dot prefixes and drops duplicates while preserving order', () => {
    expect(parsePathExt('.COM;.exe;exe;.cmd;.exe')).toEqual(
      ['.COM', '.exe', '.exe', '.cmd'].filter((value, index, all) => all.indexOf(value) === index)
    );
  });

  it('maps one command to the extension sequence plus the bare name on win32', () => {
    expect(candidateNames('codex', 'win32')).toEqual([
      'codex.com',
      'codex.exe',
      'codex.cmd',
      'codex.bat',
      'codex'
    ]);
    expect(candidateNames('codex', 'linux')).toEqual(['codex']);
  });

  it('enumerates candidates directory-major with a hard cap', () => {
    const candidates = enumerateCandidates(
      'codex',
      ['C:\\a', 'C:\\a', 'C:\\b'],
      'win32',
      undefined,
      10
    );
    expect(candidates.length).toBe(10);
    expect(candidates[0]).toBe('C:\\a\\codex.com');
    expect(candidates.filter((entry) => entry === 'C:\\a\\codex.com').length).toBe(1);
  });
});

describe('shim head parsing', () => {
  it('resolves the npm cmd-shim target against the shim directory', () => {
    const head = [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b %errorlevel%',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JSE=:%',
      ')',
      '',
      'endLocal & set @ #(_args)= "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*'
    ].join('\r\n');
    expect(parseWindowsShimTarget(head, 'D:\\Software\\npm-global')).toBe(
      'D:\\Software\\npm-global\\node_modules\\@openai\\codex\\bin\\codex.js'
    );
  });

  it('matches the documented node-with-quoted-js form and returns null without a target', () => {
    expect(parseWindowsShimTarget('node "%~dp0\\lib\\run.js" %*', 'C:\\tools')).toBe(
      'C:\\tools\\lib\\run.js'
    );
    expect(parseWindowsShimTarget('@ECHO off\r\nGOTO start\r\n', 'C:\\tools')).toBeNull();
  });

  it('parses a POSIX shebang with an explicit script and not env launchers', () => {
    expect(parseUnixShebangTarget('#!/usr/bin/node /opt/x/cli.js\nbody')).toBe('/opt/x/cli.js');
    expect(parseUnixShebangTarget('#!/usr/bin/env node\n')).toBeNull();
    expect(parseUnixShebangTarget('#!/bin/sh\n')).toBeNull();
    expect(parseUnixShebangTarget('MZbinary')).toBeNull();
  });
});

describe('probeExecutable platform matrix', () => {
  it.each([process.platform as 'win32' | 'linux'])(
    'finds the command in a temporary PATH directory (%s)',
    async (platform) => {
      const root = await mkdtemp(join(tmpdir(), `keeco-probe-${platform}-`));
      roots.push(root);
      const home = join(root, 'home');
      await mkdir(home);
      await mkdir(join(root, 'bin'), { recursive: true });
      if (platform === 'win32') {
        // Realistic npm cmd shim: the head carries the %~dp0 placeholder.
        await writeFile(
          join(root, 'bin', 'codex.cmd'),
          '@ECHO off\r\nnode "%~dp0\\entry.js" %*\r\n'
        );
      } else {
        await writeFile(join(root, 'bin', 'codex'), '#!/bin/sh\nexec node entry.js\n');
        await chmod(join(root, 'bin', 'codex'), 0o755);
      }
      const system = platform === 'win32' ? win32System(home) : unixSystem(home);
      const directories = parsePathDirectories(join(root, 'bin'), system);
      const found = await probeExecutable(
        { name: 'codex', directories },
        ioWithoutTools(platform),
        system
      );
      expect(found.found).toBe(true);
      expect(found.source).toBe('directory');
      expect(found.executable?.toLowerCase()).toContain('codex');
      if (platform === 'win32') expect(found.resolvedTarget).toBe(join(root, 'bin', 'entry.js'));
    }
  );

  it('accepts an explicit configured executable as readable evidence without executing it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-probe-override-'));
    roots.push(root);
    const override = join(root, 'codex');
    await writeFile(override, 'MZbinary-but-not-executable');
    const system = win32System(root);
    const found = await probeExecutable(
      { name: 'codex', directories: [], override },
      ioWithoutTools('win32'),
      system
    );
    expect(found).toMatchObject({ found: true, executable: override, source: 'override' });
    // Missing override falls through to the directory search.
    const missed = await probeExecutable(
      { name: 'codex', directories: [], override: join(root, 'missing') },
      ioWithoutTools('win32'),
      system
    );
    expect(missed.found).toBe(false);
  });

  it('merges where/which locator output into the candidate set', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-probe-locator-'));
    roots.push(root);
    const located = join(root, 'codex.cmd');
    await writeFile(located, '@ECHO off\r\n');
    const system = win32System(root);
    const found = await probeExecutable(
      { name: 'codex', directories: [] },
      ioWithoutTools('win32', `${located}\r\nINFO: other\r\n`),
      system
    );
    expect(found).toMatchObject({ found: true, executable: located, source: 'locator' });
  });

  it('stays silent when the locator finds nothing and no directory matches', async () => {
    const system = unixSystem('/home/u');
    const found = await probeExecutable(
      { name: 'codex', directories: ['/nonexistent-bin'] },
      ioWithoutTools('linux', ''),
      system
    );
    expect(found).toEqual({
      found: false,
      executable: null,
      resolvedTarget: null,
      source: null
    });
  });
});

describe('desktopSearchDirectories', () => {
  it('adds the npm prefix itself on win32 and prefix/bin on unix', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-search-'));
    roots.push(root);
    const home = join(root, 'home');
    await mkdir(home);
    const prefix = join(root, 'npm-global');
    if (process.platform === 'win32') {
      const winDirectories = await desktopSearchDirectories({
        system: { ...win32System(home), env: { APPDATA: join(root, 'AppData') } },
        io: ioWithoutTools('win32', JSON.stringify(prefix))
      });
      expect(winDirectories).toContain(prefix);
      expect(winDirectories).toContain(join(root, 'AppData', 'npm'));
    }
    const unixDirectories = await desktopSearchDirectories({
      system: unixSystem(home),
      io: ioWithoutTools('linux', JSON.stringify(prefix))
    });
    expect(unixDirectories).toContain(join(prefix, 'bin'));
    expect(unixDirectories).toContain(join(home, '.local', 'bin'));
    expect(unixDirectories).toContain('/usr/local/bin');
  });

  it('includes existence-probed pnpm and yarn homes and skips a failing npm probe', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-search-existence-'));
    roots.push(root);
    const home = join(root, 'home');
    await mkdir(join(home, '.local', 'share', 'pnpm'), { recursive: true });
    const directories = await desktopSearchDirectories({
      system: unixSystem(home),
      io: ioWithoutTools('linux', null)
    });
    expect(directories).toContain(join(home, '.local', 'share', 'pnpm'));
    expect(directories).not.toContain(join(home, '.yarn', 'bin'));
  });

  it('keeps the program directory first and deduplicates', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-search-program-'));
    roots.push(root);
    const directories = await desktopSearchDirectories({
      system: { ...unixSystem(root), env: { PATH: '/usr/bin' } },
      io: ioWithoutTools('linux', null),
      programDir: '/usr/bin'
    });
    expect(directories).toEqual(['/usr/bin', ...directories.slice(1)]);
    expect(directories.filter((entry) => entry === '/usr/bin').length).toBe(1);
  });
});

describe('registry user PATH (win32)', () => {
  const regOutput = (type: 'REG_SZ' | 'REG_EXPAND_SZ', value: string) =>
    ['\r\n', 'HKEY_CURRENT_USER\\Environment', `    Path    ${type}    ${value}`].join('\r\n');

  it('extracts the Path value line and reports its expandability', () => {
    expect(parseRegistryPathValue(regOutput('REG_EXPAND_SZ', '%SystemRoot%;C:\\x'))).toEqual({
      value: '%SystemRoot%;C:\\x',
      expandable: true
    });
    expect(parseRegistryPathValue(regOutput('REG_SZ', 'C:\\plain'))).toEqual({
      value: 'C:\\plain',
      expandable: false
    });
    expect(parseRegistryPathValue('HKEY_CURRENT_USER\\Environment\r\n')).toBeNull();
    expect(parseRegistryPathValue('ERROR: The system was unable to find')).toBeNull();
  });

  it('expands REG_EXPAND_SZ references against the injected environment, case-insensitively', () => {
    const env = { SystemRoot: 'C:\\Windows', userprofile: 'C:\\Users\\u' };
    expect(expandRegistryEnvStrings('%SystemRoot%;%USERPROFILE%\\npm', env)).toBe(
      'C:\\Windows;C:\\Users\\u\\npm'
    );
    // Unknown references stay literal and are skipped later by existence probing.
    expect(expandRegistryEnvStrings('%NOPE%\\bin', env)).toBe('%NOPE%\\bin');
  });

  it.skipIf(process.platform !== 'win32')(
    'appends registry directories the inherited process PATH lacks and deduplicates the rest',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'keeco-registry-'));
      roots.push(root);
      const inherited = join(root, 'in-path');
      const registryOnly = join(root, 'registry-only');
      const expandedHome = join(root, 'reg-user');
      await mkdir(registryOnly, { recursive: true });
      await mkdir(expandedHome, { recursive: true });
      const system: DiscoveryPlatform = {
        platform: 'win32',
        env: { PATH: `${inherited};C:\\Windows`, USERPROFILE: expandedHome },
        homedir: join(root, 'home'),
        cwd: root
      };
      const io: DiscoveryIo = {
        ...ioWithoutTools('win32'),
        runTool: async (command) =>
          command === 'reg'
            ? regOutput('REG_EXPAND_SZ', `${registryOnly};${inherited};%USERPROFILE%\\missing`)
            : null
      };
      const directories = await desktopSearchDirectories({ system, io });
      expect(directories.indexOf(inherited)).toBeLessThan(directories.indexOf(registryOnly));
      expect(directories.filter((entry) => entry === inherited).length).toBe(1);
      expect(directories).toContain(registryOnly);
      // REG_EXPAND_SZ expanded via the injected environment.
      expect(directories).toContain(join(expandedHome, 'missing'));
      expect(directories.some((entry) => entry.includes('%'))).toBe(false);
    }
  );

  it.skipIf(process.platform !== 'win32')(
    'finds a shim in a registry-only directory through the normal probe',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'keeco-registry-probe-'));
      roots.push(root);
      const registryOnly = join(root, 'npm-global');
      await mkdir(registryOnly, { recursive: true });
      await writeFile(
        join(registryOnly, 'codex.cmd'),
        '@ECHO off\r\nnode "%~dp0\\entry.js" %*\r\n'
      );
      const system: DiscoveryPlatform = {
        platform: 'win32',
        // The inherited process PATH does not know the npm-global directory.
        env: { PATH: join(root, 'stale-path') },
        homedir: join(root, 'home'),
        cwd: root
      };
      const io: DiscoveryIo = {
        ...ioWithoutTools('win32'),
        runTool: async (command, _args) =>
          command === 'reg'
            ? regOutput('REG_SZ', registryOnly)
            : command === 'where'
              ? null
              : JSON.stringify(join(root, 'unused-prefix'))
      };
      const directories = await desktopSearchDirectories({ system, io });
      const found = await probeExecutable({ name: 'codex', directories }, io, system);
      expect(found).toMatchObject({ found: true, source: 'directory' });
      expect(found.executable).toBe(join(registryOnly, 'codex.cmd'));
      expect(found.resolvedTarget).toBe(join(registryOnly, 'entry.js'));
    }
  );

  it.skipIf(process.platform !== 'win32')(
    'degrades to the process PATH when the registry query fails, without aborting the probe',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'keeco-registry-fail-'));
      roots.push(root);
      const inherited = join(root, 'in-path');
      await mkdir(inherited, { recursive: true });
      const system: DiscoveryPlatform = {
        platform: 'win32',
        env: { PATH: inherited, APPDATA: join(root, 'AppData', 'Roaming') },
        homedir: join(root, 'home'),
        cwd: root
      };
      for (const broken of [null, '', 'ERROR: access denied', 'no Path line here']) {
        const io: DiscoveryIo = {
          ...ioWithoutTools('win32'),
          runTool: async (command) => (command === 'reg' ? broken : null)
        };
        const directories = await desktopSearchDirectories({ system, io });
        expect(directories).toContain(inherited);
        expect(directories).toContain(join(root, 'AppData', 'Roaming', 'npm'));
      }
    }
  );
});

describe('DesktopExternalAgentDiscovery platform matrix', () => {
  const explicitCodex = (root: string, executable: string) => ({
    codex: {
      executable,
      home: join(root, 'profile'),
      workspaceRoot: join(root, 'work'),
      writable: false,
      timeoutMs: 1000
    },
    claudeCode: null,
    opencode: null,
    cursor: null,
    'deepseek-harness': null,
    openclaw: null,
    'hermes-agent': null,
    zcode: null,
    workbuddy: null
  });

  it.each(['win32', 'linux'] as const)(
    'reports the explicitly configured codex found on %s with the delegation gate intact',
    async (platform) => {
      const root = await mkdtemp(join(tmpdir(), `keeco-discovery-${platform}-`));
      roots.push(root);
      const executable = join(root, 'codex.cmd');
      await writeFile(executable, '@ECHO off\r\n');
      const discovery = new DesktopExternalAgentDiscovery(
        explicitCodex(root, executable),
        root,
        root,
        () => true,
        {
          cacheTtlMs: 0,
          system: platform === 'win32' ? win32System(root) : unixSystem(root)
        }
      );
      const entry = (await discovery.scan()).find((agent) => agent.provider === 'codex');
      expect(entry).toMatchObject({ installed: true });
      if (platform === 'win32') {
        expect(entry).toMatchObject({ state: 'unsupported', available: false });
        expect(entry?.message).toContain('已检测到');
      } else {
        expect(entry).toMatchObject({ state: 'available', available: true });
      }
    }
  );

  it('applies plugin changes immediately even when the installation scan is cached', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-discovery-plugin-'));
    roots.push(root);
    let enabled = true;
    const discovery = new DesktopExternalAgentDiscovery(
      explicitCodex(root, process.execPath),
      root,
      root,
      () => enabled,
      { system: unixSystem(root) }
    );
    await expect(discovery.require('codex')).resolves.toBeTruthy();
    enabled = false;
    await expect(discovery.require('codex')).rejects.toThrow('external_agent_disabled');
    enabled = true;
    await expect(discovery.require('codex')).resolves.toBeTruthy();
  });

  it('caches one scan for 60s and rescans when the cache is disabled', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-discovery-cache-'));
    roots.push(root);
    const executable = join(root, 'codex.cmd');
    await writeFile(executable, '@ECHO off\r\n');
    const configured = explicitCodex(root, executable);
    const cached = new DesktopExternalAgentDiscovery(configured, root, root, () => true, {
      cacheTtlMs: 60_000,
      system: win32System(root)
    });
    expect((await cached.scan()).find((agent) => agent.provider === 'codex')).toMatchObject({
      installed: true
    });
    await rm(executable);
    expect((await cached.scan()).find((agent) => agent.provider === 'codex')).toMatchObject({
      installed: true
    });
    expect(
      (await cached.scan({ refresh: true })).find((agent) => agent.provider === 'codex')
    ).toMatchObject({
      installed: false
    });
    const fresh = new DesktopExternalAgentDiscovery(configured, root, root, () => true, {
      cacheTtlMs: 0,
      system: win32System(root)
    });
    expect((await fresh.scan()).find((agent) => agent.provider === 'codex')).toMatchObject({
      installed: false,
      state: 'not-installed'
    });
  });
});

describe('Windows uninstall registry probe', () => {
  const iconPath = 'D:\\Software\\WorkBuddy\\WorkBuddy.exe';
  const regOutput = [
    '',
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\BFD312E9-1019-4F57-9F44-F86246833B50',
    '    DisplayName    REG_SZ    WorkBuddy 5.12.3',
    '    UninstallString    REG_SZ    "D:\\Software\\WorkBuddy\\Uninstall WorkBuddy.exe" /currentuser',
    '    DisplayVersion    REG_SZ    5.12.3',
    `    DisplayIcon    REG_SZ    ${iconPath},0`,
    '    NoModify    REG_DWORD    0x1',
    '',
    ''
  ].join('\r\n');

  it('parses the matching block: version, icon without index suffix, DWORD rows ignored', () => {
    expect(parseWindowsUninstallEntry(regOutput, 'WorkBuddy')).toEqual({
      displayName: 'WorkBuddy 5.12.3',
      version: '5.12.3',
      icon: iconPath
    });
  });

  it('falls back to the DisplayName suffix when DisplayVersion is absent', () => {
    const output = regOutput.replace('    DisplayVersion    REG_SZ    5.12.3\r\n', '');
    expect(parseWindowsUninstallEntry(output, 'WorkBuddy')?.version).toBe('5.12.3');
  });

  it('does not leak rows across key boundaries and rejects other products', () => {
    const blocks = [
      'HKEY_CURRENT_USER\\Software\\...\\Uninstall\\OtherApp',
      '    DisplayName    REG_SZ    OtherApp 1.0',
      '    DisplayVersion    REG_SZ    9.9.9',
      '',
      'HKEY_CURRENT_USER\\Software\\...\\Uninstall\\WorkBuddyKey',
      '    DisplayName    REG_SZ    WorkBuddy 5.12.3',
      `    DisplayIcon    REG_SZ    ${iconPath},0`,
      ''
    ].join('\r\n');
    expect(parseWindowsUninstallEntry(blocks, 'WorkBuddy')).toMatchObject({
      version: '5.12.3',
      icon: iconPath
    });
    expect(parseWindowsUninstallEntry(regOutput, 'ZCode')).toBeNull();
    expect(parseWindowsUninstallEntry('', 'WorkBuddy')).toBeNull();
  });

  it('verifies the installer-registered executable and its version floor', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-uninstall-'));
    roots.push(root);
    const exe = join(root, 'WorkBuddy.exe');
    await writeFile(exe, 'MZ');
    const io: DiscoveryIo = {
      ...nodeDiscoveryIo('win32'),
      runTool: async () => regOutput.replaceAll(iconPath, exe)
    };
    expect(
      await windowsDesktopAppInstallation('WorkBuddy', '5.8.3', io, win32System(root))
    ).toEqual({
      installed: true,
      verified: true,
      version: '5.12.3',
      expected: '5.8.3',
      resourceRoot: root
    });
    expect(
      await windowsDesktopAppInstallation('WorkBuddy', '99.0.0', io, win32System(root))
    ).toMatchObject({ installed: true, verified: false });
    expect(
      await windowsDesktopAppInstallation('WorkBuddy', '5.8.3', io, unixSystem(root))
    ).toBeNull();
    expect(
      await windowsDesktopAppInstallation(
        'WorkBuddy',
        '5.8.3',
        { ...io, runTool: async () => null },
        win32System(root)
      )
    ).toBeNull();
  });
});

describe('desktopSearchPath', () => {
  it.skipIf(process.platform !== 'win32')(
    'joins the shared directory conventions with the platform separator',
    async () => {
      const home = await mkdtemp(join(tmpdir(), 'keeco-searchpath-'));
      roots.push(home);
      const windows = await desktopSearchPath({
        system: {
          platform: 'win32',
          env: { PATH: 'C:\\Program Files\\app;' + join(home, 'bin') },
          homedir: home,
          cwd: home
        },
        io: ioWithoutTools('win32')
      });
      expect(windows.split(';')).toEqual([
        'C:\\Program Files\\app',
        join(home, 'bin'),
        join(home, 'AppData', 'Roaming', 'npm')
      ]);
      const unix = await desktopSearchPath({
        system: unixSystem(home),
        io: ioWithoutTools('linux')
      });
      // The injected home is a win32 temp path whose drive colon breaks a naive
      // split; assert on the joined convention entry instead.
      expect(unix).toContain(join(home, '.local', 'bin'));
    }
  );
});
