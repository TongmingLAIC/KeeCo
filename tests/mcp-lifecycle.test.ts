import { PassThrough } from 'node:stream';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Context } from '@keeco/cordis';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MCP_LIMITS,
  InMemoryMcpIntentStore,
  McpPinnedHttp,
  McpStdioTransport,
  defineMcpRuntimePlugin,
  type McpIntent,
  type McpOwnedProcess
} from '@keeco/protocol-mcp';
import {
  connection,
  invocation,
  runtime,
  httpFixture,
  childHost
} from './fixtures/mcp-host/helpers.js';
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
function fakeChild(gate = Promise.resolve()) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = deferred();
  let closing: Promise<void> | undefined;
  const child: McpOwnedProcess = {
    stdin,
    stdout,
    stderr,
    exited: exit.promise,
    close: () =>
      (closing ??= (async () => {
        await gate;
        stdin.destroy();
        stdout.destroy();
        stderr.destroy();
        exit.resolve();
      })())
  };
  return child;
}
describe('MCP owned resource lifecycle', () => {
  for (const chunks of [
    ['x'.repeat(257) + '\n'],
    ['x'.repeat(120), 'x'.repeat(150) + '\n'],
    ['not-json\n'],
    ['\n']
  ]) {
    it(`bounds stdio framing before parse (${chunks.map((c) => c.length).join('+')})`, async () => {
      const owned = fakeChild();
      const transport = new McpStdioTransport(owned, 256);
      const errors: Error[] = [];
      transport.onerror = (error) => errors.push(error);
      await transport.start();
      for (const chunk of chunks) owned.stdout.push(chunk);
      await tick();
      await transport.close();
      expect(errors.length).toBeGreaterThan(0);
      expect(owned.stdout.destroyed).toBe(true);
    });
  }
  it('does not resolve close at a parent exit marker; waits actual owner confirmation', async () => {
    const released = deferred();
    const transport = new McpStdioTransport(fakeChild(released.promise), 256);
    await transport.start();
    let done = false;
    const closing = transport.close().then(() => {
      done = true;
    });
    await tick();
    expect(done).toBe(false);
    released.resolve();
    await closing;
    expect(done).toBe(true);
  });
  it('failed initialization tears down the actual first-party child', async () => {
    const owned = childHost();
    const client = runtime(
      {
        ...connection('http://unused'),
        transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'test' }
      },
      { host: owned.host, limits: { maxFrameBytes: 64 } }
    );
    try {
      await expect(client.listTools(invocation, 'connection')).rejects.toThrow();
      expect(owned.spawned).toBe(1);
      expect(owned.exited).toBe(1);
    } finally {
      await client.close();
    }
  });
  it('Cordis disposal waits in-flight unknown persistence and rejects queued/new work', async () => {
    const peer = await httpFixture();
    const descriptor = connection(peer.url);
    const persistence = deferred();
    const entered = deferred();
    class SlowStore extends InMemoryMcpIntentStore {
      override async update(
        id: string,
        patch: Partial<Pick<McpIntent, 'state' | 'cancelRequested' | 'result' | 'failure'>>
      ) {
        if (patch.state === 'unknown') {
          entered.resolve();
          await persistence.promise;
        }
        return super.update(id, patch);
      }
    }
    const ctx = new Context();
    const fiber = ctx.plugin(
      defineMcpRuntimePlugin({
        authority: { authorize: async () => descriptor },
        credentials: { resolve: async () => ({ headers: {}, sensitiveValues: [] }) },
        store: new SlowStore(),
        limits: { maxActive: 1, maxQueued: 1 }
      })
    );
    await fiber;
    const client = ctx.mcpRuntime.client;
    const pending = client.call({
      invocation,
      connectionId: 'connection',
      toolName: 'hang',
      arguments: {}
    });
    while (!peer.calls.length) await tick();
    const queued = client.listTools(invocation, 'connection').catch((err: unknown) => err);
    await expect(client.listTools(invocation, 'connection')).rejects.toThrow('queue_limit');
    let done = false;
    const disposing = fiber.dispose().then(() => {
      done = true;
    });
    await entered.promise;
    await tick();
    expect(done).toBe(false);
    expect(await queued).toBeInstanceOf(Error);
    persistence.resolve();
    await disposing;
    expect((await pending).record.state).toBe('unknown');
    await expect(client.listTools(invocation, 'connection')).rejects.toThrow('closed');
    await peer.close();
  });
  it('surfaces a host cleanup failure', async () => {
    const owned = fakeChild();
    const transport = new McpStdioTransport(
      {
        ...owned,
        close: async () => {
          await owned.close();
          throw new Error('ownership not proven');
        }
      },
      256
    );
    await transport.start();
    await expect(transport.close()).rejects.toThrow('ownership not proven');
  });
  it('blocks redirects before credentials can reach another endpoint', async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.writeHead(302, { location: 'http://127.0.0.1:1/elsewhere' });
      res.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('No port');
    const client = runtime(connection(`http://127.0.0.1:${addr.port}/mcp`));
    try {
      expect(
        (
          await client.call({
            invocation,
            connectionId: 'connection',
            toolName: 'echo/a:b.c',
            arguments: { value: 'x' }
          })
        ).record.state
      ).toBe('refused');
      expect(requests).toBe(1);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it('sends buffered JSON with exact UTF-8 Content-Length to gateways rejecting chunked POSTs', async () => {
    const body = JSON.stringify({ query: '文档查询' });
    const received: string[] = [];
    const server = createServer(async (req, res) => {
      if (
        req.headers['transfer-encoding'] ||
        req.headers['content-length'] !== String(Buffer.byteLength(body))
      ) {
        res.writeHead(411).end();
        return;
      }
      for await (const chunk of req) received.push(String(chunk));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    const descriptor = connection(`http://127.0.0.1:${address.port}/mcp`);
    if (descriptor.transport.kind !== 'http') throw new Error('HTTP');
    const http = new McpPinnedHttp(
      descriptor.transport,
      DEFAULT_MCP_LIMITS,
      async () => ({}),
      new AbortController().signal
    );
    try {
      const result = await http.fetch(descriptor.transport.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body
      });
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ ok: true });
      expect(received.join('')).toBe(body);
    } finally {
      await http.close();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
  it('HTTP body line caps apply to complete newline-terminated frames and origin changes are refused', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end('x'.repeat(300) + '\n');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('No port');
    const descriptor = connection(`http://127.0.0.1:${addr.port}/mcp`);
    if (descriptor.transport.kind !== 'http') throw new Error('HTTP');
    const http = new McpPinnedHttp(
      descriptor.transport,
      { ...DEFAULT_MCP_LIMITS, maxFrameBytes: 256 },
      async () => ({}),
      new AbortController().signal
    );
    try {
      await expect(http.fetch('http://127.0.0.1:1/mcp')).rejects.toThrow('egress_denied');
      const result = await http.fetch(descriptor.transport.url);
      await expect(result.text()).rejects.toThrow('http_stream_failure');
    } finally {
      await http.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it('enforces maxFrameBytes incrementally on streaming request bodies and cancels early', async () => {
    let serverHits = 0;
    const server = createServer((_req, res) => {
      serverHits += 1;
      res.writeHead(200);
      res.end('ok');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('No port');
    const descriptor = connection(`http://127.0.0.1:${addr.port}/mcp`);
    if (descriptor.transport.kind !== 'http') throw new Error('HTTP');
    const http = new McpPinnedHttp(
      descriptor.transport,
      { ...DEFAULT_MCP_LIMITS, maxFrameBytes: 256 },
      async () => ({}),
      new AbortController().signal
    );
    let chunksPulled = 0;
    let streamCancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksPulled >= 64) {
          controller.close();
          return;
        }
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(1024).fill(0x61));
      },
      cancel() {
        streamCancelled = true;
      }
    });
    try {
      await expect(
        http.fetch(descriptor.transport.url, {
          method: 'POST',
          body: oversized,
          duplex: 'half'
        } as RequestInit)
      ).rejects.toThrow('frame_limit');
      expect(chunksPulled).toBeLessThanOrEqual(2);
      expect(streamCancelled).toBe(true);
      expect(serverHits).toBe(0);
    } finally {
      await http.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  it('aborts stalled streaming request bodies on transport signal abort and http.close()', async () => {
    const descriptor = connection('http://127.0.0.1:1/mcp');
    if (descriptor.transport.kind !== 'http') throw new Error('HTTP');

    const ac = new AbortController();
    const httpBySignal = new McpPinnedHttp(
      descriptor.transport,
      { ...DEFAULT_MCP_LIMITS, maxFrameBytes: 1024 },
      async () => ({}),
      ac.signal
    );
    let signalCancelled = false;
    const stalledForSignal = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
      },
      cancel() {
        signalCancelled = true;
        return new Promise<void>(() => {});
      }
    });
    const signalTimer = setTimeout(() => ac.abort(), 25);
    try {
      await expect(
        Promise.race([
          httpBySignal.fetch(descriptor.transport.url, {
            method: 'POST',
            body: stalledForSignal,
            duplex: 'half'
          } as RequestInit),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('hung_on_signal')), 300)
          )
        ])
      ).rejects.toThrow('closed');
      expect(signalCancelled).toBe(true);
    } finally {
      clearTimeout(signalTimer);
      await httpBySignal.close();
    }

    const httpByClose = new McpPinnedHttp(
      descriptor.transport,
      { ...DEFAULT_MCP_LIMITS, maxFrameBytes: 1024 },
      async () => ({}),
      new AbortController().signal
    );
    let closeCancelled = false;
    const stalledForClose = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
      },
      cancel() {
        closeCancelled = true;
      }
    });
    const closeTimer = setTimeout(() => void httpByClose.close(), 25);
    try {
      await expect(
        Promise.race([
          httpByClose.fetch(descriptor.transport.url, {
            method: 'POST',
            body: stalledForClose,
            duplex: 'half'
          } as RequestInit),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('hung_on_close')), 300)
          )
        ])
      ).rejects.toThrow('closed');
      expect(closeCancelled).toBe(true);
    } finally {
      clearTimeout(closeTimer);
      await httpByClose.close();
    }
  });
});

describe('MCP preflight cancellation and deadline ownership', () => {
  it('deadline covers the first authority await and close does not await an abandoned read', async () => {
    const blocked = deferred();
    const descriptor = connection('http://127.0.0.1:1/mcp');
    let signal: AbortSignal | undefined;
    const client = runtime(descriptor, {
      limits: { timeoutMs: 20 },
      authority: {
        authorize: async (input) => {
          signal = input.signal;
          await blocked.promise;
          return descriptor;
        }
      }
    });
    try {
      await expect(
        client.call({ invocation, connectionId: 'connection', toolName: 'echo', arguments: {} })
      ).rejects.toThrow('canceled');
      expect(signal?.aborted).toBe(true);
      await client.close();
    } finally {
      blocked.resolve();
      await client.close();
    }
  });
  it('close aborts an active authority read before its deadline', async () => {
    const blocked = deferred();
    const entered = deferred();
    const descriptor = connection('http://127.0.0.1:1/mcp');
    const client = runtime(descriptor, {
      authority: {
        authorize: async () => {
          entered.resolve();
          await blocked.promise;
          return descriptor;
        }
      }
    });
    const call = client.listTools(invocation, 'connection').catch((error: unknown) => error);
    await entered.promise;
    await client.close();
    expect(await call).toBeInstanceOf(Error);
    blocked.resolve();
  });
  it('credential read receives the same cancellation, sends no wire and cannot start late IO', async () => {
    const peer = await httpFixture();
    const blocked = deferred();
    const entered = deferred();
    let signal: AbortSignal | undefined;
    const client = runtime(connection(peer.url), {
      credentials: {
        resolve: async (input) => {
          signal = input.signal;
          entered.resolve();
          await blocked.promise;
          return { headers: {}, sensitiveValues: [] };
        }
      }
    });
    const call = client.call({
      invocation,
      connectionId: 'connection',
      toolName: 'echo/a:b.c',
      arguments: { value: 'x' }
    });
    await entered.promise;
    await client.close();
    expect((await call).record.state).toBe('refused');
    expect(signal?.aborted).toBe(true);
    blocked.resolve();
    await tick();
    expect(peer.wire).toHaveLength(0);
    await peer.close();
  });
  it('caller cancellation removes a queued waiter immediately', async () => {
    const peer = await httpFixture();
    const client = runtime(connection(peer.url), { limits: { maxActive: 1, maxQueued: 1 } });
    const pending = client.call({
      invocation,
      connectionId: 'connection',
      toolName: 'hang',
      arguments: {}
    });
    while (!peer.calls.length) await tick();
    const abort = new AbortController();
    const waiting = client.listTools(invocation, 'connection', abort.signal);
    abort.abort();
    await expect(waiting).rejects.toThrow('canceled');
    const replacement = client.listTools(invocation, 'connection').catch((error: unknown) => error);
    await client.close();
    expect(await replacement).toBeInstanceOf(Error);
    expect((await pending).record.state).toBe('unknown');
    await peer.close();
  });
  it('late host.open result is owned until the actual child exits, with no handshake sent', async () => {
    const gate = deferred();
    const entered = deferred();
    const abort = new AbortController();
    const owned = childHost();
    const client = runtime(
      {
        ...connection('http://unused'),
        transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'first-party' }
      },
      {
        host: {
          open: async (input) => {
            entered.resolve();
            await gate.promise;
            return owned.host.open(input);
          }
        }
      }
    );
    const pending = client.call({
      invocation,
      connectionId: 'connection',
      toolName: 'echo/a:b.c',
      arguments: { value: 'x' },
      signal: abort.signal
    });
    await entered.promise;
    abort.abort();
    expect((await pending).record.state).toBe('refused');
    let closed = false;
    const closing = client.close().then(() => {
      closed = true;
    });
    await tick();
    expect(closed).toBe(false);
    gate.resolve();
    await closing;
    expect(owned.spawned).toBe(1);
    expect(owned.exited).toBe(1);
    expect(owned.wire).toHaveLength(0);
  });
  it('unconfirmed late owner makes close reject at its deadline; eventual child is still cleaned', async () => {
    const gate = deferred();
    const entered = deferred();
    const abort = new AbortController();
    const owned = childHost();
    const client = runtime(
      {
        ...connection('http://unused'),
        transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'first-party' }
      },
      {
        limits: { closeTimeoutMs: 20 },
        host: {
          open: async (input) => {
            entered.resolve();
            await gate.promise;
            return owned.host.open(input);
          }
        }
      }
    );
    const pending = client
      .listTools(invocation, 'connection', abort.signal)
      .catch((error: unknown) => error);
    await entered.promise;
    abort.abort();
    expect(await pending).toBeInstanceOf(Error);
    await expect(client.close()).rejects.toThrow('cleanup_unconfirmed');
    gate.resolve();
    while (owned.exited !== 1) await tick();
    expect(owned.wire).toHaveLength(0);
  });
  it('progress consumer plus real host cleanup failure creates no unhandled rejection', async () => {
    const owned = childHost();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', listener);
    const client = runtime(
      {
        ...connection('http://unused'),
        transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'first-party' }
      },
      {
        host: {
          open: async (input) => {
            const child = await owned.host.open(input);
            return {
              ...child,
              close: async () => {
                await child.close();
                throw new Error('fixture cleanup failure');
              }
            };
          }
        }
      }
    );
    try {
      await expect(
        client.call({
          invocation,
          connectionId: 'connection',
          toolName: 'progress',
          arguments: {},
          onProgress: () => {
            throw new Error('consumer');
          }
        })
      ).rejects.toThrow('cleanup_unconfirmed');
      await expect(client.close()).rejects.toThrow();
      await tick();
      expect(unhandled).toEqual([]);
      expect(owned.exited).toBe(1);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});

it('stdio cancellation sends the SDK notification and still waits child cleanup', async () => {
  const owned = childHost();
  const abort = new AbortController();
  const client = runtime(
    {
      ...connection('http://unused'),
      transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'first-party' }
    },
    { host: owned.host }
  );
  const pending = client.call({
    invocation,
    connectionId: 'connection',
    toolName: 'hang',
    arguments: {},
    signal: abort.signal
  });
  while (!owned.wire.some((message) => message.method === 'tools/call')) await tick();
  abort.abort();
  try {
    expect((await pending).record.state).toBe('unknown');
    expect(owned.wire.some((message) => message.method === 'notifications/cancelled')).toBe(true);
    expect(owned.exited).toBe(1);
  } finally {
    await client.close();
  }
});
