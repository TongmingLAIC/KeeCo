/**
 * US06 semantic item projection: folds durable session events into
 * session_items rows (contract §9, "items aggregate events"). This is a
 * REBUILDABLE projection, never a second state machine — every item row is
 * derivable from the event log, the fold is idempotent per (item, through_seq),
 * and the watermark in session_projection_offsets records how far the fold has
 * advanced. Final committed items are what correct old preview tail frames:
 * preview frames were never part of the item, so the committed revision
 * supersedes them by construction (UX §5).
 */

import { staleProcessCheckpoint } from './process-event-integrity.js';
import {
  appendPluginLifecycleHistory,
  blindToPluginLifecycle,
  stalePluginLifecycle
} from './plugin-lifecycle.js';
import { SessionError } from './domain.js';
import type { SessionItemKind, SessionItemView } from '@keeco/contracts';
import type {
  AppendEventInput,
  SessionEventRow,
  SessionStore,
  SessionTenantScope
} from './ports.js';

/** How far the item fold has advanced: source is the session's own event log. */
export const ITEM_PROJECTION_KIND = 'items';

/** Recovery reads and live delivery can append snapshots in either order. */
export function staleExternalSnapshot(previous: unknown, incoming: unknown): boolean {
  const old = previous as Record<string, unknown> | null;
  const next = incoming as Record<string, unknown> | null;
  return (
    !!old?.['externalActivity'] &&
    !!next?.['externalActivity'] &&
    typeof old['externalRevision'] === 'number' &&
    typeof next['externalRevision'] === 'number' &&
    next['externalRevision'] <= old['externalRevision']
  );
}

/** One item-bearing event folded into its semantic item. */
export interface ItemFoldInput {
  readonly itemId: string;
  readonly kind: SessionItemKind;
  readonly parentItemId: string | null;
  readonly audience: 'members' | 'editors' | 'owner';
  readonly throughSeq: number;
  readonly payload: unknown;
  readonly now: Date;
}

export type RebuiltItem = Omit<ItemFoldInput, 'now' | 'payload'> & {
  revision: number;
  payload: Record<string, unknown>;
};

/** A complete item after folding one event, using the same checkpoint rules as live projection. */
export function foldProjectedItem(
  previous: Pick<RebuiltItem, 'throughSeq' | 'payload' | 'revision'> | undefined,
  fold: Omit<ItemFoldInput, 'now'>
): RebuiltItem | null {
  const incoming = (fold.payload ?? {}) as Record<string, unknown>;
  if (
    previous &&
    (fold.throughSeq <= previous.throughSeq ||
      staleExternalSnapshot(previous.payload, incoming) ||
      staleProcessCheckpoint(previous.payload, incoming) ||
      stalePluginLifecycle(previous.payload, incoming))
  )
    return null;
  const pluginHistory = appendPluginLifecycleHistory(previous?.payload, incoming);
  return {
    itemId: fold.itemId,
    kind: fold.kind,
    parentItemId: fold.parentItemId,
    audience: fold.audience,
    throughSeq: fold.throughSeq,
    revision: (previous?.revision ?? 0) + 1,
    payload: previous
      ? {
          ...previous.payload,
          ...incoming,
          ...pluginHistory,
          firstSeq: previous.payload.firstSeq ?? String(previous.throughSeq),
          timelineAt: previous.payload.timelineAt ?? incoming.timelineAt,
          ...(blindToPluginLifecycle(previous.payload, incoming)
            ? { conversation: previous.payload.conversation }
            : {})
        }
      : { ...incoming, ...pluginHistory, firstSeq: String(fold.throughSeq) }
  };
}

export interface ItemProjectionSnapshot {
  items: RebuiltItem[];
  nextEventSeq: number;
  through: number;
  now: Date;
}

export interface FoldOutcome {
  readonly folded: boolean;
  readonly revision: number;
}

/**
 * Item/offset persistence the projection needs. Implemented by the same
 * SqlSessionStore / InMemorySessionStore that implements SessionStore, so one
 * object wires the whole session package.
 */
export interface SessionProjectionStore {
  /** Exact selected items, without payload bodies. Fresh fingerprints cover the whole
   * source item, including fields omitted from this evidence view. Missing IDs are absent. */
  readItemEvidence?(
    scope: SessionTenantScope,
    sessionId: string,
    itemIds: readonly string[]
  ): Promise<import('./item-evidence.js').SessionItemEvidence[]>;
  /**
   * Idempotently fold one event into its item: absent items are created at
   * revision 1; an event whose seq is not strictly past the item's
   * through_seq is a replay and changes nothing. The payload merge is
   * shallow with the event payload winning.
   */
  foldItemEvent(
    scope: SessionTenantScope,
    sessionId: string,
    fold: ItemFoldInput
  ): Promise<FoldOutcome>;

  listProjectFileReceipts(
    scope: SessionTenantScope,
    sessionId: string
  ): Promise<Array<{ item: SessionItemView; updatedAt: string }>>;

  listItems(
    scope: SessionTenantScope,
    sessionId: string,
    options?: {
      limit?: number;
      afterSeq?: number;
      beforeSeq?: number;
      actionableOnly?: boolean;
      activePluginsOnly?: boolean;
      attentionOnly?: boolean;
      compactedOnly?: boolean;
      itemIds?: readonly string[];
    }
  ): Promise<SessionItemView[]>;

  /** Current watermark for a projection kind (0 = nothing folded). */
  projectionOffset(scope: SessionTenantScope, sessionId: string, kind: string): Promise<number>;

  /** Monotonic watermark advance; never moves backwards. */
  advanceProjectionOffset(
    scope: SessionTenantScope,
    sessionId: string,
    kind: string,
    throughSeq: number,
    now: Date
  ): Promise<void>;

  /** Publish the full replay atomically, retaining surviving source rows. False means the log advanced. */
  reconcileItemProjection(
    scope: SessionTenantScope,
    sessionId: string,
    snapshot: ItemProjectionSnapshot
  ): Promise<boolean>;

  /** Recovery/admin: delete the session's item rows and reset the watermark. */
  resetItemProjection(scope: SessionTenantScope, sessionId: string): Promise<void>;
}

/** Event-type → item shape. Unknown item-bearing events fold as notices. */
const ITEM_EVENT_KIND: Record<string, SessionItemKind> = {
  'input.accepted': 'user_message',
  'input.delivery_deferred': 'user_message',
  'input.delivered': 'user_message',
  'input.source_changed': 'user_message',
  'input.queued': 'user_message',
  'history.user_message': 'user_message',
  'history.agent_message': 'agent_message',
  'agent.message.committed': 'agent_message',
  'plugin.delivery': 'agent_message',
  'application.delivery': 'agent_message',
  'agent.message.interrupted': 'agent_message',
  'external.message.updated': 'agent_message',
  'external.turn.updated': 'notice',
  'input.rejected': 'user_message',
  'run.settled': 'agent_message',
  'model.routing.applied': 'notice',
  'context.compacted': 'notice',
  // One row per reduction; its later phases update the row in place.
  'context.compaction': 'call',
  'question.asked': 'question',
  'question.answered': 'question',
  'question.follow_up_refused': 'question',
  'surface.published': 'surface',
  'surface.action': 'surface',
  'artifact.available': 'artifact_version',
  'resource.linked': 'resource_notice',
  'resource.unlinked': 'resource_notice',
  'content.relation': 'resource_notice',
  'artifact.validation': 'artifact_version',
  // One stable timeline row per manifest: draft/approve/receipt events merge
  // into the same `delivery:{manifestId}` item (partial receipts stay honest).
  'delivery.drafted': 'delivery',
  'delivery.approved': 'delivery',
  'delivery.receipt': 'delivery',
  'call.updated': 'call',
  'skill.applied': 'call',
  'plugin.applied': 'call',
  // A plugin's lifecycle updates the row its adoption fact created.
  'plugin.lifecycle': 'call',
  'graph.sealed': 'call',
  'knowledge.retrieved': 'call',
  // Branch adoption is a readable content decision, one line per branch.
  'branch.adopted': 'notice',
  'delegation.updated': 'call',
  'plan.updated': 'plan',
  'goal.created': 'plan',
  'goal.updated': 'plan',
  'goal.woken': 'plan',
  'goal.stopped': 'plan',
  // An assistant's proposal for how to carry the task; the person decides.
  'task.handoff': 'notice'
};

/** Non-item events that still belong to the timeline's activity feed.
 * `run.started` is intentionally absent: a run starting is not a semantic row
 * (UX §5) — `run.settled` creates the run's agent_message item. */
const NOTICE_EVENT_TYPES = new Set(['goal.created', 'goal.woken', 'goal.stopped']);

const isPluginHostEventType = (type: string) =>
  ['plugin.delivery', 'plugin.progress', 'application.delivery', 'application.progress'].includes(
    type
  );

/** Delivery and progress rows are authored by the corresponding in-process host.
 * Validate ledger provenance on replay as well as the live projection. */
export function pluginHostEventKind(row: AppendEventInput): 'delivery' | 'progress' | null {
  const legacy = row.type === 'application.delivery' || row.type === 'application.progress';
  const kind =
    row.type === 'plugin.delivery' || row.type === 'application.delivery'
      ? 'delivery'
      : row.type === 'plugin.progress' || row.type === 'application.progress'
        ? 'progress'
        : null;
  if (
    !kind ||
    row.actor.type !== 'service' ||
    row.actor.id !== (legacy ? 'application-host' : 'plugin-host') ||
    row.source.kind !== 'run' ||
    row.source.eventId !== row.eventId
  )
    return null;
  const cause = row.cause as { runId?: unknown; callId?: unknown } | null;
  const payload = row.payload as { runId?: unknown; callId?: unknown } | null;
  if (
    !cause ||
    !payload ||
    cause.runId !== row.source.id ||
    typeof cause.callId !== 'string' ||
    !cause.callId ||
    cause.callId !== payload.callId ||
    cause.runId !== payload.runId
  )
    return null;
  const itemId = legacy
    ? `application-${kind}:${cause.callId}`
    : `plugin-${kind}:${cause.runId}:${cause.callId}`;
  return row.itemId === itemId ? kind : null;
}

const runItemPayload = (row: AppendEventInput): Record<string, unknown> => {
  const payload = (row.payload ?? {}) as Record<string, unknown>;
  if (row.type === 'question.follow_up_refused')
    return {
      questionId: payload.questionId,
      reason: payload.reason,
      ...(typeof payload.sourceInputSeq === 'number'
        ? { sourceInputSeq: payload.sourceInputSeq }
        : {}),
      ...(typeof payload.askedByRun === 'string' ? { askedByRun: payload.askedByRun } : {}),
      lastEventType: row.type,
      status: 'resolved',
      answered: true
    };
  return {
    ...payload,
    lastEventType: row.type,
    ...(row.type === 'question.asked' ? { status: 'open', answered: false } : {}),
    ...(row.type === 'question.answered'
      ? { status: 'resolved', answered: true, answeredBy: row.actor }
      : {})
  };
};

const inputItemPayload = (row: AppendEventInput): Record<string, unknown> => {
  const payload = (row.payload ?? {}) as Record<string, unknown>;
  if (row.actor.type === 'service' && row.actor.id === 'meeting-organizer')
    return {
      ...payload,
      origin: 'meeting-organizer',
      text:
        row.type === 'input.rejected'
          ? '会议整理未启动'
          : row.type === 'input.queued' || payload['disposition'] === 'queued'
            ? '会议整理等待开始'
            : '会议整理已开启',
      ...(row.type === 'input.rejected' ? { rejected: true } : {})
    };
  if (row.actor.type === 'service' && row.actor.id === 'goal-continuation')
    return {
      ...payload,
      origin: 'goal-continuation',
      ...(row.type === 'input.rejected' ? { rejected: true } : {})
    };
  if (row.actor.type === 'service' && row.actor.id === 'task-handoff')
    return {
      ...payload,
      origin: 'task-handoff',
      ...(row.type === 'input.rejected' ? { rejected: true } : {})
    };
  // Only the scheduler's own entry lane can mark an input as a task handoff note.
  if (
    row.actor.type === 'service' &&
    row.actor.id === 'execution-entry' &&
    typeof payload['scheduledTask'] === 'object' &&
    payload['scheduledTask'] !== null
  )
    return {
      ...payload,
      origin: 'scheduled-task',
      ...(row.type === 'input.rejected' ? { rejected: true } : {})
    };
  if (row.type === 'input.rejected') return { ...payload, rejected: true, retrying: false };
  if (row.type === 'input.delivered') return { ...payload, retrying: false };
  return payload;
};

/** One host interpretation shared by event checkpoints and rebuilt items.
 * Identity, input origins and run references must agree at both boundaries. */
export function sessionEventItemShape(row: AppendEventInput): {
  kind: SessionItemKind;
  payload: Record<string, unknown>;
} | null {
  if (row.itemId === null || row.itemId === undefined) return null;
  // Host-owned item IDs cannot be overwritten by a foreign event on replay.
  const reserved = /^(?:plugin|application)-(?:delivery|progress):/.test(row.itemId);
  if ((reserved || isPluginHostEventType(row.type)) && !pluginHostEventKind(row)) return null;
  if (
    (row.itemId.startsWith('model-route:') || row.type === 'model.routing.applied') &&
    (row.type !== 'model.routing.applied' ||
      !row.itemId.startsWith('model-route:') ||
      row.actor.type !== 'service' ||
      row.actor.id !== 'run-projection' ||
      row.source.kind !== 'run' ||
      row.source.eventId !== row.itemId ||
      row.eventId !== row.itemId)
  )
    return null;
  const kind =
    row.itemId.startsWith('input:') &&
    row.actor.type === 'service' &&
    row.actor.id === 'meeting-organizer'
      ? 'notice'
      : row.type === 'control.acknowledged' && row.itemId.startsWith('input:')
        ? 'user_message'
        : row.type === 'run.settled' &&
            (row.payload as { modelMessageProjection?: boolean } | null)?.modelMessageProjection
          ? 'notice'
          : (ITEM_EVENT_KIND[row.type] ?? 'notice');
  const payload = {
    ...(row.itemId.startsWith('input:') ? inputItemPayload(row) : runItemPayload(row))
  };
  if (row.source.kind === 'run' && payload['runId'] === undefined) payload['runId'] = row.source.id;
  if (payload['timelineAt'] === undefined) payload['timelineAt'] = row.occurredAt.toISOString();
  return { kind, payload };
}

/** Old event logs may embed the entire model transcript. Keep its ledger
 * references in the timeline, just as current model call events do. */
export function compactModelCallPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (
    payload['tool'] !== 'model.generate' ||
    typeof payload['detail'] !== 'string' ||
    typeof payload['callId'] !== 'string'
  )
    return payload;
  try {
    const detail: unknown = JSON.parse(payload['detail']);
    if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return payload;
    return {
      ...payload,
      detail: JSON.stringify({
        ...detail,
        parameters: null,
        output: null,
        inputRef: `call:${payload['callId']}:input`,
        outputRef: `call:${payload['callId']}:result`
      })
    };
  } catch {
    return payload;
  }
}

/**
 * The folder itself. `advance` is the steady-state entry (fold whatever is
 * new); `rebuild` reconciles a fresh replay with the stored items.
 */
export class SessionItemProjection {
  private readonly store: SessionStore & SessionProjectionStore;

  constructor(deps: { store: SessionStore & SessionProjectionStore }) {
    this.store = deps.store;
  }

  /** Fold all events past the watermark. Bounded batches; idempotent. */
  async advance(
    scope: SessionTenantScope,
    sessionId: string,
    now: Date = new Date()
  ): Promise<{ foldedEvents: number; throughSeq: number }> {
    let through = await this.store.projectionOffset(scope, sessionId, ITEM_PROJECTION_KIND);
    let foldedEvents = 0;
    for (;;) {
      const batch = await this.store.listEvents(scope, sessionId, {
        afterSeq: through,
        limit: 200
      });
      if (batch.events.length === 0) break;
      for (const row of batch.events) {
        const fold = this.foldOf(row);
        if (fold) await this.store.foldItemEvent(scope, sessionId, { ...fold, now });
        foldedEvents += 1;
      }
      through = batch.lastSeq;
      await this.store.advanceProjectionOffset(
        scope,
        sessionId,
        ITEM_PROJECTION_KIND,
        through,
        now
      );
      if (batch.events.length < 200) break;
    }
    return { foldedEvents, throughSeq: through };
  }

  /** Replay before publishing so a rebuild never withdraws a surviving source. */
  async rebuild(
    scope: SessionTenantScope,
    sessionId: string,
    now: Date = new Date()
  ): Promise<{ foldedEvents: number; throughSeq: number }> {
    const items = new Map<string, RebuiltItem>();
    let through = -1,
      foldedEvents = 0;
    for (;;) {
      const session = await this.store.getSession(scope, sessionId);
      if (!session) throw new SessionError('session_not_found', 'Session not found');
      while (through < session.nextEventSeq - 1) {
        const { events } = await this.store.listEvents(scope, sessionId, {
          afterSeq: through,
          limit: 200
        });
        const rows = events.filter((row) => row.seq < session.nextEventSeq);
        if (!rows.length) break;
        for (const row of rows) {
          const fold = this.foldOf(row);
          if (fold) {
            const updated = foldProjectedItem(items.get(fold.itemId), fold);
            if (updated) items.set(fold.itemId, updated);
          }
          foldedEvents++;
          through = row.seq;
        }
      }
      if (
        await this.store.reconcileItemProjection(scope, sessionId, {
          items: [...items.values()],
          nextEventSeq: session.nextEventSeq,
          through,
          now
        })
      )
        return { foldedEvents, throughSeq: through };
    }
  }

  /**
   * Derive one event's item fold. `input.*` and `run.settled` map to their
   * timeline kinds; `run.started` and goal activity fold as notices so the
   * timeline shows work without a second authority; events without an item
   * identity advance the watermark only.
   */
  private foldOf(row: SessionEventRow): Omit<ItemFoldInput, 'now'> | null {
    const audience = row.audience ?? 'members';
    if (row.itemId !== null && row.itemId !== undefined) {
      const shape = sessionEventItemShape(row);
      if (!shape) return null;
      const { kind, payload } = shape;
      return {
        itemId: row.itemId,
        kind,
        parentItemId: typeof payload['parentItemId'] === 'string' ? payload['parentItemId'] : null,
        audience,
        throughSeq: row.seq,
        payload: kind === 'call' ? compactModelCallPayload(payload) : payload
      };
    }
    if (NOTICE_EVENT_TYPES.has(row.type)) {
      return {
        itemId: `${row.type}:${row.eventId}`,
        kind: 'notice',
        parentItemId: null,
        audience,
        throughSeq: row.seq,
        payload: { ...(row.payload as Record<string, unknown>), type: row.type }
      };
    }
    return null;
  }
}
