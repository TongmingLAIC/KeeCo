import { once } from 'node:events';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgendaReminderBatch } from '@keeco/contracts';
import type { ControlVaultPort } from '../apps/desktop/src/control-core.js';
import { HostControlServer } from '../apps/desktop/src/host-control.js';
import {
  createHostKeyProviderFromArgv,
  HostKeyError,
  HostKeyProvider,
  SocketHostControlTransport,
  type HostControlTransport
} from '../apps/api/src/host-key-provider.js';

function createMemoryVault(): ControlVaultPort {
  const keys = new Map<string, string>();
  return {
    async status() {
      return {
        state: 'available',
        backend: 'os-keychain',
        keyCount: keys.size,
        reason: null
      };
    },
    async list() {
      return [...keys.keys()];
    },
    async get(keyId, createIfMissing) {
      let existing = keys.get(keyId);
      if (!existing && createIfMissing) {
        existing = Buffer.alloc(32, 7).toString('base64');
        keys.set(keyId, existing);
      }
      if (!existing) throw new Error('host_key_not_found');
      return existing;
    },
    async put(keyId, masterKey) {
      keys.set(keyId, masterKey);
    },
    async remove(keyId) {
      keys.delete(keyId);
    }
  };
}

function agendaBatch(reminders: AgendaReminderBatch['reminders'] = []): AgendaReminderBatch {
  return { accountId: 'acc-1', reminders };
}

interface MockControlServer {
  socketPath: string;
  noncePath: string;
  connections: () => number;
  ops: () => string[];
  destroySockets: () => Promise<void>;
  close: () => Promise<void>;
}

async function startCustomControlServer(
  dir: string,
  handler: (
    request: { id: string; op: string; [key: string]: unknown },
    context: {
      connectionIndex: number;
      socket: Socket;
      reply: (result: unknown) => void;
      fail: (code: string) => void;
    }
  ) => void | Promise<void>
): Promise<MockControlServer> {
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\keeco-custom-test-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
      : join(dir, 'custom-control.sock');
  const noncePath = join(dir, 'custom-nonce');
  const nonce = '0123456789abcdef0123456789abcdef';
  await writeFile(noncePath, `${nonce}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(noncePath, 0o600);

  let connectionCount = 0;
  const recordedOps: string[] = [];
  const activeSockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    const connectionIndex = ++connectionCount;
    activeSockets.add(socket);
    let buffer = '';
    let queue = Promise.resolve();
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    socket.on('close', () => activeSockets.delete(socket));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        queue = queue
          .then(async () => {
            if (socket.destroyed) return;
            const parsed = JSON.parse(line) as { id: string; op: string; [key: string]: unknown };
            recordedOps.push(parsed.op);
            const send = (response: object) => {
              if (!socket.destroyed) {
                socket.write(`${JSON.stringify({ id: parsed.id, ...response })}\n`);
              }
            };
            await handler(parsed, {
              connectionIndex,
              socket,
              reply: (result) => send({ ok: true, result }),
              fail: (code) => send({ ok: false, error: { code } })
            });
          })
          .catch(() => {
            socket.destroy();
          });
        newline = buffer.indexOf('\n');
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  return {
    socketPath,
    noncePath,
    connections: () => connectionCount,
    ops: () => [...recordedOps],
    destroySockets: async () => {
      const targets = [...activeSockets];
      await Promise.all(
        targets.map((sock) => {
          const closed = once(sock, 'close');
          sock.destroy();
          return closed;
        })
      );
    },
    close: async () => {
      for (const sock of activeSockets) sock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

function createProxyProvider(server: MockControlServer, timeoutMs?: number) {
  return createHostKeyProviderFromArgv(
    ['--host-control', server.socketPath, '--host-control-handshake', server.noncePath],
    timeoutMs === undefined ? undefined : { timeoutMs }
  )!;
}

function mockProxyTransport(request: HostControlTransport['request']) {
  return { request: vi.fn(request), close: vi.fn(async () => {}) };
}

it('accepts only the native computer helper name for this host', async () => {
  const filename = process.platform === 'win32' ? 'computer-use.exe' : 'computer-use';
  const nativeComputer = {
    binaryPath: join(tmpdir(), 'native', filename),
    controllerPid: process.pid,
    sha256: 'a'.repeat(64)
  };
  const provider = new HostKeyProvider({
    transport: { request: async () => ({ nativeComputer }), close: async () => undefined }
  });
  expect(await provider.nativeComputer()).toEqual(nativeComputer);
  nativeComputer.binaryPath += '.other';
  expect(await provider.nativeComputer()).toBeNull();
});

describe('HostKeyProvider agenda reminder dedup and proxy caching', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('invalidates cached agenda reminder capability and dedup state on transport failure', async () => {
    let call = 0;
    const ops: string[] = [];
    const transport: HostControlTransport = {
      request: async (op) => {
        ops.push(op);
        if (op === 'host.info') return { agendaReminders: true };
        call += 1;
        if (call === 2) throw new HostKeyError('host_control_closed', 'reset');
        return { supported: true, shown: [], failed: [] };
      },
      close: async () => undefined
    };
    const provider = new HostKeyProvider({ transport });

    await provider.syncAgendaReminders(agendaBatch([]));
    await provider.syncAgendaReminders(agendaBatch([]));
    expect(ops).toEqual(['host.info', 'agenda.reminders']);

    await expect(
      provider.syncAgendaReminders(
        agendaBatch([
          {
            eventId: 'ev-err',
            revision: 'r1',
            title: 'Sync',
            startsAt: '2026-11-24T04:00:00Z',
            announce: false
          }
        ])
      )
    ).rejects.toThrow('reset');

    await provider.syncAgendaReminders(agendaBatch([]));
    expect(ops).toEqual([
      'host.info',
      'agenda.reminders',
      'agenda.reminders',
      'host.info',
      'agenda.reminders'
    ]);
  });

  it('deduplicates agenda reminders with 25s lease keepalive, even after clock jump', async () => {
    let monotonicClock = 10_000;
    const ops: string[] = [];
    const transport: HostControlTransport = {
      request: async (op) => {
        ops.push(op);
        if (op === 'host.info') return { agendaReminders: true };
        return { supported: true, shown: [], failed: [] };
      },
      close: async () => undefined
    };
    const provider = new HostKeyProvider({ transport, now: () => monotonicClock });
    const reminder = {
      eventId: 'ev-1',
      revision: 'rev-1',
      title: 'Standup',
      startsAt: '2026-11-24T04:00:00Z',
      announce: false
    };

    await provider.syncAgendaReminders(agendaBatch([]));
    monotonicClock += 90_000;
    await provider.syncAgendaReminders(agendaBatch([]));
    expect(ops).toEqual(['host.info', 'agenda.reminders']);

    // Simulated 15s reminder-pump ticks: skip at 15s, refresh at 30s (>= 25s threshold).
    await provider.syncAgendaReminders(agendaBatch([reminder]));
    monotonicClock += 15_000;
    await provider.syncAgendaReminders(agendaBatch([reminder]));
    expect(ops.filter((op) => op === 'agenda.reminders')).toHaveLength(2);

    monotonicClock += 15_000;
    await provider.syncAgendaReminders(agendaBatch([reminder]));
    expect(ops.filter((op) => op === 'agenda.reminders')).toHaveLength(3);

    // Unacknowledged announce: true items must not skip subsequent IPC sends.
    const unackedReminder = { ...reminder, eventId: 'ev-2', announce: true };
    await provider.syncAgendaReminders(agendaBatch([unackedReminder]));
    await provider.syncAgendaReminders(agendaBatch([unackedReminder]));
    expect(ops.filter((op) => op === 'agenda.reminders')).toHaveLength(5);

    // Default provider uses monotonic performance.now() even if Date.now() moves backwards.
    let wallClock = 1_000_000;
    let perfClock = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => wallClock);
    vi.spyOn(performance, 'now').mockImplementation(() => perfClock);
    const defaultOps: string[] = [];
    const defaultProvider = new HostKeyProvider({
      transport: {
        request: async (op) => {
          defaultOps.push(op);
          return op === 'host.info'
            ? { agendaReminders: true }
            : { supported: true, shown: [], failed: [] };
        },
        close: async () => undefined
      }
    });
    await defaultProvider.syncAgendaReminders(agendaBatch([reminder]));
    wallClock -= 600_000;
    perfClock += 26_000;
    await defaultProvider.syncAgendaReminders(agendaBatch([reminder]));
    expect(defaultOps.filter((op) => op === 'agenda.reminders')).toHaveLength(2);
  });

  it('invalidates empty agenda reminder cache after an idle socket disconnect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-agenda-disconnect-'));
    dirs.push(dir);
    const server = await startCustomControlServer(dir, (req, ctx) => {
      if (req.op === 'hello') ctx.reply({ protocol: 1 });
      else if (req.op === 'host.info') ctx.reply({ agendaReminders: true });
      else if (req.op === 'agenda.reminders') ctx.reply({ supported: true, shown: [], failed: [] });
    });
    const transport = new SocketHostControlTransport({
      socketPath: server.socketPath,
      handshakePath: server.noncePath
    });
    const provider = new HostKeyProvider({ transport });

    try {
      await provider.syncAgendaReminders(agendaBatch([]));
      await provider.syncAgendaReminders(agendaBatch([]));
      expect(server.ops().filter((op) => op === 'agenda.reminders')).toHaveLength(1);

      await server.destroySockets();
      await vi.waitFor(() => expect(transport.connectionGeneration()).toBe(1), {
        interval: 5,
        timeout: 1_000
      });
      await provider.syncAgendaReminders(agendaBatch([]));
      expect(server.ops().filter((op) => op === 'agenda.reminders')).toHaveLength(2);
      expect(server.connections()).toBe(2);
    } finally {
      await provider.close();
      await server.close();
    }
  });

  it('reprobes a cached negative agenda capability after reconnecting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-agenda-capability-'));
    dirs.push(dir);
    const server = await startCustomControlServer(dir, (req, ctx) => {
      if (req.op === 'hello') ctx.reply({ protocol: 1 });
      else if (req.op === 'host.info') ctx.reply({ agendaReminders: ctx.connectionIndex > 1 });
      else if (req.op === 'agenda.reminders') ctx.reply({ supported: true, shown: [], failed: [] });
    });
    const transport = new SocketHostControlTransport({
      socketPath: server.socketPath,
      handshakePath: server.noncePath
    });
    const provider = new HostKeyProvider({ transport });
    try {
      await expect(provider.syncAgendaReminders(agendaBatch())).resolves.toMatchObject({
        supported: false
      });
      await expect(provider.syncAgendaReminders(agendaBatch())).resolves.toMatchObject({
        supported: false
      });
      expect(server.ops()).toEqual(['hello', 'host.info']);
      await server.destroySockets();
      await vi.waitFor(() => expect(transport.connectionGeneration()).toBe(1));
      await expect(provider.syncAgendaReminders(agendaBatch())).resolves.toMatchObject({
        supported: true
      });
      expect(server.ops()).toEqual([
        'hello',
        'host.info',
        'hello',
        'host.info',
        'agenda.reminders'
      ]);
    } finally {
      await provider.close();
      await server.close();
    }
  });

  it.each([
    'host_control_handshake_failed',
    'host_control_handshake_unavailable',
    'host_control_protocol_error'
  ])('re-reads the nonce after %s without disposing the proxy transport', async (failure) => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-proxy-handshake-'));
    dirs.push(dir);
    const replacementNonce = 'b'.repeat(64);
    const server = await startCustomControlServer(dir, (req, ctx) => {
      if (req.op === 'hello') {
        if (req.nonce === replacementNonce) ctx.reply({ protocol: 1 });
        else if (failure === 'host_control_protocol_error') ctx.reply({ protocol: 2 });
        else ctx.fail('control_handshake_failed');
      } else if (req.op === 'host.info') ctx.reply({ systemProxy: true });
      else if (req.op === 'network.resolveProxy') ctx.reply({ proxyUrl: null });
    });
    const provider = createProxyProvider(server);
    const target = 'https://handshake-recovery.example/';
    try {
      if (failure === 'host_control_handshake_unavailable') await rm(server.noncePath);
      await expect(provider.resolveSystemProxy(target)).rejects.toMatchObject({ code: failure });
      await writeFile(server.noncePath, replacementNonce, { mode: 0o600 });
      await expect(provider.resolveSystemProxy(target)).resolves.toEqual({ proxyUrl: null });
      expect(server.ops().slice(-3)).toEqual(['hello', 'host.info', 'network.resolveProxy']);
    } finally {
      await provider.close();
      await server.close();
    }
  });

  it('falls back to a fresh transport when the dedicated proxy transport was disposed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-proxy-disposed-'));
    dirs.push(dir);
    const server = await startCustomControlServer(dir, (req, ctx) => {
      if (req.op === 'hello') ctx.reply({ protocol: 1 });
      else if (req.op === 'host.info') ctx.reply({ systemProxy: true });
      else if (req.op === 'network.resolveProxy') ctx.reply({ proxyUrl: null });
    });
    const openTransport = () =>
      new SocketHostControlTransport({
        socketPath: server.socketPath,
        handshakePath: server.noncePath
      });
    const proxyTransport = openTransport();
    const provider = new HostKeyProvider({
      transport: openTransport(),
      proxyTransport,
      projectTransport: openTransport,
      proxyCacheTtlMs: 15_000
    });
    try {
      await proxyTransport.close();
      await expect(provider.resolveSystemProxy('https://disposed.example/')).resolves.toEqual({
        proxyUrl: null
      });
      expect(server.ops()).toEqual(['hello', 'host.info', 'network.resolveProxy']);
      await provider.close();
      await expect(provider.resolveSystemProxy('https://disposed.example/')).rejects.toMatchObject({
        code: 'host_control_closed'
      });
    } finally {
      await provider.close();
      await server.close();
    }
  });

  it('recovers persistent proxy transport after hello timeout and clears warm proxyCache on error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-hello-timeout-'));
    dirs.push(dir);
    let failProxy = false;
    const server = await startCustomControlServer(dir, (req, ctx) => {
      if (req.op === 'hello') {
        // Drop/ignore the very first handshake so connect() hits host_control_timeout.
        if (ctx.connectionIndex === 1) return;
        ctx.reply({ protocol: 1 });
        return;
      }
      if (req.op === 'host.info') {
        ctx.reply({ systemProxy: true });
        return;
      }
      if (req.op === 'network.resolveProxy') {
        if (failProxy) return; // Timeout on failing origin to trigger transport error
        ctx.reply({ proxyUrl: `http://127.0.0.1:${8000 + ctx.connectionIndex}/` });
      }
    });

    const provider = createHostKeyProviderFromArgv(
      [
        'node',
        'api',
        '--host-control',
        server.socketPath,
        '--host-control-handshake',
        server.noncePath
      ],
      { timeoutMs: 250 }
    );
    expect(provider).not.toBeNull();

    try {
      // First connection times out during hello; transport must NOT permanently close.
      await expect(
        provider!.resolveSystemProxy('https://timeout-recovery.example/')
      ).rejects.toMatchObject({
        code: 'host_control_timeout'
      });

      // Second attempt reconnects and populates warm proxyCache for origin A.
      await expect(provider!.resolveSystemProxy('https://warm-a.example/v1')).resolves.toEqual({
        proxyUrl: 'http://127.0.0.1:8002/'
      });
      await expect(provider!.resolveSystemProxy('https://warm-a.example/v2')).resolves.toEqual({
        proxyUrl: 'http://127.0.0.1:8002/'
      });
      expect(server.ops().filter((op) => op === 'network.resolveProxy')).toHaveLength(1);

      // A transport error on origin B immediately invalidates warm entries in proxyCache.
      failProxy = true;
      await expect(
        provider!.resolveSystemProxy('https://failing-b.example/')
      ).rejects.toMatchObject({
        code: 'host_control_timeout'
      });

      failProxy = false;
      await expect(provider!.resolveSystemProxy('https://warm-a.example/v3')).resolves.toEqual({
        proxyUrl: 'http://127.0.0.1:8003/'
      });
      expect(server.ops().filter((op) => op === 'network.resolveProxy')).toHaveLength(3);
      expect(server.connections()).toBe(3);

      // Dropping the idle persistent socket invalidates cache and reconnects seamlessly.
      await server.destroySockets();
      await vi.waitFor(
        async () => {
          await expect(provider!.resolveSystemProxy('https://warm-a.example/v4')).resolves.toEqual({
            proxyUrl: 'http://127.0.0.1:8004/'
          });
        },
        { interval: 5, timeout: 1_000 }
      );
      expect(server.connections()).toBe(4);
    } finally {
      await provider!.close();
      await server.close();
    }
  });

  it('rejects pending waiters immediately when retiring a non-writable socket', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-half-close-'));
    dirs.push(dir);
    let slowOpReceived = false;
    const server = await startCustomControlServer(dir, (req, ctx) => {
      if (req.op === 'hello') ctx.reply({ protocol: 1 });
      else if (req.op === 'after.op') ctx.reply({ ok: true });
      else if (req.op === 'slow.op') {
        // Leave the request pending while the peer closes its writable end.
        slowOpReceived = true;
      }
    });
    const transport = new SocketHostControlTransport({
      socketPath: server.socketPath,
      handshakePath: server.noncePath
    });

    try {
      const slowError = transport.request('slow.op', {}, 5_000).catch((error) => error);
      await vi.waitFor(() => expect(slowOpReceived).toBe(true));
      const beforeGen = transport.connectionGeneration();
      // Simulate socket becoming non-writable right before close completes.
      const internalSocket = (transport as unknown as { socket: Socket }).socket;
      internalSocket.end();
      await expect(transport.request('after.op', {}, 1_000)).resolves.toEqual({ ok: true });
      await expect(slowError).resolves.toMatchObject({ code: 'host_control_closed' });
      expect(transport.connectionGeneration()).toBeGreaterThan(beforeGen);
    } finally {
      await transport.close();
      await server.close();
    }
  });

  it('reuses a completed host.info probe and avoids cross-origin head-of-line blocking under slow PAC lookups', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-proxy-hol-'));
    dirs.push(dir);
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const completionOrder: string[] = [];

    const server = await startCustomControlServer(dir, async (req, ctx) => {
      if (req.op === 'hello') {
        ctx.reply({ protocol: 1 });
        return;
      }
      if (req.op === 'host.info') {
        ctx.reply({ systemProxy: true });
        return;
      }
      if (req.op === 'network.resolveProxy') {
        const url = String(req.url ?? '');
        if (url.includes('slow-pac.example')) {
          await slowGate;
          completionOrder.push('slow');
          ctx.reply({ proxyUrl: 'http://127.0.0.1:9001/' });
          return;
        }
        completionOrder.push('fast');
        ctx.reply({ proxyUrl: null });
      }
    });

    const provider = createHostKeyProviderFromArgv([
      'node',
      'api',
      '--host-control',
      server.socketPath,
      '--host-control-handshake',
      server.noncePath
    ]);
    expect(provider).not.toBeNull();

    try {
      const slowLookup = provider!.resolveSystemProxy('https://slow-pac.example/model');
      await vi.waitFor(() =>
        expect(server.ops().filter((op) => op === 'network.resolveProxy')).toHaveLength(1)
      );

      // Fast origin runs on an overflow connection and resolves while slow-pac is still blocked.
      const fastLookup = provider!.resolveSystemProxy('https://fast-cdn.example/bundle.js');
      await expect(fastLookup).resolves.toEqual({ proxyUrl: null });
      expect(completionOrder).toEqual(['fast']);

      releaseSlow();
      await expect(slowLookup).resolves.toEqual({ proxyUrl: 'http://127.0.0.1:9001/' });
      expect(completionOrder).toEqual(['fast', 'slow']);
      expect(server.ops().filter((op) => op === 'host.info')).toHaveLength(1);
    } finally {
      releaseSlow();
      await provider!.close();
      await server.close();
    }
  });

  it('probes support on the overflow transport when the dedicated probe fails', async () => {
    const probe = Promise.withResolvers<unknown>();
    const proxyTransport = mockProxyTransport(() => probe.promise);
    const overflowTransport = mockProxyTransport(async (op) =>
      op === 'host.info' ? { systemProxy: true } : { proxyUrl: null }
    );
    const provider = new HostKeyProvider({
      transport: proxyTransport,
      proxyTransport,
      createProxyTransport: () => overflowTransport,
      proxyCacheTtlMs: 15_000
    });
    try {
      const dedicatedError = provider
        .resolveSystemProxy('https://dedicated.example/')
        .catch((error) => error);
      expect(proxyTransport.request).toHaveBeenCalledWith('host.info', {}, expect.any(Number), {
        resetOnTimeout: true
      });
      const overflow = provider.resolveSystemProxy('https://overflow.example/');
      probe.reject(new HostKeyError('host_control_timeout', 'The dedicated probe stalled.'));

      await expect(dedicatedError).resolves.toMatchObject({ code: 'host_control_timeout' });
      await expect(overflow).resolves.toEqual({ proxyUrl: null });
      expect(overflowTransport.request.mock.calls.map(([op]) => op)).toEqual([
        'host.info',
        'network.resolveProxy'
      ]);
    } finally {
      await provider.close();
    }
  });

  it.each([
    ['does not let overflow completion mask an idle persistent disconnect', false],
    ['does not cache an older overflow result after cache invalidation', true]
  ])('%s', async (_description, invalidateBeforeOverflowCompletes) => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-proxy-epoch-'));
    dirs.push(dir);
    const persistent = Promise.withResolvers<Socket>();
    const releasePersistent = Promise.withResolvers<void>();
    const overflow = Promise.withResolvers<void>();
    const releaseOverflow = Promise.withResolvers<void>();
    const warmUrl = 'https://warm.example/';
    const overflowUrl = 'https://overflow.example/';
    const server = await startCustomControlServer(dir, async (req, ctx) => {
      if (req.op === 'hello') ctx.reply({ protocol: 1 });
      else if (req.op === 'host.info') ctx.reply({ systemProxy: true });
      else if (req.op === 'network.resolveProxy') {
        if (req.url === 'https://occupy-persistent.example/') {
          persistent.resolve(ctx.socket);
          await releasePersistent.promise;
        } else if (req.url === overflowUrl && ctx.connectionIndex === 2) {
          overflow.resolve();
          await releaseOverflow.promise;
        }
        ctx.reply({ proxyUrl: `http://127.0.0.1:${8100 + ctx.connectionIndex}/` });
      }
    });
    const openTransport = () =>
      new SocketHostControlTransport({
        socketPath: server.socketPath,
        handshakePath: server.noncePath
      });
    const proxyTransport = openTransport();
    const provider = new HostKeyProvider({
      transport: openTransport(),
      proxyTransport,
      createProxyTransport: openTransport,
      proxyCacheTtlMs: 15_000
    });
    try {
      await expect(provider.resolveSystemProxy(warmUrl)).resolves.toEqual({
        proxyUrl: 'http://127.0.0.1:8101/'
      });
      const occupying = provider.resolveSystemProxy('https://occupy-persistent.example/');
      const socket = await persistent.promise;
      const pendingOverflow = provider.resolveSystemProxy(overflowUrl);
      await overflow.promise;

      releasePersistent.resolve();
      await occupying;
      socket.destroy();
      await vi.waitFor(() => expect(proxyTransport.connectionGeneration()).toBe(1));

      const lookupWarmRoute = () =>
        expect(provider.resolveSystemProxy(warmUrl)).resolves.toEqual({
          proxyUrl: 'http://127.0.0.1:8103/'
        });
      if (invalidateBeforeOverflowCompletes) await lookupWarmRoute();
      releaseOverflow.resolve();
      await expect(pendingOverflow).resolves.toEqual({ proxyUrl: 'http://127.0.0.1:8102/' });
      if (!invalidateBeforeOverflowCompletes) await lookupWarmRoute();
      await expect(provider.resolveSystemProxy(overflowUrl)).resolves.toEqual({
        proxyUrl: 'http://127.0.0.1:8103/'
      });
    } finally {
      releasePersistent.resolve();
      releaseOverflow.resolve();
      await provider.close();
      await server.close();
    }
  });

  it('keeps routes warmed after reconnect when an older overflow lookup times out', async () => {
    const occupyingUrl = 'https://occupy-dedicated.example/';
    const warmUrl = 'https://warm-after-reconnect.example/';
    const occupyingRequest = Promise.withResolvers<unknown>();
    const occupyingStarted = Promise.withResolvers<void>();
    const overflowRequest = Promise.withResolvers<unknown>();
    const overflowStarted = Promise.withResolvers<void>();
    let generation = 0;
    const proxyTransport = {
      ...mockProxyTransport(async (op, body) => {
        if (op === 'host.info') return { systemProxy: true };
        if (body.url === occupyingUrl) {
          occupyingStarted.resolve();
          return occupyingRequest.promise;
        }
        return { proxyUrl: 'http://127.0.0.1:8103/' };
      }),
      connectionGeneration: () => generation
    };
    const overflowTransport = mockProxyTransport(() => {
      overflowStarted.resolve();
      return overflowRequest.promise;
    });
    const provider = new HostKeyProvider({
      transport: proxyTransport,
      proxyTransport,
      createProxyTransport: () => overflowTransport,
      proxyCacheTtlMs: 15_000,
      now: () => 0
    });
    try {
      const occupying = provider.resolveSystemProxy(occupyingUrl);
      await occupyingStarted.promise;
      const overflowError = provider
        .resolveSystemProxy('https://overflow.example/')
        .catch((error) => error);
      await overflowStarted.promise;

      occupyingRequest.resolve({ proxyUrl: null });
      await occupying;
      generation += 1;
      const warmRoute = { proxyUrl: 'http://127.0.0.1:8103/' };
      await expect(provider.resolveSystemProxy(warmUrl)).resolves.toEqual(warmRoute);
      proxyTransport.request.mockClear();

      overflowRequest.reject(
        new HostKeyError('host_control_timeout', 'The overflow lookup stalled.')
      );
      await expect(overflowError).resolves.toMatchObject({ code: 'host_control_timeout' });
      await expect(provider.resolveSystemProxy(warmUrl)).resolves.toEqual(warmRoute);
      expect(proxyTransport.request).not.toHaveBeenCalled();
    } finally {
      occupyingRequest.resolve({ proxyUrl: null });
      overflowRequest.resolve({ proxyUrl: null });
      await provider.close();
    }
  });

  it('closes an in-flight overflow transport when the provider closes', async () => {
    const dedicatedStarted = Promise.withResolvers<void>();
    const dedicatedRequest = Promise.withResolvers<unknown>();
    const overflowStarted = Promise.withResolvers<void>();
    const overflowRequest = Promise.withResolvers<unknown>();
    const closed = new HostKeyError('host_control_closed', 'The transport was closed.');
    const proxyTransport = mockProxyTransport(async (op) => {
      if (op === 'host.info') return { systemProxy: true };
      dedicatedStarted.resolve();
      return dedicatedRequest.promise;
    });
    proxyTransport.close.mockImplementation(async () => dedicatedRequest.reject(closed));
    const overflowTransport = mockProxyTransport(() => {
      overflowStarted.resolve();
      return overflowRequest.promise;
    });
    overflowTransport.close.mockImplementation(async () => overflowRequest.reject(closed));
    const provider = new HostKeyProvider({
      transport: proxyTransport,
      proxyTransport,
      createProxyTransport: () => overflowTransport,
      proxyCacheTtlMs: 15_000
    });
    try {
      const dedicatedError = provider
        .resolveSystemProxy('https://dedicated.example/')
        .catch((error) => error);
      await dedicatedStarted.promise;
      const overflowError = provider
        .resolveSystemProxy('https://overflow.example/')
        .catch((error) => error);
      await overflowStarted.promise;
      await provider.close();

      expect(overflowTransport.close).toHaveBeenCalled();
      await expect(overflowError).resolves.toMatchObject({ code: 'host_control_closed' });
      await expect(dedicatedError).resolves.toMatchObject({ code: 'host_control_closed' });
    } finally {
      await overflowTransport.close();
      await provider.close();
    }
  });

  it('retires a timed-out persistent socket before dispatching the next cold lookup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-proxy-stalled-'));
    dirs.push(dir);
    const releaseStalled = Promise.withResolvers<void>();
    const server = await startCustomControlServer(dir, async (req, ctx) => {
      if (req.op === 'hello') ctx.reply({ protocol: 1 });
      else if (req.op === 'host.info') ctx.reply({ systemProxy: true });
      else if (req.op === 'network.resolveProxy') {
        if (req.url === 'https://stalled-pac.example/') await releaseStalled.promise;
        ctx.reply({ proxyUrl: `http://127.0.0.1:${8200 + ctx.connectionIndex}/` });
      }
    });
    const provider = createProxyProvider(server, 250);
    try {
      await expect(
        provider.resolveSystemProxy('https://stalled-pac.example/')
      ).rejects.toMatchObject({
        code: 'host_control_timeout'
      });
      await expect(provider.resolveSystemProxy('https://cold-pac.example/')).resolves.toEqual({
        proxyUrl: 'http://127.0.0.1:8202/'
      });
      expect(server.ops().filter((op) => op === 'network.resolveProxy')).toHaveLength(2);
    } finally {
      releaseStalled.resolve();
      await provider.close();
      await server.close();
    }
  });

  it('keys HTTP PAC decisions by path and query but coalesces HTTPS by origin', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-proxy-pac-key-'));
    dirs.push(dir);
    const targets: string[] = [];
    const httpA = 'http://pac.example/pathA';
    const httpB = 'http://pac.example/pathB';
    const httpQuery = 'http://pac.example/pathA?mode=direct';
    const httpsA = 'https://pac.example/a';
    const httpsB = 'https://pac.example/b';
    const proxyRoute = { proxyUrl: 'http://127.0.0.1:8300/' };
    const directRoute = { proxyUrl: null };
    const server = await startCustomControlServer(dir, (req, ctx) => {
      if (req.op === 'hello') ctx.reply({ protocol: 1 });
      else if (req.op === 'host.info') ctx.reply({ systemProxy: true });
      else if (req.op === 'network.resolveProxy') {
        targets.push(String(req.url));
        if (req.url === 'http://pac.example/fail') ctx.fail('system_proxy_failed');
        else ctx.reply(req.url === httpA || req.url === httpsA ? proxyRoute : directRoute);
      }
    });
    const provider = createProxyProvider(server);
    try {
      await expect(
        Promise.all(
          [httpA, httpB, httpQuery, httpsA, httpsB].map((url) => provider.resolveSystemProxy(url))
        )
      ).resolves.toEqual([proxyRoute, directRoute, directRoute, proxyRoute, proxyRoute]);
      await expect(provider.resolveSystemProxy('http://pac.example/fail')).rejects.toMatchObject({
        code: 'system_proxy_failed'
      });
      await expect(provider.resolveSystemProxy(httpA)).resolves.toEqual(proxyRoute);
      await expect(provider.resolveSystemProxy(httpB)).resolves.toEqual(directRoute);
      await expect(provider.resolveSystemProxy(httpsB)).resolves.toEqual(proxyRoute);
      expect(targets.sort()).toEqual(
        [httpA, httpB, httpQuery, httpsA, 'http://pac.example/fail'].sort()
      );
    } finally {
      await provider.close();
      await server.close();
    }
  });

  it('caches proxy routes and coalesces concurrent lookups for the same origin', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-proxy-persist-'));
    dirs.push(dir);
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\keeco-proxy-test-${process.pid}-${Date.now()}`
        : join(dir, 'control.sock');
    const noncePath = join(dir, 'nonce');
    let currentRoute: { proxyUrl: string | null } = { proxyUrl: null };
    const resolveProxyCalls: string[] = [];

    const server = await HostControlServer.start({
      socketPath,
      noncePath,
      vault: createMemoryVault(),
      files: { resolve: () => null },
      platform: process.platform,
      resolveSystemProxy: async (url) => {
        resolveProxyCalls.push(url);
        return currentRoute;
      },
      hostInfo: {
        appVersion: '0.1.0-test',
        platform: process.platform,
        arch: process.arch,
        packaged: false,
        protocol: 1
      },
      log: () => undefined
    });

    const provider = createHostKeyProviderFromArgv([
      'node',
      'api',
      '--host-control',
      socketPath,
      '--host-control-handshake',
      noncePath
    ]);
    expect(provider).not.toBeNull();

    try {
      // Same origin across different paths shares the 15s cached route.
      expect(await provider!.resolveSystemProxy('https://api.example.com/v1/models')).toEqual({
        proxyUrl: null
      });
      expect(await provider!.resolveSystemProxy('https://api.example.com/v1/chat')).toEqual({
        proxyUrl: null
      });
      expect(resolveProxyCalls).toEqual(['https://api.example.com/v1/models']);

      // Concurrent lookups for the same uncached origin coalesce to one IPC request.
      currentRoute = { proxyUrl: 'http://127.0.0.1:8888/' };
      await Promise.all([
        provider!.resolveSystemProxy('https://concurrent.example.com/a'),
        provider!.resolveSystemProxy('https://concurrent.example.com/b')
      ]);
      expect(resolveProxyCalls).toHaveLength(2);
    } finally {
      await provider!.close();
      await server.close();
    }
  });

  it('expires cached per-origin system proxy routes after 15s', async () => {
    let clock = 5_000;
    let routeCalls = 0;
    const ops: string[] = [];
    const proxyTransport: HostControlTransport = {
      request: async (op) => {
        ops.push(op);
        if (op === 'host.info') return { systemProxy: true };
        routeCalls += 1;
        return routeCalls === 1 ? { proxyUrl: null } : { proxyUrl: 'http://127.0.0.1:7890/' };
      },
      close: async () => undefined
    };
    const provider = new HostKeyProvider({
      transport: {
        request: async () => {
          throw new Error('main transport should not be used for proxy');
        },
        close: async () => undefined
      },
      proxyTransport,
      proxyCacheTtlMs: 15_000,
      now: () => clock
    });

    expect(await provider.resolveSystemProxy('https://registry.npmjs.org/vitest')).toEqual({
      proxyUrl: null
    });
    clock += 14_999;
    expect(await provider.resolveSystemProxy('https://registry.npmjs.org/react')).toEqual({
      proxyUrl: null
    });
    expect(routeCalls).toBe(1);

    clock += 1;
    expect(await provider.resolveSystemProxy('https://registry.npmjs.org/react')).toEqual({
      proxyUrl: 'http://127.0.0.1:7890/'
    });
    expect(routeCalls).toBe(2);
    expect(ops.filter((op) => op === 'host.info')).toHaveLength(1);
    await provider.close();
  });

  it('invalidates proxy cache on wall-clock suspend, interface changes, and warms cache on persistent reconnect retry', async () => {
    const clock = 1_000;
    let wall = 10_000;
    let netDigest = 'en0=IPv4:10.0.0.2:0';
    let routeCalls = 0;
    let connGen = 1;
    let closedOnce = false;
    const proxyTransport: HostControlTransport = {
      connectionGeneration: () => connGen,
      request: async (op) => {
        if (op === 'host.info') return { systemProxy: true };
        routeCalls += 1;
        if (!closedOnce) {
          closedOnce = true;
          connGen += 1;
          throw new HostKeyError('host_control_closed', 'reconnecting');
        }
        return { proxyUrl: `http://127.0.0.1:${7890 + routeCalls}/` };
      },
      close: async () => undefined
    };
    const provider = new HostKeyProvider({
      transport: {
        request: async () => {
          throw new Error('unused');
        },
        close: async () => undefined
      },
      proxyTransport,
      proxyCacheTtlMs: 15_000,
      now: () => clock,
      wallNow: () => wall,
      networkFingerprint: () => netDigest
    });

    // Attempt 1 fails with host_control_closed and reconnects; attempt 2 must still warm the cache.
    const first = await provider.resolveSystemProxy('https://api.example.com/a');
    expect(first).toEqual({ proxyUrl: 'http://127.0.0.1:7892/' });
    expect(await provider.resolveSystemProxy('https://api.example.com/b')).toEqual(first);
    expect(routeCalls).toBe(2);

    // Wall-clock suspend (>15s while monotonic clock paused) invalidates cached route.
    wall += 20_000;
    expect(await provider.resolveSystemProxy('https://api.example.com/c')).toEqual({
      proxyUrl: 'http://127.0.0.1:7893/'
    });
    expect(routeCalls).toBe(3);

    // Network interface change (e.g. VPN connected) invalidates immediately.
    const previousGeneration = provider.systemProxyGeneration;
    netDigest = 'en0=IPv4:10.0.0.2:0;utun4=IPv4:100.64.0.1:0';
    expect(await provider.resolveSystemProxy('https://api.example.com/d')).toEqual({
      proxyUrl: 'http://127.0.0.1:7894/'
    });
    expect(routeCalls).toBe(4);
    expect(provider.systemProxyGeneration).toBeGreaterThan(previousGeneration);
    await provider.close();
  });
});
