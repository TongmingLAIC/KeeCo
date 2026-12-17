import type { PeerRelaySocketFactory } from '@keeco/connections/portable';
import { encodeBase64Text, decodeBase64Text } from '@keeco/contracts/base64';
import type { Duplex } from 'node:stream';
import type { TrustedSocketFacility } from '../src/trusted-socket.js';
/** The minimal socket surface PeerRelayClient touches, over the native WSS
 * facility. Channel bytes are base64 frames bounded by the facility limits. */
interface MobileRelaySocket {
  takeChannel(): number;
  send(data: unknown, options?: { binary?: boolean; fin?: boolean }): void;
  on(event: 'message', listener: (data: unknown, binary: boolean) => void): void;
  once(event: 'close', listener: () => void): void;
  once(event: 'message', listener: (data: unknown, binary: boolean) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  terminate(): void;
  close(code?: number, reason?: string): void;
  readyState: number;
  protocol: string;
  bufferedAmount: number;
}

function call<T>(facility: TrustedSocketFacility, operation: string, payload: unknown): T {
  const result = JSON.parse(facility.call(operation as never, JSON.stringify(payload))) as {
    value?: T;
    error?: string;
  };
  if (result.error) throw new Error(`socket_${result.error}`);
  return result.value as T;
}

/** Adapts a socket-facility job to the ws-shaped surface the relay client
 * expects. One pump per socket; binary frames are base64 in both directions. */
function openRelaySocket(
  facility: TrustedSocketFacility,
  url: URL,
  protocols: string[],
  headers: Record<string, string>
): MobileRelaySocket {
  const id = call<number>(facility, 'open', {
    url: url.toString(),
    headers,
    protocols
  });
  let writeSeq = 0;
  const writes = new Map<number, number>();
  const messageListeners = new Set<(data: unknown, binary: boolean) => void>();
  const closeListeners = new Set<() => void>();
  const errorListeners = new Set<(error: Error) => void>();
  let ready = false;
  let ended = false;
  let handedOff = false;
  let readyState = 0; // CONNECTING
  let negotiatedProtocol = '';
  let buffered = 0;
  const incoming: Array<{ data: string; binary: boolean }> = [];
  const deliver = () => {
    // Message listeners see one frame at a time, mirroring ws semantics.
    while (messageListeners.size) {
      const message = incoming.shift();
      if (!message) break;
      const data = message.binary ? decodeBase64Text(message.data) : message.data;
      for (const listener of [...messageListeners]) listener(data, message.binary);
    }
  };
  const end = (error?: Error) => {
    if (ended) return;
    ended = true;
    readyState = 3; // CLOSED
    incoming.length = 0;
    writes.clear();
    for (const listener of [...closeListeners]) listener();
    if (error) for (const listener of [...errorListeners]) listener(error);
    buffered = 0;
  };
  const pump = () => {
    if (ended || handedOff) return;
    try {
      const events = call<
        Array<{
          kind: string;
          data?: string;
          binary?: boolean;
          protocol?: string;
          writeId?: number;
          code?: string;
        }>
      >(facility, 'poll', { id });
      for (const event of events) {
        if (handedOff) {
          socket.terminate();
          return;
        }
        if (event.kind === 'ready') {
          ready = true;
          negotiatedProtocol = event.protocol ?? '';
          readyState = 1; // OPEN
        } else if (event.kind === 'message') {
          if (incoming.length >= 32) {
            end(new Error('socket_backpressure'));
            return;
          }
          incoming.push({ data: event.data ?? '', binary: event.binary === true });
          deliver();
        } else if (event.kind === 'written') {
          buffered -= writes.get(event.writeId!) ?? 0;
          writes.delete(event.writeId!);
        } else if (event.kind === 'error') {
          end(new Error(`socket_${event.code ?? 'network'}`));
          return;
        } else if (event.kind === 'closed') {
          end();
          return;
        }
      }
      deliver();
    } catch (error) {
      end(error instanceof Error ? error : new Error('socket_network'));
      return;
    }
    if (!handedOff && !ended) setTimeout(pump, 20);
  };
  setTimeout(pump, 0);
  const socket: MobileRelaySocket = {
    takeChannel() {
      if (!ready || ended || handedOff || writes.size) throw new Error('socket_unavailable');
      handedOff = true;
      return id;
    },
    get readyState() {
      return readyState;
    },
    get protocol() {
      return negotiatedProtocol;
    },
    get bufferedAmount() {
      return buffered;
    },
    send(data, options) {
      if (ended || handedOff || !ready) throw new Error('socket_closed');
      if (writes.size >= 16) throw new Error('socket_backpressure');
      const writeId = ++writeSeq;
      const binary = options?.binary === true;
      const text = typeof data === 'string' ? data : encodeBase64Text(data as Uint8Array);
      call(facility, 'send', { id, writeId, binary, data: text });
      const size =
        typeof data === 'string'
          ? new TextEncoder().encode(data).byteLength
          : (data as Uint8Array).byteLength;
      writes.set(writeId, size);
      buffered += size;
    },
    on(event, listener) {
      if (event === 'message') messageListeners.add(listener as never);
      else if (event === 'error') errorListeners.add(listener as never);
    },
    once(event, listener) {
      if (event === 'close') {
        const wrapped = () => {
          closeListeners.delete(wrapped);
          (listener as () => void)();
        };
        closeListeners.add(wrapped);
        return;
      }
      if (event === 'message') {
        const wrapped = (data: unknown, binary: boolean) => {
          messageListeners.delete(wrapped);
          (listener as (data: unknown, binary: boolean) => void)(data, binary);
        };
        messageListeners.add(wrapped);
      }
    },
    terminate() {
      try {
        call(facility, 'close', { id });
      } catch {
        /* native close is idempotent */
      }
      end();
    },
    close() {
      this.terminate();
    }
  };
  return socket;
}

/** After channel-ready, only the native TLS client may read or write this WSS job. */
function relayChannel(socket: MobileRelaySocket): Duplex {
  const socketId = socket.takeChannel();
  const stream = {
    socketId,
    get destroyed() {
      return socket.readyState === 3;
    },
    destroy() {
      socket.terminate();
      return stream;
    },
    on(event: string, listener: (error: Error) => void) {
      if (event === 'error') socket.on('error', listener);
      return stream;
    },
    once(event: string, listener: () => void) {
      if (event === 'close') socket.once('close', listener);
      return stream;
    }
  };
  return stream as unknown as Duplex;
}

export function mobileRelaySocketFactory(facility: TrustedSocketFacility): PeerRelaySocketFactory {
  return {
    connect: (url, protocols, headers) =>
      openRelaySocket(facility, url, protocols, headers) as never,
    stream: (socket) => relayChannel(socket as unknown as MobileRelaySocket)
  };
}
