import {
  sessionProcessSchema,
  sessionConversationEventSchema,
  type SessionConversationEvent,
  type SessionItemView
} from '@keeco/contracts';
import { projectSessionProcess } from './process-projection.js';
import { sessionEventItemShape } from './projection.js';
import type { AppendEventInput, SessionEventRow } from './ports.js';

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function eventItem(event: AppendEventInput, sessionId: string): SessionItemView | null {
  if (!event.itemId) return null;
  const shape = sessionEventItemShape(event);
  if (!shape) return null;
  const { kind, payload } = shape;
  return {
    itemId: event.itemId,
    sessionId,
    kind,
    revision: 0,
    throughCursor: '0',
    parentItemId: typeof payload['parentItemId'] === 'string' ? payload['parentItemId'] : null,
    audience: event.audience ?? 'members',
    payload
  };
}

/** Host-owned interpretation at the existing producer commit seam. It never
 * executes a command. Receipts and approval identities remain in the same event. */
export function prepareConversationEvent(
  event: AppendEventInput,
  sessionId: string
): AppendEventInput {
  if (event.type === 'process.updated') return event;
  const item = eventItem(event, sessionId);
  if (!item) return event;
  const process = projectSessionProcess(item);
  return { ...event, payload: { ...object(event.payload), conversation: process } };
}

/** Old durable records use the same host adapter without rewriting history. */
export function conversationEvent(row: SessionEventRow): SessionConversationEvent | null {
  const item = eventItem(row, row.sessionId);
  if (!item) return null;
  const original = object(row.payload);
  const parsed = sessionProcessSchema.safeParse(
    row.type === 'process.updated'
      ? original['process']
      : (original['conversation'] ?? projectSessionProcess(item))
  );
  if (!parsed.success) return null;
  // Stored calls can predate the visibility policy used by the hydrated timeline.
  const checkpoint =
    item.kind === 'call' && original['conversation'] ? projectSessionProcess(item) : parsed.data;
  const { title: _title, summary: _summary, nextStep: _nextStep, ...process } = checkpoint;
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
    itemId: item.itemId,
    occurredAt: row.occurredAt.toISOString(),
    process
  });
}
