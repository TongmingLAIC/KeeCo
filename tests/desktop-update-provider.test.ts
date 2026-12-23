import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import updaterModule from 'electron-updater';
import { afterEach, expect, it, vi } from 'vitest';
import { createDesktopUpdates, downloadedUpdateDialog } from '../apps/desktop/src/updates.js';
import { SignedUpdateProvider } from '../apps/desktop/src/signed-update-provider.js';
import type { DesktopUpdateConfig } from '../apps/desktop/src/update-feed.js';

afterEach(() => vi.unstubAllGlobals());

it('defaults to later on Enter or Escape and only offers restart for automatic installation', () => {
  expect(downloadedUpdateDialog({ mode: 'automatic', version: '1.2.0' }, 'zh-CN')).toMatchObject({
    message: '新版本 1.2.0 已下载',
    buttons: ['重启更新', '稍后'],
    defaultId: 1,
    cancelId: 1
  });
  expect(downloadedUpdateDialog({ mode: 'manual', version: '1.2.0' }, 'en-US')).toMatchObject({
    buttons: ['Show Installer', 'Later'],
    defaultId: 1,
    cancelId: 1
  });
});

it('never polls or downloads the DMG channel for an Apple-distributed desktop app', async () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const download = vi.fn();
  const controller = await createDesktopUpdates({
    currentVersion: '0.0.17',
    packaged: true,
    acceptance: false,
    appleStore: true,
    resources: '/unused',
    changed: vi.fn(),
    confirmDownloaded: vi.fn(),
    prepareInstall: vi.fn(),
    recoverInstall: vi.fn(),
    downloadInstaller: download
  });
  controller.start();
  await controller.check();
  await controller.download();
  await controller.install();
  expect(controller.snapshot()).toMatchObject({
    phase: 'disabled',
    error: 'update_managed_by_apple'
  });
  expect(fetcher).not.toHaveBeenCalled();
  expect(download).not.toHaveBeenCalled();
  controller.stop();
});

it.each([
  ['stable', 'https://apps.apple.com/app/id12345678', 'App Store'],
  ['beta', 'https://testflight.apple.com/join/example1', 'TestFlight']
])(
  'checks the dedicated Mac %s channel and opens only the newer Apple release',
  async (channel, url, store) => {
    const resources = await mkdtemp(join(tmpdir(), 'keeco-mas-'));
    const origin = 'https://example.test';
    const openAppleStore = vi.fn();
    const downloadInstaller = vi.fn();
    const entry = {
      schemaVersion: 1,
      platform: 'macos',
      version: '1.0.0',
      channel,
      build: 12,
      url
    };
    const fetcher = vi.fn(async () => Response.json(entry));
    vi.stubGlobal('fetch', fetcher);
    try {
      await writeFile(
        join(resources, 'desktop-store-publisher.json'),
        JSON.stringify({ origin, channel, build: 12 })
      );
      const controller = await createDesktopUpdates({
        currentVersion: '1.0.0',
        packaged: true,
        acceptance: false,
        appleStore: true,
        resources,
        openAppleStore,
        changed: vi.fn(),
        confirmDownloaded: vi.fn(),
        prepareInstall: vi.fn(),
        recoverInstall: vi.fn(),
        downloadInstaller
      });
      expect((await controller.check()).phase).toBe('idle');
      expect(fetcher).toHaveBeenCalledWith(
        origin + '/downloads/desktop/channels/' + channel + '/macos.json',
        expect.anything()
      );
      entry.build++;
      entry.url = 'https://example.test/installer.dmg';
      expect((await controller.check()).phase).toBe('error');
      entry.url = url;
      expect(await controller.check()).toMatchObject({
        phase: 'available',
        mode: 'store',
        store,
        version: '1.0.0 (13)'
      });
      expect(openAppleStore).not.toHaveBeenCalled();
      await controller.download();
      expect(openAppleStore).toHaveBeenCalledExactlyOnceWith(url);
      expect(downloadInstaller).not.toHaveBeenCalled();
    } finally {
      await rm(resources, { recursive: true, force: true });
    }
  }
);

it('enables manual checks only with a bundled publisher and no signed channel configuration', async () => {
  const resources = await mkdtemp(join(tmpdir(), 'keeco-manual-publisher-'));
  const fetcher = vi.fn(
    async () => new Response(JSON.stringify({ schemaVersion: 1, downloads: [] }))
  );
  vi.stubGlobal('fetch', fetcher);
  const options = {
    currentVersion: '0.0.1-beta',
    packaged: true,
    acceptance: false,
    resources,
    changed: vi.fn(),
    confirmDownloaded: vi.fn(),
    prepareInstall: vi.fn(),
    recoverInstall: vi.fn(),
    downloadInstaller: vi.fn()
  };
  const file = join(resources, 'desktop-manual-publisher.json');
  const select = async () => {
    const controller = await createDesktopUpdates(options);
    return controller.check();
  };
  try {
    expect((await select()).phase).toBe('disabled');
    await writeFile(file, JSON.stringify({ origin: 'http://publisher.invalid', channel: 'beta' }));
    expect((await select()).phase).toBe('disabled');
    await writeFile(file, JSON.stringify({ origin: 'https://publisher.invalid', channel: 'beta' }));
    await writeFile(join(resources, 'desktop-update.json'), '{invalid');
    expect((await select()).phase).toBe('disabled');
    expect(fetcher).not.toHaveBeenCalled();
    await rm(join(resources, 'desktop-update.json'));
    const supported =
      ['darwin', 'win32', 'linux'].includes(process.platform) &&
      ['arm64', 'x64'].includes(process.arch);
    if (supported) {
      expect(await select()).toMatchObject({ phase: 'idle', mode: 'manual' });
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(
        'https://publisher.invalid/downloads/desktop/channels/beta/' +
          (process.platform === 'linux' ? 'linux' : 'downloads') +
          '.json',
        expect.objectContaining({ redirect: 'error', credentials: 'omit' })
      );
    } else {
      expect((await select()).phase).toBe('disabled');
      expect(fetcher).not.toHaveBeenCalled();
    }
  } finally {
    await rm(resources, { recursive: true, force: true });
  }
});

it.each([
  ['0.1.0-beta.2', '0.1.0-beta.3', '0.1.0-beta.1'],
  ['0.0.9-beta', '0.0.10-beta', '0.0.8-beta']
])(
  'uses real updater comparison from %s, refusing same/older versions and tampering',
  async (current, next, previous) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-updater-provider-'));
    try {
      const keys = generateKeyPairSync('ed25519');
      const config: DesktopUpdateConfig = {
        schemaVersion: 1,
        channel: 'beta',
        platform: 'win32',
        arch: 'x64',
        feedUrl: 'https://example.test/downloads/desktop/channels/beta/win32-x64.json',
        publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
      };
      const feed = (version: string) => {
        const payload = Buffer.from(
          JSON.stringify({
            schemaVersion: 1,
            channel: 'beta',
            platform: 'win32',
            arch: 'x64',
            updateInfo: {
              version,
              files: [
                {
                  url: `https://example.test/downloads/desktop/v${version}/KeeCo-${version}-win-x64.exe`,
                  size: 128,
                  sha512: Buffer.alloc(64, 1).toString('base64')
                }
              ]
            }
          })
        );
        return JSON.stringify({
          payload: payload.toString('base64'),
          signature: sign(null, payload, keys.privateKey).toString('base64')
        });
      };
      let response = feed(next);
      const fetcher = vi.fn(async () => new Response(response));
      vi.stubGlobal('fetch', fetcher);
      const updater = new updaterModule.NsisUpdater(null, {
        version: current,
        name: 'KeeCo isolated updater',
        isPackaged: true,
        appUpdateConfigPath: join(root, 'unused.yml'),
        userDataPath: root,
        baseCachePath: root,
        whenReady: async () => undefined,
        relaunch: vi.fn(),
        quit: vi.fn(),
        onQuit: vi.fn()
      });
      updater.autoDownload = false;
      updater.autoInstallOnAppQuit = false;
      updater.allowDowngrade = false;
      updater.logger = null;
      const provider = {
        provider: 'custom' as const,
        updateProvider: SignedUpdateProvider,
        config
      };
      updater.setFeedURL(provider);
      expect((await updater.checkForUpdates())?.isUpdateAvailable).toBe(true);
      response = feed(current);
      expect((await updater.checkForUpdates())?.isUpdateAvailable).toBe(false);
      response = feed(previous);
      expect((await updater.checkForUpdates())?.isUpdateAvailable).toBe(false);
      response = JSON.stringify({
        ...JSON.parse(feed(next)),
        signature: Buffer.alloc(64).toString('base64')
      });
      await expect(updater.checkForUpdates()).rejects.toThrow('update_signature_invalid');
      expect(fetcher).toHaveBeenCalledTimes(4);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
