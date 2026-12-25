import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { basename, dirname, join } from 'node:path';

/**
 * Shared isolation policy for IsolatedProcessTarget (fd3 tools) and the
 * long-lived IsolatedStdioHost. One Seatbelt generator so the two hosts cannot
 * drift. Same-user children, worker threads, Cordis Context and an isolation
 * string are not security boundaries.
 *
 * Untrusted containment on macOS is the Seatbelt profile itself: allow-listed
 * reads (not a residual blacklist on `/`), writes only to approved roots,
 * network denied except explicit proxy/internal loopback ports, no process-fork,
 * and process-exec only for the binary sandbox-exec
 * must launch. Process-group cleanup is confirmation that the owned pid is
 * gone, not a substitute for those OS rules.
 */

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

// Match control paths even on case-insensitive project volumes.
const projectControlPattern = [
  '.git',
  '.zcode',
  '.codebuddy',
  '.claude',
  '.keeco',
  '.opencode',
  '.ssh',
  '.aws',
  '.npmrc',
  '.netrc',
  '.mcp.json',
  '.zcode.json',
  'codebuddy.json'
]
  .map((name) =>
    [...name]
      .map((char) =>
        char === '.' ? '[.]' : /[a-z]/.test(char) ? `[${char}${char.toUpperCase()}]` : char
      )
      .join('')
  )
  .concat('[.][eE][nN][vV]([.][^/]*)?')
  .join('|');

export const DEFAULT_DENY_READ: readonly string[] = [
  '/var/run/docker.sock',
  '/var/run/containerd/containerd.sock',
  '/tmp/.sPGSQL*',
  '/private/tmp/.sPGSQL*'
];

export const TOOL_PROFILE_ID = 'macos-seatbelt-tool-v1';
export const STDIO_PROFILE_ID = 'macos-seatbelt-stdio-v1';
export const TOOL_PROFILE_VERSION = '1';
export const STDIO_PROFILE_VERSION = '1';

/** An OS adapter whose containment this host has verified; `none` refuses untrusted code. */
export type VerifiedIsolationAdapter = Exclude<PlatformIsolationCapabilities['adapter'], 'none'>;

/**
 * The stdio profile each verified OS adapter implements. A profile belongs to
 * the adapter that enforces it, so callers select it through the probed
 * adapter and never name one for a platform they did not verify.
 */
const STDIO_PROFILES: Record<VerifiedIsolationAdapter, string> = {
  'macos-seatbelt': STDIO_PROFILE_ID
};

/**
 * Applied network posture. `none` is deny-all. `egress-allowlist` means the
 * Seatbelt profile allows exactly one loopback port — the host-owned proxy —
 * and that proxy admits only approved `{host, port, protocol}` targets.
 */
export type IsolationNetworkPolicy = 'none' | 'egress-allowlist';

export type EgressProtocol = 'http' | 'https';

/** One approved egress target. Exact host (no wildcards), exact port. */
export interface EgressTarget {
  readonly host: string;
  readonly port: number;
  readonly protocol: EgressProtocol;
}

/**
 * Network request shapes accepted by `assertStdioProfile`. `open` is always
 * refused. `{ egressHosts }` entries must be absolute `http(s)://host[:port]`
 * URLs (no path) and are normalized into `EgressTarget`s.
 */
export type IsolationNetworkRequest =
  | IsolationNetworkPolicy
  | 'open'
  | { readonly egressHosts: readonly string[] }
  | { readonly egress: readonly EgressTarget[] };

/**
 * Resource limit request. Only limits the OS actually enforces are accepted;
 * `probePlatformIsolation().resourceLimits` says which. Anything else is
 * refused, never approximated.
 */
export interface IsolationResourceLimits {
  /** RLIMIT_CPU seconds (soft=hard); the kernel delivers SIGXCPU. */
  readonly cpuSeconds?: number;
  /** Refused on macOS: RLIMIT_AS/DATA/RSS return EINVAL and are not enforced. */
  readonly memoryBytes?: number;
  /** Must be 1: the Seatbelt profile denies process-fork; RLIMIT_NPROC backs it. */
  readonly maxProcesses?: number;
  /** Host timer: the owned child is killed and containment confirmed past this. */
  readonly wallClockMs?: number;
}

export interface PlatformResourceLimitCapabilities {
  readonly cpuTime: boolean;
  readonly memory: false;
  readonly processCount: boolean;
  readonly wallClock: boolean;
}

export interface PlatformIsolationCapabilities {
  readonly platform: NodeJS.Platform;
  readonly osIsolation: boolean;
  readonly adapter: 'macos-seatbelt' | 'none';
  readonly profiles: readonly string[];
  readonly network: readonly IsolationNetworkPolicy[];
  /** True only where RLIMIT_CPU is enforced by the kernel (probed, not assumed). */
  readonly cpuLimits: boolean;
  /** Never true in this slice: no verified OS memory quota on macOS. */
  readonly memoryLimits: false;
  /** Per-kind enforcement facts (optional so older consumers keep compiling). */
  readonly resourceLimits?: PlatformResourceLimitCapabilities;
  readonly notes: readonly string[];
}

export class IsolationPolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'IsolationPolicyError';
    this.code = code;
  }
}

let seatbeltCached: boolean | null = null;

export function seatbeltAvailable(): boolean {
  if (seatbeltCached === null) {
    try {
      seatbeltCached = runtimeHostPlatform() === 'darwin' && statSync(SANDBOX_EXEC).isFile();
    } catch {
      seatbeltCached = false;
    }
  }
  return seatbeltCached;
}

export const RLIMIT_LAUNCHER = '/bin/sh';

let rlimitCpuCached: boolean | null = null;

/**
 * RLIMIT_CPU is only claimed after `setrlimit` actually succeeds through the
 * launcher shell on this machine. macOS RLIMIT_AS/DATA/RSS return EINVAL and
 * are not enforced, so memory is never claimed (verified 2026-09-19 on Darwin).
 */
export function rlimitCpuAvailable(): boolean {
  if (rlimitCpuCached === null) {
    if (runtimeHostPlatform() !== 'darwin' || !existsSync(RLIMIT_LAUNCHER)) {
      rlimitCpuCached = false;
    } else {
      try {
        // Lowering RLIMIT_CPU is always permitted for the caller's own process;
        // a non-zero exit means this shell/kernel cannot apply it at all.
        const probe = spawnSync(RLIMIT_LAUNCHER, ['-c', 'ulimit -t 100000 && ulimit -u 1'], {
          env: {},
          stdio: 'ignore',
          timeout: 2_000
        });
        rlimitCpuCached = probe.status === 0;
      } catch {
        rlimitCpuCached = false;
      }
    }
  }
  return rlimitCpuCached;
}

export function runtimeHostPlatform(): NodeJS.Platform {
  return process.platform;
}

export function probePlatformIsolation(): PlatformIsolationCapabilities {
  const os = seatbeltAvailable();
  const cpu = os && rlimitCpuAvailable();
  return {
    platform: runtimeHostPlatform(),
    osIsolation: os,
    adapter: os ? 'macos-seatbelt' : 'none',
    profiles: os ? [TOOL_PROFILE_ID, STDIO_PROFILE_ID] : [],
    network: os ? ['none', 'egress-allowlist'] : [],
    cpuLimits: cpu,
    memoryLimits: false,
    resourceLimits: {
      cpuTime: cpu,
      memory: false,
      processCount: os,
      wallClock: os
    },
    notes: os
      ? [
          'macOS Seatbelt is the only verified OS adapter in this slice.',
          'File content reads are allow-listed (system/runtime + approved roots); metadata may be stat-ed globally.',
          'process-fork is denied; process-exec is only the approved launch binary.',
          'Network is deny-all, or loopback to the host-owned egress proxy which admits only approved {host,port,protocol} targets.',
          cpu
            ? 'CPU time is enforced by RLIMIT_CPU through the launcher shell (SIGXCPU); process count by deny process-fork + RLIMIT_NPROC; wall clock by a host timer with confirmed kill.'
            : 'RLIMIT_CPU could not be applied through the launcher shell; cpuSeconds requests are refused.',
          'Memory quotas are not enforceable via setrlimit on macOS (EINVAL) and are refused rather than faked.'
        ]
      : [
          'No verified OS isolation adapter on this platform.',
          'Untrusted execution is refused; a same-user process is not a sandbox.'
        ]
  };
}

/** The verified OS adapter of a host, or `isolation_unavailable` where there is none. */
export function verifiedAdapter(
  capabilities: PlatformIsolationCapabilities = probePlatformIsolation()
): VerifiedIsolationAdapter {
  if (!capabilities.osIsolation || capabilities.adapter === 'none')
    throw new IsolationPolicyError(
      'isolation_unavailable',
      `no verified OS isolation adapter on ${capabilities.platform}; untrusted execution is refused`
    );
  return capabilities.adapter;
}

/** The stdio profile the verified adapter of a host implements. */
export function stdioProfileId(
  capabilities: PlatformIsolationCapabilities = probePlatformIsolation()
): string {
  return STDIO_PROFILES[verifiedAdapter(capabilities)];
}

/** Seatbelt matches canonical vnode paths, so /tmp aliases must be resolved. */
export function canonicalDenyPath(path: string): string {
  const stripped = path.replace(/\*$/, '');
  try {
    return realpathSync(stripped);
  } catch {
    try {
      return join(realpathSync(dirname(stripped)), basename(stripped));
    } catch {
      return stripped;
    }
  }
}

export function canonicalExistingPath(path: string, field: string): string {
  if (!existsSync(path)) {
    throw new IsolationPolicyError('invalid_path', `${field} does not exist: ${path}`);
  }
  try {
    return realpathSync(path);
  } catch (error) {
    throw new IsolationPolicyError(
      'invalid_path',
      `${field} could not be canonicalized: ${error instanceof Error ? error.message : 'error'}`
    );
  }
}

export function mergeDenyRead(extra: readonly string[] = []): string[] {
  return [...DEFAULT_DENY_READ, ...extra].map((path) =>
    path.endsWith('*') ? `${canonicalDenyPath(path)}*` : canonicalDenyPath(path)
  );
}

/**
 * macOS paths Node 24 actually needs to boot, besides the runtime prefix and
 * approved workspace/scratch. `(literal "/")` is emitted separately so this
 * list is never a subpath-of-root allow.
 */
export function macosSystemReadRoots(): string[] {
  const candidates = ['/usr', '/System', '/dev', '/bin', '/private/etc', '/private/var/db', '/etc'];
  const roots: string[] = [];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      roots.push(realpathSync(path));
    } catch {
      roots.push(path);
    }
  }
  return roots;
}

export interface ConfineSeatbeltParams {
  /** Trusted native auxiliary processes only; executable allowlist and filesystem policy still apply. */
  allowProcessFork?: boolean;
  readonly protectedProjectRoot?: string;
  readonly execParams: readonly string[];
  readonly denyRead: readonly string[];
  readonly readRoots: readonly string[];
  readonly writeRoots: readonly string[];
  /**
   * Loopback TCP ports the child may connect to (the host-owned egress proxy).
   * Everything else stays `(deny network*)`; no bind, no DNS, no other hosts.
   */
  readonly loopbackOutboundPorts?: readonly number[];
  /** Trusted host-selected internal services; never model-supplied ports. */
  readonly loopbackListenPorts?: readonly number[];
  readonly privateSocketWriteRoot?: number;
}

function assertTcpPort(port: number, field: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new IsolationPolicyError('invalid_args', `${field} must be a TCP port (1-65535)`);
  }
  return port;
}

export function seatbeltConfineProfile(params: ConfineSeatbeltParams): string {
  const index = params.privateSocketWriteRoot;
  if (
    index !== undefined &&
    (!Number.isInteger(index) || index < 0 || index >= params.writeRoots.length)
  )
    throw new IsolationPolicyError('invalid_args', 'private socket root must be a host write root');
  if (index !== undefined && params.writeRoots[index] === '/') {
    throw new IsolationPolicyError('invalid_args', 'private socket root cannot be /');
  }
  const filteredSocketIndex =
    index === undefined
      ? undefined
      : params.writeRoots.slice(0, index).filter((path) => path !== '/').length;
  const socketRules =
    filteredSocketIndex === undefined
      ? ''
      : `(allow network-bind (local unix-socket (subpath (param "W${filteredSocketIndex}"))))
(allow network-inbound (local unix-socket (subpath (param "W${filteredSocketIndex}"))))
(allow network-outbound (remote unix-socket (subpath (param "W${filteredSocketIndex}"))))`;
  const loopbackRules = (params.loopbackOutboundPorts ?? [])
    .map(
      (port) =>
        `(allow network-outbound (remote ip "localhost:${assertTcpPort(port, 'loopbackOutboundPorts')}"))`
    )
    .join('\n');
  const listenRules = (params.loopbackListenPorts ?? [])
    .map((port) => {
      const endpoint = `localhost:${assertTcpPort(port, 'loopbackListenPorts')}`;
      return `(allow network-bind (local ip "${endpoint}"))
(allow network-inbound (local ip "${endpoint}"))`;
    })
    .join('\n');
  const denyRules = params.denyRead
    .map((path, index) =>
      path.endsWith('*') ? `(prefix (param "D${index}"))` : `(subpath (param "D${index}"))`
    )
    .join('\n  ');
  const readRules = params.readRoots
    .filter((path) => path !== '/')
    .map((_, index) => `(subpath (param "R${index}"))`)
    .join('\n  ');
  const writeRules = params.writeRoots
    .filter((path) => path !== '/')
    .map((_, index) => `(subpath (param "W${index}"))`)
    .join('\n  ');
  const execRules = params.execParams
    .map((name) => `(allow process-exec (literal (param "${name}")))`)
    .join('\n');
  const denyBlock = params.denyRead.length > 0 ? `(deny file-read*\n  ${denyRules})\n` : '';
  return `(version 1)
(deny default)
(allow sysctl-read)
(allow mach-lookup)
(allow file-map-executable)
(allow process-info*)
(allow signal (target same-sandbox))
${params.allowProcessFork ? '(allow process-fork)' : '(deny process-fork)'}
(deny process-exec)
${execRules}
(allow file-read-metadata)
(allow file-read*
  (literal "/")
  ${readRules})
(allow file-write*
  (literal "/dev/null")
  ${writeRules})
(allow ipc*)
(allow iokit*)
(allow system*)
(deny network*)
${loopbackRules}
${listenRules}
${socketRules}
${
  params.protectedProjectRoot
    ? String.raw`(deny file-read-data file-write*
  (require-all
    (subpath (param "PROJECT_ROOT"))
    (regex #"/(${projectControlPattern})(/|$)")))`
    : ''
}
${denyBlock}`;
}

export function seatbeltToolProfile(
  denyRead: readonly string[],
  readRoots: readonly string[],
  writeRoots: readonly string[]
): string {
  return seatbeltConfineProfile({
    execParams: ['NODE_BIN'],
    denyRead,
    readRoots,
    writeRoots
  });
}

export interface StdioSeatbeltParams {
  readonly protectedProjectRoot?: string;
  readonly runtimeExecutables?: readonly string[];
  readonly denyRead: readonly string[];
  readonly readRoots: readonly string[];
  readonly writeRoots: readonly string[];
  readonly loopbackOutboundPorts?: readonly number[];
  readonly loopbackListenPorts?: readonly number[];
  readonly privateSocketWriteRoot?: number;
}

export function seatbeltStdioProfile(params: StdioSeatbeltParams): string {
  return seatbeltConfineProfile({
    ...(params.protectedProjectRoot ? { protectedProjectRoot: params.protectedProjectRoot } : {}),
    execParams: [
      'AGENT_BIN',
      ...(params.runtimeExecutables ?? []).map((_, index) => `EXEC${index}`)
    ],
    denyRead: params.denyRead,
    readRoots: params.readRoots,
    writeRoots: params.writeRoots,
    ...(params.loopbackOutboundPorts
      ? { loopbackOutboundPorts: params.loopbackOutboundPorts }
      : {}),
    ...(params.privateSocketWriteRoot !== undefined
      ? { privateSocketWriteRoot: params.privateSocketWriteRoot }
      : {}),
    ...(params.loopbackListenPorts ? { loopbackListenPorts: params.loopbackListenPorts } : {})
  });
}

export interface SeatbeltLaunchFiles {
  readonly profilePath: string;
  readonly argvPrefix: string[];
}

function writeConfineSeatbelt(
  scratchDir: string,
  fileName: string,
  profile: string,
  parameters: readonly string[]
): SeatbeltLaunchFiles {
  const profilePath = join(scratchDir, fileName);
  writeFileSync(profilePath, profile, { mode: 0o600 });
  return { profilePath, argvPrefix: [SANDBOX_EXEC, ...parameters, '-f', profilePath] };
}

function rootParams(prefix: string, roots: readonly string[]): string[] {
  return roots
    .filter((path) => path !== '/')
    .flatMap((path, index) => ['-D', `${prefix}${index}=${path}`]);
}

export function writeToolSeatbelt(
  scratchDir: string,
  params: {
    denyRead: readonly string[];
    readRoots: readonly string[];
    writeRoots?: readonly string[];
  }
): SeatbeltLaunchFiles {
  const readRoots = uniquePaths(params.readRoots);
  const writeRoots = uniquePaths([scratchDir, ...(params.writeRoots ?? [])]);
  return writeConfineSeatbelt(
    scratchDir,
    'host.sb',
    seatbeltToolProfile(params.denyRead, readRoots, writeRoots),
    [
      '-D',
      `NODE_BIN=${process.execPath}`,
      ...rootParams('R', readRoots),
      ...rootParams('W', writeRoots),
      ...params.denyRead.flatMap((path, index) => ['-D', `D${index}=${path.replace(/\*$/, '')}`])
    ]
  );
}

function resolvePrivateSocketWriteRoot(
  rawWriteRoots: readonly string[],
  dedupedWriteRoots: readonly string[],
  index: number | undefined
): number | undefined {
  if (index === undefined) return undefined;
  if (!Number.isInteger(index) || index < 0 || index >= rawWriteRoots.length) {
    throw new IsolationPolicyError('invalid_args', 'private socket root must be a host write root');
  }
  const target = rawWriteRoots[index];
  if (target === '/') {
    throw new IsolationPolicyError('invalid_args', 'private socket root cannot be /');
  }
  if (!target) {
    throw new IsolationPolicyError('invalid_args', 'private socket root must be a host write root');
  }
  const mappedIndex = dedupedWriteRoots.indexOf(target);
  if (mappedIndex === -1) {
    throw new IsolationPolicyError('invalid_args', 'private socket root must be a host write root');
  }
  return mappedIndex;
}

export function writeStdioSeatbelt(
  scratchDir: string,
  params: {
    protectedProjectRoot?: string;
    agentBin: string;
    runtimeExecutables?: readonly string[];
    denyRead: readonly string[];
    readRoots: readonly string[];
    writeRoots: readonly string[];
    loopbackOutboundPorts?: readonly number[];
    loopbackListenPorts?: readonly number[];
    privateSocketWriteRoot?: number;
  }
): SeatbeltLaunchFiles {
  const readRoots = uniquePaths(params.readRoots);
  const writeRoots = uniquePaths(params.writeRoots);
  const privateSocketWriteRoot = resolvePrivateSocketWriteRoot(
    params.writeRoots,
    writeRoots,
    params.privateSocketWriteRoot
  );
  return writeConfineSeatbelt(
    scratchDir,
    'stdio.sb',
    seatbeltStdioProfile({
      ...(params.protectedProjectRoot ? { protectedProjectRoot: params.protectedProjectRoot } : {}),
      runtimeExecutables: params.runtimeExecutables ?? [],
      denyRead: params.denyRead,
      readRoots,
      writeRoots,
      ...(params.loopbackOutboundPorts
        ? { loopbackOutboundPorts: params.loopbackOutboundPorts }
        : {}),
      ...(privateSocketWriteRoot !== undefined ? { privateSocketWriteRoot } : {}),
      ...(params.loopbackListenPorts ? { loopbackListenPorts: params.loopbackListenPorts } : {})
    }),
    [
      '-D',
      `AGENT_BIN=${params.agentBin}`,
      ...(params.protectedProjectRoot ? ['-D', `PROJECT_ROOT=${params.protectedProjectRoot}`] : []),
      ...(params.runtimeExecutables ?? []).flatMap((path, index) => ['-D', `EXEC${index}=${path}`]),
      ...rootParams('W', writeRoots),
      ...rootParams('R', readRoots),
      ...params.denyRead.flatMap((path, index) => ['-D', `D${index}=${path.replace(/\*$/, '')}`])
    ]
  );
}

export function nodeRuntimeReadRoots(): string[] {
  const exec = process.execPath;
  const binDir = dirname(exec);
  const prefix = dirname(binDir);
  const roots = [binDir];
  if (prefix && prefix !== binDir && prefix !== '/') roots.push(prefix);
  return roots;
}

export function nodeArgvForHost(hostPath: string): string[] {
  if (hostPath.endsWith('.ts')) return ['--experimental-strip-types', hostPath];
  return [hostPath];
}

export function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths.filter((path) => path.length > 0 && path !== '/'))];
}

/** Normalized, fully validated stdio profile: what the host will actually apply. */
export interface NormalizedStdioProfile {
  readonly id: string;
  readonly version: string;
  readonly network: 'none' | { readonly egress: readonly EgressTarget[] };
  readonly limits: {
    readonly cpuSeconds: number | null;
    readonly maxProcesses: 1 | null;
    readonly wallClockMs: number | null;
  };
}

const MAX_EGRESS_TARGETS = 64;

/** Lower-case, trailing-dot-free host; IPv6 literals keep no brackets. */
export function normalizeEgressHost(host: string): string {
  let value = host.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  if (value.endsWith('.')) value = value.slice(0, -1);
  return value;
}

function validateEgressTarget(input: EgressTarget, index: number): EgressTarget {
  const field = `network.egress[${index}]`;
  if (typeof input.host !== 'string' || input.host.trim().length === 0) {
    throw new IsolationPolicyError('invalid_args', `${field}.host must be a non-empty host`);
  }
  const host = normalizeEgressHost(input.host);
  if (host.includes('*') || host.includes('/') || host.includes(' ') || host.includes('\0')) {
    throw new IsolationPolicyError(
      'invalid_args',
      `${field}.host must be an exact host (no wildcards, paths or whitespace)`
    );
  }
  if (
    isIP(host) === 0 &&
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(host)
  ) {
    throw new IsolationPolicyError('invalid_args', `${field}.host is not a valid hostname`);
  }
  if (input.protocol !== 'http' && input.protocol !== 'https') {
    throw new IsolationPolicyError('invalid_args', `${field}.protocol must be http or https`);
  }
  return {
    host,
    port: assertTcpPort(input.port, `${field}.port`),
    protocol: input.protocol
  };
}

function egressTargetFromUrl(entry: string, index: number): EgressTarget {
  const field = `network.egressHosts[${index}]`;
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    throw new IsolationPolicyError(
      'invalid_args',
      `${field} must be an absolute http(s)://host[:port] URL`
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new IsolationPolicyError('invalid_args', `${field} must use http or https`);
  }
  if (
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new IsolationPolicyError(
      'invalid_args',
      `${field} must name only host[:port]; paths, queries and credentials are not allowlist material`
    );
  }
  const protocol: EgressProtocol = url.protocol === 'https:' ? 'https' : 'http';
  const port = url.port === '' ? (protocol === 'https' ? 443 : 80) : Number(url.port);
  return validateEgressTarget({ host: url.hostname, port, protocol }, index);
}

export function normalizeNetworkRequest(
  network: IsolationNetworkRequest | undefined
): NormalizedStdioProfile['network'] {
  if (network === undefined || network === 'none') return 'none';
  if (network === 'open') {
    throw new IsolationPolicyError(
      'network_unsupported',
      'network: open is refused; approve explicit {host, port, protocol} egress targets instead'
    );
  }
  if (network === 'egress-allowlist') {
    throw new IsolationPolicyError(
      'invalid_args',
      'egress-allowlist is an applied posture; request { egress: [{host, port, protocol}] }'
    );
  }
  let targets: EgressTarget[];
  if ('egress' in network && Array.isArray(network.egress)) {
    targets = network.egress.map((target, index) => validateEgressTarget(target, index));
  } else if ('egressHosts' in network && Array.isArray(network.egressHosts)) {
    targets = network.egressHosts.map((entry, index) => {
      if (typeof entry !== 'string') {
        throw new IsolationPolicyError(
          'invalid_args',
          `network.egressHosts[${index}] must be a string URL`
        );
      }
      return egressTargetFromUrl(entry, index);
    });
  } else {
    throw new IsolationPolicyError('invalid_args', 'network request shape is not recognized');
  }
  if (targets.length === 0) {
    throw new IsolationPolicyError(
      'invalid_args',
      'egress allowlist must not be empty; use network: none for deny-all'
    );
  }
  if (targets.length > MAX_EGRESS_TARGETS) {
    throw new IsolationPolicyError(
      'invalid_args',
      `egress allowlist is limited to ${MAX_EGRESS_TARGETS} targets`
    );
  }
  const seen = new Set<string>();
  const unique = targets.filter((target) => {
    const key = `${target.protocol}://${target.host}:${target.port}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { egress: Object.freeze(unique.map((target) => Object.freeze({ ...target }))) };
}

function positiveFinite(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new IsolationPolicyError('invalid_args', `${field} must be a positive finite number`);
  }
  return value;
}

export function normalizeResourceLimits(
  limits: IsolationResourceLimits | undefined
): NormalizedStdioProfile['limits'] {
  const none = { cpuSeconds: null, maxProcesses: null, wallClockMs: null } as const;
  if (limits === undefined) return none;
  if (typeof limits !== 'object' || limits === null) {
    throw new IsolationPolicyError('invalid_args', 'limits must be an object');
  }
  const capabilities = probePlatformIsolation();
  let cpuSeconds: number | null = null;
  if (limits.cpuSeconds !== undefined) {
    const value = positiveFinite(limits.cpuSeconds, 'limits.cpuSeconds');
    if (!Number.isInteger(value)) {
      throw new IsolationPolicyError('invalid_args', 'limits.cpuSeconds must be an integer');
    }
    if (!capabilities.cpuLimits) {
      throw new IsolationPolicyError(
        'resource_limit_unsupported',
        'RLIMIT_CPU is not enforceable on this platform; cpuSeconds is refused rather than faked'
      );
    }
    cpuSeconds = value;
  }
  if (limits.memoryBytes !== undefined) {
    throw new IsolationPolicyError(
      'resource_limit_unsupported',
      'memory quotas are not enforceable on macOS via setrlimit (RLIMIT_AS/DATA/RSS return EINVAL); refused rather than faked'
    );
  }
  let maxProcesses: 1 | null = null;
  if (limits.maxProcesses !== undefined) {
    const value = positiveFinite(limits.maxProcesses, 'limits.maxProcesses');
    if (value !== 1) {
      throw new IsolationPolicyError(
        'resource_limit_unsupported',
        'the Seatbelt profile denies process-fork, so only maxProcesses: 1 is provable'
      );
    }
    if (!capabilities.resourceLimits?.processCount) {
      throw new IsolationPolicyError(
        'resource_limit_unsupported',
        'process count is only enforced under the macOS Seatbelt profile'
      );
    }
    maxProcesses = 1;
  }
  let wallClockMs: number | null = null;
  if (limits.wallClockMs !== undefined) {
    wallClockMs = positiveFinite(limits.wallClockMs, 'limits.wallClockMs');
  }
  return { cpuSeconds, maxProcesses, wallClockMs };
}

export function assertStdioProfile(request: {
  id: string;
  version: string;
  network?: IsolationNetworkRequest;
  cpu?: unknown;
  memoryBytes?: unknown;
  limits?: IsolationResourceLimits;
}): NormalizedStdioProfile {
  const implemented = stdioProfileId();
  if (request.id !== implemented) {
    throw new IsolationPolicyError(
      'profile_unsupported',
      `isolation profile ${request.id} is not implemented (supported: ${implemented})`
    );
  }
  if (request.version !== STDIO_PROFILE_VERSION) {
    throw new IsolationPolicyError(
      'profile_unsupported',
      `isolation profile version ${request.version} is not implemented (supported: ${STDIO_PROFILE_VERSION})`
    );
  }
  const network = normalizeNetworkRequest(request.network);
  if (request.cpu !== undefined || request.memoryBytes !== undefined) {
    throw new IsolationPolicyError(
      'resource_limit_unsupported',
      'legacy cpu/memoryBytes fields are not a limit contract; request limits.cpuSeconds (memory quotas are not enforceable on macOS)'
    );
  }
  const limits = normalizeResourceLimits(request.limits);
  return { id: request.id, version: request.version, network, limits };
}
