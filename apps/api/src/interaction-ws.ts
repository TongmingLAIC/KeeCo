/**
 * Interaction live lanes over WebSocket — the socket
 * binding for the versioned wire contract in @keeco/interaction-view
 * transport.ts. One connection per client carries the three REALTIME lanes
 * (view frames, acks, control input); task-level events stay on the HTTP
 * event tail, and watching authority (tickets) is minted only by the HTTP
 * view negotiation. This module binds a ViewLaneSession to the socket and
 * contributes nothing else — the admission, backpressure and control
 * boundary rules live in the packages, testable without a socket.
 *
 * No frame source is composed in the current profiles, so in production a
 * connected viewer is admitted but receives no frames — the honest behavior
 * until the provider screencast source is wired. The lanes
 * themselves (admission, ack credit, control CAS) are fully live.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import {
  FrameHub,
  ViewLaneSession,
  type ControlChannel,
  type ViewGateway
} from '@keeco/interaction-view';

export const INTERACTION_VIEW_PROTOCOL = 'keeco.interaction-view.v1';
export const INTERACTION_VIEW_PATH = '/api/v1/interactions/view';

/** Lane messages are small JSON metadata frames; bytes never ride the socket. */
const INTERACTION_LANE_READ_LIMIT = 64 << 10;

export interface InteractionViewRouteOptions {
  readonly gateway: ViewGateway;
  readonly control: ControlChannel;
  readonly hub: FrameHub;
  /** Live fence per resource (the interaction store is the truth). */
  fenceOf(resourceId: string): Promise<number>;
  /**
   * Live use-authorization for CONTINUED watching (revocation gate): true =
   * the account may keep receiving this resource's frames. Throttled per
   * watch by the lane session; absence = no enterprise overlay.
   */
  verifyResourceUse?(accountId: string, resourceId: string): Promise<boolean>;
  /** Throttle window passed through to the lane session (default 2000ms). */
  readonly useRecheckIntervalMs?: number;
  /** The authenticated account for this connection — never from the wire. */
  resolveSubjectId(request: FastifyRequest): string;
}

export function registerInteractionViewRoute(
  app: FastifyInstance,
  options: InteractionViewRouteOptions
): void {
  const { gateway, control, hub, resolveSubjectId } = options;

  app.get(INTERACTION_VIEW_PATH, { websocket: true }, (socket: WebSocket, request) => {
    const offered = (request.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((entry) => entry.trim());
    if (!offered.includes(INTERACTION_VIEW_PROTOCOL)) {
      socket.close(1002, '需要 interaction 画面子协议');
      return;
    }
    let session: ViewLaneSession | null = null;
    socket.on('message', (data: Buffer) => {
      if (data.byteLength > INTERACTION_LANE_READ_LIMIT) {
        socket.close(1009, '消息过大');
        return;
      }
      // Undecodable JSON is the same protocol error as an undecodable
      // message: hand the raw text to the session, whose schema parse fails
      // and closes with 1002 — one place decides the violation close.
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        parsed = data.toString('utf8');
      }
      void session?.handleInbound(parsed);
    });
    socket.on('close', () => session?.dispose());
    socket.on('error', () => {
      session?.dispose();
      socket.terminate();
    });
    session = new ViewLaneSession({
      gateway,
      control,
      hub,
      fenceOf: options.fenceOf,
      ...(options.verifyResourceUse
        ? {
            verifyResourceUse: (resourceId: string) => {
              const subjectId = resolveSubjectId(request);
              return options.verifyResourceUse!(subjectId, resourceId);
            },
            useRecheckIntervalMs: options.useRecheckIntervalMs
          }
        : {}),
      subjectId: resolveSubjectId(request),
      sink: {
        send: (message) => {
          if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
        },
        close: (code, reason) => {
          if (socket.readyState === socket.OPEN) socket.close(code, reason);
        }
      }
    });
  });
}
