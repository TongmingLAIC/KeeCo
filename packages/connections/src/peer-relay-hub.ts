import { pipeline, type Duplex } from 'node:stream';
import { createWebSocketStream } from 'ws';
import { newEntityId } from '@keeco/ids';
import {
  openSchema,
  type PeerRelayIceServer,
  PEER_RELAY_ICE_PROTOCOL,
  PEER_RELAY_BOOTSTRAP_PROTOCOL,
  PEER_RELAY_CONNECTIVITY_PROTOCOL
} from './peer-relay.js';
import type { WebSocket } from 'ws';

const send = (socket: WebSocket, value: unknown) => socket.send(JSON.stringify(value));
const decode = (data: Buffer | ArrayBuffer | Buffer[]) => JSON.parse(data.toString()) as unknown;

export interface RelayPrincipal {
  deviceId: string;
  instanceId: string;
}
interface Channel {
  source: string;
  target: string;
  sockets: Map<string, WebSocket>;
  timer: ReturnType<typeof setTimeout>;
  close(): void;
}
/** Ephemeral routing only. No task, grant, file or receipt is stored by the relay. */
export class PeerRelayHub {
  private readonly controls = new Map<string, WebSocket>();
  private readonly instances = new Map<string, string>();
  private readonly channels = new Map<string, Channel>();
  private readonly rates = new Map<string, { start: number; count: number }>();
  private closed = false;
  constructor(
    private readonly stunServers: string[] = [],
    private readonly iceServers: PeerRelayIceServer[] = []
  ) {}

  control(socket: WebSocket, principal: RelayPrincipal, valid: () => Promise<boolean>): void {
    if (
      this.closed ||
      socket.readyState !== socket.OPEN ||
      this.controls.has(principal.deviceId) ||
      this.controls.size >= 256
    ) {
      socket.close(1008, 'relay_unavailable');
      return;
    }
    this.controls.set(principal.deviceId, socket);
    this.instances.set(principal.deviceId, principal.instanceId);
    this.watch(socket, valid);
    send(socket, {
      version: 1,
      type: 'ready',
      ...principal,
      ...((
        [
          PEER_RELAY_ICE_PROTOCOL,
          PEER_RELAY_BOOTSTRAP_PROTOCOL,
          PEER_RELAY_CONNECTIVITY_PROTOCOL
        ] as string[]
      ).includes(socket.protocol)
        ? { bootstrap: true }
        : {}),
      ...(socket.protocol === PEER_RELAY_ICE_PROTOCOL
        ? {
            controlOnly: true,
            stunServers: this.stunServers,
            iceServers: [...this.stunServers.map((urls) => ({ urls })), ...this.iceServers].slice(
              0,
              2
            )
          }
        : {}),
      ...(socket.protocol === PEER_RELAY_CONNECTIVITY_PROTOCOL
        ? { controlOnly: true, stunServers: this.stunServers }
        : {})
    });
    socket.on('message', (data, binary) => {
      void (async () => {
        if (binary || data.toString().length > 2048 || !(await valid())) throw new Error();
        if (this.closed || this.controls.get(principal.deviceId) !== socket) return;
        const input = openSchema.parse(decode(data));
        const now = Date.now();
        for (const [key, rate] of this.rates) if (rate.start + 60000 <= now) this.rates.delete(key);
        const rate = this.rates.get(principal.deviceId) ?? { start: now, count: 0 };
        this.rates.set(principal.deviceId, rate);
        if (++rate.count > 60 || this.channels.size >= 256) throw new Error();
        const target = this.controls.get(input.targetDeviceId);
        if (
          !target ||
          target.readyState !== target.OPEN ||
          this.instances.get(input.targetDeviceId) !== principal.instanceId ||
          input.targetDeviceId === principal.deviceId ||
          (input.bootstrap &&
            ![socket.protocol, target.protocol].every((protocol) =>
              [
                PEER_RELAY_ICE_PROTOCOL,
                PEER_RELAY_BOOTSTRAP_PROTOCOL,
                PEER_RELAY_CONNECTIVITY_PROTOCOL
              ].some((supported) => supported === protocol)
            )) ||
          (input.controlOnly &&
            ![socket.protocol, target.protocol].every(
              (protocol) =>
                protocol === PEER_RELAY_ICE_PROTOCOL ||
                protocol === PEER_RELAY_CONNECTIVITY_PROTOCOL
            ))
        ) {
          send(socket, { version: 1, type: 'unavailable', requestId: input.requestId });
          return;
        }
        if (
          [...this.channels.values()].filter(
            (c) =>
              c.source === principal.deviceId ||
              c.target === principal.deviceId ||
              c.source === input.targetDeviceId ||
              c.target === input.targetDeviceId
          ).length >= 8
        )
          throw new Error();
        const channelId = newEntityId();
        const channel: Channel = {
          source: principal.deviceId,
          target: input.targetDeviceId,
          sockets: new Map(),
          timer: setTimeout(() => channel.close(), 10000),
          close: () => {
            this.channels.delete(channelId);
            clearTimeout(channel.timer);
            for (const ws of channel.sockets.values()) ws.terminate();
          }
        };
        this.channels.set(channelId, channel);
        send(target, {
          version: 1,
          type: 'offer',
          channelId,
          sourceDeviceId: principal.deviceId,
          ...(input.bootstrap ? { bootstrap: input.bootstrap } : {}),
          ...(input.controlOnly ? { controlOnly: true } : {})
        });
        send(socket, { version: 1, type: 'opened', requestId: input.requestId, channelId });
      })().catch(() => socket.close(1008, 'relay_rejected'));
    });
    socket.once('close', () => {
      if (this.controls.get(principal.deviceId) === socket) {
        this.controls.delete(principal.deviceId);
        this.instances.delete(principal.deviceId);
      }
      for (const c of this.channels.values())
        if (c.source === principal.deviceId || c.target === principal.deviceId) c.close();
    });
  }

  channel(
    socket: WebSocket,
    channelId: string,
    principal: RelayPrincipal,
    valid: () => Promise<boolean>
  ): void {
    const c = this.channels.get(channelId);
    if (
      this.closed ||
      socket.readyState !== socket.OPEN ||
      !c ||
      this.instances.get(principal.deviceId) !== principal.instanceId ||
      ![c.source, c.target].includes(principal.deviceId) ||
      c.sockets.has(principal.deviceId)
    ) {
      socket.close(1008, 'relay_rejected');
      return;
    }
    c.sockets.set(principal.deviceId, socket);
    this.watch(socket, valid);
    socket.once('close', c.close);
    // No TLS bytes may be sent before BOTH authenticated endpoints have joined.
    const early = () => c.close();
    socket.on('message', early);
    if (c.sockets.size !== 2) return;
    clearTimeout(c.timer);
    c.timer = setTimeout(c.close, 30000);
    const pair = [...c.sockets.values()] as [WebSocket, WebSocket];
    const streams: Duplex[] = [];
    for (let index = 0; index < pair.length; index++) {
      const ws = pair[index]!;
      const peer = pair[1 - index]!;
      ws.off('message', early);
      // The first endpoint has its own early callback; remove just message listeners
      // before installing the bounded binary stream below.
      ws.removeAllListeners('message');
      send(ws, { version: 1, type: 'channel-ready' });
      const stream = createWebSocketStream(ws, { highWaterMark: 32768 });
      stream.on('error', c.close);
      streams.push(stream);
      let bytes = 0;
      ws.on('message', (data, binary) => {
        bytes += Buffer.isBuffer(data)
          ? data.length
          : data instanceof ArrayBuffer
            ? data.byteLength
            : data.reduce((sum, part) => sum + part.length, 0);
        if (
          !binary ||
          bytes > 2 * 1024 * 1024 ||
          ws.bufferedAmount > 262144 ||
          peer.bufferedAmount > 262144
        ) {
          c.close();
          return;
        }
        setImmediate(() => {
          if (ws.bufferedAmount > 262144 || peer.bufferedAmount > 262144) c.close();
        });
      });
    }
    pipeline(streams[0]!, streams[1]!, () => c.close());
    pipeline(streams[1]!, streams[0]!, () => c.close());
  }

  private watch(socket: WebSocket, valid: () => Promise<boolean>): void {
    socket.on('error', () => socket.terminate());
    let checking = false;
    let alive = true;
    socket.on('pong', () => {
      alive = true;
    });
    const timer = setInterval(() => {
      if (socket.readyState !== socket.OPEN) {
        clearInterval(timer);
        return;
      }
      if (checking) return;
      checking = true;
      void valid()
        .then((ok) => {
          if (socket.readyState !== socket.OPEN) {
            clearInterval(timer);
            return;
          }
          if (!ok || !alive) socket.terminate();
          else {
            alive = false;
            socket.ping();
          }
        })
        .catch(() => socket.terminate())
        .finally(() => {
          checking = false;
        });
    }, 1000);
    timer.unref();
    socket.once('close', () => clearInterval(timer));
  }
  close(): void {
    this.closed = true;
    for (const c of this.channels.values()) c.close();
    for (const socket of this.controls.values()) socket.terminate();
    this.controls.clear();
    this.instances.clear();
    this.rates.clear();
  }
}
