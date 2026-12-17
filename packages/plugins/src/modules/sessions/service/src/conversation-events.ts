import {
  sessionProcessSchema,
  sessionConversationEventSchema,
  type SessionConversationEvent
} from '@keeco/contracts';
import { projectSessionProcess } from './process-projection.js';
import { sessionEventItemShape } from './projection.js';
import type { AppendEventInput, SessionEventRow } from './ports.js';

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
/** Host-owned interpretation at the existing producer commit seam. It never
 * executes a command. Receipts and approval identities remain in the same event. */
export function prepareConversationEvent(
  event: AppendEventInput,
  sessionId: string
): AppendEventInput {
  if (!event.itemId || event.type === 'process.updated') return event;
  const shape = sessionEventItemShape(event);
  if (!shape) return event;
  const { kind, payload } = shape;
  const process = projectSessionProcess({
    itemId: event.itemId,
    sessionId,
    kind,
    revision: 0,
    throughCursor: '0',
    parentItemId: typeof payload['parentItemId'] === 'string' ? payload['parentItemId'] : null,
    audience: event.audience ?? 'members',
    payload
  });
  return { ...event, payload: { ...object(event.payload), conversation: process } };
}

/** Old durable records use the same host adapter without rewriting history. */
export function conversationEvent(row: SessionEventRow): SessionConversationEvent | null {
  if (!row.itemId) return null;
  if (!sessionEventItemShape(row)) return null;
  const original = object(row.payload);
  const parsed = sessionProcessSchema.safeParse(
    row.type === 'process.updated'
      ? original['process']
      : (original['conversation'] ??
          object(prepareConversationEvent(row, row.sessionId).payload)['conversation'])
  );
  if (!parsed.success) return null;
  const { title: _title, summary: _summary, nextStep: _nextStep, ...process } = parsed.data;
  const runId = object(row.cause)['runId'];
  if (
    !process.runId &&
    row.type === 'knowledge.retrieved' &&
    typeof runId === 'string' &&
    runId.length > 0 &&
    runId.length <= 200
  )
    process.runId = runId;
  return sessionConversationEventSchema.parse({
    eventId: row.eventId,
    seq: String(row.seq),
    type: row.type,
    itemId: row.itemId,
    occurredAt: row.occurredAt.toISOString(),
    process
  });
}
