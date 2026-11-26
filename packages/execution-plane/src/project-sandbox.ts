import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { newEntityId } from '@keeco/ids';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const exec = promisify(execFile);
export const DEFAULT_PROJECT_IMAGE = 'keeco-project-runtime:local';
export class ProjectSandboxError extends Error {
  constructor(cause: unknown) {
    super(
      'project_sandbox_unavailable: 请检查 Docker、项目运行时镜像和工作区目录共享；未执行宿主机命令。',
      { cause }
    );
  }
}
export const projectWorkspaceLabel = (directory: string) =>
  `keeco.project.workspace=${createHash('sha256').update(directory).digest('hex')}`;

export interface ProjectSandboxCommandInput {
  cwd: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ProjectSandboxExecution {
  argv: string[];
  abort(): Promise<void>;
}

/** Callers within a workspace phase must invoke prepare() sequentially. */
export interface ProjectSandboxSession {
  prepare(input: ProjectSandboxCommandInput): Promise<ProjectSandboxExecution>;
  dispose(): Promise<void>;
}

export type ProjectSandboxExec = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number; signal?: AbortSignal }
) => Promise<{ stdout: string; stderr: string }>;

const defaultSandboxExec: ProjectSandboxExec = (file, args, options) =>
  exec(file, args, options).then(({ stdout, stderr }) => ({
    stdout: String(stdout),
    stderr: String(stderr)
  }));

function definedEnvFlags(env: NodeJS.ProcessEnv): string[] {
  const flags: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) flags.push('--env', `${key}=${value}`);
  }
  return flags;
}

function baseContainerArgs(input: {
  name: string;
  directory: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}): string[] {
  return [
    'create',
    '--name',
    input.name,
    '--label',
    projectWorkspaceLabel(input.directory),
    '--pull',
    'never',
    '--init',
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '256',
    '--memory',
    '1g',
    '--memory-swap',
    '1g',
    '--cpus',
    '2',
    '--user',
    `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=256m,mode=1777',
    '--mount',
    `type=bind,source=${input.directory},target=/workspace`,
    '--workdir',
    input.cwd,
    '--entrypoint',
    '/usr/bin/timeout',
    ...definedEnvFlags(input.env)
  ];
}

const isMissingContainerError = (error: unknown) =>
  Boolean(
    error &&
    typeof error === 'object' &&
    'stderr' in error &&
    String(error.stderr).includes('No such container')
  );

/** Caller holds the project advisory lock. Recover containers left by a crashed owner. */
export async function cleanupProjectSandboxes(directory: string): Promise<void> {
  try {
    const { stdout } = await exec(
      'docker',
      ['ps', '-aq', '--filter', `label=${projectWorkspaceLabel(directory)}`],
      { timeout: 15_000 }
    );
    const ids = stdout.trim().split(/\s+/u).filter(Boolean);
    if (ids.length) await exec('docker', ['rm', '-f', ...ids], { timeout: 30_000 });
  } catch (error) {
    throw new ProjectSandboxError(error);
  }
}

/** Only the project tree is mounted. There is deliberately no host-process fallback. */
export async function createProjectSandbox(input: {
  directory: string;
  cwd: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  image: string;
  timeoutMs: number;
}): Promise<{ argv: string[]; dispose(): Promise<void> }> {
  const name = newEntityId();
  const verification = await mkdtemp(path.join(tmpdir(), 'keeco-mount-'));
  const marker = `.keeco-mount-${randomBytes(16).toString('hex')}`;
  const token = randomBytes(32).toString('hex');
  await writeFile(path.join(input.directory, marker), token, { flag: 'wx', mode: 0o644 });
  // create before start: cancellation can always remove a known container,
  // including when its command daemonizes or ignores termination signals.
  const args = baseContainerArgs({
    name,
    directory: input.directory,
    cwd: input.cwd,
    env: input.env
  });
  // The container enforces its lifetime even if the API process disappears.
  args.push(input.image, '--signal=KILL', `${Math.ceil(input.timeoutMs / 1000)}s`, ...input.argv);
  try {
    await exec('docker', args, { timeout: 30_000, maxBuffer: 65_536 });
    // A remote daemon may see a different directory with the same path.
    await exec(
      'docker',
      ['cp', `${name}:/workspace/${marker}`, path.join(verification, 'marker')],
      { timeout: 15_000 }
    );
    if ((await readFile(path.join(verification, 'marker'), 'utf8')) !== token)
      throw new Error('project_workspace_mount_mismatch');
  } catch (error) {
    await exec('docker', ['rm', '-f', name], { timeout: 15_000 }).catch(() => undefined);
    throw new ProjectSandboxError(error);
  } finally {
    await rm(path.join(input.directory, marker), { force: true });
    await rm(verification, { recursive: true, force: true });
  }
  let removal: Promise<void> | undefined;
  return {
    argv: ['docker', 'start', '--attach', name],
    dispose() {
      // Await removal before allowing sync-back or the next project command.
      return (removal ??= exec('docker', ['rm', '-f', name], {
        timeout: 30_000,
        maxBuffer: 65_536
      }).then(
        () => undefined,
        (error) => {
          if (isMissingContainerError(error)) return undefined;
          removal = undefined;
          throw new ProjectSandboxError(error);
        }
      ));
    }
  };
}

/** Reuses one mount-verified container across sequential commands inside a phase. */
export function createProjectSandboxSession(options: {
  directory: string;
  image: string;
  lifetimeSeconds?: number;
  execFile?: ProjectSandboxExec;
}): ProjectSandboxSession {
  const lifetimeSeconds = options.lifetimeSeconds ?? 900;
  const runExec = options.execFile ?? defaultSandboxExec;
  interface ContainerSlot {
    name: string;
    state: {
      disposing: boolean;
      retired: boolean;
      removed: boolean;
      removal: Promise<void> | undefined;
    };
    ready: Promise<void>;
    remove(): Promise<void>;
  }
  let slot: ContainerSlot | null = null;

  const startContainer = (signal?: AbortSignal): ContainerSlot => {
    const name = newEntityId();
    const state = {
      disposing: false,
      retired: false,
      removed: false,
      removal: undefined as Promise<void> | undefined
    };
    let containerCreated = false;
    const clearSlot = () => {
      if (slot?.name === name) slot = null;
    };
    const remove = () => {
      if (state.removed) return Promise.resolve();
      if (state.removal) return state.removal;
      if (!containerCreated) {
        state.removed = true;
        clearSlot();
        return Promise.resolve();
      }
      const pending = runExec('docker', ['rm', '-f', name], {
        timeout: 30_000,
        maxBuffer: 65_536
      }).then(
        () => {
          state.removed = true;
          clearSlot();
        },
        (error) => {
          if (isMissingContainerError(error)) {
            state.removed = true;
            clearSlot();
            return;
          }
          state.removal = undefined;
          throw new ProjectSandboxError(error);
        }
      );
      state.removal = pending;
      return pending;
    };
    const ready = (async () => {
      const verification = await mkdtemp(path.join(tmpdir(), 'keeco-mount-'));
      const marker = `.keeco-mount-${randomBytes(16).toString('hex')}`;
      const token = randomBytes(32).toString('hex');
      const args = [
        ...baseContainerArgs({
          name,
          directory: options.directory,
          cwd: '/workspace',
          env: {}
        }),
        options.image,
        '--signal=KILL',
        `${lifetimeSeconds}s`,
        '/bin/sleep',
        `${lifetimeSeconds}`
      ];
      const checkCancellation = () => {
        if (state.disposing) throw new ProjectSandboxError(new Error('project_sandbox_disposed'));
        signal?.throwIfAborted();
      };
      try {
        checkCancellation();
        await writeFile(path.join(options.directory, marker), token, { flag: 'wx', mode: 0o644 });
        checkCancellation();
        containerCreated = true;
        // Omit signal so docker create settles on the daemon before rm -f <name> can run.
        await runExec('docker', args, {
          timeout: 30_000,
          maxBuffer: 65_536
        });
        checkCancellation();
        await runExec(
          'docker',
          ['cp', `${name}:/workspace/${marker}`, path.join(verification, 'marker')],
          { timeout: 15_000, ...(signal ? { signal } : {}) }
        );
        if ((await readFile(path.join(verification, 'marker'), 'utf8')) !== token)
          throw new Error('project_workspace_mount_mismatch');
        checkCancellation();
        await runExec('docker', ['start', name], {
          timeout: 30_000,
          maxBuffer: 65_536,
          ...(signal ? { signal } : {})
        });
      } catch (error) {
        state.retired = true;
        await remove();
        if (!state.disposing && signal?.aborted) signal.throwIfAborted();
        throw error instanceof ProjectSandboxError ? error : new ProjectSandboxError(error);
      } finally {
        await rm(path.join(options.directory, marker), { force: true });
        await rm(verification, { recursive: true, force: true });
      }
    })();
    return { name, state, ready, remove };
  };

  return {
    async prepare(input: ProjectSandboxCommandInput): Promise<ProjectSandboxExecution> {
      input.signal?.throwIfAborted();
      if (
        slot &&
        (slot.state.disposing || slot.state.retired || slot.state.removed || slot.state.removal)
      ) {
        await slot.ready.catch(() => undefined);
        await slot.remove();
      }
      const instance = (slot ??= startContainer(input.signal));
      await instance.ready;
      if (input.signal?.aborted) {
        instance.state.retired = true;
        await instance.remove();
        input.signal.throwIfAborted();
      }
      if (
        instance.state.disposing ||
        instance.state.retired ||
        instance.state.removed ||
        instance.state.removal ||
        slot !== instance
      )
        throw new ProjectSandboxError(new Error('project_sandbox_disposed'));
      return {
        argv: [
          'docker',
          'exec',
          '--workdir',
          input.cwd,
          ...definedEnvFlags(input.env),
          instance.name,
          '/usr/bin/timeout',
          '--signal=KILL',
          `${Math.ceil(input.timeoutMs / 1000) + 5}s`,
          ...input.argv
        ],
        abort: () => {
          instance.state.retired = true;
          return instance.remove();
        }
      };
    },
    /** Removes the current holder container; a later prepare() starts a fresh one. */
    async dispose() {
      if (!slot) return;
      const current = slot;
      current.state.disposing = true;
      await current.ready.catch(() => undefined);
      await current.remove();
    }
  };
}
