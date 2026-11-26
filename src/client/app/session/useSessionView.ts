import { authSubjectId } from '@keeco/shared/auth/subject';
/**
 * 统一 Session — view hook: authoritative load, SSE envelope tail, one-shot
 * submit, control (US10).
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

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from '@keeco/shared/auth';
import { ApiError } from '@keeco/shared/api';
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
  SessionPluginSelection,
  SessionStreamEnvelope,
  SessionTargetAnnotationMark
} from './types';
import { seedSessionPreferences } from './sessionDraft';
import { sessionReturnPath } from './sessionReturnPath';
import { adoptSessionWorkspace } from '../workspace/workspaceScopeTransfer';
import { observeProductTasks } from './productTaskObservations';
import { productMeasurements } from '@keeco/shared/telemetry/product';

const TIMELINE_PAGE_SIZE = 40;
const EMPTY_INHERITED_MESSAGES: SessionForkOriginView['messages'] = [];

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
  externalAgent?: import('@keeco/contracts').ExternalAgentSelection;
  externalProjectGrantId?: string;
  agentId?: string;
  agentInstallationId?: string;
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
  /** User gesture only: one durable send through the admission draft. */
  submit: (input: SessionSubmitInput) => Promise<SessionSubmitResult>;
  submitting: boolean;
  pendingFirstMessage?: string | undefined;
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
  loadOlder: () => Promise<void>;
  hasOlder: boolean;
  loadingOlder: boolean;
  inheritedMessages: SessionForkOriginView['messages'];
  showForkOrigin: boolean;
}

export function useSessionView(
  sessionId: string | null,
  embedded?: { scope: string; onCreated: (id: string) => void },
  entry?: {
    /** User gesture only. The host may resolve a server-owned existing conversation. */
    resolveTarget(input: SessionSubmitInput): Promise<string | undefined>;
  }
): UseSessionViewResult {
  const sessionApi = useSessionApi();
  const { sendSessionInput } = useSessionSubmission();
  const remoteSession = useRemoteSession();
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
  const entryRef = useRef(entry);
  entryRef.current = entry;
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
  const [pendingSend, setPendingSend] = useState<{
    identity: string;
    sessionId: string | null;
    text: string;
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
  const submitting =
    !!pendingSend && pendingSend.identity === identity && pendingSend.sessionId === sessionId;
  const pendingFirstMessage = submitting && !sessionId ? pendingSend.text : undefined;
  const activeIdentity = useRef(identity);
  activeIdentity.current = identity;

  const stateRef = useRef(state);
  stateRef.current = state;
  const watermark = useRef<number | undefined>(undefined);
  const oldest = useRef<number | undefined>(undefined);
  const loadedPolicy = useRef<number | undefined>(undefined);
  const initialSnapshotReady = useRef(false);
  const initialEnvelopes = useRef<SessionStreamEnvelope[]>([]);
  const [inheritedMessages, setInheritedMessages] = useState<SessionForkOriginView['messages']>([]);
  const [showForkOrigin, setShowForkOrigin] = useState(false);
  const nativeHasOlder = useRef(false);
  const originBefore = useRef(0);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderLoad = useRef<AbortController | null>(null);
  const itemsLoad = useRef<AbortController | null>(null);
  /** Bumped by every tail page that names an item; a delta read started
   * before the bump may predate the fold and has to read again. */
  const itemEvents = useRef(0);
  const sessionFactEvents = useRef(0);
  const accessEpoch = useRef(0);
  const accessRevoked = useRef(false);
  const controlRef = useRef(state.control);
  controlRef.current = state.control;

  const revokeAccess = useCallback(() => {
    accessEpoch.current += 1;
    accessRevoked.current = true;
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
    initialEnvelopes.current = [];
    nativeHasOlder.current = false;
    originBefore.current = 0;
    setInheritedMessages([]);
    setShowForkOrigin(false);
    setHasOlder(false);
    setLoadingOlder(false);
    setStreamScope(undefined);
    dispatch({ type: 'connection', value: 'revoked' });
  }, []);

  const applyTailEnvelope = useCallback((envelope: SessionStreamEnvelope) => {
    if (
      envelope.kind === 'events' &&
      envelope.page.events.some((event) => isSessionFactEvent(event.type))
    )
      sessionFactEvents.current += 1;
    if (envelope.kind === 'events' && envelope.page.events.some((event) => event.itemId))
      itemEvents.current += 1;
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
    loadingRef.current = load;
    const current = () =>
      !controller.signal.aborted &&
      accessEpoch.current === epoch &&
      activeSession.current === sessionId &&
      activeIdentity.current === identity &&
      loadingRef.current === load;
    dispatch({ type: 'loadStarted' });
    try {
      const factsAtStart = sessionFactEvents.current;
      const detail = await getSessionDetail(sessionId, controller.signal);
      if (!current()) return;
      // An explicit refresh may restore access after a previous refusal closed the stream.
      setStreamScope(`${identity}:${sessionId}`);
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
        olderLoad.current?.abort();
        olderLoad.current = null;
        setLoadingOlder(false);
        setInheritedMessages([]);
      }
      const items: import('./types').SessionItemView[] = [];
      let conversationEvents: import('@keeco/contracts').SessionConversationEvent[] | undefined;
      let after = watermark.current;
      let nextWatermark = after;
      let snapshotCursor: string | undefined;
      for (;;) {
        const page = await getSessionItems(sessionId, {
          conversation: true,
          limit: replace ? TIMELINE_PAGE_SIZE : 200,
          ...(replace ? { before: Number.MAX_SAFE_INTEGER } : { after }),
          signal: controller.signal
        });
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
      const previous = stateRef.current;
      const merged = replace
        ? items
        : Object.values({
            ...previous.items,
            ...Object.fromEntries(items.map((item) => [item.itemId, item]))
          });
      watermark.current = nextWatermark;
      loadedPolicy.current = detail.session.policyRevision;
      loadRetryAttempt.current = 0;
      // Live envelopes may arrive during a read. Keep their cursor and
      // request another delta instead of replacing their newer evidence.
      if (replace && !initialEnvelopes.current.some((entry) => entry.kind === 'events'))
        cursorRef.current = snapshotCursor;
      accessRevoked.current = false;
      dispatch({
        type: 'detailLoaded',
        detail,
        items: merged,
        conversationEvents,
        accessRestored: true
      });
      // An event received while detail/items were being read invalidates
      // that in-flight snapshot even if its reported head is already equal.
      if (sessionFactEvents.current !== factsAtStart) reloadRequested.current = true;
      initialSnapshotReady.current = true;
      const buffered = initialEnvelopes.current;
      initialEnvelopes.current = [];
      for (const envelope of buffered) applyTailEnvelope(envelope);
    } catch (error) {
      if (!current()) return;
      const message = error instanceof ApiError ? error.message : '会话加载失败，请稍后重试';
      dispatch({ type: 'loadFailed', message });
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
        revokeAccess();
      }
      // Retry reads after a transient outage, without replaying submissions
      // or treating a permission/not-found response as a connection failure.
      if (
        (error instanceof ApiError &&
          (error.status === 0 ||
            error.status === 408 ||
            error.status === 429 ||
            error.status >= 500)) ||
        error instanceof TypeError
      ) {
        const waitMs = Math.min(1000 * 2 ** Math.min(loadRetryAttempt.current++, 4), 15000);
        loadRetryTimer.current = window.setTimeout(() => {
          if (activeSession.current === sessionId && activeIdentity.current === identity)
            void loadDetail();
        }, waitMs);
      }
    } finally {
      if (loadingRef.current === load) {
        loadingRef.current = null;
        if (reloadRequested.current && !controller.signal.aborted) {
          reloadRequested.current = false;
          void loadDetail();
        }
      }
    }
  }, [sessionId, userId, identity, applyTailEnvelope, revokeAccess]);

  useEffect(() => {
    accessEpoch.current += 1;
    accessRevoked.current = false;
    controlRef.current = null;
    window.clearTimeout(loadRetryTimer.current);
    loadRetryTimer.current = undefined;
    loadRetryAttempt.current = 0;
    loadingRef.current?.controller.abort();
    loadingRef.current = null;
    cursorRef.current = undefined;
    watermark.current = undefined;
    oldest.current = undefined;
    loadedPolicy.current = undefined;
    initialSnapshotReady.current = false;
    initialEnvelopes.current = [];
    // Subscribe alongside the initial read. Authorized frames stay buffered until
    // the snapshot is ready, including the first (non-replayable) text fragment.
    setStreamScope(sessionId ? `${identity}:${sessionId}` : undefined);
    olderLoad.current?.abort();
    olderLoad.current = null;
    itemsLoad.current?.abort();
    itemsLoad.current = null;
    setInheritedMessages([]);
    setShowForkOrigin(false);
    nativeHasOlder.current = false;
    originBefore.current = 0;
    setHasOlder(false);
    setLoadingOlder(false);
    setControlError(undefined);
    dispatch({ type: 'reset' });
    if (sessionId) void loadDetail();
    return () => {
      window.clearTimeout(loadRetryTimer.current);
      loadRetryTimer.current = undefined;
      loadingRef.current?.controller.abort();
      loadingRef.current = null;
    };
  }, [identity, sessionId, loadDetail]);

  // Item changes during a run are frequent. They only need the item delta
  // past the loaded watermark, not the session detail and input pages.
  const loadItems = useCallback(async () => {
    if (!sessionId || watermark.current === undefined) return;
    if (loadingRef.current) {
      reloadRequested.current = true;
      return;
    }
    if (itemsLoad.current) return;
    const controller = new AbortController();
    itemsLoad.current = controller;
    const ticket = itemEvents.current;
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
      again = itemEvents.current !== ticket;
    } catch (error) {
      if (current()) {
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) revokeAccess();
        else void loadDetail();
      }
    } finally {
      if (itemsLoad.current === controller) itemsLoad.current = null;
    }
    if (again) void loadItems();
  }, [sessionId, identity, loadDetail, revokeAccess]);

  // Resync watcher: resync notices and policy changes refetch the
  // authoritative view; items-behind reads the item delta — never guessed state.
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
  }, [state.needsResync, state.itemsBehind, state.status, sessionId, loadDetail, loadItems]);

  const loadOlder = useCallback(async () => {
    if (!sessionId || olderLoad.current || !hasOlder) return;
    const controller = new AbortController();
    olderLoad.current = controller;
    setLoadingOlder(true);
    const before = oldest.current;
    const policy = loadedPolicy.current;
    try {
      const page = nativeHasOlder.current
        ? await getSessionItems(sessionId, {
            conversation: true,
            before,
            limit: TIMELINE_PAGE_SIZE,
            signal: controller.signal
          })
        : { items: [], before, hasMore: false, policyRevision: policy };
      const remaining = TIMELINE_PAGE_SIZE - page.items.length;
      const inherited =
        !page.hasMore && remaining > 0 && originBefore.current > 0
          ? await getSessionForkOrigin(sessionId, {
              before: originBefore.current,
              limit: remaining,
              signal: controller.signal
            })
          : undefined;
      if (
        controller.signal.aborted ||
        activeSession.current !== sessionId ||
        activeIdentity.current !== identity
      )
        return;
      if (
        policy !== loadedPolicy.current ||
        (page.policyRevision !== undefined && page.policyRevision !== policy) ||
        (inherited !== undefined && inherited.policyRevision !== policy)
      ) {
        await loadDetail();
        return;
      }
      oldest.current = page.before;
      nativeHasOlder.current = page.hasMore === true;
      if (inherited) {
        originBefore.current = inherited.before;
        setInheritedMessages((previous) => [...inherited.messages, ...previous]);
      }
      setShowForkOrigin(!page.hasMore);
      setHasOlder(nativeHasOlder.current || originBefore.current > 0);
      setControlError(undefined);
      dispatch({
        type: 'olderItemsLoaded',
        items: page.items,
        conversationEvents: 'conversationEvents' in page ? page.conversationEvents : undefined
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) revokeAccess();
        else setControlError('旧消息加载失败，请重试。');
      }
    } finally {
      if (olderLoad.current === controller) {
        olderLoad.current = null;
        setLoadingOlder(false);
      }
    }
  }, [sessionId, identity, hasOlder, loadDetail, revokeAccess]);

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
      streamScope !== `${identity}:${sessionId}` ||
      state.connection === 'revoked'
    )
      return;
    const controller = new AbortController();
    let stopped = false;
    const epoch = accessEpoch.current;
    let attempt = 0;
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
              onEnvelope: (envelope) => {
                if (
                  stopped ||
                  epoch !== accessEpoch.current ||
                  controller.signal.aborted ||
                  activeSession.current !== sessionId ||
                  activeIdentity.current !== identity
                )
                  return;
                if (envelope.kind === 'events') cursorRef.current = envelope.page.cursor;
                if (!initialSnapshotReady.current) {
                  // Bound provisional memory. Durable history can be re-read;
                  // a dropped preview remains visibly incomplete, never guessed.
                  if (initialEnvelopes.current.length >= 512) {
                    initialEnvelopes.current.shift();
                    reloadRequested.current = true;
                  }
                  initialEnvelopes.current.push(envelope);
                } else applyTailEnvelope(envelope);
              },
              onServerError: (code) => {
                if (
                  stopped ||
                  epoch !== accessEpoch.current ||
                  activeSession.current !== sessionId ||
                  activeIdentity.current !== identity
                )
                  return;
                if (code === 'SESSION_REVOKED' || code === 'session_not_found') {
                  stopped = true;
                  revokeAccess();
                  controller.abort();
                  return;
                }
                dispatch({ type: 'connection', value: 'offline' });
                if (code === 'STREAM_INVALID_FRAME') void loadDetail();
              }
            },
            controller.signal
          );
          if (stopped || controller.signal.aborted) return;
          attempt += 1;
          dispatch({ type: 'connection', value: 'offline' });
        } catch {
          if (stopped || controller.signal.aborted) return;
          attempt += 1;
          dispatch({ type: 'connection', value: 'offline' });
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
    loadDetail,
    revokeAccess,
    applyTailEnvelope
  ]);

  // ---- Offline bridge --------------------------------------------------------------

  useEffect(() => {
    const goOffline = () => dispatch({ type: 'connection', value: 'offline' });
    const goOnline = () => {
      setStreamRetry((value) => value + 1);
      void loadDetail();
    };
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);
    return () => {
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
    };
  }, [loadDetail]);

  // ---- Submit (single owner) --------------------------------------------------------

  const submit = useCallback(
    async (input: SessionSubmitInput): Promise<SessionSubmitResult> => {
      if (sessionId && accessRevoked.current) return { ok: false, error: '会话访问权限已失效' };
      const text = input.text.trim();
      // Ordinary send always advances/queues; steering is an explicit gesture.
      // An annotation-only steer is a real input (§12.3): marked targets carry
      // the instruction without user prose.
      const kind = input.kind ?? 'advance';
      if (!text && !(kind === 'steer' && (input.annotations?.length ?? 0) > 0))
        return { ok: false, error: '请输入内容后再发送。' };
      if (inflight.current) return { ok: false, error: '上一次发送仍在进行，请稍候。' };
      inflight.current = true;
      setPendingSend({ identity, sessionId, text });
      const projectId =
        !sessionId && !embeddedRef.current
          ? new URLSearchParams(location.search).get('project')
          : null;
      const scope = sessionId
        ? `session:${remoteSession ? remoteSessionKey(remoteSession) : sessionId}`
        : (embeddedRef.current?.scope ?? (projectId ? `project:${projectId}` : 'new'));
      const key = userId ? `${userId}:${scope}` : '';
      try {
        const actor = entryActor.current;
        const resolvedTarget =
          !sessionId && !projectId ? await entryRef.current?.resolveTarget(input) : undefined;
        // Identity may change while the owner resolves the singleton. Never send
        // a previous account's draft using the next account's authenticated cookie.
        if (actor !== entryActor.current)
          return { ok: false, error: '账号已变化，内容尚未发送，请重新确认。' };
        let targetSessionId = sessionId ?? resolvedTarget;
        if (!remoteSession && !sessionId && input.websiteResourceIds?.length) {
          const resourceIds = [...new Set(input.websiteResourceIds)];
          targetSessionId ??= (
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
            ? { agentInstallationId: input.agentInstallationId }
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
        if (sessionId && state.session?.externalAgent && actor === entryActor.current)
          window.dispatchEvent(new Event('keeco-projects-changed'));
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
          if (!resolvedTarget)
            seedSessionPreferences(
              userId,
              result.sessionId,
              {
                modelId: input.modelId ?? 'auto',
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
          await navigate(
            `/session/${result.sessionId}${query.size ? '?' + query.toString() : ''}`,
            {
              replace: true,
              state: {
                workspaceContinuation,
                ...(returnTo && location.state?.purpose === 'automation'
                  ? { sessionReturnTo: returnTo, purpose: 'automation' }
                  : {})
              }
            }
          );
          return { ok: true, sessionId: result.sessionId, disposition: result.disposition };
        }
        // Same session: the tail delivers the facts; refresh the page so
        // queue/steer state stays exact even if the stream lags.
        void loadDetail();
        return {
          ok: true,
          sessionId: result.sessionId,
          inputId: result.inputId,
          disposition: result.disposition
        };
      } catch (error) {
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
        setPendingSend(undefined);
      }
    },
    [
      sessionId,
      userId,
      identity,
      navigate,
      location.search,
      location.state,
      loadDetail,
      state.liveRun,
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
    if (!sessionId || !state.session || accessRevoked.current) return;
    setControlError(undefined);
    try {
      await sessionControl(sessionId, {
        controlToken: `continue-${userId}-${sessionId}-${state.session.controlRevision}`,
        action: 'continue',
        expectedControlRevision: state.session.controlRevision
      });
    } catch (error) {
      setControlError(error instanceof Error ? error.message : '恢复失败，请重试。');
    }
    void loadDetail();
  }, [sessionId, userId, state.session, loadDetail]);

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

  const reconnect = useCallback(async () => {
    setStreamRetry((value) => value + 1);
    await loadDetail();
  }, [loadDetail]);

  return useMemo(
    () => ({
      state,
      submit,
      submitting,
      pendingFirstMessage,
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
      submit,
      submitting,
      pendingFirstMessage,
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
      inheritedMessages,
      showForkOrigin
    ]
  );
}
