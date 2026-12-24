import { EventEmitter } from 'node:events';
import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { DesktopUpdateController, type UpdatePort } from '../apps/desktop/src/update-controller.js';
import {
  parseUpdateConfig,
  verifyUpdateFeed,
  type DesktopUpdateConfig
} from '../apps/desktop/src/update-feed.js';

function harness() {
  const emitter = new EventEmitter();
  const port = Object.assign(emitter, {
    checkForUpdates: vi.fn(async () => {
      emitter.emit('update-available', { version: '0.1.0-beta.3' });
    }),
    downloadUpdate: vi.fn(async () => {
      emitter.emit('download-progress', { percent: 42 });
      emitter.emit('update-downloaded', { version: '0.1.0-beta.3' });
    }),
    quitAndInstall: vi.fn()
  });
  const prepare = vi.fn(async () => undefined);
  const recover = vi.fn(async () => undefined);
  const changed = vi.fn();
  const confirm = vi.fn(async () => true).mockResolvedValueOnce(false);
  const controller = new DesktopUpdateController(
    '0.1.0-beta.2',
    port as unknown as UpdatePort,
    changed,
    confirm,
    prepare,
    recover
  );
  return { port, prepare, recover, controller, changed, confirm };
}

describe('desktop update lifecycle', () => {
  it('checks without downloading, downloads only on request, drains before explicitly installing', async () => {
    const { port, prepare, controller, changed, confirm } = harness();
    await controller.install();
    expect(port.quitAndInstall).not.toHaveBeenCalled();
    await controller.check();
    expect(controller.snapshot().phase).toBe('available');
    expect(port.downloadUpdate).not.toHaveBeenCalled();
    await controller.download();
    expect(
      changed.mock.calls.some(([state]) => state.phase === 'downloading' && state.percent === 42)
    ).toBe(true);
    expect(controller.snapshot().phase).toBe('downloaded');
    expect(confirm).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        phase: 'downloaded',
        version: '0.1.0-beta.3',
        percent: 100
      })
    );
    expect(prepare).not.toHaveBeenCalled();
    expect(port.quitAndInstall).not.toHaveBeenCalled();
    await controller.check();
    expect(port.checkForUpdates).toHaveBeenCalledTimes(1);
    await controller.install();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(
      port.quitAndInstall.mock.invocationCallOrder[0]!
    );
    expect(port.quitAndInstall).toHaveBeenCalledWith(false, true);
    await controller.install();
    expect(port.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('only restarts once after the download confirmation and ignores a late answer on quit', async () => {
    for (const stop of [false, true]) {
      const { port, controller, prepare, confirm } = harness();
      const answer = Promise.withResolvers<boolean>();
      confirm.mockReset().mockReturnValue(answer.promise);
      await controller.check();
      const download = controller.download();
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
      await controller.install();
      await controller.download();
      expect(prepare).not.toHaveBeenCalled();
      if (stop) controller.stop();
      answer.resolve(true);
      await download;
      expect(confirm).toHaveBeenCalledOnce();
      expect(port.quitAndInstall).toHaveBeenCalledTimes(stop ? 0 : 1);
    }
  });

  it('deduplicates downloads and permits retry without losing the selected version', async () => {
    const { port, controller } = harness();
    await controller.check();
    let reject!: (reason: Error) => void;
    port.downloadUpdate.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, fail) => {
          reject = fail;
        })
    );
    const first = controller.download();
    await controller.download();
    expect(port.downloadUpdate).toHaveBeenCalledTimes(1);
    reject(new Error('private transport detail'));
    await first;
    expect(controller.snapshot()).toMatchObject({
      phase: 'error',
      retry: 'download',
      version: '0.1.0-beta.3',
      error: 'update_download_failed'
    });
    await controller.check();
    expect(port.checkForUpdates).toHaveBeenCalledTimes(1);
    await controller.download();
    expect(controller.snapshot().phase).toBe('downloaded');
  });

  it('refuses installation after a failed drain and recovers the current backend', async () => {
    const { controller, port, prepare, recover } = harness();
    await controller.check();
    await controller.download();
    prepare.mockRejectedValueOnce(new Error('drain failed'));
    await controller.install();
    expect(port.quitAndInstall).not.toHaveBeenCalled();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(controller.snapshot()).toMatchObject({ phase: 'error', retry: 'install' });
    await controller.install();
    expect(port.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('recovers asynchronous installer errors and never leaks raw errors', async () => {
    const { controller, port, recover } = harness();
    await controller.check();
    await controller.download();
    await controller.install();
    port.emit('error', new Error('/private/path'));
    await vi.waitFor(() => expect(controller.snapshot().error).toBe('update_install_failed'));
    expect(recover).toHaveBeenCalledOnce();
  });

  it('stops polling on shutdown and leaves development builds disabled', async () => {
    vi.useFakeTimers();
    try {
      const { controller, port } = harness();
      controller.start();
      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);
      expect(port.checkForUpdates).toHaveBeenCalledTimes(2);
      controller.stop();
      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);
      expect(port.checkForUpdates).toHaveBeenCalledTimes(2);
      const disabled = new DesktopUpdateController(
        'dev',
        null,
        vi.fn(),
        vi.fn(),
        vi.fn(),
        vi.fn(),
        'update_development_build'
      );
      disabled.start();
      await disabled.check();
      await disabled.download();
      await disabled.install();
      expect(disabled.snapshot().phase).toBe('disabled');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('authenticated update metadata', () => {
  const keys = generateKeyPairSync('ed25519');
  const config: DesktopUpdateConfig = {
    schemaVersion: 1,
    platform: 'win32',
    arch: 'x64',
    channel: 'beta',
    feedUrl: 'https://example.test/downloads/desktop/channels/beta/win32-x64.json',
    publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  };
  const release = () => ({
    schemaVersion: 1,
    platform: 'win32',
    arch: 'x64',
    channel: 'beta',
    updateInfo: {
      version: '0.1.0-beta.3',
      files: [
        {
          url: 'https://example.test/downloads/desktop/v0.1.0-beta.3/KeeCo-0.1.0-beta.3-win-x64.exe',
          size: 128,
          sha512: Buffer.alloc(64, 1).toString('base64')
        }
      ]
    }
  });
  const envelope = (value: unknown) => {
    const payload = Buffer.from(JSON.stringify(value));
    return JSON.stringify({
      payload: payload.toString('base64'),
      signature: sign(null, payload, keys.privateKey).toString('base64')
    });
  };
  it('accepts the pinned key, exact channel and platform', () => {
    expect(parseUpdateConfig(config, 'win32', 'x64')).toEqual(config);
    expect(verifyUpdateFeed(envelope(release()), config).version).toBe('0.1.0-beta.3');
  });
  it('rejects tampering, another key, architecture, channel and insecure configuration', () => {
    const raw = JSON.parse(envelope(release()));
    raw.payload = Buffer.from(JSON.stringify({ ...release(), arch: 'arm64' })).toString('base64');
    expect(() => verifyUpdateFeed(JSON.stringify(raw), config)).toThrow('update_signature_invalid');
    expect(() => verifyUpdateFeed(envelope(release()), { ...config, arch: 'arm64' })).toThrow();
    expect(() => verifyUpdateFeed(envelope(release()), { ...config, channel: 'stable' })).toThrow();
    expect(() =>
      verifyUpdateFeed(envelope(release()), {
        ...config,
        publicKey: generateKeyPairSync('ed25519')
          .publicKey.export({ type: 'spki', format: 'pem' })
          .toString()
      })
    ).toThrow();
    expect(() =>
      parseUpdateConfig({ ...config, feedUrl: 'http://example.test/feed' }, 'win32', 'x64')
    ).toThrow();
    expect(() =>
      parseUpdateConfig(
        {
          ...config,
          publicKey: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
        },
        'win32',
        'x64'
      )
    ).toThrow();
  });
  it('rejects off-origin executables and missing checksums even with a valid metadata signature', () => {
    const value = release();
    value.updateInfo.files[0]!.url = 'https://other.test/a.exe';
    expect(() => verifyUpdateFeed(envelope(value), config)).toThrow('update_metadata_invalid');
    value.updateInfo.files[0]!.url = release().updateInfo.files[0]!.url;
    value.updateInfo.files[0]!.sha512 = '';
    expect(() => verifyUpdateFeed(envelope(value), config)).toThrow('update_metadata_invalid');
  });
});
