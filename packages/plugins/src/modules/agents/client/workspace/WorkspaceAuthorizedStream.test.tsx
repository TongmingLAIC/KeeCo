import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedExperienceSurface } from '@keeco/shared/sandbox/experience';

import { WorkspaceAuthorizedStream } from './WorkspaceAuthorizedStream';

const terminalSurface: ResolvedExperienceSurface = {
  id: 'terminal',
  kind: 'terminal',
  title: '终端',
  serviceName: 'tty',
  servicePath: '/ttyd',
  presentation: 'terminal_session'
};

type Listener = (event: unknown) => void;

/**
 * Stands in for the browser WebSocket so the test can drive open / message /
 * close explicitly. The component must observe those transitions rather than
 * assume the connection worked because a URL resolved.
 */
class ScriptedSocket {
  static instances: ScriptedSocket[] = [];

  readyState = 0;
  closeCalls = 0;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(readonly url: string) {
    ScriptedSocket.instances.push(this);
  }

  addEventListener(type: string, listener: Listener) {
    const existing = this.listeners.get(type) ?? new Set<Listener>();
    existing.add(listener);
    this.listeners.set(type, existing);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  close() {
    this.closeCalls += 1;
  }

  emit(type: string, event: Record<string, unknown> = {}) {
    act(() => {
      for (const listener of this.listeners.get(type) ?? []) listener({ type, ...event });
    });
  }
}

function renderStream(onActivity = vi.fn()) {
  vi.stubGlobal('WebSocket', ScriptedSocket);
  render(
    <WorkspaceAuthorizedStream
      title="终端"
      surface={terminalSurface}
      launchTargetUrl="/instances/rt-1/"
      desiredRunning
      onActivity={onActivity}
    />
  );
  const socket = ScriptedSocket.instances.at(-1);
  if (!socket) throw new Error('no socket was opened');
  return { socket, onActivity };
}

beforeEach(() => {
  // The root vitest config does not enable globals, so React Testing Library's
  // automatic cleanup and act environment are opt-in per file.
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  cleanup();
  ScriptedSocket.instances = [];
  vi.unstubAllGlobals();
});

describe('WorkspaceAuthorizedStream', () => {
  it('treats the connection as successful only after the socket opens', async () => {
    const { socket, onActivity } = renderStream();
    // Before open the panel must not claim a live connection, and it must not
    // report activity: recording success at URL-resolution time is what kept
    // the reconnect circuit breaker permanently closed.
    expect(await screen.findByText('连接中')).toBeTruthy();
    expect(onActivity).not.toHaveBeenCalled();

    socket.emit('open');

    expect(await screen.findByText('已连接')).toBeTruthy();
    await waitFor(() => expect(onActivity).toHaveBeenCalledTimes(1));
  });

  it('renders streamed output instead of the socket URL', async () => {
    const { socket } = renderStream();
    expect(screen.queryByText(/wss?:\/\//)).toBeNull();

    socket.emit('open');
    socket.emit('message', { data: 'build started\nbuild finished' });

    const output = await screen.findByLabelText('终端 输出');
    expect(output.textContent).toContain('build started');
    expect(output.textContent).toContain('build finished');
  });

  it('surfaces a close that arrives before the socket ever opened', async () => {
    const { socket } = renderStream();
    socket.emit('close');
    expect(await screen.findByRole('alert')).toBeTruthy();
  });

  it('shows a localized reason when the stream target is rejected', async () => {
    vi.stubGlobal('WebSocket', ScriptedSocket);
    render(
      <WorkspaceAuthorizedStream
        title="终端"
        surface={terminalSurface}
        launchTargetUrl="https://evil.example/instances/rt-1/"
        desiredRunning
        onActivity={vi.fn()}
      />
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('同源相对路径');
    expect(alert.textContent).not.toContain('Launch ServiceRoute target');
  });
});
