import { conversationEvent } from './conversation-events.js';
import { readSessionContextStatistics } from './context-statistics.js';
/**
 * US06 durable event tail: opaque cursors, audience-filtered paging and the
 * transient preview channel (contract §9 / docs/runtime/UNIFIED-SESSION-CONTRACTS.md
 * §12.8). Facts live in session_events; this module only READS them and mints
 * the wire shapes from @keeco/contracts. Cursors are audience- and
 * policy-bound and encode the last SCANNED seq (not the last visible event
 * seq), so ACL filtering can never make a client rescan filtered events or
 * misread a policy gap as data loss (E02): the next page always continues
 * strictly after everything the previous page already considered.
 */

import {
  SESSION_PREVIEW_FRAME_BYTES,
  isSessionThinkingFrame,
  type SessionCursor,
  type SessionEvent,
  type SessionEventsPage,
  type SessionPreviewFrame
} from '@keeco/contracts';
import type { SessionEventRow, SessionStore, SessionTenantScope } from './ports.js';
import { decodeBase64UrlBytes, encodeBase64UrlText, utf8Codec } from './codec.js';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { contentVisible, contentSourceInputSeq } from './policy.js';
import type { SessionProjectionStore } from './projection.js';
import type { SessionItemView } from '@keeco/contracts';

/** What one reader (a member connection) is allowed to see. */
export interface SessionEventAccess {
  readonly audience: 'members' | 'editors' | 'owner';
  /** First input seq visible under the membership's history grant; 0 = full. */
  readonly historyFromInputSeq: number;
}

export function sessionEventVisible(row: SessionEventRow, access: SessionEventAccess): boolean {
  return contentVisible(access, row.audience ?? 'members', contentSourceInputSeq(row.payload));
}

export function sessionTaskEvent(row: SessionEventRow, access: SessionEventAccess) {
  return sessionEventVisible(row, access) ? conversationEvent(row) : null;
}

/** Validate every frame's item, sharing only the scoped run lookup within one batch. */
export function sessionRunPreviewVisibility(
  read: (
    scope: SessionTenantScope,
    sessionId: string,
    runId: string,
    access: SessionEventAccess
  ) => Promise<boolean>
): (
  scope: SessionTenantScope,
  sessionId: string,
  frame: SessionPreviewFrame,
  access: SessionEventAccess,
  runVisibility: Map<string, boolean>
) => Promise<boolean> {
  return async (scope, sessionId, frame, access, runVisibility) => {
    if (frame.modelThinking !== undefined) {
      if (!isSessionThinkingFrame(frame)) return false;
    } else if (frame.modelRetry !== undefined) {
      if (
        frame.itemId !== `model-retry:${frame.runId}:${frame.attemptId}` ||
        !frame.anchorItemId?.startsWith(`native-call:${frame.runId}:`) ||
        frame.delta !== ''
      )
        return false;
    } else if (
      !frame.itemId.startsWith(`message:${frame.runId}:`) &&
      !frame.itemId.startsWith(`native-call:${frame.runId}:tool:`) &&
      !frame.itemId.startsWith(`tool-draft:${frame.runId}:`)
    )
      return false;
    const cached = runVisibility.get(frame.runId);
    if (cached !== undefined) return cached;
    const visible = await read(scope, sessionId, frame.runId, access);
    runVisibility.set(frame.runId, visible);
    return visible;
  };
}

const CURSOR_VERSION = 1;

interface CursorPayload {
  v: number;
  /** Session the cursor was minted for. */
  s: string;
  /** Audience it was minted for — a different reader must resync, not reuse. */
  a: 'members' | 'editors' | 'owner';
  /** Policy revision it was minted under. */
  p: number;
  /** Last seq the server already scanned for this reader (inclusive). */
  q: number;
}

function mintCursor(payload: CursorPayload): SessionCursor {
  return encodeBase64UrlText(JSON.stringify(payload));
}

function parseCursor(cursor: string): CursorPayload | null {
  let decoded: unknown;
  try {
    const bytes = decodeBase64UrlBytes(cursor);
    if (bytes === null) return null;
    decoded = JSON.parse(utf8Codec().decode(bytes));
  } catch {
    return null;
  }
  if (typeof decoded !== 'object' || decoded === null) return null;
  const candidate = decoded as Partial<CursorPayload>;
  if (
    candidate.v !== CURSOR_VERSION ||
    typeof candidate.s !== 'string' ||
    (candidate.a !== 'members' && candidate.a !== 'editors' && candidate.a !== 'owner') ||
    typeof candidate.p !== 'number' ||
    typeof candidate.q !== 'number' ||
    !Number.isSafeInteger(candidate.q) ||
    candidate.q < -1
  )
    return null;
  return {
    v: candidate.v,
    s: candidate.s,
    a: candidate.a,
    p: candidate.p,
    q: candidate.q
  };
}

/** Why a page could not continue from the presented cursor. */
export type SessionResyncReason =
  'policy_changed' | 'cursor_expired' | 'retention_window' | 'unknown_schema';

const toWireEvent = (row: SessionEventRow): SessionEvent => ({
  eventId: row.eventId,
  sessionId: row.sessionId,
  seq: String(row.seq),
  schemaVersion: row.schemaVersion,
  source: {
    kind: ['run', 'document', 'artifact'].includes(row.source.kind)
      ? (row.source.kind as 'run' | 'document' | 'artifact')
      : 'session',
    id: ['run', 'document', 'artifact'].includes(row.source.kind) ? row.source.id : row.sessionId,
    eventId: row.source.eventId
  },
  actor: { type: row.actor.type, id: row.actor.id },
  ...(row.cause !== undefined && row.cause !== null ? { cause: row.cause as never } : {}),
  type: row.type,
  ...(row.itemId !== undefined && row.itemId !== null ? { itemId: row.itemId } : {}),
  ...(row.itemRevision !== undefined && row.itemRevision !== null
    ? { itemRevision: row.itemRevision }
    : {}),
  ...(row.audience !== undefined ? { audience: row.audience } : {}),
  payload: row.payload
});

export interface SessionEventPageInput {
  /** Continue after this cursor; absent = from the beginning. */
  cursor?: string;
  limit?: number;
  /**
   * Oldest seq the store still guarantees (retention floor). A cursor below
   * the floor cannot be continued — resync, never gap-fill.
   */
  retentionFloorSeq?: number;
}

/**
 * Reads the durable tail for one reader. Stateless besides the store; every
 * call validates the cursor against the session's CURRENT policy revision, so
 * a membership change between pages surfaces as `resync_required` instead of
 * silently widening or narrowing what the next page returns.
 */
export class SessionEventReader {
  contextStatistics(
    scope: SessionTenantScope,
    sessionId: string,
    access: SessionEventAccess,
    projection: SessionProjectionStore
  ) {
    return readSessionContextStatistics(projection, scope, sessionId, access);
  }
  private readonly store: SessionStore;

  constructor(deps: { store: SessionStore }) {
    this.store = deps.store;
  }

  async conversationWindow(
    scope: SessionTenantScope,
    sessionId: string,
    access: SessionEventAccess,
    items: readonly SessionItemView[],
    throughSeq: number
  ) {
    const rows = await this.store.listItemEvents(
      scope,
      sessionId,
      items.map((item) => item.itemId),
      throughSeq
    );
    const heads = new Map(items.map((item) => [item.itemId, Number(item.throughCursor)]));
    return rows.flatMap((row) => {
      if (row.seq > (heads.get(row.itemId!) ?? -1)) return [];
      const event = sessionTaskEvent(row, access);
      return event ? [event] : [];
    });
  }

  /** Legacy adapters retain row metadata while sharing the canonical visibility gate. */
  async rows(
    scope: SessionTenantScope,
    sessionId: string,
    access: SessionEventAccess,
    input: { afterSeq?: number; limit?: number } = {}
  ): Promise<SessionEventRow[]> {
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 1000);
    const visible: SessionEventRow[] = [];
    let afterSeq = input.afterSeq ?? -1;
    while (visible.length < limit) {
      const batch = await this.store.listEvents(scope, sessionId, { afterSeq, limit: 200 });
      for (const row of batch.events) {
        afterSeq = row.seq;
        if (sessionEventVisible(row, access)) visible.push(row);
        if (visible.length === limit) return visible;
      }
      if (batch.events.length < 200) break;
    }
    return visible;
  }

  async cursorAt(
    scope: SessionTenantScope,
    sessionId: string,
    access: SessionEventAccess,
    through: number
  ): Promise<SessionCursor> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) throw new Error('session_not_found');
    return mintCursor({
      v: CURSOR_VERSION,
      s: sessionId,
      a: access.audience,
      p: session.policyRevision,
      q: through
    });
  }

  /** Filter before pagination, using exactly the durable-stream policy. */
  async items(
    scope: SessionTenantScope,
    sessionId: string,
    access: SessionEventAccess,
    projection: SessionProjectionStore,
    options: {
      afterSeq?: number;
      beforeSeq?: number;
      limit?: number;
      attentionOnly?: boolean;
      includeActivePlugins?: boolean;
      includeActionable?: boolean;
      extendToQuestion?: boolean;
    } = {}
  ): Promise<{
    items: SessionItemView[];
    through: number;
    before?: number;
    hasMore: boolean;
    truncated: boolean;
  }> {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
    const items: SessionItemView[] = [];
    if (options.beforeSeq !== undefined) {
      let before = options.beforeSeq;
      let hasMore = false;
      let truncated = false;
      let foundBoundary = false;
      // Look past the item budget for the question at the start of the oldest
      // included round. The cap matches the request limit ceiling so a long but
      // bounded round (a trace with many folded steps) still returns whole;
      // only a round larger than the ceiling is truncated, and the caller learns
      // that from `truncated` rather than silently receiving half a round.
      const scanLimit = options.extendToQuestion ? Math.max(limit, 1000) : limit;
      for (;;) {
        const budget = items.length < limit ? limit : scanLimit;
        const remaining = foundBoundary ? 1 : budget + 1 - items.length;
        const batchSize = Math.min(200, remaining);
        const batch = await projection.listItems(scope, sessionId, {
          beforeSeq: before,
          limit: batchSize
        });
        if (!batch.length) break;
        for (const item of batch) {
          if (contentVisible(access, item.audience, contentSourceInputSeq(item.payload))) {
            if (items.length === scanLimit || (items.length >= limit && foundBoundary)) {
              hasMore = true;
              truncated = items.length === scanLimit && !foundBoundary;
              break;
            }
            items.push(item);
            if (options.extendToQuestion && items.length >= limit && item.kind === 'user_message') {
              const status = (item.payload as { status?: string } | null)?.status;
              foundBoundary =
                item.process?.visibility !== 'trajectory' &&
                status !== 'queued' &&
                status !== 'withdrawn';
            }
          }
          before = Number(item.throughCursor);
        }
        if (hasMore || batch.length < batchSize) break;
      }
      const through = Math.max(-1, ...items.map((item) => Number(item.throughCursor)));
      // Old unanswered questions/approvals must remain reachable even when
      // their timeline position falls outside the recent message window.
      let after = -1;
      while (options.includeActionable !== false) {
        const active = await projection.listItems(scope, sessionId, {
          afterSeq: after,
          actionableOnly: true,
          limit: 200
        });
        for (const item of active) {
          after = Number(item.throughCursor);
          if (
            !items.some((known) => known.itemId === item.itemId) &&
            contentVisible(access, item.audience, contentSourceInputSeq(item.payload))
          )
            items.push(item);
        }
        if (active.length < 200) break;
      }
      if (options.includeActivePlugins) {
        const known = new Set(items.map((item) => item.itemId));
        const activeLimit = 64;
        let remaining = activeLimit;
        let activeBefore = options.beforeSeq;
        // Only visible mounts missing from the timeline count toward the supplement limit.
        while (remaining > 0) {
          const active = await projection.listItems(scope, sessionId, {
            beforeSeq: activeBefore,
            activePluginsOnly: true,
            limit: activeLimit
          });
          for (const item of active) {
            if (
              known.has(item.itemId) ||
              !contentVisible(access, item.audience, contentSourceInputSeq(item.payload))
            )
              continue;
            known.add(item.itemId);
            items.push(item);
            if (--remaining === 0) break;
          }
          if (active.length < activeLimit) break;
          activeBefore = Number(active.at(-1)!.throughCursor);
        }
      }
      return {
        items: items.sort((a, b) => Number(a.throughCursor) - Number(b.throughCursor)),
        before,
        through,
        hasMore,
        truncated
      };
    }
    let through = options.afterSeq ?? -1;
    for (;;) {
      const batchSize = Math.min(200, limit - items.length);
      const batch = await projection.listItems(scope, sessionId, {
        afterSeq: through,
        ...(options.attentionOnly ? { attentionOnly: true } : {}),
        limit: batchSize
      });
      if (!batch.length) return { items, through, hasMore: false, truncated: false };
      for (const item of batch) {
        through = Number(item.throughCursor);
        if (contentVisible(access, item.audience, contentSourceInputSeq(item.payload)))
          items.push(item);
        if (items.length === limit) return { items, through, hasMore: true, truncated: false };
      }
      if (batch.length < batchSize) return { items, through, hasMore: false, truncated: false };
    }
  }

  async page(
    scope: SessionTenantScope,
    sessionId: string,
    access: SessionEventAccess,
    input: SessionEventPageInput = {}
  ): Promise<SessionEventsPage> {
    return (await this.pageWithReason(scope, sessionId, access, input)).page;
  }

  /**
   * The page plus the resync reason when one applies. The JSON wire shape
   * exposes only `resyncRequired`; the SSE envelope carries the reason so a
   * client can tell a policy change from a lost cursor.
   */
  async pageWithReason(
    scope: SessionTenantScope,
    sessionId: string,
    access: SessionEventAccess,
    input: SessionEventPageInput = {}
  ): Promise<{ page: SessionEventsPage; resync?: SessionResyncReason }> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) {
      // Absent sessions have no policy revision to bind; the reader reports an
      // empty terminal page rather than a resync loop.
      return {
        page: {
          events: [],
          cursor: mintCursor({ v: CURSOR_VERSION, s: sessionId, a: access.audience, p: 0, q: -1 }),
          resyncRequired: true,
          policyRevision: 0
        },
        resync: 'cursor_expired'
      };
    }
    const limit = Math.max(1, Math.min(input.limit ?? 100, 500));
    const parsed = input.cursor !== undefined ? parseCursor(input.cursor) : null;
    if (input.cursor !== undefined && parsed === null) {
      return this.resync(session.policyRevision, 'unknown_schema', sessionId, access);
    }
    if (parsed !== null) {
      if (parsed.s !== sessionId || parsed.a !== access.audience) {
        return this.resync(session.policyRevision, 'cursor_expired', sessionId, access);
      }
      if (parsed.p !== session.policyRevision) {
        return this.resync(session.policyRevision, 'policy_changed', sessionId, access);
      }
      const floor = input.retentionFloorSeq ?? 0;
      if (parsed.q + 1 < floor) {
        return this.resync(session.policyRevision, 'retention_window', sessionId, access);
      }
    }
    const afterSeq = parsed?.q ?? -1;
    const head = await this.store.eventHead(scope, sessionId);
    if (afterSeq > head) {
      return this.resync(session.policyRevision, 'cursor_expired', sessionId, access);
    }
    // Scan in bounded windows until the page fills or the log is exhausted.
    // Within a window the cursor advances over EVERY examined event (visible
    // or filtered), so a filtered stretch is never re-examined; when the page
    // fills mid-window the cursor rewinds to the last RETURNED event — the
    // events after it were not consumed and must remain eligible. Filtered
    // events before that point stay skipped on the next page (they can never
    // produce output), which is what makes ACL filtering gap-free (E02).
    const events: SessionEvent[] = [];
    let scanned = afterSeq;
    let lastReturnedSeq = afterSeq;
    while (events.length < limit && scanned < head) {
      const batch = await this.store.listEvents(scope, sessionId, {
        afterSeq: scanned,
        limit: Math.max(limit * 2, 64)
      });
      if (batch.events.length === 0) break;
      for (const row of batch.events) {
        if (events.length >= limit) break;
        scanned = row.seq;
        if (sessionEventVisible(row, access)) {
          events.push(toWireEvent(row));
          lastReturnedSeq = row.seq;
        }
      }
      if (events.length >= limit) {
        scanned = lastReturnedSeq;
        break;
      }
    }
    return {
      page: {
        events,
        cursor: mintCursor({
          v: CURSOR_VERSION,
          s: sessionId,
          a: access.audience,
          p: session.policyRevision,
          q: scanned
        }),
        ...(parsed !== null ? { previousCursor: input.cursor } : {}),
        resyncRequired: false,
        policyRevision: session.policyRevision
      }
    };
  }

  private resync(
    policyRevision: number,
    reason: SessionResyncReason,
    sessionId: string,
    access: SessionEventAccess
  ): { page: SessionEventsPage; resync: SessionResyncReason } {
    // A resync page carries no events and a cursor bound to the CURRENT
    // policy revision; the client restarts from it after refetching its
    // snapshot (the reason rides the SSE envelope, not the JSON page).
    return {
      page: {
        events: [],
        cursor: mintCursor({
          v: CURSOR_VERSION,
          s: sessionId,
          a: access.audience,
          p: policyRevision,
          q: -1
        }),
        resyncRequired: true,
        policyRevision
      },
      resync: reason
    };
  }
}

// ---- Transient preview channel -----------------------------------------------------------

/** Exact frame identity — replays of the same frame are dropped, not re-sent. */
const frameKey = (frame: SessionPreviewFrame): string =>
  [frame.itemId, frame.attemptId, frame.streamEpoch, frame.chunkIndex].join('\u0000');

// Leave room for live traffic in the SSE delivery queue while it checks a resumed message.
const MAX_FRAMES_PER_SESSION = 256;
const MAX_BYTES_PER_SESSION = 128 * 1024;

function messageStream(frame: SessionPreviewFrame) {
  if (
    !frame.itemId.startsWith(`message:${frame.runId}:`) ||
    frame.processRole === 'control' ||
    frame.modelRetry !== undefined ||
    frame.modelThinking !== undefined ||
    (frame.contentKind !== undefined &&
      frame.contentKind !== 'text' &&
      frame.contentKind !== 'reasoning_summary')
  )
    return undefined;
  return JSON.stringify([
    frame.runId,
    frame.itemId,
    frame.attemptId,
    frame.streamEpoch,
    frame.anchorItemId
  ]);
}

/**
 * In-process, droppable preview frames (contract §9). Nothing here is durable
 * and nothing here is authoritative. Committed items and superseded stream
 * epochs still take precedence.
 */
export class SessionPreviewHub {
  private readonly frames = new Map<
    string,
    { bytes: number; entries: Map<string, { frame: SessionPreviewFrame; bytes: number }> }
  >();
  private readonly statusFrames = new Map<string, Map<string, SessionPreviewFrame>>();
  private readonly subscribers = new Map<string, Set<(frame: SessionPreviewFrame) => void>>();

  /** Publish one frame; duplicate frame identities are dropped. */
  publish(frame: SessionPreviewFrame): void {
    // Publishers are internal too: schema validation at HTTP is insufficient.
    if (frame.modelThinking !== undefined && !isSessionThinkingFrame(frame)) return;
    const bytes = utf8ByteLength(JSON.stringify(frame));
    if (bytes > SESSION_PREVIEW_FRAME_BYTES) return;
    const sessionKey = frame.sessionId;
    if (!this.frames.has(sessionKey) && this.frames.size >= 128)
      this.clear(this.frames.keys().next().value!);
    let buffer = this.frames.get(sessionKey);
    if (!buffer) {
      buffer = { bytes: 0, entries: new Map() };
      this.frames.set(sessionKey, buffer);
    }
    if (frame.modelRetry !== undefined || frame.modelThinking !== undefined) {
      let statuses = this.statusFrames.get(sessionKey);
      if (!statuses) this.statusFrames.set(sessionKey, (statuses = new Map()));
      const previous = statuses.get(frame.itemId);
      if (previous && previous.chunkIndex >= frame.chunkIndex) return;
      statuses.delete(frame.itemId);
      statuses.set(frame.itemId, frame);
      if (statuses.size > 32) statuses.delete(statuses.keys().next().value!);
    }
    const key = frameKey(frame);
    if (buffer.entries.has(key)) return;
    buffer.entries.set(key, { frame, bytes });
    buffer.bytes += bytes;
    while (buffer.entries.size > MAX_FRAMES_PER_SESSION || buffer.bytes > MAX_BYTES_PER_SESSION) {
      const [oldest, entry] = buffer.entries.entries().next().value!;
      buffer.entries.delete(oldest);
      buffer.bytes -= entry.bytes;
    }
    const listeners = this.subscribers.get(sessionKey);
    if (listeners !== undefined) for (const listener of listeners) listener(frame);
  }

  /**
   * Observe live frames for one session. Returns the exact disposer; a
   * disposer after cleanup is a no-op. Late subscribers receive only the
   * current model status, through the same listener as subsequent frames.
   */
  subscribe(sessionId: string, listener: (frame: SessionPreviewFrame) => void): () => void {
    let listeners = this.subscribers.get(sessionId);
    if (listeners === undefined) {
      listeners = new Set();
      this.subscribers.set(sessionId, listeners);
    }
    listeners.add(listener);
    for (const frame of this.currentModelStatuses(sessionId)) listener(frame);
    return () => {
      if (listeners?.delete(listener) && listeners.size === 0) this.subscribers.delete(sessionId);
    };
  }

  /** A durable cursor cannot resume deltas. Only a fresh continuation can identify
   * a live message. Its retained fragments must pass the same checks as live ones. */
  subscribeWithMessageRecovery(sessionId: string, listener: (frame: SessionPreviewFrame) => void) {
    const pending = new Set<string>();
    for (const { frame } of this.frames.get(sessionId)?.entries.values() ?? []) {
      const stream = messageStream(frame);
      if (stream) pending.add(stream);
    }
    return this.subscribe(sessionId, (frame) => {
      const stream = pending.size ? messageStream(frame) : undefined;
      if (stream && pending.delete(stream) && frame.chunkIndex > 0) {
        const earlier: SessionPreviewFrame[] = [];
        for (const { frame: prior } of this.frames.get(sessionId)?.entries.values() ?? []) {
          if (prior.chunkIndex < frame.chunkIndex && messageStream(prior) === stream)
            earlier.push(prior);
        }
        earlier.sort((a, b) => a.chunkIndex - b.chunkIndex).forEach(listener);
      }
      listener(frame);
    });
  }

  currentModelStatuses(sessionId: string): SessionPreviewFrame[] {
    return Array.from(this.statusFrames.get(sessionId)?.values() ?? []).filter(
      (frame) => frame.modelRetry || frame.modelThinking
    );
  }

  /** Drop all retained frames for a session (tombstone / test teardown). */
  clear(sessionId: string): void {
    this.frames.delete(sessionId);
    this.statusFrames.delete(sessionId);
  }
}
