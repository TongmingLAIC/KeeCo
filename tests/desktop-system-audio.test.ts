import { describe, expect, it, vi } from 'vitest';
import type { Session, WebContents } from 'electron';
import { installSystemAudio, supportsSystemAudio } from '../apps/desktop/src/system-audio.js';
import { installSessionGuards } from '../apps/desktop/src/window-security.js';
import { bindSystemAudio } from '../apps/api/src/desktop-system-audio.js';
vi.mock('electron', () => ({ shell: {} }));

describe('desktop system audio boundary', () => {
  it('advertises only supported and configured platforms', () => {
    expect(supportsSystemAudio('win32', '10.0', false)).toBe(true);
    expect(supportsSystemAudio('darwin', '14.2', true)).toBe(true);
    expect(supportsSystemAudio('darwin', '26.0', true)).toBe(true);
    for (const [platform, version, packaged] of [
      ['darwin', '14.1', true],
      ['darwin', '26.0', false],
      ['linux', '6.0', true]
    ] as const)
      expect(supportsSystemAudio(platform, version, packaged)).toBe(false);
  });

  it('requires the live trusted main frame, audio, video and a user gesture', async () => {
    const origin = 'http://127.0.0.1:4310';
    const frame = { url: origin, parent: null };
    let enabled = true;
    const authorize = vi.fn(async () => true);
    let destroyed = false;
    let currentOrigin: string | null = origin;
    const contents = {
      mainFrame: frame,
      getURL: () => origin,
      isDestroyed: () => destroyed
    } as unknown as WebContents;
    let display!: Parameters<Session['setDisplayMediaRequestHandler']>[0];
    let request!: Parameters<Session['setPermissionRequestHandler']>[0];
    let check!: Parameters<Session['setPermissionCheckHandler']>[0];
    const session = {
      setDisplayMediaRequestHandler: (value: typeof display) => {
        display = value;
      },
      setPermissionRequestHandler: (value: typeof request) => {
        request = value;
      },
      setPermissionCheckHandler: (value: typeof check) => {
        check = value;
      },
      on: vi.fn()
    } as unknown as Session;
    const trusted = installSystemAudio(
      session,
      () => contents,
      () => currentOrigin,
      () => enabled,
      authorize
    );
    installSessionGuards(session, () => currentOrigin, trusted);
    const base = {
      frame,
      securityOrigin: origin,
      audioRequested: true,
      videoRequested: true,
      userGesture: true
    };
    const grant = (override: object = {}) =>
      new Promise((resolve) => display!({ ...base, ...override } as never, resolve));
    expect(await grant()).toEqual({ video: frame, audio: 'loopback' });
    for (const override of [
      { frame: null },
      { frame: { ...frame } },
      { userGesture: false },
      { audioRequested: false },
      { videoRequested: false },
      { securityOrigin: 'https://outside.test' }
    ])
      expect(await grant(override)).toEqual({});
    enabled = false;
    expect(await grant()).toEqual({});
    enabled = true;
    destroyed = true;
    expect(await grant()).toEqual({});
    destroyed = false;
    currentOrigin = null;
    expect(await grant()).toEqual({});
    expect(authorize).toHaveBeenCalledOnce();
    currentOrigin = origin;
    authorize.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('unavailable'));
    expect(await grant()).toEqual({});
    expect(await grant()).toEqual({});
    const pending = grant();
    currentOrigin = null;
    expect(await pending).toEqual({});
    currentOrigin = origin;
    const callback = vi.fn();
    request!(contents, 'display-capture', callback, {
      requestingUrl: origin,
      isMainFrame: true
    } as never);
    expect(callback).toHaveBeenLastCalledWith(true);
    request!(contents, 'media', callback, {
      requestingUrl: origin,
      isMainFrame: true,
      mediaTypes: []
    } as never);
    expect(callback).toHaveBeenLastCalledWith(true);
    for (const details of [
      { requestingUrl: origin, isMainFrame: false, mediaTypes: [] },
      { requestingUrl: 'https://outside.test', isMainFrame: true, mediaTypes: [] },
      { requestingUrl: origin, isMainFrame: true, mediaTypes: ['video'] },
      { requestingUrl: origin, isMainFrame: true, mediaTypes: ['audio', 'video'] },
      { requestingUrl: origin, isMainFrame: true }
    ]) {
      request!(contents, 'media', callback, details as never);
      expect(callback).toHaveBeenLastCalledWith(false);
    }
    enabled = false;
    request!(contents, 'media', callback, {
      requestingUrl: origin,
      isMainFrame: true,
      mediaTypes: []
    } as never);
    expect(callback).toHaveBeenLastCalledWith(false);
    request!(contents, 'media', callback, {
      requestingUrl: origin,
      isMainFrame: true,
      mediaTypes: ['audio']
    } as never);
    expect(callback).toHaveBeenLastCalledWith(true);
    enabled = true;
    request!(contents, 'display-capture', callback, {
      requestingUrl: origin,
      isMainFrame: false
    } as never);
    expect(callback).toHaveBeenLastCalledWith(false);
    expect(check!(contents, 'display-capture', origin, { isMainFrame: true } as never)).toBe(true);
    expect(
      check!({ ...contents } as WebContents, 'display-capture', origin, {
        isMainFrame: true
      } as never)
    ).toBe(false);
    expect(
      check!(contents, 'media', origin, { isMainFrame: true, mediaType: 'video' } as never)
    ).toBe(false);
  });

  it('checks installation on demand and rejects a grant spanning a restart', async () => {
    let enabled = true;
    let stop!: () => void;
    let change!: () => void;
    const publish = vi.fn();
    const acquire = vi.fn().mockResolvedValue({
      signal: new AbortController().signal,
      assert: vi.fn()
    });
    const audio = bindSystemAudio(
      {
        enabled: () => enabled,
        acquire,
        onStop(fn) {
          stop = fn;
          return vi.fn();
        },
        onChange(fn) {
          change = fn;
          return vi.fn();
        }
      },
      publish
    );
    expect(publish).toHaveBeenLastCalledWith(true);
    expect(acquire).not.toHaveBeenCalled();
    const pending = audio.authorize();
    expect(acquire).toHaveBeenCalledWith('system.audio.capture');
    enabled = false;
    stop();
    expect(publish).toHaveBeenLastCalledWith(false);
    expect(await audio.authorize()).toBe(false);
    expect(acquire).toHaveBeenCalledOnce();
    enabled = true;
    change();
    expect(publish).toHaveBeenLastCalledWith(true);
    expect(await pending).toBe(false);
    expect(await audio.authorize()).toBe(true);
    acquire.mockRejectedValueOnce(new Error('unavailable'));
    expect(await audio.authorize()).toBe(false);
    audio.close();
    expect(publish).toHaveBeenLastCalledWith(false);
  });
});
