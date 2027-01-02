import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { BackendSupervisor } from '../apps/desktop/src/backend-supervisor.js';

const fixture = vi.hoisted(() => ({
  child: undefined as EventEmitter | undefined,
  ready: false,
  probes: 0
}));

vi.mock('node:child_process', () => ({
  spawn: () => {
    const child = Object.assign(new EventEmitter(), { kill() {} });
    fixture.child = child;
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }
}));
vi.mock('../apps/desktop/src/rotating-log.js', () => ({
  RotatingLog: { open: async () => new Writable() }
}));
vi.mock('node:http', () => ({
  request: (_: unknown, reply: (response: EventEmitter) => void) => {
    const response = Object.assign(new EventEmitter(), { setEncoding() {}, statusCode: 200 });
    return Object.assign(new EventEmitter(), {
      end() {
        fixture.probes++;
        reply(response);
        response.emit('data', JSON.stringify({ ready: fixture.ready }));
        response.emit('end');
      }
    });
  }
}));

it('stops a pending backend launch without spawning a child after shutdown', async () => {
  const previous = fixture.child;
  const supervisor = new BackendSupervisor({
    nodeBinary: 'fixture',
    entry: '',
    args: [],
    cwd: '',
    env: {},
    port: 43210,
    logFile: '',
    startupTimeoutMs: 5000,
    drainTimeoutMs: 5000,
    maxRestarts: 0
  });
  const start = supervisor.start();
  const closing = supervisor.drain();
  expect(supervisor.drain()).toBe(closing);
  await expect(start).rejects.toThrow('backend_exited');
  expect((await closing).clean).toBe(true);
  expect(fixture.child).toBe(previous);
});

it('wakes the health probe once on local-ready, requires HTTP confirmation and keeps the fallback', async () => {
  vi.useFakeTimers();
  const supervisor = new BackendSupervisor({
    nodeBinary: 'fixture',
    entry: '',
    args: [],
    cwd: '',
    env: {},
    port: 43210,
    logFile: '',
    startupTimeoutMs: 5000,
    drainTimeoutMs: 5000,
    maxRestarts: 0
  });
  try {
    const started = supervisor.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(fixture.probes).toBe(1);
    fixture.child!.emit('message', { type: 'local-ready' });
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.probes).toBe(2);
    expect(supervisor.snapshot().phase).toBe('starting');
    fixture.ready = true;
    fixture.child!.emit('message', { type: 'local-ready' });
    await vi.advanceTimersByTimeAsync(248);
    expect(fixture.probes).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await started;
    expect(fixture.probes).toBe(3);
    expect(supervisor.snapshot().phase).toBe('ready');
  } finally {
    supervisor.kill();
    vi.useRealTimers();
  }
});

it('requires a live backend audio grant and invalidates pending requests when the plugin stops', async () => {
  const onStatus = vi.fn();
  const supervisor = new BackendSupervisor({
    nodeBinary: 'fixture',
    entry: '',
    args: [],
    cwd: '',
    env: {},
    port: 43210,
    logFile: '',
    startupTimeoutMs: 5000,
    drainTimeoutMs: 5000,
    maxRestarts: 0,
    onStatus
  });
  fixture.ready = true;
  try {
    await supervisor.start();
    const child = Object.assign(fixture.child!, { connected: true, send: vi.fn() });
    const state = (enabled: boolean) =>
      child.emit('message', { type: 'local-system-audio-state', enabled });
    expect(await supervisor.authorizeSystemAudio()).toBe(false);
    expect(child.send).not.toHaveBeenCalled();
    state(true);
    expect(supervisor.systemAudioAvailable).toBe(true);
    const pending = supervisor.authorizeSystemAudio();
    const request = child.send.mock.calls[0]![0];
    expect(request.type).toBe('local-system-audio');
    onStatus.mockClear();
    state(false);
    expect(supervisor.systemAudioAvailable).toBe(false);
    state(true);
    expect(onStatus).toHaveBeenCalledTimes(2);
    child.emit('message', { ...request, allowed: true });
    expect(await pending).toBe(false);
    const next = supervisor.authorizeSystemAudio();
    child.emit('message', { ...request, allowed: false });
    child.emit('message', { ...child.send.mock.calls[1]![0], allowed: true });
    expect(await next).toBe(true);
    const disconnected = supervisor.authorizeSystemAudio();
    child.emit('disconnect');
    expect(await disconnected).toBe(false);
    expect(supervisor.systemAudioAvailable).toBe(false);
  } finally {
    fixture.ready = false;
    supervisor.kill();
  }
});
