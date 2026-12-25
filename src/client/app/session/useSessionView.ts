import { retainSessionOrigin } from '../plugins/sessionOrigins';
import { refreshSessionGroups } from '../plugins/sessionMetadata';
import { isTransientSessionReadError } from './sessionReadRecovery';
import { authSubjectId } from '@keeco/shared/auth/subject';
/**
 * 统一 Session — view hook: authoritative load, SSE envelope tail, one-shot
 * submit, control.
 *
 * Invariants (UX §3/§9, contract §4):
 * - Mount effects only READ (detail page, items, events tail, submission
 *   status probe); a submission happens exclusively inside the send gesture.
 * - One in-flight submission at a time; the server-issued submission token
 *   makes a retried identical body replay instead of double-sending.
 * - Cursors are opaque — they are passed back verbatim and never inspected;
 *   resync notices mean refetch, not gap-filling.
 * - Session switch cancels the old subscription and resets state, so no tail
 *   frame from the previous session can bleed into the new one.
 */

import { useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { ApiError } from '@keeco/shared/api';
import { apiProblemCode } from '@keeco/shared/api/errors';
import { interactionsApi } from '@keeco/shared/api/interactions';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { SessionDocumentReference, SessionExecutionOptions } from '@keeco/contracts';
import { AcceptedSessionSubmissionError, presentSessionSubmissionError } from './submission';
import {
  useSessionApi,
  useSessionSubmission,
  useRemoteSession,
  remoteSessionKey
} from './SessionAccess';
import {
  initialSessionViewState,
  hasPendingSessionInput,
  isSessionFactEvent,
  sessionViewReducer,
  type SessionViewState
} from './sessionReducer';
import type {
  SessionForkOriginView,
  SessionAttachmentRef,
  SessionItemView,
  SessionPluginSelection,
  SessionStreamEnvelope,
  SessionTargetAnnotationMark
} from './types';
import { seedSessionPreferences } from './sessionDraft';
import { sessionReturnPath } from './sessionReturnPath';
import { adoptSessionWorkspace } from '../workspace/workspaceScopeTransfer';
import { isDesktopHome } from '@keeco/shared/menu/homeDevice';
import { HomeSessionOpeningContext } from './HomeSessionOpening';
import { observeProductTasks } from './productTaskObservations';
import { productMeasurements } from '@keeco/shared/telemetry/product';

const TIMELINE_PAGE_SIZE = 40;
const HISTORY_SCAN_PAGE_SIZE = 200;
/** A hung read ends in a visible failure instead of an unbounded opening spinner. */
const LOAD_TIMEOUT_MS = 20000;
const EMPTY_INHERITED_MESSAGES: SessionForkOriginView['messages'] = [];

// Limit retained data, not tokens. Evicting chunk zero makes every later delta unusable.
function openingBuffer() {
  const entries: SessionStreamEnvelope[] = [];
  let previewSize = 0;
  let pages = 0;
  return {
    entries,
    append(envelope: SessionStreamEnvelope) {
      if (envelope.kind === 'preview') {
        const size = Math.max(256, JSON.stringify(envelope).length);
        if (previewSize + size > 1024 * 1024) return false;
        previewSize += size;
      } else {
        if (envelope.kind === 'preview_reset' || envelope.kind === 'resync_required') {
          previewSize = 0;
          for (let i = entries.length - 1; i >= 0; i--)
            if (entries[i]?.kind === 'preview') entries.splice(i, 1);
        }
        if (++pages > 512)
          entries.splice(
            entries.findIndex((entry) => entry.kind !== 'preview'),
            1
          );
      }
      entries.push(envelope);
      return pages <= 512;
    }
  };
}

// Keep the sender's text on screen across the home-to-session navigation.
// The destination replaces it with the authorized snapshot and stream.
let firstMessageHandoff: { actor: string; sessionId: string; text: string } | undefined;

function historyReply(item: SessionItemView) {
  if (item.kind !== 'agent_message') return undefined;
  const payload = item.payload as { text?: string; phase?: string; runId?: string } | null;
  return typeof payload?.text === 'string' &&
    payload.text.trim() &&
    (payload.phase === undefined || payload.phase === 'final_answer')
    ? payload
    : undefined;
}

export interface SessionSubmitInput {
  reviewedPlan?: import('@keeco/contracts').SessionPlanReference;
  text: string;
  attachments: SessionAttachmentRef[];
  /** 交互面板标记的目标（§12.3）：仅随 steer 发送；steer 可只带标注。 */
  annotations?: SessionTargetAnnotationMark[];
  plugins?: SessionPluginSelection[];
  /** Local browser tabs prepared for this send. Bind draft tabs before admitting its first Run. */
  websiteResourceIds?: string[];
  modelId?: string;
  /** Local draft metadata carried across the first turn only. */
  parameterScope?: string;
  externalAgent?: import('@keeco/contracts').ExternalAgentSelection;
  externalProjectGrantId?: string;
  agentId?: string;
  agentInstallationId?: string;
  agentInstallationRevisionId?: string;
  agentDebug?: import('@keeco/contracts').AgentSessionDebugReference;
  knowledgeBaseIds?: string[];
  documentReferences?: SessionDocumentReference[];
  resourceReferences?: { resourceId: string; versionRef: string }[];
  skills?: import('./sessionDraft').SessionSkillSelection[];
  runtimeMode?: { id: string; revision: string };
  executionOptions?: SessionExecutionOptions;
  kind?: 'advance' | 'steer' | 'queue' | 'context';
  targetRunId?: string;
}

export interface SessionSubmitResult {
  ok: boolean;
  sessionId?: string;
  /** The admitted input, once the server has accepted it. */
  inputId?: string;
  disposition?: string;
  recoverySessionId?: string;
  error?: string;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        window.clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

export interface UseSessionViewResult {
  state: SessionViewState;
  /**
   * Structured reason of the last access-ending load failure (401/403/404):
   * the UI can offer the matching escape hatch instead of a bare retry loop.
   */
  loadDenied?: { status: number; code?: string } | undefined;
  /** User gesture only: one durable send through the admission draft. */
  submit: (input: SessionSubmitInput) => Promise<SessionSubmitResult>;
  submitting: boolean;
  pendingFirstMessage?: string | undefined;
  acceptedFirstMessage?: string | undefined;
  outgoingMessage?: string | undefined;
  controlError?: string;
  stop: () => Promise<void>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  withdraw: (inputId: string) => Promise<void>;
  editQueued: (inputId: string, text: string) => Promise<void>;
  steerQueued: (inputId: string) => Promise<void>;
  /** Stops the running task and sends this queued message next. */
  sendQueued: (inputId: string) => Promise<void>;
  /** Moves a queued message before another one; null is the end of the queue. */
  reorderQueued: (inputId: string, beforeInputId: string | null) => Promise<void>;
  rename: (title: string) => Promise<void>;
  archive: () => Promise<void>;
  refresh: () => Promise<void>;
  reconnect: () => Promise<void>;
  loadOlder: (until?: 'question') => Promise<void>;
  hasOlder: boolean;
  loadingOlder: boolean;
  olderHistoryFailed: boolean;
  inheritedMessages: SessionForkOriginView['messages'];
  showForkOrigin: boolean;
}

export function useSessionView(
  sessionId: string | null,
  embedded?: { scope: string; onCreated: (id: string) => void },
  onAdmissionBlocked?: (blocked: boolean) => void
): UseSessionViewResult {
  const sessionApi = useSessionApi();
  const { sendSessionInput } = useSessionSubmission();
  const remoteSession = useRemoteSession();
  const localTimeline = !remoteSession;
  const {
    archiveSession,
    getSessionDetail,
    getSessionForkOrigin,
    getSessionItems,
    renameSession,
    sessionControl,
    streamSessionEvents
  } = sessionApi;
  const embeddedRef = useRef(embedded);
  embeddedRef.current = embedded;
  const entryActor = useRef('');
  const [state, dispatch] = useReducer(sessionViewReducer, initialSessionViewState);
  const { user } = useAuth();
  const currentEntryActor = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  entryActor.current = currentEntryActor;
  useEffect(() => {
    entryActor.current = currentEntryActor;
    return () => {
      entryActor.current = '';
    };
  }, [currentEntryActor]);
  const navigate = useNavigate();
  const location = useLocation();
  const home = isDesktopHome(location);
  const opening = useContext(HomeSessionOpeningContext);
  const beginOpening = opening?.begin;
  const completeOpening = opening?.complete;
  const [pendingSend, setPendingSend] = useState<{
    identity: string;
    actor: string;
    sessionId: string | null;
    text: string;
    preview?: { policyRevision: number; through: number } | undefined;
    inputId?: string;
  }>();
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  const [streamScope, setStreamScope] = useState<string>();
  const [controlError, setControlError] = useState<string>();
  const inflight = useRef(false);
  const cursorRef = useRef<string | undefined>(undefined);
  const loadingRef = useRef<{ sessionId: string; controller: AbortController } | null>(null);
  const reloadRequested = useRef(false);
  const loadRetryTimer = useRef<number | undefined>(undefined);
  const loadRetryAttempt = useRef(0);
  const activeSession = useRef(sessionId);
  activeSession.current = sessionId;
  const userId = user?.id;
  const identity = `${user?.tenantId}:${userId ?? 'guest'}${remoteSession ? ':' + remoteSessionKey(remoteSession) : ''}`;
  const currentSend =
    pendingSend?.identity === identity &&
    pendingSend.actor === currentEntryActor &&
    pendingSend.sessionId === sessionId
      ? pendingSend
      : undefined;
  const submitting = !!currentSend && !currentSend.inputId;
  const pendingFirstMessage = submitting && !sessionId ? currentSend.text : undefined;
  const preview = currentSend?.preview;
  const outgoingMessage = useMemo(() => {
    if (
      !preview ||
      state.connection === 'revoked' ||
      state.session?.id !== sessionId ||
      state.session.policyRevision !== preview.policyRevision
    )
      return undefined;
    if (currentSend.inputId)
      return state.items[`input:${currentSend.inputId}`] ? undefined : currentSend.text;
    // The stream can project the sender's message before the receipt arrives.
    const projected = state.itemOrder.some((id) => {
      const item = state.items[id];
      if (item?.kind !== 'user_message' || Number(item.throughCursor) <= preview.through)
        return false;
      const payload = item.payload as { text?: string; excerpt?: string } | null;
      return (payload?.text ?? payload?.excerpt) === currentSend.text;
    });
    return projected ? undefined : currentSend.text;
  }, [
    currentSend,
    preview,
    sessionId,
    state.connection,
    state.session,
    state.itemOrder,
    state.items
  ]);
  useEffect(() => {
    if (pendingSend && (!currentSend || (pendingSend.inputId && !outgoingMessage)))
      setPendingSend(undefined);
  }, [pendingSend, currentSend, outgoingMessage]);
  const handoff =
    !remoteSession &&
    firstMessageHandoff?.sessionId === sessionId &&
    firstMessageHandoff.actor === currentEntryActor
      ? firstMessageHandoff
      : undefined;
  const handoffLoaded = state.status === 'ready' && state.session?.id === sessionId;
  const handoffFailed = state.status === 'error' || state.connection === 'revoked';
  const acceptedFirstMessage = !handoffLoaded && !handoffFailed ? handoff?.text : undefined;
  useEffect(() => {
    if (handoff && handoff === firstMessageHandoff && (handoffLoaded || handoffFailed))
      firstMessageHandoff = undefined;
  }, [handoff, handoffLoaded, handoffFailed]);
  const activeIdentity = useRef(identity);
  activeIdentity.current = identity;

  const stateRef = useRef(state);
  stateRef.current = state;
  const watermark = useRef<number | undefined>(undefined);
  const oldest = useRef<number | undefined>(undefined);
  const loadedPolicy = useRef<number | undefined>(undefined);
  const initialSnapshotReady = useRef(false);
  const openingCursors = useRef<{ head?: string; page?: string }>({});
  const initialEnvelopes = useRef(openingBuffer());
  const [inheritedMessages, setInheritedMessages] = useState<SessionForkOriginView['messages']>([]);
  const [showForkOrigin, setShowForkOrigin] = useState(false);
  const nativeHasOlder = useRef(false);
  const originBefore = useRef(0);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderHistoryFailed, setOlderHistoryFailed] = useState(false);
  const [loadDenied, setLoadDenied] = useState<
    { status: number; code?: string } | undefined
  >(undefined);
  const olderLoad = useRef<AbortController | null>(null);
  const itemsLoad = useRef<AbortController | null>(null);
  const itemHead = useRef(-1);
  const sessionFactEvents = useRef(0);
  const accessEpoch = useRef(0);
  const accessRevoked = useRef(false);
  const controlRef = useRef(state.control);
  controlRef.current = state.control;

  const revokeAccess = useCallback(() => {
    accessEpoch.current += 1;
    accessRevoked.current = true;
    setPendingSend(undefined);
    loadingRef.current?.controller.abort();
    loadingRef.current = null;
    itemsLoad.current?.abort();
    itemsLoad.current = null;
    olderLoad.current?.abort();
    olderLoad.current = null;
    window.clearTimeout(loadRetryTimer.current);
    loadRetryTimer.current = undefined;
    reloadRequested.current = false;
    cursorRef.current = undefined;
    watermark.current = undefined;
    oldest.current = undefined;
    loadedPolicy.current = undefined;
    initialSnapshotReady.current = false;
    openingCursors.current = {};
    initialEnvelopes.current = openingBuffer();
    itemHead.current = -1;
    nativeHasOlder.current = false;
    originBefore.current = 0;
    setInheritedMessages([]);
    setShowForkOrigin(false);
    setHasOlder(false);
    setLoadingOlder(false);
    setOlderHistoryFailed(false);
    setStreamScope(undefined);
    dispatch({ type: 'connection', value: 'revoked' });
    if (activeSession.current && !embeddedRef.current) completeOpening?.(activeSession.current);
  }, [completeOpening]);

  const applyTailEnvelope = useCallback((envelope: SessionStreamEnvelope) => {
    if (
      envelope.kind === 'events' &&
      envelope.page.events.some((event) => isSessionFactEvent(event.type))
    )
      sessionFactEvents.current += 1;
    if (envelope.kind === 'events')
      for (const event of envelope.page.events)
        if (event.itemId) itemHead.current = Math.max(itemHead.current, Number(event.seq));
    // An early subscription may page through history already represented by
    // the item snapshot. Its projection watermark, not the newer event head,
    // proves which events are covered; projection-lag events must still apply.
    const through = watermark.current;
    if (
      envelope.kind === 'events' &&
      through !== undefined &&
      envelope.page.policyRevision === loadedPolicy.current
    ) {
      dispatch({
        type: 'envelope',
        envelope: {
          ...envelope,
          page: {
            ...envelope.page,
            // Items and session facts are read independently. A reply snapshot
            // can include settlement before liveRun has been refreshed.
            events: envelope.page.events.filter(
              (event) => isSessionFactEvent(event.type) || Number(event.seq) > through
            )
          }
        }
      });
    } else dispatch({ type: 'envelope', envelope });
  }, []);

  // ---- Authoritative load ------------------------------------------------------

  const loadDetail = useCallback(async () => {
    if (
      !userId ||
      !sessionId ||
      (!localTimeline && document.visibilityState === 'hidden') ||
      activeSession.current !== sessionId ||
      activeIdentity.current !== identity
    )
      return;
    if (loadingRef.current?.sessionId === sessionId) {
      reloadRequested.current = true;
      return;
    }
    window.clearTimeout(loadRetryTimer.current);
    loadRetryTimer.current = undefined;
    loadingRef.current?.controller.abort();
    const controller = new AbortController();
    const load = { sessionId, controller };
    const epoch = accessEpoch.current;
    const openingSnapshot = !initialSnapshotReady.current;
    loadingRef.current = load;
    const current = () =>
      !controller.signal.aborted &&
      accessEpoch.current === epoch &&
      activeSession.current === sessionId &&
      activeIdentity.current === identity &&
      loadingRef.current === load;
    if (localTimeline || !stateRef.current.error) dispatch({ type: 'loadStarted' });
    // A read that never settles (hung request, dead host) must not leave the
    // opening spinner running forever: the timer ends this attempt with the
    // same visible failure surface as a refused load, then stops the reads.
    const timeoutTimer = window.setTimeout(() => {
      if (loadingRef.current !== load || controller.signal.aborted) return;
      dispatch({
        type: 'loadFailed',
        message: interfaceCopy('会话记录加载超时，请检查网络后重试。')
      });
      if (openingSnapshot && !embeddedRef.current) completeOpening?.(sessionId);
      controller.abort();
    }, LOAD_TIMEOUT_MS);
    try {
      const factsAtStart = sessionFactEvents.current;
      const readPage = (replace: boolean, after?: number) =>
        getSessionItems(sessionId, {
          conversation: true,
          limit: replace ? TIMELINE_PAGE_SIZE : 200,
          ...(replace && localTimeline ? { roundBoundary: true } : {}),
          ...(replace ? { before: Number.MAX_SAFE_INTEGER } : { after }),
          signal: controller.signal
        });
      // Both endpoints authorize the read. Start the tail immediately on open,
      // then match its policy to the detail before publishing either snapshot.
      const firstPage =
        watermark.current === undefined
          ? Promise.resolve(readPage(true)).then(
              (page) => ({ page }),
              (error: unknown) => ({ error })
            )
          : undefined;
      const detail = await getSessionDetail(sessionId, controller.signal);
      if (!current()) return;
      // An explicit refresh may restore access after a previous refusal closed the stream.
      setStreamScope(`${epoch}:${identity}:${sessionId}`);
      while (detail.hasMoreInputs) {
        const last = detail.inputs.at(-1)?.inputSeq;
        if (last === undefined) break;
        const next = await getSessionDetail(sessionId, controller.signal, last);
        if (!current()) return;
        if (next.inputs.length && next.inputs[0]!.inputSeq <= last)
          throw new Error('输入分页未能继续。');
        detail.inputs.push(...next.inputs);
        detail.hasMoreInputs = next.hasMoreInputs ?? false;
      }
      if (!current()) return;
      const replace =
        watermark.current === undefined || loadedPolicy.current !== detail.session.policyRevision;
      if (replace) {
        itemHead.current = -1;
        itemsLoad.current?.abort();
        itemsLoad.current = null;
        olderLoad.current?.abort();
        olderLoad.current = null;
        setLoadingOlder(false);
        setOlderHistoryFailed(false);
        setInheritedMessages([]);
      }
      const items: SessionItemView[] = [];
      let conversationEvents: import('@keeco/contracts').SessionConversationEvent[] | undefined;
      let after = watermark.current;
      let nextWatermark = replace ? undefined : after;
      let snapshotCursor: string | undefined;
      const prefetched = firstPage ? await firstPage : undefined;
      if (!current()) return;
      if (prefetched && 'error' in prefetched) throw prefetched.error;
      for (;;) {
        const page = prefetched ? prefetched.page : await readPage(replace, after);
        if (!current()) return;
        if (
          page.policyRevision !== undefined &&
          page.policyRevision !== detail.session.policyRevision
        ) {
          reloadRequested.current = true;
          return;
        }
        snapshotCursor ??= page.cursor;
        items.push(...page.items);
        if (page.conversationEvents) (conversationEvents ??= []).push(...page.conversationEvents);
        nextWatermark = Math.max(nextWatermark ?? -1, page.through);
        if (replace) {
          const remaining = TIMELINE_PAGE_SIZE - page.items.length;
          let inherited: SessionForkOriginView | undefined;
          const count = detail.session.forkOrigin?.inheritedMessages ?? 0;
          if (!page.hasMore && remaining > 0 && count > 0) {
            inherited = await getSessionForkOrigin(sessionId, {
              limit: remaining,
              signal: controller.signal
            });
            if (!current()) return;
            if (inherited.policyRevision !== detail.session.policyRevision) {
              reloadRequested.current = true;
              return;
            }
          }
          oldest.current = page.before;
          nativeHasOlder.current = page.hasMore === true;
          originBefore.current = inherited?.before ?? count;
          setInheritedMessages(inherited?.messages ?? []);
          setShowForkOrigin(!page.hasMore);
          setHasOlder(nativeHasOlder.current || originBefore.current > 0);
          break;
        }
        if (!page.hasMore) break;
        if (after !== undefined && page.through <= after)
          throw new Error('会话分页未能继续，请重新加载。');
        after = page.through;
      }
      if (!current()) return;
      if (!replace) nextWatermark = Math.max(watermark.current ?? -1, nextWatermark ?? -1);
      watermark.current = nextWatermark;
      loadedPolicy.current = detail.session.policyRevision;
      loadRetryAttempt.current = 0;
      // Live envelopes may arrive during a read. Keep their cursor and
      // request another delta instead of replacing their newer evidence.
      if (replace && !initialEnvelopes.current.entries.some((entry) => entry.kind === 'events'))
        cursorRef.current = snapshotCursor;
      accessRevoked.current = false;
      dispatch({
        type: 'detailLoaded',
        detail,
        items,
        through: nextWatermark,
        conversationEvents,
        accessRestored: true
      });
      // Opening from the head skips the gap after a concurrent item read.
      // Compare opaque cursors once, including when the head poll finishes last.
      const { head } = openingCursors.current;
      openingCursors.current = { page: snapshotCursor };
      if (
        sessionFactEvents.current !== factsAtStart ||
        (head && snapshotCursor && head !== snapshotCursor) ||
        (openingSnapshot &&
          localTimeline &&
          detail.liveRun &&
          detail.eventHead > (nextWatermark ?? -1))
      )
        reloadRequested.current = true;
      initialSnapshotReady.current = true;
      // A later authorized snapshot clears a standing denial (retry leaves the
      // trap the archived-project hatch offers).
      setLoadDenied(undefined);
      const buffered = initialEnvelopes.current.entries;
      initialEnvelopes.current = openingBuffer();
      for (const envelope of buffered) applyTailEnvelope(envelope);
      if (openingSnapshot && !embeddedRef.current) completeOpening?.(sessionId);
    } catch (error) {
      if (!current()) return;
      const message = error instanceof ApiError ? error.message : '会话加载失败，请稍后重试';
      dispatch({ type: 'loadFailed', message });
      if (openingSnapshot && !embeddedRef.current) completeOpening?.(sessionId);
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        // Keep the structured refusal so the page can offer the matching escape
        // hatch (an archived project session is permanent; retry alone is a trap).
        const code = (error.body as { error?: { code?: unknown } } | null)?.error?.code;
        setLoadDenied({
          status: error.status,
          ...(typeof code === 'string' ? { code } : {})
        });
        revokeAccess();
      }
      // Retry reads after a transient outage, without replaying submissions
      // or treating a permission/not-found response as a connection failure.
      if (isTransientSessionReadError(error)) {
        const waitMs = Math.min(1000 * 2 ** Math.min(loadRetryAttempt.current++, 4), 15000);
        loadRetryTimer.current = window.setTimeout(() => {
          if (activeSession.current === sessionId && activeIdentity.current === identity)
            void loadDetail();
        }, waitMs);
      }
    } finally {
      window.clearTimeout(timeoutTimer);
      if (loadingRef.current === load) {
        loadingRef.current = null;
        if (reloadRequested.current && !controller.signal.aborted) {
          reloadRequested.current = false;
          void loadDetail();
        }
      }
      controller.abort();
    }
  }, [
    sessionId,
    userId,
    identity,
    localTimeline,
    applyTailEnvelope,
    revokeAccess,
    completeOpening
  ]);

  useEffect(() => {
    accessEpoch.current += 1;
    accessRevoked.current = false;
    controlRef.current = null;
    window.clearTimeout(loadRetryTimer.current);
    loadRetryTimer.current = undefined;
    loadRetryAttempt.current = 0;
    reloadRequested.current = false;
    loadingRef.current?.controller.abort();
    loadingRef.current = null;
    cursorRef.current = undefined;
    watermark.current = undefined;
    oldest.current = undefined;
    loadedPolicy.current = undefined;
    initialSnapshotReady.current = false;
    openingCursors.current = {};
    initialEnvelopes.current = openingBuffer();
    itemHead.current = -1;
    // Subscribe alongside the initial read. Authorized frames stay buffered until
    // the snapshot is ready, including the first (non-replayable) text fragment.
    setStreamScope(sessionId ? `${accessEpoch.current}:${identity}:${sessionId}` : undefined);
    setInheritedMessages([]);
    setShowForkOrigin(false);
    nativeHasOlder.current = false;
    originBefore.current = 0;
    setHasOlder(false);
    setLoadingOlder(false);
    setOlderHistoryFailed(false);
    setControlError(undefined);
    setLoadDenied(undefined);
    dispatch({ type: 'reset' });
    if (sessionId) void loadDetail();
    return () => {
      window.clearTimeout(loadRetryTimer.current);
      loadRetryTimer.current = undefined;
      loadingRef.current?.controller.abort();
      loadingRef.current = null;
      olderLoad.current?.abort();
      olderLoad.current = null;
      itemsLoad.current?.abort();
      itemsLoad.current = null;
    };
  }, [identity, sessionId, loadDetail]);

  // Item changes during a run are frequent. They only need the item delta
  // past the loaded watermark, not the session detail and input pages.
  const loadItems = useCallback(
    async (previousTicket?: number) => {
      if (!sessionId || watermark.current === undefined) return;
      if (loadingRef.current || itemsLoad.current) return;
      const controller = new AbortController();
      itemsLoad.current = controller;
      const ticket = itemHead.current;
      const policy = loadedPolicy.current;
      const current = () =>
        !controller.signal.aborted &&
        activeSession.current === sessionId &&
        activeIdentity.current === identity;
      let again = false;
      try {
        let after = watermark.current;
        const items: import('./types').SessionItemView[] = [];
        let conversationEvents: import('@keeco/contracts').SessionConversationEvent[] | undefined;
        for (;;) {
          const page = await getSessionItems(sessionId, {
            conversation: true,
            limit: 200,
            after,
            signal: controller.signal
          });
          if (!current()) return;
          if (page.policyRevision !== undefined && page.policyRevision !== policy) {
            void loadDetail();
            return;
          }
          items.push(...page.items);
          if (page.conversationEvents) (conversationEvents ??= []).push(...page.conversationEvents);
          const advanced = page.through > after;
          after = Math.max(after, page.through);
          if (!page.hasMore || !advanced) break;
        }
        if (!current() || watermark.current === undefined) return;
        watermark.current = Math.max(watermark.current, after);
        dispatch({ type: 'itemsLoaded', items, conversationEvents });
        // Publish available steps first. A notification may beat projection,
        // but a non-projecting event must not cause an endless read loop.
        if (ticket > watermark.current && ticket === itemHead.current && ticket !== previousTicket)
          await delay(200, controller.signal);
        again =
          current() && itemHead.current > watermark.current && itemHead.current !== previousTicket;
      } catch (error) {
        if (current()) {
          if (error instanceof ApiError && [401, 403, 404].includes(error.status)) revokeAccess();
          else void loadDetail();
        }
      } finally {
        if (itemsLoad.current === controller) itemsLoad.current = null;
      }
      if (again) void loadItems(ticket);
    },
    [sessionId, identity, loadDetail, revokeAccess]
  );

  // React can batch a page and the next event, leaving itemsBehind true
  // across commits. Rearm on a completed fold, never on each tail event.
  useEffect(() => {
    if (!sessionId || state.status !== 'ready') return;
    if (!state.needsResync && !state.itemsBehind) return;
    const timer = window.setTimeout(
      () => {
        if (state.needsResync) {
          dispatch({ type: 'resynced' });
          void loadDetail();
        } else void loadItems();
      },
      state.needsResync ? 250 : 120
    );
    return () => window.clearTimeout(timer);
  }, [
    state.needsResync,
    state.itemsBehind,
    state.items,
    state.status,
    sessionId,
    loadDetail,
    loadItems
  ]);

  const loadOlder = useCallback(
    async (until?: 'question') => {
      if (!sessionId || olderLoad.current || !hasOlder || accessRevoked.current) return;
      const controller = new AbortController();
      olderLoad.current = controller;
      setLoadingOlder(true);
      setOlderHistoryFailed(false);
      let before = oldest.current;
      let hasNativeOlder = nativeHasOlder.current;
      const inheritedBefore = originBefore.current;
      const policy = loadedPolicy.current;
      const current = () =>
        !controller.signal.aborted &&
        activeSession.current === sessionId &&
        activeIdentity.current === identity;
      try {
        const items = new Map<string, SessionItemView>();
        const conversationEvents: import('@keeco/contracts').SessionConversationEvent[] = [];
        const knownReplies = new Set(
          Object.values(stateRef.current.items).flatMap((item) => {
            const reply = historyReply(item);
            return reply?.runId ? [reply.runId] : [];
          })
        );
        let foundEarlierMessage = false;
        let limit = TIMELINE_PAGE_SIZE;
        // Folded process steps do not make a new slice of chat history. To restore
        // a visible round, continue past earlier replies until reaching its question.
        while (hasNativeOlder && !foundEarlierMessage) {
          const page = await getSessionItems(sessionId, {
            conversation: true,
            ...(localTimeline ? { history: true, roundBoundary: true } : {}),
            before,
            limit,
            signal: controller.signal
          });
          if (!current()) return;
          if (
            policy !== loadedPolicy.current ||
            (page.policyRevision !== undefined && page.policyRevision !== policy)
          ) {
            await loadDetail();
            return;
          }
          if (
            page.hasMore &&
            (before === undefined || page.before === undefined || page.before >= before)
          ) {
            setOlderHistoryFailed(true);
            return;
          }
          for (const item of page.items) {
            const known = items.get(item.itemId);
            if (!known || item.revision > known.revision) items.set(item.itemId, item);
            if (stateRef.current.items[item.itemId]) continue;
            const reply = historyReply(item);
            const status = (item.payload as { status?: string } | null)?.status;
            if (
              (item.kind === 'user_message' &&
                item.process?.visibility !== 'trajectory' &&
                status !== 'queued' &&
                status !== 'withdrawn') ||
              (until !== 'question' && reply && (!reply.runId || !knownReplies.has(reply.runId)))
            )
              foundEarlierMessage = true;
          }
          if (page.conversationEvents) conversationEvents.push(...page.conversationEvents);
          before = page.before;
          hasNativeOlder = page.hasMore === true;
          limit = HISTORY_SCAN_PAGE_SIZE;
        }
        const originLimit = foundEarlierMessage
          ? TIMELINE_PAGE_SIZE - items.size
          : TIMELINE_PAGE_SIZE;
        const inherited =
          !hasNativeOlder && originLimit > 0 && inheritedBefore > 0
            ? await getSessionForkOrigin(sessionId, {
                before: inheritedBefore,
                limit: originLimit,
                signal: controller.signal
              })
            : undefined;
        if (!current()) return;
        if (
          policy !== loadedPolicy.current ||
          (inherited !== undefined && inherited.policyRevision !== policy)
        ) {
          await loadDetail();
          return;
        }
        if (inherited && inherited.before >= inheritedBefore) {
          setOlderHistoryFailed(true);
          return;
        }
        oldest.current = before;
        nativeHasOlder.current = hasNativeOlder;
        if (inherited) {
          originBefore.current = inherited.before;
          setInheritedMessages((previous) => [...inherited.messages, ...previous]);
        }
        setShowForkOrigin(!hasNativeOlder);
        setHasOlder(hasNativeOlder || originBefore.current > 0);
        dispatch({
          type: 'olderItemsLoaded',
          items: [...items.values()].sort(
            (a, b) => Number(a.throughCursor) - Number(b.throughCursor)
          ),
          conversationEvents: conversationEvents.length ? conversationEvents : undefined
        });
      } catch (error) {
        if (current()) {
          if (error instanceof ApiError && [401, 403, 404].includes(error.status)) revokeAccess();
          else setOlderHistoryFailed(true);
        }
      } finally {
        if (olderLoad.current === controller) {
          olderLoad.current = null;
          setLoadingOlder(false);
        }
      }
    },
    [sessionId, identity, localTimeline, hasOlder, loadDetail, revokeAccess]
  );

  // ---- SSE tail ------------------------------------------------------------------

  // An accepted send can outlive the backend process before a run exists.
  // Reconcile that waiting state even when the reconnect tail has no new event.
  const awaitingExecution = !state.liveRun && hasPendingSessionInput(state);
  const liveRunId = (state.liveRun as { runId?: string } | null)?.runId;
  useEffect(() => {
    if (visible) observeProductTasks(state);
  }, [visible, state.status, state.connection, state.liveRun, state.items, state.inputs]);
  // Detail and items are separate reads. A committed run settlement may
  // arrive in the item snapshot before (or without) its SSE notification.
  // Runs with separate model messages project their canonical settlement as a
  // notice. That record is also evidence to refresh, unlike arbitrary notices.
  // Refresh the authority instead of leaving the composer stuck on Stop,
  // or guessing that an individual failed model call ended the whole run.
  const awaitingSettlement =
    !!liveRunId &&
    Object.values(state.items).some((item) => {
      const payload = item.payload as {
        runId?: string;
        lastEventType?: string;
        status?: string;
      } | null;
      return (
        (item.kind === 'agent_message' || item.kind === 'notice') &&
        payload?.runId === liveRunId &&
        (item.itemId === `run:${liveRunId}` ||
          (item.kind === 'agent_message' && payload.lastEventType === 'run.settled')) &&
        ['succeeded', 'failed', 'canceled', 'cancelled'].includes(payload.status ?? '')
      );
    });
  useEffect(() => {
    if (visible && sessionId && awaitingSettlement && state.connection !== 'revoked')
      void loadDetail();
  }, [visible, sessionId, awaitingSettlement, state.connection, loadDetail]);
  useEffect(() => {
    if (
      !visible ||
      !sessionId ||
      state.status !== 'ready' ||
      state.connection === 'revoked' ||
      remoteSession !== null ||
      (!awaitingExecution && !awaitingSettlement)
    )
      return;
    const timer = window.setInterval(() => void loadDetail(), 3000);
    return () => window.clearInterval(timer);
  }, [
    visible,
    sessionId,
    state.status,
    state.connection,
    awaitingExecution,
    awaitingSettlement,
    remoteSession,
    loadDetail
  ]);

  // Background tabs must release their HTTP stream slot. Reopening the tab
  // resumes from the last durable cursor; execution itself stays on the server.
  useEffect(() => {
    const changed = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);

  const [streamRetry, setStreamRetry] = useState(0);
  const revokedRef = useRef(false);
  revokedRef.current = state.connection === 'revoked';
  useEffect(() => {
    if (
      !visible ||
      !userId ||
      !sessionId ||
      streamScope !== `${accessEpoch.current}:${identity}:${sessionId}` ||
      state.connection === 'revoked'
    )
      return;
    const controller = new AbortController();
    let stopped = false;
    const epoch = accessEpoch.current;
    let attempt = 0;
    const current = () =>
      !stopped &&
      epoch === accessEpoch.current &&
      !controller.signal.aborted &&
      activeSession.current === sessionId &&
      activeIdentity.current === identity;
    const interrupted = () => {
      const view = stateRef.current;
      const reachable =
        !localTimeline && view.session && !view.error && view.connection !== 'offline';
      dispatch({ type: 'connection', value: reachable ? 'reconnecting' : 'offline' });
    };
    const run = async (): Promise<void> => {
      while (!stopped && !controller.signal.aborted) {
        if (attempt > 0) {
          await delay(Math.min(400 * attempt, 8000), controller.signal);
          if (!stopped && !controller.signal.aborted) void loadDetail();
        }
        if (stopped || controller.signal.aborted) return;
        try {
          await streamSessionEvents(
            sessionId,
            cursorRef.current,
            {
              onOpeningCursor: (cursor) => {
                if (!current() || !localTimeline || openingCursors.current.page === cursor) return;
                if (!initialSnapshotReady.current || loadingRef.current)
                  openingCursors.current.head = cursor;
                else void loadDetail();
              },
              onEnvelope: (envelope) => {
                if (!current()) return;
                if (envelope.kind === 'events') {
                  attempt = 0;
                  cursorRef.current = envelope.page.cursor;
                }
                if (!initialSnapshotReady.current) {
                  if (!initialEnvelopes.current.append(envelope)) reloadRequested.current = true;
                } else applyTailEnvelope(envelope);
              },
              onServerError: (code) => {
                if (!current()) return;
                if (code === 'SESSION_REVOKED' || code === 'session_not_found') {
                  stopped = true;
                  revokeAccess();
                  controller.abort();
                  return;
                }
                interrupted();
                if (code === 'STREAM_INVALID_FRAME') void loadDetail();
              }
            },
            controller.signal
          );
          if (stopped || controller.signal.aborted) return;
          attempt += 1;
          interrupted();
        } catch {
          if (stopped || controller.signal.aborted) return;
          attempt += 1;
          interrupted();
        }
      }
    };
    void run();
    return () => {
      stopped = true;
      controller.abort();
    };
  }, [
    visible,
    sessionId,
    userId,
    identity,
    streamScope,
    revokedRef.current,
    streamRetry,
    localTimeline,
    loadDetail,
    revokeAccess,
    applyTailEnvelope
  ]);

  // ---- Offline bridge --------------------------------------------------------------

  const reconnect = useCallback(async () => {
    if (!localTimeline) {
      // A suspended native request can outlive its network. Do not queue the
      // foreground read behind that request or let it replace the fresh snapshot.
      loadingRef.current?.controller.abort();
      loadingRef.current = null;
      reloadRequested.current = false;
    }
    setStreamRetry((value) => value + 1);
    await loadDetail();
  }, [loadDetail, localTimeline]);

  useEffect(() => {
    const goOffline = () => dispatch({ type: 'connection', value: 'offline' });
    const goOnline = () => {
      if (!accessRevoked.current) void reconnect();
    };
    const resume = () => {
      if (!localTimeline && document.visibilityState !== 'hidden') goOnline();
    };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) resume();
    };
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', restored);
    return () => {
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', restored);
    };
  }, [reconnect, localTimeline]);

  // ---- Submit (single owner) --------------------------------------------------------

  const submit = useCallback(
    async (input: SessionSubmitInput): Promise<SessionSubmitResult> => {
      if (sessionId && accessRevoked.current) return { ok: false, error: '会话访问权限已失效' };
      const text = input.text.trim();
      // Ordinary send always advances/queues; steering is an explicit gesture.
      // An annotation-only steer is a real input: marked targets carry
      // the instruction without user prose.
      const kind = input.kind ?? 'advance';
      if (!text && !(kind === 'steer' && (input.annotations?.length ?? 0) > 0))
        return { ok: false, error: '请输入内容后再发送。' };
      if (inflight.current) return { ok: false, error: '上一次发送仍在进行，请稍候。' };
      inflight.current = true;
      const actor = entryActor.current;
      const preview =
        sessionId &&
        !remoteSession &&
        kind === 'advance' &&
        !input.reviewedPlan &&
        !state.liveRun &&
        !hasPendingSessionInput(state) &&
        state.session?.id === sessionId &&
        !state.session.dispatchPaused
          ? { policyRevision: state.session.policyRevision, through: watermark.current ?? -1 }
          : undefined;
      const sending = { identity, actor, sessionId, text, preview };
      setPendingSend(sending);
      let receiptId: string | undefined;
      const projectId =
        !sessionId && !embeddedRef.current
          ? new URLSearchParams(location.search).get('project')
          : null;
      const scope = sessionId
        ? `session:${remoteSession ? remoteSessionKey(remoteSession) : sessionId}`
        : (embeddedRef.current?.scope ?? (projectId ? `project:${projectId}` : 'new'));
      const key = userId ? `${userId}:${scope}` : '';
      try {
        let targetSessionId = sessionId;
        if (!remoteSession && !sessionId && input.websiteResourceIds?.length) {
          const resourceIds = [...new Set(input.websiteResourceIds)];
          targetSessionId = (
            await sessionApi.createEmptySession({
              commandKey: 'plugin-website:' + resourceIds[0],
              title: interfaceCopy('新会话'),
              ...(projectId ? { projectId } : {})
            })
          ).sessionId;
          for (const resourceId of resourceIds) {
            if (actor !== entryActor.current || activeSession.current !== sessionId)
              throw Error(interfaceCopy('会话打开失败，请重试'));
            await interactionsApi.associateSession(resourceId, targetSessionId);
          }
          if (actor !== entryActor.current || activeSession.current !== sessionId)
            throw Error(interfaceCopy('会话打开失败，请重试'));
        }
        const liveRun = state.liveRun as { runId?: string } | null;
        const result = await sendSessionInput(key, {
          text,
          ...(input.reviewedPlan ? { reviewedPlan: input.reviewedPlan } : {}),
          // Steer content object rides only when annotations are attached;
          // display-only fields (targetName) never cross the wire — the
          // Session boundary strict-validates every annotation field.
          ...(kind === 'steer' && input.annotations?.length
            ? {
                content: {
                  text,
                  annotations: input.annotations.map((mark) => ({
                    resourceId: mark.resourceId,
                    targetRef: mark.targetRef,
                    observationId: mark.observationId,
                    revision: mark.revision,
                    ...(mark.transformRevision === undefined
                      ? {}
                      : { transformRevision: mark.transformRevision }),
                    ...(mark.note ? { note: mark.note } : {})
                  }))
                }
              }
            : {}),
          attachmentVersionIds: input.attachments.map((file) => file.fileId),
          ...(!remoteSession ? { plugins: input.plugins ?? [] } : {}),
          kind,
          ...(targetSessionId ? { sessionId: targetSessionId } : {}),
          ...(projectId && !targetSessionId ? { projectId } : {}),
          ...(input.modelId ? { modelId: input.modelId } : {}),
          ...(input.externalAgent ? { externalAgent: input.externalAgent } : {}),
          ...(input.externalProjectGrantId
            ? { externalProjectGrantId: input.externalProjectGrantId }
            : {}),
          ...(input.agentId ? { agentId: input.agentId } : {}),
          ...(input.agentId && input.agentInstallationId
            ? {
                agentInstallationId: input.agentInstallationId,
                ...(input.agentInstallationRevisionId
                  ? { agentInstallationRevisionId: input.agentInstallationRevisionId }
                  : {})
              }
            : {}),
          ...(input.agentDebug ? { agentDebug: input.agentDebug } : {}),
          ...(input.knowledgeBaseIds?.length ? { knowledgeBaseIds: input.knowledgeBaseIds } : {}),
          ...(input.skills?.length ? { skills: input.skills } : {}),
          ...(input.documentReferences?.length
            ? { documentReferences: input.documentReferences }
            : {}),
          ...(input.resourceReferences?.length
            ? { resourceReferences: input.resourceReferences }
            : {}),
          ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
          ...(input.executionOptions ? { executionOptions: input.executionOptions } : {}),
          ...(kind === 'steer'
            ? {
                targetRunId: input.targetRunId ?? liveRun?.runId,
                expectedControlRevision: state.session?.controlRevision
              }
            : {})
        });
        if (actor === entryActor.current && activeSession.current === sessionId)
          onAdmissionBlocked?.(false);
        if (sessionId && state.session?.externalAgent && actor === entryActor.current)
          refreshSessionGroups();
        if (!sessionId) {
          if (embeddedRef.current) {
            embeddedRef.current.onCreated(result.sessionId);
            return {
              ok: true,
              sessionId: result.sessionId,
              inputId: result.inputId,
              disposition: result.disposition
            };
          }
          seedSessionPreferences(
            userId,
            result.sessionId,
            {
              modelId: input.modelId ?? 'auto',
              parameterScope: input.parameterScope,
              knowledgeBaseIds: input.knowledgeBaseIds ?? [],
              plugins: input.plugins ?? [],
              executionOptions: input.executionOptions ?? {},
              runtimeMode: input.runtimeMode ?? null
            },
            input.skills ?? []
          );
          const query = new URLSearchParams(location.search);
          const workspaceContinuation = adoptSessionWorkspace(
            identity,
            location.search,
            result.sessionId
          );
          query.delete('project');
          query.delete('prompt');
          const returnTo = sessionReturnPath(location.state?.sessionReturnTo);
          if (
            result.disposition === 'scheduled' &&
            actor === entryActor.current &&
            !remoteSession
          ) {
            firstMessageHandoff = { actor, sessionId: result.sessionId, text };
            if (home) beginOpening?.(result.sessionId, text);
          }
          await navigate(
            `/session/${result.sessionId}${query.size ? '?' + query.toString() : ''}`,
            {
              replace: true,
              state: {
                workspaceContinuation,
                ...retainSessionOrigin(returnTo, location.state?.purpose)
              }
            }
          );
          return { ok: true, sessionId: result.sessionId, disposition: result.disposition };
        }
        // Same session: the tail delivers the facts; refresh the page so
        // queue/steer state stays exact even if the stream lags.
        if (preview && result.disposition === 'scheduled' && result.sessionId === sessionId)
          receiptId = result.inputId;
        if (!accessRevoked.current) void loadDetail();
        return {
          ok: true,
          sessionId: result.sessionId,
          inputId: result.inputId,
          disposition: result.disposition
        };
      } catch (error) {
        if (
          actor === entryActor.current &&
          activeSession.current === sessionId &&
          error instanceof ApiError &&
          apiProblemCode(error) === 'model_admission_refused'
        )
          onAdmissionBlocked?.(true);
        const message = presentSessionSubmissionError(error);
        return {
          ok: false,
          error: message,
          ...(error instanceof AcceptedSessionSubmissionError
            ? { recoverySessionId: error.sessionId }
            : {})
        };
      } finally {
        inflight.current = false;
        setPendingSend((current) => {
          if (current !== sending) return current;
          return receiptId ? { ...sending, inputId: receiptId } : undefined;
        });
      }
    },
    [
      sessionId,
      userId,
      identity,
      navigate,
      home,
      beginOpening,
      location.search,
      location.state,
      loadDetail,
      onAdmissionBlocked,
      state.liveRun,
      state.inputs,
      state.session
    ]
  );

  // ---- Control ---------------------------------------------------------------------

  const rememberControlConflict = useCallback(
    (error: unknown) => {
      if (!(error instanceof ApiError) || error.status !== 409) return;
      const problem = (
        error.body as { error?: { code?: unknown; controlRevision?: unknown } } | null
      )?.error;
      const revision = problem?.controlRevision;
      const control = controlRef.current;
      if (
        problem?.code !== 'control_revision_conflict' ||
        typeof revision !== 'number' ||
        !Number.isSafeInteger(revision) ||
        revision < 0 ||
        !control ||
        control.sessionId !== sessionId ||
        activeSession.current !== sessionId ||
        activeIdentity.current !== identity
      )
        return;
      const controlRevision = Math.max(control.controlRevision, revision);
      controlRef.current = { ...control, controlRevision };
      dispatch({ type: 'controlReceipt', sessionId: control.sessionId, controlRevision });
    },
    [sessionId, identity]
  );

  const stop = useCallback(
    async (scope: 'run' | 'session' = 'run') => {
      const control = controlRef.current;
      if (
        !sessionId ||
        control?.sessionId !== sessionId ||
        !control.canStop ||
        activeSession.current !== sessionId ||
        activeIdentity.current !== identity
      )
        return;
      setControlError(undefined);
      try {
        const result = await sessionControl(sessionId, {
          // Idempotency token for THIS gesture (not a business id): one token
          // records one durable decision on the server.
          controlToken: `stop-${scope}-${userId}-${sessionId}-${control.controlRevision}`,
          action: 'stop',
          scope,
          expectedControlRevision: control.controlRevision
        });
        if (activeSession.current !== sessionId || activeIdentity.current !== identity) return;
        if (result.controlRevision !== undefined) {
          controlRef.current = { ...control, controlRevision: result.controlRevision };
          dispatch({ type: 'controlReceipt', sessionId, controlRevision: result.controlRevision });
        }
        if (result.runId && ['stopping', 'stopped'].includes(result.outcome))
          productMeasurements.taskCancelAccepted(result.runId);
      } catch (error) {
        if (activeSession.current !== sessionId || activeIdentity.current !== identity) return;
        rememberControlConflict(error);
        setControlError(error instanceof Error ? error.message : '停止失败，请重试。');
      }
      if (!accessRevoked.current) void loadDetail();
    },
    [sessionId, userId, identity, loadDetail, rememberControlConflict]
  );

  const pause = useCallback(() => stop('session'), [stop]);
  const resume = useCallback(async () => {
    const control = controlRef.current;
    if (
      !sessionId ||
      !state.session ||
      accessRevoked.current ||
      control?.sessionId !== sessionId ||
      activeSession.current !== sessionId ||
      activeIdentity.current !== identity
    )
      return;
    setControlError(undefined);
    try {
      const result = await sessionControl(sessionId, {
        controlToken: `continue-${userId}-${sessionId}-${control.controlRevision}`,
        action: 'continue',
        expectedControlRevision: control.controlRevision
      });
      if (activeSession.current !== sessionId || activeIdentity.current !== identity) return;
      if (result.controlRevision !== undefined) {
        const latestControl =
          controlRef.current?.sessionId === sessionId ? controlRef.current : control;
        const controlRevision = Math.max(latestControl.controlRevision, result.controlRevision);
        controlRef.current = { ...latestControl, controlRevision };
        dispatch({ type: 'controlReceipt', sessionId, controlRevision });
      }
    } catch (error) {
      if (activeSession.current !== sessionId || activeIdentity.current !== identity) return;
      rememberControlConflict(error);
      setControlError(error instanceof Error ? error.message : '恢复失败，请重试。');
    }
    if (!accessRevoked.current) void loadDetail();
  }, [sessionId, userId, identity, state.session, loadDetail, rememberControlConflict]);

  const withdraw = useCallback(
    async (inputId: string) => {
      const control = controlRef.current;
      if (
        !sessionId ||
        control?.sessionId !== sessionId ||
        activeSession.current !== sessionId ||
        activeIdentity.current !== identity
      )
        return;
      try {
        const result = await sessionControl(sessionId, {
          controlToken: `withdraw-${userId}-${inputId}-${control.controlRevision}`,
          action: 'cancel_queued',
          expectedControlRevision: control.controlRevision,
          inputId
        });
        if (activeSession.current !== sessionId || activeIdentity.current !== identity) return;
        if (result.controlRevision !== undefined) {
          controlRef.current = { ...control, controlRevision: result.controlRevision };
          dispatch({ type: 'controlReceipt', sessionId, controlRevision: result.controlRevision });
        }
      } catch (error) {
        rememberControlConflict(error);
        if (!accessRevoked.current) void loadDetail();
        throw error;
      }
      if (!accessRevoked.current) void loadDetail();
    },
    [sessionId, userId, identity, loadDetail, rememberControlConflict]
  );

  const updateQueued = useCallback(
    async (
      inputId: string,
      action: 'edit_queued' | 'steer_queued' | 'send_queued' | 'reorder_queued',
      options: { text?: string; beforeInputId?: string | null } = {}
    ) => {
      const control = controlRef.current;
      if (
        !sessionId ||
        control?.sessionId !== sessionId ||
        accessRevoked.current ||
        activeSession.current !== sessionId ||
        activeIdentity.current !== identity
      )
        throw new Error(interfaceCopy('会话尚未就绪。'));
      const liveRun = state.liveRun as { runId?: string } | null;
      if (action === 'steer_queued' && !liveRun?.runId)
        throw new Error(interfaceCopy('当前任务已结束，消息将按队列顺序处理。'));
      try {
        const result = await sessionControl(sessionId, {
          controlToken: `${action}-${userId}-${inputId}-${control.controlRevision}`,
          action,
          expectedControlRevision: control.controlRevision,
          inputId,
          ...(options.text !== undefined ? { text: options.text } : {}),
          // Steer and send-now join or interrupt the running task; without one,
          // a sent-now message only moves to the head of a paused queue.
          ...((action === 'steer_queued' || action === 'send_queued') && liveRun?.runId
            ? { targetRunId: liveRun.runId }
            : {}),
          ...(action === 'reorder_queued' ? { beforeInputId: options.beforeInputId ?? null } : {})
        });
        if (activeSession.current !== sessionId || activeIdentity.current !== identity) return;
        if (result.controlRevision !== undefined) {
          controlRef.current = { ...control, controlRevision: result.controlRevision };
          dispatch({ type: 'controlReceipt', sessionId, controlRevision: result.controlRevision });
        }
      } catch (error) {
        rememberControlConflict(error);
        throw error;
      } finally {
        if (
          activeSession.current === sessionId &&
          activeIdentity.current === identity &&
          !accessRevoked.current
        )
          void loadDetail();
      }
    },
    [sessionId, userId, identity, state.liveRun, loadDetail, rememberControlConflict]
  );
  const editQueued = useCallback(
    (inputId: string, text: string) => updateQueued(inputId, 'edit_queued', { text }),
    [updateQueued]
  );
  const steerQueued = useCallback(
    (inputId: string) => updateQueued(inputId, 'steer_queued'),
    [updateQueued]
  );
  const sendQueued = useCallback(
    (inputId: string) => updateQueued(inputId, 'send_queued'),
    [updateQueued]
  );
  const reorderQueued = useCallback(
    (inputId: string, beforeInputId: string | null) =>
      updateQueued(inputId, 'reorder_queued', { beforeInputId }),
    [updateQueued]
  );

  const rename = useCallback(
    async (title: string) => {
      if (!sessionId || !state.session) return;
      try {
        await renameSession(sessionId, { expectedRevision: state.session.revision, title });
      } finally {
        // Refresh conflicts too, but let the editor retain and report its
        // unsaved draft instead of treating a rejected rename as success.
        void loadDetail();
      }
    },
    [sessionId, userId, state.session, loadDetail]
  );

  const archive = useCallback(async () => {
    if (!sessionId || !state.session) return;
    await archiveSession(sessionId, state.session.revision);
  }, [sessionId, state.session]);

  return useMemo(
    () => ({
      state,
      loadDenied,
      submit,
      submitting,
      pendingFirstMessage,
      acceptedFirstMessage,
      outgoingMessage,
      controlError,
      stop,
      pause,
      resume,
      withdraw,
      editQueued,
      steerQueued,
      sendQueued,
      reorderQueued,
      rename,
      archive,
      loadOlder,
      hasOlder,
      loadingOlder,
      olderHistoryFailed,
      inheritedMessages:
        state.connection === 'revoked' || state.needsResync
          ? EMPTY_INHERITED_MESSAGES
          : inheritedMessages,
      showForkOrigin,
      reconnect,
      refresh: loadDetail
    }),
    [
      state,
      loadDenied,
      submit,
      submitting,
      pendingFirstMessage,
      acceptedFirstMessage,
      outgoingMessage,
      controlError,
      stop,
      pause,
      resume,
      withdraw,
      editQueued,
      steerQueued,
      sendQueued,
      reorderQueued,
      rename,
      archive,
      reconnect,
      loadDetail,
      loadOlder,
      hasOlder,
      loadingOlder,
      olderHistoryFailed,
      inheritedMessages,
      showForkOrigin
    ]
  );
}
