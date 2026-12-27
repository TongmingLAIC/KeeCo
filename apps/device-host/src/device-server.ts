/**
 * Node transport for the restricted-device protocol. One connection carries
 * exactly one device session: hello → negotiate → bounded collect/action →
 * buffer flush. The transport adds only framing, connection bounds and
 * shutdown; every policy decision lives in DeviceSession.
 */

import { chmod, mkdir, unlink } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';

import {
  DEVICE_CEILINGS,
  DEVICE_MAX_LINE_BYTES,
  type DeviceCapabilities,
  type DeviceReply
} from './protocol.js';
import {
  DeviceSession,
  type DeviceActionPort,
  type DevicePairingPort,
  type DeviceSensorPort
} from './device-session.js';

export type DeviceTransport = { socketPath: string } | { host?: string; port?: number };

export interface DeviceHostOptions {
  capabilities: DeviceCapabilities;
  pairing: DevicePairingPort;
  sensors: DeviceSensorPort;
  actions: DeviceActionPort;
  transport: DeviceTransport;
  now?: () => number;
  log?: (event: string, detail?: string) => void;
  /** Concurrent device connections; extra connections are dropped. */
  maxConnections?: number;
  /** A connection with no complete line for this long is dropped. */
  idleTimeoutMs?: number;
  maxLineBytes?: number;
  /** Maximum queued complete lines per connection awaiting dispatch; defaults to 64. */
  maxPendingRequests?: number;
}

export type DeviceHostAddress =
  { kind: 'unix'; path: string } | { kind: 'tcp'; host: string; port: number };

const DEFAULT_MAX_CONNECTIONS = 16;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
/** Default cap on pipelined complete lines awaiting sequential dispatch per socket. */
export const DEFAULT_MAX_PENDING_REQUESTS = 64;

export class DeviceHostServer {
  private readonly options: DeviceHostOptions;
  private readonly server: Server;
  private readonly sessions = new Set<DeviceSession>();
  private readonly sockets = new Set<Socket>();
  private closing = false;

  private constructor(options: DeviceHostOptions, server: Server) {
    this.options = options;
    this.server = server;
  }

  static async start(options: DeviceHostOptions): Promise<DeviceHostServer> {
    const maxLineBytes = options.maxLineBytes ?? DEVICE_MAX_LINE_BYTES;
    if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes <= 0) {
      throw new RangeError('maxLineBytes must be a positive safe integer.');
    }
    const maxPendingRequests = options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS;
    if (!Number.isSafeInteger(maxPendingRequests) || maxPendingRequests <= 0) {
      throw new RangeError('maxPendingRequests must be a positive safe integer.');
    }
    const server = createServer();
    const host = new DeviceHostServer(options, server);

    server.on('connection', (socket) => host.accept(socket));
    server.on('error', (error) => options.log?.('device_server_error', error.message));

    const transport = options.transport;
    if ('socketPath' in transport) {
      await mkdir(dirname(transport.socketPath), { recursive: true, mode: 0o700 });
      await unlink(transport.socketPath).catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(transport.socketPath, () => {
          server.off('error', reject);
          resolve();
        });
      });
      await chmod(transport.socketPath, 0o600);
    } else {
      const hostAddress = transport.host ?? '127.0.0.1';
      if (hostAddress !== '127.0.0.1' && hostAddress !== '::1' && hostAddress !== 'localhost') {
        throw new Error('The device host only listens on loopback addresses.');
      }
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(transport.port ?? 0, hostAddress, () => {
          server.off('error', reject);
          resolve();
        });
      });
    }
    return host;
  }

  address(): DeviceHostAddress {
    const address = this.server.address();
    if (address === null) return { kind: 'tcp', host: '127.0.0.1', port: 0 };
    if (typeof address === 'string') return { kind: 'unix', path: address };
    return { kind: 'tcp', host: address.address, port: address.port };
  }

  /** Revoke every live session (account-side unbind, shutdown). */
  revokeAll(reason = 'device_session_revoked'): void {
    for (const session of this.sessions) session.revoke(reason);
    this.sessions.clear();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.revokeAll('device_host_closed');
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    if ('socketPath' in this.options.transport) {
      await unlink(this.options.transport.socketPath).catch(() => undefined);
    }
  }

  private accept(socket: Socket): void {
    const maxConnections = this.options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    if (this.closing || this.sockets.size >= maxConnections) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.setNoDelay(true);
    socket.setTimeout(this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS, () =>
      socket.destroy()
    );
    socket.setEncoding('utf8');

    const maxBytes = this.options.maxLineBytes ?? DEVICE_MAX_LINE_BYTES;
    const maxPending = this.options.maxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS;
    const session = new DeviceSession({
      capabilities: this.options.capabilities,
      pairing: this.options.pairing,
      sensors: this.options.sensors,
      actions: this.options.actions,
      maxLineBytes: maxBytes,
      ...(this.options.now === undefined ? {} : { now: this.options.now }),
      ...(this.options.log === undefined ? {} : { log: this.options.log })
    });
    this.sessions.add(session);

    let pending = '';
    // FIFO: replies keep request order even when a port is asynchronous.
    let chain: Promise<void> = Promise.resolve();
    let stopped = false;
    let pendingRequests = 0;

    const stop = (reply?: DeviceReply): void => {
      if (stopped) return;
      stopped = true;
      if (reply !== undefined) socket.write(`${JSON.stringify(reply)}\n`);
      socket.end();
      this.sessions.delete(session);
    };

    const fail = (
      code: 'device_line_too_large' | 'device_limit_exceeded' | 'device_host_failed',
      message: string
    ): void => {
      stop({ v: 1, id: null, ok: false, error: { code, message } });
    };

    socket.on('data', (chunk: string) => {
      if (stopped) return;
      pending += chunk;
      let newline = pending.indexOf('\n');
      while (newline >= 0 && !stopped) {
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (Buffer.byteLength(line, 'utf8') > maxBytes) {
          pending = '';
          fail('device_line_too_large', 'Request line exceeds the channel limit.');
          return;
        }
        if (pendingRequests >= maxPending) {
          pending = '';
          fail('device_limit_exceeded', 'Pending request queue limit exceeded.');
          return;
        }
        pendingRequests += 1;
        if (pendingRequests >= maxPending) socket.pause();
        chain = chain
          .then(async () => {
            if (stopped) return;
            const { reply, close } = await session.receive(line);
            if (stopped) return;
            if (close) stop(reply);
            else socket.write(`${JSON.stringify(reply)}\n`);
          })
          .catch(() => {
            fail('device_host_failed', 'The device host failed to handle the request.');
          })
          .finally(() => {
            pendingRequests = Math.max(0, pendingRequests - 1);
            if (!stopped && pendingRequests < maxPending) socket.resume();
          });
        newline = pending.indexOf('\n');
      }
      // Only the incomplete tail can grow without bound; complete lines were
      // already checked and queued above, so a legitimate burst is never
      // mistaken for one oversized line.
      if (!stopped && Buffer.byteLength(pending, 'utf8') > maxBytes) {
        pending = '';
        fail('device_line_too_large', 'Request line exceeds the channel limit.');
      }
    });

    socket.on('error', () => {
      stopped = true;
      this.sessions.delete(session);
    });
    socket.on('close', () => {
      stopped = true;
      this.sessions.delete(session);
      this.sockets.delete(socket);
    });
  }
}

/** Validates a capabilities declaration against the hard ceilings. */
export function assertDeviceCapabilities(capabilities: DeviceCapabilities): void {
  if (capabilities.collect.length === 0)
    throw new Error('A device host must declare at least one sensor.');
  const limits: Array<[keyof DeviceCapabilities['limits'], number]> = [
    ['maxCollectWindowMs', DEVICE_CEILINGS.maxCollectWindowMs],
    ['maxSamples', DEVICE_CEILINGS.maxSamples],
    ['maxBufferedEvents', DEVICE_CEILINGS.maxBufferedEvents],
    ['maxBufferTtlMs', DEVICE_CEILINGS.maxBufferTtlMs],
    ['maxActionsPerMinute', DEVICE_CEILINGS.maxActionsPerMinute]
  ];
  for (const [key, ceiling] of limits) {
    const value = capabilities.limits[key];
    if (!Number.isFinite(value) || value <= 0 || value > ceiling) {
      throw new Error(`Device limit ${key} must be positive and within its hard ceiling.`);
    }
  }
}
