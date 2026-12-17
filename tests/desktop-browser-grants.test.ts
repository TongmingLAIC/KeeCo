import type { BrowserWindow } from 'electron';
import { expect, it, vi } from 'vitest';
import { NativeBrowserHost } from '../apps/desktop/src/native-browser.js';

vi.mock('electron', () => ({
  session: {
    fromPartition: () => ({
      on() {},
      webRequest: { onBeforeRequest() {} },
      setPermissionRequestHandler() {},
      setPermissionCheckHandler() {},
      async clearStorageData() {}
    })
  }
}));

it('only arms a browser timer for a live grant and checks expiry immediately on resume', async () => {
  vi.useFakeTimers();
  const host = new NativeBrowserHost(() => ({ isDestroyed: () => false }) as BrowserWindow);
  const identity = {
    resourceId: '0195166b-010d-7b65-b295-65bb26d391fa',
    activationId: '0195166b-010d-7b65-b295-65bb26d391fb'
  };
  const grant = (ms: number) =>
    host.request({ action: 'grant', ...identity, interactive: true, expiresAt: Date.now() + ms });
  try {
    expect(vi.getTimerCount()).toBe(0);
    // Leave guest attachment pending so no CDP socket is opened.
    const opening = expect(host.request({ action: 'open', ...identity })).rejects.toThrow(
      'native_browser_closed'
    );
    await Promise.resolve();
    const attachedTimers = vi.getTimerCount();
    await grant(1000);
    vi.advanceTimersByTime(800);
    await grant(2000);
    expect(vi.getTimerCount()).toBe(attachedTimers + 1);
    vi.advanceTimersByTime(1999);
    expect(host.pages()[0]?.expiresAt).toBe(Date.now() + 1);
    vi.advanceTimersByTime(1);
    expect(host.pages()[0]?.expiresAt).toBe(0);
    expect(vi.getTimerCount()).toBe(attachedTimers);

    await grant(60_000);
    expect(host.pages()[0]?.expiresAt).toBe(Date.now() + 10_000);
    vi.setSystemTime(Date.now() + 15_000);
    host.expireGrants();
    expect(host.pages()[0]?.expiresAt).toBe(0);
    expect(vi.getTimerCount()).toBe(attachedTimers);
    await grant(1000);
    await host.request({ action: 'inhibit', resourceId: identity.resourceId });
    expect(vi.getTimerCount()).toBe(attachedTimers);
    await grant(1000);
    await host.request({ action: 'close', ...identity });
    await opening;
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await host.dispose();
    vi.useRealTimers();
  }
});
