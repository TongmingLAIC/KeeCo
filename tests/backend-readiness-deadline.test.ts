import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { BackendSupervisor } from '../apps/desktop/src/backend-supervisor.js';

it.each([true, false])(
  'checks readiness after a polling delay crosses the deadline (ready=%s)',
  async (ready) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-readiness-'));
    const now = Date.now.bind(Date);
    let elapsed = 0;
    let probes = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + elapsed);
    const server = createServer((_request, response) => {
      probes += 1;
      // Model a host that resumes after its deadline while the backend has
      // become ready. The first unsuccessful probe must not be its last.
      elapsed = 60_000;
      response.writeHead(probes > 1 && ready ? 200 : 503);
      response.end(JSON.stringify({ ready }));
    });
    let supervisor: BackendSupervisor | undefined;
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing_test_port');
      const entry = join(root, 'backend.mjs');
      await writeFile(entry, 'setInterval(() => {}, 1000);\n');
      supervisor = new BackendSupervisor({
        nodeBinary: process.execPath,
        entry,
        args: [],
        cwd: root,
        env: {},
        port: address.port,
        logFile: join(root, 'backend.log'),
        startupTimeoutMs: 30_000,
        drainTimeoutMs: 100,
        maxRestarts: 0
      });
      if (ready) {
        await supervisor.start();
        expect(supervisor.snapshot().phase).toBe('ready');
      } else {
        await expect(supervisor.start()).rejects.toThrow('backend_start_timeout');
        expect(supervisor.snapshot().phase).toBe('failed');
      }
      expect(probes).toBe(2);
    } finally {
      clock.mockRestore();
      await supervisor?.drain();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.each([
  { platform: 'darwin', ready: true },
  { platform: 'win32', ready: true },
  { platform: 'win32', ready: false }
] as const)(
  'extends the startup deadline on forward progress on $platform (ready=$ready)',
  async ({ platform, ready }) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-startup-ipc-'));
    const logFile = join(root, 'backend.log');
    const now = Date.now();
    let elapsed = 0;
    let probesAfterProgress = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + elapsed);
    const onStage = vi.fn((stage: string) => {
      if (stage === 'local-data') elapsed = 80;
    });
    const server = createServer((_request, response) => {
      if (onStage.mock.calls.length >= 2) {
        probesAfterProgress += 1;
        elapsed = probesAfterProgress < 3 ? 140 : 260;
      }
      const isReady = ready && probesAfterProgress >= 3;
      response.writeHead(isReady ? 200 : 503);
      response.end(JSON.stringify({ ready: isReady }));
    });
    let supervisor: BackendSupervisor | undefined;
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing_test_port');
      const entry = join(root, 'backend.mjs');
      await writeFile(
        entry,
        `process.send({ type: 'local-startup', stage: 'invalid' });
         process.send({ type: 'local-bootstrap', stage: 'builtin-apps' });
         process.send({ type: 'local-startup', stage: 'local-data' });
         process.send({ type: 'local-startup', stage: 'builtin-apps' });
         process.send({ type: 'local-startup', stage: 'local-data' });
         process.send({ type: 'local-startup', stage: 'builtin-apps' });
         const keepAlive = setInterval(() => {}, 1000);
         process.once('disconnect', () => clearInterval(keepAlive));
         process.once('SIGTERM', () => process.exit(0));`
      );
      supervisor = new BackendSupervisor({
        platform,
        nodeBinary: process.execPath,
        entry,
        args: [],
        cwd: root,
        env: process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {},
        port: address.port,
        logFile,
        startupTimeoutMs: 100,
        extendStartupOnProgress: true,
        drainTimeoutMs: 1_000,
        maxRestarts: 0,
        onStartupStage: onStage
      });
      if (ready) {
        await supervisor.start();
        expect(supervisor.snapshot().phase).toBe('ready');
      } else {
        await expect(supervisor.start()).rejects.toThrow('backend_start_timeout');
        await supervisor.drain();
        expect(await readFile(logFile, 'utf8')).toContain(
          'backend_start_timeout stage=builtin-apps probe=backend_status_503'
        );
      }
      expect(onStage.mock.calls).toEqual([['local-data'], ['builtin-apps']]);
    } finally {
      clock.mockRestore();
      await supervisor?.drain();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  }
);
