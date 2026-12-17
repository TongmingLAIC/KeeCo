import { execFile, fork } from 'node:child_process';
import { resolve } from 'node:path';
import type { cloudCredentialWorld } from './cloud-credentials.js';

/** The isolated host config and cookie go only over the child's private stdin. */
export const probeResourceProcess = (input: object) =>
  new Promise<{
    pid: number;
    digest: string;
    statuses: number[];
    recovered: import('@keeco/harness').DispatchReceipt[];
    reads: { ok: boolean; text?: string }[];
  }>((done, fail) => {
    const child = execFile(
      process.execPath,
      [resolve('tests/fixtures/reopened-resource-host.mjs')],
      { timeout: 45000, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => {
        if (error) return fail(new Error('Isolated host probe failed: ' + stderr.slice(-1000)));
        try {
          const line = stdout.split('\n').find((line) => line.startsWith('resource-probe:'));
          if (!line) throw new Error('Missing isolated host result');
          done(JSON.parse(line.slice('resource-probe:'.length)));
        } catch (error) {
          fail(error);
        }
      }
    );
    child.stdin!.end(JSON.stringify(input));
  });

/** IPC signals the exact commit boundary. Resolve only after observing SIGKILL. */
export const killResourceWriter = ({
  world,
  ...input
}: {
  world: Pick<Awaited<ReturnType<typeof cloudCredentialWorld>>, 'config' | 'runtime'>;
  call?: { capability: string };
  request?: unknown;
  takeover?: boolean;
  expiringLeaseMs?: number;
  point: 'before-commit' | 'after-commit';
}) =>
  new Promise<Record<string, unknown>>((done, fail) => {
    let value: Record<string, unknown> | undefined;
    const child = fork(resolve('tests/fixtures/resource-write-worker.mjs'), [], {
      silent: true,
      timeout: 45000,
      killSignal: 'SIGKILL',
      execArgv: []
    });
    let stderr = '';
    child.stderr!.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdout!.resume();
    child.once('error', fail);
    child.once('close', (_code, signal) => {
      if (value && signal === 'SIGKILL') return done(value);
      // A trace names its error first and the fixture frame last; keep both ends.
      const trace =
        stderr.length > 900 ? `${stderr.slice(0, 500)}\n…\n${stderr.slice(-400)}` : stderr;
      fail(
        new Error(
          `Resource writer missed ${input.call?.capability ?? 'file command'} ${input.point}: ${trace}`
        )
      );
    });
    child.once('message', (message: { point: string; value: Record<string, unknown> }) => {
      if (message.point === input.point) value = message.value;
      child.kill('SIGKILL');
    });
    const capabilities = input.call
      ? world.runtime.harness.capabilityCatalog.list(input.call.capability)
      : undefined;
    child.stdin!.end(JSON.stringify({ ...input, config: world.config, capabilities }));
  });
