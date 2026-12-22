import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryMcpIntentStore, McpBoundaryError } from '@keeco/protocol-mcp';
import {
  childHost,
  connection,
  httpFixture,
  invocation,
  runtime
} from './fixtures/mcp-host/helpers.js';

/**
 * WP09 §18 — the explicit stateful owner/lease interface. One connection
 * stays open across calls (the browser-use MCP provider's requirement), with
 * the SAME per-call discipline: authority re-checks on every message, per-call
 * intent idempotency, serialized scopes, confirmed cleanup. The default
 * generic path stays per-call — pinned here side by side so the two modes
 * cannot silently converge.
 */

let peer: Awaited<ReturnType<typeof httpFixture>>;
beforeEach(async () => {
  peer = await httpFixture();
});
afterEach(async () => {
  await peer.close();
});

/**
 * Every distinct tool call carries a FRESH callId/attemptId — one callId is
 * one intent (admit refuses a changed digest on the same identity). Only the
 * idempotency test pins one invocation across two submissions.
 */
let sequence = 0;
const freshInvocation = () => ({
  ...invocation,
  callId: `call-${++sequence}`,
  attemptId: `attempt-${sequence}`
});
const callInput = (toolName: string, args: Record<string, unknown> = {}) => ({
  invocation: freshInvocation(),
  toolName,
  arguments: args
});

describe('MCP stateful owner session (stdio child lifetime)', () => {
  it('holds ONE child across list+calls and confirms its exit on close', async () => {
    const owned = childHost();
    const client = runtime(
      {
        ...connection(peer.url),
        transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'first-party' }
      },
      { host: owned.host }
    );
    try {
      const session = await client.openSession({ invocation, connectionId: 'connection' });
      const tools = await session.listTools(invocation);
      expect(tools.map((tool) => tool.name)).toContain('echo/a:b.c');
      const first = await session.call(callInput('echo/a:b.c', { value: 'one' }));
      const second = await session.call(callInput('echo/a:b.c', { value: 'two' }));
      expect(first.record.state).toBe('succeeded');
      expect(second.record.state).toBe('succeeded');
      // One process served the whole sequence — the stateful contract.
      expect(owned.spawned).toBe(1);
      expect(owned.exited).toBe(0);
      await session.close();
      expect(owned.exited).toBe(1);
      // Close is idempotent.
      await session.close();
    } finally {
      await client.close();
    }
  });

  it('refuses calls after close and after runtime shutdown', async () => {
    const owned = childHost();
    const client = runtime(
      {
        ...connection(peer.url),
        transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'first-party' }
      },
      { host: owned.host }
    );
    const session = await client.openSession({ invocation, connectionId: 'connection' });
    await session.close();
    await expect(session.call(callInput('echo/a:b.c', { value: 'late' }))).rejects.toThrow(
      McpBoundaryError
    );
    // Runtime close sweeps a still-open stateful session too.
    const second = await client.openSession({ invocation, connectionId: 'connection' });
    await client.close();
    await expect(second.call(callInput('echo/a:b.c', { value: 'swept' }))).rejects.toThrow(
      McpBoundaryError
    );
    expect(owned.exited).toBe(2);
  });

  it('aborting the session lifetime signal closes the child — no leak', async () => {
    const owned = childHost();
    const client = runtime(
      {
        ...connection(peer.url),
        transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'first-party' }
      },
      { host: owned.host }
    );
    try {
      const lifetime = new AbortController();
      const session = await client.openSession({
        invocation,
        connectionId: 'connection',
        signal: lifetime.signal
      });
      expect((await session.call(callInput('echo/a:b.c', { value: 'x' }))).record.state).toBe(
        'succeeded'
      );
      lifetime.abort();
      for (let i = 0; i < 50 && owned.exited === 0; i++)
        await new Promise((r) => setTimeout(r, 20));
      expect(owned.exited).toBe(1);
    } finally {
      await client.close();
    }
  });

  it('concurrent close calls all wait for in-flight drain and confirmed child exit', async () => {
    const owned = childHost();
    const client = runtime(
      {
        ...connection(peer.url),
        transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'first-party' }
      },
      { host: owned.host, limits: { timeoutMs: 8_000 } }
    );
    try {
      const session = await client.openSession({ invocation, connectionId: 'connection' });
      const abort = new AbortController();
      const hanging = session.call({ ...callInput('hang'), signal: abort.signal });
      // Allow the call to enter runSerialized before initiating concurrent closes.
      await new Promise((r) => setTimeout(r, 30));
      let secondResolved = false;
      const firstClose = session.close();
      const secondClose = session.close().then(() => {
        secondResolved = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(secondResolved).toBe(false);
      expect(owned.exited).toBe(0);
      abort.abort();
      await Promise.all([hanging, firstClose, secondClose]);
      expect(secondResolved).toBe(true);
      expect(owned.exited).toBe(1);
    } finally {
      await client.close();
    }
  });

  it('aborting the session lifetime signal fences new calls before intent admission', async () => {
    const store = new InMemoryMcpIntentStore();
    const admitSpy = store.admit.bind(store);
    let admissions = 0;
    store.admit = async (input) => {
      admissions += 1;
      return admitSpy(input);
    };
    const client = runtime(connection(peer.url), { store });
    try {
      const lifetime = new AbortController();
      const session = await client.openSession({
        invocation,
        connectionId: 'connection',
        signal: lifetime.signal
      });
      lifetime.abort();
      await expect(
        session.call(callInput('echo/a:b.c', { value: 'after-lifetime-abort' }))
      ).rejects.toMatchObject({ code: 'closed' });
      expect(admissions).toBe(0);
    } finally {
      await client.close();
    }
  });

  it('validates resource URIs on stateful readResource identically to per-call mode', async () => {
    const client = runtime(connection(peer.url));
    try {
      const session = await client.openSession({ invocation, connectionId: 'connection' });
      await expect(session.readResource(invocation, '')).rejects.toMatchObject({
        code: 'invalid_resource_uri'
      });
      await expect(session.readResource(invocation, 'file:///bad\nuri')).rejects.toMatchObject({
        code: 'invalid_resource_uri'
      });
      await session.close();
    } finally {
      await client.close();
    }
  });
});

describe('MCP stateful owner session (discipline identical to per-call)', () => {
  it('re-checks authority per message with the live scope, and refuses mid-session changes', async () => {
    const descriptor = connection(peer.url);
    const operations: Array<{ operation: string; toolName?: string | undefined }> = [];
    let revision = descriptor;
    const client = runtime(descriptor, {
      authority: {
        authorize: async ({ operation, toolName }) => {
          operations.push({ operation, toolName });
          return revision;
        }
      }
    });
    try {
      const session = await client.openSession({ invocation, connectionId: 'connection' });
      expect(operations.some((entry) => entry.operation === 'connect')).toBe(true);
      await session.listTools(invocation);
      expect(operations.some((entry) => entry.operation === 'list')).toBe(true);
      const succeeded = await session.call(callInput('echo/a:b.c', { value: 'scoped' }));
      expect(succeeded.record.state).toBe('succeeded');
      expect(
        operations.filter((entry) => entry.operation === 'call' && entry.toolName === 'echo/a:b.c')
          .length
      ).toBeGreaterThan(0);
      // A mid-session approval change (digest mismatch) refuses the next call
      // BEFORE admission — same as the per-call mode's pre-admission refusals,
      // nothing is recorded because no intent exists yet.
      revision = { ...descriptor, revision: 'r2' };
      await expect(
        session.call(callInput('echo/a:b.c', { value: 'after-change' }))
      ).rejects.toThrow(/connection_changed/);
      await session.close();
    } finally {
      await client.close();
    }
  });

  it('keeps per-call intent idempotency: same invocation replays, fresh ones admit', async () => {
    const client = runtime(connection(peer.url));
    try {
      const session = await client.openSession({ invocation, connectionId: 'connection' });
      const once = freshInvocation();
      const first = await session.call({
        invocation: once,
        toolName: 'echo/a:b.c',
        arguments: { value: 'idem' }
      });
      expect(first.replay).toBe(false);
      expect(first.record.state).toBe('succeeded');
      const replay = await session.call({
        invocation: once,
        toolName: 'echo/a:b.c',
        arguments: { value: 'idem' }
      });
      expect(replay.replay).toBe(true);
      expect(replay.record.id).toBe(first.record.id);
      const fresh = await session.call(callInput('echo/a:b.c', { value: 'fresh' }));
      expect(fresh.replay).toBe(false);
      expect(fresh.record.id).not.toBe(first.record.id);
      // Wire-level proof of the held connection: three submitted calls + a
      // catalog re-list per dispatched call crossed ONE modern-era handshake
      // (server/discover) — the replayed call added nothing, and the per-call
      // mode opens a fresh handshake per call (contrast test below).
      expect(peer.wire.filter((entry) => entry.body.method === 'server/discover')).toHaveLength(1);
      await session.close();
    } finally {
      await client.close();
    }
  });

  it('serializes scopes: a concurrent call refuses session_busy, the queue drains', async () => {
    const client = runtime(connection(peer.url), { limits: { timeoutMs: 8_000 } });
    try {
      const session = await client.openSession({ invocation, connectionId: 'connection' });
      const abort = new AbortController();
      const hanging = session.call({ ...callInput('hang'), signal: abort.signal });
      // The hang is in flight; a second call must refuse, not interleave.
      await expect(session.call(callInput('echo/a:b.c', { value: 'busy' }))).rejects.toThrow(
        /session_busy/
      );
      abort.abort();
      const settled = await hanging;
      expect(['refused', 'unknown']).toContain(settled.record.state);
      // The session still serves after the in-flight call drained.
      const next = await session.call(callInput('echo/a:b.c', { value: 'after-drain' }));
      expect(next.record.state).toBe('succeeded');
      await session.close();
    } finally {
      await client.close();
    }
  });

  it('reports remote tool errors and validates arguments exactly like the per-call mode', async () => {
    const client = runtime(connection(peer.url));
    try {
      const session = await client.openSession({ invocation, connectionId: 'connection' });
      expect((await session.call(callInput('error'))).record.state).toBe('tool-error');
      const invalid = await session.call(callInput('echo/a:b.c', { value: 9 }));
      expect(invalid.record.state).toBe('refused');
      expect(invalid.record.failure).toBe('invalid_arguments');
      await session.close();
    } finally {
      await client.close();
    }
  });
});

describe('MCP default generic path stays per-call (unchanged)', () => {
  it('two per-call invocations open and close the transport each time', async () => {
    const owned = childHost();
    const client = runtime(
      {
        ...connection(peer.url),
        transport: { kind: 'stdio', executableId: 'fixture', isolationProfile: 'first-party' }
      },
      { host: owned.host }
    );
    try {
      const first = await client.call({
        invocation,
        connectionId: 'connection',
        toolName: 'echo/a:b.c',
        arguments: { value: 'a' }
      });
      const second = await client.call({
        invocation: { ...invocation, callId: 'call-b', attemptId: 'attempt-b' },
        connectionId: 'connection',
        toolName: 'echo/a:b.c',
        arguments: { value: 'b' }
      });
      expect(first.record.state).toBe('succeeded');
      expect(second.record.state).toBe('succeeded');
      expect(owned.spawned).toBe(2);
      expect(owned.exited).toBe(2);
    } finally {
      await client.close();
    }
  });

  it('opens a fresh handshake per call over HTTP — contrast with the held session', async () => {
    const client = runtime(connection(peer.url));
    try {
      for (const value of ['a', 'b'])
        expect(
          (
            await client.call({
              invocation: freshInvocation(),
              connectionId: 'connection',
              toolName: 'echo/a:b.c',
              arguments: { value }
            })
          ).record.state
        ).toBe('succeeded');
      expect(peer.wire.filter((entry) => entry.body.method === 'server/discover')).toHaveLength(2);
    } finally {
      await client.close();
    }
  });
});
