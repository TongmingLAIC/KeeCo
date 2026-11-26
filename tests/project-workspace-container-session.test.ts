import { execFile as execFileCallback } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createProjectSandboxSession,
  ProjectSandboxError
} from '../packages/execution-plane/src/project-sandbox.js';
import {
  buildCommandEnv,
  GIT_PORT_CONFIG_ENV,
  hasUnsupportedLocalGitConfig,
  validateCommandArgv
} from '../packages/execution-plane/src/project-workspace.js';

const execFile = promisify(execFileCallback);

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createProjectSandboxSession', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'keeco-container-session-'));
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('does not invoke docker when disposed before preparing any command', async () => {
    const calls: string[][] = [];
    const session = createProjectSandboxSession({
      directory,
      image: 'keeco-project-runtime:local',
      execFile: async (_file, args) => {
        calls.push([...args]);
        return { stdout: '', stderr: '' };
      }
    });

    await session.dispose();
    expect(calls).toEqual([]);
  });

  it('reuses one hardened holder without ambient env leaks, passes per-exec env, and deletes markers', async () => {
    const calls: string[][] = [];
    const session = createProjectSandboxSession({
      directory,
      image: 'keeco-project-runtime:local',
      execFile: async (_file, args) => {
        calls.push([...args]);
        if (args[0] === 'cp') {
          const marker = args[1]!.split(':/workspace/')[1]!;
          await cp(path.join(directory, marker), args[2]!);
        }
        return { stdout: '', stderr: '' };
      }
    });

    const first = await session.prepare({
      cwd: '/workspace',
      argv: ['git', 'status'],
      env: { PATH: '/usr/bin:/bin', GIT_NO_LAZY_FETCH: '1', OMITTED: undefined },
      timeoutMs: 1_200
    });
    const entriesAfterFirst = await readdir(directory);
    expect(entriesAfterFirst.some((name) => name.startsWith('.keeco-mount-'))).toBe(false);

    const second = await session.prepare({
      cwd: '/workspace/sub',
      argv: ['git', 'diff'],
      env: { PATH: '/usr/bin:/bin', GIT_NO_LAZY_FETCH: undefined, CUSTOM_FLAG: 'yes' },
      timeoutMs: 30_000
    });

    expect(calls.map((args) => args[0])).toEqual(['create', 'cp', 'start']);
    const containerName = calls[0]![calls[0]!.indexOf('--name') + 1]!;
    expect(calls[0]).not.toContain('--env');
    expect(calls[0]).toEqual(
      expect.arrayContaining([
        '--label',
        expect.stringMatching(/^keeco\.project\.workspace=[a-f0-9]{64}$/),
        '--network',
        'none',
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--entrypoint',
        '/usr/bin/timeout',
        'keeco-project-runtime:local',
        '--signal=KILL',
        '900s',
        '/bin/sleep',
        '900'
      ])
    );

    expect(first.argv).toEqual([
      'docker',
      'exec',
      '--workdir',
      '/workspace',
      '--env',
      'PATH=/usr/bin:/bin',
      '--env',
      'GIT_NO_LAZY_FETCH=1',
      containerName,
      '/usr/bin/timeout',
      '--signal=KILL',
      '7s',
      'git',
      'status'
    ]);
    expect(second.argv).toEqual([
      'docker',
      'exec',
      '--workdir',
      '/workspace/sub',
      '--env',
      'PATH=/usr/bin:/bin',
      '--env',
      'CUSTOM_FLAG=yes',
      containerName,
      '/usr/bin/timeout',
      '--signal=KILL',
      '35s',
      'git',
      'diff'
    ]);

    await session.dispose();
    expect(calls.map((args) => args[0])).toEqual(['create', 'cp', 'start', 'rm']);
    expect(calls[3]).toEqual(['rm', '-f', containerName]);
  });

  it('disposes the container and deletes mount markers if verification fails', async () => {
    const calls: string[][] = [];
    const session = createProjectSandboxSession({
      directory,
      image: 'keeco-project-runtime:local',
      execFile: async (_file, args) => {
        calls.push([...args]);
        if (args[0] === 'cp') {
          await execFile('sh', ['-c', 'printf corrupted > "$1"', 'sh', args[2]!]);
        }
        return { stdout: '', stderr: '' };
      }
    });

    await expect(
      session.prepare({
        cwd: '/workspace',
        argv: ['git', 'status'],
        env: { PATH: '/usr/bin:/bin' },
        timeoutMs: 5_000
      })
    ).rejects.toThrow(ProjectSandboxError);

    const containerName = calls[0]![calls[0]!.indexOf('--name') + 1]!;
    expect(calls.map((args) => args[0])).toEqual(['create', 'cp', 'rm']);
    expect(calls[2]).toEqual(['rm', '-f', containerName]);
    expect(existsSync(directory)).toBe(true);
    expect((await readdir(directory)).some((name) => name.startsWith('.keeco-mount-'))).toBe(false);

    // Disposing after a failed prepare already removed the container must not run an extra rm.
    await session.dispose();
    expect(calls.map((args) => args[0])).toEqual(['create', 'cp', 'rm']);
  });

  it('joins an in-flight abort removal in dispose before returning', async () => {
    const calls: string[][] = [];
    const rmGate = deferred();
    const session = createProjectSandboxSession({
      directory,
      image: 'keeco-project-runtime:local',
      execFile: async (_file, args) => {
        calls.push([...args]);
        if (args[0] === 'cp') {
          const marker = args[1]!.split(':/workspace/')[1]!;
          await cp(path.join(directory, marker), args[2]!);
        }
        if (args[0] === 'rm') {
          await rmGate.promise;
        }
        return { stdout: '', stderr: '' };
      }
    });

    const first = await session.prepare({
      cwd: '/workspace',
      argv: ['sleep', '10'],
      env: {},
      timeoutMs: 1_000
    });
    const containerName = calls[0]![calls[0]!.indexOf('--name') + 1]!;

    let abortDone = false;
    let disposeDone = false;
    const abortPromise = first.abort().then(() => {
      abortDone = true;
    });
    const disposePromise = session.dispose().then(() => {
      disposeDone = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(abortDone).toBe(false);
    expect(disposeDone).toBe(false);

    rmGate.resolve();
    await Promise.all([abortPromise, disposePromise]);
    expect(abortDone).toBe(true);
    expect(disposeDone).toBe(true);
    expect(calls.filter((args) => args[0] === 'rm')).toEqual([['rm', '-f', containerName]]);
  });

  it('propagates non-missing rm failures, blocks replacement until removed, and tolerates missing containers', async () => {
    const calls: string[][] = [];
    let rmBehavior: 'ok' | 'fail' | 'missing' = 'fail';
    const session = createProjectSandboxSession({
      directory,
      image: 'keeco-project-runtime:local',
      execFile: async (_file, args) => {
        calls.push([...args]);
        if (args[0] === 'cp') {
          const marker = args[1]!.split(':/workspace/')[1]!;
          await cp(path.join(directory, marker), args[2]!);
        }
        if (args[0] === 'rm') {
          if (rmBehavior === 'fail') {
            throw Object.assign(new Error('daemon busy'), { stderr: 'daemon timeout' });
          }
          if (rmBehavior === 'missing') {
            throw Object.assign(new Error('not found'), {
              stderr: 'Error response from daemon: No such container: missing'
            });
          }
        }
        return { stdout: '', stderr: '' };
      }
    });

    const first = await session.prepare({
      cwd: '/workspace',
      argv: ['sleep', '10'],
      env: {},
      timeoutMs: 1_000
    });
    const firstName = calls[0]![calls[0]!.indexOf('--name') + 1]!;

    await expect(first.abort()).rejects.toThrow(ProjectSandboxError);
    // Replacement prepare must retry removal of the failed container instead of creating another.
    await expect(
      session.prepare({
        cwd: '/workspace',
        argv: ['git', 'status'],
        env: {},
        timeoutMs: 5_000
      })
    ).rejects.toThrow(ProjectSandboxError);

    rmBehavior = 'missing';
    await session.dispose();
    expect(calls.filter((args) => args[0] === 'create')).toHaveLength(1);
    expect(calls.filter((args) => args[0] === 'rm')).toEqual([
      ['rm', '-f', firstName],
      ['rm', '-f', firstName],
      ['rm', '-f', firstName]
    ]);

    rmBehavior = 'ok';
    await session.prepare({
      cwd: '/workspace',
      argv: ['git', 'status'],
      env: {},
      timeoutMs: 5_000
    });
    const secondCreate = calls.filter((args) => args[0] === 'create')[1]!;
    const secondName = secondCreate[secondCreate.indexOf('--name') + 1]!;
    expect(secondName).not.toBe(firstName);

    await session.dispose();
    expect(calls.filter((args) => args[0] === 'rm')).toHaveLength(4);
  });

  it('aborts startup mid-verification before docker start and cleans up container and marker', async () => {
    const calls: string[][] = [];
    const controller = new AbortController();
    const session = createProjectSandboxSession({
      directory,
      image: 'keeco-project-runtime:local',
      execFile: async (_file, args) => {
        calls.push([...args]);
        if (args[0] === 'cp') {
          controller.abort();
          const abortError = new Error('The operation was aborted');
          abortError.name = 'AbortError';
          throw abortError;
        }
        return { stdout: '', stderr: '' };
      }
    });

    await expect(
      session.prepare({
        cwd: '/workspace',
        argv: ['git', 'status'],
        env: {},
        timeoutMs: 5_000,
        signal: controller.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    const containerName = calls[0]![calls[0]!.indexOf('--name') + 1]!;
    expect(calls.map((args) => args[0])).toEqual(['create', 'cp', 'rm']);
    expect(calls[2]).toEqual(['rm', '-f', containerName]);
    expect((await readdir(directory)).some((name) => name.startsWith('.keeco-mount-'))).toBe(false);
  });

  it('lets docker create register before cleaning up when aborted mid-create', async () => {
    const calls: { args: string[]; hasSignal: boolean }[] = [];
    const controller = new AbortController();
    const session = createProjectSandboxSession({
      directory,
      image: 'keeco-project-runtime:local',
      execFile: async (_file, args, options) => {
        calls.push({ args: [...args], hasSignal: Boolean(options?.signal) });
        if (args[0] === 'create') {
          controller.abort();
        }
        return { stdout: '', stderr: '' };
      }
    });

    await expect(
      session.prepare({
        cwd: '/workspace',
        argv: ['git', 'status'],
        env: {},
        timeoutMs: 5_000,
        signal: controller.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    const containerName = calls[0]!.args[calls[0]!.args.indexOf('--name') + 1]!;
    expect(calls).toEqual([
      { args: expect.arrayContaining(['create']), hasSignal: false },
      { args: ['rm', '-f', containerName], hasSignal: false }
    ]);
    expect((await readdir(directory)).some((name) => name.startsWith('.keeco-mount-'))).toBe(false);
  });

  it('retires failed startup containers when initial removal fails so prepare retries cleanup', async () => {
    const calls: string[][] = [];
    let rmBehavior: 'fail' | 'ok' = 'fail';
    const session = createProjectSandboxSession({
      directory,
      image: 'keeco-project-runtime:local',
      execFile: async (_file, args) => {
        calls.push([...args]);
        if (args[0] === 'cp' && calls.filter((c) => c[0] === 'create').length === 1) {
          throw new Error('cp failed');
        }
        if (args[0] === 'cp') {
          const marker = args[1]!.split(':/workspace/')[1]!;
          await cp(path.join(directory, marker), args[2]!);
        }
        if (args[0] === 'rm' && rmBehavior === 'fail') {
          throw Object.assign(new Error('daemon busy'), { stderr: 'daemon timeout' });
        }
        return { stdout: '', stderr: '' };
      }
    });

    await expect(
      session.prepare({
        cwd: '/workspace',
        argv: ['git', 'status'],
        env: {},
        timeoutMs: 5_000
      })
    ).rejects.toThrow(ProjectSandboxError);
    const firstName = calls[0]![calls[0]!.indexOf('--name') + 1]!;

    // Replacement prepare must retry removal rather than reusing a rejected slot.
    await expect(
      session.prepare({
        cwd: '/workspace',
        argv: ['git', 'status'],
        env: {},
        timeoutMs: 5_000
      })
    ).rejects.toThrow(ProjectSandboxError);
    expect(calls.filter((c) => c[0] === 'create')).toHaveLength(1);
    expect(calls.filter((c) => c[0] === 'rm')).toEqual([
      ['rm', '-f', firstName],
      ['rm', '-f', firstName]
    ]);

    rmBehavior = 'ok';
    await session.prepare({
      cwd: '/workspace',
      argv: ['git', 'status'],
      env: {},
      timeoutMs: 5_000
    });
    expect(calls.filter((c) => c[0] === 'create')).toHaveLength(2);
    expect(calls.filter((c) => c[0] === 'rm')).toHaveLength(3);
  });

  it('keeps gitPort 40-file stage/unstage argvs within validateCommandArgv and merges hardened Git env', () => {
    const batch = Array.from({ length: 40 }, (_, index) => `src/file-${index}.ts`);
    const argv = [
      'git',
      '--literal-pathspecs',
      '--no-optional-locks',
      '--git-dir=/workspace/.git',
      '--work-tree=/workspace',
      'rm',
      '--cached',
      '-f',
      '--ignore-unmatch',
      '--',
      ...batch
    ];
    expect(argv).toHaveLength(50);
    expect(validateCommandArgv(argv)).toEqual({ ok: true, argv });
    const mergedEnv = {
      ...buildCommandEnv('/workspace/.keeco/home', '/tmp'),
      ...GIT_PORT_CONFIG_ENV
    };
    expect(mergedEnv).toMatchObject({
      GIT_CONFIG_COUNT: '21',
      GIT_CONFIG_KEY_0: 'safe.directory',
      GIT_CONFIG_VALUE_0: '/workspace',
      GIT_CONFIG_KEY_12: 'credential.helper',
      GIT_CONFIG_VALUE_12: '',
      GIT_CONFIG_KEY_20: 'gpg.ssh.defaultKeyCommand',
      GIT_CONFIG_VALUE_20: 'false'
    });
    expect(Object.values(GIT_PORT_CONFIG_ENV)).not.toContain('diff.external');
  });

  it('rejects external diff/merge drivers with special subsection characters unless reading tracked paths', () => {
    const nullConfig = (...entries: string[]) => `${entries.join('\0')}\0`;
    expect(hasUnsupportedLocalGitConfig(nullConfig('merge.foo\rbar.driver\ntrue'))).toBe(true);
    expect(hasUnsupportedLocalGitConfig(nullConfig('diff.foo\u2028bar.command\ncat'))).toBe(true);
    expect(hasUnsupportedLocalGitConfig(nullConfig('diff.custom.textconv\ncat'))).toBe(true);
    expect(hasUnsupportedLocalGitConfig(nullConfig('diff.external\n/bin/true'))).toBe(true);

    expect(
      hasUnsupportedLocalGitConfig(
        nullConfig(
          'core.filemode\ntrue',
          'merge.ours.driver\ntrue',
          'merge.foo\rbar.driver\ntrue',
          'diff.custom.textconv\ncat',
          'diff.external\n/bin/true'
        ),
        { allowDiffMergeDrivers: true }
      )
    ).toBe(false);

    for (const entry of [
      'filter.lfs.clean\ngit-lfs clean',
      'include.path\n../other',
      'includeIf.gitdir:~/repo.path\n../other',
      'extensions.worktreeConfig\ntrue',
      'core.attributesFile\n~/.gitattributes'
    ]) {
      expect(hasUnsupportedLocalGitConfig(nullConfig(entry), { allowDiffMergeDrivers: true })).toBe(
        true
      );
    }
  });
});
