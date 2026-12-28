import type {
  ExecutionGrant,
  ExecutionLimits,
  SessionScope,
  Toolchain
} from '../modules/execution.js';

// Credentials and tool state of the user, wherever they appear inside a scope.
const protectedNames = Object.freeze([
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
]);

const toolchainKinds = new Set([
  'developer',
  'homebrew',
  'local',
  'rustup',
  'go',
  'python',
  'pyenv',
  'uv',
  'java',
  'bun',
  'deno'
]);

/** Lexical normalization for an absolute POSIX path. Symlink resolution (realpath)
 * remains the responsibility of the host layer before invoking executionPolicy.decide.
 * Relative inputs are refused up front by exposesHome. */
function normalizeAbsolutePosixPath(value: string): string {
  const segments: string[] = [];
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return '/' + segments.join('/');
}

const within = (path: string, directory: string) => {
  const normalizedPath = normalizeAbsolutePosixPath(path);
  const normalizedDirectory = normalizeAbsolutePosixPath(directory);
  return (
    normalizedPath === normalizedDirectory ||
    normalizedPath.startsWith(normalizedDirectory === '/' ? '/' : normalizedDirectory + '/')
  );
};
/** A directory that holds the home or the whole file system is never a grant. */
const exposesHome = (directory: string, home: string) =>
  !directory.startsWith('/') || !home.startsWith('/') || within(home, directory);

const limits = (memoryBytes: number): ExecutionLimits => ({
  processes: 256,
  memoryBytes: Math.min(8 * 2 ** 30, Math.max(2 ** 30, Math.floor(memoryBytes / 2))),
  niceness: 10
});

export interface ExecutionFacts {
  scope: Pick<SessionScope, 'kind' | 'root' | 'directories'>;
  /** Hosts the call asks to reach, already confirmed through its approval. */
  httpsHosts?: readonly string[] | undefined;
  /** The scope the previous grant of this run was issued for, and the scope of this call. */
  continuity?: { previous: string | undefined; current: string };
  /** Toolchains the host found installed. */
  toolchains: readonly Toolchain[];
  host: { home: string; memoryBytes: number };
}
export type ExecutionVerdict =
  { kind: 'grant'; grant: ExecutionGrant } | { kind: 'refuse'; reason: string };

/** Only host-resolved facts enter this policy. Executors receive its grant and decide nothing. */
export const executionPolicy = Object.freeze({
  /** A call that asks for network access is confirmed each time. */
  confirmsNetwork(requested: unknown): boolean {
    return Array.isArray(requested) && requested.length > 0;
  },
  decide(facts: ExecutionFacts): ExecutionVerdict {
    const { continuity, scope, host } = facts;
    // The model wrote this command for the scope its earlier commands in this run used.
    if (continuity?.previous !== undefined && continuity.previous !== continuity.current)
      return {
        kind: 'refuse',
        reason: '本会话的工作范围已变化，命令尚未执行。请按当前范围确认后重新发起命令。'
      };
    if (
      exposesHome(scope.root, host.home) ||
      scope.directories.some((directory) => exposesHome(directory.path, host.home))
    )
      return { kind: 'refuse', reason: '授权目录包含整个用户目录，命令尚未执行。' };
    return {
      kind: 'grant',
      grant: {
        root: scope.root,
        directories: scope.directories.map(({ path, access }) => ({ path, access })),
        toolchains: facts.toolchains.filter(
          (toolchain) =>
            toolchainKinds.has(toolchain.kind) &&
            !toolchain.directories.some((directory) => exposesHome(directory, host.home))
        ),
        protectedNames,
        // A project or selected folder keeps its repository to the Git operations of its
        // owner. The working directory of a session has no such owner.
        repositoryMetadata: scope.kind === 'session-workspace' ? 'writable' : 'protected',
        httpsHosts: [...(facts.httpsHosts ?? [])],
        limits: limits(host.memoryBytes)
      }
    };
  },
  /** Work the host runs on a copy of the sources, for no caller-chosen scope. */
  isolated(root: string, memoryBytes: number): ExecutionGrant {
    return {
      root,
      directories: [],
      toolchains: [],
      protectedNames,
      repositoryMetadata: 'protected',
      httpsHosts: [],
      limits: limits(memoryBytes)
    };
  }
});
