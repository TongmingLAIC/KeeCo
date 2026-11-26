/**
 * Wire schemas for the live channels (WP06, design §12.1).
 *
 * One WSS connection per client carries three frame kinds: view frames
 * (gateway → viewer, bounded, ack-credited), acks (viewer → gateway) and
 * control input (controller → node boundary). Task-level events stay on the
 * HTTP event tail — these schemas are only the REALTIME lanes. The actual
 * socket server lives in the API app; this module is the versioned wire
 * contract both ends parse, so a native mobile client can implement the
 * same lanes from the schema alone.
 *
 * Watching starts from a watch request whose ticket came from the HTTP view
 * negotiation (POST /view) — the socket never mints tickets, so admission
 * authority stays with the gateway the routes already drive.
 */

import { z } from 'zod';
import { coordinateTransformSchema, humanControlActionSchema } from '@keeco/interaction-contracts';

export const VIEW_WIRE_VERSION = 1;

export const viewFrameMessageSchema = z.strictObject({
  wireVersion: z.literal(VIEW_WIRE_VERSION),
  lane: z.literal('view'),
  resourceId: z.string().min(1).max(128),
  frameId: z.number().int().min(1),
  revision: z.number().int().min(0),
  frameRef: z.string().min(1).max(128),
  mimeType: z.enum(['image/jpeg', 'image/png']),
  byteSize: z.number().int().min(0),
  /** Opaque reference the transport resolves to bytes — never inline here. */
  dataRef: z.string().min(1).max(256),
  transform: coordinateTransformSchema,
  capturedAt: z.string().min(1).max(64),
  /** Frames the viewer missed before this one (resume marker, A27). */
  missed: z.number().int().min(0).max(1_000).optional()
});
export type ViewFrameMessage = z.infer<typeof viewFrameMessageSchema>;

export const viewAckMessageSchema = z.strictObject({
  wireVersion: z.literal(VIEW_WIRE_VERSION),
  lane: z.literal('ack'),
  resourceId: z.string().min(1).max(128),
  /** Viewer acks everything up to this frame id; credit is restored. */
  upToFrameId: z.number().int().min(0)
});
export type ViewAckMessage = z.infer<typeof viewAckMessageSchema>;

export const controlInputMessageSchema = z.strictObject({
  wireVersion: z.literal(VIEW_WIRE_VERSION),
  lane: z.literal('control'),
  resourceId: z.string().min(1).max(128),
  /** Controller token from the takeover grant (never a session cookie). */
  controllerToken: z.string().min(1).max(128),
  action: humanControlActionSchema,
  /** Opaque handle the result echoes — the control lane is not queued, but
   * the sender correlating its own send needs one marker. */
  requestKey: z.string().min(1).max(128)
});
export type ControlInputMessage = z.infer<typeof controlInputMessageSchema>;

export const controlResultMessageSchema = z.strictObject({
  wireVersion: z.literal(VIEW_WIRE_VERSION),
  lane: z.literal('control_result'),
  resourceId: z.string().min(1).max(128),
  /** Echo of the input's dedupe marker — control lane is not queued, but a
   * viewer correlating its own send needs one opaque handle. */
  requestKey: z.string().min(1).max(128),
  settled: z.boolean(),
  /** Receipt execution vocabulary when settled with a receipt. */
  execution: z.enum(['completed', 'rejected', 'failed', 'interrupted', 'unknown']).optional(),
  /** Boundary/executor refusal code when settled without a receipt. */
  errorCode: z.string().min(1).max(64).optional()
});
export type ControlResultMessage = z.infer<typeof controlResultMessageSchema>;

/** Watch request: present the HTTP-negotiated ticket and (optionally) the
 * reconnect cursor from a previous view session (A27 resume). */
export const watchRequestMessageSchema = z.strictObject({
  wireVersion: z.literal(VIEW_WIRE_VERSION),
  lane: z.literal('watch'),
  resourceId: z.string().min(1).max(128),
  /** From POST /view (negotiateView) — short-lived, bound to fence/account. */
  ticketRef: z.string().min(1).max(128),
  /** Last frame id the viewer rendered; null/omitted = start at newest. */
  cursor: z.number().int().min(0).nullable().optional()
});
export type WatchRequestMessage = z.infer<typeof watchRequestMessageSchema>;

export const watchResultMessageSchema = z.strictObject({
  wireVersion: z.literal(VIEW_WIRE_VERSION),
  lane: z.literal('watch_result'),
  resourceId: z.string().min(1).max(128),
  admitted: z.boolean(),
  /** Gateway refusal code when not admitted (ticket/fence/account bounds). */
  refused: z.string().min(1).max(64).optional()
});
export type WatchResultMessage = z.infer<typeof watchResultMessageSchema>;

const inboundMessageSchema = z.discriminatedUnion('lane', [
  watchRequestMessageSchema,
  viewAckMessageSchema,
  controlInputMessageSchema
]);

/** Parse one inbound wire message (viewer→server lanes only). */
export function parseInbound(raw: unknown): z.infer<typeof inboundMessageSchema> | null {
  const message = inboundMessageSchema.safeParse(raw);
  return message.success ? message.data : null;
}
