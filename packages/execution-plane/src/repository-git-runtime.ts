import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { newEntityId } from '@keeco/ids';
import type {
  RepositoryGitCommand,
  RepositoryGitRuntime
} from '@keeco/plugins/composition/libraries/repository/index';
import { ProjectError } from '@keeco/session/portable';
import { type ProjectGitCommandResult } from '@keeco/session';
import { DEFAULT_PROJECT_IMAGE } from './project-sandbox.js';

const execute = promisify(execFile);
const unavailable = () =>
  new ProjectError('project_unavailable', '仓库运输未完成，请核验远端状态后继续。');
const limit = 2 * 1024 * 1024;

async function removeContainer(name: string) {
  try {
    await execute('docker', ['rm', '-f', name], { timeout: 30_000, maxBuffer: 65_536 });
  } catch (error) {
    if (!(
      error &&
      typeof error === 'object' &&
      'stderr' in error &&
      String(error.stderr).includes('No such container')
    ))
      throw unavailable();
  }
}

// Only this trusted program receives credentials. Docker configuration, argv,
// image environment and mounted files never contain the private payload.
const receiver = `
const cp = require('node:child_process');
let size = 0; const chunks = [];
process.stdin.on('data', chunk => {
  size += chunk.length;
  if (size > 1048576) process.exit(125);
  chunks.push(chunk);
});
process.stdin.on('end', () => {
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!Array.isArray(input.args) || !input.args.every(x => typeof x === 'string' && !x.includes('\\0')))
      process.exit(125);
    const child = cp.spawn('/usr/bin/git', input.args, {
      cwd: process.cwd(), env: input.env, stdio: ['ignore', 'inherit', 'ignore']
    });
    child.on('error', () => process.exit(126));
    child.on('close', code => process.exit(Number.isInteger(code) ? code : 127));
  } catch { process.exit(125); }
});
`;

/** Isolated transport only. It never mounts an existing project working tree
 * or changes the network policy of ordinary project code execution. */
export class ContainerRepositoryGitRuntime implements RepositoryGitRuntime {
  private readonly controls = new Map<string, { dev: number; ino: number }>();
  private constructor(
    private readonly root: string,
    private readonly objects: string,
    private readonly objectIdentity: { dev: number; ino: number },
    private readonly image: string,
    private readonly maximumTimeoutMs: number
  ) {}

  static async create(input: {
    temporaryRoot: string;
    objectDirectory: string;
    image?: string;
    maximumTimeoutMs?: number;
  }) {
    const maximumTimeoutMs = input.maximumTimeoutMs ?? 180_000;
    if (!Number.isInteger(maximumTimeoutMs) || maximumTimeoutMs < 1 || maximumTimeoutMs > 600_000)
      throw unavailable();
    const root = await realpath(input.temporaryRoot);
    const objects = await realpath(input.objectDirectory);
    if (root !== input.temporaryRoot || objects !== input.objectDirectory) throw unavailable();
    const [rootStat, objectStat] = await Promise.all([lstat(root), lstat(objects)]);
    if (!rootStat.isDirectory() || !objectStat.isDirectory()) throw unavailable();
    return new ContainerRepositoryGitRuntime(
      root,
      objects,
      objectStat,
      input.image ?? DEFAULT_PROJECT_IMAGE,
      maximumTimeoutMs
    );
  }

  async temporaryDirectory() {
    const directory = await mkdtemp(join(this.root, 'repository-transport-'));
    this.controls.set(directory, await lstat(directory));
    return directory;
  }

  private async validate(input: RepositoryGitCommand) {
    input.signal.throwIfAborted();
    const expected = this.controls.get(input.cwd);
    if (
      !expected ||
      (await realpath(input.cwd)) !== input.cwd ||
      (await realpath(this.objects)) !== this.objects
    )
      throw unavailable();
    const [control, objects] = await Promise.all([lstat(input.cwd), lstat(this.objects)]);
    if (
      !control.isDirectory() ||
      !objects.isDirectory() ||
      control.dev !== expected.dev ||
      control.ino !== expected.ino ||
      objects.dev !== this.objectIdentity.dev ||
      objects.ino !== this.objectIdentity.ino
    )
      throw unavailable();
    if (
      !Number.isInteger(input.timeoutMs) ||
      input.timeoutMs <= 0 ||
      input.timeoutMs > this.maximumTimeoutMs
    )
      throw unavailable();
  }

  async run(
    input: RepositoryGitCommand,
    network: 'bridge' | 'none' = 'bridge'
  ): Promise<ProjectGitCommandResult> {
    if (network !== 'bridge' && network !== 'none') throw unavailable();
    await this.validate(input);
    const env: Record<string, string> = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/tmp',
      TMPDIR: '/tmp',
      LC_ALL: 'C',
      LANG: 'C'
    };
    const allowed = new Set([
      'XDG_CONFIG_HOME',
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_NOSYSTEM',
      'GIT_TERMINAL_PROMPT',
      'GCM_INTERACTIVE',
      'GIT_ATTR_NOSYSTEM',
      'GIT_NO_LAZY_FETCH',
      'GIT_NO_REPLACE_OBJECTS',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_OBJECT_DIRECTORY'
    ]);
    for (const key of allowed) {
      const value = input.env[key];
      if (value !== undefined) {
        if (value.includes('\0')) throw unavailable();
        env[key] = value;
      }
    }
    const alternate = env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    const output = env.GIT_OBJECT_DIRECTORY;
    if (
      (alternate && alternate !== JSON.stringify(this.objects)) ||
      (output && output !== this.objects)
    )
      throw unavailable();
    const payload = JSON.stringify({ args: input.args, env });
    if (Buffer.byteLength(payload) > 1024 * 1024) throw unavailable();
    const name = newEntityId();
    const marker = `.mount-${randomBytes(16).toString('hex')}`;
    const proof = randomBytes(32).toString('hex');
    const check = join(input.cwd, `${marker}.verified`);
    await writeFile(join(input.cwd, marker), proof, { mode: 0o600, flag: 'wx' });
    const args = [
      'create',
      '--rm',
      '--name',
      name,
      '--label',
      'keeco.repository.transport=true',
      '--pull',
      'never',
      '--init',
      '--interactive',
      '--network',
      network,
      '--read-only',
      '--log-driver',
      'none',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '64',
      '--memory',
      '512m',
      '--memory-swap',
      '512m',
      '--cpus',
      '1',
      '--user',
      `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=128m,mode=1777',
      '--mount',
      `type=bind,source=${input.cwd},target=${input.cwd}`,
      ...(alternate || output
        ? [
            '--mount',
            `type=bind,source=${this.objects},target=${this.objects}${output ? '' : ',readonly'}`
          ]
        : []),
      '--workdir',
      input.cwd,
      '--entrypoint',
      '/usr/bin/timeout',
      this.image,
      '--signal=KILL',
      `${Math.ceil(input.timeoutMs / 1000)}s`,
      '/usr/local/bin/node',
      '-e',
      receiver
    ];
    try {
      await execute('docker', args, { signal: input.signal, timeout: 30_000, maxBuffer: 65_536 });
      await execute('docker', ['cp', `${name}:${join(input.cwd, marker)}`, check], {
        signal: input.signal,
        timeout: 15_000,
        maxBuffer: 65_536
      });
      if ((await readFile(check, 'utf8')) !== proof) throw unavailable();
      await this.validate(input);
      return await new Promise<ProjectGitCommandResult>((resolve, reject) => {
        const child = spawn('docker', ['start', '--attach', '--interactive', name], {
          stdio: ['pipe', 'pipe', 'ignore']
        });
        let outputBytes = 0;
        const chunks: Buffer[] = [];
        let stopped = false;
        const stop = () => {
          stopped = true;
          child.kill('SIGKILL');
        };
        const timer = setTimeout(stop, input.timeoutMs + 5000);
        const finish = () => {
          clearTimeout(timer);
          input.signal.removeEventListener('abort', stop);
        };
        input.signal.addEventListener('abort', stop, { once: true });
        child.stdout.on('data', (chunk: Buffer) => {
          outputBytes += chunk.length;
          if (outputBytes > limit) stop();
          else chunks.push(chunk);
        });
        child.stdin.on('error', () => {});
        child.once('error', () => {
          finish();
          reject(unavailable());
        });
        child.once('close', (code) => {
          finish();
          if (
            stopped ||
            input.signal.aborted ||
            code === null ||
            [124, 125, 126, 127, 137].includes(code)
          )
            reject(unavailable());
          else resolve({ exitCode: code, text: Buffer.concat(chunks).toString('utf8') });
        });
        if (input.signal.aborted) stop();
        else child.stdin.end(payload);
      });
    } catch {
      // Docker and upstream process errors can include arguments. Return only a stable error.
      throw unavailable();
    } finally {
      try {
        await removeContainer(name);
      } finally {
        await rm(join(input.cwd, marker), { force: true });
        await rm(check, { force: true });
      }
    }
  }
}
