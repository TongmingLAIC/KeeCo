import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { createServer as createTcpServer, connect as tcpConnect } from 'node:net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  IsolatedStdioHost,
  STDIO_PROFILE_ID,
  STDIO_PROFILE_VERSION,
  createOsIsolatedAgentHost,
  isRefusedResolvedAddress,
  probePlatformIsolation,
  wrapWithResourceLimits,
  type EgressEvent,
  type PlatformIsolationCapabilities
} from '../packages/agent-runtime/src/execution/process-host.js';
import {
  pidAlive,
  spawnOwned,
  terminateProcessGroup
} from '../packages/agent-runtime/src/execution/process-lifecycle.js';

const FIXTURES = fileURLToPath(new URL('./fixtures/isolated-stdio/', import.meta.url));
const SEATBELT = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
const MARKER = 'keeco-p07l-secret';

/** Promise.withResolvers for lib targets below es2024 (Node 24 runs it natively). */
function withResolvers<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function principal() {
  return {
    tenantId: 'tenant-a',
    workspaceId: 'ws-1',
    subject: 'test',
    connectionId: 'conn-1'
  };
}

function profile() {
  return { id: STDIO_PROFILE_ID, version: STDIO_PROFILE_VERSION, network: 'none' as const };
}

async function readLine(stream: NodeJS.ReadableStream, timeoutMs = 5_000): Promise<string> {
  stream.setEncoding('utf8');
  let buffer = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('stdout line timeout')), timeoutMs);
    const onData = (chunk: string): void => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline >= 0) {
        clearTimeout(timer);
        stream.off('data', onData);
        resolve(buffer.slice(0, newline));
      }
    };
    stream.on('data', onData);
  });
}

const closers: Array<{ close(): Promise<unknown> }> = [];
afterEach(async () => {
  for (const item of closers.splice(0)) await item.close();
});

describe('isolated stdio host platform probe', () => {
  it('does not treat an isolation string as a sandbox and never claims memory quotas', () => {
    const capabilities = probePlatformIsolation();
    expect(capabilities.memoryLimits).toBe(false);
    expect(capabilities.resourceLimits?.memory).toBe(false);
    if (SEATBELT) {
      expect(capabilities.osIsolation).toBe(true);
      expect(capabilities.adapter).toBe('macos-seatbelt');
      expect(capabilities.profiles).toContain(STDIO_PROFILE_ID);
      expect(capabilities.network).toEqual(['none', 'egress-allowlist']);
      expect(capabilities.resourceLimits?.processCount).toBe(true);
      expect(capabilities.resourceLimits?.wallClock).toBe(true);
      // cpuLimits is a probe result (setrlimit through /bin/sh), not an assumption.
      expect(capabilities.cpuLimits).toBe(capabilities.resourceLimits?.cpuTime);
    } else {
      expect(capabilities.osIsolation).toBe(false);
      expect(capabilities.adapter).toBe('none');
      expect(capabilities.cpuLimits).toBe(false);
      expect(capabilities.network).toEqual([]);
    }
  });

  it('refuses open network, legacy cpu fields, unprovable limits, bad allowlists and unknown profiles', async () => {
    const host = new IsolatedStdioHost();
    closers.push(host);
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const launch = (profile: Record<string, unknown>) =>
      host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}echo-agent.mjs`],
        profile: { id: STDIO_PROFILE_ID, version: STDIO_PROFILE_VERSION, ...profile },
        principal: principal(),
        workspace: { root: workspace }
      });
    try {
      await expect(launch({ network: 'open' })).rejects.toMatchObject({
        code: /network_unsupported|isolation_unavailable/
      });
      await expect(launch({ cpu: 1 })).rejects.toMatchObject({
        code: /resource_limit_unsupported|isolation_unavailable/
      });
      await expect(launch({ memoryBytes: 1 })).rejects.toMatchObject({
        code: /resource_limit_unsupported|isolation_unavailable/
      });
      await expect(launch({ limits: { memoryBytes: 100_000_000 } })).rejects.toMatchObject({
        code: /resource_limit_unsupported|isolation_unavailable/
      });
      await expect(launch({ limits: { maxProcesses: 2 } })).rejects.toMatchObject({
        code: /resource_limit_unsupported|isolation_unavailable/
      });
      await expect(launch({ limits: { cpuSeconds: 0 } })).rejects.toMatchObject({
        code: /invalid_args|isolation_unavailable/
      });
      await expect(launch({ network: { egressHosts: ['api.example.com'] } })).rejects.toMatchObject(
        { code: /invalid_args|isolation_unavailable/ }
      );
      await expect(
        launch({ network: { egressHosts: ['https://api.example.com/v1'] } })
      ).rejects.toMatchObject({ code: /invalid_args|isolation_unavailable/ });
      await expect(launch({ network: { egress: [] } })).rejects.toMatchObject({
        code: /invalid_args|isolation_unavailable/
      });
      await expect(
        launch({ network: { egress: [{ host: '*.example.com', port: 443, protocol: 'https' }] } })
      ).rejects.toMatchObject({ code: /invalid_args|isolation_unavailable/ });
      await expect(
        launch({ network: { egress: [{ host: 'api.example.com', port: 443, protocol: 'ftp' }] } })
      ).rejects.toMatchObject({ code: /invalid_args|isolation_unavailable/ });
      await expect(launch({ network: 'egress-allowlist' })).rejects.toMatchObject({
        code: /invalid_args|isolation_unavailable/
      });
      await expect(
        host.spawn({
          executable: process.execPath,
          args: [`${FIXTURES}echo-agent.mjs`],
          profile: { id: 'linux-bwrap-v1', version: '1' },
          principal: principal(),
          workspace: { root: workspace }
        })
      ).rejects.toMatchObject({ code: /isolation_unavailable|profile_unsupported/ });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('classifies DNS answers that must never back an approved hostname', () => {
    for (const refused of [
      '127.0.0.1',
      '127.9.9.9',
      '0.0.0.0',
      '169.254.1.1',
      '224.0.0.1',
      '::1',
      '::',
      'fe80::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      'not-an-ip'
    ]) {
      expect(isRefusedResolvedAddress(refused)).toBe(true);
    }
    for (const allowed of [
      '93.184.216.34',
      '10.0.0.5',
      '192.168.1.9',
      '2606:2800:220:1:248:1893:25c8:1946',
      '::ffff:93.184.216.34'
    ]) {
      expect(isRefusedResolvedAddress(allowed)).toBe(false);
    }
  });

  it('refuses non-canonical IPv6, hex IPv4-mapped, transition-embedded, and cloud IMDS answers', () => {
    for (const refused of [
      // Hex-form and expanded IPv4-mapped IPv6 targeting loopback/IMDS/unspecified/multicast
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '::ffff:a83f:8110',
      '::ffff:6464:64c8',
      '::ffff:0:0',
      '::ffff:e000:1',
      '0:0:0:0:0:ffff:127.0.0.1',
      '0:0:0:0:0:ffff:7f00:1',
      // Non-canonical IPv6 loopback, unspecified, and deprecated IPv4-compatible/translated forms
      '0::1',
      '::0:1',
      '0000::1',
      '0:0::0',
      '::0',
      '::127.0.0.1',
      '::169.254.169.254',
      '::ffff:0:127.0.0.1',
      '::ffff:0:a9fe:a9fe',
      // NAT64, 6to4, Teredo, and deprecated site-local
      '64:ff9b::127.0.0.1',
      '64:ff9b::169.254.169.254',
      '64:ff9b::168.63.129.16',
      '3fff::1',
      '3fff:0fff::1',
      '2002:7f00:1::1',
      '2002:a9fe:a9fe::1',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      'fec0::1',
      // Cloud metadata endpoints outside 169.254.0.0/16
      '168.63.129.16',
      '100.64.0.1',
      '100.100.100.200',
      '::ffff:168.63.129.16',
      '::ffff:100.100.100.200',
      'fd00:ec2::254',
      'fd00:0ec2::0254'
    ]) {
      expect(isRefusedResolvedAddress(refused), refused).toBe(true);
    }
    for (const allowed of [
      '::ffff:5db8:d822',
      '0:0:0:0:0:ffff:93.184.216.34',
      '::ffff:10.0.0.5',
      '64:ff9b::93.184.216.34',
      '2002:5db8:d822::1',
      'fd12:3456:789a::1'
    ]) {
      expect(isRefusedResolvedAddress(allowed), allowed).toBe(false);
    }
  });

  it('wraps the confined argv in a non-forking setrlimit launcher only when limits apply', () => {
    const confined = ['/usr/bin/sandbox-exec', '-f', '/tmp/x.sb', '/bin/echo', 'hi'];
    expect(
      wrapWithResourceLimits(confined, { cpuSeconds: null, maxProcesses: null, wallClockMs: 5 })
    ).toEqual(confined);
    const wrapped = wrapWithResourceLimits(confined, {
      cpuSeconds: 3,
      maxProcesses: 1,
      wallClockMs: null
    });
    expect(wrapped[0]).toBe('/bin/sh');
    expect(wrapped[1]).toBe('-c');
    expect(wrapped[2]).toBe('ulimit -t 3 && ulimit -u 1 && exec "$@"');
    expect(wrapped.slice(4)).toEqual(confined);
  });

  it('createOsIsolatedAgentHost refuses Linux, Windows and a macOS without sandbox-exec', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const unsupported = (platform: NodeJS.Platform): PlatformIsolationCapabilities => ({
      platform,
      osIsolation: false,
      adapter: 'none',
      profiles: [],
      network: [],
      cpuLimits: false,
      memoryLimits: false,
      notes: []
    });
    try {
      for (const platform of ['linux', 'win32', 'darwin'] as const) {
        expect(() =>
          createOsIsolatedAgentHost(
            { principal: principal(), workspace: { root: workspace } },
            { probe: () => unsupported(platform) }
          )
        ).toThrow(expect.objectContaining({ code: 'platform_unsupported' }));
      }
      expect(() =>
        createOsIsolatedAgentHost({
          principal: undefined as unknown as ReturnType<typeof principal>,
          workspace: { root: workspace }
        })
      ).toThrow(expect.objectContaining({ code: 'invalid_args' }));
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!SEATBELT)('isolated stdio host (macOS seatbelt)', () => {
  it('completes a first-party stdio round trip without inheriting process.env', async () => {
    process.env.KEECO_PARENT_SECRET = 'from-parent';
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const stderr: string[] = [];
    const host = new IsolatedStdioHost({
      credentials: {
        resolve: async (names) =>
          names.includes('STDIO_INJECTED') ? { STDIO_INJECTED: 'injected-only' } : {}
      },
      onStderr: (line) => stderr.push(line)
    });
    closers.push(host);
    try {
      const echo = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}echo-agent.mjs`],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace }
      });
      echo.stdin.write('hello-stdio\n');
      await expect(readLine(echo.stdout)).resolves.toBe('echo:hello-stdio');
      const cleanup = await echo.close();
      expect(cleanup.released).toBe(true);
      expect(cleanup.remainingPids).toEqual([]);
      expect(cleanup.pipesClosed).toBe(true);
      expect(await pidAlive(echo.pid)).toBe(false);

      const envProc = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}env-probe.mjs`],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace },
        envRefs: ['STDIO_INJECTED']
      });
      const envLine = await readLine(envProc.stdout);
      const env = JSON.parse(envLine) as {
        hasParent: boolean;
        injected: string | null;
        hasPath: boolean;
      };
      expect(env.hasParent).toBe(false);
      expect(env.hasPath).toBe(false);
      expect(env.injected).toBe('injected-only');
      const envCleanup = await envProc.close();
      expect(envCleanup.released).toBe(true);
    } finally {
      delete process.env.KEECO_PARENT_SECRET;
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('blocks secret reads and loopback sockets while allowing the workspace file', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const secretDir = mkdtempSync(join(tmpdir(), 'p07l-secret-'));
    writeFileSync(join(secretDir, 'marker.txt'), MARKER);
    writeFileSync(join(workspace, 'ok.txt'), 'workspace-ok');
    const host = new IsolatedStdioHost();
    closers.push(host);
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    try {
      const port = (listener.address() as { port: number }).port;
      const denied = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}read-secret.mjs`, join(secretDir, 'marker.txt')],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace },
        denyReadPaths: [secretDir]
      });
      await expect(readLine(denied.stdout)).resolves.toMatch(/^denied:EPERM|denied:EACCES/);
      await denied.close();

      const allowed = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}read-secret.mjs`, join(workspace, 'ok.txt')],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace },
        denyReadPaths: [secretDir]
      });
      await expect(readLine(allowed.stdout)).resolves.toBe('readable:workspace-ok');
      await allowed.close();

      const net = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}net-probe.mjs`, '127.0.0.1', String(port)],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace }
      });
      await expect(readLine(net.stdout)).resolves.toMatch(/^denied:(EPERM|EACCES)/);
      await net.close();
    } finally {
      listener.close();
      rmSync(workspace, { recursive: true, force: true });
      rmSync(secretDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('denies detached Node descendants and does not report released while they live', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const sibling = mkdtempSync(join(tmpdir(), 'p07l-sib-'));
    writeFileSync(join(sibling, 'marker.txt'), 'synthetic-other-tenant-marker');
    const host = new IsolatedStdioHost();
    closers.push(host);
    try {
      const siblingProbe = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}read-secret.mjs`, join(sibling, 'marker.txt')],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace }
      });
      await expect(readLine(siblingProbe.stdout)).resolves.toMatch(/^denied:(EPERM|EACCES)/);
      await siblingProbe.close();
      expect(readFileSync(join(sibling, 'marker.txt'), 'utf8')).toBe(
        'synthetic-other-tenant-marker'
      );

      const detach = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}detach-spawn.mjs`],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace }
      });
      const line = await readLine(detach.stdout);
      expect(line).toMatch(/^denied:(EPERM|EACCES)$/);
      const cleanup = await detach.close();
      expect(cleanup.released).toBe(true);
      expect(cleanup.remainingPids).toEqual([]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(sibling, { recursive: true, force: true });
    }
  }, 30_000);

  it('cancels credential resolution and owns children across host.close', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const waiting = new IsolatedStdioHost({
      credentials: {
        resolve: (_names, signal) =>
          new Promise((_resolve, reject) => {
            const fail = (): void => reject(new Error('injector aborted'));
            if (signal?.aborted) fail();
            else signal?.addEventListener('abort', fail, { once: true });
          })
      }
    });
    try {
      const pending = waiting.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}echo-agent.mjs`],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace },
        envRefs: ['STDIO_INJECTED']
      });
      await waiting.close();
      await expect(pending).rejects.toMatchObject({ code: /aborted|host_closed/ });

      const liveHost = new IsolatedStdioHost();
      const child = await liveHost.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}echo-agent.mjs`],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace }
      });
      await liveHost.close();
      expect(await pidAlive(child.pid)).toBe(false);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('settles close and startTimeout while credentials ignore abort, without late children', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const recorded: Array<{ pid: number | undefined }> = [];
    try {
      const closeEntered = withResolvers<void>();
      let releaseClose = (): void => undefined;
      const closeHost = new IsolatedStdioHost({
        credentials: {
          resolve: () => {
            closeEntered.resolve();
            return new Promise((resolve) => {
              releaseClose = () => resolve({ STDIO_INJECTED: 'late-close' });
            });
          }
        }
      });
      const closePending = closeHost
        .spawn({
          executable: process.execPath,
          args: [`${FIXTURES}echo-agent.mjs`],
          profile: profile(),
          principal: principal(),
          workspace: { root: workspace },
          envRefs: ['STDIO_INJECTED']
        })
        .then((child) => {
          recorded.push({ pid: child.pid });
          return child;
        });
      await closeEntered.promise;
      await closeHost.close();
      await expect(closePending).rejects.toMatchObject({ code: /aborted|host_closed/ });
      releaseClose();
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(recorded).toEqual([]);

      const timeoutEntered = withResolvers<void>();
      let releaseTimeout = (): void => undefined;
      const timeoutHost = new IsolatedStdioHost({
        credentials: {
          resolve: () => {
            timeoutEntered.resolve();
            return new Promise((resolve) => {
              releaseTimeout = () => resolve({ STDIO_INJECTED: 'late-timeout' });
            });
          }
        }
      });
      const caller = new AbortController();
      const timeoutPending = timeoutHost
        .spawn({
          executable: process.execPath,
          args: [`${FIXTURES}echo-agent.mjs`],
          profile: profile(),
          principal: principal(),
          workspace: { root: workspace },
          envRefs: ['STDIO_INJECTED'],
          startTimeoutMs: 40,
          signal: caller.signal
        })
        .then((child) => {
          recorded.push({ pid: child.pid });
          return child;
        });
      await timeoutEntered.promise;
      const timed = await Promise.race([
        timeoutPending.then(
          (child) => ({ kind: 'ok' as const, child }),
          (error: unknown) => ({ kind: 'err' as const, error })
        ),
        new Promise<{ kind: 'hang' }>((resolve) => setTimeout(() => resolve({ kind: 'hang' }), 200))
      ]);
      expect(timed.kind).toBe('err');
      if (timed.kind === 'err') {
        expect(timed.error).toMatchObject({ code: /spawn_timeout|aborted|host_closed/ });
      }
      expect(caller.signal.aborted).toBe(false);
      releaseTimeout();
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(recorded).toEqual([]);
      await timeoutHost.close();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('redacts bounded stderr and never writes it to protocol stdout', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const stderr: string[] = [];
    const host = new IsolatedStdioHost({ onStderr: (line) => stderr.push(line) });
    closers.push(host);
    try {
      const proc = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}flood-stderr.mjs`],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace }
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(stderr.join('\n')).toContain('authorization=***');
      expect(stderr.join('\n')).not.toContain('super-secret-token');
      const cleanup = await proc.close();
      expect(cleanup.released).toBe(true);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('exposes an os-isolated ACP-shaped port that refuses process.env passthrough', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    try {
      const port = createOsIsolatedAgentHost({
        principal: principal(),
        workspace: { root: workspace }
      });
      expect(port.isolation).toBe('os-isolated');
      await expect(
        port.spawn({
          command: process.execPath,
          args: [`${FIXTURES}echo-agent.mjs`],
          env: { PATH: '/bin' }
        })
      ).rejects.toMatchObject({ code: 'env_refused' });
      const child = await port.spawn({
        command: process.execPath,
        args: [`${FIXTURES}echo-agent.mjs`]
      });
      child.stdin.write('via-port\n');
      await expect(readLine(child.stdout)).resolves.toBe('echo:via-port');
      await child.killTree();
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuses a missing executable, a digest mismatch, and an unread stdout still closes', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const host = new IsolatedStdioHost();
    closers.push(host);
    try {
      await expect(
        host.spawn({
          executable: join(workspace, 'missing-agent'),
          args: [],
          profile: profile(),
          principal: principal(),
          workspace: { root: workspace }
        })
      ).rejects.toMatchObject({ code: 'invalid_path' });
      await expect(
        host.spawn({
          executable: '/bin/echo',
          args: ['pinned'],
          profile: profile(),
          principal: principal(),
          workspace: { root: workspace },
          executableSha256: '0'.repeat(64)
        })
      ).rejects.toMatchObject({ code: 'executable_mismatch' });
      const digest = createHash('sha256').update(readFileSync('/bin/echo')).digest('hex');
      const echoed = await host.spawn({
        executable: '/bin/echo',
        args: ['pinned'],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace },
        executableSha256: digest
      });
      const echoedWait = await echoed.wait();
      expect(echoedWait.code).toBe(0);
      const echoedCleanup = await echoed.close();
      expect(echoedCleanup.released).toBe(true);
      expect(await pidAlive(echoed.pid)).toBe(false);

      const unread = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}echo-agent.mjs`],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace }
      });
      unread.stdin.write('unread-stdout\n');
      const unreadCleanup = await unread.close();
      expect(unreadCleanup.released).toBe(true);
      expect(unreadCleanup.pipesClosed).toBe(true);
      expect(await pidAlive(unread.pid)).toBe(false);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('times out wait(), denies sandboxed descendants, and kills parent-exit leftovers', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const host = new IsolatedStdioHost();
    closers.push(host);
    try {
      writeFileSync(join(workspace, 'hold.mjs'), 'setTimeout(() => {}, 30_000);\n');
      const held = await host.spawn({
        executable: process.execPath,
        args: [join(workspace, 'hold.mjs')],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace },
        exitTimeoutMs: 200
      });
      await expect(held.wait()).rejects.toMatchObject({ code: 'wait_timeout' });
      expect(await pidAlive(held.pid)).toBe(false);

      const pidFile = join(workspace, 'sleeper.pid');
      const denied = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}orphan-parent.mjs`, pidFile],
        profile: profile(),
        principal: principal(),
        workspace: { root: workspace }
      });
      await denied.wait();
      const deniedCleanup = await denied.close();
      expect(deniedCleanup.released).toBe(true);
      if (existsSync(pidFile)) {
        const sleeper = Number(readFileSync(pidFile, 'utf8'));
        expect(await pidAlive(sleeper)).toBe(false);
      }

      const leftoverFile = join(workspace, 'leftover.pid');
      const orphan = spawnOwned([process.execPath, `${FIXTURES}orphan-parent.mjs`, leftoverFile], {
        cwd: workspace,
        env: {},
        stdio: 'ignore'
      });
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('orphan parent did not exit')), 5_000);
        orphan.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        orphan.once('error', reject);
      });
      const leftover = Number(readFileSync(leftoverFile, 'utf8'));
      expect(await pidAlive(leftover)).toBe(true);
      try {
        const tree = await terminateProcessGroup(orphan);
        expect(tree.released).toBe(true);
        expect(tree.remainingPids).toEqual([]);
        expect(await pidAlive(leftover)).toBe(false);
      } finally {
        try {
          process.kill(leftover, 'SIGKILL');
        } catch {
          // Already reaped by terminateProcessGroup.
        }
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('admits only allowlisted egress through the host-owned proxy and refuses first-party loopback', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const seenAuthorization: Array<string | undefined> = [];
    const approved = createServer((req: IncomingMessage, res) => {
      seenAuthorization.push(req.headers.authorization);
      if (req.url === '/redirect') {
        res.writeHead(302, { location: `http://127.0.0.1:${firstPartyPort}/leak` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`approved:${req.url}:auth=${req.headers.authorization ?? 'none'}`);
    });
    const firstParty = createServer((_req, res) => {
      firstPartyHits += 1;
      res.writeHead(200);
      res.end('first-party-secret');
    });
    const tunnelTarget = createTcpServer((socket) => {
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        if (chunk.includes('ping')) socket.end('pong');
      });
    });
    let firstPartyHits = 0;
    await Promise.all([
      new Promise<void>((resolve) => approved.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => firstParty.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => tunnelTarget.listen(0, '127.0.0.1', resolve))
    ]);
    const approvedPort = (approved.address() as { port: number }).port;
    const firstPartyPort = (firstParty.address() as { port: number }).port;
    const tunnelPort = (tunnelTarget.address() as { port: number }).port;
    const events: EgressEvent[] = [];
    const host = new IsolatedStdioHost({ onEgress: (event) => events.push(event) });
    try {
      const proc = await host.spawn({
        executable: process.execPath,
        args: [
          `${FIXTURES}egress-probe.mjs`,
          JSON.stringify({ firstPartyPort, approvedHttpPort: approvedPort, tunnelPort })
        ],
        profile: {
          ...profile(),
          network: {
            egress: [
              { host: '127.0.0.1', port: approvedPort, protocol: 'http' },
              { host: 'localhost', port: approvedPort, protocol: 'http' },
              { host: '127.0.0.1', port: tunnelPort, protocol: 'https' }
            ]
          }
        },
        principal: principal(),
        workspace: { root: workspace }
      });
      expect(proc.isolation.network).toBe('egress-allowlist');
      expect(proc.isolation.egress?.proxy.host).toBe('127.0.0.1');
      const proxyPort = proc.isolation.egress!.proxy.port;
      expect(host.liveEgressProxyPorts).toEqual([proxyPort]);
      const line = await readLine(proc.stdout, 15_000);
      const result = JSON.parse(line) as {
        proxyConfigured: boolean;
        directFirstParty: string;
        directApproved: string;
        viaProxyFirstParty: { status: number; body: string };
        viaProxyApproved: { status: number; body: string };
        viaProxyHostnameLoopback: { status: number; body: string };
        viaProxyHttpsForward: { status: number; body: string };
        redirect: {
          first: { status: number; location: string | null };
          followed: { status: number; body: string } | null;
        };
        tunnelApproved: { status: number; reply: string | null };
        tunnelHttpTarget: { status: number };
        tunnelFirstParty: { status: number };
        env: { hasPath: boolean; noProxy: string | null };
      };
      expect(result.proxyConfigured).toBe(true);
      expect(result.env.hasPath).toBe(false);
      expect(result.env.noProxy).toBeNull();
      // Seatbelt: nothing but the proxy port is reachable, not even the approved target directly.
      expect(result.directFirstParty).toMatch(/^denied:(EPERM|EACCES)$/);
      expect(result.directApproved).toMatch(/^denied:(EPERM|EACCES)$/);
      // Proxy: the first-party loopback listener is not allowlisted.
      expect(result.viaProxyFirstParty.status).toBe(403);
      expect(result.viaProxyFirstParty.body).toContain('target_not_allowlisted');
      expect(result.viaProxyApproved.status).toBe(200);
      expect(result.viaProxyApproved.body).toBe('approved:/hello:auth=none');
      // A hostname that resolves to loopback never backs an approved name.
      expect(result.viaProxyHostnameLoopback.status).toBe(403);
      expect(result.viaProxyHostnameLoopback.body).toContain('resolved_address_refused');
      expect(result.viaProxyHttpsForward.status).toBe(403);
      expect(result.viaProxyHttpsForward.body).toContain('https_requires_connect');
      // Redirects are returned, never followed; the hop is re-admitted and refused.
      expect(result.redirect.first.status).toBe(302);
      expect(result.redirect.first.location).toBe(`http://127.0.0.1:${firstPartyPort}/leak`);
      expect(result.redirect.followed?.status).toBe(403);
      expect(result.tunnelApproved.status).toBe(200);
      expect(result.tunnelApproved.reply).toBe('pong');
      expect(result.tunnelHttpTarget.status).toBe(403);
      expect(result.tunnelFirstParty.status).toBe(403);
      expect(firstPartyHits).toBe(0);
      // The proxy injected nothing: upstream saw exactly what the child sent.
      expect(seenAuthorization.every((value) => value === undefined)).toBe(true);
      expect(
        events.some((event) => event.decision === 'refused' && event.port === firstPartyPort)
      ).toBe(true);
      expect(
        events.some((event) => event.decision === 'allowed' && event.port === approvedPort)
      ).toBe(true);
      expect(
        events.some((event) => event.decision === 'allowed' && event.port === firstPartyPort)
      ).toBe(false);

      await proc.wait();
      const cleanup = await proc.close();
      expect(cleanup.released).toBe(true);
      expect(host.liveEgressProxyPorts).toEqual([]);
      // Proxy lifecycle: closing the child closed its proxy.
      await expect(
        new Promise<string>((resolve) => {
          const socket = tcpConnect({ host: '127.0.0.1', port: proxyPort });
          socket.on('connect', () => {
            socket.destroy();
            resolve('connected');
          });
          socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
        })
      ).resolves.toBe('ECONNREFUSED');

      // host.close() owns proxies whose child is still alive.
      const held = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}echo-agent.mjs`],
        profile: { ...profile(), network: { egressHosts: [`http://127.0.0.1:${approvedPort}`] } },
        principal: principal(),
        workspace: { root: workspace }
      });
      expect(held.isolation.egress?.targets).toEqual([
        { host: '127.0.0.1', port: approvedPort, protocol: 'http' }
      ]);
      const heldProxy = held.isolation.egress!.proxy.port;
      await host.close();
      expect(await pidAlive(held.pid)).toBe(false);
      expect(host.liveEgressProxyPorts).toEqual([]);
      await expect(
        new Promise<string>((resolve) => {
          const socket = tcpConnect({ host: '127.0.0.1', port: heldProxy });
          socket.on('connect', () => {
            socket.destroy();
            resolve('connected');
          });
          socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
        })
      ).resolves.toBe('ECONNREFUSED');
    } finally {
      await host.close();
      approved.close();
      firstParty.close();
      tunnelTarget.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 45_000);

  it('kills children past RLIMIT_CPU and the wall clock, keeps fork denied under maxProcesses:1, and confirms release', async () => {
    const capabilities = probePlatformIsolation();
    // macOS always ships /bin/sh; RLIMIT_CPU must be a proven fact here, not a skip.
    expect(capabilities.cpuLimits).toBe(true);
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const host = new IsolatedStdioHost();
    closers.push(host);
    try {
      const spinner = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}busy-loop.mjs`],
        profile: { ...profile(), limits: { cpuSeconds: 1 } },
        principal: principal(),
        workspace: { root: workspace }
      });
      expect(spinner.isolation.cpuLimits).toBe(true);
      expect(spinner.isolation.limits?.enforcement.cpuSeconds).toBe('rlimit');
      await expect(readLine(spinner.stdout)).resolves.toBe('spinning');
      const spinStart = Date.now();
      const exit = await spinner.wait();
      // Killed by the kernel (SIGXCPU) after ~1s of CPU, long before the 30s loop ends.
      expect(exit.signal).toBe('SIGXCPU');
      expect(Date.now() - spinStart).toBeLessThan(10_000);
      expect(spinner.exceeded).toBe('cpu_time');
      const cleanup = await spinner.close();
      expect(cleanup.released).toBe(true);
      expect(await pidAlive(spinner.pid)).toBe(false);

      writeFileSync(join(workspace, 'hold.mjs'), 'setTimeout(() => {}, 30_000);\n');
      const held = await host.spawn({
        executable: process.execPath,
        args: [join(workspace, 'hold.mjs')],
        profile: { ...profile(), limits: { wallClockMs: 300 } },
        principal: principal(),
        workspace: { root: workspace }
      });
      expect(held.isolation.limits?.enforcement.wallClockMs).toBe('host-timer');
      const startedAt = Date.now();
      const heldExit = await held.wait();
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      expect(heldExit.signal).toMatch(/^SIG(TERM|KILL)$/);
      expect(held.exceeded).toBe('wall_clock');
      expect(await pidAlive(held.pid)).toBe(false);
      const heldCleanup = await held.close();
      expect(heldCleanup.released).toBe(true);

      // A plain exit under a CPU limit is not read as a limit kill.
      const quick = await host.spawn({
        executable: '/bin/echo',
        args: ['quick'],
        profile: { ...profile(), limits: { cpuSeconds: 5 } },
        principal: principal(),
        workspace: { root: workspace }
      });
      expect((await quick.wait()).code).toBe(0);
      expect(quick.exceeded).toBeNull();
      expect((await quick.close()).released).toBe(true);

      const detach = await host.spawn({
        executable: process.execPath,
        args: [`${FIXTURES}detach-spawn.mjs`],
        profile: { ...profile(), limits: { maxProcesses: 1 } },
        principal: principal(),
        workspace: { root: workspace }
      });
      expect(detach.isolation.limits?.enforcement.maxProcesses).toBe('seatbelt-no-fork+rlimit');
      await expect(readLine(detach.stdout)).resolves.toMatch(/^denied:(EPERM|EACCES|EAGAIN)$/);
      const detachCleanup = await detach.close();
      expect(detachCleanup.released).toBe(true);
      expect(detachCleanup.remainingPids).toEqual([]);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 45_000);

  it('createOsIsolatedAgentHost builds from a validated config, rejects bad profiles at composition, and closes its proxies', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const upstream = createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const upstreamPort = (upstream.address() as { port: number }).port;
    try {
      expect(() =>
        createOsIsolatedAgentHost({
          principal: principal(),
          workspace: { root: workspace },
          profile: { ...profile(), network: 'open' }
        })
      ).toThrow(expect.objectContaining({ code: 'network_unsupported' }));
      expect(() =>
        createOsIsolatedAgentHost({
          principal: principal(),
          workspace: { root: workspace },
          profile: { ...profile(), limits: { memoryBytes: 1 } }
        })
      ).toThrow(expect.objectContaining({ code: 'resource_limit_unsupported' }));
      const events: EgressEvent[] = [];
      const port = createOsIsolatedAgentHost({
        principal: principal(),
        workspace: { root: workspace },
        profile: {
          ...profile(),
          network: { egress: [{ host: '127.0.0.1', port: upstreamPort, protocol: 'http' }] },
          limits: { wallClockMs: 20_000, maxProcesses: 1 }
        },
        onEgress: (event) => events.push(event)
      });
      expect(port.isolation).toBe('os-isolated');
      expect(port.capabilities.osIsolation).toBe(true);
      const child = await port.spawn({
        command: process.execPath,
        args: [`${FIXTURES}echo-agent.mjs`]
      });
      expect(child.isolation.network).toBe('egress-allowlist');
      expect(child.isolation.limits?.wallClockMs).toBe(20_000);
      const proxyPort = child.isolation.egress!.proxy.port;
      child.stdin.write('via-config\n');
      await expect(readLine(child.stdout)).resolves.toBe('echo:via-config');
      await port.close!();
      expect(await pidAlive(child.pid!)).toBe(false);
      await expect(
        new Promise<string>((resolve) => {
          const socket = tcpConnect({ host: '127.0.0.1', port: proxyPort });
          socket.on('connect', () => {
            socket.destroy();
            resolve('connected');
          });
          socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
        })
      ).resolves.toBe('ECONNREFUSED');
      expect(events).toEqual([]);
    } finally {
      upstream.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('factory injects only approved credential names and a real fetch client reaches only allowlisted egress', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'p07l-ws-'));
    const approvedAuth: Array<string | undefined> = [];
    const approved = createServer((req, res) => {
      approvedAuth.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url, auth: req.headers.authorization ?? null }));
    });
    let firstPartyHits = 0;
    const firstParty = createServer((_req, res) => {
      firstPartyHits += 1;
      res.end('leak');
    });
    await Promise.all([
      new Promise<void>((resolve) => approved.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => firstParty.listen(0, '127.0.0.1', resolve))
    ]);
    const approvedPort = (approved.address() as { port: number }).port;
    const firstPartyPort = (firstParty.address() as { port: number }).port;
    const resolved: string[][] = [];
    const events: EgressEvent[] = [];
    let port: ReturnType<typeof createOsIsolatedAgentHost> | null = null;
    try {
      expect(() =>
        createOsIsolatedAgentHost({
          principal: principal(),
          workspace: { root: workspace },
          credentialRefs: ['MODEL_API_KEY']
        })
      ).toThrow(expect.objectContaining({ code: 'invalid_args' }));
      expect(() =>
        createOsIsolatedAgentHost({
          principal: principal(),
          workspace: { root: workspace },
          credentials: { resolve: async () => ({}) },
          credentialRefs: ['PATH']
        })
      ).toThrow(expect.objectContaining({ code: 'invalid_args' }));
      expect(() =>
        createOsIsolatedAgentHost({
          principal: principal(),
          workspace: { root: workspace },
          executableSha256: 'nope'
        })
      ).toThrow(expect.objectContaining({ code: 'invalid_args' }));

      process.env.KEECO_PARENT_SECRET = 'from-parent';
      port = createOsIsolatedAgentHost({
        principal: principal(),
        workspace: { root: workspace },
        credentials: {
          resolve: async (names) => {
            resolved.push([...names]);
            return Object.fromEntries(names.map((name) => [name, `value-of-${name}`]));
          }
        },
        credentialRefs: ['MODEL_API_KEY', 'OTHER_TOKEN'],
        allowedEnvKeys: ['NODE_USE_ENV_PROXY'],
        // Node's fetch tunnels every origin with CONNECT, so the approved target
        // is an https-class rule even though the fixture upstream is plain HTTP.
        profile: {
          ...profile(),
          network: { egress: [{ host: '127.0.0.1', port: approvedPort, protocol: 'https' }] }
        },
        onEgress: (event) => events.push(event)
      });
      await expect(
        port.spawn({
          command: process.execPath,
          args: [`${FIXTURES}fetch-probe.mjs`, '{}'],
          envRefs: ['UNAPPROVED_SECRET']
        })
      ).rejects.toMatchObject({ code: 'credential_scope' });
      expect(resolved).toEqual([]);

      const child = await port.spawn({
        command: process.execPath,
        args: [
          `${FIXTURES}fetch-probe.mjs`,
          JSON.stringify({ approvedPort, firstPartyPort, injectedName: 'MODEL_API_KEY' })
        ],
        env: { NODE_USE_ENV_PROXY: '1' },
        envRefs: ['MODEL_API_KEY']
      });
      expect(resolved).toEqual([['MODEL_API_KEY']]);
      const line = await readLine(child.stdout, 15_000);
      const result = JSON.parse(line) as {
        envProxy: string | null;
        approved: { status: number; body?: string; error?: string };
        firstParty: { status: number; body?: string; error?: string };
        injected: string | null;
        hasPath: boolean;
      };
      expect(result.envProxy).toBe('1');
      expect(result.hasPath).toBe(false);
      expect(result.injected).toBe('value-of-MODEL_API_KEY');
      expect(result.approved.status).toBe(200);
      expect(JSON.parse(result.approved.body ?? '{}')).toEqual({ path: '/models', auth: null });
      // The unapproved loopback origin fails at the proxy (CONNECT 403), never reaching it.
      expect(result.firstParty.status).toBe(0);
      expect(firstPartyHits).toBe(0);
      expect(approvedAuth).toEqual([undefined]);
      expect(
        events
          .filter((event) => event.method === 'CONNECT' && event.decision === 'allowed')
          .map((event) => event.port)
      ).toEqual([approvedPort]);
      expect(
        events.some((event) => event.decision === 'refused' && event.port === firstPartyPort)
      ).toBe(true);
      await child.exit;
      await child.killTree();
    } finally {
      delete process.env.KEECO_PARENT_SECRET;
      if (port?.close) await port.close();
      approved.close();
      firstParty.close();
      rmSync(workspace, { recursive: true, force: true });
    }
  }, 30_000);

  it('confines createOsIsolatedAgentHost cwd to workspace.root and forwards protectProject', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'p07l-cwd-')));
    const workspace = join(base, 'ws');
    const nested = join(workspace, 'packages', 'sub');
    const outside = join(base, 'outside');
    const linkInside = join(workspace, 'escape-link');
    mkdirSync(nested, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'outside-secret');
    writeFileSync(join(workspace, '.env'), 'SECRET_ENV=1');
    writeFileSync(join(workspace, 'root.txt'), 'workspace-root-data');
    symlinkSync(outside, linkInside);

    const port = createOsIsolatedAgentHost({
      principal: principal(),
      workspace: { root: workspace, protectProject: true }
    });
    try {
      await expect(
        port.spawn({
          command: process.execPath,
          args: ['-e', 'console.log(process.cwd())'],
          cwd: outside
        })
      ).rejects.toMatchObject({ code: 'invalid_args' });

      await expect(
        port.spawn({
          command: process.execPath,
          args: ['-e', 'console.log(process.cwd())'],
          cwd: linkInside
        })
      ).rejects.toMatchObject({ code: 'invalid_args' });

      const probeScript = `
        const fs = require('node:fs');
        const path = require('node:path');
        let outsideDenied = false;
        try { fs.readFileSync(${JSON.stringify(join(outside, 'secret.txt'))}, 'utf8'); } catch { outsideDenied = true; }
        let envDenied = false;
        try { fs.readFileSync(${JSON.stringify(join(workspace, '.env'))}, 'utf8'); } catch { envDenied = true; }
        let envWriteDenied = false;
        try { fs.writeFileSync(${JSON.stringify(join(workspace, '.env'))}, 'MUTATED=1'); } catch { envWriteDenied = true; }
        const rootRead = fs.readFileSync(${JSON.stringify(join(workspace, 'root.txt'))}, 'utf8');
        console.log(JSON.stringify({ cwd: process.cwd(), outsideDenied, envDenied, envWriteDenied, rootRead }));
      `;

      for (const cwdOption of [undefined, workspace, nested]) {
        const expectedCwd = cwdOption ?? workspace;
        const child = await port.spawn({
          command: process.execPath,
          args: ['-e', probeScript],
          ...(cwdOption !== undefined ? { cwd: cwdOption } : {})
        });
        const output = JSON.parse(await readLine(child.stdout)) as {
          cwd: string;
          outsideDenied: boolean;
          envDenied: boolean;
          envWriteDenied: boolean;
          rootRead: string;
        };
        expect(output).toEqual({
          cwd: expectedCwd,
          outsideDenied: true,
          envDenied: true,
          envWriteDenied: true,
          rootRead: 'workspace-root-data'
        });
        await child.exit;
        await child.killTree();
      }
    } finally {
      if (port.close) await port.close();
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);
});
