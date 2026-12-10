import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { EgressProxy } from '@keeco/agent-runtime';
import { openShellTunnel, type ShellNetworkOptions } from './project-shell-network.js';
import type { ProjectShellRequest } from '@keeco/plugins/project-files';

export const hasProjectShellSandbox = () =>
  process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');

/** Surface the platform gate as capability availability instead of silently dropping the tool family. */
export const projectShellSandboxAvailability = (id: string) =>
  id.startsWith('project.shell.') && !hasProjectShellSandbox()
    ? {
        registered: false as const,
        unavailableReason: '本平台暂不支持本机 shell 执行，请使用 project.process.run。'
      }
    : {};

export interface ShellExit {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
}

// Paths are Seatbelt parameters. Only this invocation's CONNECT proxy can
// be reached. Prevent detached descendants escaping the supervisor's group,
// including Darwin's spawn attributes which can start a different session.
const profile = `(version 1)
(deny default)
(allow file-read-metadata sysctl-read process-exec process-fork)
(allow signal (target same-sandbox))
(allow file-read*
  (literal "/") (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib")
  (subpath "/usr/share") (subpath "/System/Library")
  (subpath "/Library/Developer/CommandLineTools")
  (subpath "/Applications/Xcode.app/Contents/Developer/usr")
  (subpath "/private/etc/ssl") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/zero")
  (literal (param "NODE")) (literal (param "NPMBIN")) (subpath (param "NPM"))
  (subpath (param "ROOT")) (subpath (param "TMP")))
(allow file-write* (literal "/dev/null") (subpath (param "ROOT")) (subpath (param "TMP")))
(deny file-write* (literal (param "ROOT")))
(deny syscall-unix (syscall-number SYS_setsid) (syscall-number SYS_setpgid) (syscall-number SYS_posix_spawn))`;

// Match the project credential exclusions on case-insensitive volumes too.
// The repository's own metadata remains under the Git workbench. A new nested
// clone needs its own .git directory, objects, refs and origin configuration.
const reserved = [
  '[.]env([.][^/]*)?',
  '[.]npmrc',
  '[.]local',
  '[.]pypirc',
  '[.]netrc',
  '[.]ssh',
  '[.]aws',
  '[.]azure',
  '[.]svn',
  '[.]hg',
  '[.]gnupg',
  '[.]keeco[^/]*',
  '[.]codex',
  '[.]claude',
  '[.]zcode',
  '[.]git-credentials',
  'credentials([.][^/]*)?',
  'id_(rsa|ed25519)([.][^/]*)?',
  '[^/]*[.](pem|key|p12|pfx)'
]
  .join('|')
  .replace(/[a-z]/g, (char) => '[' + char + char.toUpperCase() + ']');

export async function runProjectShell(
  root: string,
  request: ProjectShellRequest,
  signal: AbortSignal,
  validate: () => Promise<void>,
  output: (stream: 'stdout' | 'stderr', chunk: Buffer) => void,
  network: ShellNetworkOptions = {},
  snapshot?: { owner: string; sourceFile: string; preload: string; argv: string[]; digest?: string }
): Promise<ShellExit> {
  if (!hasProjectShellSandbox()) throw Error('当前宿主没有可用的项目 shell 沙箱。');
  const cwd = await realpath(join(root, request.cwd ?? ''));
  if (cwd !== root && !cwd.startsWith(root + '/')) throw Error('工作目录超出当前项目。');
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'keeco-shell-')));
  const networkLifetime = new AbortController();
  let proxy: EgressProxy | undefined;
  try {
    if (request.httpsHosts?.length) {
      proxy = await EgressProxy.start(
        request.httpsHosts.map((host) => ({ host, port: 443, protocol: 'https' })),
        () => {},
        undefined,
        (host) => openShellTunnel(host, network, AbortSignal.any([signal, networkLifetime.signal]))
      );
    }
    const node = await realpath(process.execPath);
    const bin = dirname(node);
    const npm = join(dirname(bin), 'lib/node_modules/npm');
    const devBin = existsSync('/Library/Developer/CommandLineTools/usr/bin/git')
      ? '/Library/Developer/CommandLineTools/usr/bin'
      : '/Applications/Xcode.app/Contents/Developer/usr/bin';
    const env: NodeJS.ProcessEnv = {
      PATH: [...(basename(node) === 'node' ? [bin] : []), devBin, '/usr/bin', '/bin'].join(':'),
      HOME: scratch,
      TMPDIR: scratch,
      LANG: 'en_US.UTF-8',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_TEMPLATE_DIR: '',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_SSL_CAINFO: '/private/etc/ssl/cert.pem'
    };
    if (proxy) env.HTTPS_PROXY = env.https_proxy = 'http://127.0.0.1:' + proxy.port;
    const rules = [
      profile,
      ...(snapshot
        ? ['(allow file-read* (literal (param "SOURCE")) (literal (param "PRELOAD")))']
        : []),
      '(deny file-read-data file-write* (subpath (param "GIT")))',
      // A snapshot starts without any node_modules. Offline npm installs verified
      // packages there, including packages with names like @keeco/credentials.
      '(deny file-read-data file-write* (require-all (subpath (param "ROOT")) ' +
        (snapshot ? '(require-not (regex #"/node_modules/")) ' : '') +
        '(regex #"/(' +
        reserved +
        ')(/|$)")))',
      ...(proxy ? ['(allow network-outbound (remote ip "localhost:' + proxy.port + '"))'] : [])
    ].join('\n');
    const args = [
      '-D',
      'ROOT=' + root,
      '-D',
      'TMP=' + scratch,
      '-D',
      'NODE=' + node,
      '-D',
      'NPM=' + npm,
      '-D',
      'NPMBIN=' + join(bin, 'npm'),
      '-D',
      'GIT=' + join(root, '.git'),
      '-p',
      rules,
      ...(snapshot ? snapshot.argv : ['/bin/sh', '-c', request.script])
    ];
    if (snapshot) {
      args.unshift('-D', 'SOURCE=' + snapshot.sourceFile, '-D', 'PRELOAD=' + snapshot.preload);
      Object.assign(env, {
        NODE_OPTIONS: '--require=' + JSON.stringify(snapshot.preload),
        KEECO_SNAPSHOT_INPUT: snapshot.sourceFile,
        KEECO_SNAPSHOT_ROOT: root,
        KEECO_SNAPSHOT_NPM: join(bin, 'npm'),
        KEECO_EXPECTED_SOURCE_DIGEST: snapshot.digest
      });
    }
    await validate();
    signal.throwIfAborted();
    return await superviseSandbox(
      '/usr/bin/sandbox-exec',
      args,
      env,
      cwd,
      request.timeoutMs ?? 120_000,
      signal,
      output,
      snapshot ? [snapshot.owner, scratch] : [scratch]
    );
  } finally {
    networkLifetime.abort();
    await proxy?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

/** IPC lifetime belongs to the host; loss of that lifetime also stops descendants. */
export function superviseSandbox(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
  output: (stream: 'stdout' | 'stderr', data: Buffer) => void,
  cleanup: string[]
) {
  return new Promise<ShellExit>((resolve, reject) => {
    const worker = fork(
      new URL('./project-shell-worker.js', import.meta.url),
      ['--project-shell-worker'],
      {
        cwd,
        env: {},
        execArgv: [],
        stdio: ['ignore', 'pipe', 'pipe', 'ipc']
      }
    );
    let result: ShellExit | undefined;
    const abort = () => {
      if (worker.connected) worker.send({ stop: true }, () => {});
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.stdout!.on('data', (chunk) => output('stdout', chunk));
    worker.stderr!.on('data', (chunk) => output('stderr', chunk));
    worker.once('message', (message) => {
      result = message as ShellExit;
    });
    worker.once('error', reject);
    worker.once('close', () => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else if (result) resolve(result);
      else reject(Error('项目 shell 宿主已断开，请核验项目文件。'));
    });
    worker.send({ executable, args, env, cwd, timeoutMs, cleanup }, (error) => {
      if (error) abort();
    });
    if (signal.aborted) abort();
  });
}
