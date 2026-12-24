import { fork } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { EgressProxy, probePlatformIsolation } from '@keeco/agent-runtime';
import { openShellTunnel, type ShellNetworkOptions } from './shell-network.js';
import { bridgeProxy, bubblewrapArguments, hasBubblewrap } from './shell-sandbox-linux.js';
import type {
  ExecutionGrant,
  ExecutionLimits,
  ShellRequest
} from '@keeco/plugins/composition/libraries/workspace/shell';

// Seatbelt on macOS, bubblewrap on Linux; no other host runs commands.
const linux = process.platform === 'linux';
export const hasShellSandbox = () =>
  linux ? hasBubblewrap() : probePlatformIsolation().osIsolation;

/** Surface the platform gate as capability availability instead of silently dropping the tool family. */
export const shellSandboxAvailability = (id: string) =>
  id.startsWith('shell.') && !hasShellSandbox()
    ? {
        registered: false as const,
        unavailableReason: '本平台暂不支持本机 shell 执行，请使用 project.process.run。'
      }
    : {};

export interface ShellExit {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** The grant limit the run exceeded; the supervisor stopped it there. */
  exceeded?: 'memory';
}

// Runs inside the sandbox. Signals reach only processes of the same sandbox instance, so its
// final `kill -9 -1` ends every descendant, also one started in a new session. A script that
// kills this launcher first and then leaves the process group can outlive the run, still
// confined by the sandbox; the network proxy and scratch directory end with the run.
export const sandboxLauncher = `trap 'kill -9 -1' TERM
[ -n "$KEECO_PROCESS_LIMIT" ] && { ulimit -u "$KEECO_PROCESS_LIMIT" 2>/dev/null || :; }
unset KEECO_PROCESS_LIMIT
"$@" 3>&- &
wait $!
echo $? >&3
kill -9 -1`;

// Paths are Seatbelt parameters. Only this invocation's CONNECT proxy can be reached.
const profile = `(version 1)
(deny default)
(allow file-read-metadata sysctl-read process-exec process-fork)
(allow signal (target same-sandbox))
(allow file-read*
  (literal "/") (subpath "/bin") (subpath "/sbin") (subpath "/usr/bin") (subpath "/usr/sbin")
  (subpath "/usr/lib") (subpath "/usr/libexec") (subpath "/usr/share") (subpath "/System/Library")
  (subpath "/Library/Apple/usr") (subpath "/private/var/db/timezone")
  (subpath "/private/etc/ssl") (literal "/private/etc/hosts") (literal "/private/etc/passwd")
  (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal "/dev/zero")
  (literal "/dev/tty") (literal "/dev/dtracehelper")
  (literal (param "NODE")) (literal (param "NPMBIN")) (subpath (param "NPM"))
  (subpath (param "ROOT")) (subpath (param "TMP")))
(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper") (subpath (param "ROOT")) (subpath (param "TMP")))
(deny file-write* (literal (param "ROOT")))`;

// Match the protected names on case-insensitive volumes too. Names are matched below each
// readable directory only: the directory itself may sit under one of them.
const anyCase = (names: readonly string[]) =>
  names.join('|').replace(/[a-z]/g, (char) => '[' + char + char.toUpperCase() + ']');
// A quote would end the profile string; any character in its place only denies more.
const literal = (path: string) =>
  path.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').replace(/["\n]/g, '.');

export async function runShell(
  grant: ExecutionGrant,
  request: ShellRequest,
  signal: AbortSignal,
  validate: () => Promise<void>,
  output: (stream: 'stdout' | 'stderr', chunk: Buffer) => void,
  network: ShellNetworkOptions = {},
  snapshot?: {
    owner: string;
    sourceFile: string;
    argv: string[];
    digest?: string;
  }
): Promise<ShellExit> {
  if (!hasShellSandbox()) throw Error('当前宿主没有可用的 shell 沙箱。');
  const { root } = grant;
  const cwd = await realpath(join(root, request.cwd ?? ''));
  if (cwd !== root && !cwd.startsWith(root + '/')) throw Error('工作目录超出当前范围。');
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'keeco-shell-')));
  const networkLifetime = new AbortController();
  let proxy: EgressProxy | undefined;
  try {
    if (grant.httpsHosts.length) {
      proxy = await EgressProxy.start(
        grant.httpsHosts.map((host) => ({ host, port: 443, protocol: 'https' })),
        () => {},
        undefined,
        (host) => openShellTunnel(host, network, AbortSignal.any([signal, networkLifetime.signal]))
      );
    }
    const node = await realpath(process.execPath);
    const bin = dirname(node);
    const npm = join(dirname(bin), 'lib/node_modules/npm');
    const env: NodeJS.ProcessEnv = {
      ...Object.assign({}, ...grant.toolchains.map((toolchain) => toolchain.env)),
      PATH: [
        ...(basename(node) === 'node' ? [bin] : []),
        ...grant.toolchains.flatMap((toolchain) => toolchain.bin),
        '/usr/bin',
        '/bin',
        '/usr/sbin',
        '/sbin'
      ].join(':'),
      HOME: scratch,
      TMPDIR: scratch,
      LANG: 'en_US.UTF-8',
      xcrun_db: join(scratch, 'xcrun_db'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_TEMPLATE_DIR: '',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/dev/null'
    };
    if (linux) {
      const owner = await realpath(await mkdtemp(join(tmpdir(), 'keeco-shell-owner-')));
      const bridge = proxy ? await bridgeProxy(owner, proxy.port) : undefined;
      try {
        const sandbox = await bubblewrapArguments({
          grant,
          scratch,
          owner,
          node,
          cwd,
          argv: snapshot ? snapshot.argv : ['/bin/sh', '-c', request.script],
          proxyPort: proxy?.port,
          env
        });
        await validate();
        signal.throwIfAborted();
        return await superviseSandbox(
          '/usr/bin/bwrap',
          sandbox.args,
          sandbox.env,
          cwd,
          request.timeoutMs ?? 120_000,
          signal,
          output,
          [scratch],
          grant.limits
        );
      } finally {
        await new Promise((done) => (bridge ? bridge.close(done) : done(undefined)));
        await rm(owner, { recursive: true, force: true });
      }
    }
    env.GIT_SSL_CAINFO = '/private/etc/ssl/cert.pem';
    if (proxy) env.HTTPS_PROXY = env.https_proxy = 'http://127.0.0.1:' + proxy.port;
    const parameters: string[] = [];
    const parameter = (path: string, filter = 'subpath') => {
      const name = 'P' + parameters.length / 2;
      parameters.push('-D', name + '=' + path);
      return '(' + filter + ' (param "' + name + '"))';
    };
    const readable = grant.directories.map((directory) => directory.path);
    const toolchains = grant.toolchains.flatMap((toolchain) => toolchain.directories);
    const writable = grant.directories
      .filter((directory) => directory.access === 'write')
      .map((directory) => directory.path);
    const rules = [
      profile,
      ...(readable.length + toolchains.length
        ? [
            '(allow file-read* ' +
              [...readable, ...toolchains].map((path) => parameter(path)).join(' ') +
              ')'
          ]
        : []),
      ...(writable.length
        ? [
            '(allow file-write* ' + writable.map((path) => parameter(path)).join(' ') + ')',
            '(deny file-write* ' +
              writable.map((path) => parameter(path, 'literal')).join(' ') +
              ')'
          ]
        : []),
      ...(snapshot ? ['(allow file-read* (literal (param "SOURCE")))'] : []),
      ...(grant.repositoryMetadata === 'protected'
        ? ['(deny file-read-data file-write* (subpath (param "GIT")))']
        : []),
      // A snapshot starts without any node_modules. Offline npm installs verified
      // packages there, including packages with names like @keeco/credentials.
      '(deny file-read-data file-write* (require-all ' +
        (snapshot ? '(require-not (regex #"/node_modules/")) ' : '') +
        '(regex #"^(' +
        [root, ...readable, ...toolchains].map(literal).join('|') +
        ')/(.*/)?(' +
        anyCase(grant.protectedNames) +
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
      ...parameters,
      '-p',
      rules,
      '/bin/bash',
      '-c',
      sandboxLauncher,
      'keeco-launcher',
      ...(snapshot ? snapshot.argv : ['/bin/sh', '-c', request.script])
    ];
    if (snapshot) {
      args.unshift('-D', 'SOURCE=' + snapshot.sourceFile);
      Object.assign(env, {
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
      snapshot ? [snapshot.owner, scratch] : [scratch],
      grant.limits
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
  cleanup: string[],
  limits: ExecutionLimits
) {
  return new Promise<ShellExit>((resolve, reject) => {
    const worker = fork(new URL('./shell-worker.js', import.meta.url), ['--shell-worker'], {
      cwd,
      env: {},
      execArgv: [],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });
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
      else reject(Error('命令的宿主已断开，请核验目录中的文件。'));
    });
    worker.send({ executable, args, env, cwd, timeoutMs, cleanup, limits }, (error) => {
      if (error) abort();
    });
    if (signal.aborted) abort();
  });
}
