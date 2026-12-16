import type { Duplex } from 'node:stream';
import type { WebSocket } from 'ws';
import { z } from 'zod';
import { isEntityId, newEntityId } from '@keeco/ids';
import { PeerTrustError } from '@keeco/identity/portable';

export const PEER_RELAY_ICE_PROTOCOL = 'keeco.device-relay.v4';
export const PEER_RELAY_CONNECTIVITY_PROTOCOL = 'keeco.device-relay.v3';
export const PEER_RELAY_PROTOCOL = 'keeco.device-relay.v1';
export const PEER_RELAY_BOOTSTRAP_PROTOCOL = 'keeco.device-relay.v2';
export const PEER_RELAY_PATH = '/api/v1/device-relay';
/** ICE servers announced on the v4 subprotocol. STUN entries stay plain
 * `stun:` URLs; TURN entries carry short-lived operator credentials. */
export interface PeerRelayIceServer {
  urls: string;
  username?: string | undefined;
  credential?: string | undefined;
}
const id = z.string().refine(isEntityId);
const bootstrapSchema = z.strictObject({
  invitationId: id,
  ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/)
});
export type PeerBootstrapTicket = z.infer<typeof bootstrapSchema>;
export const openSchema = z
  .object({
    version: z.literal(1),
    type: z.literal('open'),
    requestId: id,
    targetDeviceId: id,
    bootstrap: bootstrapSchema.optional(),
    controlOnly: z.literal(true).optional()
  })
  .strict();
const offerSchema = z
  .object({
    version: z.literal(1),
    type: z.literal('offer'),
    channelId: id,
    sourceDeviceId: id,
    bootstrap: bootstrapSchema.optional(),
    controlOnly: z.literal(true).optional()
  })
  .strict();
const openedSchema = z
  .object({ version: z.literal(1), type: z.literal('opened'), requestId: id, channelId: id })
  .strict();
const readySchema = z
  .object({
    version: z.literal(1),
    type: z.literal('ready'),
    deviceId: id,
    instanceId: id,
    bootstrap: z.literal(true).optional(),
    controlOnly: z.literal(true).optional(),
    stunServers: z.array(z.string().max(300)).max(2).optional(),
    // v4 only: full ICE servers including TURN entries with credentials.
    iceServers: z
      .array(
        z
          .object({
            urls: z.string().max(300),
            username: z.string().max(128).optional(),
            credential: z.string().max(128).optional()
          })
          .strict()
      )
      .max(2)
      .optional()
  })
  .strict();

/** Structural message types over both Node ws and injected mobile sockets. */
type RelayMessage = { toString(): string };
const send = (socket: { send(data: string): void }, value: unknown) =>
  socket.send(JSON.stringify(value));
const decode = (data: RelayMessage) => JSON.parse(data.toString()) as unknown;

export interface PeerRelayConnection {
  baseUrl: string;
  instanceId: string;
  deviceId: string;
  outboundOnly?: boolean;
  /** Must re-read live connection/credential and verify issuer before returning a key. */
  credential(): Promise<string>;
}
/** Node hosts use the ws default; mobile trusted hosts inject a native socket
 * implementation with the same surface. The stream adapter is injectable for
 * transports without createWebSocketStream. */
export interface PeerRelaySocketFactory {
  connect(url: URL, protocols: string[], headers: Record<string, string>): WebSocket;
  stream(socket: WebSocket): Duplex;
}
/** Node default lives in peer-relay-node.ts so this module stays free of ws
 * value imports and can enter the mobile trusted bundle. */
let defaultFactory: PeerRelaySocketFactory | undefined;
/** Registered by peer-relay-node.js on Node hosts (import side effect). */
export function setDefaultPeerRelaySocketFactory(factory: PeerRelaySocketFactory) {
  defaultFactory = factory;
}
/** One outbound control connection per explicitly enabled cloud instance. */
export class PeerRelayClient {
  private control: WebSocket | undefined;
  bootstrapSupported = false;
  private readonly sockets = new Set<WebSocket>();
  private readonly pending = new Map<
    string,
    { resolve(id: string): void; reject(error: Error): void }
  >();
  private closed = false;
  constructor(
    readonly connection: PeerRelayConnection,
    private readonly incoming: (
      sourceDeviceId: string,
      open: () => Promise<Duplex>,
      bootstrap?: PeerBootstrapTicket,
      controlOnly?: boolean
    ) => Promise<void>,
    private readonly socketFactory?: PeerRelaySocketFactory
  ) {
    if (!socketFactory && !defaultFactory) throw new Error('peer_relay_factory_required');
  }

  private openingSockets = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private releaseWhenIdle() {
    if (!this.connection.outboundOnly || this.closed) return;
    clearTimeout(this.idleTimer);
    if (this.sockets.size !== 1 || this.control?.readyState !== 1) return;
    this.idleTimer = setTimeout(() => {
      if (!this.openingSockets && !this.pending.size && this.sockets.size === 1)
        this.control?.terminate();
      else this.releaseWhenIdle();
    }, 30000);
  }
  private readonly socketFailures = new WeakMap<WebSocket, PeerTrustError>();
  private async socket(path: string): Promise<WebSocket> {
    if (this.closed) throw new PeerTrustError('peer_relay_closed', 503);
    const url = new URL(this.connection.baseUrl);
    if (
      url.origin !== this.connection.baseUrl ||
      url.username ||
      url.password ||
      (url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))
    )
      throw new PeerTrustError('peer_relay_origin_invalid', 400);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.pathname = path;
    if (this.sockets.size + this.openingSockets >= 17)
      throw new PeerTrustError('peer_rate_limited', 429);
    this.openingSockets++;
    let key: string;
    try {
      key = await this.connection.credential();
      if (this.closed) throw new PeerTrustError('peer_relay_closed', 503);
    } finally {
      this.openingSockets--;
    }
    const socket = (this.socketFactory ?? defaultFactory)!.connect(
      url,
      [
        PEER_RELAY_ICE_PROTOCOL,
        PEER_RELAY_CONNECTIVITY_PROTOCOL,
        PEER_RELAY_BOOTSTRAP_PROTOCOL,
        PEER_RELAY_PROTOCOL
      ],
      { authorization: `Bearer ${key}` }
    );
    this.sockets.add(socket);
    socket.on('error', (error: Error & { code?: string }) => {
      if (/CERT|SELF_SIGNED|ISSUER|SIGNATURE|ALTNAME|UNKNOWN_CA/.test(error.code ?? ''))
        this.socketFailures.set(socket, new PeerTrustError('peer_tls_identity_failed', 403));
      socket.terminate();
    });
    socket.once('close', () => {
      this.sockets.delete(socket);
      this.releaseWhenIdle();
    });
    return socket;
  }

  controlSupported = false;
  stunServers: string[] = [];
  /** TURN entries from the v4 ready message; empty on v3 servers. */
  iceServers: PeerRelayIceServer[] = [];
  private fatalFailure: PeerTrustError | undefined;
  private failures = 0;
  private retryAt = 0;
  private starting: Promise<void> | undefined;
  start(): Promise<void> {
    if (this.fatalFailure) return Promise.reject(this.fatalFailure);
    if (!this.starting && this.control?.readyState !== 1 && Date.now() < this.retryAt)
      return Promise.reject(new PeerTrustError('peer_relay_reconnecting', 503));
    return (this.starting ??= this.startOnce()
      .catch((error) => {
        if (error instanceof PeerTrustError && [400, 401, 403].includes(error.statusCode))
          this.fatalFailure = error;
        this.failures = Math.min(this.failures + 1, 6);
        this.retryAt =
          Date.now() + Math.min(30000, 500 * 2 ** this.failures) * (0.8 + Math.random() * 0.4);
        throw error;
      })
      .finally(() => {
        this.starting = undefined;
      }));
  }
  private async startOnce(): Promise<void> {
    if (this.control?.readyState === 1) return;
    const socket = await this.socket(PEER_RELAY_PATH);
    this.control = socket;
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.terminate();
        reject(new PeerTrustError('peer_relay_unavailable', 503));
      }, 5000);
      socket.once('close', () => {
        clearTimeout(timeout);
        reject(
          this.socketFailures.get(socket) ?? new PeerTrustError('peer_relay_unavailable', 503)
        );
      });
      socket.once('message', (data) => {
        clearTimeout(timeout);
        try {
          const ready = readySchema.parse(decode(data));
          if (
            ready.instanceId !== this.connection.instanceId ||
            ready.deviceId !== this.connection.deviceId
          )
            throw new Error();
          this.bootstrapSupported =
            ready.bootstrap === true &&
            (
              [
                PEER_RELAY_ICE_PROTOCOL,
                PEER_RELAY_BOOTSTRAP_PROTOCOL,
                PEER_RELAY_CONNECTIVITY_PROTOCOL
              ] as string[]
            ).includes(socket.protocol);
          this.controlSupported =
            ready.controlOnly === true &&
            ([PEER_RELAY_ICE_PROTOCOL, PEER_RELAY_CONNECTIVITY_PROTOCOL] as string[]).includes(
              socket.protocol
            );
          this.stunServers = this.controlSupported ? (ready.stunServers ?? []) : [];
          this.iceServers =
            socket.protocol === PEER_RELAY_ICE_PROTOCOL
              ? (ready.iceServers ?? []).map((server) => ({
                  urls: server.urls,
                  ...(server.username !== undefined ? { username: server.username } : {}),
                  ...(server.credential !== undefined ? { credential: server.credential } : {})
                }))
              : [];
          this.failures = 0;
          this.retryAt = 0;
          resolve();
        } catch {
          socket.terminate();
          reject(new PeerTrustError('peer_relay_identity_mismatch', 403));
        }
      });
    });
    this.releaseWhenIdle();
    socket.on('message', (data) => {
      try {
        const value = decode(data);
        const offer = offerSchema.safeParse(value);
        if (offer.success) {
          void this.incoming(
            offer.data.sourceDeviceId,
            () => this.openChannel(offer.data.channelId),
            offer.data.bootstrap,
            offer.data.controlOnly
          ).catch(() => undefined);
          return;
        }
        const opened = openedSchema.safeParse(value);
        if (opened.success) this.pending.get(opened.data.requestId)?.resolve(opened.data.channelId);
        else if (
          value &&
          typeof value === 'object' &&
          'requestId' in value &&
          typeof value.requestId === 'string'
        )
          this.pending
            .get(value.requestId)
            ?.reject(new PeerTrustError('peer_relay_unavailable', 503));
      } catch {
        socket.terminate();
      }
    });
    socket.once('close', () => {
      if (this.control !== socket) return;
      for (const pending of this.pending.values())
        pending.reject(
          this.socketFailures.get(socket) ?? new PeerTrustError('peer_relay_unavailable', 503)
        );
      this.pending.clear();
    });
  }

  private async openChannel(channelId: string): Promise<Duplex> {
    const socket = await this.socket(`${PEER_RELAY_PATH}/channel/${channelId}`);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.terminate();
        reject(new PeerTrustError('peer_relay_unavailable', 503));
      }, 5000);
      socket.once('close', () => {
        clearTimeout(timeout);
        reject(
          this.socketFailures.get(socket) ?? new PeerTrustError('peer_relay_unavailable', 503)
        );
      });
      socket.once('message', (data, binary) => {
        clearTimeout(timeout);
        try {
          const value = decode(data);
          if (
            binary ||
            JSON.stringify(value) !== JSON.stringify({ version: 1, type: 'channel-ready' })
          )
            throw new Error();
          resolve((this.socketFactory ?? defaultFactory)!.stream(socket));
        } catch {
          socket.terminate();
          reject(new Error('peer_relay_invalid'));
        }
      });
    });
  }
  async connect(
    targetDeviceId: string,
    bootstrap?: PeerBootstrapTicket,
    controlOnly = false
  ): Promise<Duplex> {
    if (!isEntityId(targetDeviceId) || this.pending.size >= 8)
      throw new Error('peer_relay_invalid');
    if (bootstrap) bootstrap = bootstrapSchema.parse(bootstrap);
    const reused =
      this.connection.outboundOnly && this.control?.readyState === 1 ? this.control : null;
    let channelId: string;
    try {
      channelId = await this.requestChannel(targetDeviceId, bootstrap, controlOnly);
    } catch (error) {
      // A network change may leave the old control socket looking open until its next write.
      // Retry only the channel allocation, before any peer request is submitted.
      if (
        !reused ||
        reused.readyState === 1 ||
        this.closed ||
        !(error instanceof PeerTrustError && error.code === 'peer_relay_unavailable')
      )
        throw error;
      channelId = await this.requestChannel(targetDeviceId, bootstrap, controlOnly);
    }
    return this.openChannel(channelId);
  }
  private async requestChannel(
    targetDeviceId: string,
    bootstrap: PeerBootstrapTicket | undefined,
    controlOnly: boolean
  ) {
    await this.start();
    if (this.closed || this.pending.size >= 8) throw new PeerTrustError('peer_rate_limited', 429);
    if (controlOnly && !this.controlSupported)
      throw new PeerTrustError('peer_remote_upgrade_required', 409);
    if (bootstrap && !this.bootstrapSupported)
      throw new PeerTrustError('peer_remote_upgrade_required', 409);
    const control = this.control!;
    const requestId = newEntityId();
    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(requestId);
        if (this.connection.outboundOnly) control.terminate();
        reject(new PeerTrustError('peer_relay_unavailable', 503));
      }, 5000);
      const settle = () => {
        clearTimeout(timeout);
        this.pending.delete(requestId);
      };
      this.pending.set(requestId, {
        resolve: (id) => {
          settle();
          resolve(id);
        },
        reject: (error) => {
          settle();
          reject(error);
        }
      });
      const request = {
        version: 1,
        type: 'open',
        requestId,
        targetDeviceId,
        ...(bootstrap ? { bootstrap } : {}),
        ...(controlOnly ? { controlOnly: true } : {})
      };
      try {
        send(control, request);
      } catch (error) {
        settle();
        if (!this.connection.outboundOnly) throw error;
        control.terminate();
        reject(new PeerTrustError('peer_relay_unavailable', 503));
      }
    });
  }
  close(): void {
    this.closed = true;
    clearTimeout(this.idleTimer);
    for (const socket of this.sockets) socket.terminate();
  }
}
