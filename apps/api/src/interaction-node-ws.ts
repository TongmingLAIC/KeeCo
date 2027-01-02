/**
 * Remote node endpoint — the control-plane socket
 * binding for the node wire contract in @keeco/interaction-contracts. A
 * node initiates an outbound connection here and authenticates with the
 * hello possession handshake (credential from pairing — NOT a user
 * session, so this upgrade path is deliberately outside the session
 * guard); everything after hello is the transport-neutral
 * NodeControlSession: envelope minting under the credential secret,
 * receipt settlement, reconcile-on-report and the reassignment guard.
 *
 * This module binds a session to the socket and contributes nothing else
 * — the discipline is in the package, testable without a socket. Commands
 * flow through NodeDispatchExecutor (packages/interaction-node dispatch.ts,
 * wired in app.ts with this route's onReceipt + registry); the remote
 * PROVIDERS that will feed it real executions are WP08/WP11, so the
 * executor is composed and tested but unconsumed until then.
 */

import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import {
  NodeControlSession,
  type ControlPlaneSettlements,
  type NodeControlSessionOptions,
  type PairingAuthority
} from '@keeco/interaction-node';

export const INTERACTION_NODE_PROTOCOL = 'keeco.interaction-node.v1';
export const INTERACTION_NODE_PATH = '/api/v1/interactions/node';

/** Node messages are small JSON envelopes; args ride references, not bytes. */
const INTERACTION_NODE_READ_LIMIT = 64 << 10;

export interface InteractionNodeRouteOptions {
  readonly authority: PairingAuthority;
  readonly authorityDomain: string;
  readonly now?: () => number;
  readonly settlements?: ControlPlaneSettlements;
  readonly onUnacknowledgedEffect?: NodeControlSessionOptions['onUnacknowledgedEffect'];
  readonly onReceipt?: NodeControlSessionOptions['onReceipt'];
}

/**
 * Live sessions by node id — the dispatch consumer's lookup. A second
 * connection for the same node supersedes the first (the old session
 * detaches); the registry never holds more than one session per node.
 */
export class NodeControlRegistry {
  private readonly sessions = new Map<string, NodeControlSession>();

  constructor(private readonly onSuperseded?: (session: NodeControlSession) => void) {}

  register(nodeId: string, session: NodeControlSession): void {
    const previous = this.sessions.get(nodeId);
    if (previous !== undefined && previous !== session) this.onSuperseded?.(previous);
    this.sessions.set(nodeId, session);
  }

  unregister(nodeId: string, session: NodeControlSession): void {
    if (this.sessions.get(nodeId) === session) this.sessions.delete(nodeId);
  }

  sessionFor(nodeId: string): NodeControlSession | null {
    return this.sessions.get(nodeId) ?? null;
  }

  /** Every currently-connected node id (qualification push fan-out). */
  nodeIds(): string[] {
    return [...this.sessions.keys()];
  }

  size(): number {
    return this.sessions.size;
  }
}

export function registerInteractionNodeRoute(
  app: FastifyInstance,
  options: InteractionNodeRouteOptions
): NodeControlRegistry {
  const registry = new NodeControlRegistry((superseded) => superseded.detach());

  app.get(INTERACTION_NODE_PATH, { websocket: true }, (socket: WebSocket) => {
    const offered = (socket.protocol ?? '').split(',').map((entry) => entry.trim());
    if (!offered.includes(INTERACTION_NODE_PROTOCOL)) {
      socket.close(1002, 'interaction node subprotocol required');
      return;
    }
    const session = new NodeControlSession({
      authority: options.authority,
      authorityDomain: options.authorityDomain,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.settlements !== undefined ? { settlements: options.settlements } : {}),
      ...(options.onUnacknowledgedEffect !== undefined
        ? { onUnacknowledgedEffect: options.onUnacknowledgedEffect }
        : {}),
      ...(options.onReceipt !== undefined ? { onReceipt: options.onReceipt } : {})
    });
    const detachAndUnregister = (): void => {
      const nodeId = session.nodeClaims()?.nodeId;
      session.detach();
      if (nodeId !== null && nodeId !== undefined) registry.unregister(nodeId, session);
    };
    session.attach({
      send: (message) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      },
      close: (code, reason) => {
        if (socket.readyState === socket.OPEN) socket.close(code, reason);
      }
    });
    socket.on('message', (data: Buffer) => {
      if (data.byteLength > INTERACTION_NODE_READ_LIMIT) {
        socket.close(1009, 'message too big');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        parsed = data.toString('utf8');
      }
      // The session closes the socket itself on protocol violations; after
      // each message the registry picks up a verified hello (idempotent),
      // only while the session is still live on an open socket.
      void session
        .handle(parsed)
        .then(() => {
          if (session.state() !== 'ready' || socket.readyState !== socket.OPEN) return;
          const claims = session.nodeClaims();
          if (claims !== null) registry.register(claims.nodeId, session);
        })
        .catch(() => {
          detachAndUnregister();
          socket.terminate();
        });
    });
    socket.on('close', () => {
      detachAndUnregister();
    });
    socket.on('error', () => {
      detachAndUnregister();
      socket.terminate();
    });
  });

  return registry;
}
