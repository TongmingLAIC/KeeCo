import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';

const psCalls: string[][] = [];
let psFails = false;
let ptyCounter = 1000;
let activePids = [1001, 1002, 1003];
const parents = new Map<number, number>();
let beforeSnapshotReturns: (() => void | Promise<void>) | undefined;

function processTable() {
  return activePids
    .map((pid) => `${pid} ${parents.get(pid) ?? 1} Mon Jan 1 00:00:00 2026`)
    .join('\n');
}

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const mockedExecFile = Object.assign(
    vi.fn((file: string, args: string[], _opts: unknown, cb?: (...a: unknown[]) => void) => {
      if (file === '/bin/ps') {
        psCalls.push(args);
        const stdout = processTable();
        cb?.(null, stdout, '');
        return undefined;
      }
      return actual.execFile(file, args, _opts as never, cb as never);
    }),
    {
      [promisify.custom]: async (file: string, args: string[] = []) => {
        if (file === '/bin/ps') {
          psCalls.push(args);
          if (psFails) throw new Error('process table unavailable');
          const stdout = processTable();
          await beforeSnapshotReturns?.();
          return { stdout, stderr: '' };
        }
        return promisify(actual.execFile)(file, args);
      }
    }
  );
  return { ...actual, execFile: mockedExecFile };
});

const exitHandlers = new Map<number, (event: { exitCode: number }) => void>();

vi.mock('node-pty', () => ({
  spawn: () => {
    const pid = ++ptyCounter;
    return {
      pid,
      cols: 80,
      rows: 24,
      write: () => {},
      resize: () => {},
      kill: () => {
        activePids = activePids.filter((item) => item !== pid);
        exitHandlers.get(pid)?.({ exitCode: 0 });
      },
      onData: () => ({ dispose: () => {} }),
      onExit: (cb: (event: { exitCode: number }) => void) => {
        exitHandlers.set(pid, cb);
        return { dispose: () => exitHandlers.delete(pid) };
      }
    };
  }
}));

import { SqliteDatabase } from '@keeco/storage/local';
import type { TerminalTarget } from '@keeco/contracts';
import { openSqliteLocalOwnerStore } from '@keeco/identity';
import { UserTerminalService } from '@keeco/plugins/user-terminal';
import { terminalTestPlugin } from './plugin.js';

describe('UserTerminalService process snapshot batching', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    psFails = false;
    for (const fn of cleanups.splice(0).reverse()) await fn();
    vi.restoreAllMocks();
    psCalls.length = 0;
    ptyCounter = 1000;
    activePids = [1001, 1002, 1003];
    parents.clear();
    exitHandlers.clear();
    beforeSnapshotReturns = undefined;
  });

  async function setup(validate: (target: TerminalTarget) => Promise<void> = async () => {}) {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-term-batch-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(dir, 'term.sqlite'));
    cleanups.push(() => db.close());

    const owner = await (
      await openSqliteLocalOwnerStore(db, {
        deviceName: 'Test',
        sessionTtlMs: 60_000,
        sealer: {
          activeKeyId: async () => 'k1',
          seal: async (text) => text,
          unseal: async (text) => text
        }
      })
    ).ensure();

    const plugin = terminalTestPlugin(owner);
    const service = new UserTerminalService({
      db,
      plugin,
      homeDirectory: dir,
      available: async () => true,
      authorize: async (_actor, target) => ({ directory: dir, validate: () => validate(target) })
    });
    await service.initialize();
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      activePids = activePids.filter((item) => item !== pid);
      exitHandlers.get(pid)?.({ exitCode: 0 });
      return true;
    });
    cleanups.push(async () => {
      await service.dispose();
      killSpy.mockRestore();
    });

    const actor = {
      ownerId: owner.ownerId,
      tenantId: owner.tenantId,
      userId: owner.userId
    };
    const shells = (await service.environment(actor, {})).shells;
    const shell = shells[0]!.path;
    return { service, actor, shell, killSpy, plugin };
  }

  it('does not spawn when the plugin stops during directory validation', async () => {
    const checking = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const { service, actor, shell, plugin } = await setup(async (target) => {
      if (!target.projectId) return;
      checking.resolve();
      await resume.promise;
    });
    const creating = service.create(actor, {
      requestKey: 'stop-before-spawn',
      projectId: 'pending-folder',
      shell
    });
    await checking.promise;
    await plugin.disable();
    resume.resolve();
    await expect(creating).rejects.toMatchObject({ code: 'terminal_plugin_unavailable' });
    expect(ptyCounter).toBe(1000);
  });

  it.skipIf(process.platform === 'win32')(
    'releases a revoked PTY even while the first process snapshot is pending',
    async () => {
      const { service, actor, shell, killSpy, plugin } = await setup();
      const captured = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      beforeSnapshotReturns = () => {
        captured.resolve();
        return resume.promise;
      };
      const creating = service.create(actor, { requestKey: 'stop-at-spawn', shell });
      await captured.promise;
      const disabling = plugin.disable();
      resume.resolve();
      await expect(creating).rejects.toMatchObject({ code: 'terminal_plugin_unavailable' });
      await disabling;
      expect(killSpy).toHaveBeenCalledWith(1001, 'SIGTERM');
      expect(activePids).not.toContain(1001);
    }
  );

  it.skipIf(process.platform === 'win32').each([false, true])(
    'batches /bin/ps without stopping running terminals (ps fails: %s)',
    async (fails) => {
      vi.useFakeTimers();
      const { service, actor, shell, killSpy } = await setup();

      // Creating 3 terminals spawns 3 initial /bin/ps snapshots.
      const terminals = await Promise.all(
        ['k1', 'k2', 'k3'].map((requestKey) => service.create(actor, { requestKey, shell }))
      );
      expect(psCalls).toHaveLength(3);

      // One 2s checkAuthority sweep across all 3 running terminals executes /bin/ps ONCE.
      psCalls.length = 0;
      psFails = fails;
      await vi.advanceTimersByTimeAsync(2000);
      expect(psCalls).toHaveLength(1);
      expect(psCalls[0]).toEqual(['-axo', 'pid=,ppid=,lstart=']);
      expect(killSpy).not.toHaveBeenCalled();
      for (const { id } of terminals)
        await expect(service.operate(actor, id, { action: 'read' })).resolves.toMatchObject({
          info: { state: 'running' }
        });

      psFails = false;
      // Next 2s sweep executes /bin/ps ONCE again (2 total across 4s instead of 6).
      await vi.advanceTimersByTimeAsync(2000);
      expect(psCalls).toHaveLength(2);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'tracks a child before a different terminal blocks authority validation',
    async () => {
      vi.useFakeTimers();
      const validating = Promise.withResolvers<void>();
      const resumeValidation = Promise.withResolvers<void>();
      let secondValidations = 0;
      const projectId = 'slow-validator-project';
      const { service, actor, shell, killSpy } = await setup(async (target) => {
        // Creation validates twice. Suspend the first background validation for B.
        if (target.projectId !== projectId || ++secondValidations !== 3) return;
        validating.resolve();
        await resumeValidation.promise;
      });
      const terminal = await service.create(actor, { requestKey: 'first', shell });
      await service.create(actor, { requestKey: 'second', shell, projectId });
      const child = 1100;
      activePids.push(child);
      parents.set(child, 1001);

      try {
        await vi.advanceTimersByTimeAsync(2000);
        await validating.promise;
        // A exits and its child is reparented while B's validator is still blocked.
        activePids = activePids.filter((pid) => pid !== 1001);
        exitHandlers.get(1001)?.({ exitCode: 0 });
        parents.delete(child);

        const readyToClose = Promise.withResolvers<void>();
        beforeSnapshotReturns = () => readyToClose.resolve();
        const close = service.operate(actor, terminal.id, { action: 'close' });
        await readyToClose.promise;
        await vi.advanceTimersByTimeAsync(500);

        await expect(close).resolves.toMatchObject({ info: { state: 'closed' } });
        expect(killSpy).toHaveBeenCalledWith(child, 'SIGTERM');
        expect(activePids).not.toContain(child);
      } finally {
        resumeValidation.resolve();
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'does not overwrite process tracking when a terminal starts closing during a sweep',
    async () => {
      vi.useFakeTimers();
      const { service, actor, shell, killSpy } = await setup();
      const terminal = await service.create(actor, { requestKey: 'first', shell });
      const sweepStarted = Promise.withResolvers<void>();
      const resumeSweep = Promise.withResolvers<void>();
      const closeReadyToSignal = Promise.withResolvers<void>();
      const resumeClose = Promise.withResolvers<void>();
      const child = 1100;
      let snapshots = 0;
      beforeSnapshotReturns = async () => {
        if (++snapshots === 1) {
          sweepStarted.resolve();
          await resumeSweep.promise;
        } else if (snapshots === 3) {
          // Close has already added the child to its tracking map.
          parents.delete(child);
          closeReadyToSignal.resolve();
          await resumeClose.promise;
        }
      };
      try {
        await vi.advanceTimersByTimeAsync(2000);
        await sweepStarted.promise;
        // The sweep captured its process table before this child spawned.
        activePids.push(child);
        parents.set(child, 1001);
        const close = service.operate(actor, terminal.id, { action: 'close' });
        await closeReadyToSignal.promise;
        resumeSweep.resolve();
        await vi.advanceTimersByTimeAsync(0);
        resumeClose.resolve();
        await vi.advanceTimersByTimeAsync(500);

        await expect(close).resolves.toMatchObject({ info: { state: 'closed' } });
        expect(killSpy).toHaveBeenCalledWith(child, 'SIGTERM');
        expect(activePids).not.toContain(child);
      } finally {
        resumeSweep.resolve();
        resumeClose.resolve();
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'records a captured child even if the shell exits before processSnapshot returns',
    async () => {
      vi.useFakeTimers();
      const { service, actor, shell, killSpy } = await setup();
      const terminal = await service.create(actor, { requestKey: 'exit-race', shell });
      const child = 1101;
      activePids.push(child);
      parents.set(child, 1001);

      let snapshots = 0;
      const readyToClose = Promise.withResolvers<void>();
      beforeSnapshotReturns = () => {
        snapshots += 1;
        if (snapshots === 2) {
          // Shell exits and reparents child AFTER /bin/ps captured stdout, BEFORE resolve.
          activePids = activePids.filter((pid) => pid !== 1001);
          exitHandlers.get(1001)?.({ exitCode: 0 });
          parents.delete(child);
        } else if (snapshots === 3) {
          readyToClose.resolve();
        }
      };

      await vi.advanceTimersByTimeAsync(2000);
      const close = service.operate(actor, terminal.id, { action: 'close' });
      await readyToClose.promise;
      await vi.advanceTimersByTimeAsync(500);

      await expect(close).resolves.toMatchObject({ info: { state: 'closed' } });
      expect(killSpy).toHaveBeenCalledWith(child, 'SIGTERM');
      expect(activePids).not.toContain(child);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'hands off children captured by an in-flight sweep to close after shell exit and reparenting',
    async () => {
      vi.useFakeTimers();
      const { service, actor, shell, killSpy } = await setup();
      const terminal = await service.create(actor, { requestKey: 'close-handoff', shell });
      const child = 1102;
      activePids.push(child);
      parents.set(child, 1001);

      let snapshots = 0;
      const sweepCaptured = Promise.withResolvers<void>();
      const closeEnteredTerminate = Promise.withResolvers<void>();
      const releaseSweep = Promise.withResolvers<void>();
      const closeKillSnapshot = Promise.withResolvers<void>();
      beforeSnapshotReturns = async () => {
        snapshots += 1;
        if (snapshots === 1) {
          // Sweep captured `{1001, child->1001}`; now shell exits & user closes before sweep resolves.
          activePids = activePids.filter((pid) => pid !== 1001);
          exitHandlers.get(1001)?.({ exitCode: 0 });
          parents.delete(child);
          sweepCaptured.resolve();
          await releaseSweep.promise;
        } else if (snapshots === 2) {
          // terminateTree reached initial observeProcesses(live) before settling pendingSweep.
          closeEnteredTerminate.resolve();
        } else if (snapshots === 3) {
          // terminateTree reached signal snapshot after receiving handed-off child.
          closeKillSnapshot.resolve();
        }
      };

      try {
        await vi.advanceTimersByTimeAsync(2000);
        await sweepCaptured.promise;
        const close = service.operate(actor, terminal.id, { action: 'close' });
        await closeEnteredTerminate.promise;
        releaseSweep.resolve();
        await closeKillSnapshot.promise;
        await vi.advanceTimersByTimeAsync(600);

        await expect(close).resolves.toMatchObject({ info: { state: 'closed' } });
        expect(killSpy).toHaveBeenCalledWith(child, 'SIGTERM');
        expect(activePids).not.toContain(child);
      } finally {
        sweepCaptured.resolve();
        closeEnteredTerminate.resolve();
        releaseSweep.resolve();
        closeKillSnapshot.resolve();
      }
    }
  );

  it.skipIf(process.platform === 'win32')(
    'revokes surviving descendants even if the shell exits while /bin/ps is pending',
    async () => {
      vi.useFakeTimers();
      let revoked = false;
      const { service, actor, shell, killSpy } = await setup(async () => {
        if (revoked) throw new Error('revoked');
      });
      await service.create(actor, { requestKey: 'exited-revoked', shell });
      const child = 1103;
      activePids.push(child);
      parents.set(child, 1001);

      let snapshots = 0;
      const sweepInFlight = Promise.withResolvers<void>();
      const releaseSweep = Promise.withResolvers<void>();
      const closeKillSnapshot = Promise.withResolvers<void>();
      beforeSnapshotReturns = async () => {
        snapshots += 1;
        if (snapshots === 1) {
          // Shell exits and authorization is revoked while sweep's /bin/ps is pending.
          activePids = activePids.filter((pid) => pid !== 1001);
          exitHandlers.get(1001)?.({ exitCode: 0 });
          parents.delete(child);
          revoked = true;
          sweepInFlight.resolve();
          await releaseSweep.promise;
        } else if (snapshots === 3) {
          closeKillSnapshot.resolve();
        }
      };

      try {
        await vi.advanceTimersByTimeAsync(2000);
        await sweepInFlight.promise;
        releaseSweep.resolve();
        await closeKillSnapshot.promise;
        await vi.advanceTimersByTimeAsync(600);

        expect(killSpy).toHaveBeenCalledWith(child, 'SIGTERM');
        expect(activePids).not.toContain(child);
      } finally {
        sweepInFlight.resolve();
        releaseSweep.resolve();
        closeKillSnapshot.resolve();
      }
    }
  );
});
