import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';
import { IsolatedProcessTarget } from '../packages/agent-runtime/src/execution/isolated.js';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  ScriptedModelAdapter,
  type ExecutionTarget
} from '@keeco/agent-runtime';

const FIXTURES = fileURLToPath(new URL('./fixtures/isolated/', import.meta.url));
const SEATBELT = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
const POSIX = process.platform !== 'win32';
const MARKER = 'keeco-p07-marker';

function makeCommand(capabilityId: string, input: Record<string, unknown>) {
  return {
    callId: `call_${capabilityId.replace(/[^a-z0-9]/gi, '').padEnd(12, '0')}`,
    attemptId: `att_${capabilityId.replace(/[^a-z0-9]/gi, '').padEnd(12, '0')}`,
    leaseGeneration: 1,
    capabilityId,
    capabilityVersion: '1.0.0',
    input,
    idempotencyKey: `idem-${capabilityId}`,
    deadlineMs: Date.now() + 60_000,
    authorization: { tenantId: 'tenant-a', workspaceId: 'ws-1', subject: 'test', grants: [] },
    target: { id: 'isolated-process', kind: 'sandbox' as const }
  };
}

interface Fixture {
  id: string;
  entry: string;
  description?: string;
  timeoutMs?: number;
  version?: string;
  trust?: 'trusted' | 'untrusted';
}

function makeTarget(
  tools: Fixture[],
  options: {
    timeoutMs?: number;
    isolation?: 'process' | 'os';
    readyTimeoutMs?: number;
    maxMessageBytes?: number;
    maxOutputBytes?: number;
    denyReadPaths?: string[];
    hostPath?: string;
  } = {}
) {
  // Test fixtures are first-party code, so they are registered trust:
  // 'trusted' unless a test explicitly exercises the untrusted path.
  const trusted = tools.map((tool) => ({ ...tool, trust: tool.trust ?? 'trusted' }));
  return new IsolatedProcessTarget({
    tools: trusted,
    timeoutMs: options.timeoutMs ?? 5_000,
    isolation: options.isolation ?? 'process',
    ...(options.readyTimeoutMs !== undefined ? { readyTimeoutMs: options.readyTimeoutMs } : {}),
    ...(options.maxMessageBytes !== undefined ? { maxMessageBytes: options.maxMessageBytes } : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
    ...(options.denyReadPaths !== undefined ? { denyReadPaths: options.denyReadPaths } : {}),
    ...(options.hostPath !== undefined ? { hostPath: options.hostPath } : {}),
    onEvent: () => undefined
  });
}

const targets: ExecutionTarget[] = [];
afterEach(async () => {
  for (const target of targets.splice(0)) {
    if (target instanceof IsolatedProcessTarget) await target.close();
  }
});

describe('isolated plugin host', () => {
  it('the parent enforces a finite default output limit even when a replacement host ignores it', async () => {
    const target = makeTarget([{ id: 'sbx.oversize', entry: `${FIXTURES}echo.mjs` }], {
      hostPath: `${FIXTURES}oversize-host.mjs`
    });
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.oversize', { bytes: 300_000 }));
    expect(receipt).toMatchObject({ outcome: 'failed', error: { code: 'output_limit_exceeded' } });
  });

  it('the default protocol budget refuses an unlimited replacement-host response', async () => {
    const target = makeTarget([{ id: 'sbx.oversize', entry: `${FIXTURES}echo.mjs` }], {
      hostPath: `${FIXTURES}oversize-host.mjs`
    });
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.oversize', { bytes: 2_000_000 }));
    expect(receipt.outcome).toBe('failed');
  });

  it('runs tool code in a separate process and reports the pid', async () => {
    const target = makeTarget([{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }]);
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.echo', { text: 'keeco' }));
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.attemptId).toMatch(/^att_[A-Za-z0-9]{8,64}$/);
    expect(receipt.effectReport).toEqual({ sideEffect: 'external-unknown', completed: true });
    expect(receipt.output?.pid).toBeTypeOf('number');
    expect(receipt.output?.pid).not.toBe(process.pid);
    expect((receipt.output?.value as Record<string, unknown>)?.text).toBe('keeco');
  });

  it('scrubs the environment: host code sees no parent variables', async () => {
    process.env.KEECO_SANDBOX_MARKER = 'parent-secret';
    try {
      const target = makeTarget([{ id: 'sbx.env', entry: `${FIXTURES}env.mjs` }]);
      targets.push(target);
      const receipt = await target.execute(makeCommand('sbx.env', {}));
      expect(receipt.outcome).toBe('succeeded');
      // Nothing from the gateway's environment reaches the child. The only
      // allowed exception is the one variable macOS injects into every process
      // (CoreFoundation text encoding) — never a parent-provided value.
      const keys = (receipt.output?.keys as string[]) ?? ['(missing)'];
      expect(receipt.output?.hasMarker).toBe(false);
      expect(receipt.output?.hasPath).toBe(false);
      expect(keys).not.toContain('HOME');
      expect(keys).not.toContain('SHELL');
      expect(keys.filter((key) => !/^__CF_/.test(key))).toEqual([]);
    } finally {
      delete process.env.KEECO_SANDBOX_MARKER;
    }
  });

  it('turns a thrown tool error into a failed receipt without throwing', async () => {
    const target = makeTarget([{ id: 'sbx.fail', entry: `${FIXTURES}fail.mjs` }]);
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.fail', {}));
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('tool_failed');
    expect(receipt.error?.message).toContain('deliberately failed');
    expect(receipt.effectReport?.completed).toBe(false);
  });

  it('kills the child on timeout and respawns for the next call', async () => {
    const target = makeTarget(
      [
        { id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` },
        { id: 'sbx.slow', entry: `${FIXTURES}slow.mjs` }
      ],
      { timeoutMs: 800 }
    );
    targets.push(target);
    const first = await target.execute(makeCommand('sbx.echo', {}));
    expect(first.outcome).toBe('succeeded');
    const timedOut = await target.execute(makeCommand('sbx.slow', {}));
    expect(timedOut.outcome).toBe('failed');
    expect(timedOut.error?.code).toBe('sandbox_timeout');
    expect(timedOut.effectReport?.completed).toBe(false);
    const after = await target.execute(makeCommand('sbx.echo', {}));
    expect(after.outcome).toBe('succeeded');
    // Respawned, not reused: a genuinely new child process answered.
    expect(after.output?.pid).not.toBe(first.output?.pid);
  });

  it('keeps the protocol intact while the tool floods stdout and stderr', async () => {
    const target = makeTarget([{ id: 'sbx.diagnostic', entry: `${FIXTURES}diagnostic.mjs` }]);
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.diagnostic', { text: 'still-here' }));
    expect(receipt.outcome).toBe('succeeded');
    expect((receipt.output?.value as Record<string, unknown>)?.text).toBe('still-here');
  });

  it('classifies sandbox capabilities as external-unknown and never exposes run()', async () => {
    const target = makeTarget([
      { id: 'sbx.echo', entry: `${FIXTURES}echo.mjs`, description: 'echo fixture' }
    ]);
    targets.push(target);
    expect(target.canExecute('sbx.echo')).toBe(true);
    expect(target.canExecute('test.echo')).toBe(false);
    const capability = target.describeCapability('sbx.echo');
    expect(capability?.sideEffect).toBe('external-unknown');
    expect(capability?.description).toBe('echo fixture');
    expect(() => capability?.run({})).toThrow(/隔离宿主/);
    expect(target.describeCapability('unknown.tool')).toBeNull();
  });

  it('answers unknown capabilities as failed receipts without spawning', async () => {
    const events: string[] = [];
    const target = new IsolatedProcessTarget({
      tools: [{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs`, trust: 'trusted' }],
      onEvent: (name) => events.push(name)
    });
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.absent', {}));
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('capability_not_registered');
    // No child was ever started for an unknown capability.
    expect(events).toEqual([]);
  });

  it('refuses unregistered versions without spawning', async () => {
    const events: string[] = [];
    const target = new IsolatedProcessTarget({
      tools: [{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs`, trust: 'trusted', version: '2.0.0' }],
      onEvent: (name) => events.push(name)
    });
    targets.push(target);
    expect(target.describeCapability('sbx.echo')?.version).toBe('2.0.0');
    const receipt = await target.execute(makeCommand('sbx.echo', {}));
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('capability_version_mismatch');
    expect(receipt.error?.message).toContain('2.0.0');
    expect(events).toEqual([]);
  });

  it('refuses untrusted tools on the bare process boundary without spawning', async () => {
    const events: string[] = [];
    const target = new IsolatedProcessTarget({
      tools: [{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }], // default trust: untrusted
      isolation: 'process',
      onEvent: (name) => events.push(name)
    });
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.echo', {}));
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('isolation_unavailable');
    expect(receipt.error?.message).toContain('进程边界');
    // The refusal must happen before any child exists — same-user code with
    // full file access is exactly what must not run.
    expect(events).toEqual(['sandbox.rejected']);
  });

  it('refuses oversized call inputs before dispatch', async () => {
    const target = makeTarget([{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }], {
      maxMessageBytes: 1_024
    });
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.echo', { text: 'x'.repeat(4_096) }));
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('sandbox_protocol');
    expect(receipt.error?.message).toContain('协议限制');
  });

  it('fails calls whose result exceeds the output budget', async () => {
    const target = makeTarget([{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }], {
      maxOutputBytes: 4_096
    });
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.echo', { text: 'x'.repeat(32_768) }));
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('output_too_large');
    expect(receipt.effectReport?.completed).toBe(false);
    // The host survives its refusal and keeps serving calls.
    const small = await target.execute(makeCommand('sbx.echo', { text: 'ok' }));
    expect(small.outcome).toBe('succeeded');
  });

  it('fails the call when the host never becomes ready', async () => {
    const target = makeTarget([{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }], {
      readyTimeoutMs: 500,
      hostPath: `${FIXTURES}silent-host.mjs`
    });
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.echo', {}));
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('sandbox_unavailable');
    expect(receipt.error?.message).toContain('ready');
    await target.close();
  });

  it('treats non-JSON channel lines as a protocol violation and kills the host', async () => {
    const target = makeTarget(
      [
        { id: 'sbx.abuse', entry: `${FIXTURES}protocol-abuse.mjs` },
        { id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }
      ],
      { timeoutMs: 3_000 }
    );
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.abuse', { mode: 'garbage' }));
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('sandbox_protocol');
    // The compromised host is gone; the next call runs on a fresh one.
    const after = await target.execute(makeCommand('sbx.echo', { text: 'fresh' }));
    expect(after.outcome).toBe('succeeded');
  });

  it('treats forged receipt ids as a protocol violation, not a result', async () => {
    const target = makeTarget([{ id: 'sbx.abuse', entry: `${FIXTURES}protocol-abuse.mjs` }], {
      timeoutMs: 3_000
    });
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.abuse', { mode: 'forged' }));
    expect(receipt.outcome).toBe('failed');
    expect(receipt.error?.code).toBe('sandbox_protocol');
    expect(receipt.output).toBeUndefined();
  });

  it('rejects JSON primitive and array lines on fd 3 without crashing the host', async () => {
    const target = makeTarget(
      [
        { id: 'sbx.abuse', entry: `${FIXTURES}protocol-abuse.mjs` },
        { id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }
      ],
      { timeoutMs: 3_000 }
    );
    targets.push(target);
    for (const mode of ['null', 'number', 'array']) {
      const receipt = await target.execute(makeCommand('sbx.abuse', { mode }));
      expect(receipt.outcome).toBe('failed');
      expect(receipt.error?.code).toBe('sandbox_protocol');
      expect(receipt.output).toBeUndefined();
      const after = await target.execute(makeCommand('sbx.echo', { text: `after-${mode}` }));
      expect(after.outcome).toBe('succeeded');
    }
  });

  it(
    POSIX ? 'kills timeout grandchildren with the process tree' : 'skips tree-kill on non-POSIX',
    async (ctx) => {
      if (!POSIX) ctx.skip();
      const dir = mkdtempSync(join(tmpdir(), 'keeco-p07-tree-'));
      try {
        const pidFile = join(dir, 'grandchild.pid');
        const target = makeTarget(
          [
            {
              id: 'sbx.spawn',
              entry: `${FIXTURES}spawn-child.mjs`,
              timeoutMs: 1_500
            }
          ],
          { timeoutMs: 3_000 }
        );
        targets.push(target);
        const receipt = await target.execute(
          makeCommand('sbx.spawn', {
            cmd: '/bin/sleep',
            args: ['120'],
            mode: 'hold',
            pidFile
          })
        );
        expect(receipt.outcome).toBe('failed');
        expect(receipt.error?.code).toBe('sandbox_timeout');
        const grandchild = Number(readFileSync(pidFile, 'utf8'));
        expect(Number.isFinite(grandchild)).toBe(true);
        // No orphaned grandchild survives the timeout kill.
        let alive = true;
        for (let waited = 0; waited < 5_000; waited += 100) {
          try {
            process.kill(grandchild, 0);
            await new Promise((resolve) => setTimeout(resolve, 100));
          } catch {
            alive = false;
            break;
          }
        }
        expect(alive).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it('close() kills the child and is safe to repeat', async () => {
    const target = makeTarget([{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }]);
    const receipt = await target.execute(makeCommand('sbx.echo', {}));
    expect(receipt.outcome).toBe('succeeded');
    await target.close();
    await target.close();
    // Splice manually: afterEach would close an already-closed target (fine, but keep the count honest).
    const index = targets.indexOf(target);
    if (index >= 0) targets.splice(index, 1);
  });

  it('executes sandbox tools end to end inside the run service', async () => {
    const store = new InMemoryRunStore();
    const sandbox = makeTarget([{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }]);
    targets.push(sandbox);
    const service = new AgentRunService({
      store,
      targets: [
        new LocalTrustedTarget(
          new ScriptedModelAdapter([
            {
              content: null,
              toolCalls: [{ id: 'tc1', name: 'sbx.echo', arguments: '{"text":"hi"}' }]
            },
            { content: 'sandbox ok', toolCalls: [] }
          ]),
          []
        ),
        sandbox
      ],
      authority: 'local-test',
      scope: { tenantId: 'tenant-a', workspaceId: 'ws-1' },
      workerId: 'w1'
    });
    const submitted = await service.submit({
      idempotencyKey: 'sandbox-e2e-0001',
      prompt: 'use the sandbox tool',
      tools: ['sbx.echo'],
      approvalMode: 'full_access'
    });
    expect(submitted.outcome).toBe('created');
    if (submitted.outcome !== 'created') throw new Error('expected the sandbox run to be created');
    const dispatched = await service.dispatchAll();
    expect(dispatched).toBeGreaterThanOrEqual(3);
    const run = await store.getRun(submitted.run.id);
    expect(run?.status).toBe('succeeded');
    // The sandbox tool's output (including its child pid) reached the transcript
    // and fed the next model turn — through the ledger, not around it.
    const transcript = (run?.driverState as { transcript?: unknown[] })?.transcript ?? [];
    const toolEntry = transcript.find((entry) => (entry as { role?: string }).role === 'tool');
    expect(JSON.stringify(toolEntry)).toContain('sbx.echo');
  });
});

describe.skipIf(!SEATBELT)('os-isolated untrusted execution (macOS seatbelt)', () => {
  let secretDir = '';

  beforeAll(() => {
    secretDir = mkdtempSync(join(tmpdir(), 'keeco-p07-secret-'));
    writeFileSync(join(secretDir, 'marker.txt'), MARKER);
  });

  afterAll(() => {
    if (secretDir) rmSync(secretDir, { recursive: true, force: true });
  });

  function osTarget(tools: Fixture[], denyReadPaths: string[] = []) {
    // These tests exercise the untrusted path: force the default trust so the
    // OS isolation gate actually applies.
    const untrusted = tools.map((tool) => ({ ...tool, trust: 'untrusted' as const }));
    return makeTarget(untrusted, { isolation: 'os', timeoutMs: 20_000, denyReadPaths });
  }

  it('runs an untrusted tool with only the scratch directory writable', async () => {
    const target = osTarget([{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }]);
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.echo', { text: 'sandboxed' }));
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.output?.pid).not.toBe(process.pid);
    expect((receipt.output?.value as Record<string, unknown>)?.text).toBe('sandboxed');
  });

  it('keeps the environment scrubbed except the per-call scratch TMPDIR', async () => {
    const target = osTarget([{ id: 'sbx.env', entry: `${FIXTURES}env.mjs` }]);
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.env', {}));
    expect(receipt.outcome).toBe('succeeded');
    const keys = (receipt.output?.keys as string[]) ?? ['(missing)'];
    expect(receipt.output?.hasMarker).toBe(false);
    expect(receipt.output?.hasPath).toBe(false);
    expect(keys).toContain('TMPDIR');
    expect(keys.filter((key) => key !== 'TMPDIR' && key !== 'HOME' && !/^__CF_/.test(key))).toEqual(
      []
    );
  }, 30_000);

  it('blocks reads of configured sensitive paths while allowing its own module', async () => {
    const target = osTarget([{ id: 'sbx.read', entry: `${FIXTURES}read-file.mjs` }], [secretDir]);
    targets.push(target);
    const denied = await target.execute(
      makeCommand('sbx.read', { path: join(secretDir, 'marker.txt') })
    );
    expect(denied.outcome).toBe('succeeded'); // the tool ran; the read was refused
    expect(denied.output).toMatchObject({ readable: false, code: 'EPERM' });
    // Positive control: the tool's own module file stays readable, proving the
    // read denial comes from the sandbox policy and not a broken host.
    const allowed = await target.execute(
      makeCommand('sbx.read', { path: `${FIXTURES}read-file.mjs` })
    );
    expect(allowed.outcome).toBe('succeeded');
    expect(allowed.output).toMatchObject({ readable: true });
  }, 30_000);

  it('denies network egress to a listening local socket', async () => {
    const listener = createServer();
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    try {
      const port = (listener.address() as { port: number }).port;
      const target = osTarget([{ id: 'sbx.net', entry: `${FIXTURES}net-connect.mjs` }]);
      targets.push(target);
      const receipt = await target.execute(makeCommand('sbx.net', { host: '127.0.0.1', port }));
      expect(receipt.outcome).toBe('succeeded');
      expect(receipt.output).toMatchObject({ connected: false });
      expect(String(receipt.output?.code)).toMatch(/EPERM|EACCES/);
    } finally {
      listener.close();
    }
  }, 30_000);

  it('gives every untrusted call a fresh host process', async () => {
    const target = osTarget([{ id: 'sbx.echo', entry: `${FIXTURES}echo.mjs` }]);
    targets.push(target);
    const first = await target.execute(makeCommand('sbx.echo', { text: 'one' }));
    const second = await target.execute(makeCommand('sbx.echo', { text: 'two' }));
    expect(first.outcome).toBe('succeeded');
    expect(second.outcome).toBe('succeeded');
    // No module cache, globals or pending receipts can bleed between calls:
    // each untrusted call ran in its own short-lived host, torn down after use.
    expect(second.output?.pid).not.toBe(first.output?.pid);
  }, 30_000);

  it('denies spawning subprocess programs', async () => {
    const target = osTarget([{ id: 'sbx.spawn', entry: `${FIXTURES}spawn-child.mjs` }]);
    targets.push(target);
    const receipt = await target.execute(
      makeCommand('sbx.spawn', { cmd: '/bin/sleep', args: ['60'] })
    );
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.output).toMatchObject({ spawned: false });
  }, 30_000);

  it('blocks unapproved sibling files without relying on a deny-list of that path', async () => {
    const sibling = mkdtempSync(join(tmpdir(), 'keeco-p07-sibling-'));
    writeFileSync(join(sibling, 'marker.txt'), 'synthetic-other-tenant-marker');
    const target = osTarget([{ id: 'sbx.read', entry: `${FIXTURES}read-file.mjs` }]);
    targets.push(target);
    try {
      const denied = await target.execute(
        makeCommand('sbx.read', { path: join(sibling, 'marker.txt') })
      );
      expect(denied.outcome).toBe('succeeded');
      expect(denied.output).toMatchObject({ readable: false, code: 'EPERM' });
      expect(readFileSync(join(sibling, 'marker.txt'), 'utf8')).toBe(
        'synthetic-other-tenant-marker'
      );
    } finally {
      rmSync(sibling, { recursive: true, force: true });
    }
  }, 30_000);

  it('denies a detached Node descendant instead of reporting a false cleanup', async () => {
    const target = osTarget([{ id: 'sbx.detach', entry: `${FIXTURES}detach-node.mjs` }]);
    targets.push(target);
    const receipt = await target.execute(makeCommand('sbx.detach', {}));
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.output).toMatchObject({ spawned: false, code: 'EPERM' });
  }, 30_000);
});
