import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DesktopBootstrapError,
  allocateLoopbackPort,
  dataRootLabel,
  desktopLayout,
  ensureDesktopDirectories,
  parseDesktopArgs,
  prepareDesktopConfig,
  readDesktopSettings,
  resolveDataRoot,
  summarizeDesktopConfig,
  writeDesktopSettings,
  writeJsonAtomically
} from '../apps/desktop/src/config-bootstrap.js';

/**
 * Desktop startup inputs (A05, Electron-free).
 *
 * Everything here runs before the backend exists, so a wrong value is a
 * startup failure rather than a degraded session. The assertions cover:
 *
 * 1. only the flags the host owns are parsed, with typed refusals for a
 *    missing/empty/negative value;
 * 2. the data root is absolute (argv > settings > default) and the renderer
 *    only ever sees a display label, never a host path;
 * 3. the layout maps every documented directory, the socket is short enough
 *    for a Unix socket (or a hashed pipe on Windows), and directories are 0700;
 * 4. the generated config is narrow — `127.0.0.1` only, a real port, an
 *    `identity.localOrigin` that matches it — and a broken template is
 *    refused before it is written;
 * 5. an existing config is used untouched, settings round-trip atomically,
 *    and a malformed settings file falls back to "no custom root".
 *
 * WRITTEN, NOT RUN: development freeze. A05 runs it during unified isolated
 * verification.
 */

const TEMPLATE = [
  'server:',
  '  host: 127.0.0.1',
  '  port: {{port}}',
  'identity:',
  "  localOrigin: 'http://127.0.0.1:{{port}}'",
  'storage:',
  '  dataRoot: {{dataRoot}}',
  ''
].join('\n');

function codeOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (error instanceof DesktopBootstrapError) return error.code;
    throw error;
  }
  throw new Error('expected a DesktopBootstrapError');
}

describe('parseDesktopArgs', () => {
  it('parses the host-owned flags and ignores everything else', () => {
    const parsed = parseDesktopArgs([
      'apps/desktop',
      '--data-root',
      '/tmp/root',
      '--backend-entry=/srv/local-entry.js',
      '--node-binary',
      '/opt/node/bin/node',
      '--startup-timeout-ms',
      '20000',
      '--drain-timeout-ms=9000',
      '--no-tray',
      '--acceptance',
      '--gin-unrelated'
    ]);
    expect(parsed).toEqual({
      dataRoot: '/tmp/root',
      backendEntry: '/srv/local-entry.js',
      nodeBinary: '/opt/node/bin/node',
      startupTimeoutMs: 20000,
      drainTimeoutMs: 9000,
      noTray: true,
      acceptance: true
    });
  });

  it('accepts --desktop-data-root as the alias and leaves unset flags null', () => {
    const parsed = parseDesktopArgs(['--desktop-data-root=/var/keeco']);
    expect(parsed.dataRoot).toBe('/var/keeco');
    expect(parsed.backendEntry).toBeNull();
    expect(parsed.nodeBinary).toBeNull();
    expect(parsed.startupTimeoutMs).toBeNull();
    expect(parsed.drainTimeoutMs).toBeNull();
    expect(parsed.noTray).toBe(false);
    expect(parsed.acceptance).toBe(false);
  });

  it('opens the browser on launch and keeps the existing tab on a development restart', () => {
    expect(parseDesktopArgs([]).devBrowser).toBeUndefined();
    expect(parseDesktopArgs(['--dev-browser=open']).devBrowser).toBe('open');
    expect(parseDesktopArgs(['--dev-browser=resume']).devBrowser).toBe('resume');
    for (const launch of ['open', 'resume']) {
      expect(parseDesktopArgs([`--dev-browser=${launch}`, '--with-desktop-window'])).toMatchObject({
        devBrowser: launch,
        withDesktopWindow: true
      });
    }
    expect(() => parseDesktopArgs(['--dev-browser=unexpected'])).toThrow(DesktopBootstrapError);
  });

  it('refuses a missing, empty or flag-shaped value', () => {
    expect(codeOf(() => parseDesktopArgs(['--data-root']))).toBe('desktop_arg_invalid');
    expect(codeOf(() => parseDesktopArgs(['--data-root=']))).toBe('desktop_arg_invalid');
    expect(codeOf(() => parseDesktopArgs(['--data-root', '--no-tray']))).toBe(
      'desktop_arg_invalid'
    );
    expect(codeOf(() => parseDesktopArgs(['--node-binary']))).toBe('desktop_arg_invalid');
  });

  it('refuses non-positive or non-integer timeouts', () => {
    for (const value of ['0', '-1', '1.5', 'soon']) {
      expect(codeOf(() => parseDesktopArgs(['--startup-timeout-ms', value]))).toBe(
        'desktop_arg_invalid'
      );
      expect(codeOf(() => parseDesktopArgs(['--drain-timeout-ms', value]))).toBe(
        'desktop_arg_invalid'
      );
    }
  });
});

describe('resolveDataRoot and its label', () => {
  it('prefers argv, then settings, then the default, and refuses a relative root', () => {
    expect(
      resolveDataRoot({ argvValue: '/a', settingsValue: '/b', defaultRoot: '/home/me/.keeco' })
    ).toEqual({ path: '/a', custom: true });
    expect(
      resolveDataRoot({ argvValue: null, settingsValue: '/b', defaultRoot: '/home/me/.keeco' })
    ).toEqual({ path: '/b', custom: true });
    expect(
      resolveDataRoot({ argvValue: null, settingsValue: null, defaultRoot: '/home/me/.keeco' })
    ).toEqual({ path: '/home/me/.keeco', custom: false });
    expect(
      resolveDataRoot({
        argvValue: '/home/me/.keeco',
        settingsValue: null,
        defaultRoot: '/home/me/.keeco'
      }).custom
    ).toBe(false);
    expect(
      codeOf(() =>
        resolveDataRoot({ argvValue: 'relative', settingsValue: null, defaultRoot: '/x' })
      )
    ).toBe('desktop_data_root_not_absolute');
  });

  it('renders a display label instead of the absolute host path', () => {
    expect(dataRootLabel('/Users/me', '/Users/me')).toBe('~');
    expect(dataRootLabel('/Users/me/.keeco', '/Users/me')).toBe('~/.keeco');
    expect(dataRootLabel('/Users/me/data/keeco', '/Users/me')).toBe('~/data/keeco');
    expect(dataRootLabel('/Volumes/External/keeco', '/Users/me')).toBe('…/keeco');
    expect(dataRootLabel('/', '/Users/me')).toBe('…//');
  });
});

describe('desktopLayout', () => {
  it('maps every documented directory under the data root', () => {
    const layout = desktopLayout('/tmp/keeco', 'darwin', '/tmp');
    expect(layout).toMatchObject({
      root: '/tmp/keeco',
      data: '/tmp/keeco/data',
      objects: '/tmp/keeco/objects',
      work: '/tmp/keeco/work',
      cache: '/tmp/keeco/cache',
      backups: '/tmp/keeco/backups',
      logs: '/tmp/keeco/logs',
      vault: '/tmp/keeco/vault',
      tmp: '/tmp/keeco/tmp',
      configPath: '/tmp/keeco/config.yaml',
      logPath: '/tmp/keeco/logs/backend.log',
      socketPath: '/tmp/keeco/run/host-control.sock',
      noncePath: '/tmp/keeco/run/host-control.nonce',
      statusPath: '/tmp/keeco/run/desktop-status.json'
    });
  });

  it('falls back to a hashed temp socket when the Unix path would be too long', () => {
    const root = `/${'a'.repeat(120)}`;
    const layout = desktopLayout(root, 'linux', '/tmp');
    const hash = createHash('sha256').update(root).digest('hex').slice(0, 12);
    expect(layout.socketPath).toBe(`/tmp/keeco-desktop-${hash}/host-control.sock`);
  });

  it('uses a hashed named pipe on Windows', () => {
    const root = 'C:\\Users\\me\\.keeco';
    const layout = desktopLayout(root, 'win32', 'C:\\Temp');
    const hash = createHash('sha256').update(root).digest('hex').slice(0, 16);
    expect(layout.socketPath).toBe(`\\\\.\\pipe\\keeco-desktop-${hash}`);
  });
});

describe('ensureDesktopDirectories', () => {
  let base: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'keeco-layout-'));
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('creates every directory 0700 on POSIX', async () => {
    const root = join(base, 'root');
    const layout = desktopLayout(root, 'darwin', base);
    await ensureDesktopDirectories(layout, 'darwin');
    for (const directory of [
      layout.root,
      layout.data,
      layout.objects,
      layout.work,
      layout.cache,
      layout.backups,
      layout.logs,
      layout.run,
      layout.vault,
      layout.tmp
    ]) {
      expect((await stat(directory)).isDirectory()).toBe(true);
      if (process.platform !== 'win32') {
        expect((await stat(directory)).mode & 0o777).toBe(0o700);
      }
    }
  });
});

describe('summarizeDesktopConfig', () => {
  const valid = [
    '# generated by the desktop host',
    'server:',
    '  host: 127.0.0.1',
    '  port: 4310',
    '',
    'identity:',
    "  localOrigin: 'http://127.0.0.1:4310'"
  ].join('\n');

  it('reads the generated shape and ignores comments and blank lines', () => {
    expect(summarizeDesktopConfig(valid)).toEqual({
      host: '127.0.0.1',
      port: 4310,
      localOrigin: 'http://127.0.0.1:4310'
    });
  });

  it('refuses a missing key, a public bind, a bad port and a drifting origin', () => {
    expect(() => summarizeDesktopConfig('server:\n  host: 127.0.0.1\n')).toThrow(
      DesktopBootstrapError
    );
    expect(
      codeOf(() => summarizeDesktopConfig(valid.replace('host: 127.0.0.1', 'host: 0.0.0.0')))
    ).toBe('desktop_config_invalid');
    expect(codeOf(() => summarizeDesktopConfig(valid.replace('port: 4310', 'port: 70000')))).toBe(
      'desktop_config_invalid'
    );
    expect(codeOf(() => summarizeDesktopConfig(valid.replace('port: 4310', 'port: abc')))).toBe(
      'desktop_config_invalid'
    );
    expect(
      codeOf(() =>
        summarizeDesktopConfig(valid.replace('http://127.0.0.1:4310', 'http://127.0.0.1:4311'))
      )
    ).toBe('desktop_config_mismatch');
  });

  it('refuses a shape it does not understand instead of guessing', () => {
    // Four-space indentation is not the generated shape.
    expect(
      codeOf(() =>
        summarizeDesktopConfig(
          'server:\n    host: 127.0.0.1\n    port: 4310\nidentity:\n    localOrigin: http://127.0.0.1:4310\n'
        )
      )
    ).toBe('desktop_config_invalid');
  });
});

describe('prepareDesktopConfig', () => {
  let base: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'keeco-config-'));
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('renders the actual shipping template on a clean first launch', async () => {
    const layout = desktopLayout(join(base, 'shipping-root'), 'darwin', base);
    await ensureDesktopDirectories(layout, 'darwin');
    const templateText = await readFile('apps/desktop/resources/config.desktop.yaml', 'utf8');
    const prepared = await prepareDesktopConfig({ layout, templateText, platform: 'darwin' });
    const written = await readFile(layout.configPath, 'utf8');
    expect(summarizeDesktopConfig(written).port).toBe(prepared.port);
    expect(written).toContain(`dataRoot: '${layout.root}'`);
    expect(written).not.toMatch(/\{\s*\{/);
    expect(written).toContain('database: null');
  });

  it('writes the template with the allocated port and data root on first run', async () => {
    const layout = desktopLayout(join(base, 'root'), 'darwin', base);
    await ensureDesktopDirectories(layout, 'darwin');
    const prepared = await prepareDesktopConfig({
      layout,
      templateText: TEMPLATE,
      platform: 'darwin'
    });
    expect(prepared.created).toBe(true);
    expect(prepared.origin).toBe(`http://127.0.0.1:${prepared.port}`);
    expect(Number.isInteger(prepared.port)).toBe(true);
    expect(prepared.port).toBeGreaterThan(0);
    expect(prepared.port).toBeLessThan(65536);

    const written = await readFile(layout.configPath, 'utf8');
    expect(summarizeDesktopConfig(written)).toEqual({
      host: '127.0.0.1',
      port: prepared.port,
      localOrigin: prepared.origin
    });
    expect(written).toContain(`dataRoot: '${layout.root}'`);
    if (process.platform !== 'win32') {
      expect((await stat(layout.configPath)).mode & 0o777).toBe(0o600);
    }
  });

  it('uses an existing valid config untouched', async () => {
    const layout = desktopLayout(join(base, 'root'), 'darwin', base);
    await mkdir(layout.root, { recursive: true });
    const existing = TEMPLATE.replaceAll('{{port}}', '4310').replaceAll('{{dataRoot}}', "'/x'");
    await writeFile(layout.configPath, existing, 'utf8');

    const prepared = await prepareDesktopConfig({
      layout,
      templateText: TEMPLATE,
      platform: 'darwin'
    });
    expect(prepared).toMatchObject({ created: false, port: 4310, origin: 'http://127.0.0.1:4310' });
    expect(await readFile(layout.configPath, 'utf8')).toBe(existing);
  });

  it('refuses a broken template before writing anything', async () => {
    const layout = desktopLayout(join(base, 'root'), 'darwin', base);
    const broken = TEMPLATE.split('\n')
      .filter((line) => !line.includes('localOrigin'))
      .join('\n');
    await expect(
      prepareDesktopConfig({ layout, templateText: broken, platform: 'darwin' })
    ).rejects.toBeInstanceOf(DesktopBootstrapError);
    await expect(readFile(layout.configPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('allocates a real ephemeral loopback port', async () => {
    const port = await allocateLoopbackPort();
    expect(Number.isInteger(port)).toBe(true);
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65536);
  });
});

describe('desktop settings', () => {
  let base: string;

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'keeco-settings-'));
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('round-trips an absolute custom root', async () => {
    const path = join(base, 'settings', 'desktop.json');
    await writeDesktopSettings(path, { v: 1, dataRoot: '/Users/me/custom' }, 'darwin');
    expect(await readDesktopSettings(path)).toEqual({ v: 1, dataRoot: '/Users/me/custom' });
    const text = await readFile(path, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    if (process.platform !== 'win32') {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
  });

  it('treats a missing, malformed or relative settings file as "no custom root"', async () => {
    const path = join(base, 'desktop.json');
    expect(await readDesktopSettings(path)).toEqual({ v: 1, dataRoot: null });

    for (const text of ['not json', '[]', '{"dataRoot":"relative/path"}', '{"dataRoot":42}']) {
      await writeFile(path, text, 'utf8');
      expect(await readDesktopSettings(path)).toEqual({ v: 1, dataRoot: null });
    }
  });

  it('writes JSON atomically with a trailing newline', async () => {
    const path = join(base, 'nested', 'status.json');
    await writeJsonAtomically(path, { ok: true }, 'darwin');
    expect(await readFile(path, 'utf8')).toBe('{\n  "ok": true\n}\n');
  });
});

it('persists the legacy notification pause with the existing local data root and language', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-companion-settings-'));
  try {
    const file = join(root, 'desktop-settings.json');
    const settings = {
      v: 1 as const,
      dataRoot: root,
      language: 'en-US' as const,
      companion: { quiet: true }
    };
    await writeDesktopSettings(file, settings, process.platform);
    expect(await readDesktopSettings(file)).toEqual(settings);
    // Preferences of the retired companion window are ignored, not treated as a corrupt record.
    await writeFile(
      file,
      JSON.stringify({
        ...settings,
        companion: { enabled: true, quiet: true, anchor: { x: -920, y: 420 } }
      })
    );
    expect((await readDesktopSettings(file)).companion).toEqual({ quiet: true });
    await writeFile(file, JSON.stringify({ ...settings, companion: { quiet: 'bad' } }));
    expect((await readDesktopSettings(file)).companion).toBeUndefined();
    expect((await readDesktopSettings(file)).dataRoot).toBe(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
