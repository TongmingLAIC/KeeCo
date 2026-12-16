import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiRequest } from '../api/client';
import {
  setPresenceLocationHrefReaderForTest,
  useLoginDevicePresence
} from './useLoginDevicePresence';

vi.mock('../api/client', () => ({ apiRequest: vi.fn() }));

/**
 * The iPhone 15 Plus white-screen regression, pinned. The WK host serves the
 * app from capacitor://localhost; the presence hook used to construct
 * `new WebSocket(new URL(..., window.location.href))` whose protocol was
 * flipped to ws:, and that constructor throws a SYNCHRONOUS SyntaxError on
 * custom application schemes. Escaping through the post-auth effect it
 * unmounted the React root while the native runtime was perfectly healthy.
 *
 * Fix under test, in order of defense:
 *  - a native bridge carrier (any document scheme, including the HTTPS-served
 *    WebView of other containers) never opens the socket at all — there is no
 *    webpage presence server there;
 *  - a non-http(s) document protocol never reaches URL/WebSocket allocation;
 *  - a synchronous construction refusal is contained inside the effect and
 *    never retries toward the refused origin;
 *  - real web origins (http/https) keep the exact previous heartbeat: ws/wss
 *    URL derivation, revalidation on close, backoff reconnect, disposal.
 *
 * jsdom's window.location is sealed (non-configurable), so document schemes
 * are injected through the module's test-only href reader seam — the same
 * pattern the telemetry fix adopted for its protocol reader.
 */

class FakeWebSocket {
  static constructed: string[] = [];
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;

  constructor(url: string | URL) {
    this.url = String(url);
    FakeWebSocket.constructed.push(this.url);
    FakeWebSocket.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.constructed = [];
  FakeWebSocket.instances = [];
  vi.mocked(apiRequest).mockReset().mockResolvedValue({});
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
  setPresenceLocationHrefReaderForTest(null);
});

describe('useLoginDevicePresence carrier and scheme refusal', () => {
  it('refuses a custom-scheme document without any socket, API call, or retry', async () => {
    setPresenceLocationHrefReaderForTest(() => 'capacitor://localhost/');
    renderHook(() => useLoginDevicePresence(true));
    expect(FakeWebSocket.constructed).toEqual([]);
    expect(apiRequest).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(FakeWebSocket.constructed).toEqual([]);
    expect(apiRequest).not.toHaveBeenCalled();
  });

  it('refuses a live native carrier on an HTTPS document even when the /me marker is absent', async () => {
    // The hook argument is already `true` here — this pins the independent
    // second line of defense for an older /me projection (or any future
    // regression) that forgets the unavailableFeatures marker.
    setPresenceLocationHrefReaderForTest(() => 'https://localhost/app');
    vi.stubGlobal('__keecoNativeBridge', {
      request: () => new Promise(() => undefined)
    });
    renderHook(() => useLoginDevicePresence(true));
    expect(FakeWebSocket.constructed).toEqual([]);
    expect(apiRequest).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(FakeWebSocket.constructed).toEqual([]);
    expect(apiRequest).not.toHaveBeenCalled();
  });

  it('does nothing while signed out', () => {
    renderHook(() => useLoginDevicePresence(false));
    expect(FakeWebSocket.constructed).toEqual([]);
    expect(apiRequest).not.toHaveBeenCalled();
  });
});

describe('useLoginDevicePresence synchronous construction containment', () => {
  it('contains a throwing WebSocket constructor without crashing the effect or retrying', async () => {
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor() {
          // The exact WK WebView failure shape on custom schemes.
          throw new SyntaxError("The URL 'ws://localhost/api/...' is invalid");
        }
      }
    );
    expect(() => renderHook(() => useLoginDevicePresence(true))).not.toThrow();
    expect(apiRequest).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    // No onclose ever fired (no socket exists), so no revalidation and no
    // retry loop toward the refused origin.
    expect(apiRequest).not.toHaveBeenCalled();
  });
});

describe('useLoginDevicePresence web heartbeat preserved', () => {
  it('moves the heartbeat to the new account even if the page stayed signed in', () => {
    const view = renderHook((id: string) => useLoginDevicePresence(true, id), {
      initialProps: 'first'
    });
    const first = FakeWebSocket.instances[0]!;
    view.rerender('second');
    expect(first.closed).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(2);
    act(() => first.onclose?.());
    expect(apiRequest).not.toHaveBeenCalled();
  });

  it('derives ws from an http origin', () => {
    // Default jsdom location is http://localhost/ (the real reader).
    renderHook(() => useLoginDevicePresence(true));
    expect(FakeWebSocket.constructed).toEqual(['ws://localhost/api/v1/account/devices/presence']);
  });

  it('derives wss from an https origin', () => {
    setPresenceLocationHrefReaderForTest(() => 'https://cloud.example.cn/base');
    renderHook(() => useLoginDevicePresence(true));
    expect(FakeWebSocket.constructed).toEqual([
      'wss://cloud.example.cn/api/v1/account/devices/presence'
    ]);
  });

  it('revalidates on close, then reconnects with the previous delay', async () => {
    renderHook(() => useLoginDevicePresence(true));
    const first = FakeWebSocket.instances[0]!;
    act(() => {
      first.onopen?.();
    });
    act(() => {
      first.onclose?.();
    });
    // A close revalidates the device against the server BEFORE reconnecting.
    expect(apiRequest).toHaveBeenCalledWith('/api/v1/account/devices');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(FakeWebSocket.constructed).toEqual([
      'ws://localhost/api/v1/account/devices/presence',
      'ws://localhost/api/v1/account/devices/presence'
    ]);
  });

  it('still revalidates (and waits the long interval) when the session was revoked', async () => {
    vi.mocked(apiRequest).mockRejectedValueOnce(new Error('401'));
    renderHook(() => useLoginDevicePresence(true));
    act(() => {
      FakeWebSocket.instances[0]!.onclose?.();
    });
    expect(apiRequest).toHaveBeenCalledWith('/api/v1/account/devices');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_999);
    });
    expect(FakeWebSocket.constructed).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(FakeWebSocket.constructed).toHaveLength(2);
  });

  it('disposal closes the socket and cancels a pending reconnect', async () => {
    const view = renderHook(() => useLoginDevicePresence(true));
    const first = FakeWebSocket.instances[0]!;
    act(() => {
      first.onclose?.();
    });
    view.unmount();
    expect(first.closed).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(FakeWebSocket.constructed).toHaveLength(1);
    expect(apiRequest).toHaveBeenCalledTimes(1);
  });
});
