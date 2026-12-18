import type { SessionConversationEvent, SessionModelRetry } from '@keeco/contracts';
/**
 * 统一 Session — SessionViewStore: one pure reducer over the session facts
 * (US10; contract §12 / UX §9).
 *
 * The authoritative page (GET /api/v1/sessions/:id + /items) is what the view
 * loads from; the SSE envelope tail extends it. Facts and previews are
 * explicitly separated: durable events fold semantic items in place (shallow
 * payload merge, event wins — the same rule the server projection applies),
 * while preview frames are droppable deltas that a committed item always
 * corrects. Cursors are opaque — the store never interprets seq gaps
 * (ACL filtering makes them non-contiguous by design); a resync notice means
 * refetch, never guess. UI state (draft, focus, expanded ids, scroll anchor,
 * selected artifact version) lives in the components, not here.
 */

import type {
  SessionDetail,
  SessionEventsPageView,
  SessionInputView,
  SessionItemView,
  SessionStreamEnvelope,
  SessionView
} from './types';

export type SessionConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'revoked';

/** Droppable streaming buffer for one item; committed items correct it. */
export interface SessionPreviewState {
  modelRetry?: { progress: SessionModelRetry | null; chunkIndex: number };
  modelThinking?: { active: boolean; chunkIndex: number };
  processRole?: 'progress' | 'control';
  runId?: string;
  anchorItemId?: string;
  supersededEpochs?: string[];
  streamEpoch: string;
  attemptId: string;
  /** Keep the contiguous prefix by channel. Only gaps need per-index storage. */
  assembled?: PreviewAssembly;
  chunks: Record<number, string>;
  chunkKinds?: Record<number, 'text' | 'reasoning' | 'reasoning_summary' | 'tool'>;
  /** A tool call whose arguments are still being written, with its name. */
  tool?: { name?: string | undefined };
}

export interface SessionViewState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  conversationEvents?: readonly SessionConversationEvent[] | undefined;
  error?: string | undefined;
  session: SessionView | null;
  /** Original cancellation facts only; no title, messages or resource metadata. */
  control: { sessionId: string; controlRevision: number; canStop: boolean } | null;
  role: string | null;
  /** Server-admitted inputs (queue/steer/advance) — admission facts only. */
  inputs: SessionInputView[];
  liveRun: unknown;
  eventHead: number;
  /** Semantic timeline keyed by itemId; order is first-seen. */
  items: Record<string, SessionItemView>;
  itemOrder: string[];
  /** An event named an item the store has not folded — refetch items. */
  itemsBehind: boolean;
  previews: Record<string, SessionPreviewState>;
  /** Opaque, audience/policy-bound cursor of the last applied events page. */
  cursor?: string;
  policyRevision: number;
  connection: SessionConnectionState;
  needsResync: boolean;
  resyncReason?: string | undefined;
}

export const initialSessionViewState: SessionViewState = {
  status: 'idle',
  session: null,
  control: null,
  role: null,
  inputs: [],
  liveRun: null,
  eventHead: 0,
  items: {},
  itemOrder: [],
  itemsBehind: false,
  previews: {},
  policyRevision: 0,
  connection: 'connecting',
  needsResync: false
};

export type SessionViewAction =
  | { type: 'reset' }
  | { type: 'loadStarted' }
  | { type: 'loadFailed'; message: string }
  | {
      type: 'detailLoaded';
      detail: SessionDetail;
      items: SessionItemView[];
      through?: number;
      accessRestored?: boolean;
      conversationEvents?: readonly SessionConversationEvent[];
    }
  | { type: 'controlReceipt'; sessionId: string; controlRevision: number }
  | { type: 'eventsPage'; page: SessionEventsPageView }
  | { type: 'envelope'; envelope: SessionStreamEnvelope }
  | {
      type: 'itemsLoaded';
      items: SessionItemView[];
      conversationEvents?: readonly SessionConversationEvent[];
    }
  | {
      type: 'olderItemsLoaded';
      items: SessionItemView[];
      conversationEvents?: readonly SessionConversationEvent[];
    }
  | { type: 'connection'; value: SessionConnectionState }
  | { type: 'resynced' };

function mergeConversationEvents(
  previous: readonly SessionConversationEvent[] | undefined,
  incoming: readonly SessionConversationEvent[] | undefined
) {
  if (incoming === undefined) return previous;
  const events = new Map((previous ?? []).map((event) => [event.eventId, event]));
  for (const event of incoming) if (!events.has(event.eventId)) events.set(event.eventId, event);
  return [...events.values()].sort((a, b) => Number(a.seq) - Number(b.seq));
}

function foldItems(
  state: SessionViewState,
  items: SessionItemView[]
): Pick<SessionViewState, 'items' | 'itemOrder' | 'previews' | 'itemsBehind'> {
  const nextItems = { ...state.items };
  const order = [...state.itemOrder];
  for (const item of items) {
    const known = nextItems[item.itemId];
    if (!known) {
      nextItems[item.itemId] = item;
      order.push(item.itemId);
    } else if (item.revision >= known.revision) {
      nextItems[item.itemId] = item;
    }
  }
  // A committed item revision always wins over its preview buffer.
  const previews = { ...state.previews };
  for (const item of items) delete previews[item.itemId];
  return { items: nextItems, itemOrder: order, previews, itemsBehind: false };
}

export function isSessionFactEvent(type: string): boolean {
  return type === 'session.renamed' || /^(control\.|run\.|input\.|member\.)/.test(type);
}

/**
 * Fold one durable event into the state. Item-carrying events merge their
 * payload over the item (shallow, event wins — the server fold's rule) and
 * bump the revision; unknown itemIds never fabricate state, they only mark
 * the items page behind. Dedup lives in the opaque cursor chain — the server
 * never re-delivers a cursor's own events, and a resync notice replaces
 * replayed history instead of guessing.
 */
function foldEvent(
  state: SessionViewState,
  event: { type: string; seq?: string; itemId?: string; itemRevision?: number; payload: unknown }
): Partial<SessionViewState> {
  // A rename carries its own result; no detail reload needed.
  if (event.type === 'session.renamed') {
    const renamed = event.payload as { title?: unknown; revision?: unknown } | null;
    return state.session &&
      typeof renamed?.title === 'string' &&
      typeof renamed.revision === 'number' &&
      renamed.revision >= state.session.revision
      ? { session: { ...state.session, title: renamed.title, revision: renamed.revision } }
      : {};
  }
  // Session facts (live run, input queue, control) live on the detail page.
  const sessionFact = isSessionFactEvent(event.type);
  if (!event.itemId) return sessionFact ? { needsResync: true } : {};
  const known = state.items[event.itemId];
  if (known && event.seq !== undefined && Number(event.seq) <= Number(known.throughCursor))
    // Item hydration does not refresh liveRun, inputs or session controls.
    return sessionFact ? { needsResync: true } : {};
  // Event payloads are references, not hydrated message bodies or surfaces.
  // Keep the visible content until the authorized item snapshot catches up.
  return sessionFact ? { itemsBehind: true, needsResync: true } : { itemsBehind: true };
}

export function sessionViewReducer(
  state: SessionViewState,
  action: SessionViewAction
): SessionViewState {
  // Only a fresh, authorized snapshot may reopen protected state. Late stream
  // frames and network status changes cannot undo an access denial.
  if (
    state.connection === 'revoked' &&
    !['reset', 'loadStarted', 'loadFailed', 'controlReceipt'].includes(action.type) &&
    !(action.type === 'detailLoaded' && action.accessRestored)
  )
    return state;
  switch (action.type) {
    case 'reset':
      return { ...initialSessionViewState };
    case 'loadStarted': {
      const status = state.session ? 'ready' : 'loading';
      return state.status === status && state.error === undefined
        ? state
        : { ...state, status, error: undefined };
    }
    case 'loadFailed': {
      const status = state.session ? 'ready' : 'error';
      const connection = state.connection === 'revoked' ? 'revoked' : 'offline';
      return state.status === status &&
        state.error === action.message &&
        state.connection === connection
        ? state
        : { ...state, status, error: action.message, connection };
    }
    case 'controlReceipt':
      return state.control?.sessionId === action.sessionId
        ? {
            ...state,
            control: {
              ...state.control,
              controlRevision: Math.max(state.control.controlRevision, action.controlRevision)
            }
          }
        : state;
    case 'detailLoaded': {
      const { detail, items } = action;
      // A title event may arrive after the detail read and before its item
      // hydration finishes. The session revision, not the item watermark,
      // decides whether that title is newer. Never carry it across a policy change.
      const session =
        state.session?.id === detail.session.id &&
        state.session.policyRevision === detail.session.policyRevision &&
        state.session.revision > detail.session.revision
          ? { ...detail.session, title: state.session.title, revision: state.session.revision }
          : detail.session;
      // A detail request started before a control receipt can arrive afterward.
      // Keep the receipt's monotonic revision while refreshing permissions normally.
      const controlRevision = Math.max(
        session.controlRevision,
        state.control?.sessionId === session.id ? state.control.controlRevision : 0
      );
      // An authorized remote snapshot confirms reachability independently of its event tail.
      let connection = state.connection;
      if (session.remoteAccess) {
        if (connection === 'offline' || connection === 'revoked') connection = 'connecting';
      } else if (connection !== 'offline') connection = 'live';
      return {
        ...initialSessionViewState,
        status: 'ready',
        conversationEvents: mergeConversationEvents(
          state.session?.id === session.id && state.policyRevision === session.policyRevision
            ? state.conversationEvents
            : undefined,
          action.conversationEvents
        ),
        session: { ...session, controlRevision },
        control: {
          sessionId: session.id,
          controlRevision,
          canStop:
            session.lifecycle === 'open' &&
            ['owner', 'editor'].includes(detail.role) &&
            (!session.remoteAccess || session.remoteAccess.actions.includes('control.stop'))
        },
        role: detail.role,
        inputs: detail.inputs,
        liveRun: detail.liveRun,
        eventHead:
          state.session?.id === detail.session.id
            ? Math.max(state.eventHead, detail.eventHead)
            : detail.eventHead,
        ...foldItems(
          state.session?.id === detail.session.id &&
            state.session.policyRevision === detail.session.policyRevision
            ? state
            : initialSessionViewState,
          items
        ),
        previews:
          state.session?.id === detail.session.id &&
          state.session.policyRevision === detail.session.policyRevision
            ? Object.fromEntries(
                Object.entries(state.previews).filter(
                  ([id]) => !items.some((item) => item.itemId === id)
                )
              )
            : {},
        policyRevision: detail.session.policyRevision,
        connection,
        needsResync: state.session?.id === detail.session.id && state.eventHead > detail.eventHead,
        itemsBehind:
          state.session?.id === detail.session.id &&
          (state.eventHead > detail.eventHead ||
            (state.itemsBehind &&
              state.session.policyRevision === session.policyRevision &&
              action.through !== undefined &&
              state.eventHead > action.through)),
        resyncReason: undefined
      };
    }
    case 'eventsPage': {
      const page = action.page;
      let next: SessionViewState = { ...state, cursor: page.cursor };
      if (page.resyncRequired) {
        next = { ...next, needsResync: true, resyncReason: 'cursor_expired' };
      }
      if (page.policyRevision !== state.policyRevision) {
        next = { ...next, policyRevision: page.policyRevision };
      }
      for (const event of page.events) {
        next = {
          ...next,
          ...foldEvent(next, event),
          eventHead: Math.max(next.eventHead, Number(event.seq) || 0)
        };
      }
      return next;
    }
    case 'envelope':
      return applyEnvelope(state, action.envelope);
    case 'olderItemsLoaded': {
      const folded = foldItems(state, action.items);
      return {
        ...state,
        ...folded,
        conversationEvents: mergeConversationEvents(
          state.conversationEvents,
          action.conversationEvents
        ),
        itemsBehind: state.itemsBehind,
        itemOrder: [
          ...action.items.map((item) => item.itemId).filter((id) => !state.items[id]),
          ...state.itemOrder
        ]
      };
    }
    case 'itemsLoaded': {
      // Folds a refetched items page without disturbing session facts. The
      // 3s compensation poll refetches while a run is pending, so a page
      // that observed no change must return the previous state identity:
      // fold always rebuilds its slices and a fresh object would re-render
      // the whole view on every tick.
      const next = {
        ...state,
        ...foldItems(state, action.items),
        conversationEvents: mergeConversationEvents(
          state.conversationEvents,
          action.conversationEvents
        )
      };
      return JSON.stringify(next) === JSON.stringify(state) ? state : next;
    }
    case 'connection':
      return action.value === 'revoked'
        ? {
            ...initialSessionViewState,
            status: 'error',
            error: state.error,
            control: state.control,
            connection: 'revoked'
          }
        : state.connection === action.value
          ? state
          : {
              ...state,
              connection: action.value,
              previews:
                action.value === 'offline' || action.value === 'reconnecting'
                  ? Object.fromEntries(
                      Object.entries(state.previews).filter(
                        ([, preview]) => !preview.modelRetry && !preview.modelThinking
                      )
                    )
                  : state.previews
            };
    case 'resynced':
      return !state.needsResync && state.resyncReason === undefined
        ? state
        : { ...state, needsResync: false, resyncReason: undefined };
    default:
      return state;
  }
}

type PreviewContentKind = 'text' | 'reasoning' | 'reasoning_summary' | 'tool';

interface PreviewAssembly {
  nextIndex: number;
  chunkCount: number;
  hasContent: boolean;
  nonNegativeIntKeys: boolean;
  byKind: Record<PreviewContentKind, string>;
}

function isCanonicalNonNegativeIntKey(key: string): boolean {
  if (key === '0') return true;
  if (!/^[1-9]\d*$/.test(key)) return false;
  return Number.isSafeInteger(Number(key));
}

function advancePreview(
  cache: PreviewAssembly,
  chunks: Record<number, string>,
  chunkKinds: Record<number, PreviewContentKind> | undefined
): void {
  while (chunks[cache.nextIndex] !== undefined) {
    const kind = chunkKinds?.[cache.nextIndex] ?? 'text';
    cache.byKind[kind] += chunks[cache.nextIndex]!;
    cache.nextIndex++;
  }
}

function previewAssembly(preview?: SessionPreviewState): PreviewAssembly {
  if (preview?.assembled) return preview.assembled;
  const chunks = preview?.chunks ?? {};
  const keys = Object.keys(chunks);
  const entry: PreviewAssembly = {
    nextIndex: 0,
    chunkCount: keys.length,
    hasContent: Object.values(chunks).some(Boolean),
    nonNegativeIntKeys: keys.every(isCanonicalNonNegativeIntKey),
    byKind: { text: '', reasoning: '', reasoning_summary: '', tool: '' }
  };
  advancePreview(entry, chunks, preview?.chunkKinds);
  return entry;
}

function applyEnvelope(state: SessionViewState, envelope: SessionStreamEnvelope): SessionViewState {
  switch (envelope.kind) {
    case 'heartbeat':
      return state.connection === 'revoked' || state.connection === 'live'
        ? state
        : { ...state, connection: 'live' };
    case 'preview_reset':
      return Object.keys(state.previews).length === 0 ? state : { ...state, previews: {} };
    case 'resync_required':
      return {
        ...state,
        needsResync: true,
        resyncReason: envelope.reason,
        policyRevision: envelope.policyRevision
      };
    case 'preview': {
      const frame = envelope.frame;
      if (state.session && frame.sessionId !== state.session.id) return state;
      // The committed reply or the recorded tool call has replaced its preview.
      if (state.items[frame.itemId]) return state;
      const current = state.previews[frame.itemId];
      if (current?.supersededEpochs?.includes(frame.streamEpoch)) return state;
      if (frame.modelRetry !== undefined || frame.modelThinking !== undefined) {
        // A late status cannot bring back an indicator already cleared for this attempt.
        const previous = current?.modelRetry ?? current?.modelThinking;
        if (previous && previous.chunkIndex >= frame.chunkIndex) return state;
        const chunkIndex = frame.chunkIndex;
        return {
          ...state,
          connection: 'live',
          previews: {
            ...state.previews,
            [frame.itemId]: {
              processRole: 'control',
              ...(frame.modelRetry !== undefined
                ? { modelRetry: { progress: frame.modelRetry, chunkIndex } }
                : { modelThinking: { active: frame.modelThinking === true, chunkIndex } }),
              runId: frame.runId,
              ...(frame.anchorItemId ? { anchorItemId: frame.anchorItemId } : {}),
              streamEpoch: frame.streamEpoch,
              attemptId: frame.attemptId,
              chunks: {}
            }
          }
        };
      }
      // A frame from an old epoch never appends after a final item; a new
      // epoch resets the buffer (dedup by chunkIndex within the epoch).
      const previous = current?.streamEpoch === frame.streamEpoch ? current : undefined;
      const prior = previewAssembly(previous);
      const { chunkIndex, delta } = frame;
      const contentKind = frame.contentKind ?? 'text';
      const validIndex = Number.isSafeInteger(chunkIndex) && chunkIndex >= 0;
      if (
        (validIndex && chunkIndex < prior.nextIndex) ||
        previous?.chunks[chunkIndex] !== undefined
      )
        return state;
      const assembled: PreviewAssembly = {
        nextIndex: prior.nextIndex,
        chunkCount: prior.chunkCount + 1,
        hasContent: prior.hasContent || Boolean(delta),
        nonNegativeIntKeys: prior.nonNegativeIntKeys && validIndex,
        byKind: { ...prior.byKind }
      };
      let chunks = previous?.chunks ?? {};
      let chunkKinds = previous?.chunkKinds ?? {};
      if (chunkIndex === prior.nextIndex) {
        assembled.byKind[contentKind] += delta;
        assembled.nextIndex++;
        if (chunks[assembled.nextIndex] !== undefined) {
          const from = assembled.nextIndex;
          advancePreview(assembled, chunks, chunkKinds);
          chunks = { ...chunks };
          chunkKinds = { ...chunkKinds };
          for (let i = from; i < assembled.nextIndex; i++) {
            delete chunks[i];
            delete chunkKinds[i];
          }
        }
      } else {
        chunks = { ...chunks, [chunkIndex]: delta };
        chunkKinds = { ...chunkKinds, [chunkIndex]: contentKind };
      }
      const processRole = frame.processRole ?? previous?.processRole;
      const nextPreview: SessionPreviewState = {
        runId: frame.runId,
        ...(frame.anchorItemId ? { anchorItemId: frame.anchorItemId } : {}),
        supersededEpochs:
          current && current.streamEpoch !== frame.streamEpoch
            ? [...(current.supersededEpochs ?? []), current.streamEpoch].slice(-16)
            : (current?.supersededEpochs ?? []),
        streamEpoch: frame.streamEpoch,
        ...(processRole ? { processRole } : {}),
        attemptId: frame.attemptId,
        assembled,
        chunks,
        chunkKinds,
        ...(frame.contentKind === 'tool' || previous?.tool
          ? { tool: { name: frame.toolName ?? previous?.tool?.name } }
          : {})
      };
      return {
        ...state,
        previews: {
          ...state.previews,
          [frame.itemId]: nextPreview
        }
      };
    }
    case 'events': {
      const page = envelope.page;
      let next = sessionViewReducer(state, { type: 'eventsPage', page });
      if (next.connection !== 'live') next = { ...next, connection: 'live' };
      return next;
    }
    default:
      return state;
  }
}

// ---- Derived selectors -----------------------------------------------------------

/** Assembled preview text for one item (chunks in index order). */
export function previewText(
  state: SessionViewState,
  itemId: string,
  kind: 'text' | 'reasoning' | 'reasoning_summary' | 'tool' = 'text'
): string {
  const preview = state.previews[itemId];
  if (!preview) return '';
  return previewAssembly(preview).byKind[kind];
}

/** Disjoint fragments are plain display text only, never a message or Markdown input. */
export function previewTail(state: SessionViewState, itemId: string): string {
  const preview = state.previews[itemId];
  if (!preview || preview.tool || preview.processRole === 'control') return '';
  const { nextIndex, chunkCount, nonNegativeIntKeys } = previewAssembly(preview);
  if (!nonNegativeIntKeys || nextIndex === chunkCount) return '';
  const groups: string[][] = [];
  let previous: number | undefined;
  for (const key of Object.keys(preview.chunks)) {
    const index = Number(key);
    if (index <= nextIndex || (preview.chunkKinds?.[index] ?? 'text') !== 'text') continue;
    if (previous === undefined || index !== previous + 1) groups.push([]);
    groups.at(-1)!.push(preview.chunks[index]!);
    previous = index;
  }
  return groups
    .filter((group) => group.length >= 2)
    .map((group) => group.join(''))
    .join('\n…');
}

/** A call receipt can stop preview animation without implying a message exists. */
export function previewPhase(
  state: SessionViewState,
  itemId: string
): 'streaming' | 'settled' | 'interrupted' | 'uncertain' | 'offline' | 'recovering' {
  const preview = state.previews[itemId];
  const anchorId = preview?.anchorItemId;
  const payload = anchorId ? (state.items[anchorId]?.payload as { status?: string } | null) : null;
  if (payload?.status === 'external-unknown' || payload?.status === 'unknown') return 'uncertain';
  if (['failed', 'cancelled', 'canceled', 'rejected', 'refused'].includes(payload?.status ?? ''))
    return 'interrupted';
  if (preview) {
    const { nextIndex, chunkCount } = previewAssembly(preview);
    if (nextIndex < chunkCount) return 'recovering';
  }
  if (['succeeded', 'completed'].includes(payload?.status ?? '')) return 'settled';
  return state.connection === 'live' ? 'streaming' : 'offline';
}

export function orderedItems(
  state: Pick<SessionViewState, 'items' | 'itemOrder' | 'inputs'>
): SessionItemView[] {
  const inputs = new Map(state.inputs.map((input) => [input.id, input]));
  return state.itemOrder
    .map((id) => state.items[id])
    .filter((item): item is SessionItemView => Boolean(item))
    .filter((item) => {
      if (item.kind !== 'user_message') return true;
      const payload = item.payload as { inputId?: string; status?: string } | null;
      const input = payload?.inputId ? inputs.get(payload.inputId) : undefined;
      return !['queued', 'withdrawn'].includes(input?.status ?? payload?.status ?? '');
    })
    .sort((a, b) => {
      const historicalAt = (item: SessionItemView) => {
        const value = item.payload as { historical?: boolean; historicalAt?: string } | null;
        const time = value?.historical && value.historicalAt ? Date.parse(value.historicalAt) : NaN;
        return Number.isFinite(time) ? time : null;
      };
      const first = historicalAt(a);
      const second = historicalAt(b);
      if (first !== null && second !== null) return first - second;
      if (first !== null) return -1;
      if (second !== null) return 1;
      const start = (item: SessionItemView) => {
        const value = (item.payload as { timelineAt?: string } | null)?.timelineAt;
        return value ? Date.parse(value) : NaN;
      };
      const startA = start(a),
        startB = start(b);
      if (Number.isFinite(startA) && Number.isFinite(startB) && startA !== startB)
        return startA - startB;
      const firstSeq = (item: SessionItemView) => {
        const value = (item.payload as { firstSeq?: unknown } | null)?.firstSeq;
        return typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : null;
      };
      const aSeq = firstSeq(a),
        bSeq = firstSeq(b);
      return aSeq !== null && bSeq !== null ? (aSeq < bSeq ? -1 : aSeq > bSeq ? 1 : 0) : 0;
    });
}

/** One preview eligibility rule for the live Conversation and its recovery view.
 * A rejected/cancelled finalization must never survive as a provisional answer. */
export function visibleConversationPreviews(state: SessionViewState) {
  return Object.entries(state.previews).filter(([itemId, preview]) => {
    if (state.items[itemId] || preview.processRole === 'control') return false;
    const anchor = preview.anchorItemId ? state.items[preview.anchorItemId] : undefined;
    const payload = anchor?.payload as { tool?: string; status?: string } | undefined;
    if (
      payload?.tool === 'agent.finish' &&
      ['failed', 'cancelled', 'canceled', 'rejected'].includes(payload.status ?? '')
    )
      return false;
    if (preview.tool) return toolDraftActive(state, itemId);
    return previewAssembly(preview).hasContent;
  });
}

const settledDraftRuns = new WeakMap<SessionViewState['items'], Set<string>>();

function hasSettledRun(items: SessionViewState['items'], runId: string): boolean {
  let settled = settledDraftRuns.get(items);
  if (!settled) {
    settled = new Set();
    for (const item of Object.values(items)) {
      const payload = item.payload as {
        runId?: string;
        lastEventType?: string;
        status?: string;
      } | null;
      if (
        payload?.runId &&
        payload.lastEventType === 'run.settled' &&
        ['succeeded', 'failed', 'canceled', 'cancelled'].includes(payload.status ?? '')
      )
        settled.add(payload.runId);
    }
    settledDraftRuns.set(items, settled);
  }
  return settled.has(runId);
}

/** A tool call is being written until its own call row exists or the model
 * dispatch that writes it has ended (its tool rows follow from there). */
export function toolDraftActive(state: SessionViewState, itemId: string): boolean {
  const preview = state.previews[itemId];
  if (!preview?.tool || state.items[itemId]) return false;
  if (preview.runId && hasSettledRun(state.items, preview.runId)) return false;
  const anchor = preview.anchorItemId ? state.items[preview.anchorItemId] : undefined;
  const status = String((anchor?.payload as { status?: unknown } | null)?.status ?? '');
  return !['succeeded', 'completed', 'failed', 'cancelled', 'canceled', 'unknown'].includes(
    status.toLowerCase()
  );
}

/** Items of kind question that the fold has not marked answered/resolved. */
export function openQuestions(
  state: Pick<SessionViewState, 'items' | 'itemOrder' | 'inputs'> & {
    session: Pick<SessionView, 'stopEpoch'> | null;
  },
  ordered?: readonly SessionItemView[]
): SessionItemView[] {
  return (ordered ?? orderedItems(state)).filter((item) => {
    if (item.kind !== 'question') return false;
    const payload = item.payload as {
      answered?: boolean;
      status?: string;
      blocking?: string;
      stopEpoch?: number;
    } | null;
    if (
      payload?.blocking === 'run' &&
      payload.stopEpoch !== undefined &&
      state.session &&
      payload.stopEpoch < state.session.stopEpoch
    )
      return false;
    return !payload?.answered && !['resolved', 'answered'].includes(payload?.status ?? '');
  });
}

/** A canceling run is still busy, but can no longer consume an append. */
export function canAppendToSession(state: SessionViewState): boolean {
  const run = state.liveRun as { status?: string } | null;
  return Boolean(
    run &&
    !state.session?.dispatchPaused &&
    (run.status === undefined || ['pending', 'running'].includes(run.status))
  );
}

/** Durable sends still waiting for execution, including interrupted admission. */
export function hasPendingSessionInput(state: SessionViewState): boolean {
  return state.inputs.some(
    (input) =>
      ['advance', 'queue'].includes(input.kind) &&
      ['accepted', 'attached', 'queued'].includes(input.status)
  );
}

/** Queue rows still waiting to be claimed (撤回 stays possible until claimed). */
export function queuedInputs(state: SessionViewState): SessionInputView[] {
  return state.inputs.filter((input) => ['queued', 'accepted', 'attached'].includes(input.status));
}

/** Queue presentation excludes answer receipts already shown in the timeline.
 * Keep queuedInputs unchanged: these inputs still participate in scheduling,
 * pending state, and controls until the real dispatcher claims them. */
export function inputQueuePresentation(state: SessionViewState): {
  queued: SessionInputView[];
  continuationPending: boolean;
} {
  const answerInputIds = new Set(
    Object.values(state.items).flatMap((item) => {
      const payload = item.payload as { origin?: string; inputId?: string } | null;
      return item.kind === 'user_message' &&
        payload?.origin === 'question-answer' &&
        payload.inputId
        ? [payload.inputId]
        : [];
    })
  );
  const pending = queuedInputs(state);
  const isAnswer = (input: SessionInputView) =>
    !!input.questionContinuation || answerInputIds.has(input.id);
  const queued = pending.filter(
    (input) => !isAnswer(input) && (input.status === 'queued' || state.session?.dispatchPaused)
  );
  // Messages moved by hand, or sent now, keep their place ahead of later sends.
  const rank = (input: SessionInputView) => input.queuePosition ?? Number.MAX_SAFE_INTEGER;
  queued.sort((a, b) => rank(a) - rank(b) || a.inputSeq - b.inputSeq);
  return { queued, continuationPending: pending.some(isAnswer) };
}

/** Steer inputs durably stored but not yet adopted by their run. */
export function pendingSteers(state: SessionViewState): SessionInputView[] {
  return state.inputs.filter((input) => input.kind === 'steer' && input.status === 'accepted');
}

function artifactVersionKey(item: SessionItemView): string {
  const payload = item.payload as { resourceId?: string; versionRef?: string; digest?: string };
  return payload?.resourceId && payload.versionRef && payload.digest
    ? JSON.stringify([payload.resourceId, payload.versionRef, payload.digest])
    : item.itemId;
}

export function artifactItems(
  state: Pick<SessionViewState, 'items' | 'itemOrder' | 'inputs'>,
  ordered?: readonly SessionItemView[]
): SessionItemView[] {
  const versions = new Map<string, SessionItemView>();
  for (const item of ordered ?? orderedItems(state)) {
    if (item.kind !== 'artifact_version') continue;
    // The server has already applied visibility. Several authorized receipts
    // can describe the same immutable bytes, including pre-migration items.
    versions.set(artifactVersionKey(item), item);
  }
  return [...versions.values()];
}

export function surfaceItems(state: SessionViewState): SessionItemView[] {
  return orderedItems(state).filter((item) => item.kind === 'surface');
}
