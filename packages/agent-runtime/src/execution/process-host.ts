import { randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import type { ChildProcess } from 'node:child_process';
import type { Duplex, Readable, Writable } from 'node:stream';
import {
  clip,
  redactDiagnostic,
  spawnOwned,
  terminateProcessGroup,
  type CleanupResult
} from './process-lifecycle.js';
import { versionedRelayBase } from './model-relay-base.js';
import {
  IsolationPolicyError,
  RLIMIT_LAUNCHER,
  STDIO_PROFILE_ID,
  STDIO_PROFILE_VERSION,
  assertStdioProfile,
  canonicalExistingPath,
  macosSystemReadRoots,
  mergeDenyRead,
  nodeRuntimeReadRoots,
  normalizeEgressHost,
  probePlatformIsolation,
  runtimeHostPlatform,
  stdioProfileId,
  uniquePaths,
  verifiedAdapter,
  writeStdioSeatbelt,
  type EgressProtocol,
  type EgressTarget,
  type IsolationNetworkPolicy,
  type IsolationNetworkRequest,
  type IsolationResourceLimits,
  type NormalizedStdioProfile,
  type PlatformIsolationCapabilities,
  type PlatformResourceLimitCapabilities,
  type VerifiedIsolationAdapter
} from './sandbox-policy.js';

export type {
  CleanupResult,
  EgressProtocol,
  EgressTarget,
  IsolationNetworkPolicy,
  IsolationNetworkRequest,
  IsolationResourceLimits,
  PlatformIsolationCapabilities,
  PlatformResourceLimitCapabilities,
  VerifiedIsolationAdapter
};
export {
  IsolationPolicyError,
  STDIO_PROFILE_ID,
  STDIO_PROFILE_VERSION,
  probePlatformIsolation,
  runtimeHostPlatform,
  stdioProfileId,
  verifiedAdapter
};

const STDERR_BUDGET = 8 * 1024;
const PROXY_MAX_CONNECTIONS = 64;
const PROXY_IDLE_MS = 10 * 60 * 1000;
const PROXY_HEADERS_TIMEOUT_MS = 30_000;

export interface IsolationProfileRequest {
  readonly id: string;
  readonly version: string;
  /**
   * `none` (default) is deny-all. `{ egress: [{host, port, protocol}] }` or
   * `{ egressHosts: ['https://host[:port]'] }` opens ONLY a loopback path to
   * the host-owned proxy, which admits exactly those targets. `open` is refused.
   */
  readonly network?: IsolationNetworkRequest;
  /** Legacy placeholders; always refused. Use `limits`. */
  readonly cpu?: unknown;
  readonly memoryBytes?: unknown;
  /** OS-enforced resource limits; unprovable kinds are refused, never faked. */
  readonly limits?: IsolationResourceLimits;
}

/** Egress proxy admission record (no headers, bodies or credentials). */
export interface EgressEvent {
  readonly decision: 'allowed' | 'refused';
  readonly method: string;
  readonly host: string;
  readonly port: number;
  readonly reason: string | null;
}

export interface AppliedEgress {
  /** Loopback proxy the Seatbelt profile admits; nothing else is reachable. */
  readonly proxy: { readonly host: '127.0.0.1'; readonly port: number };
  readonly targets: readonly EgressTarget[];
}

export interface AppliedResourceLimits {
  readonly cpuSeconds: number | null;
  readonly maxProcesses: 1 | null;
  readonly wallClockMs: number | null;
  readonly enforcement: {
    readonly cpuSeconds: 'rlimit' | null;
    readonly maxProcesses: 'seatbelt-no-fork+rlimit' | null;
    readonly wallClockMs: 'host-timer' | null;
  };
}

export interface IsolatedPrincipal {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly subject: string;
  readonly connectionId: string;
}

export interface IsolatedWorkspaceRoots {
  readonly protectProject?: boolean;
  readonly root: string;
  readonly extraReadRoots?: readonly string[];
  readonly extraWriteRoots?: readonly string[];
}

export interface CredentialInjector {
  resolve(
    names: readonly string[],
    signal?: AbortSignal
  ): Promise<Readonly<Record<string, string>>>;
}

export interface IsolatedModelRelay {
  /** Trusted host configuration. The child sees only a virtual endpoint and proxy credential. */
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly allowedTools?: readonly string[];
}
export interface IsolatedStdioLaunch {
  readonly modelRelay?: IsolatedModelRelay;
  readonly privateUnixSockets?: boolean;
  /** Fixed runtime images requiring executable access (e.g. Electron Framework). */
  readonly runtimeExecutables?: readonly string[];
  readonly executable: string;
  readonly args: readonly string[];
  readonly profile: IsolationProfileRequest;
  readonly principal: IsolatedPrincipal;
  readonly workspace: IsolatedWorkspaceRoots;
  readonly cwd?: string;
  readonly envRefs?: readonly string[];
  readonly allowedEnv?: Readonly<Record<string, string>>;
  readonly denyReadPaths?: readonly string[];
  readonly signal?: AbortSignal;
  readonly startTimeoutMs?: number;
  readonly exitTimeoutMs?: number;
  readonly executableSha256?: string;
  /** Host-selected loopback service ports. Authentication is the host adapter's responsibility. */
  readonly loopbackServicePorts?: readonly number[];
}

export interface AppliedIsolation {
  readonly mode: 'os';
  readonly profileId: string;
  readonly profileVersion: string;
  /** External egress posture; internal services are separately enumerated below. */
  readonly network: IsolationNetworkPolicy;
  /** True only when RLIMIT_CPU was actually applied to this child. */
  readonly cpuLimits: boolean;
  readonly memoryLimits: false;
  readonly adapter: VerifiedIsolationAdapter;
  readonly loopbackServicePorts?: readonly number[];
  /** Present when network is `egress-allowlist`. */
  readonly egress?: AppliedEgress;
  readonly limits?: AppliedResourceLimits;
}

/**
 * Which enforced limit ended the child: `wall_clock` (host timer, real kill)
 * or `cpu_time` (kernel RLIMIT_CPU, observed as SIGXCPU). Never inferred
 * from a plain exit.
 */
export type ResourceLimitExceeded = 'wall_clock' | 'cpu_time';

export interface OwnedStdioProcess {
  readonly pid: number;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly isolation: AppliedIsolation;
  readonly principal: IsolatedPrincipal;
  /** Set when an enforced limit terminated the child (see ResourceLimitExceeded). */
  readonly exceeded: ResourceLimitExceeded | null;
  wait(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  close(): Promise<CleanupResult>;
}

export interface IsolatedStdioHostOptions {
  readonly credentials?: CredentialInjector;
  readonly onStderr?: (line: string) => void;
  /** Bounded egress admission diagnostics (no headers/bodies/credentials). */
  readonly onEgress?: (event: EgressEvent) => void;
}

/**
 * Long-lived OS-isolated stdio host. Does not speak the fd3 tool protocol.
 * Protocol adapters (ACP/MCP) wrap this port; this module must not import them.
 */
export class IsolatedStdioHost {
  readonly capabilities: PlatformIsolationCapabilities;
  private readonly credentials: CredentialInjector;
  private readonly onStderr: (line: string) => void;
  private readonly onEgress: (event: EgressEvent) => void;
  private closed = false;
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly live = new Set<OwnedStdioChild>();
  private readonly proxies = new Set<EgressProxy>();
  private readonly abortOnClose = new Set<AbortController>();

  constructor(options: IsolatedStdioHostOptions = {}) {
    this.capabilities = probePlatformIsolation();
    this.credentials = options.credentials ?? { resolve: async () => ({}) };
    this.onStderr = options.onStderr ?? (() => undefined);
    this.onEgress = options.onEgress ?? (() => undefined);
  }

  async spawn(launch: IsolatedStdioLaunch): Promise<OwnedStdioProcess> {
    if (this.closed)
      throw new IsolationPolicyError('host_closed', 'stdio host is not accepting spawns');
    const startTimeoutMs = launch.startTimeoutMs ?? 10_000;
    if (!Number.isFinite(startTimeoutMs) || startTimeoutMs <= 0) {
      throw new IsolationPolicyError(
        'invalid_args',
        'startTimeoutMs must be a positive finite number'
      );
    }
    if (launch.exitTimeoutMs !== undefined) {
      if (!Number.isFinite(launch.exitTimeoutMs) || launch.exitTimeoutMs <= 0) {
        throw new IsolationPolicyError(
          'invalid_args',
          'exitTimeoutMs must be a positive finite number'
        );
      }
    }
    const localAbort = new AbortController();
    const deadlineAt = Date.now() + startTimeoutMs;
    const timer = setTimeout(() => {
      localAbort.abort(
        new IsolationPolicyError(
          'spawn_timeout',
          'stdio spawn exceeded startTimeoutMs including credential resolution'
        )
      );
    }, startTimeoutMs);
    timer.unref();
    this.abortOnClose.add(localAbort);
    const work = this.spawnOwned(launch, localAbort.signal, deadlineAt);
    this.inflight.add(work);
    try {
      return await work;
    } finally {
      clearTimeout(timer);
      this.inflight.delete(work);
      this.abortOnClose.delete(localAbort);
    }
  }

  /**
   * Stops admission, aborts host-local credential waits, settles in-flight
   * spawns, closes every live child and finally every egress proxy the host
   * still owns (a proxy never outlives its host).
   */
  async close(): Promise<void> {
    this.closed = true;
    for (const controller of this.abortOnClose) controller.abort();
    await Promise.allSettled([...this.inflight]);
    await Promise.allSettled([...this.live].map((child) => child.close()));
    await Promise.allSettled([...this.proxies].map((proxy) => proxy.close()));
  }

  /** Loopback egress proxies currently owned by this host (diagnostics). */
  get liveEgressProxyPorts(): readonly number[] {
    return [...this.proxies].map((proxy) => proxy.port);
  }

  private stillAdmitting(
    launch: IsolatedStdioLaunch,
    localAbort: AbortSignal,
    deadlineAt: number
  ): boolean {
    return (
      !this.closed &&
      launch.signal?.aborted !== true &&
      Date.now() < deadlineAt &&
      !localAbort.aborted
    );
  }

  private admissionError(
    launch: IsolatedStdioLaunch,
    localAbort: AbortSignal,
    deadlineAt: number
  ): IsolationPolicyError {
    if (this.closed) {
      return new IsolationPolicyError('host_closed', 'stdio host is not accepting spawns');
    }
    if (launch.signal?.aborted) {
      return new IsolationPolicyError('aborted', 'stdio spawn aborted');
    }
    const timedOut =
      Date.now() >= deadlineAt ||
      (localAbort.aborted &&
        localAbort.reason instanceof IsolationPolicyError &&
        localAbort.reason.code === 'spawn_timeout');
    if (timedOut) {
      return new IsolationPolicyError(
        'spawn_timeout',
        'stdio spawn exceeded startTimeoutMs including credential resolution'
      );
    }
    return new IsolationPolicyError('aborted', 'stdio spawn aborted');
  }

  private throwIfNotAdmitting(
    launch: IsolatedStdioLaunch,
    localAbort: AbortSignal,
    deadlineAt: number
  ): void {
    if (!this.stillAdmitting(launch, localAbort, deadlineAt)) {
      throw this.admissionError(launch, localAbort, deadlineAt);
    }
  }

  private async spawnOwned(
    launch: IsolatedStdioLaunch,
    localAbort: AbortSignal,
    deadlineAt: number
  ): Promise<OwnedStdioProcess> {
    this.throwIfNotAdmitting(launch, localAbort, deadlineAt);
    const normalized = assertStdioProfile({
      id: launch.profile.id,
      version: launch.profile.version,
      ...(launch.profile.network !== undefined ? { network: launch.profile.network } : {}),
      ...(launch.profile.cpu !== undefined ? { cpu: launch.profile.cpu } : {}),
      ...(launch.profile.memoryBytes !== undefined
        ? { memoryBytes: launch.profile.memoryBytes }
        : {}),
      ...(launch.profile.limits !== undefined ? { limits: launch.profile.limits } : {})
    });
    if (launch.args.some((arg) => typeof arg !== 'string')) {
      throw new IsolationPolicyError(
        'invalid_args',
        'stdio spawn args must be an argv of strings, not a shell string'
      );
    }
    const executable = canonicalExistingPath(launch.executable, 'executable');
    if (launch.executableSha256 !== undefined) {
      if (!/^[0-9a-f]{64}$/i.test(launch.executableSha256)) {
        throw new IsolationPolicyError(
          'invalid_args',
          'executableSha256 must be a 64-character hex SHA-256'
        );
      }
      const actual = createHash('sha256').update(readFileSync(executable)).digest('hex');
      if (actual.toLowerCase() !== launch.executableSha256.toLowerCase()) {
        throw new IsolationPolicyError(
          'executable_mismatch',
          'approved executable digest does not match the file on disk'
        );
      }
    }
    const workspaceRoot = canonicalExistingPath(launch.workspace.root, 'workspace.root');
    let childCwd = workspaceRoot;
    if (launch.cwd !== undefined) {
      childCwd = canonicalExistingPath(launch.cwd, 'cwd');
      if (!statSync(childCwd).isDirectory()) {
        throw new IsolationPolicyError('invalid_path', `cwd is not a directory: ${launch.cwd}`);
      }
      const rel = relative(workspaceRoot, childCwd);
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new IsolationPolicyError(
          'invalid_args',
          'stdio spawn cwd must stay within workspace.root'
        );
      }
    }
    const extraRead = (launch.workspace.extraReadRoots ?? []).map((path) =>
      canonicalExistingPath(path, 'workspace.extraReadRoots')
    );
    const extraWrite = (launch.workspace.extraWriteRoots ?? []).map((path) =>
      canonicalExistingPath(path, 'workspace.extraWriteRoots')
    );
    let injected: Readonly<Record<string, string>>;
    try {
      injected = await resolveCredentials(
        this.credentials,
        launch.envRefs ?? [],
        mergeAbort(launch.signal, localAbort)
      );
    } catch (error) {
      this.throwIfNotAdmitting(launch, localAbort, deadlineAt);
      throw error;
    }
    this.throwIfNotAdmitting(launch, localAbort, deadlineAt);
    for (const name of Object.keys(injected)) {
      if (launch.envRefs && !launch.envRefs.includes(name)) {
        throw new IsolationPolicyError('credential_scope', `injector returned unrequested ${name}`);
      }
    }
    // Darwin sockaddr_un paths are limited to 104 bytes; the per-user TMPDIR
    // plus a vendor's UUID socket name can exceed that before any task starts.
    const scratch = realpathSync(
      mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'keeco-stdio-'))
    );
    // The proxy is host-owned from this point: every failure path below must
    // close it, and host.close() closes whatever is still registered.
    let proxy: EgressProxy | null = null;
    let handedToChild = false;
    try {
      if (normalized.network !== 'none') {
        proxy = await EgressProxy.start(
          normalized.network.egress,
          this.onEgress,
          launch.modelRelay
        );
        this.proxies.add(proxy);
        this.throwIfNotAdmitting(launch, localAbort, deadlineAt);
      }
      const denyRead = mergeDenyRead(launch.denyReadPaths ?? []);
      const extraScriptDirs = launch.args.flatMap((arg, index) => {
        if (index !== 0 || !arg.startsWith('/') || !existsSync(arg)) return [];
        try {
          return [dirname(realpathSync(arg))];
        } catch {
          return [];
        }
      });
      const readRoots = uniquePaths([
        ...macosSystemReadRoots(),
        ...nodeRuntimeReadRoots(),
        dirname(process.execPath),
        dirname(executable),
        workspaceRoot,
        scratch,
        ...extraScriptDirs,
        ...extraRead,
        ...extraWrite
      ]);
      const writeRoots = uniquePaths([workspaceRoot, scratch, ...extraWrite]);
      const seatbelt = writeStdioSeatbelt(scratch, {
        ...(launch.workspace.protectProject ? { protectedProjectRoot: workspaceRoot } : {}),
        agentBin: executable,
        runtimeExecutables: (launch.runtimeExecutables ?? []).map((path) =>
          canonicalExistingPath(path, 'runtimeExecutable')
        ),
        denyRead,
        readRoots,
        writeRoots,
        ...(launch.privateUnixSockets
          ? { privateSocketWriteRoot: writeRoots.indexOf(scratch) }
          : {}),
        loopbackOutboundPorts: [
          ...(proxy ? [proxy.port] : []),
          ...(launch.loopbackServicePorts ?? [])
        ],
        ...(launch.loopbackServicePorts ? { loopbackListenPorts: launch.loopbackServicePorts } : {})
      });
      const env: Record<string, string> = {
        TMPDIR: scratch,
        HOME: scratch,
        ...(launch.allowedEnv ?? {}),
        ...injected
      };
      delete env['PATH'];
      delete env['NODE_OPTIONS'];
      env.TMPDIR = scratch;
      env.HOME = scratch;
      if (proxy) {
        // The proxy address is authoritative: allowedEnv/injected values for
        // these names are overwritten, and NO_PROXY cannot carve out a bypass
        // (Seatbelt denies every other destination anyway).
        const proxyUrl = `http://${proxy.authorization ? `keeco:${proxy.authorization}@` : ''}127.0.0.1:${proxy.port}`;
        for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
          env[name] = proxyUrl;
          env[name.toLowerCase()] = proxyUrl;
        }
        delete env['NO_PROXY'];
        delete env['no_proxy'];
        // Internal runtime HTTP stays on its explicit Seatbelt port. Skipping
        // the egress proxy for loopback cannot reach any other local service.
        if (launch.loopbackServicePorts?.length) {
          env.NO_PROXY = launch.loopbackServicePorts
            .flatMap((port) => [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`])
            .join(',');
          env.no_proxy = env.NO_PROXY;
        }
      } else {
        for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) {
          delete env[name];
          delete env[name.toLowerCase()];
        }
      }
      this.throwIfNotAdmitting(launch, localAbort, deadlineAt);
      const confined = [...seatbelt.argvPrefix, executable, ...launch.args];
      const argv = wrapWithResourceLimits(confined, normalized.limits);
      const child = spawnOwned(argv, { env, cwd: childCwd, stdio: ['pipe', 'pipe', 'pipe'] });
      const pid = child.pid;
      if (pid === undefined) {
        child.once('error', () => undefined);
        rmSync(scratch, { recursive: true, force: true });
        throw new IsolationPolicyError('spawn_failed', 'stdio child did not receive a pid');
      }
      attachBoundedStderr(child, this.onStderr);
      const applied: AppliedIsolation = Object.freeze({
        mode: 'os',
        profileId: normalized.id,
        profileVersion: normalized.version,
        network: proxy ? ('egress-allowlist' as const) : ('none' as const),
        cpuLimits: normalized.limits.cpuSeconds !== null,
        memoryLimits: false,
        adapter: verifiedAdapter(this.capabilities),
        ...(launch.loopbackServicePorts
          ? { loopbackServicePorts: Object.freeze([...launch.loopbackServicePorts]) }
          : {}),
        ...(proxy && normalized.network !== 'none'
          ? {
              egress: Object.freeze({
                proxy: Object.freeze({ host: '127.0.0.1' as const, port: proxy.port }),
                targets: normalized.network.egress
              })
            }
          : {}),
        limits: Object.freeze({
          cpuSeconds: normalized.limits.cpuSeconds,
          maxProcesses: normalized.limits.maxProcesses,
          wallClockMs: normalized.limits.wallClockMs,
          enforcement: Object.freeze({
            cpuSeconds: normalized.limits.cpuSeconds !== null ? ('rlimit' as const) : null,
            maxProcesses:
              normalized.limits.maxProcesses !== null ? ('seatbelt-no-fork+rlimit' as const) : null,
            wallClockMs: normalized.limits.wallClockMs !== null ? ('host-timer' as const) : null
          })
        })
      });
      const ownedProxy = proxy;
      const owned = new OwnedStdioChild(
        child,
        pid,
        launch.principal,
        scratch,
        applied,
        async () => {
          this.live.delete(owned);
          if (ownedProxy) {
            this.proxies.delete(ownedProxy);
            await ownedProxy.close();
          }
        },
        launch.exitTimeoutMs
      );
      handedToChild = true;
      this.live.add(owned);
      if (!this.stillAdmitting(launch, localAbort, deadlineAt)) {
        const cleanup = await owned.close();
        if (!cleanup.released) {
          throw new IsolationPolicyError(
            'cleanup_failed',
            `late spawn leaked containment (${cleanup.reason ?? 'unknown'})`
          );
        }
        throw this.admissionError(launch, localAbort, deadlineAt);
      }
      const remaining = Math.max(1, deadlineAt - Date.now());
      const started = await waitForSpawn(child, remaining);
      if (!started.ok) {
        const cleanup = await owned.close();
        if (!cleanup.released) {
          throw new IsolationPolicyError(
            'cleanup_failed',
            `spawn failed (${started.reason}) and leaked containment (${cleanup.reason ?? 'unknown'})`
          );
        }
        if (!this.stillAdmitting(launch, localAbort, deadlineAt)) {
          throw this.admissionError(launch, localAbort, deadlineAt);
        }
        throw new IsolationPolicyError('spawn_failed', started.reason);
      }
      if (!this.stillAdmitting(launch, localAbort, deadlineAt)) {
        const cleanup = await owned.close();
        if (!cleanup.released) {
          throw new IsolationPolicyError(
            'cleanup_failed',
            `aborted spawn leaked containment (${cleanup.reason ?? 'unknown'})`
          );
        }
        throw this.admissionError(launch, localAbort, deadlineAt);
      }
      owned.armWallClock(normalized.limits.wallClockMs);
      return owned;
    } finally {
      if (!handedToChild) {
        rmSync(scratch, { recursive: true, force: true });
        if (proxy) {
          this.proxies.delete(proxy);
          await proxy.close();
        }
      }
    }
  }
}

/**
 * Wraps the confined argv in the launcher shell so RLIMIT_CPU / RLIMIT_NPROC
 * are set with setrlimit before exec. rlimits survive exec, so sandbox-exec
 * and the agent binary inherit them; the shell never forks (exec "$@").
 */
export function wrapWithResourceLimits(
  argv: readonly string[],
  limits: NormalizedStdioProfile['limits']
): string[] {
  const statements: string[] = [];
  if (limits.cpuSeconds !== null) statements.push(`ulimit -t ${limits.cpuSeconds}`);
  if (limits.maxProcesses !== null) statements.push(`ulimit -u ${limits.maxProcesses}`);
  if (statements.length === 0) return [...argv];
  const script = `${statements.join(' && ')} && exec "$@"`;
  return [RLIMIT_LAUNCHER, '-c', script, 'keeco-rlimit', ...argv];
}

// ---- host-owned egress proxy ------------------------------------------------

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

type EgressAdmission =
  | { readonly ok: true; readonly address: string; readonly target: EgressTarget }
  | { readonly ok: false; readonly reason: string };

/**
 * Minimal CONNECT + absolute-form forward proxy bound to 127.0.0.1. The
 * Seatbelt profile lets the child reach only this port, and this proxy admits
 * only approved `{host, port, protocol}` targets: `https` via CONNECT (opaque
 * TLS end-to-end, the proxy never sees or adds credentials), `http` via
 * forwarded requests that are never followed on redirect — every hop the
 * client takes is re-admitted here. Hostnames are resolved proxy-side and the
 * connection goes to the resolved address, so DNS cannot rebind between
 * check and connect; hostnames resolving to loopback/link-local/unspecified/
 * multicast are refused unless the allowlist names that IP literal itself.
 * A loopback listener is reachable by any same-user process, so this is a
 * containment path, not an authentication boundary. The opt-in model relay
 * additionally requires a fresh proxy credential and admits only its fixed
 * virtual endpoint/model; it injects the upstream key in host memory.
 */
export class EgressProxy {
  private readonly sockets = new Set<Socket | Duplex>();
  private closing: Promise<void> | null = null;
  readonly authorization: string | undefined;

  private constructor(
    private readonly server: Server,
    readonly port: number,
    private readonly targets: readonly EgressTarget[],
    private readonly onEvent: (event: EgressEvent) => void,
    private readonly modelRelay?: IsolatedModelRelay,
    private readonly openHttpsTunnel?: (host: string) => Promise<Socket>
  ) {
    this.authorization = modelRelay ? randomBytes(32).toString('hex') : undefined;
  }

  static async start(
    targets: readonly EgressTarget[],
    onEvent: (event: EgressEvent) => void,
    modelRelay?: IsolatedModelRelay,
    openHttpsTunnel?: (host: string) => Promise<Socket>
  ): Promise<EgressProxy> {
    const server = createServer();
    server.maxConnections = PROXY_MAX_CONNECTIONS;
    server.headersTimeout = PROXY_HEADERS_TIMEOUT_MS;
    server.requestTimeout = PROXY_HEADERS_TIMEOUT_MS * 2;
    server.keepAliveTimeout = 5_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new IsolationPolicyError('spawn_failed', 'egress proxy did not bind a TCP port');
    }
    const proxy = new EgressProxy(
      server,
      address.port,
      targets,
      onEvent,
      modelRelay,
      openHttpsTunnel
    );
    proxy.attach();
    return proxy;
  }

  private attach(): void {
    const { server } = this;
    server.on('connection', (socket: Socket) => this.track(socket));
    server.on('error', () => undefined);
    server.on('clientError', (_error, socket) => {
      try {
        socket.destroy();
      } catch {
        // Already gone.
      }
    });
    server.on('request', (req, res) => {
      void this.forward(req, res);
    });
    server.on('connect', (req, socket, head) => {
      void this.tunnel(req, socket, head);
    });
    server.on('upgrade', (req, socket) => {
      this.onEvent({
        decision: 'refused',
        method: req.method ?? 'UPGRADE',
        host: '',
        port: 0,
        reason: 'upgrade_not_supported'
      });
      this.refuseRaw(socket, 'upgrade_not_supported');
    });
  }

  private track(socket: Socket | Duplex): void {
    this.sockets.add(socket);
    if ('setTimeout' in socket && typeof socket.setTimeout === 'function') {
      socket.setTimeout(PROXY_IDLE_MS, () => socket.destroy());
    }
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);
  }

  private async admit(
    kind: 'forward' | 'connect',
    hostRaw: string,
    port: number
  ): Promise<EgressAdmission> {
    const host = normalizeEgressHost(hostRaw);
    if (host.length === 0 || !Number.isInteger(port) || port < 1 || port > 65_535) {
      return { ok: false, reason: 'malformed_target' };
    }
    const wanted: EgressProtocol = kind === 'connect' ? 'https' : 'http';
    const target = this.targets.find((item) => item.host === host && item.port === port);
    if (!target) return { ok: false, reason: 'target_not_allowlisted' };
    if (target.protocol !== wanted) {
      return {
        ok: false,
        reason:
          kind === 'connect' ? 'connect_requires_https_target' : 'forward_requires_http_target'
      };
    }
    // Optional trusted transport resolves the already allowlisted HTTPS target.
    if (this.openHttpsTunnel && kind === 'connect') return { ok: true, address: host, target };
    // Literal IP targets are explicit operator allowlist entries, not DNS answers.
    if (isIP(host) !== 0) return { ok: true, address: host, target };
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await lookup(host, { all: true, verbatim: true });
    } catch {
      return { ok: false, reason: 'dns_failed' };
    }
    if (addresses.length === 0) return { ok: false, reason: 'dns_failed' };
    if (addresses.some((entry) => isRefusedResolvedAddress(entry.address))) {
      return { ok: false, reason: 'resolved_address_refused' };
    }
    return { ok: true, address: addresses[0]!.address, target };
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    let url: URL | null = null;
    if (req.url && /^https?:\/\//i.test(req.url)) {
      try {
        url = new URL(req.url);
      } catch {
        url = null;
      }
    }
    if (!url) {
      this.onEvent({
        decision: 'refused',
        method,
        host: '',
        port: 0,
        reason: 'absolute_form_required'
      });
      this.refuse(res, 'absolute_form_required');
      return;
    }
    if (this.modelRelay) {
      await this.forwardModel(req, res, url);
      return;
    }
    const host = url.hostname;
    const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
    if (url.protocol === 'https:') {
      this.onEvent({ decision: 'refused', method, host, port, reason: 'https_requires_connect' });
      this.refuse(res, 'https_requires_connect');
      return;
    }
    const admission = await this.admit('forward', host, port);
    if (!admission.ok) {
      this.onEvent({ decision: 'refused', method, host, port, reason: admission.reason });
      this.refuse(res, admission.reason);
      return;
    }
    this.onEvent({ decision: 'allowed', method, host, port, reason: null });
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name)) continue;
      headers[name] = value;
    }
    headers['host'] = url.host;
    headers['connection'] = 'close';
    const upstream = httpRequest({
      host: admission.address,
      port,
      method,
      path: `${url.pathname}${url.search}`,
      headers,
      setHost: false
    });
    upstream.setTimeout(PROXY_IDLE_MS, () => upstream.destroy());
    upstream.once('socket', (socket) => this.track(socket));
    upstream.once('response', (response) => {
      const outHeaders: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(response.headers)) {
        if (value === undefined || HOP_BY_HOP.has(name)) continue;
        outHeaders[name] = value;
      }
      // Redirects are returned verbatim, never followed: the client's next
      // request comes back through admit() with the new target.
      res.writeHead(response.statusCode ?? 502, outHeaders);
      response.pipe(res);
      response.once('error', () => res.destroy());
    });
    upstream.once('error', () => {
      if (!res.headersSent) this.refuse(res, 'upstream_unreachable', 502);
      else res.destroy();
    });
    req.pipe(upstream);
    req.once('error', () => upstream.destroy());
    res.once('close', () => upstream.destroy());
  }

  /** The opaque proxy credential lives in the child's environment, never in its
   * model config. Only this fixed model/path can spend the host-owned API key. */
  private async forwardModel(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    authenticatedTunnel = false
  ): Promise<void> {
    const expected = Buffer.from(
      `Basic ${Buffer.from(`keeco:${this.authorization}`).toString('base64')}`
    );
    const supplied = Buffer.from(String(req.headers['proxy-authorization'] ?? ''));
    if (
      (!authenticatedTunnel &&
        (expected.length !== supplied.length || !timingSafeEqual(expected, supplied))) ||
      req.method !== 'POST' ||
      url.href !== 'http://keeco-model.invalid/v1/chat/completions'
    ) {
      this.refuse(res, 'model_relay_denied');
      return;
    }
    const relay = this.modelRelay!;
    const endpoint = new URL(`${versionedRelayBase(relay.baseUrl)}/chat/completions`);
    if (
      !['http:', 'https:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    ) {
      this.refuse(res, 'invalid_model_endpoint');
      return;
    }
    const port = Number(endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80));
    const admission = await this.admit(
      endpoint.protocol === 'https:' ? 'connect' : 'forward',
      endpoint.hostname,
      port
    );
    if (!admission.ok) {
      this.refuse(res, admission.reason);
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) {
          this.refuse(res, 'model_body_limit', 413);
          req.destroy();
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks);
      const message = JSON.parse(body.toString('utf8')) as { model?: unknown; tools?: unknown };
      if (message.model !== relay.model) {
        this.refuse(res, 'model_not_authorized');
        return;
      }
      if (
        relay.allowedTools &&
        message.tools !== undefined &&
        (!Array.isArray(message.tools) ||
          message.tools.some((tool: unknown) => {
            if (!tool || typeof tool !== 'object') return true;
            const fn = (tool as { function?: { name?: unknown } }).function;
            return typeof fn?.name !== 'string' || !relay.allowedTools!.includes(fn.name);
          }))
      ) {
        this.refuse(res, 'model_tool_set_not_authorized');
        return;
      }
      this.onEvent({
        decision: 'allowed',
        method: 'POST',
        host: endpoint.hostname,
        port,
        reason: 'host_model_relay'
      });
      const request = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
      const upstream = request({
        hostname: admission.address,
        port,
        servername: endpoint.hostname,
        path: endpoint.pathname,
        method: 'POST',
        headers: {
          host: endpoint.host,
          authorization: `Bearer ${relay.apiKey}`,
          'content-type': 'application/json',
          'content-length': String(body.length),
          connection: 'close'
        }
      });
      upstream.setTimeout(PROXY_IDLE_MS, () => upstream.destroy());
      upstream.once('socket', (socket) => this.track(socket));
      upstream.once('response', (response) => {
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
          response.destroy();
          this.refuse(res, 'model_service_rejected', 502);
          return;
        }
        res.writeHead(response.statusCode, {
          'content-type': response.headers['content-type'] ?? 'application/json'
        });
        response.pipe(res);
        response.once('error', () => res.destroy());
      });
      upstream.once('error', () => {
        if (!res.headersSent) this.refuse(res, 'model_service_unreachable', 502);
        else res.destroy();
      });
      res.once('close', () => upstream.destroy());
      upstream.end(body);
    } catch {
      if (!res.headersSent) this.refuse(res, 'invalid_model_request');
      else res.destroy();
    }
  }

  private async tunnel(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    this.track(socket);
    if (this.modelRelay) {
      const expected = Buffer.from(
        `Basic ${Buffer.from(`keeco:${this.authorization}`).toString('base64')}`
      );
      const supplied = Buffer.from(String(req.headers['proxy-authorization'] ?? ''));
      if (
        req.url !== 'keeco-model.invalid:80' ||
        expected.length !== supplied.length ||
        !timingSafeEqual(expected, supplied)
      ) {
        this.refuseRaw(socket, 'model_relay_denied');
        return;
      }
      // Undici tunnels even cleartext HTTP. Terminate that one virtual tunnel
      // in a fresh HTTP parser; it can never connect to a client-chosen target.
      const parser = createServer((request, response) => {
        if (
          request.headers.host !== 'keeco-model.invalid' &&
          request.headers.host !== 'keeco-model.invalid:80'
        ) {
          this.refuse(response, 'model_relay_denied');
          return;
        }
        const url = URL.parse(request.url ?? '', 'http://keeco-model.invalid');
        if (!url) {
          this.refuse(response, 'model_relay_denied');
          return;
        }
        void this.forwardModel(request, response, url, true);
      });
      parser.headersTimeout = PROXY_HEADERS_TIMEOUT_MS;
      parser.requestTimeout = PROXY_HEADERS_TIMEOUT_MS * 2;
      parser.on('clientError', (_error, connection) => connection.destroy());
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      parser.emit('connection', socket);
      if (head.length) socket.unshift(head);
      return;
    }
    const parsed = parseAuthority(req.url ?? '');
    if (!parsed) {
      this.onEvent({
        decision: 'refused',
        method: 'CONNECT',
        host: '',
        port: 0,
        reason: 'malformed_target'
      });
      this.refuseRaw(socket, 'malformed_target');
      return;
    }
    const admission = await this.admit('connect', parsed.host, parsed.port);
    if (!admission.ok) {
      this.onEvent({
        decision: 'refused',
        method: 'CONNECT',
        host: parsed.host,
        port: parsed.port,
        reason: admission.reason
      });
      this.refuseRaw(socket, admission.reason);
      return;
    }
    if (socket.destroyed) return;
    this.onEvent({
      decision: 'allowed',
      method: 'CONNECT',
      host: parsed.host,
      port: parsed.port,
      reason: null
    });
    let upstream: Socket;
    try {
      upstream = this.openHttpsTunnel
        ? await this.openHttpsTunnel(admission.target.host)
        : netConnect({ host: admission.address, port: parsed.port });
    } catch {
      this.refuseRaw(socket, 'upstream_unreachable', 502);
      return;
    }
    if (socket.destroyed || this.closing) {
      upstream.destroy();
      return;
    }
    this.track(upstream);
    const connected = () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    };
    if (this.openHttpsTunnel) connected();
    else upstream.once('connect', connected);
    upstream.once('error', () => {
      if (!upstream.connecting) {
        socket.destroy();
        return;
      }
      this.refuseRaw(socket, 'upstream_unreachable', 502);
    });
    upstream.once('close', () => socket.destroy());
    socket.once('close', () => upstream.destroy());
  }

  private refuse(res: ServerResponse, reason: string, status = 403): void {
    const body = `egress_refused: ${reason}\n`;
    try {
      res.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(Buffer.byteLength(body)),
        connection: 'close'
      });
      res.end(body);
    } catch {
      res.destroy();
    }
  }

  private refuseRaw(socket: Duplex, reason: string, status = 403): void {
    const body = `egress_refused: ${reason}\n`;
    const text = status === 502 ? 'Bad Gateway' : 'Forbidden';
    try {
      socket.end(
        `HTTP/1.1 ${status} ${text}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`
      );
    } catch {
      socket.destroy();
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = new Promise<void>((resolve) => {
      const done = (): void => resolve();
      const timer = setTimeout(done, 1_000);
      timer.unref();
      this.server.close(() => {
        clearTimeout(timer);
        done();
      });
      if (typeof this.server.closeAllConnections === 'function') this.server.closeAllConnections();
      for (const socket of this.sockets) {
        try {
          socket.destroy();
        } catch {
          // Already gone.
        }
      }
      this.sockets.clear();
    });
    return this.closing;
  }
}

function parseAuthority(authority: string): { host: string; port: number } | null {
  const value = authority.trim();
  if (value.length === 0) return null;
  let host: string;
  let portText: string;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0 || value[end + 1] !== ':') return null;
    host = value.slice(1, end);
    portText = value.slice(end + 2);
  } else {
    const colon = value.lastIndexOf(':');
    if (colon < 0) return null;
    host = value.slice(0, colon);
    portText = value.slice(colon + 1);
  }
  if (!/^\d{1,5}$/.test(portText) || host.length === 0) return null;
  const port = Number(portText);
  if (port < 1 || port > 65_535) return null;
  return { host, port };
}

/**
 * Loopback, unspecified, link-local, multicast, and cloud metadata endpoints
 * are never valid DNS answers for an approved hostname.
 */
export function isRefusedResolvedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isRefusedIpv4(address);
  if (family === 6) {
    const groups = parseIpv6Groups(address);
    if (!groups) return true;
    const [h0, h1, h2, h3, h4, h5, h6, h7] = groups;
    // Unspecified (::), loopback (::1), and deprecated IPv4-compatible (::/96).
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
    // IPv4-mapped (::ffff:0:0/96): delegate to IPv4 rules in both hex and dotted forms.
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
      return isRefusedIpv4Bytes(h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff);
    }
    // IPv4-translated (::ffff:0:0:0/96, RFC 2765).
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return true;
    // NAT64 well-known prefix (64:ff9b::/96, RFC 6052): check embedded IPv4.
    if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      return isRefusedIpv4Bytes(h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff);
    }
    // 6to4 (2002::/16, RFC 3056): check embedded IPv4 in groups 1..2.
    if (h0 === 0x2002) {
      return isRefusedIpv4Bytes(h1 >> 8, h1 & 0xff, h2 >> 8, h2 & 0xff);
    }
    // Teredo tunneling (2001::/32, RFC 4380).
    if (h0 === 0x2001 && h1 === 0) return true;
    // Link-local (fe80::/10) and deprecated site-local (fec0::/10).
    if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
    // Multicast (ff00::/8).
    if ((h0 & 0xff00) === 0xff00) return true;
    // Documentation (3fff::/20, RFC 9637).
    if (h0 === 0x3fff && (h1 & 0xf000) === 0) return true;
    // AWS EC2 IPv6 IMDS (fd00:ec2::254/128).
    if (
      h0 === 0xfd00 &&
      h1 === 0x0ec2 &&
      h2 === 0 &&
      h3 === 0 &&
      h4 === 0 &&
      h5 === 0 &&
      h6 === 0 &&
      h7 === 0x0254
    ) {
      return true;
    }
    return false;
  }
  return true;
}

function parseIpv6Groups(
  address: string
): [number, number, number, number, number, number, number, number] | null {
  let canonical: string;
  try {
    canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const halves = canonical.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const raw = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (raw.length !== 8) return null;
  const groups = raw.map((part) => Number.parseInt(part, 16));
  if (groups.some((part) => !Number.isInteger(part) || part < 0 || part > 0xffff)) return null;
  return groups as [number, number, number, number, number, number, number, number];
}

function isRefusedIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return true;
  }
  const [a, b, c, d] = parts as [number, number, number, number];
  return isRefusedIpv4Bytes(a, b, c, d);
}

function isRefusedIpv4Bytes(a: number, b: number, c: number, d: number): boolean {
  if (a === 127) return true;
  if (a === 0) return true;
  if (a === 169 && b === 254) return true;
  // Shared address space includes Alibaba Cloud IMDS.
  if (a === 100 && b >= 64 && b <= 127) return true;
  // Azure WireServer / IMDS.
  if (a === 168 && b === 63 && c === 129 && d === 16) return true;
  if (a >= 224) return true;
  return false;
}

class OwnedStdioChild implements OwnedStdioProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  private closing: Promise<CleanupResult> | null = null;
  private wallClockTimer: ReturnType<typeof setTimeout> | null = null;
  private exceededBy: ResourceLimitExceeded | null = null;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(
    private readonly child: ChildProcess,
    readonly pid: number,
    readonly principal: IsolatedPrincipal,
    private readonly scratch: string,
    readonly isolation: AppliedIsolation,
    private readonly onReleased: () => Promise<void>,
    private readonly exitTimeoutMs?: number
  ) {
    this.stdin = child.stdin!;
    this.stdout = child.stdout!;
    this.stderr = child.stderr!;
    this.exitPromise = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
        this.disarmWallClock();
        // SIGXCPU is only read as a CPU-limit kill when RLIMIT_CPU was really
        // applied to this child; otherwise it is an ordinary signal exit.
        if (
          signal === 'SIGXCPU' &&
          this.exceededBy === null &&
          (this.isolation.limits?.cpuSeconds ?? null) !== null
        ) {
          this.exceededBy = 'cpu_time';
        }
        resolve({ code, signal });
      });
    });
  }

  get exceeded(): ResourceLimitExceeded | null {
    return this.exceededBy;
  }

  /** Host-enforced wall clock: past the budget the child is really killed. */
  armWallClock(wallClockMs: number | null): void {
    if (wallClockMs === null || this.child.exitCode !== null || this.child.signalCode !== null) {
      return;
    }
    this.wallClockTimer = setTimeout(() => {
      this.wallClockTimer = null;
      this.exceededBy = 'wall_clock';
      void this.close();
    }, wallClockMs);
    this.wallClockTimer.unref();
  }

  private disarmWallClock(): void {
    if (this.wallClockTimer) {
      clearTimeout(this.wallClockTimer);
      this.wallClockTimer = null;
    }
  }

  wait(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.exitTimeoutMs === undefined) return this.exitPromise;
    const budget = this.exitTimeoutMs;
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        void this.close().finally(() => {
          reject(
            new IsolationPolicyError('wait_timeout', `stdio child did not exit within ${budget}ms`)
          );
        });
      }, budget);
      timer.unref();
      this.exitPromise.then((result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  async close(): Promise<CleanupResult> {
    if (this.closing) return this.closing;
    this.closing = this.performClose();
    return this.closing;
  }

  private async performClose(): Promise<CleanupResult> {
    this.disarmWallClock();
    try {
      this.stdin.end();
    } catch {
      // Already closed.
    }
    const result = await terminateProcessGroup(this.child);
    let scratchRemoved = true;
    try {
      rmSync(this.scratch, { recursive: true, force: true });
    } catch {
      scratchRemoved = false;
    }
    // Proxy teardown is part of releasing this child; a proxy that outlives
    // its child would keep an approved egress path open with nobody owning it.
    let proxyClosed = true;
    try {
      await this.onReleased();
    } catch {
      proxyClosed = false;
    }
    if (result.released && (!scratchRemoved || !proxyClosed)) {
      return {
        ...result,
        released: false,
        reason: !scratchRemoved ? 'scratch_unremoved' : 'egress_proxy_unclosed'
      };
    }
    return result;
  }
}

function mergeAbort(first: AbortSignal | undefined, second: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  if (first?.aborted || second.aborted) {
    controller.abort();
    return controller.signal;
  }
  first?.addEventListener('abort', abort, { once: true });
  second.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

async function resolveCredentials(
  injector: CredentialInjector,
  names: readonly string[],
  signal: AbortSignal
): Promise<Readonly<Record<string, string>>> {
  if (names.length === 0) return {};
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (): void => {
      if (settled) return;
      settled = true;
      reject(
        new IsolationPolicyError('aborted', 'stdio spawn aborted during credential resolution')
      );
    };
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener('abort', fail, { once: true });
    injector.resolve(names, signal).then(
      (value) => {
        signal.removeEventListener('abort', fail);
        if (settled) return;
        if (signal.aborted) fail();
        else {
          settled = true;
          resolve(value);
        }
      },
      (error: unknown) => {
        signal.removeEventListener('abort', fail);
        if (settled) return;
        settled = true;
        reject(error);
      }
    );
  });
}

function attachBoundedStderr(child: ChildProcess, onLine: (line: string) => void): void {
  const stream = child.stderr;
  if (!stream) return;
  let buffer = '';
  let seen = 0;
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    seen += Buffer.byteLength(chunk);
    if (seen > STDERR_BUDGET) {
      if (seen - Buffer.byteLength(chunk) <= STDERR_BUDGET)
        onLine('stderr budget exhausted; further output suppressed');
      return;
    }
    buffer = (buffer + chunk).slice(-STDERR_BUDGET);
    const newline = buffer.lastIndexOf('\n');
    if (newline >= 0) {
      const emit = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      for (const line of emit.split('\n')) {
        if (line.length > 0) onLine(redactDiagnostic(line));
      }
    }
  });
  stream.on('end', () => {
    if (buffer.length > 0) onLine(redactDiagnostic(buffer));
  });
  stream.on('error', () => undefined);
}

async function waitForSpawn(
  child: ChildProcess,
  timeoutMs: number
): Promise<{ ok: true } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { ok: true } | { ok: false; reason: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, reason: `stdio child did not spawn within ${timeoutMs}ms` });
    }, timeoutMs);
    child.once('spawn', () => finish({ ok: true }));
    child.once('error', (error) => finish({ ok: false, reason: clip(error.message, 160) }));
    if (child.pid !== undefined && (child.stdin?.writable === true || child.exitCode !== null)) {
      finish({ ok: true });
    }
  });
}

/**
 * Thin ACP-shaped host surface. Protocol packages adapt this; bootstrap must
 * not treat isolation: 'os-isolated' as a claim unless this constructor ran
 * probePlatformIsolation and spawn used IsolatedStdioHost.
 */
export interface OsIsolatedAgentHostPort {
  readonly isolation: 'os-isolated';
  readonly capabilities: PlatformIsolationCapabilities;
  spawn(config: {
    readonly command: string;
    readonly args: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly cwd?: string;
    /**
     * Named credentials to inject for this child; must be a subset of the
     * config's approved `credentialRefs` (`credential_scope` otherwise).
     * Omitted ⇒ every approved name is requested.
     */
    readonly envRefs?: readonly string[];
  }): Promise<{
    readonly stdin: Writable;
    readonly stdout: Readable;
    readonly stderr: Readable;
    readonly pid: number | null;
    readonly isolation: AppliedIsolation;
    readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
    killTree(): Promise<void>;
  }>;
  /** Closes every child and egress proxy this port's host owns. */
  close?(): Promise<void>;
}

/**
 * Validated composition config for the production factory. Comes from the
 * bootstrap's validated YAML/business records — never from the process environment.
 */
export interface OsIsolatedAgentHostConfig {
  readonly principal: IsolatedPrincipal;
  readonly workspace: IsolatedWorkspaceRoots;
  readonly profile?: IsolationProfileRequest;
  readonly credentials?: CredentialInjector;
  /**
   * Approved credential names the injector may be asked for (e.g. the model
   * API key the external agent needs). Values never appear in config; they
   * are resolved by name at spawn and reach only the child's environment.
   */
  readonly credentialRefs?: readonly string[];
  /** Pins the approved executable; a digest mismatch refuses the spawn. */
  readonly executableSha256?: string;
  readonly denyReadPaths?: readonly string[];
  readonly allowedEnvKeys?: readonly string[];
  readonly onStderr?: (line: string) => void;
  readonly onEgress?: (event: EgressEvent) => void;
  readonly startTimeoutMs?: number;
  readonly exitTimeoutMs?: number;
}

/** Test seam only: the platform probe the factory consults before building a host. */
export interface OsIsolatedAgentHostDeps {
  readonly probe?: () => PlatformIsolationCapabilities;
}

const CREDENTIAL_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;

function validateCredentialRefs(refs: readonly string[] | undefined): readonly string[] {
  if (refs === undefined) return [];
  if (!Array.isArray(refs)) {
    throw new IsolationPolicyError('invalid_args', 'credentialRefs must be an array of names');
  }
  const unique = new Set<string>();
  for (const name of refs) {
    if (typeof name !== 'string' || !CREDENTIAL_NAME.test(name)) {
      throw new IsolationPolicyError(
        'invalid_args',
        'credential names must be environment-style identifiers (A-Z, 0-9, _)'
      );
    }
    if (name === 'PATH' || name === 'NODE_OPTIONS' || name === 'HOME' || name === 'TMPDIR') {
      throw new IsolationPolicyError(
        'invalid_args',
        `credential name ${name} is reserved and never injected`
      );
    }
    unique.add(name);
  }
  return [...unique];
}

/**
 * Production composition entry. Refuses to build a host on Linux, Windows or
 * a macOS without `/usr/bin/sandbox-exec` with `platform_unsupported`; an
 * `os-isolated` label is only returned where the probe proved the adapter.
 */
export function createOsIsolatedAgentHost(
  input: OsIsolatedAgentHostConfig,
  deps: OsIsolatedAgentHostDeps = {}
): OsIsolatedAgentHostPort {
  if (!input || typeof input !== 'object') {
    throw new IsolationPolicyError('invalid_args', 'host config must be an object');
  }
  if (!input.principal || typeof input.principal.tenantId !== 'string') {
    throw new IsolationPolicyError('invalid_args', 'host config requires a principal');
  }
  if (!input.workspace || typeof input.workspace.root !== 'string') {
    throw new IsolationPolicyError('invalid_args', 'host config requires workspace.root');
  }
  const approvedRefs = validateCredentialRefs(input.credentialRefs);
  if (approvedRefs.length > 0 && !input.credentials) {
    throw new IsolationPolicyError(
      'invalid_args',
      'credentialRefs were approved but no CredentialInjector was supplied'
    );
  }
  if (input.executableSha256 !== undefined && !/^[0-9a-f]{64}$/i.test(input.executableSha256)) {
    throw new IsolationPolicyError(
      'invalid_args',
      'executableSha256 must be a 64-character hex SHA-256'
    );
  }
  const capabilities = (deps.probe ?? probePlatformIsolation)();
  if (!capabilities.osIsolation || capabilities.adapter !== 'macos-seatbelt') {
    throw new IsolationPolicyError(
      'platform_unsupported',
      `no verified OS isolation adapter on ${capabilities.platform} (${
        capabilities.platform === 'darwin'
          ? 'sandbox-exec missing'
          : 'only macOS Seatbelt is implemented'
      }); refusing to construct an os-isolated host`
    );
  }
  const host = new IsolatedStdioHost({
    ...(input.credentials ? { credentials: input.credentials } : {}),
    ...(input.onStderr ? { onStderr: input.onStderr } : {}),
    ...(input.onEgress ? { onEgress: input.onEgress } : {})
  });
  const profile: IsolationProfileRequest = input.profile ?? {
    id: STDIO_PROFILE_ID,
    version: STDIO_PROFILE_VERSION,
    network: 'none'
  };
  // Fail early on an unsupported profile so bootstrap sees it at composition.
  assertStdioProfile({
    id: profile.id,
    version: profile.version,
    ...(profile.network !== undefined ? { network: profile.network } : {}),
    ...(profile.cpu !== undefined ? { cpu: profile.cpu } : {}),
    ...(profile.memoryBytes !== undefined ? { memoryBytes: profile.memoryBytes } : {}),
    ...(profile.limits !== undefined ? { limits: profile.limits } : {})
  });
  return {
    isolation: 'os-isolated',
    capabilities: host.capabilities,
    close: () => host.close(),
    async spawn(config) {
      if (config.env && Object.keys(config.env).length > 0) {
        const allowed = new Set(input.allowedEnvKeys ?? []);
        for (const key of Object.keys(config.env)) {
          if (!allowed.has(key)) {
            throw new IsolationPolicyError(
              'env_refused',
              `stdio host refuses unapproved env key ${key}; credentials inject by name, the host environment is never inherited`
            );
          }
        }
      }
      let envRefs: readonly string[] = approvedRefs;
      if (config.envRefs !== undefined) {
        const requested = validateCredentialRefs(config.envRefs);
        const approved = new Set(approvedRefs);
        for (const name of requested) {
          if (!approved.has(name)) {
            throw new IsolationPolicyError(
              'credential_scope',
              `credential ${name} is not in the host's approved credentialRefs`
            );
          }
        }
        envRefs = requested;
      }
      const owned = await host.spawn({
        executable: config.command,
        args: config.args,
        profile,
        principal: input.principal,
        workspace: {
          root: input.workspace.root,
          ...(input.workspace.protectProject !== undefined
            ? { protectProject: input.workspace.protectProject }
            : {}),
          ...(input.workspace.extraReadRoots
            ? { extraReadRoots: input.workspace.extraReadRoots }
            : {}),
          ...(input.workspace.extraWriteRoots
            ? { extraWriteRoots: input.workspace.extraWriteRoots }
            : {})
        },
        ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
        ...(config.env ? { allowedEnv: config.env } : {}),
        ...(envRefs.length > 0 ? { envRefs } : {}),
        ...(input.denyReadPaths ? { denyReadPaths: input.denyReadPaths } : {}),
        ...(input.executableSha256 !== undefined
          ? { executableSha256: input.executableSha256 }
          : {}),
        ...(input.startTimeoutMs !== undefined ? { startTimeoutMs: input.startTimeoutMs } : {}),
        ...(input.exitTimeoutMs !== undefined ? { exitTimeoutMs: input.exitTimeoutMs } : {})
      });
      return {
        stdin: owned.stdin,
        stdout: owned.stdout,
        stderr: owned.stderr,
        pid: owned.pid,
        isolation: owned.isolation,
        exit: owned.wait(),
        async killTree() {
          const cleanup = await owned.close();
          if (!cleanup.released) {
            throw new IsolationPolicyError(
              'cleanup_failed',
              `stdio close did not confirm containment (${cleanup.reason ?? 'unknown'}) remaining=${cleanup.remainingPids.join(',')}`
            );
          }
        }
      };
    }
  };
}
