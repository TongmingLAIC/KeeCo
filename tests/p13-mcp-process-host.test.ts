import { describe, expect, it } from 'vitest';
import { getEventListeners } from 'node:events';
import { execPath } from 'node:process';
import {
  createNodeProcessHost,
  McpBoundaryError,
  type ApprovedMcpConnection
} from '@keeco/protocol-mcp';
import { invocation } from './fixtures/mcp-host/helpers.js';

// WRITTEN, NOT RUN (未运行) — B06/V89 static suite for the production stdio
// process host. These tests exercise the REAL owner against REAL node
// children: the approved-executable allowlist, the sealed-environment
// inheritance rule (the child gets EXACTLY the leased env, never the host's),
// exit confirmation, SIGTERM→SIGKILL escalation, abort cleanup and the
// missing-entry convergence path. P16 unified verification runs them.

const stdioConnection = (executableId: string): ApprovedMcpConnection => ({
  id: 'connection-stdio',
  revision: 'r1',
  installationId: 'install',
  credentialRef: null,
  transport: { kind: 'stdio', executableId, isolationProfile: 'default' }
});

const diagnostics: { name: string; message: string }[] = [];

/** A child that prints its whole environment as one JSON line and exits. */
const dumpEnvExecutable = {
  entry: execPath,
  args: ['-e', 'process.stdout.end(JSON.stringify(process.env))']
};
/** A child that stays alive until killed (default SIGTERM termination). */
const idleExecutable = {
  entry: execPath,
  args: ['-e', 'setInterval(() => {}, 1_000)']
};
/** A child that IGNORES SIGTERM — only SIGKILL can end it. The handler is
 * installed BEFORE the readiness line: a synchronous pipe write means the
 * parent observing "ready\n" proves the handler is already in place, so
 * close()'s SIGTERM can never race the bootstrap and kill the child by
 * default disposition (which would make escalation unfalsifiable). */
const stubbornExecutable = {
  entry: execPath,
  args: [
    '-e',
    'process.on("SIGTERM", () => { process.stdout.write("GOT-TERM\\n"); }); process.stdout.write("ready\\n"); setInterval(() => {}, 1_000)'
  ]
};

const host = () =>
  createNodeProcessHost({
    executables: {
      'dump-env': dumpEnvExecutable,
      idle: idleExecutable,
      stubborn: stubbornExecutable
    },
    killGraceMs: 200,
    onDiagnostic: (event) => diagnostics.push(event)
  });

const readAll = async (stream: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  await new Promise<void>((resolve) => stream.once('end', resolve));
  return Buffer.concat(chunks).toString('utf8');
};

describe('createNodeProcessHost: operator-approved stdio children (B06/V89)', () => {
  it('refuses a non-stdio transport without touching the process table', async () => {
    const handle = host();
    const httpConnection: ApprovedMcpConnection = {
      id: 'connection-http',
      revision: 'r1',
      installationId: 'install',
      credentialRef: null,
      transport: {
        kind: 'http',
        url: 'http://127.0.0.1:1/mcp',
        addresses: ['127.0.0.1'],
        allowPrivateNetwork: false
      }
    };
    await expect(
      handle.open({
        invocation,
        connection: httpConnection,
        environment: {},
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({ code: 'transport_not_stdio' });
    expect(handle.stats()).toEqual({ spawned: 0, exited: 0 });
  });

  it('refuses an executableId outside the operator-approved set and spawns nothing', async () => {
    const handle = host();
    const before = diagnostics.length;
    await expect(
      handle.open({
        invocation,
        connection: stdioConnection('not-in-the-set'),
        environment: {},
        signal: new AbortController().signal
      })
    ).rejects.toMatchObject({ code: 'executable_not_approved' });
    expect(handle.stats()).toEqual({ spawned: 0, exited: 0 });
    expect(
      diagnostics.slice(before).some((event) => event.name === 'executable_not_approved')
    ).toBe(true);
  });

  it('passes EXACTLY the leased environment to the child — the host environment is never inherited', async () => {
    const handle = host();
    const leased = { MCP_LEASED_MARKER: 'sealed-by-approval', MCP_ONLY: 'value-2' };
    const owned = await handle.open({
      invocation,
      connection: stdioConnection('dump-env'),
      environment: leased,
      signal: new AbortController().signal
    });
    const observed = JSON.parse(await readAll(owned.stdout)) as Record<string, string>;
    // The child saw the lease verbatim and NOTHING else: no PATH, no HOME,
    // no host secrets — the seal is the entire environment. macOS injects
    // __CF_USER_TEXT_ENCODING at the OS level into every spawn regardless of
    // the env passed — that is not host inheritance; everything else is.
    const osMandated = new Set(['__CF_USER_TEXT_ENCODING']);
    const inherited = Object.fromEntries(
      Object.entries(observed).filter(([name]) => !osMandated.has(name))
    );
    expect(inherited).toEqual(leased);
    await owned.close();
    expect(handle.stats()).toEqual({ spawned: 1, exited: 1 });
  });

  it('confirms a SIGTERM-terminating child exited on close', async () => {
    const handle = host();
    const owned = await handle.open({
      invocation,
      connection: stdioConnection('idle'),
      environment: {},
      signal: new AbortController().signal
    });
    await owned.close();
    expect(handle.stats()).toEqual({ spawned: 1, exited: 1 });
    expect(diagnostics.some((event) => event.name === 'kill_escalated')).toBe(false);
  });

  it('escalates to SIGKILL after the grace deadline for a SIGTERM-ignoring child', async () => {
    const handle = host();
    const owned = await handle.open({
      invocation,
      connection: stdioConnection('stubborn'),
      environment: {},
      signal: new AbortController().signal
    });
    const started = Date.now();
    // Wait for the child's readiness line: its SIGTERM handler must be
    // installed before close() — otherwise SIGTERM lands during bootstrap
    // and the default termination makes escalation unfalsifiable.
    await new Promise<void>((resolve) => owned.stdout.once('data', () => resolve()));
    // killGraceMs is 200ms; a clean SIGTERM path would also finish fast, so
    // the diagnostic + balanced stats carry the assertion.
    await owned.close();
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(handle.stats()).toEqual({ spawned: 1, exited: 1 });
    expect(diagnostics.some((event) => event.name === 'kill_escalated')).toBe(true);
  });

  it('never orphans a child whose admission signal aborts before the transport takes ownership', async () => {
    const handle = host();
    const controller = new AbortController();
    const owned = await handle.open({
      invocation,
      connection: stdioConnection('idle'),
      environment: {},
      signal: controller.signal
    });
    controller.abort();
    await owned.exited;
    expect(handle.stats()).toEqual({ spawned: 1, exited: 1 });
    await owned.close();
    expect(handle.stats()).toEqual({ spawned: 1, exited: 1 });
  });

  it('converges on a missing executable entry: close resolves and stats stay balanced', async () => {
    const handle = createNodeProcessHost({
      executables: { ghost: { entry: '/nonexistent/keeco-mcp-ghost-entry' } },
      killGraceMs: 200,
      onDiagnostic: (event) => diagnostics.push(event)
    });
    const owned = await handle.open({
      invocation,
      connection: stdioConnection('ghost'),
      environment: {},
      signal: new AbortController().signal
    });
    await owned.exited;
    await owned.close();
    expect(handle.stats()).toEqual({ spawned: 1, exited: 1 });
    expect(diagnostics.some((event) => event.name === 'spawn_failed')).toBe(true);
  });

  it('refuses are McpBoundaryError facts, never bare crashes', async () => {
    const handle = host();
    let observed: unknown;
    try {
      await handle.open({
        invocation,
        connection: stdioConnection('missing'),
        environment: {},
        signal: new AbortController().signal
      });
    } catch (error) {
      observed = error;
    }
    expect(observed).toBeInstanceOf(McpBoundaryError);
    expect((observed as McpBoundaryError).code).toBe('executable_not_approved');
  });
});

it('refuses a relative approved entry without relying on ambient executable search', async () => {
  const handle = createNodeProcessHost({ executables: { relative: { entry: 'node' } } });
  await expect(
    handle.open({
      invocation,
      connection: stdioConnection('relative'),
      environment: {},
      signal: new AbortController().signal
    })
  ).rejects.toMatchObject({ code: 'executable_not_approved' });
  expect(handle.stats()).toEqual({ spawned: 0, exited: 0 });
});

it('refuses inherited Object.prototype executableIds as McpBoundaryError without spawning', async () => {
  const handle = host();
  for (const executableId of ['toString', 'constructor', 'valueOf', '__proto__']) {
    let observed: unknown;
    try {
      await handle.open({
        invocation,
        connection: stdioConnection(executableId),
        environment: {},
        signal: new AbortController().signal
      });
    } catch (error) {
      observed = error;
    }
    expect(observed, executableId).toBeInstanceOf(McpBoundaryError);
    expect((observed as McpBoundaryError).code, executableId).toBe('executable_not_approved');
  }
  expect(handle.stats()).toEqual({ spawned: 0, exited: 0 });
});

it('removes the AbortSignal listener after a stdio child exits', async () => {
  const handle = host();
  const controller = new AbortController();
  const owned = await handle.open({
    invocation,
    connection: stdioConnection('dump-env'),
    environment: {},
    signal: controller.signal
  });
  expect(getEventListeners(controller.signal, 'abort').length).toBe(1);
  await readAll(owned.stdout);
  await owned.exited;
  expect(getEventListeners(controller.signal, 'abort').length).toBe(0);
  await owned.close();
});
