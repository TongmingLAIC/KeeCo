import { PeerTrustError } from '@keeco/identity/portable';
import {
  PeerRelayClient,
  type PeerRelayIceServer,
  type PeerRelaySocketFactory
} from '@keeco/connections/portable';
import { encodeBase64Text, decodeBase64Text } from '@keeco/contracts/base64';
import type { Duplex } from 'node:stream';
import type { TrustedSocketFacility } from '../src/trusted-socket.js';
import type { PeerAlternateTransport } from '@keeco/connections/portable';
import type {
  OutboundCredentialPort,
  PeerPair,
  SqlitePeerTrustStore
} from '@keeco/identity/portable';

/** The minimal socket surface PeerRelayClient touches, over the native WSS
 * facility. Channel bytes are base64 frames bounded by the facility limits. */
interface MobileRelaySocket {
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
): MobileRelaySocket & { socketId: number } {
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
    if (ended) return;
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
    setTimeout(pump, 20);
  };
  setTimeout(pump, 0);
  const socket: MobileRelaySocket & { socketId: number } = {
    socketId: id,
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
      if (ended || !ready) throw new Error('socket_closed');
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

/** A byte Duplex over one relay socket. `socketId` lets the native
 * request-channel/accept-channel operations drive TLS over this facility job.
 * Only the methods the peer core uses are implemented; Node's Duplex satisfies
 * the same shape on desktop. */
function relayStream(socket: MobileRelaySocket & { socketId: number }): Duplex {
  const listeners = { data: new Set<(chunk: Uint8Array) => void>(), close: new Set<() => void>() };
  let ended = false;
  socket.on('message', (data, binary) => {
    if (ended) return;
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : (data as Uint8Array);
    void binary;
    for (const listener of [...listeners.data]) listener(bytes);
  });
  socket.once('close', () => {
    if (ended) return;
    ended = true;
    for (const listener of [...listeners.close]) listener();
  });
  const stream = {
    socketId: socket.socketId,
    write(chunk: Uint8Array | string, encoding?: unknown, callback?: (error?: Error) => void) {
      try {
        socket.send(chunk, { binary: true });
        callback?.();
      } catch (error) {
        callback?.(error instanceof Error ? error : new Error('socket_write_failed'));
      }
    },
    destroy(error?: Error) {
      if (ended) return;
      ended = true;
      socket.terminate();
      for (const listener of [...listeners.close]) listener();
      if (error) throw error;
    },
    on(event: string, listener: never) {
      if (event === 'data') listeners.data.add(listener as never);
      else if (event === 'close') listeners.close.add(listener as never);
      return stream;
    },
    once(event: string, listener: () => void) {
      if (event === 'close') listeners.close.add(listener);
      return stream;
    },
    destroyed: false
  } as unknown as Duplex;
  return stream;
}

/** Facility-backed factory; mirrors peer-relay-node.ts on desktop. */
export function mobileRelaySocketFactory(facility: TrustedSocketFacility): PeerRelaySocketFactory {
  return {
    connect: (url, protocols, headers) => {
      const socket = openRelaySocket(facility, url, protocols, headers);
      return socket as never;
    },
    stream: (socket) => relayStream(socket as unknown as MobileRelaySocket & { socketId: number })
  };
}

export interface MobileRelayDeps {
  peer: {
    trust: Pick<
      SqlitePeerTrustStore,
      'session' | 'pairsForOwner' | 'remoteWindows' | 'time' | 'pair' | 'invitationForRetry'
    > &
      Partial<Pick<SqlitePeerTrustStore, 'checkpointExpiries'>>;
    resolveInvitationCode(token: string, code: string, connectionId?: string): Promise<unknown>;
    sync(token: string, pairingId: string): Promise<unknown>;
  };
  sockets: TrustedSocketFacility;
  links: {
    list(ownerId: string): Promise<
      Array<{
        id: string;
        ownerId: string;
        state: string;
        deviceId: string | null;
        instanceId?: string;
        baseUrl: string;
        targetScope: string;
      }>
    >;
  };
  credentials: Pick<OutboundCredentialPort, 'outboundCredentialOf'>;
  resolve(): Promise<{ ownerId: string; scope?: { status: string } } | null>;
}

/** Mobile alternate transport: one relay client per connected account link,
 * following the desktop LocalPeerRelay consent model. */
export class MobileRelayTransport implements PeerAlternateTransport {
  private readonly clients = new Map<string, { client: PeerRelayClient; signature: string }>();
  private closed = false;
  private refreshWork: Promise<void> | undefined;
  private readonly factory: PeerRelaySocketFactory;

  constructor(private readonly deps: MobileRelayDeps) {
    this.factory = mobileRelaySocketFactory(deps.sockets);
  }

  private async facts() {
    const account = await this.deps.resolve();
    if (!account?.scope || account.scope.status !== 'active' || this.closed)
      return {
        pairs: [] as PeerPair[],
        links: [] as Awaited<ReturnType<typeof this.deps.links.list>>
      };
    return {
      pairs: await this.deps.peer.trust.pairsForOwner(account.ownerId),
      links: await this.deps.links.list(account.ownerId)
    };
  }

  refresh(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return (this.refreshWork ??= this.refreshOnce().finally(() => {
      this.refreshWork = undefined;
    }));
  }

  private async refreshOnce() {
    const facts = await this.facts();
    const enabled = facts.links.filter(
      (link) =>
        link.state === 'connected' &&
        link.instanceId &&
        link.deviceId &&
        facts.pairs.some(
          (pair) =>
            (pair.relayRoutes ?? []).some((route) => route.connectionId === link.id) ||
            (pair.remoteRoute && pair.remoteRoute.connectionId === link.id)
        )
    );
    for (const [id, entry] of this.clients)
      if (!enabled.some((link) => link.id === id && JSON.stringify(link) === entry.signature)) {
        entry.client.close();
        this.clients.delete(id);
      }
    for (const link of enabled) {
      if (this.clients.has(link.id)) continue;
      const client = new PeerRelayClient(
        {
          baseUrl: link.baseUrl,
          instanceId: link.instanceId!,
          deviceId: link.deviceId!,
          credential: async () => {
            const proof = await this.deps.credentials.outboundCredentialOf(link.targetScope);
            if (proof?.kind !== 'ok' || new URL(proof.baseUrl).href !== new URL(link.baseUrl).href)
              throw new PeerTrustError('peer_relay_credential_unavailable');
            return proof.deviceKey;
          }
        },
        async () => {
          /* Bootstrap invitations are not served by the mobile transport yet. */
        },
        this.factory
      );
      this.clients.set(link.id, { client, signature: JSON.stringify(link) });
    }
  }

  iceServers(): PeerRelayIceServer[] {
    const servers: PeerRelayIceServer[] = [];
    for (const entry of this.clients.values())
      for (const ice of entry.client.iceServers) {
        if (servers.some((existing) => existing.urls === ice.urls)) continue;
        servers.push(ice);
      }
    return servers;
  }

  private async link(token: string, connectionId: string) {
    const { ownerId } = (await this.deps.peer.trust.session(token)) as { ownerId: string };
    const link = (await this.deps.links.list(ownerId)).find((entry) => entry.id === connectionId);
    if (!link || link.state !== 'connected' || !link.deviceId || !link.instanceId)
      throw new PeerTrustError('peer_remote_service_required', 409);
    return link;
  }

  private clientFor(link: { id: string }) {
    const entry = this.clients.get(link.id);
    if (!entry) throw new PeerTrustError('peer_relay_unavailable', 503);
    return entry.client;
  }

  async connect(pair: PeerPair, controlOnly = false): Promise<Duplex> {
    await this.refresh();
    const current = (await this.facts()).pairs.find((item) => item.id === pair.id);
    const trust = this.deps.peer.trust;
    const now = await trust.time();
    const nowMs = Date.parse(now);
    const revocationDeadline =
      current?.state === 'revoked' && current.updatedAt
        ? Date.parse(current.updatedAt) + 600000
        : NaN;
    const revoking = revocationDeadline > nowMs;
    if (controlOnly && revocationDeadline <= nowMs)
      await trust.checkpointExpiries?.([new Date(revocationDeadline).toISOString()], now);
    if (!current || (current.state !== 'paired' && !(controlOnly && revoking)))
      throw new PeerTrustError('peer_relay_unavailable', 503);
    const routes = current.relayRoutes ?? [];
    const expired = routes.filter((route) => Date.parse(route.expiresAt) <= nowMs);
    if (expired.length)
      await trust.checkpointExpiries?.(
        expired.map((route) => route.expiresAt),
        now
      );
    for (const route of routes) {
      const client = this.clients.get(route.connectionId)?.client;
      if (
        !(Date.parse(route.expiresAt) > nowMs) ||
        !client ||
        client.connection.instanceId !== route.instanceId
      )
        continue;
      return client.connect(route.remoteDeviceId, undefined, controlOnly);
    }
    throw new PeerTrustError('peer_relay_unavailable', 503);
  }

  async connectPending(pair: PeerPair): Promise<Duplex> {
    await this.refresh();
    const trust = this.deps.peer.trust;
    const current = await trust.pair(pair.id);
    const route = current.remoteRoute;
    const retry = await trust.invitationForRetry(current);
    const now = await trust.time();
    const nowMs = Date.parse(now);
    const invitation = retry?.invitation.version === 2 ? retry.invitation : undefined;
    if (
      current.state !== 'pending' ||
      !route ||
      !(Date.parse(route.expiresAt) > nowMs) ||
      !invitation ||
      !(Date.parse(invitation.expiresAt) > nowMs)
    ) {
      if (current.state === 'pending')
        await trust.checkpointExpiries?.([route?.expiresAt, invitation?.expiresAt], now);
      throw new PeerTrustError('peer_invitation_expired', 410);
    }
    const client = this.clients.get(route.connectionId)?.client;
    if (
      !client ||
      client.connection.instanceId !== route.instanceId ||
      client.connection.baseUrl !== route.baseUrl
    )
      throw new PeerTrustError('peer_relay_unavailable', 503);
    return client.connect(route.remoteDeviceId, {
      invitationId: invitation.invitationId,
      ticket: invitation.relay.ticket
    });
  }

  async command(token: string, action: string, input: unknown): Promise<unknown> {
    if (action === 'remote-services') {
      const { ownerId } = (await this.deps.peer.trust.session(token)) as { ownerId: string };
      const services = (await this.deps.links.list(ownerId))
        .filter((link) => link.state === 'connected' && link.instanceId && link.deviceId)
        .map((link) => ({
          id: link.id,
          name: new URL(link.baseUrl).host,
          baseUrl: link.baseUrl,
          instanceId: link.instanceId!
        }));
      return { services };
    }
    if (action === 'remote-invite') {
      const request = input as { connectionId: string; ttlSeconds: number; label?: string };
      const link = await this.link(token, request.connectionId);
      const client = this.clientFor(link);
      await client.start();
      // Invitation issuance stays with the trust owner via the platform request
      // over the relay control channel; the trusted core resolves the receipt.
      throw new PeerTrustError('peer_remote_service_required', 409);
    }
    throw new PeerTrustError('peer_operation_unavailable', 404);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.clients.values()) entry.client.close();
    this.clients.clear();
  }
}
