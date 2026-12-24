import {
  SESSION_PROCESS_EVENT,
  sessionProcessSchema,
  sessionProcessSourceSchema,
  type SessionProcess,
  type SessionProcessSource
} from '@keeco/contracts';
import { SessionError } from './domain.js';
import type { AppendEventInput, SessionStore, SessionTenantScope } from './ports.js';

export interface ProcessCheckpointInput {
  eventId: string;
  itemId: string;
  actor: SessionProcessSource['producer'];
  audience: NonNullable<AppendEventInput['audience']>;
  /** Version from the producer's durable state, never Date.now or Session seq. */
  generation: number;
  revision: number;
  process: SessionProcess;
  now: Date;
}

/** One immutable checkpoint event, prepared before any batch is committed.
 * This is a trusted host adapter, not a plugin-accessible authorization API. */
function checkpointEvent(input: ProcessCheckpointInput, sessionId: string): AppendEventInput {
  const process = sessionProcessSchema.parse(input.process);
  const processSource = sessionProcessSourceSchema.parse({
    producer: input.actor,
    generation: input.generation,
    revision: input.revision
  });
  if (!input.itemId || !input.eventId || !Number.isFinite(input.now.getTime()))
    throw new SessionError('invalid_request', 'process_identity_or_time_invalid');
  return {
    eventId: input.eventId,
    itemId: input.itemId,
    itemRevision: processSource.revision,
    type: SESSION_PROCESS_EVENT,
    source: {
      kind: process.runId ? 'run' : 'session',
      id: process.runId ?? sessionId,
      eventId: input.eventId
    },
    actor: processSource.producer,
    audience: input.audience,
    payload: {
      process,
      processSource,
      ...(process.runId ? { runId: process.runId } : {}),
      ...(process.inputSeq ? { answeringInputSeq: process.inputSeq } : {}),
      ...(process.parentItemId ? { parentItemId: process.parentItemId } : {})
    },
    occurredAt: new Date(input.now)
  };
}

/** Validate the whole batch before appending. Reuse itemId across updates and
 * eventId across retries. Storage owns atomicity and replay conflict checks. */
export async function appendProcessCheckpoints(
  store: Pick<SessionStore, 'appendEvents'>,
  scope: SessionTenantScope,
  sessionId: string,
  inputs: readonly ProcessCheckpointInput[]
): Promise<void> {
  const events = inputs.map((input) => checkpointEvent(input, sessionId));
  await store.appendEvents(scope, sessionId, events);
}

export async function appendProcessCheckpoint(
  store: Pick<SessionStore, 'appendEvents'>,
  scope: SessionTenantScope,
  sessionId: string,
  input: ProcessCheckpointInput
): Promise<void> {
  await appendProcessCheckpoints(store, scope, sessionId, [input]);
}

/** Bind once in the trusted host after resolving the application's authority.
 * The returned port can publish only the admitted kinds, run and audience.
 * Disposing it revokes future publication without erasing committed history.
 * It grants no tool execution or approval capability. */
export function createProcessPublisher(
  store: Pick<SessionStore, 'appendEvents'>,
  binding: {
    scope: SessionTenantScope;
    sessionId: string;
    actor: ProcessCheckpointInput['actor'];
    audience: ProcessCheckpointInput['audience'];
    generation: number;
    kinds: readonly string[];
    /** Identities allocated/admitted by the host for this publisher. */
    itemIds: readonly string[];
    runId?: string;
    inputSeq?: number;
    parentItemId?: string;
  }
) {
  const scope = { ...binding.scope };
  const { sessionId, audience, generation, runId, inputSeq, parentItemId } = binding;
  const actor = { ...binding.actor };
  const kinds = new Set(binding.kinds);
  const itemIds = new Set(binding.itemIds);
  sessionProcessSourceSchema.parse({ producer: actor, generation, revision: 1 });
  let active = true;
  return {
    async publish(
      inputs: readonly Omit<ProcessCheckpointInput, 'actor' | 'audience' | 'generation'>[]
    ) {
      if (!active) throw new SessionError('permission_denied', 'process_publisher_disposed');
      for (const input of inputs) {
        if (
          !itemIds.has(input.itemId) ||
          !kinds.has(input.process.kind) ||
          input.process.runId !== runId ||
          input.process.inputSeq !== inputSeq ||
          input.process.parentItemId !== parentItemId
        )
          throw new SessionError('permission_denied', 'process_publisher_scope_mismatch');
      }
      // Host fields follow input: even untyped callers cannot override them.
      await appendProcessCheckpoints(
        store,
        scope,
        sessionId,
        inputs.map((input) => ({ ...input, actor, audience, generation }))
      );
    },
    dispose() {
      active = false;
    }
  };
}
