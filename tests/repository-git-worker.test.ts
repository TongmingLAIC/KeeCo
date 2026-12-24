import { fork, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const roots: string[] = [];
const workers: ChildProcess[] = [];
const helpers: number[] = [];
afterEach(async () => {
  for (const worker of workers.splice(0)) {
    if (worker.exitCode !== null || worker.signalCode !== null) continue;
    const closed = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
    if (worker.connected) worker.disconnect();
    else worker.kill();
    await closed;
  }
  for (const pid of helpers.splice(0)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* Already reaped by the worker. */
    }
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-git-worker-'));
  roots.push(root);
  await writeFile(
    join(root, 'git'),
    `#!${process.execPath}
if (process.argv.includes('leave-helper')) {
  const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  require('node:fs').writeFileSync(${JSON.stringify(join(root, 'helper.pid'))}, String(helper.pid));
  helper.unref();
} else if (process.argv.includes('wait')) setInterval(() => {}, 1000);
else process.stdout.write(JSON.stringify({
  explicit: process.env.GIT_CONFIG_VALUE_0,
  inherited: process.env.KEECO_TEST_INHERITED_SECRET,
  ipc: process.env.NODE_CHANNEL_FD
}));
`,
    { mode: 0o700 }
  );
  const worker = fork(
    new URL(
      '../packages/plugins/dist/libraries/repository/repository-clone-process.js',
      import.meta.url
    ),
    ['--keeco-git-worker'],
    {
      env: {
        PATH: root,
        KEECO_TEST_INHERITED_SECRET: 'fixture-only-inherited-secret',
        GIT_CONFIG_VALUE_0: 'inherited-config'
      },
      execArgv: [],
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    }
  );
  workers.push(worker);
  const messages: unknown[] = [];
  worker.on('message', (message) => messages.push(message));
  const exited = new Promise<number | null>((resolve) => worker.once('exit', resolve));
  return { root, worker, messages, exited };
}

it.skipIf(process.platform === 'win32')(
  'gives Git only the explicit IPC environment, excluding worker secrets and IPC descriptors',
  async () => {
    const f = await fixture();
    f.worker.send({
      argv: ['inspect'],
      cwd: f.root,
      capture: true,
      env: { PATH: f.root, GIT_CONFIG_VALUE_0: 'explicit-fixture-config' }
    });

    expect(await f.exited).toBe(0);
    expect(f.messages).toContainEqual(
      expect.objectContaining({
        type: 'result',
        code: 0,
        stdout: JSON.stringify({ explicit: 'explicit-fixture-config' })
      })
    );
  }
);

it.each([undefined, null, [], { PATH: 'invalid\0path' }, { PATH: 3 }])(
  'rejects malformed IPC environment %j without starting Git',
  async (env) => {
    const f = await fixture();
    f.worker.send({ argv: ['inspect'], cwd: f.root, env });
    expect(await f.exited).toBe(1);
    expect(f.messages).toEqual([{ type: 'result', code: null, spawnFailed: true }]);
  }
);

it.skipIf(process.platform === 'win32')(
  'reports timeout even when clone output capture is disabled',
  async () => {
    const f = await fixture();
    f.worker.send({ argv: ['wait'], cwd: f.root, env: { PATH: f.root }, timeoutMs: 100 });
    expect(await f.exited).toBe(1);
    expect(f.messages).toContainEqual(expect.objectContaining({ type: 'result', timedOut: true }));
  }
);

it.skipIf(process.platform === 'win32')(
  'reaps transport helpers when the Git leader exits successfully',
  async () => {
    const f = await fixture();
    f.worker.send({
      argv: ['leave-helper'],
      cwd: f.root,
      env: { PATH: f.root },
      timeoutMs: 5000
    });
    expect(await f.exited).toBe(0);
    const pid = Number(await readFile(join(f.root, 'helper.pid'), 'utf8'));
    helpers.push(pid);
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    expect(f.messages).toContainEqual(expect.objectContaining({ type: 'result', code: 0 }));
  }
);
