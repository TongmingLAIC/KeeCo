import { desktopOriginalChunkBytes, type DesktopOriginalFile } from '@keeco/contracts/desktop-host';
import {
  desktopOriginalFileSchema,
  systemCalendarRequest,
  systemCalendarReply,
  type SystemCalendarRequest,
  type SystemCalendarReply
} from '@keeco/contracts';
import { hostNetworkTarget, hostNetworkRoute, type HostNetworkRoute } from '@keeco/contracts';
import type {
  DeliverDesktopManagedFile,
  DesktopFileDelivery,
  DesktopFileReceipt,
  AgendaReminderBatch,
  AgendaReminderReceipt,
  MeetingLaunchReceipt
} from '@keeco/contracts';
/**
 * OS-keychain master-key port for the managed backend.
 *
 * The desktop host owns the OS keychain (Electron `safeStorage`). The backend
 * obtains the master key from the host over a private, authenticated channel —
 * never from argv, environment, YAML, the renderer or logs. SecretsBox remains
 * responsible for AES-256-GCM; this module only supplies key material.
 *
 * Failure semantics: if the channel is configured and the keychain cannot
 * serve a key, calls fail closed with a stable code. There is deliberately no
 * `allowDevFallback` path here.
 *
 * Only Node builtins and shared wire contracts are used here, so the API, CLI
 * worker and isolated acceptance runner can import this module without
 * pulling in Electron or desktop workspace code.
 */

import { readFile, stat } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { isAbsolute, basename } from 'node:path';
import { networkInterfaces } from 'node:os';
import { performance } from 'node:perf_hooks';

/** Must match apps/desktop/src/protocol.ts CONTROL_MAX_LINE_BYTES. */
const MAX_CONTROL_LINE_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_KEY_ID = 'master';
/** Must stay comfortably below AgendaNotifications.expire()'s 60_000ms lease across delayed pump ticks. */
const AGENDA_HEARTBEAT_REFRESH_MS = 20_000;
const DEFAULT_PROXY_CACHE_TTL_MS = 15_000;
const MAX_PROXY_CACHE_ENTRIES = 256;
const windowsHost = process.platform === 'win32';

function currentNetworkFingerprint(): string {
  const ifaces = networkInterfaces();
  return Object.keys(ifaces)
    .sort()
    .map((name) => {
      const addrs = (ifaces[name] ?? [])
        .map((addr) => `${addr.family}:${addr.address}:${addr.internal ? '1' : '0'}`)
        .sort()
        .join(',');
      return `${name}=${addrs}`;
    })
    .join(';');
}

export type HostKeyErrorCode =
  | 'host_key_unavailable'
  | 'host_key_not_found'
  | 'host_key_invalid_material'
  | 'host_key_decrypt_failed'
  | 'host_key_storage_failed'
  | 'host_control_options_incomplete'
  | 'host_control_handshake_unavailable'
  | 'host_control_handshake_failed'
  | 'host_control_closed'
  | 'host_control_timeout'
  | 'system_proxy_unavailable'
  | 'system_proxy_failed'
  | 'host_control_protocol_error';

export class HostKeyError extends Error {
  readonly code: HostKeyErrorCode;

  constructor(code: HostKeyErrorCode, message: string) {
    super(message);
    this.name = 'HostKeyError';
    this.code = code;
  }
}

export interface HostControlOptions {
  socketPath: string;
  handshakePath: string;
}

/** Reads `--host-control` and `--host-control-handshake`; null when neither is set. */
export function parseHostControlOptions(argv: readonly string[]): HostControlOptions | null {
  const socket = readFlag(argv, '--host-control');
  const handshake = readFlag(argv, '--host-control-handshake');
  if (!socket.present && !handshake.present) return null;
  if (socket.value === null || handshake.value === null) {
    throw new HostKeyError(
      'host_control_options_incomplete',
      'Both --host-control and --host-control-handshake are required.'
    );
  }
  return { socketPath: socket.value, handshakePath: handshake.value };
}

export interface HostControlTransport {
  request(
    op: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    options?: { resetOnTimeout: boolean }
  ): Promise<unknown>;
  close(): Promise<void>;
  readonly disposed?: boolean;
  connectionGeneration?(): number;
}

export interface SocketTransportOptions {
  socketPath: string;
  handshakePath: string;
  connectTimeoutMs?: number;
  /** Injected for tests; defaults to reading the 0600 nonce file. */
  nonceReader?: (path: string) => Promise<string>;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * One multiplexed connection to the host-control listener. Concurrent requests
 * share the authenticated handshake, then use ids to match overlapping replies.
 */
export class SocketHostControlTransport implements HostControlTransport {
  private readonly options: SocketTransportOptions;
  private socket: Socket | null = null;
  private connectPromise: Promise<void> | null = null;
  private buffer = '';
  private nextId = 0;
  private readonly pending = new Map<string, PendingRequest>();
  private closed = false;
  private incompatibleNonce: string | null = null;
  private connectionGen = 0;
  private readonly shutdown = new AbortController();

  constructor(options: SocketTransportOptions) {
    this.options = options;
  }

  connectionGeneration(): number {
    return this.connectionGen;
  }

  get disposed(): boolean {
    return this.closed;
  }

  async request(
    op: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    options?: { resetOnTimeout: boolean }
  ): Promise<unknown> {
    await this.ensureConnected();
    return this.send(op, body, timeoutMs, options?.resetOnTimeout);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.shutdown.abort(
      new HostKeyError('host_control_closed', 'The host-control channel was closed.')
    );
    this.resetSocket(
      this.socket,
      new HostKeyError('host_control_closed', 'The host-control channel was closed.')
    );
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed) {
      throw new HostKeyError('host_control_closed', 'The host-control channel was closed.');
    }
    // A socket exists while connect/hello are still pending. Only the complete
    // authenticated handshake authorizes requests to use that connection.
    if (this.connectPromise !== null) return this.connectPromise;
    if (this.socket !== null) {
      if (!this.socket.destroyed && this.socket.writable) return;
      this.resetSocket(
        this.socket,
        new HostKeyError('host_control_closed', 'The host-control channel closed unexpectedly.')
      );
    }
    const attempt = this.connect().finally(() => {
      if (this.connectPromise === attempt) {
        this.connectPromise = null;
      }
    });
    this.connectPromise = attempt;
    return attempt;
  }

  private async connect(): Promise<void> {
    let socket: Socket | null = null;
    try {
      const nonce = await this.readConnectionNonce();
      this.shutdown.signal.throwIfAborted();
      // A replacement host writes a new nonce. Do not reopen a channel to
      // the same host after it has advertised an incompatible protocol.
      if (nonce === this.incompatibleNonce) {
        throw new HostKeyError('host_control_closed', 'The host-control channel was closed.');
      }
      socket = createConnection({ path: this.options.socketPath });
      await this.waitForSocket(socket);
      const hello = await this.send(
        'hello',
        { nonce },
        this.options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS
      );
      if (
        hello === null ||
        typeof hello !== 'object' ||
        Array.isArray(hello) ||
        (hello as { protocol?: unknown }).protocol !== 1
      ) {
        this.incompatibleNonce = nonce;
        throw new HostKeyError(
          'host_control_protocol_error',
          'The desktop host speaks an incompatible control protocol.'
        );
      }
    } catch (error) {
      const hostError = asHostKeyError(error);
      this.resetSocket(socket, hostError);
      throw hostError;
    }
  }

  private readConnectionNonce(): Promise<string> {
    const signal = this.shutdown.signal;
    return new Promise<string>((resolve, reject) => {
      const abort = () => {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      signal.addEventListener('abort', abort, { once: true });
      void this.readNonce().then(
        (value) => {
          signal.removeEventListener('abort', abort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', abort);
          reject(error);
        }
      );
    });
  }

  private waitForSocket(socket: Socket): Promise<void> {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.setNoDelay(true);
    socket.on('data', (chunk: string) => {
      if (this.socket === socket) this.onData(chunk);
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      this.resetSocket(
        socket,
        new HostKeyError(
          error.code === 'ENOENT' ? 'host_key_unavailable' : 'host_control_closed',
          'The host-control channel is not reachable.'
        )
      );
    });
    socket.on('close', () => {
      this.resetSocket(
        socket,
        new HostKeyError('host_control_closed', 'The host-control channel closed unexpectedly.')
      );
    });

    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('connect', connected);
        socket.off('error', failed);
        socket.off('close', closed);
      };
      const connected = () => {
        cleanup();
        resolve();
      };
      const failed = (error: Error) => {
        cleanup();
        reject(error);
      };
      const closed = () =>
        failed(
          new HostKeyError(
            'host_control_closed',
            'The host-control channel closed while connecting.'
          )
        );
      const timer = setTimeout(() => {
        failed(
          new HostKeyError(
            'host_control_timeout',
            'Connecting to the host-control channel timed out.'
          )
        );
      }, this.options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS);
      timer.unref?.();
      socket.once('connect', connected);
      socket.once('error', failed);
      socket.once('close', closed);
    });
  }

  private send(
    op: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    resetOnTimeout = false
  ): Promise<unknown> {
    const socket = this.socket;
    if (this.closed || socket === null || socket.destroyed) {
      return Promise.reject(
        new HostKeyError('host_control_closed', 'The host-control channel is not connected.')
      );
    }
    this.nextId += 1;
    const id = `req-${this.nextId}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new HostKeyError(
          'host_control_timeout',
          'The host-control request timed out.'
        );
        this.pending.delete(id);
        reject(error);
        if (resetOnTimeout) this.resetSocket(socket, error);
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      socket.write(`${JSON.stringify({ v: 1, id, op, ...body })}\n`);
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_CONTROL_LINE_BYTES * 2 && !this.buffer.includes('\n')) {
      this.resetSocket(
        this.socket,
        new HostKeyError('host_control_protocol_error', 'Host-control response exceeded the limit.')
      );
      return;
    }
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      this.handleLine(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.resetSocket(
        this.socket,
        new HostKeyError('host_control_protocol_error', 'Host-control response was not valid JSON.')
      );
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.resetSocket(
        this.socket,
        new HostKeyError(
          'host_control_protocol_error',
          'Host-control response has an unexpected shape.'
        )
      );
      return;
    }
    const record = parsed as Record<string, unknown>;
    const id = typeof record['id'] === 'string' ? record['id'] : null;
    const pending = id === null ? undefined : this.pending.get(id);
    if (pending === undefined) return;
    this.pending.delete(id ?? '');
    clearTimeout(pending.timer);
    if (record['ok'] === true) {
      pending.resolve(record['result']);
      return;
    }
    const error = record['error'];
    const rawCode =
      error !== null &&
      typeof error === 'object' &&
      typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'host_key_storage_failed';
    const code = mapHostControlCode(rawCode);
    pending.reject(new HostKeyError(code, hostControlMessage(code)));
  }

  private async readNonce(): Promise<string> {
    if (this.options.nonceReader !== undefined)
      return this.options.nonceReader(this.options.handshakePath);
    const info = await stat(this.options.handshakePath).catch(() => null);
    if (info === null || !info.isFile()) {
      throw new HostKeyError(
        'host_control_handshake_unavailable',
        'The host-control handshake file is missing; the desktop host is not running.'
      );
    }
    if (!windowsHost && (info.mode & 0o077) !== 0) {
      throw new HostKeyError(
        'host_control_handshake_unavailable',
        'The host-control handshake file is readable by other users.'
      );
    }
    const nonce = (await readFile(this.options.handshakePath, 'utf8')).trim();
    if (!/^[0-9a-f]{32,128}$/u.test(nonce)) {
      throw new HostKeyError(
        'host_control_handshake_unavailable',
        'The host-control handshake file is invalid.'
      );
    }
    return nonce;
  }

  private resetSocket(socket: Socket | null, error: Error): void {
    if (socket !== null) {
      // A late error or close from an old socket must not reject replacement requests.
      if (this.socket === socket) {
        this.rejectAll(error);
        this.finishSocket();
      }
      socket.destroy();
      return;
    }
    this.rejectAll(error);
    this.connectionGen += 1;
  }

  private finishSocket(): void {
    this.socket = null;
    this.buffer = '';
    this.connectionGen += 1;
  }

  private rejectAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

/** Key material port consumed by startup wiring (SecretsBox). */
export interface MasterKeyProvider {
  resolveMasterKey(): Promise<string>;
}

/**
 * A02's frozen neutral port (interfaces.md §3), duplicated structurally so
 * this module stays self-contained (the boundary guard forbids importing
 * workspace packages here). `HostKeyProvider` is assignable to the version
 * A02 lands in `@keeco/secrets`; no cast is needed at the wiring site.
 */
export type MasterKeyState = 'available' | 'locked' | 'missing' | 'unsupported';

export interface MasterKeyMaterial {
  keyId: string;
  /** Exactly 32 bytes. */
  key: Uint8Array;
}

export interface HostMasterKeyProvider {
  state(): Promise<MasterKeyState>;
  current(): Promise<MasterKeyMaterial>;
  /** Returns null when the key id was never stored; throws on a broken channel. */
  historical(keyId: string): Promise<MasterKeyMaterial | null>;
  rotate?(next: MasterKeyMaterial): Promise<void>;
  /**
   * Every stored key id except the active one, newest first — the same set
   * `resolveKeyRing()` returns, in the form `SecretsAccess.box()` consumes to
   * widen its keyring for a rotation window (secrets `HostMasterKeyProvider`
   * optional method; without it freshly rotated old rows may not decrypt
   * until the host migrates them).
   */
  retiredKeyIds?(): Promise<readonly string[]>;
}

export interface HostKeyProviderOptions {
  projectTransport?: () => HostControlTransport;
  proxyTransport?: HostControlTransport;
  createProxyTransport?: () => HostControlTransport;
  transport: HostControlTransport;
  keyId?: string;
  timeoutMs?: number;
  proxyCacheTtlMs?: number;
  /** Monotonic milliseconds for cache and reminder lease expiry. Defaults to performance.now(). */
  now?: () => number;
  /** Wall-clock milliseconds for suspend-resilient TTL expiry. Defaults to Date.now(). */
  wallNow?: () => number;
  /** Network interface digest for proxy cache invalidation on VPN/adapter changes. */
  networkFingerprint?: () => string;
}

interface AgendaSyncCacheEntry {
  serialized: string;
  hasItems: boolean;
  sentAt: number;
  wallSentAt: number;
  shownKeys: Set<string>;
}

/**
 * Reads the active key from the host vault. A missing entry is created once:
 * the host atomically provisions and reads its OS-keychain-protected entry. A failed store aborts startup.
 */
export class HostKeyProvider implements MasterKeyProvider, HostMasterKeyProvider {
  private readonly transport: HostControlTransport;
  private readonly proxyTransport: HostControlTransport | undefined;
  private readonly keyId: string;
  private readonly timeoutMs: number;
  private readonly proxyCacheTtlMs: number;
  private readonly monotonicNow: () => number;
  private readonly wallNow: () => number;
  private readonly readNetworkFingerprint: () => string;
  private closed = false;
  private agendaRemindersSupported: boolean | undefined;
  private systemProxySupported: boolean | undefined;
  private systemProxyProbeWork: Promise<void> | null = null;
  private proxyTransportBusy = false;
  private lastProxyConnGen = 0;
  private lastNetworkFingerprint: string | undefined;
  private proxyCacheEpoch = 0;
  private lastAgendaConnGen = 0;
  private agendaCache: AgendaSyncCacheEntry | null = null;
  private agendaSyncGen = 0;
  private readonly proxyCache = new Map<
    string,
    { route: HostNetworkRoute; expiresAt: number; wallExpiresAt: number }
  >();
  private readonly proxyInFlight = new Map<string, Promise<HostNetworkRoute>>();
  private readonly activeOverflowTransports = new Set<HostControlTransport>();

  constructor(private readonly options: HostKeyProviderOptions) {
    this.transport = options.transport;
    this.proxyTransport = options.proxyTransport;
    this.keyId = options.keyId ?? DEFAULT_KEY_ID;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.proxyCacheTtlMs = options.proxyCacheTtlMs ?? 0;
    this.monotonicNow = options.now ?? (() => performance.now());
    this.wallNow = options.wallNow ?? (() => Date.now());
    this.readNetworkFingerprint = options.networkFingerprint ?? currentNetworkFingerprint;
  }

  async resolveOriginalFile(token: string) {
    if (!/^fsel_[a-f0-9]{32}$/.test(token)) return null;
    const response = await this.transport.request('file.resolve', { token }, this.timeoutMs);
    const resolved = desktopOriginalFileSchema.safeParse(response);
    return resolved.success && !(resolved.data.pending && resolved.data.scopedGrant)
      ? resolved.data
      : null;
  }

  async confirmOriginalFile(token: string) {
    if (!/^fsel_[a-f0-9]{32}$/.test(token)) return null;
    const transport = this.options.projectTransport?.() ?? this.transport;
    try {
      const response = await transport.request('file.confirmOriginal', { token }, 180_000);
      const confirmed = desktopOriginalFileSchema.safeParse(response);
      return confirmed.success && !confirmed.data.pending ? confirmed.data : null;
    } finally {
      if (transport !== this.transport) await transport.close();
    }
  }

  async refreshOriginalFile(file: DesktopOriginalFile) {
    if (
      file.pending ||
      !file.scopedGrant ||
      Buffer.byteLength(JSON.stringify(file)) > MAX_CONTROL_LINE_BYTES - 256
    )
      return null;
    const response = await this.transport.request('file.refreshOriginal', { file }, this.timeoutMs);
    const refreshed = desktopOriginalFileSchema.safeParse(response);
    if (!refreshed.success) return null;
    const current = refreshed.data;
    return !current.pending &&
      current.scopedGrant &&
      current.path === file.path &&
      current.name === file.name &&
      current.parent &&
      (!file.parent ||
        (current.parent.dev === file.parent.dev && current.parent.ino === file.parent.ino))
      ? current
      : null;
  }

  async readOriginalChunk(file: DesktopOriginalFile, offset: number): Promise<Uint8Array> {
    const size = Number(file.original.size);
    if (
      file.pending ||
      !file.scopedGrant ||
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(size) ||
      offset < 0 ||
      offset >= size ||
      Buffer.byteLength(JSON.stringify(file)) > MAX_CONTROL_LINE_BYTES - 256
    )
      throw new HostKeyError('host_control_protocol_error', 'Invalid original file request.');
    const response = await this.transport.request(
      'file.readOriginalChunk',
      { file, offset },
      this.timeoutMs
    );
    const length = Math.min(desktopOriginalChunkBytes, size - offset);
    if (
      response &&
      typeof response === 'object' &&
      'offset' in response &&
      response.offset === offset &&
      'data' in response &&
      typeof response.data === 'string' &&
      response.data.length === Math.ceil(length / 3) * 4
    ) {
      const bytes = Buffer.from(response.data, 'base64');
      if (bytes.length === length && bytes.toString('base64') === response.data) return bytes;
    }
    throw new HostKeyError('host_control_protocol_error', 'Invalid original file data.');
  }

  async openManagedDocument(parts: string[], reveal: boolean): Promise<'opened' | 'revealed'> {
    const response = await this.transport.request(
      'file.openManaged',
      { parts, reveal },
      this.timeoutMs
    );
    if (
      response &&
      typeof response === 'object' &&
      'result' in response &&
      (response.result === 'opened' || response.result === 'revealed')
    )
      return response.result;
    throw new HostKeyError('host_control_protocol_error', 'Invalid local file result.');
  }

  async managedFileActions(): Promise<DesktopFileDelivery['action'][]> {
    const info = await this.transport.request('host.info', {}, this.timeoutMs);
    if (
      !info ||
      typeof info !== 'object' ||
      !('managedFileActions' in info) ||
      !Array.isArray(info.managedFileActions)
    )
      return [];
    return info.managedFileActions.filter((action): action is DesktopFileDelivery['action'] =>
      ['open', 'reveal', 'export', 'share'].includes(action)
    );
  }

  async deliverManagedFile(
    input: DesktopFileDelivery,
    authorize: Parameters<DeliverDesktopManagedFile>[1]
  ): Promise<DesktopFileReceipt> {
    const transport = this.options.projectTransport?.() ?? this.transport;
    const invalid = () =>
      new HostKeyError('host_control_protocol_error', 'Invalid desktop file receipt.');
    try {
      const prepared = await transport.request('file.deliverManaged', { ...input }, 180_000);
      if (!prepared || typeof prepared !== 'object' || !('status' in prepared)) throw invalid();
      if (prepared.status === 'cancelled' && (input.action !== 'reveal' || input.workspace))
        return { status: 'cancelled' };
      if (
        prepared.status !== 'prepared' ||
        !('token' in prepared) ||
        typeof prepared.token !== 'string' ||
        !/^[a-f0-9]{64}$/.test(prepared.token)
      )
        throw invalid();
      const token = prepared.token;
      return await authorize(async () => {
        const result = await transport.request('file.commitManaged', { token }, 180_000);
        if (result && typeof result === 'object' && 'status' in result) {
          const { status } = result;
          if (
            status === 'changed' ||
            ((status === 'exported' || status === 'conflict') && input.action === 'export') ||
            (status === 'revealed' && (input.action === 'open' || input.action === 'reveal')) ||
            (status === 'opened' && (input.action === 'open' || input.action === 'share'))
          )
            return { status };
        }
        throw invalid();
      });
    } finally {
      if (transport !== this.transport) await transport.close();
    }
  }

  async chooseProjectDirectory(): Promise<string | null> {
    // A native dialog may remain open while the normal vault channel serves requests.
    const transport = this.options.projectTransport?.() ?? this.transport;
    let result: unknown;
    try {
      result = await transport.request('project.choose', {}, 180_000);
    } finally {
      if (transport !== this.transport) await transport.close();
    }
    if (
      !result ||
      typeof result !== 'object' ||
      !('path' in result) ||
      (result.path !== null && typeof result.path !== 'string')
    )
      throw new HostKeyError('host_control_protocol_error', 'Invalid project selection.');
    return result.path as string | null;
  }

  async nativeComputer() {
    const info = await this.transport.request('host.info', {}, this.timeoutMs);
    if (!info || typeof info !== 'object' || !('nativeComputer' in info)) return null;
    const driver = info.nativeComputer;
    if (
      !driver ||
      typeof driver !== 'object' ||
      !('binaryPath' in driver) ||
      typeof driver.binaryPath !== 'string' ||
      !isAbsolute(driver.binaryPath) ||
      basename(driver.binaryPath) !== (windowsHost ? 'computer-use.exe' : 'computer-use') ||
      !('controllerPid' in driver) ||
      typeof driver.controllerPid !== 'number' ||
      !Number.isSafeInteger(driver.controllerPid) ||
      driver.controllerPid <= 0 ||
      !('sha256' in driver) ||
      typeof driver.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(driver.sha256)
    )
      return null;
    return {
      binaryPath: driver.binaryPath,
      sha256: driver.sha256,
      controllerPid: driver.controllerPid
    };
  }

  async nativeBrowserAvailable(): Promise<boolean> {
    const info = await this.transport.request('host.info', {}, this.timeoutMs);
    return (
      !!info && typeof info === 'object' && 'nativeBrowser' in info && info.nativeBrowser === true
    );
  }

  nativeBrowserRequest(input: import('@keeco/contracts').NativeBrowserRequest): Promise<unknown> {
    return this.transport.request('browser.native', { request: input }, 30_000);
  }

  async systemAudioAvailable(): Promise<boolean> {
    const info = await this.transport.request('host.info', {}, this.timeoutMs);
    return (
      !!info &&
      typeof info === 'object' &&
      'systemAudioCapture' in info &&
      info.systemAudioCapture === true
    );
  }

  async userTerminalsAvailable(): Promise<boolean> {
    const info = await this.transport.request('host.info', {}, this.timeoutMs);
    return (
      !!info && typeof info === 'object' && 'userTerminals' in info && info.userTerminals === true
    );
  }

  async deferHeavyMaintenance(): Promise<boolean> {
    const info = await this.transport.request('host.info', {}, this.timeoutMs);
    return (
      !!info && typeof info === 'object' && 'onBatteryPower' in info && info.onBatteryPower === true
    );
  }

  async agendaRemindersAvailable(): Promise<boolean> {
    const connGen = this.transport.connectionGeneration?.() ?? 0;
    if (this.lastAgendaConnGen !== connGen) {
      this.lastAgendaConnGen = connGen;
      this.agendaCache = null;
      this.agendaRemindersSupported = undefined;
    }
    if (this.agendaRemindersSupported === undefined) {
      try {
        const info = await this.transport.request('host.info', {}, this.timeoutMs);
        this.agendaRemindersSupported =
          !!info &&
          typeof info === 'object' &&
          'agendaReminders' in info &&
          info.agendaReminders === true;
      } catch (error) {
        this.agendaRemindersSupported = undefined;
        this.agendaCache = null;
        throw error;
      }
    }
    return this.agendaRemindersSupported;
  }

  async syncAgendaReminders(batch: AgendaReminderBatch): Promise<AgendaReminderReceipt> {
    const connGen = this.transport.connectionGeneration?.() ?? 0;
    if (!(await this.agendaRemindersAvailable())) {
      this.agendaCache = null;
      this.agendaSyncGen += 1;
      return { supported: false, shown: [], failed: [] };
    }

    const items = Array.isArray(batch?.reminders) ? batch.reminders : [];
    const serialized = serializeAgendaBatch(batch, items);
    const hasItems = items.length > 0;
    const announceKeys = items
      .filter((item) => item && item.announce === true && typeof item.eventId === 'string')
      .map((item) => `${item.eventId}\0${String(item.revision ?? '')}`);
    const cached = this.agendaCache;
    if (
      cached !== null &&
      cached.serialized === serialized &&
      (!cached.hasItems ||
        (this.monotonicNow() - cached.sentAt < AGENDA_HEARTBEAT_REFRESH_MS &&
          this.wallNow() - cached.wallSentAt < AGENDA_HEARTBEAT_REFRESH_MS)) &&
      announceKeys.every((key) => cached.shownKeys.has(key))
    ) {
      return { supported: true, shown: [], failed: [] };
    }

    this.agendaCache = null;
    const syncGen = ++this.agendaSyncGen;
    const sentAt = this.monotonicNow();
    const wallSentAt = this.wallNow();
    try {
      const result = await this.transport.request('agenda.reminders', { batch }, this.timeoutMs);
      const receipt = parseAgendaReminderReceipt(result);
      const postConnGen = this.transport.connectionGeneration?.() ?? 0;
      if (
        syncGen === this.agendaSyncGen &&
        postConnGen === connGen &&
        receipt.supported &&
        receipt.failed.length === 0
      ) {
        this.agendaCache = {
          serialized,
          hasItems,
          sentAt,
          wallSentAt,
          shownKeys: new Set(receipt.shown.map((item) => `${item.eventId}\0${item.revision}`))
        };
      }
      return receipt;
    } catch (error) {
      if (syncGen === this.agendaSyncGen) this.agendaCache = null;
      this.agendaRemindersSupported = undefined;
      throw error;
    }
  }

  async systemCalendar(body: SystemCalendarRequest): Promise<SystemCalendarReply> {
    const request = systemCalendarRequest.parse(body);
    const info = await this.transport.request('host.info', {}, this.timeoutMs);
    if (
      !info ||
      typeof info !== 'object' ||
      !('systemCalendar' in info) ||
      info.systemCalendar !== true
    )
      return { permission: 'unavailable' };
    const transport = this.options.projectTransport?.() ?? this.transport;
    try {
      return systemCalendarReply.parse(
        await transport.request(
          'agenda.calendar',
          { request },
          request.action === 'authorize' ? 185_000 : 35_000
        )
      );
    } finally {
      if (transport !== this.transport) await transport.close();
    }
  }

  async openMeetingUrl(url: string, meetingCode?: string): Promise<MeetingLaunchReceipt> {
    try {
      const result = await this.transport.request(
        'meeting.open',
        { url, ...(meetingCode ? { meetingCode } : {}) },
        this.timeoutMs
      );
      if (
        !result ||
        typeof result !== 'object' ||
        !('requested' in result) ||
        result.requested !== true
      )
        throw new Error('meeting_open_unconfirmed');
      return {
        requested: true,
        target:
          'target' in result && (result.target === 'client' || result.target === 'web')
            ? result.target
            : 'external'
      };
    } catch {
      throw Object.assign(new Error('无法确认桌面宿主已打开会议，请检查客户端版本并重试。'), {
        statusCode: 503
      });
    }
  }

  get systemProxyGeneration(): number {
    return this.proxyCacheEpoch;
  }

  async resolveSystemProxy(url: string): Promise<HostNetworkRoute> {
    if (this.closed) {
      throw new HostKeyError('host_control_closed', 'The host-control channel was closed.');
    }
    const target = hostNetworkTarget.parse(url);
    if (this.proxyCacheTtlMs <= 0) {
      return this.fetchSystemProxy(target);
    }
    this.refreshProxyConnection();
    const key = normalizeProxyCacheKey(target);
    const cached = this.getCachedProxyRoute(key);
    if (cached !== null) return cached;

    let pending = this.proxyInFlight.get(key);
    if (!pending) {
      const epochState = { epoch: this.proxyCacheEpoch };
      const requestPromise = this.fetchSystemProxy(target, epochState)
        .then((route) => {
          this.refreshProxyConnection();
          if (this.proxyCacheEpoch === epochState.epoch) this.setCachedProxyRoute(key, route);
          return route;
        })
        .finally(() => {
          if (this.proxyInFlight.get(key) === requestPromise) {
            this.proxyInFlight.delete(key);
          }
        });
      pending = requestPromise;
      this.proxyInFlight.set(key, pending);
    }
    return { ...(await pending) };
  }

  private async fetchSystemProxy(
    target: string,
    epochState?: { epoch: number }
  ): Promise<HostNetworkRoute> {
    const persistent = this.proxyTransport;
    if (persistent && !persistent.disposed && !this.proxyTransportBusy) {
      this.proxyTransportBusy = true;
      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (attempt > 0 && epochState) {
            this.refreshProxyConnection();
            epochState.epoch = this.proxyCacheEpoch;
          }
          try {
            return await this.requestSystemProxy(persistent, target, epochState?.epoch);
          } catch (error) {
            if (
              this.closed ||
              !(error instanceof HostKeyError) ||
              error.code !== 'host_control_closed'
            ) {
              throw error;
            }
            if (persistent.disposed) break;
            if (attempt > 0) throw error;
          }
        }
      } finally {
        this.proxyTransportBusy = false;
      }
    }
    if (this.closed) {
      throw new HostKeyError('host_control_closed', 'The host-control channel was closed.');
    }
    const createOverflow = this.options.createProxyTransport ?? this.options.projectTransport;
    const transport =
      createOverflow?.() ?? (persistent && !persistent.disposed ? persistent : this.transport);
    const ownsTransport = transport !== this.transport && transport !== this.proxyTransport;
    try {
      if (this.closed) {
        throw new HostKeyError('host_control_closed', 'The host-control channel was closed.');
      }
      if (ownsTransport) this.activeOverflowTransports.add(transport);
      return await this.requestSystemProxy(transport, target, epochState?.epoch);
    } finally {
      if (ownsTransport) {
        this.activeOverflowTransports.delete(transport);
        await transport.close();
      }
    }
  }

  private async requestSystemProxy(
    transport: HostControlTransport,
    target: string,
    requestEpoch?: number
  ): Promise<HostNetworkRoute> {
    try {
      await this.ensureSystemProxySupported(transport);
      const route = hostNetworkRoute.safeParse(
        await this.requestProxyControl(transport, 'network.resolveProxy', { url: target })
      );
      if (!route.success) {
        throw new HostKeyError(
          'host_control_protocol_error',
          'The host returned an invalid proxy route.'
        );
      }
      return route.data;
    } catch (error) {
      if (
        !(error instanceof HostKeyError) ||
        (error.code !== 'system_proxy_unavailable' && error.code !== 'system_proxy_failed')
      ) {
        this.refreshProxyConnection();
        if (requestEpoch === undefined || this.proxyCacheEpoch === requestEpoch) {
          this.invalidateProxyCache();
        }
      }
      throw error;
    }
  }

  private requestProxyControl(
    transport: HostControlTransport,
    op: string,
    body: Record<string, unknown>
  ): Promise<unknown> {
    // The desktop serves each socket sequentially. Retire the dedicated socket
    // on timeout so the next lookup does not wait behind the timed-out PAC call.
    return transport.request(op, body, this.timeoutMs, {
      resetOnTimeout: transport === this.proxyTransport
    });
  }

  private async ensureSystemProxySupported(transport: HostControlTransport): Promise<void> {
    if (this.proxyCacheTtlMs <= 0) {
      await this.probeSystemProxySupport(transport);
      return;
    }
    if (this.systemProxySupported === true) return;
    if (transport !== this.proxyTransport) {
      await this.probeSystemProxySupport(transport);
      return;
    }
    if (!this.systemProxyProbeWork) {
      const probe = this.probeSystemProxySupport(transport)
        .then(() => {
          if (this.systemProxyProbeWork === probe) this.systemProxySupported = true;
        })
        .finally(() => {
          if (this.systemProxyProbeWork === probe) {
            this.systemProxyProbeWork = null;
          }
        });
      this.systemProxyProbeWork = probe;
    }
    await this.systemProxyProbeWork;
  }

  private async probeSystemProxySupport(transport: HostControlTransport): Promise<void> {
    const info = await this.requestProxyControl(transport, 'host.info', {});
    if (
      !info ||
      typeof info !== 'object' ||
      !('systemProxy' in info) ||
      info.systemProxy !== true
    ) {
      throw new HostKeyError(
        'system_proxy_unavailable',
        'The desktop host does not support system proxy resolution.'
      );
    }
  }

  private refreshProxyConnection(): void {
    const connGen = this.proxyTransport?.connectionGeneration?.() ?? 0;
    const network = this.readNetworkFingerprint();
    if (this.lastNetworkFingerprint === undefined) {
      this.lastNetworkFingerprint = network;
    }
    if (connGen === this.lastProxyConnGen && network === this.lastNetworkFingerprint) return;
    this.lastProxyConnGen = connGen;
    this.lastNetworkFingerprint = network;
    this.invalidateProxyCache();
  }

  private invalidateProxyCache(): void {
    this.proxyCacheEpoch += 1;
    this.proxyCache.clear();
    this.proxyInFlight.clear();
    this.systemProxySupported = undefined;
    this.systemProxyProbeWork = null;
  }

  private getCachedProxyRoute(key: string): HostNetworkRoute | null {
    const entry = this.proxyCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.monotonicNow() || entry.wallExpiresAt <= this.wallNow()) {
      this.proxyCache.delete(key);
      return null;
    }
    return { ...entry.route };
  }

  private setCachedProxyRoute(key: string, route: HostNetworkRoute): void {
    const now = this.monotonicNow();
    const wall = this.wallNow();
    if (this.proxyCache.size >= MAX_PROXY_CACHE_ENTRIES && !this.proxyCache.has(key)) {
      for (const [entryKey, entry] of this.proxyCache) {
        if (entry.expiresAt <= now || entry.wallExpiresAt <= wall) this.proxyCache.delete(entryKey);
      }
      if (this.proxyCache.size >= MAX_PROXY_CACHE_ENTRIES) {
        const oldestKey = this.proxyCache.keys().next().value;
        if (oldestKey !== undefined) this.proxyCache.delete(oldestKey);
      }
    }
    this.proxyCache.set(key, {
      route: { ...route },
      expiresAt: now + this.proxyCacheTtlMs,
      wallExpiresAt: wall + this.proxyCacheTtlMs
    });
  }

  async resolveMasterKey(): Promise<string> {
    return this.read(this.keyId, true);
  }

  /**
   * Rotation ring: `master` is active, other stored key ids are previous keys
   * (newest id first by lexical sort). A02 drives rotation writes.
   */
  async resolveKeyRing(): Promise<{ masterKey: string; previousMasterKeys: string[] }> {
    const masterKey = await this.resolveMasterKey();
    const listed = await this.transport.request('vault.list', {}, this.timeoutMs);
    const keyIds = parseKeyIds(listed)
      .filter((keyId) => keyId !== this.keyId)
      .sort()
      .reverse();
    const previousMasterKeys: string[] = [];
    for (const keyId of keyIds) {
      try {
        previousMasterKeys.push(await this.read(keyId));
      } catch (error) {
        if (error instanceof HostKeyError && error.code === 'host_key_not_found') continue;
        throw error;
      }
    }
    return { masterKey, previousMasterKeys };
  }

  status(): Promise<unknown> {
    return this.transport.request('vault.status', {}, this.timeoutMs);
  }

  /** A02 neutral port: `locked` is never reported by this host today. */
  async state(): Promise<MasterKeyState> {
    let snapshot: unknown;
    try {
      snapshot = await this.transport.request('vault.status', {}, this.timeoutMs);
    } catch (error) {
      if (error instanceof HostKeyError && error.code === 'host_key_unavailable')
        return 'unsupported';
      throw error;
    }
    if (!isVaultAvailable(snapshot)) return 'unsupported';
    const listed = await this.transport.request('vault.list', {}, this.timeoutMs);
    return parseKeyIds(listed).includes(this.keyId) ? 'available' : 'missing';
  }

  async current(): Promise<MasterKeyMaterial> {
    return { keyId: this.keyId, key: decodeMasterKey(await this.resolveMasterKey()) };
  }

  async historical(keyId: string): Promise<MasterKeyMaterial | null> {
    if (!KEY_ID_PATTERN.test(keyId)) {
      throw new HostKeyError('host_key_invalid_material', 'The key id is malformed.');
    }
    try {
      return { keyId, key: decodeMasterKey(await this.read(keyId)) };
    } catch (error) {
      if (error instanceof HostKeyError && error.code === 'host_key_not_found') return null;
      throw error;
    }
  }

  /**
   * Every stored key id except the active one, newest first — the same set
   * `resolveKeyRing()` returns, in the form `SecretsAccess.box()` consumes to
   * widen its keyring for a rotation window. A broken vault propagates its
   * typed error rather than reporting "no retired keys".
   */
  async retiredKeyIds(): Promise<readonly string[]> {
    const listed = await this.transport.request('vault.list', {}, this.timeoutMs);
    return parseKeyIds(listed)
      .filter((keyId) => keyId !== this.keyId)
      .sort()
      .reverse();
  }

  /** Writes a new key alongside the active one; callers migrate ciphertext. */
  async rotate(next: MasterKeyMaterial): Promise<void> {
    if (!KEY_ID_PATTERN.test(next.keyId)) {
      throw new HostKeyError('host_key_invalid_material', 'The key id is malformed.');
    }
    if (next.key.length !== 32) {
      throw new HostKeyError('host_key_invalid_material', 'A master key must be exactly 32 bytes.');
    }
    const masterKey = Buffer.from(next.key).toString('base64');
    if (!isCanonicalMasterKey(masterKey)) {
      throw new HostKeyError('host_key_invalid_material', 'The master key is not canonical.');
    }
    await this.transport.request('vault.put', { keyId: next.keyId, masterKey }, this.timeoutMs);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.invalidateProxyCache();
    this.agendaCache = null;
    this.agendaSyncGen += 1;
    this.agendaRemindersSupported = undefined;
    await Promise.all([
      this.transport.close(),
      this.proxyTransport && this.proxyTransport !== this.transport
        ? this.proxyTransport.close()
        : Promise.resolve(),
      ...Array.from(this.activeOverflowTransports, (transport) => transport.close())
    ]);
  }

  private async read(keyId: string, createIfMissing = false): Promise<string> {
    const result = await this.transport.request(
      'vault.get',
      createIfMissing ? { keyId, createIfMissing } : { keyId },
      this.timeoutMs
    );
    if (result === null || typeof result !== 'object') {
      throw new HostKeyError(
        'host_control_protocol_error',
        'vault.get returned an unexpected result.'
      );
    }
    const masterKey = (result as { masterKey?: unknown }).masterKey;
    if (typeof masterKey !== 'string' || !isCanonicalMasterKey(masterKey)) {
      throw new HostKeyError(
        'host_key_invalid_material',
        'The host returned invalid key material.'
      );
    }
    return masterKey;
  }
}

/**
 * Startup convenience: null when the backend is not desktop-managed (cloud /
 * standard profile). Configured-but-unavailable throws, so a local profile can
 * never silently fall back to a dev key.
 */
export function createHostKeyProviderFromArgv(
  argv: readonly string[],
  options?: { timeoutMs?: number }
): HostKeyProvider | null {
  const parsed = parseHostControlOptions(argv);
  if (parsed === null) return null;
  const transportOptions: SocketTransportOptions = {
    socketPath: parsed.socketPath,
    handshakePath: parsed.handshakePath,
    ...(options?.timeoutMs !== undefined ? { connectTimeoutMs: options.timeoutMs } : {})
  };
  const transport = new SocketHostControlTransport(transportOptions);
  const proxyTransport = new SocketHostControlTransport(transportOptions);
  return new HostKeyProvider({
    projectTransport: () => new SocketHostControlTransport(transportOptions),
    proxyTransport,
    transport,
    proxyCacheTtlMs: DEFAULT_PROXY_CACHE_TTL_MS,
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {})
  });
}

function normalizeProxyCacheKey(target: string): string {
  const url = new URL(target);
  // Chromium strips HTTPS paths and queries before PAC evaluation, but HTTP
  // scripts can still inspect both.
  if (url.protocol === 'https:') return url.origin;
  url.hash = '';
  return url.href;
}

/** Resolves `{masterKey, previousMasterKeys}` for SecretsBox wiring. */
export async function loadSecretsOptionsFromHostControl(
  argv: readonly string[],
  options?: { timeoutMs?: number }
): Promise<{ masterKey: string; previousMasterKeys: string[] } | null> {
  const provider = createHostKeyProviderFromArgv(argv, options);
  if (provider === null) return null;
  try {
    return await provider.resolveKeyRing();
  } finally {
    await provider.close().catch(() => undefined);
  }
}

function serializeAgendaBatch(
  batch: AgendaReminderBatch,
  items: AgendaReminderBatch['reminders']
): string {
  return JSON.stringify([
    batch?.accountId ?? null,
    items.map((item) => [
      item?.eventId ?? '',
      item?.revision ?? '',
      item?.title ?? '',
      item?.startsAt ?? null,
      item?.announce === true
    ])
  ]);
}

function parseAgendaReminderReceipt(result: unknown): AgendaReminderReceipt {
  if (
    !result ||
    typeof result !== 'object' ||
    !('supported' in result) ||
    typeof result.supported !== 'boolean' ||
    !('shown' in result) ||
    !Array.isArray(result.shown) ||
    result.shown.length > 32 ||
    !('failed' in result) ||
    !Array.isArray(result.failed) ||
    result.failed.length > 32 ||
    [...result.shown, ...result.failed].some(
      (item) => !item || typeof item.eventId !== 'string' || typeof item.revision !== 'string'
    )
  ) {
    throw new HostKeyError('host_control_protocol_error', 'Invalid agenda notification receipt.');
  }
  return result as AgendaReminderReceipt;
}

export function isCanonicalMasterKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 44) return false;
  if (!/^[A-Za-z0-9+/]{43}=$/u.test(value)) return false;
  const raw = Buffer.from(value, 'base64');
  return raw.length === 32 && raw.toString('base64') === value;
}

const KEY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

function decodeMasterKey(base64: string): Uint8Array {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) {
    throw new HostKeyError('host_key_invalid_material', 'The host returned invalid key material.');
  }
  return new Uint8Array(key);
}

function isVaultAvailable(snapshot: unknown): boolean {
  return (
    snapshot !== null &&
    typeof snapshot === 'object' &&
    (snapshot as { state?: unknown }).state === 'available'
  );
}

function parseKeyIds(result: unknown): string[] {
  if (result === null || typeof result !== 'object') return [];
  const keyIds = (result as { keyIds?: unknown }).keyIds;
  if (!Array.isArray(keyIds)) return [];
  return keyIds.filter(
    (value): value is string => typeof value === 'string' && KEY_ID_PATTERN.test(value)
  );
}

function readFlag(
  argv: readonly string[],
  flag: string
): { present: boolean; value: string | null } {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === flag) {
      const next = argv[index + 1];
      return { present: true, value: next === undefined || next.startsWith('--') ? null : next };
    }
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1);
      return { present: true, value: value === '' ? null : value };
    }
  }
  return { present: false, value: null };
}

function asHostKeyError(error: unknown): HostKeyError {
  if (error instanceof HostKeyError) return error;
  return new HostKeyError('host_key_unavailable', 'The host-control channel is unavailable.');
}

/**
 * Host-side control error codes (`apps/desktop/src/control-core.ts`) mapped to
 * this module's codes. The two vocabularies differ by prefix (`control_*` vs
 * `host_control_*`), so passing the raw string through would silently downgrade
 * a rejected handshake to a generic storage failure. Unknown codes stay
 * generic on purpose: a newer host's new code must not be invented here.
 */
const HOST_CODE_MAP: Readonly<Record<string, HostKeyErrorCode>> = {
  system_proxy_unavailable: 'system_proxy_unavailable',
  system_proxy_failed: 'system_proxy_failed',
  host_key_unavailable: 'host_key_unavailable',
  host_key_not_found: 'host_key_not_found',
  host_key_invalid_material: 'host_key_invalid_material',
  host_key_decrypt_failed: 'host_key_decrypt_failed',
  host_key_storage_failed: 'host_key_storage_failed',
  control_handshake_failed: 'host_control_handshake_failed',
  control_handshake_required: 'host_control_handshake_failed',
  control_handshake_duplicate: 'host_control_protocol_error',
  control_version_unsupported: 'host_control_protocol_error',
  control_op_unknown: 'host_control_protocol_error',
  control_request_invalid: 'host_control_protocol_error',
  control_json_invalid: 'host_control_protocol_error',
  control_line_too_large: 'host_control_protocol_error',
  host_key_id_invalid: 'host_control_protocol_error',
  file_token_invalid: 'host_control_protocol_error'
};

function mapHostControlCode(rawCode: string): HostKeyErrorCode {
  return HOST_CODE_MAP[rawCode] ?? 'host_key_storage_failed';
}

function hostControlMessage(code: HostKeyErrorCode): string {
  switch (code) {
    case 'system_proxy_unavailable':
      return 'The desktop host does not support system proxy resolution.';
    case 'system_proxy_failed':
      return 'The system proxy route could not be resolved.';
    case 'host_key_not_found':
      return 'No key is stored under that key id.';
    case 'host_key_unavailable':
      return 'The OS keychain is not available on this host.';
    case 'host_key_invalid_material':
      return 'The host returned invalid key material.';
    case 'host_key_decrypt_failed':
      return 'The stored key could not be decrypted by the OS keychain.';
    case 'host_control_handshake_failed':
      return 'The host-control handshake was rejected.';
    case 'host_control_timeout':
      return 'The host-control request timed out.';
    case 'host_control_protocol_error':
      return 'The host-control response was invalid.';
    case 'host_key_storage_failed':
    default:
      return 'The host key operation failed.';
  }
}
