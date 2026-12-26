/**
 * Gateway link adapter (A05, design E/07).
 *
 * `DeviceHostServer` owns the Node socket transport. Real wearables/IoT
 * gateways deliver bytes over BLE GATT writes, MQTT messages, serial frames or
 * a vendor SDK callback instead, so this module adapts any frame-oriented link
 * to the same transport-free `DeviceSession`:
 *
 *   link frames ──► attachGatewayLink(session).receiveFrame(frame)
 *   reply lines ──► options.send(line) ──► link frames
 *
 * Guarantees:
 * - frames may arrive split or several lines at a time; only complete lines
 *   are dispatched, and requests run in arrival order (one at a time);
 * - an incomplete tail above `maxFrameBytes` closes the link instead of
 *   growing without bound;
 * - a new link gets a new session and must repeat hello/negotiate: reconnects
 *   never inherit a previous session's authorization;
 * - the adapter holds no execution authority, spawns nothing and imports no
 *   drivers. Sensors and actions stay injected ports on the session.
 *
 * Browser-safe: no node:* imports (TextEncoder/TextDecoder are globals).
 */

import { DeviceSession } from './device-session.js';
import { DEVICE_MAX_LINE_BYTES, type DeviceReply } from './protocol.js';

/** Default cap on pipelined complete frames awaiting sequential dispatch. */
export const DEFAULT_MAX_PENDING_FRAMES = 64;

export interface GatewayLinkOptions {
  /** Sends one reply line (including the trailing "\n") to the device. */
  send(frame: string): void | Promise<void>;
  /** Per-line and incomplete-tail ceiling; defaults to DEVICE_MAX_LINE_BYTES. */
  maxFrameBytes?: number;
  /** Maximum queued complete lines awaiting dispatch; defaults to 64. */
  maxPendingFrames?: number;
  log?: (event: string, detail?: string) => void;
}

export interface GatewayLink {
  /** Feeds one link frame (string or bytes) into the session. */
  receiveFrame(frame: string | Uint8Array): void;
  /** Terminal: stops dispatch, drops buffered input and revokes the session. */
  close(reason?: string): void;
  readonly closed: boolean;
  readonly replies: number;
}

export function attachGatewayLink(
  session: DeviceSession,
  options: GatewayLinkOptions
): GatewayLink {
  const maxBytes = options.maxFrameBytes ?? DEVICE_MAX_LINE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxFrameBytes must be a positive safe integer.');
  }
  const maxPending = options.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES;
  if (!Number.isSafeInteger(maxPending) || maxPending <= 0) {
    throw new RangeError('maxPendingFrames must be a positive safe integer.');
  }
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let pending = '';
  let closed = false;
  let replies = 0;
  let pendingFrames = 0;
  let chain: Promise<void> = Promise.resolve();

  const deliver = (reply: DeviceReply): void => {
    if (closed) return;
    replies += 1;
    const frame = `${JSON.stringify(reply)}\n`;
    try {
      const sent: unknown = options.send(frame);
      if (
        sent !== undefined &&
        sent !== null &&
        typeof (sent as PromiseLike<void>).then === 'function'
      ) {
        (sent as PromiseLike<void>).then(undefined, (error: unknown) =>
          closeLink(`send failed: ${messageOf(error)}`)
        );
      }
    } catch (error) {
      closeLink(`send failed: ${messageOf(error)}`);
    }
  };

  const closeLink = (reason: string): void => {
    if (closed) return;
    closed = true;
    pending = '';
    session.revoke(reason);
    options.log?.('device_link_closed', reason);
  };

  const dispatch = (line: string): void => {
    pendingFrames += 1;
    chain = chain
      .then(async () => {
        if (closed) return;
        const { reply, close } = await session.receive(line);
        deliver(reply);
        if (close) closeLink('device_session_closed');
      })
      .catch((error: unknown) => closeLink(`dispatch failed: ${messageOf(error)}`))
      .finally(() => {
        pendingFrames = Math.max(0, pendingFrames - 1);
      });
  };

  const receiveFrame = (frame: string | Uint8Array): void => {
    if (closed) return;
    pending += typeof frame === 'string' ? frame : decoder.decode(frame, { stream: true });
    let newline = pending.indexOf('\n');
    while (newline >= 0 && !closed) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (encoder.encode(line).length > maxBytes) {
        pending = '';
        deliver({
          v: 1,
          id: null,
          ok: false,
          error: {
            code: 'device_line_too_large',
            message: 'Request line exceeds the channel limit.'
          }
        });
        closeLink('device_line_too_large');
        return;
      }
      if (pendingFrames >= maxPending) {
        pending = '';
        deliver({
          v: 1,
          id: null,
          ok: false,
          error: {
            code: 'device_limit_exceeded',
            message: 'Pending request queue limit exceeded.'
          }
        });
        closeLink('device_limit_exceeded');
        return;
      }
      dispatch(`${line}\n`);
      newline = pending.indexOf('\n');
    }
    if (!closed && encoder.encode(pending).length > maxBytes) {
      // Complete lines were checked and queued above; only an oversized
      // incomplete tail is fatal, so a burst of small lines is still accepted.
      deliver({
        v: 1,
        id: null,
        ok: false,
        error: { code: 'device_line_too_large', message: 'Request line exceeds the channel limit.' }
      });
      closeLink('device_line_too_large');
    }
  };

  return {
    receiveFrame,
    close: (reason = 'device_link_closed') => closeLink(reason),
    get closed() {
      return closed;
    },
    get replies() {
      return replies;
    }
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
