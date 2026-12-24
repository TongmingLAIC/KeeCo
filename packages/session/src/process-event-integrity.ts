import {
  SESSION_PROCESS_EVENT,
  sessionProcessEventPayloadSchema,
  sessionProcessSchema,
  sessionProcessSourceSchema
} from '@keeco/contracts';
import type { SessionProcessSource } from '@keeco/contracts';
import { canonicalJson } from './canonical-json.js';
import { SessionError } from './domain.js';
import type { AppendEventInput } from './ports.js';

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function versioned(event: AppendEventInput): boolean {
  return (
    event.type === SESSION_PROCESS_EVENT && object(event.payload)['processSource'] !== undefined
  );
}

/** Cache only this transaction's candidates. Reads must execute under the
 * adapter's Session lock, so concurrent publishers cannot admit conflicting
 * owners or revisions. Invalid producer facts never poison the durable log. */
export class ProcessAppendGuard {
  private readonly owners = new Map<string, AppendEventInput | null>();
  private readonly versions = new Map<string, AppendEventInput>();

  async accept(
    event: AppendEventInput,
    read: (itemId: string, version?: SessionProcessSource) => Promise<AppendEventInput | null>
  ): Promise<void> {
    if (!versioned(event)) return;
    const payload = sessionProcessEventPayloadSchema.parse(event.payload);
    const itemId = event.itemId!;
    if (!this.owners.has(itemId)) this.owners.set(itemId, await read(itemId));
    const owner = this.owners.get(itemId);
    if (owner) {
      const prior = sessionProcessEventPayloadSchema.parse(owner.payload);
      if (
        canonicalJson(prior.processSource.producer) !==
          canonicalJson(payload.processSource.producer) ||
        prior.process.kind !== payload.process.kind ||
        prior.process.runId !== payload.process.runId
      )
        throw new SessionError('event_identity_conflict', 'process_item_owner_conflict');
    }
    const key = JSON.stringify([
      itemId,
      payload.processSource.generation,
      payload.processSource.revision
    ]);
    const prior = this.versions.get(key) ?? (await read(itemId, payload.processSource));
    if (prior) assertProcessReplay(prior, event);
    this.owners.set(itemId, owner ?? event);
    this.versions.set(key, prior ?? event);
  }
}

/** Detach standard facts before asynchronous storage work. Legacy events keep
 * their existing replay semantics; persisted unversioned history remains readable. */
export function prepareProcessEvent(event: AppendEventInput): AppendEventInput {
  if (!versioned(event)) return event;
  const payload = sessionProcessEventPayloadSchema.parse(event.payload);
  const { processSource: source, process } = payload;
  if (
    !event.itemId ||
    !event.eventId ||
    canonicalJson(event.actor) !== canonicalJson(source.producer) ||
    event.itemRevision !== source.revision ||
    event.source.kind !== (process.runId ? 'run' : 'session') ||
    (process.runId !== undefined && event.source.id !== process.runId) ||
    !['members', 'editors', 'owner'].includes(event.audience ?? '') ||
    !Number.isFinite(event.occurredAt.getTime())
  )
    throw new SessionError('invalid_request', 'process_checkpoint_identity_invalid');
  return structuredClone({ ...event, payload });
}

/** Receipt time can differ on redelivery; semantic facts cannot. Preserve the
 * first committed timestamp. Only the new standard opts into strict identity. */
export function assertProcessReplay(stored: AppendEventInput, incoming: AppendEventInput): void {
  if (!versioned(stored) && !versioned(incoming)) return;
  const fact = (event: AppendEventInput) => ({
    eventId: event.eventId,
    type: event.type,
    source: event.source,
    actor: event.actor,
    cause: event.cause ?? null,
    itemId: event.itemId ?? null,
    itemRevision: event.itemRevision ?? null,
    audience: event.audience ?? 'members',
    payload: event.payload ?? null
  });
  if (canonicalJson(fact(stored)) !== canonicalJson(fact(incoming)))
    throw new SessionError('event_identity_conflict', 'process_event_identity_conflict');
}

/** Pure fold guard shared by every storage adapter. Session seq is arrival
 * order; the producer stamp decides whether a full checkpoint supersedes one.
 * Raw late facts remain in the log for audit even when this view ignores them. */
export function staleProcessCheckpoint(previous: unknown, incoming: unknown): boolean {
  const old = object(previous),
    next = object(incoming);
  const prior = sessionProcessSourceSchema.safeParse(old['processSource']);
  if (!prior.success) return false;
  if (next['lastEventType'] !== SESSION_PROCESS_EVENT) return false;
  const update = sessionProcessSourceSchema.safeParse(next['processSource']);
  // An old unversioned producer cannot downgrade an item that has opted in.
  if (!update.success) return true;
  const before = sessionProcessSchema.parse(old['process']);
  const after = sessionProcessSchema.parse(next['process']);
  if (
    canonicalJson(prior.data.producer) !== canonicalJson(update.data.producer) ||
    before.kind !== after.kind ||
    before.runId !== after.runId
  )
    throw new SessionError('event_identity_conflict', 'process_item_owner_conflict');
  if (update.data.generation !== prior.data.generation)
    return update.data.generation < prior.data.generation;
  if (update.data.revision < prior.data.revision) return true;
  if (update.data.revision === prior.data.revision) {
    if (canonicalJson(before) !== canonicalJson(after))
      throw new SessionError('event_identity_conflict', 'process_revision_conflict');
    return true;
  }
  return (
    ['succeeded', 'failed', 'cancelled'].includes(before.status) && before.status !== after.status
  );
}
