import { projectSourceLimits } from '@keeco/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalCodeSandbox } from '@keeco/execution-plane';
import { projectWorkspaceLabel } from '../packages/execution-plane/src/project-sandbox.js';
import { createLocalSnapshotSandbox } from '../packages/execution-plane/src/local-snapshot-sandbox.js';

const exec = promisify(execFile);
describe.runIf(process.env.KEECO_TEST_PROJECT_RUNTIME === '1')(
  'portable local command snapshots in real Docker',
  () => {
    let root: string, directory: string;
    const runtime = createLocalCodeSandbox();
    const ids = async () =>
      (
        await exec('docker', ['ps', '-aq', '--filter', `label=${projectWorkspaceLabel(directory)}`])
      ).stdout.trim();
    const run = (
      command: string[],
      options: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {}
    ) =>
      runtime.run({
        directory,
        command,
        cwd: options.cwd ?? '',
        timeoutMs: options.timeoutMs ?? 10000,
        signal: options.signal ?? new AbortController().signal
      });
    beforeEach(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-snapshot-sandbox-')));
      directory = join(root, 'source');
      await mkdir(directory, { mode: 0o700 });
    });
    afterEach(async () => {
      await runtime.recover(directory);
      await rm(root, { recursive: true, force: true });
    });

    it('rejects a stale materialized source before executing the test command', async () => {
      await writeFile(join(directory, 'main.mjs'), 'console.log("executed")');
      const result = await runtime.run({
        directory,
        cwd: '',
        command: ['node', 'main.mjs'],
        timeoutMs: 10000,
        expectedSourceDigest: '0'.repeat(64),
        signal: new AbortController().signal
      });
      expect(result.exitCode).toBe(125);
      expect(result.stderr.text).toContain('物化源码摘要不匹配');
      expect(result.stdout.text).not.toContain('executed');
      expect(result.verifiedSourceDigest).toBeUndefined();
    });

    it('executes binaries and Unicode paths from a private directory without exposing host paths or writing back', async () => {
      const outside = join(root, 'outside-secret');
      await writeFile(outside, 'outside');
      await mkdir(join(directory, '中文 空目录'));
      await writeFile(join(directory, 'data.bin'), Buffer.from([0, 255, 10, 1]));
      await writeFile(join(directory, 'hello.sh'), '#!/bin/sh\nprintf executed');
      await chmod(join(directory, 'hello.sh'), 0o700);
      const result = await run(
        [
          'node',
          '-e',
          `
      const fs=require('node:fs'), assert=require('node:assert/strict');
      assert.equal(process.getuid(),1000);
      assert.deepEqual([...fs.readFileSync('../data.bin')],[0,255,10,1]);
      assert.equal(require('node:child_process').execFileSync('../hello.sh',{encoding:'utf8'}),'executed');
      assert.throws(()=>fs.readFileSync(${JSON.stringify(outside)}));
      assert.throws(()=>fs.writeFileSync('/etc/host-write','no'));
      assert.equal(fs.existsSync('/var/run/docker.sock'),false);
      fs.writeFileSync('generated.txt','container only');
      console.log('snapshot verified');
    `
        ],
        { cwd: '中文 空目录' }
      );
      expect(result, result.stderr.text).toMatchObject({
        exitCode: 0,
        timedOut: false,
        canceled: false
      });
      expect(result.stdout.text).toContain('snapshot verified');
      expect(await readFile(outside, 'utf8')).toBe('outside');
      await expect(access(join(directory, '中文 空目录/generated.txt'))).rejects.toThrow();
      expect(await ids()).toBe('');
    });

    it('keeps the hardened container configuration with no host mounts and recovers its own stopped container', async () => {
      const sandbox = await createLocalSnapshotSandbox({
        directory,
        cwd: '',
        argv: ['node', '--version'],
        env: {},
        image: 'keeco-project-runtime:local',
        timeoutMs: 10000,
        signal: new AbortController().signal
      });
      try {
        const [inspection] = JSON.parse((await exec('docker', ['inspect', await ids()])).stdout);
        expect(inspection.Mounts).toEqual([]);
        expect(inspection.HostConfig).toMatchObject({
          NetworkMode: 'none',
          ReadonlyRootfs: true,
          CapDrop: ['ALL'],
          PidsLimit: 256,
          Memory: 1073741824,
          MemorySwap: 1073741824
        });
        expect(inspection.HostConfig.SecurityOpt).toContain('no-new-privileges');
        expect(inspection.Config.User).toBe('1000:1000');
        await runtime.recover(directory);
        expect(await ids()).toBe('');
      } finally {
        await sandbox.dispose().catch(() => {});
      }
    });

    it('bounds time, cancels a running command, and removes all owned containers', async () => {
      const timed = await run(['node', '-e', 'setInterval(()=>{},1000)'], { timeoutMs: 1000 });
      expect(timed.timedOut).toBe(true);
      expect(await ids()).toBe('');
      const controller = new AbortController();
      const job = run(['node', '-e', 'console.log("started");setInterval(()=>{},1000)'], {
        signal: controller.signal
      });
      try {
        const deadline = Date.now() + 10000;
        for (;;) {
          const id = await ids();
          if (id && (await exec('docker', ['logs', id])).stdout.includes('started')) break;
          if (Date.now() >= deadline) throw new Error('isolated command did not start');
          await new Promise((done) => setTimeout(done, 100));
        }
        controller.abort();
        expect(await job).toMatchObject({ canceled: true, exitCode: null });
        expect(await ids()).toBe('');
      } finally {
        controller.abort();
        await job.catch(() => {});
      }
    });

    it('does not execute commands after truncated or escaping transfer data', async () => {
      for (const payload of [
        JSON.stringify({ type: 'directory', path: 'empty' }) + '\n',
        JSON.stringify({ type: 'file', path: '../escape', mode: 0o600, data: 'eA==' }) +
          '\n' +
          JSON.stringify({ type: 'end' }) +
          '\n'
      ]) {
        const sandbox = await createLocalSnapshotSandbox({
          directory,
          cwd: '',
          argv: ['node', '-e', 'console.log("COMMAND_EXECUTED")'],
          env: {},
          image: 'keeco-project-runtime:local',
          timeoutMs: 10000,
          signal: new AbortController().signal
        });
        try {
          const result = await new Promise<{
            code: number | string | null | undefined;
            stdout: string;
            stderr: string;
          }>((resolve) => {
            const child = execFile(
              sandbox.argv[0]!,
              sandbox.argv.slice(1),
              { timeout: 15000 },
              (error, stdout, stderr) => resolve({ code: error?.code, stdout, stderr })
            );
            child.stdin!.on('error', () => {});
            child.stdin!.end(payload);
          });
          expect(result.code).toBe(125);
          expect(result.stdout).not.toContain('COMMAND_EXECUTED');
          expect(result.stderr).toMatch(/快照不完整|快照路径无效/);
        } finally {
          await sandbox.dispose();
        }
      }
      expect(await ids()).toBe('');
    });

    it('refuses links, oversized files and invalid cwd before executing an incomplete snapshot', async () => {
      await writeFile(join(root, 'outside'), 'private');
      await symlink(join(root, 'outside'), join(directory, 'link'));
      await expect(run(['node', '-e', 'process.exit(0)'])).rejects.toThrow(
        'local_snapshot_entry_unsupported'
      );
      await rm(join(directory, 'link'));
      await writeFile(join(directory, 'large'), Buffer.alloc(projectSourceLimits.fileBytes + 1));
      await expect(run(['node', '-e', 'process.exit(0)'])).rejects.toThrow(
        'local_snapshot_limit_exceeded'
      );
      await expect(run(['node', '--version'], { cwd: '../' })).rejects.toThrow(
        'invalid_project_command'
      );
      const signal = AbortSignal.abort();
      await expect(run(['node', '--version'], { signal })).rejects.toThrow();
      expect(await ids()).toBe('');
    });
  }
);
