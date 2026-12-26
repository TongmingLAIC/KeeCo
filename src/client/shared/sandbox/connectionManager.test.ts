import { describe, expect, it, vi } from 'vitest';

import type { ResolvedExperienceSurface } from './experience';
import { ConnectionManager, type AuthorizedStreamSocket } from './connectionManager';

export type FakeStreamSocket = AuthorizedStreamSocket & {
  url: string;
  closed: () => number;
  emit: (type: string, event?: Record<string, unknown>) => void;
  listenerCount: (type: string) => number;
};

/**
 * A socket double that can actually be opened, messaged, and closed. Callers
 * need those transitions to distinguish a live stream from a computed URL.
 */
export function createFakeStreamSocket(url: string): FakeStreamSocket {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  let closeCalls = 0;
  const socket: FakeStreamSocket = {
    url,
    readyState: 0,
    close: () => {
      closeCalls += 1;
    },
    closed: () => closeCalls,
    addEventListener: ((type: string, listener: (event: unknown) => void) => {
      const existing = listeners.get(type) ?? new Set();
      existing.add(listener);
      listeners.set(type, existing);
    }) as AuthorizedStreamSocket['addEventListener'],
    removeEventListener: ((type: string, listener: (event: unknown) => void) => {
      listeners.get(type)?.delete(listener);
    }) as AuthorizedStreamSocket['removeEventListener'],
    emit: (type, event = {}) => {
      for (const listener of listeners.get(type) ?? []) listener({ type, ...event });
    },
    listenerCount: (type) => listeners.get(type)?.size ?? 0
  };
  return socket;
}

const terminalSurface: ResolvedExperienceSurface = {
  id: 'terminal',
  kind: 'terminal',
  title: '终端',
  serviceName: 'tty',
  servicePath: '/ttyd',
  presentation: 'terminal_session'
};

describe('ConnectionManager', () => {
  it('applies exponential backoff with deterministic jitter and opens circuit', () => {
    let now = 1_000;
    const manager = new ConnectionManager({
      maxAttempts: 3,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
      now: () => now,
      random: () => 0.5
    });

    const first = manager.decideReconnect({
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: true
    });
    expect(first.allowed).toBe(true);
    expect(first.state).toBe('backoff');
    expect(first.delayMs).toBe(75);

    manager.recordFailure();
    manager.recordFailure();
    manager.recordFailure();
    const denied = manager.decideReconnect({
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: true
    });
    expect(denied.allowed).toBe(false);
    expect(denied.state).toBe('circuit_open');

    now += 2_000;
    manager.resetCircuit(true);
    const afterReset = manager.decideReconnect({
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: true
    });
    expect(afterReset.allowed).toBe(true);
  });

  it('stops reconnect when account disabled or sandbox stopped', () => {
    const manager = new ConnectionManager({
      maxAttempts: 5,
      baseDelayMs: 50,
      maxDelayMs: 500,
      random: () => 0
    });
    expect(
      manager.decideReconnect({
        accountActive: false,
        sessionAuthenticated: true,
        desiredRunning: true
      }).allowed
    ).toBe(false);
    expect(
      manager.decideReconnect({
        accountActive: true,
        sessionAuthenticated: true,
        desiredRunning: false
      }).allowed
    ).toBe(false);
  });

  it('coordinates a single leader across BroadcastChannel tabs', () => {
    const channels: Array<{
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null;
      postMessage: (data: unknown) => void;
    }> = [];
    class FakeBroadcastChannel {
      name: string;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(name: string) {
        this.name = name;
        channels.push(this);
      }
      postMessage(data: unknown) {
        for (const channel of channels) {
          if (channel !== this && channel.name === this.name && channel.onmessage) {
            channel.onmessage({ data } as MessageEvent);
          }
        }
      }
      close() {
        const index = channels.indexOf(this);
        if (index >= 0) channels.splice(index, 1);
      }
    }
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    const tabIDs = vi.spyOn(Math, 'random').mockReturnValueOnce(0.1).mockReturnValueOnce(0.9);
    let a: ConnectionManager | undefined;
    let b: ConnectionManager | undefined;
    try {
      a = new ConnectionManager({
        maxAttempts: 3,
        baseDelayMs: 100,
        maxDelayMs: 500,
        channelName: 'sandbox-conn',
        random: () => 0
      });
      b = new ConnectionManager({
        maxAttempts: 3,
        baseDelayMs: 100,
        maxDelayMs: 500,
        channelName: 'sandbox-conn',
        random: () => 0
      });

      const leaders = [a.isLeader(), b.isLeader()].filter(Boolean);
      expect(leaders.length).toBe(1);
    } finally {
      a?.dispose();
      b?.dispose();
      tabIDs.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('connects only through authorized ServiceRoute roots with browser-origin ws upgrade', () => {
    const sockets: FakeStreamSocket[] = [];
    const manager = new ConnectionManager({
      maxAttempts: 3,
      baseDelayMs: 10,
      maxDelayMs: 100,
      random: () => 0,
      createSocket: (url) => {
        const socket = createFakeStreamSocket(url);
        sockets.push(socket);
        return socket;
      }
    });

    const connected = manager.connectAuthorizedStream({
      launchTargetUrl: '/instances/rt-1/',
      surface: terminalSurface,
      pageOrigin: 'https://app.example',
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: true
    });
    expect(connected.ok).toBe(true);
    if (!connected.ok) throw new Error(connected.message);
    expect(connected.value.streamPath).toBe('/instances/rt-1/ttyd');
    expect(connected.value.socketUrl).toBe('wss://app.example/instances/rt-1/ttyd');
    expect(connected.value.protocol).toBe('websocket');
    expect(sockets).toHaveLength(1);

    const rejectedAbsolute = manager.connectAuthorizedStream({
      launchTargetUrl: 'https://evil.example/instances/rt-1/',
      surface: terminalSurface,
      pageOrigin: 'https://app.example',
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: true
    });
    expect(rejectedAbsolute.ok).toBe(false);

    const denied = manager.connectAuthorizedStream({
      launchTargetUrl: '/instances/rt-1/',
      surface: terminalSurface,
      pageOrigin: 'https://app.example',
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: false
    });
    expect(denied.ok).toBe(false);
    if (denied.ok) throw new Error('expected deny');
    expect(denied.code).toBe('reconnect_denied');

    manager.closeAuthorizedStream();
    expect(sockets[0]?.closed()).toBeGreaterThan(0);
    expect(manager.activeSocket()).toBeNull();
    manager.dispose();
  });

  it('localizes stream connection failures instead of leaking English diagnostics', () => {
    const manager = new ConnectionManager({
      maxAttempts: 3,
      baseDelayMs: 10,
      maxDelayMs: 100,
      random: () => 0
    });
    const denied = manager.connectAuthorizedStream({
      launchTargetUrl: '/instances/rt-1/',
      surface: terminalSurface,
      pageOrigin: 'https://app.example',
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: false
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.message).toContain('流连接当前不可用');
      expect(denied.message).not.toContain('reconnect denied');
    }
    const invalid = manager.connectAuthorizedStream({
      launchTargetUrl: '/instances/rt-1/',
      surface: terminalSurface,
      pageOrigin: 'not-a-url',
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: true
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.code).toBe('socket_url_invalid');
      expect(invalid.message).toContain('无法从工作区服务路径建立连接地址');
      expect(invalid.message).not.toContain('WebSocket');
    }
    manager.dispose();
  });

  it('records failure then allows reconnect after authorized circuit reset', () => {
    let now = 1_000;
    const manager = new ConnectionManager({
      maxAttempts: 1,
      baseDelayMs: 50,
      maxDelayMs: 200,
      now: () => now,
      random: () => 0,
      createSocket: createFakeStreamSocket
    });
    const first = manager.connectAuthorizedStream({
      launchTargetUrl: '/instances/rt-1/',
      surface: terminalSurface,
      pageOrigin: 'http://localhost:5174',
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: true
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.value.socketUrl).toBe('ws://localhost:5174/instances/rt-1/ttyd');
    }
    manager.recordFailure();
    const blocked = manager.connectAuthorizedStream({
      launchTargetUrl: '/instances/rt-1/',
      surface: terminalSurface,
      pageOrigin: 'http://localhost:5174',
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: true
    });
    expect(blocked.ok).toBe(false);
    now += 500;
    manager.resetCircuit(true);
    const again = manager.connectAuthorizedStream({
      launchTargetUrl: '/instances/rt-1/',
      surface: terminalSurface,
      pageOrigin: 'http://localhost:5174',
      accountActive: true,
      sessionAuthenticated: true,
      desiredRunning: true
    });
    expect(again.ok).toBe(true);
    manager.dispose();
  });
});
