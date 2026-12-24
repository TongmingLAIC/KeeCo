import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdtemp, realpath, mkdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { tmpdir, totalmem } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import type { CodeSandboxPort } from '@keeco/plugins/composition/libraries/workspace/sandbox';
import { executionPolicy } from '@keeco/plugins/composition/execution-policy';
import { snapshotLines, SNAPSHOT_BOOTSTRAP } from './local-snapshot-sandbox.js';
import { buildCommandEnv, OutputCollector, validateCommandArgv } from './project-workspace.js';
import { hasShellSandbox, runShell, superviseSandbox } from './shell-sandbox.js';
import {
  unavailable,
  type LocalSandboxReadiness,
  type LocalSandboxReadinessOwner
} from './local-sandbox-readiness.js';
import { npmDependencyPolicy, validateSandboxDependencies } from './project-npm-dependencies.js';

export const hasNativeCodeSandbox = () =>
  hasShellSandbox() || (process.platform === 'linux' && existsSync('/usr/bin/bwrap'));

export function createNativeCodeSandbox(): CodeSandboxPort & {
  readiness: LocalSandboxReadinessOwner;
} {
  const darwin = process.platform === 'darwin';
  const backend = darwin ? 'seatbelt' : 'bubblewrap';
  const node = process.execPath;
  const image =
    backend + '-' + process.platform + '-' + process.arch + '-node-' + process.versions.node;
  const lifetime = new AbortController();
  const unsupported = ['darwin', 'linux'].includes(process.platform)
    ? undefined
    : unavailable('native_unsupported');
  let cached: LocalSandboxReadiness = unsupported ?? {
    ready: false,
    code: 'checking',
    message: '正在检查原生代码沙箱。'
  };
  let checkedAt = 0;
  let pending: Promise<LocalSandboxReadiness> | undefined;
  const inspect = async (): Promise<LocalSandboxReadiness> => {
    if (lifetime.signal.aborted)
      return { ready: false, code: 'closed', message: '原生代码沙箱已关闭。' };
    if (unsupported) return unsupported;
    try {
      if (
        !hasNativeCodeSandbox() ||
        basename(node) !== 'node' ||
        !process.versions.node.startsWith('24.')
      )
        throw Error(
          darwin
            ? '需要 Node.js 24 和 /usr/bin/sandbox-exec。'
            : '需要 Node.js 24、/usr/bin/bwrap 和可用的用户命名空间。'
        );
      // Exercise the kernel boundary: presence of bwrap alone does not prove usable user namespaces.
      const binary = darwin ? '/usr/bin/sandbox-exec' : '/usr/bin/bwrap';
      const args = darwin
        ? ['-p', '(version 1)(allow default)(deny network*)', '/usr/bin/true']
        : ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--', '/bin/true'];
      await promisify(execFile)(binary, args, { env: {}, timeout: 2500, signal: lifetime.signal });
      return { ready: true, imageId: image };
    } catch (error) {
      return {
        ready: false,
        code: 'native_unavailable',
        message: '原生代码沙箱探测失败。' + (error instanceof Error ? error.message : '')
      };
    }
  };
  const refresh = async (force = false) => {
    if (lifetime.signal.aborted)
      return { ready: false as const, code: 'closed' as const, message: '原生代码沙箱已关闭。' };
    if (!force && Date.now() - checkedAt < 30_000) return cached;
    pending ??= inspect()
      .then((state) => {
        cached = state;
        checkedAt = Date.now();
        return state;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
  return {
    backend,
    readiness: {
      refresh,
      close: () => lifetime.abort(),
      capabilityAvailability(id) {
        return id === 'project.process.run' && !cached.ready
          ? { registered: false, unavailableReason: cached.message }
          : {};
      }
    },
    // The supervisor owns the process group, destroys it on IPC loss, and removes its private copy.
    async recover() {},
    async run(input) {
      const ready = await refresh();
      if (!ready.ready) throw Error(ready.message);
      input.signal.throwIfAborted();
      const command = validateCommandArgv(input.command);
      if (!command.ok) throw Error(command.reason);
      if (input.dependencies)
        await validateSandboxDependencies(input.directory, input.dependencies, input.signal, true);
      const owner = await realpath(await mkdtemp(join(tmpdir(), 'keeco-native-snapshot-')));
      const workspace = join(owner, 'work'),
        sourceFile = join(owner, 'source');
      const stdout = new OutputCollector(48_000, 16_000),
        stderr = new OutputCollector(48_000, 16_000);
      const output = (stream: 'stdout' | 'stderr', bytes: Buffer) =>
        (stream === 'stdout' ? stdout : stderr).push(bytes);
      const started = Date.now();
      try {
        await mkdir(workspace, { mode: 0o700 });
        await pipeline(
          Readable.from(snapshotLines(input.directory, input.signal, input.dependencies)),
          createWriteStream(sourceFile, { flags: 'wx', mode: 0o400 }),
          { signal: input.signal }
        );
        const args = ['-e', SNAPSHOT_BOOTSTRAP, '--', input.cwd, ...command.argv];
        let exit;
        if (darwin) {
          exit = await runShell(
            executionPolicy.isolated(workspace, totalmem()),
            { script: '', timeoutMs: input.timeoutMs },
            input.signal,
            async () => {},
            output,
            {},
            {
              owner,
              sourceFile,
              argv: [node, ...args],
              ...(input.expectedSourceDigest ? { digest: input.expectedSourceDigest } : {})
            }
          );
        } else {
          // Only system toolchains are mounted. The caller's home, original
          // repository, networking and host PID namespace are absent.
          const binds = [
            '/usr/bin',
            '/usr/lib',
            '/usr/lib64',
            '/usr/share',
            '/bin',
            '/lib',
            '/lib64'
          ]
            .filter(existsSync)
            .flatMap((p) => ['--ro-bind', p, p]);
          const prefix = dirname(dirname(await realpath(node)));
          if (prefix !== '/usr') {
            binds.push('--ro-bind', node, '/opt/keeco/bin/node');
            const npm = join(prefix, 'lib/node_modules/npm');
            if (existsSync(npm))
              binds.push(
                '--ro-bind',
                npm,
                '/opt/keeco/lib/npm',
                '--symlink',
                '../lib/npm/bin/npm-cli.js',
                '/opt/keeco/bin/npm'
              );
          }
          const env = {
            ...buildCommandEnv('/tmp', '/tmp'),
            PATH: '/opt/keeco/bin:' + dirname(node) + ':/usr/local/bin:/usr/bin:/bin',
            KEECO_SNAPSHOT_INPUT: '/input',
            KEECO_SNAPSHOT_NPM: 'npm',
            KEECO_EXPECTED_SOURCE_DIGEST: input.expectedSourceDigest
          };
          exit = await superviseSandbox(
            '/usr/bin/bwrap',
            [
              '--unshare-all',
              '--cap-drop',
              'ALL',
              '--die-with-parent',
              '--new-session',
              ...binds,
              '--proc',
              '/proc',
              '--dev',
              '/dev',
              '--tmpfs',
              '/tmp',
              '--tmpfs',
              '/workspace',
              '--ro-bind',
              sourceFile,
              '/input',
              '--chdir',
              '/workspace',
              '--',
              'node',
              ...args
            ],
            env,
            owner,
            input.timeoutMs,
            input.signal,
            output,
            [owner],
            executionPolicy.isolated(workspace, totalmem()).limits
          );
        }
        return {
          ...exit,
          canceled: false,
          durationMs: Date.now() - started,
          image,
          ...(exit.exitCode === 0 && !exit.timedOut && input.expectedSourceDigest
            ? { verifiedSourceDigest: input.expectedSourceDigest }
            : {}),
          ...(input.dependencies
            ? {
                dependencySnapshot: {
                  manager: 'npm' as const,
                  root: input.dependencies.root,
                  digest: input.dependencies.digest,
                  policy: npmDependencyPolicy
                }
              }
            : {}),
          stdout: stdout.finish(),
          stderr: stderr.finish()
        };
      } finally {
        await rm(owner, { recursive: true, force: true });
      }
    }
  };
}
