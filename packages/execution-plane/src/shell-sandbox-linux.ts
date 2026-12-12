import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, opendir, realpath, stat, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server } from 'node:net';
import { dirname, join, relative } from 'node:path';
import type { ExecutionGrant } from '@keeco/plugins/shell';

let usable: boolean | undefined;
/** Presence of bwrap alone does not prove usable user namespaces; run it once. */
export function hasBubblewrap() {
  usable ??=
    existsSync('/usr/bin/bwrap') &&
    spawnSync(
      '/usr/bin/bwrap',
      ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--', '/bin/true'],
      { env: {}, timeout: 2500 }
    ).status === 0;
  return usable;
}

// Inside the sandbox every process lives in its own PID namespace; it ends with bwrap.
export const linuxLauncher = `[ -n "$KEECO_PROCESS_LIMIT" ] && { ulimit -u "$KEECO_PROCESS_LIMIT" 2>/dev/null || [ -n "\${BASH_VERSION:-}" ] || ulimit -p "$KEECO_PROCESS_LIMIT" 2>/dev/null || :; }
unset KEECO_PROCESS_LIMIT
exec "$@"`;

// The sandbox has its own loopback only. This forwarder carries the proxy port to a socket
// bound in from the host, which reaches the per-run proxy and nothing else.
const forwarder = `const net = require('node:net');
net.createServer((socket) => {
  const upstream = net.createConnection(process.env.KEECO_PROXY_SOCKET);
  socket.pipe(upstream).pipe(socket);
  socket.on('error', () => upstream.destroy());
  upstream.on('error', () => socket.destroy());
}).listen(3128, '127.0.0.1', () => require('node:fs').writeFileSync(process.env.KEECO_PROXY_READY, ''));`;

interface BoundDirectory {
  mount: string;
  canonical: string;
}

interface ProtectedBind {
  path: string;
  directory: boolean;
}

const isWithin = (target: string, base: string) => target.startsWith(base + '/');
const isSameOrWithin = (target: string, base: string) => target === base || isWithin(target, base);

/**
 * Resolves a protected entry to a concrete bind-mount target inside the sandbox.
 * bwrap cannot bind-mount onto a symlink directly, while dangling or out-of-sandbox
 * symlinks are already unreachable; symlinks pointing strictly inside a bound directory
 * mask their resolved target instead without locking out cwd.
 */
async function resolveProtectedTarget(
  candidate: string,
  kind: 'file' | 'directory' | 'symlink',
  boundDirectories: readonly BoundDirectory[],
  canonicalCwd: string
): Promise<ProtectedBind | undefined> {
  if (kind !== 'symlink') return { path: candidate, directory: kind === 'directory' };
  let target: string;
  let info;
  try {
    target = await realpath(candidate);
    info = await stat(target);
  } catch {
    return undefined;
  }
  const bound = boundDirectories.find((directory) => isWithin(target, directory.canonical));
  if (!bound) return undefined;
  if (info.isDirectory() && isSameOrWithin(canonicalCwd, target)) return undefined;
  return {
    path: join(bound.mount, relative(bound.canonical, target)),
    directory: info.isDirectory()
  };
}

/** Existing entries below a directory whose name is protected. bwrap has no name rules, so
 * each is covered by an inaccessible placeholder. Entries created during the run are the
 * run's own. */
async function protectedEntries(
  directory: string,
  pattern: RegExp,
  skip: string,
  boundDirectories: readonly BoundDirectory[],
  canonicalCwd: string
) {
  const found: ProtectedBind[] = [];
  const walk = async (path: string): Promise<void> => {
    let entries;
    try {
      entries = await opendir(path);
    } catch {
      return;
    }
    for await (const entry of entries) {
      const child = join(path, entry.name);
      if (child === skip) continue;
      if (pattern.test(entry.name)) {
        const kind = entry.isSymbolicLink()
          ? 'symlink'
          : entry.isDirectory()
            ? 'directory'
            : 'file';
        const resolved = await resolveProtectedTarget(child, kind, boundDirectories, canonicalCwd);
        if (resolved) found.push(resolved);
      } else if (entry.isDirectory()) {
        await walk(child);
      }
    }
  };
  await walk(directory);
  return found;
}

export async function bubblewrapArguments(input: {
  grant: ExecutionGrant;
  scratch: string;
  owner: string;
  node: string;
  cwd: string;
  argv: string[];
  proxyPort: number | undefined;
  env: NodeJS.ProcessEnv;
}) {
  const { grant, scratch, owner, node } = input;
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL'];
  for (const path of ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64'])
    args.push('--ro-bind-try', path, path);
  for (const path of [
    '/etc/ssl',
    '/etc/ca-certificates',
    '/etc/pki',
    '/etc/alternatives',
    '/etc/ld.so.cache',
    '/etc/ld.so.conf',
    '/etc/ld.so.conf.d',
    '/etc/localtime',
    '/etc/passwd',
    '/etc/group',
    '/etc/hosts',
    '/etc/nsswitch.conf'
  ])
    args.push('--ro-bind-try', path, path);
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');
  args.push('--ro-bind', dirname(dirname(node)), dirname(dirname(node)));
  for (const toolchain of grant.toolchains)
    for (const path of toolchain.directories) args.push('--ro-bind', path, path);
  args.push('--bind', grant.root, grant.root);
  for (const directory of grant.directories)
    args.push(
      directory.access === 'write' ? '--bind' : '--ro-bind',
      directory.path,
      directory.path
    );
  args.push('--bind', scratch, scratch);
  const denied = join(owner, 'denied');
  await mkdir(join(denied, 'directory'), { recursive: true });
  await writeFile(join(denied, 'file'), '');
  await chmod(join(denied, 'file'), 0);
  await chmod(join(denied, 'directory'), 0);
  const pattern = new RegExp('^(' + grant.protectedNames.join('|') + ')$', 'i');
  const git = join(grant.root, '.git');
  const boundDirectories = await Promise.all(
    [grant.root, ...grant.directories.map((d) => d.path)].map(async (mount) => ({
      mount,
      canonical: await realpath(mount).catch(() => mount)
    }))
  );
  const canonicalCwd = await realpath(input.cwd).catch(() => input.cwd);
  const binds: ProtectedBind[] = [];
  for (const directory of boundDirectories)
    binds.push(
      ...(await protectedEntries(directory.mount, pattern, git, boundDirectories, canonicalCwd))
    );
  if (grant.repositoryMetadata === 'protected') {
    const gitStat = await lstat(git).catch(() => undefined);
    if (gitStat) {
      const kind = gitStat.isSymbolicLink()
        ? 'symlink'
        : gitStat.isDirectory()
          ? 'directory'
          : 'file';
      const resolved = await resolveProtectedTarget(git, kind, boundDirectories, canonicalCwd);
      if (resolved) binds.push(resolved);
    }
  }
  binds.sort((a, b) => a.path.length - b.path.length);
  const masked = new Set<string>();
  const maskedDirectories: string[] = [];
  for (const entry of binds) {
    if (
      masked.has(entry.path) ||
      maskedDirectories.some((directory) => isWithin(entry.path, directory))
    )
      continue;
    masked.add(entry.path);
    if (entry.directory) maskedDirectories.push(entry.path);
    args.push('--ro-bind', join(denied, entry.directory ? 'directory' : 'file'), entry.path);
  }
  const env = { ...input.env };
  let argv = input.argv;
  if (input.proxyPort !== undefined) {
    const socket = join(owner, 'proxy.sock');
    args.push('--ro-bind', owner, owner);
    Object.assign(env, {
      HTTPS_PROXY: 'http://127.0.0.1:3128',
      https_proxy: 'http://127.0.0.1:3128',
      KEECO_PROXY_SOCKET: socket,
      KEECO_PROXY_READY: join(scratch, '.proxy-ready'),
      KEECO_PROXY_FORWARDER: forwarder
    });
    argv = [
      '/bin/sh',
      '-c',
      'node -e "$KEECO_PROXY_FORWARDER" & i=0; while [ ! -e "$KEECO_PROXY_READY" ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i + 1)); done; unset KEECO_PROXY_FORWARDER KEECO_PROXY_READY KEECO_PROXY_SOCKET; exec "$@"',
      'keeco-proxy',
      ...argv
    ];
  }
  args.push('--chdir', input.cwd, '--', '/bin/sh', '-c', linuxLauncher, 'keeco-launcher', ...argv);
  return { args, env };
}

/** Carries connections from the socket bound into the sandbox to the per-run proxy. */
export function bridgeProxy(owner: string, port: number): Promise<Server> {
  const server = createServer((socket) => {
    const upstream = createConnection(port, '127.0.0.1');
    socket.pipe(upstream).pipe(socket);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(join(owner, 'proxy.sock'), () => resolve(server));
  });
}
