import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import type { NodeCredentialClaims, NodeMessage } from '@keeco/interaction-contracts';
import { nodeMessageSchema, NODE_PROTOCOL_VERSION } from '@keeco/interaction-contracts';
import { computeHelloOkProof, computeHelloProof, hexProofsEqual } from './handshake.js';
import type { NodeRemoteLink } from './remote.js';

/**
 * Node-side outbound WSS client — design §14: the NODE initiates the
 * connection. Sequence: open the socket, send the hello possession proof
 * over a fresh nonce, wait for hello-ok and verify the control plane
 * answered the SAME nonce under the SAME secret and speaks the authority
 * domain this credential was paired for — only then attach the
 * NodeRemoteLink, whose attach report starts reconcile.
 *
 * Reconnect/backoff policy belongs to the embedding node process; this
 * client connects once per call and fails honestly.
 */

export const INTERACTION_NODE_SUBPROTOCOL = 'keeco.interaction-node.v1';

/**
 * Default inbound WebSocket frame cap (1 MiB). Command envelopes carry digests
 * rather than bulk payloads, which travel over the HTTP broker channel.
 */
export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 1 << 20;

export type NodeClientConnectionRefusal =
  | { kind: 'socket'; detail: string }
  | { kind: 'closed_before_hello' }
  | { kind: 'credential_refused'; detail: string }
  | { kind: 'timeout' }
  | { kind: 'bad_hello_ok'; detail: string }
  | { kind: 'authority_domain'; detail: string };

export interface NodeWsClientOptions {
  /** wss://…/api/v1/interactions/node — the control-plane node endpoint. */
  readonly url: string | URL;
  readonly claims: NodeCredentialClaims;
  readonly secret: string;
  readonly link: NodeRemoteLink;
  readonly subprotocol?: string;
  readonly helloTimeoutMs?: number;
  /** Maximum inbound WebSocket payload size in bytes (default 1 MiB). */
  readonly maxPayloadBytes?: number;
  readonly now?: () => number;
  /** Test seam for the nonce source; production uses random bytes. */
  readonly nonce?: () => string;
}

function proofsEqual(a: string, b: string): boolean {
  return hexProofsEqual(a, b);
}

export class NodeWsClient {
  private readonly options: Required<
    Pick<
      NodeWsClientOptions,
      'subprotocol' | 'helloTimeoutMs' | 'maxPayloadBytes' | 'now' | 'nonce'
    >
  > &
    NodeWsClientOptions;
  private socket: WebSocket | null = null;

  constructor(options: NodeWsClientOptions) {
    const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES;
    if (!Number.isSafeInteger(maxPayloadBytes) || maxPayloadBytes <= 0) {
      throw new RangeError('maxPayloadBytes must be a positive safe integer');
    }
    this.options = {
      subprotocol: INTERACTION_NODE_SUBPROTOCOL,
      helloTimeoutMs: 10_000,
      now: () => Date.now(),
      nonce: () => randomBytes(16).toString('hex'),
      ...options,
      maxPayloadBytes
    };
  }

  /**
   * Connect, handshake, attach the link. Resolves once the link is live
   * (its attach journal-report has been sent); refuses with the precise
   * handshake failure otherwise. One connection per call — call again
   * after a drop to reconnect (fresh hello, same journal).
   */
  connect(): Promise<
    { status: 'connected' } | { status: 'refused'; refusal: NodeClientConnectionRefusal }
  > {
    return new Promise((resolve) => {
      let settled = false;
      // Only the handlers registered below are ever removed — never
      // removeAllListeners(), which would strip the ws library's own.
      let cleanup: () => void = () => {};
      const finish = (
        result:
          { status: 'connected' } | { status: 'refused'; refusal: NodeClientConnectionRefusal }
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (result.status !== 'connected' && this.socket !== null) {
          const closing = this.socket;
          this.socket = null;
          cleanup();
          // Retain a no-op error handler across terminate() so an asynchronous
          // abort error on a CONNECTING socket cannot surface as uncaught.
          closing.on('error', () => {});
          closing.terminate();
        }
        resolve(result);
      };

      let socket: WebSocket;
      try {
        socket = new WebSocket(this.options.url.toString(), this.options.subprotocol, {
          handshakeTimeout: this.options.helloTimeoutMs,
          followRedirects: false,
          perMessageDeflate: false,
          maxPayload: this.options.maxPayloadBytes
        });
      } catch (error) {
        finish({
          status: 'refused',
          refusal: { kind: 'socket', detail: (error as Error).message }
        });
        return;
      }
      this.socket = socket;
      const timer = setTimeout(() => {
        finish({ status: 'refused', refusal: { kind: 'timeout' } });
      }, this.options.helloTimeoutMs + 5_000);
      timer.unref?.();

      const nonce = this.options.nonce();
      const hello: NodeMessage = {
        type: 'hello',
        protocolVersion: NODE_PROTOCOL_VERSION,
        nodeId: this.options.claims.nodeId,
        nonce,
        proof: computeHelloProof(this.options.secret, {
          nodeId: this.options.claims.nodeId,
          nonce
        })
      };

      const onError = (error: Error): void => {
        finish({ status: 'refused', refusal: { kind: 'socket', detail: error.message } });
      };
      const onClose = (code: number, reason: Buffer): void => {
        // A 4xxx close during the handshake is the control plane refusing
        // the credential — surface the reason instead of a bare close.
        if (code >= 4000) {
          finish({
            status: 'refused',
            refusal: { kind: 'credential_refused', detail: reason.toString('utf8') }
          });
          return;
        }
        finish({ status: 'refused', refusal: { kind: 'closed_before_hello' } });
      };
      const onOpen = (): void => {
        socket.send(JSON.stringify(hello));
      };
      const onMessage = (data: WebSocket.RawData, isBinary: boolean): void => {
        if (isBinary) {
          finish({ status: 'refused', refusal: { kind: 'bad_hello_ok', detail: 'binary frame' } });
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString('utf8'));
        } catch {
          finish({ status: 'refused', refusal: { kind: 'bad_hello_ok', detail: 'undecodable' } });
          return;
        }
        const message = nodeMessageSchema.safeParse(parsed);
        if (!message.success || message.data.type !== 'hello-ok') {
          finish({
            status: 'refused',
            refusal: { kind: 'bad_hello_ok', detail: 'expected hello-ok' }
          });
          return;
        }
        const ok = message.data;
        if (ok.nodeId !== this.options.claims.nodeId || ok.nonce !== nonce) {
          finish({
            status: 'refused',
            refusal: { kind: 'bad_hello_ok', detail: 'nonce/node echo' }
          });
          return;
        }
        if (ok.authorityDomain !== this.options.claims.authorityDomain) {
          finish({
            status: 'refused',
            refusal: { kind: 'authority_domain', detail: ok.authorityDomain }
          });
          return;
        }
        // Mutual half (§14 双向身份确认): the control plane must answer our
        // nonce under the shared secret, or it is not the authority this
        // credential was paired with — beyond whatever TLS already proved.
        const expected = computeHelloOkProof(this.options.secret, {
          nodeId: ok.nodeId,
          nonce: ok.nonce
        });
        if (!proofsEqual(expected, ok.proof)) {
          finish({ status: 'refused', refusal: { kind: 'bad_hello_ok', detail: 'proof' } });
          return;
        }
        // Handshake complete — hand the socket to the session phase.
        cleanup();
        this.pump(socket);
        finish({ status: 'connected' });
      };

      socket.on('error', onError);
      socket.on('close', onClose);
      socket.on('open', onOpen);
      socket.on('message', onMessage);
      cleanup = () => {
        socket.off('error', onError);
        socket.off('close', onClose);
        socket.off('open', onOpen);
        socket.off('message', onMessage);
      };
    });
  }

  /** Connected socket state for embedding processes. */
  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.socket?.close(1000, 'node client close');
    this.socket = null;
    this.options.link.detach();
  }

  private pump(socket: WebSocket): void {
    socket.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      if (isBinary) {
        socket.close(1002, 'binary frame');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        parsed = data.toString('utf8');
      }
      // Refusals are audited by the link; a bad inbound message never
      // tears the connection down from the node side on its own.
      void this.options.link.handle(parsed);
    });
    socket.on('close', () => this.options.link.detach());
    socket.on('error', () => {
      this.options.link.detach();
      socket.terminate();
    });
    this.options.link.attach(
      {
        send: (message: NodeMessage) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
        },
        close: () => socket.close(1000, 'node link close')
      },
      this.options.now()
    );
  }
}
