import { describe, expect, it, vi } from 'vitest';
import { selectManualRelease as select } from '../apps/desktop/src/manual-update.js';
import { DesktopUpdateController } from '../apps/desktop/src/update-controller.js';

const publisher = {
  origin: 'https://publisher.invalid',
  channel: 'beta' as const,
  mobilePlatforms: []
};
const selectManualRelease = (catalog: unknown, version: string, platform: string, arch: string) =>
  select(catalog, version, platform, arch, publisher);

const entry = (version = '0.1.0-beta.5', arch = 'arm64') => ({
  platform: 'darwin',
  arch,
  version,
  url: `${publisher.origin}/downloads/desktop/v${version}/KeeCo-${version}-mac-${arch}.dmg`,
  sha256: 'a'.repeat(64),
  bytes: 4096
});
const catalog = (...downloads: unknown[]) => ({ schemaVersion: 1, downloads });

describe('manual installer updates without a signed auto-install channel', () => {
  it('selects only a newer compatible version, with numeric prerelease ordering', () => {
    expect(selectManualRelease(catalog(entry()), '0.1.0-beta.4', 'darwin', 'arm64')?.version).toBe(
      '0.1.0-beta.5'
    );
    expect(selectManualRelease(catalog(entry()), '0.1.0-beta.5', 'darwin', 'arm64')).toBeNull();
    expect(selectManualRelease(catalog(entry()), '0.1.0-beta.10', 'darwin', 'arm64')).toBeNull();
    expect(
      selectManualRelease(catalog(entry('0.1.0-beta.10')), '0.1.0-beta.9', 'darwin', 'arm64')
    ).not.toBeNull();
    expect(selectManualRelease(catalog(entry()), '0.0.9', 'darwin', 'arm64')).toBeNull();
    expect(selectManualRelease(catalog(entry()), '0.1.0-beta.4', 'win32', 'x64')).toBeNull();
  });
  it('rejects malformed catalogs, duplicate targets and redirected/foreign installer paths', () => {
    for (const value of [
      null,
      catalog(null),
      catalog(entry(), entry()),
      catalog({ ...entry(), version: '../escape' }),
      catalog({ ...entry(), url: 'https://evil.test/KeeCo.dmg' }),
      catalog({ ...entry(), url: entry().url + '?redirect=evil' }),
      catalog({ ...entry(), url: entry().url.replace('mac-arm64', 'mac-x64') })
    ])
      expect(() => selectManualRelease(value, '0.1.0-beta.4', 'darwin', 'arm64')).toThrow();
  });
  it('checks at startup, downloads the selected installer only on click and never auto-installs', async () => {
    vi.useFakeTimers();
    const selected = entry();
    const check = vi.fn(async () => selected);
    const reveal = vi.fn(async () => undefined);
    const open = vi.fn(async () => reveal);
    const confirm = vi.fn(async () => false);
    const prepare = vi.fn();
    const controller = new DesktopUpdateController(
      '0.1.0-beta.4',
      null,
      vi.fn(),
      confirm,
      prepare,
      vi.fn(),
      null,
      { check, download: open }
    );
    try {
      controller.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.snapshot()).toMatchObject({
        phase: 'available',
        mode: 'manual',
        version: selected.version
      });
      expect(open).not.toHaveBeenCalled();
      await controller.install();
      expect(prepare).not.toHaveBeenCalled();
      await controller.download();
      expect(open).toHaveBeenCalledExactlyOnceWith(selected, expect.any(Function));
      expect(controller.snapshot()).toMatchObject({ phase: 'available', percent: 100 });
      expect(confirm).toHaveBeenCalledOnce();
      expect(reveal).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(check).toHaveBeenCalledTimes(2);
      await controller.download();
      expect(reveal).toHaveBeenCalledOnce();
      expect(open).toHaveBeenCalledOnce();
      expect(prepare).not.toHaveBeenCalled();
      controller.stop();
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(check).toHaveBeenCalledTimes(2);
    } finally {
      controller.stop();
      vi.useRealTimers();
    }
  });
  it('recovers network and download failures without exposing internal errors', async () => {
    const check = vi.fn().mockRejectedValueOnce(new Error('private')).mockResolvedValue(entry());
    const open = vi.fn().mockRejectedValueOnce(new Error('private')).mockResolvedValue(vi.fn());
    const controller = new DesktopUpdateController(
      '0.1.0-beta.4',
      null,
      vi.fn(),
      vi.fn(async () => false),
      vi.fn(),
      vi.fn(),
      null,
      { check, download: open }
    );
    await controller.check();
    expect(controller.snapshot()).toMatchObject({
      phase: 'error',
      retry: 'check',
      error: 'update_check_failed'
    });
    await controller.check();
    await controller.download();
    expect(controller.snapshot()).toMatchObject({
      phase: 'error',
      retry: 'download',
      error: 'update_download_failed'
    });
    await controller.download();
    expect(controller.snapshot().phase).toBe('available');
  });
});

it('keeps Linux package formats separate and reads the release notes from the selected update', () => {
  const linux = (format: 'deb' | 'AppImage') => ({
    ...entry('1.0.0'),
    platform: 'linux',
    url: publisher.origin + '/downloads/desktop/v1.0.0/KeeCo-1.0.0-linux-arm64.' + format,
    acceptance: 'tested',
    format,
    notes: 'New version'
  });
  const value = catalog(linux('deb'), linux('AppImage'));
  expect(select(value, '0.9.0', 'linux', 'arm64', publisher, 'deb')).toMatchObject({
    url: linux('deb').url,
    notes: 'New version'
  });
  expect(select(value, '0.9.0', 'linux', 'arm64', publisher, 'AppImage')?.url).toBe(
    linux('AppImage').url
  );
  expect(select(value, '1.1.0', 'linux', 'arm64', publisher, 'deb')).toBeNull();
  expect(() =>
    select(
      catalog({ ...linux('deb'), url: linux('AppImage').url }),
      '0.9.0',
      'linux',
      'arm64',
      publisher,
      'deb'
    )
  ).toThrow();
});

it('only reveals complete installer bytes with the selected digest, and reports progress', async () => {
  const { EventEmitter } = await import('node:events');
  const { createHash } = await import('node:crypto');
  const { mkdtemp, readFile, readdir, rm } = await import('node:fs/promises');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { saveInstaller } = await import('../apps/desktop/src/installer-download.js');
  const root = await mkdtemp(join(tmpdir(), 'keeco-installer-'));
  const release = {
    ...entry(),
    bytes: 4,
    sha256: createHash('sha256').update('good').digest('hex')
  };
  let data = 'good';
  const partition = Object.assign(new EventEmitter(), {
    webRequest: { onBeforeRequest: vi.fn(), onHeadersReceived: vi.fn() }
  });
  const contents = {
    session: partition,
    async loadURL(url: string) {
      const respond = vi.fn();
      partition.webRequest.onHeadersReceived.mock.lastCall![0]({ statusCode: 302 }, respond);
      expect(respond).toHaveBeenCalledWith({ cancel: true });
      partition.webRequest.onHeadersReceived.mock.lastCall![0]({ statusCode: 200, url }, respond);
      expect(respond).toHaveBeenLastCalledWith({
        responseHeaders: expect.objectContaining({ 'Content-Disposition': ['attachment'] })
      });
      const item = Object.assign(new EventEmitter(), {
        getURL: () => url,
        getURLChain: () => [url],
        getTotalBytes: () => data.length,
        getReceivedBytes: () => data.length,
        setSavePath: (path: string) => writeFileSync(path, data)
      });
      partition.emit('will-download', {}, item);
      item.emit('updated');
      item.emit('done', {}, 'completed');
    }
  };
  const progress = vi.fn();
  const save = () =>
    saveInstaller(contents as unknown as import('electron').WebContents, root, release, progress);
  try {
    const path = await save();
    expect(progress).toHaveBeenCalledWith(99);
    expect(await readFile(path, 'utf8')).toBe('good');
    data = 'fake';
    await expect(save()).rejects.toThrow('installer_hash_mismatch');
    const files = await readdir(root, { recursive: true });
    expect(files.filter((file) => file.endsWith('.dmg'))).toHaveLength(1);
    expect(files.some((file) => file.endsWith('.partial'))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
