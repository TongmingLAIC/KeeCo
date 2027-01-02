import { sessionSseParser } from './sessionSse';

import { snapshotViewerFor } from '../plugins/filePreviews';

/**
 * 统一 Session — typed client for the unified session API.
 *
 * One neutral surface: /api/v1/session-drafts → /api/v1/session-inputs →
 * /api/v1/sessions/:id (+ items, events, controls, surfaces). Authenticated by
 * the HttpOnly session cookie (credentials:'include' via the shared client).
 * Submission credentials are always server-issued; the browser never
 * generates a business id. Cursors are opaque strings passed back verbatim.
 */

import type {
  SessionDocumentReference,
  SessionRecoveryRequest,
  SessionExecutionOptions,
  SessionResourceLink
} from '@keeco/contracts';

import {
  ApiError,
  apiCommand,
  apiErrorFromResponse,
  apiGet,
  apiRequest,
  apiResponse
} from '@keeco/shared/api';
import { withRequestDeadline } from '@keeco/shared/api/requestDeadline';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

import type {
  CreateSessionDraftResponse,
  SessionControlResult,
  SessionDetail,
  SessionEventsPageView,
  SessionForkOriginView,
  SessionItemView,
  SessionMembersView,
  SessionPluginSelection,
  SessionStreamEnvelope,
  SessionSubmissionAccepted,
  SessionSubmissionStatus,
  SessionSummary,
  SessionGoalView
} from './types';

export interface RunApprovalModeView {
  mode: NonNullable<SessionExecutionOptions['approvalMode']>;
  revision: number;
}

export interface PendingOperation {
  operationId: string;
  runId: string;
  tool: string;
  inputDigest: string;
  dispatchedAt: string;
  reviewAt: string;
  state: 'unknown' | 'in-flight';
}

export interface PendingOperationDecision {
  operationId: string;
  decision: 'applied' | 'not-applied' | 'release';
  evidence: string;
  acknowledgeRisk?: boolean;
}

export interface OperationReviews {
  operations: PendingOperation[];
  reviewed: { runId: string; callId: string; state: 'applied' | 'not-applied' | 'released' }[];
}

export interface SessionBranchView {
  sessionId: string;
  title: string;
  lifecycle: string;
  throughSeq: number;
  updatedAt: string;
}

export interface SessionResourceDescription {
  digest: string;
  contentLength: number;
  name?: string;
  mediaType?: string;
  documentId?: string;
  documentVersion?: number;
}

export interface CreateSessionGoalRequest {
  acceptance?: import('@keeco/contracts').SessionGoalAcceptance;
  calendarWatch?: import('@keeco/contracts').SessionGoalCalendarWatch;
  execution?: import('@keeco/contracts').SessionGoalExecution;
  sourceInput?: import('@keeco/contracts').SessionGoalSource;
  creationToken: string;
  draftId?: string;
  objective: string;
  nextWake?: string;
  /** Omitted for a natural goal, which ends when the objective is achieved. */
  quota?: {
    maxWakes: number;
    maxElapsedMs?: number;
    maxTokens?: number;
    modelSpend?: import('@keeco/contracts').RunBudget['modelSpend'];
  };
  continuationPolicy?: { intervalMs: number; maxWakes?: number };
}

/** steer content 里的目标标注（wire 形状，与 contracts strict 校验对齐）。 */
export interface SessionSteerAnnotation {
  resourceId: string;
  targetRef: string;
  observationId: string;
  revision: number;
  transformRevision?: number;
  note?: string;
}

export interface SessionSubmitInputRequest {
  budget?: import('@keeco/contracts').SessionModelBudget;
  discussionPolicyRevision?: number;
  discussionReference?: import('@keeco/contracts').SessionDiscussionReference;
  retryRunId?: string;
  reviewedPlan?: import('@keeco/contracts').SessionPlanReference;
  submissionToken: string;
  sessionId?: string;
  projectId?: string;
  kind: 'advance' | 'steer' | 'queue' | 'context';
  targetRunId?: string;
  expectedControlRevision?: number;
  text: string;
  /**
   * 补充内容对象（§12.3）：text 可为空仅当 annotations 非空——服务端在
   * Session 边界终审（steer_content_invalid）。普通发送不带此字段。
   */
  content?: { text?: string; annotations?: SessionSteerAnnotation[] };
  /**
   * 省略表示“本轮没有显式选择”：宿主默认的会话插件与连接工具仍然生效。
   * 显式的空数组在 `queue` 轮次表示本轮不接纳任何插件：不附加宿主默认值、
   * 不启用按需发现上下文，也不复用目标 Run 的会话插件工具（智能体、调试与
   * 工作流绑定保留其已封装的绑定）。
   *
   * 主输入框在运行中、取消中或待启动状态下选择排队时发送 `kind: 'queue'` 并带上本轮的
   * 实际选择；桌面本地会话总把选择序列化为数组，远端会话省略 `plugins` 字段。
   */
  plugins?: SessionPluginSelection[];
  connectors?: import('@keeco/contracts').SessionConnectorSelection[];
  modelId?: string;
  agentId?: string;
  agentInstallationId?: string;
  agentInstallationRevisionId?: string;
  externalAgent?: import('@keeco/contracts').ExternalAgentSelection;
  externalProjectGrantId?: string;
  agentDebug?: import('@keeco/contracts').AgentSessionDebugReference;
  /** G1 multi-agent selection: each entry becomes one delegation child of
   *  this input's mainline run; per-agent execution options ride the child.
   *  Mutually exclusive with agentId (a single selection is the mainline). */
  agents?: {
    agentId: string;
    installationId?: string;
    executionOptions?: SessionExecutionOptions;
  }[];
  knowledgeBaseIds?: string[];
  /** Server-verified skill pins for this turn; continuation inputs may only subset them. */
  skills?: import('./sessionDraft').SessionSkillSelection[];
  documentReferences?: SessionDocumentReference[];
  resourceReferences?: { resourceId: string; versionRef: string }[];
  runtimeMode?: { id: string; revision: string };
  executionOptions?: SessionExecutionOptions;
  attachmentVersionIds?: string[];
}

/**
 * Answer a durable question. The server binds the answer to the
 * question row and mints the follow-up input through the SAME admission —
 * the client never submits a second, unbound input for an answer.
 */
export { answerSessionQuestions, answerSessionQuestion, decideRunApproval } from '../genui/api';

// Compatibility exports; GenUI owns the client interaction transport.
export { getSurface, actOnSurface } from '../genui/api';

// ---- SSE --------------------------------------------------------------------------

export interface SessionStreamHandlers {
  onOpen?: () => void;
  onEnvelope: (envelope: SessionStreamEnvelope) => void;
  onOpeningCursor?: (cursor: string) => void;
  onServerError?: (code: string) => void;
}

export interface SessionApiTransport {
  apiGet: typeof apiGet;
  apiCommand: typeof apiCommand;
  apiRequest: typeof apiRequest;
  apiResponse: typeof apiResponse;
}
const localTransport: SessionApiTransport = { apiGet, apiCommand, apiRequest, apiResponse };

export function decodeSessionResourceText(bytes: Uint8Array<ArrayBuffer>): string {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : 'utf-8';
  return new TextDecoder(encoding, { fatal: true }).decode(bytes);
}

export const CONNECTION_REQUESTS_CLOCK_ANCHORS = new WeakMap<
  object,
  { baseNowMs: number; perfAtMs: number }
>();

/** Bind a complete view to one authority; never change a global API destination. */
export function createSessionApi(transport: SessionApiTransport = localTransport) {
  const { apiGet, apiCommand, apiRequest, apiResponse } = transport;

  const BASE = '/api/v1';

  const pendingPath = (sessionId: string) =>
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/pending-operations`;

  function listPendingOperations(sessionId: string, signal?: AbortSignal) {
    return apiGet<OperationReviews>(pendingPath(sessionId), { signal });
  }

  function resolvePendingOperation(sessionId: string, input: PendingOperationDecision) {
    return apiCommand<{ resolved: true }>(pendingPath(sessionId) + '/resolve', input);
  }

  async function getSessionContextStatistics(sessionId: string, signal?: AbortSignal) {
    return apiGet<import('@keeco/contracts').SessionContextStatistics>(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/context-statistics`,
      { signal }
    );
  }

  async function getSessionConnectionRequests(sessionId: string, signal?: AbortSignal) {
    const path = `${BASE}/sessions/${encodeURIComponent(sessionId)}/connection-requests`;
    if (apiGet !== localTransport.apiGet) {
      return apiGet<{
        interactions: import('@keeco/contracts').ConnectionInteractionView[];
        serverNow?: string;
      }>(path, { signal });
    }
    try {
      return await withRequestDeadline(signal, 30000, async (deadlineSignal) => {
        const res = await apiResponse(path, {
          method: 'GET',
          recoverRead: true,
          signal: deadlineSignal
        });
        const headerPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const headerWallMs = Date.now();
        if (!res.ok) throw await apiErrorFromResponse(res);
        const text = await res.text();
        const body = text
          ? (JSON.parse(text) as {
              interactions: import('@keeco/contracts').ConnectionInteractionView[];
              serverNow?: string;
            })
          : { interactions: [] };
        const serverNow =
          res.headers.get('x-keeco-server-now') ?? res.headers.get('date') ?? undefined;
        const result = serverNow && body.serverNow === undefined ? { ...body, serverNow } : body;
        const parsedServerNow =
          typeof result.serverNow === 'string' ? Date.parse(result.serverNow) : NaN;
        CONNECTION_REQUESTS_CLOCK_ANCHORS.set(result, {
          baseNowMs: Number.isFinite(parsedServerNow) ? parsedServerNow : headerWallMs,
          perfAtMs: headerPerfMs
        });
        return result;
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new ApiError(408, interfaceCopy('读取超时，请重试'), { code: 'request_timeout' });
      }
      throw error;
    }
  }
  function respondConnectionRequest(
    runId: string,
    requestId: string,
    decision: import('@keeco/contracts').ConnectionInteractionDecision
  ) {
    return apiCommand<import('@keeco/contracts').ConnectionInteractionAnswerResult>(
      `${BASE}/genui/runs/${encodeURIComponent(runId)}/connection-requests/${encodeURIComponent(requestId)}`,
      decision
    );
  }

  function getRunApprovalMode(runId: string): Promise<RunApprovalModeView> {
    return apiGet(`${BASE}/runs/${encodeURIComponent(runId)}/approval-mode`);
  }

  function changeRunApprovalMode(
    runId: string,
    mode: RunApprovalModeView['mode'],
    expectedRevision: number
  ): Promise<RunApprovalModeView> {
    return apiCommand(`${BASE}/runs/${encodeURIComponent(runId)}/approval-mode`, {
      mode,
      expectedRevision
    });
  }

  function changeRunRetryModel(
    runId: string,
    input: { sessionId: string; attemptId: string; modelId: string }
  ): Promise<{ modelId: string }> {
    return apiCommand(`${BASE}/runs/${encodeURIComponent(runId)}/retry-model`, input);
  }

  const replyFeedbackPath = (sessionId: string, itemId: string) =>
    `${BASE}/sessions/${encodeURIComponent(sessionId)}/items/${encodeURIComponent(itemId)}/feedback`;

  function getReplyFeedback(
    sessionId: string,
    itemId: string
  ): Promise<{ feedback: import('@keeco/contracts').ReplyFeedbackView | null }> {
    return apiGet(replyFeedbackPath(sessionId, itemId));
  }

  function saveReplyFeedback(
    sessionId: string,
    itemId: string,
    input: import('@keeco/contracts').ReplyFeedbackInput
  ): Promise<{ feedback: import('@keeco/contracts').ReplyFeedbackView }> {
    return apiCommand(replyFeedbackPath(sessionId, itemId), input);
  }

  /** A fork starts at an explicit boundary, or at one turn whose boundary the server derives. */
  function forkSession(
    sessionId: string,
    input: {
      creationToken: string;
      title?: string;
      throughSeq?: number;
      contextRef?: string;
      fromTurn?: { inputSeq: number; placement: 'after' | 'before' };
    }
  ): Promise<{ forkSessionId: string }> {
    return apiCommand(`${BASE}/sessions/${encodeURIComponent(sessionId)}/fork`, input);
  }

  function getSessionForkOrigin(
    sessionId: string,
    options: { before?: number; limit?: number; signal?: AbortSignal } = {}
  ): Promise<SessionForkOriginView> {
    return apiGet<SessionForkOriginView>(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/fork-origin`,
      {
        signal: options.signal,
        query: {
          ...(options.before === undefined ? {} : { before: String(options.before) }),
          ...(options.limit === undefined ? {} : { limit: String(options.limit) })
        }
      }
    );
  }

  function listSessionSnapshots(
    sessionId: string
  ): Promise<{ snapshots: { reference: string; throughSeq: number; sectionCount: number }[] }> {
    return apiGet(`${BASE}/sessions/${encodeURIComponent(sessionId)}/context-snapshots`);
  }

  /** Branch lineage of this session — the adoption surface's offer list. */
  function listSessionBranches(sessionId: string): Promise<{ branches: SessionBranchView[] }> {
    return apiGet<{ branches: SessionBranchView[] }>(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/branches`
    );
  }

  /**
   * Record the adoption decision on the SOURCE session. Idempotent
   * server-side by event id; `note` is the only caller content, and no branch
   * rows are copied — the decision is one timeline fact.
   */
  function adoptSessionBranch(
    sessionId: string,
    forkSessionId: string,
    note?: string
  ): Promise<{ outcome: 'adopted'; forkSessionId: string }> {
    return apiCommand(`${BASE}/sessions/${encodeURIComponent(sessionId)}/branch-adoption`, {
      forkSessionId,
      ...(note !== undefined ? { note } : {})
    });
  }

  async function readSessionResourceSnapshot(
    sessionId: string,
    resourceId: string,
    versionRef: string,
    kind: string,
    operation: string,
    target?: Record<string, unknown>,
    signal?: AbortSignal
  ) {
    const viewer = snapshotViewerFor(kind);
    if (!viewer) throw new Error('unsupported_snapshot_viewer');
    signal?.throwIfAborted();
    return viewer.read({
      apiRequest,
      sessionId,
      resourceId,
      versionRef,
      operation,
      target,
      signal
    });
  }

  function listSessionDeliveries(
    sessionId: string,
    signal?: AbortSignal
  ): Promise<{ links: SessionResourceLink[] }> {
    return apiGet(`${BASE}/sessions/${encodeURIComponent(sessionId)}/resource-links`, {
      query: { relation: 'artifact_delivery', activeOnly: 'true' },
      signal
    });
  }

  function describeSessionResource(
    sessionId: string,
    resourceId: string,
    versionRef: string
  ): Promise<SessionResourceDescription> {
    return apiGet(`${BASE}/sessions/${encodeURIComponent(sessionId)}/resource-description`, {
      query: { resourceId, versionRef }
    });
  }

  async function downloadSessionResource(
    sessionId: string,
    resourceId: string,
    versionRef: string
  ): Promise<void> {
    const response = await apiResponse(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/resource-content`,
      {
        method: 'GET',
        query: { resourceId, versionRef }
      }
    );
    if (!response.ok) throw await apiErrorFromResponse(response);
    await saveBlob(response, '下载文件');
  }

  async function readSessionResourceBytes(
    sessionId: string,
    resourceId: string,
    versionRef: string,
    maxMegabytes: number,
    signal?: AbortSignal
  ): Promise<Uint8Array<ArrayBuffer>> {
    const response = await apiResponse(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/resource-content`,
      {
        method: 'GET',
        query: { resourceId, versionRef },
        signal
      }
    );
    if (!response.ok) throw await apiErrorFromResponse(response);
    const maxBytes = maxMegabytes * 1024 * 1024;
    const reader = response.body?.getReader();
    if (!reader) throw new Error('文件内容不可用。');
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw new Error(`文件超过 ${maxMegabytes} MB，请下载后查看。`);
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  /** Image bytes for in-page display; the media type is the caller's verified label. */
  async function readSessionResourceBlob(
    sessionId: string,
    resourceId: string,
    versionRef: string,
    mediaType: string,
    signal?: AbortSignal
  ): Promise<Blob> {
    const bytes = await readSessionResourceBytes(sessionId, resourceId, versionRef, 10, signal);
    return new Blob([bytes], { type: mediaType });
  }

  /** Bounded, authenticated reads of the same digest-checked bytes as download. */
  async function readSessionResourceText(
    sessionId: string,
    resourceId: string,
    versionRef: string,
    signal?: AbortSignal
  ): Promise<string> {
    const bytes = await readSessionResourceBytes(sessionId, resourceId, versionRef, 2, signal);
    return decodeSessionResourceText(bytes);
  }

  async function saveBlob(response: Response, name: string): Promise<void> {
    const encodedName = /filename\*=UTF-8''([^;]+)/i.exec(
      response.headers.get('Content-Disposition') ?? ''
    )?.[1];
    if (encodedName) {
      try {
        name = Array.from(decodeURIComponent(encodedName), (char) =>
          char === '/' || char === '\\' || char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127
            ? '_'
            : char
        ).join('');
      } catch {
        /* Keep the resource fallback for malformed headers. */
      }
    }
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  function listSessionGoals(
    sessionId: string
  ): Promise<{ goals: SessionGoalView[]; calendarWatchAvailable?: boolean }> {
    return apiGet(`${BASE}/sessions/${encodeURIComponent(sessionId)}/goals`);
  }

  function createSessionGoal(
    sessionId: string,
    body: CreateSessionGoalRequest
  ): Promise<{ goal: SessionGoalView }> {
    return apiCommand(`${BASE}/sessions/${encodeURIComponent(sessionId)}/goals`, body);
  }

  function controlSessionGoal(
    sessionId: string,
    goalId: string,
    body: { expectedRevision: number; status: 'active' | 'paused' | 'complete' | 'stopped' }
  ): Promise<{ goal: SessionGoalView }> {
    return apiCommand(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/goals/${encodeURIComponent(goalId)}/control`,
      body
    );
  }

  /** Issue a one-shot submission credential. Opening the page never calls this. */
  function createSessionDraft(target?: {
    sessionId?: string;
    debugAgentId?: string;
  }): Promise<CreateSessionDraftResponse> {
    return apiCommand<CreateSessionDraftResponse>(`${BASE}/session-drafts`, target);
  }

  function createEmptySession(body: {
    commandKey: string;
    title: string;
    projectId?: string;
  }): Promise<{ sessionId: string }> {
    return apiCommand(`${BASE}/sessions`, body);
  }

  /** Recover the outcome of a submission whose response was lost offline. */
  function getSessionSubmissionStatus(token: string): Promise<SessionSubmissionStatus> {
    return apiGet<SessionSubmissionStatus>(
      `${BASE}/session-submissions/${encodeURIComponent(token)}`
    );
  }

  /** One send: 202 scheduled / 200 attached; conflicts throw ApiError. */
  function submitSessionInput(body: SessionSubmitInputRequest): Promise<SessionSubmissionAccepted> {
    return apiCommand<SessionSubmissionAccepted>(`${BASE}/session-inputs`, body, {
      headers: { Prefer: 'respond-async' }
    });
  }

  /** @KeeBot 转交：消息改送常驻主会话；回执（含 replayed）是唯一事实来源。 */
  function keeBotHandoff(body: {
    sessionId: string;
    text: string;
    submissionToken?: string;
  }): Promise<{
    homeSessionId: string;
    inputId: string;
    inputSeq: number;
    disposition: 'scheduled' | 'queued' | 'steer_pending' | 'attached';
    replayed: boolean;
  }> {
    return apiCommand(`${BASE}/keebot/handoff`, body);
  }

  function listSessions(
    options: {
      cursor?: string;
      limit?: number;
      historyOnly?: boolean;
      runningOnly?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<{
    sessions: SessionSummary[];
    nextCursor?: string;
  }> {
    return apiGet<{ sessions: SessionSummary[]; nextCursor?: string }>(`${BASE}/sessions`, {
      ...(options.signal ? { signal: options.signal } : {}),
      query: {
        ...(options.historyOnly ? { historyOnly: 'true' } : {}),
        ...(options.runningOnly ? { runningOnly: 'true' } : {}),
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.limit ? { limit: String(options.limit) } : {})
      }
    });
  }

  /** Fresh authoritative page: session facts, inputs, live run, event head. */
  function getSessionDetail(
    sessionId: string,
    signal?: AbortSignal,
    afterInputSeq?: number
  ): Promise<SessionDetail> {
    return apiGet<SessionDetail>(`${BASE}/sessions/${encodeURIComponent(sessionId)}`, {
      ...(signal ? { signal } : {}),
      query: {
        limit: '1000',
        pendingOnly: 'true',
        ...(afterInputSeq === undefined ? {} : { afterInputSeq: String(afterInputSeq) })
      }
    });
  }

  /**
   * Session roster — the ONE membership authority. Invites/revokes go
   * through the same route family server-side; the collaboration roster is not
   * consulted (it retires with its package).
   */
  function listSessionMembers(sessionId: string): Promise<SessionMembersView> {
    return apiGet<SessionMembersView>(`${BASE}/sessions/${encodeURIComponent(sessionId)}/members`);
  }

  /** Semantic timeline rows (rebuildable projection; server folds first). */
  function compactSessionContext(
    sessionId: string,
    input: { modelId: string },
    signal?: AbortSignal
  ): Promise<{ status: 'compacted'; throughSeq: number } | { status: 'unchanged' }> {
    return apiCommand(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/context/compact/automatic`,
      input,
      { signal }
    );
  }

  function getSessionItems(
    sessionId: string,
    options: {
      after?: number;
      before?: number;
      limit?: number;
      signal?: AbortSignal;
      conversation?: boolean;
      roundBoundary?: boolean;
      history?: boolean;
    } = {}
  ): Promise<{
    items: SessionItemView[];
    conversationEvents?: import('@keeco/contracts').SessionConversationEvent[];
    through: number;
    hasMore?: boolean;
    before?: number;
    policyRevision?: number;
    cursor?: string;
  }> {
    return apiGet<{
      items: SessionItemView[];
      conversationEvents?: import('@keeco/contracts').SessionConversationEvent[];
      through: number;
      hasMore?: boolean;
      before?: number;
      policyRevision?: number;
      cursor?: string;
    }>(`${BASE}/sessions/${encodeURIComponent(sessionId)}/items`, {
      ...(options.signal ? { signal: options.signal } : {}),
      query: {
        ...(options.conversation ? { conversation: '1' } : {}),
        ...(options.roundBoundary ? { roundBoundary: '1' } : {}),
        ...(options.history ? { history: '1' } : {}),
        ...(options.after !== undefined ? { after: String(options.after) } : {}),
        ...(options.before !== undefined ? { before: String(options.before) } : {}),
        ...(options.limit ? { limit: String(options.limit) } : {})
      }
    });
  }

  /** Durable tail as JSON pages; the cursor is opaque — pass it back verbatim. */
  function getSessionEventsPage(
    sessionId: string,
    cursor: string | undefined,
    signal?: AbortSignal
  ): Promise<SessionEventsPageView> {
    return apiGet<SessionEventsPageView>(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/events`,
      {
        query: cursor !== undefined ? { cursor } : {},
        ...(signal ? { signal } : {})
      }
    );
  }

  function renameSession(
    sessionId: string,
    body: { expectedRevision: number; title: string }
  ): Promise<{ title: string; revision: number }> {
    return apiRequest(`${BASE}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body
    });
  }

  function archiveSession(
    sessionId: string,
    expectedRevision: number
  ): Promise<{ lifecycle: string; revision: number }> {
    return apiRequest(`${BASE}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: { expectedRevision, archive: true }
    });
  }

  function restoreSession(
    sessionId: string,
    expectedRevision: number
  ): Promise<{ lifecycle: string; revision: number }> {
    return apiRequest(`${BASE}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'PATCH',
      body: { expectedRevision, archive: false }
    });
  }

  function deleteSession(
    sessionId: string,
    expectedRevision: number
  ): Promise<{ lifecycle: string; revision: number }> {
    return apiRequest(`${BASE}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
      body: { expectedRevision }
    });
  }

  function sessionControl(
    sessionId: string,
    body: {
      controlToken: string;
      action:
        | 'stop'
        | 'continue'
        | 'cancel_queued'
        | 'edit_queued'
        | 'steer_queued'
        | 'send_queued'
        | 'reorder_queued';
      expectedControlRevision?: number;
      inputId?: string;
      targetRunId?: string;
      text?: string;
      /** reorder_queued: the message this one precedes; null is the end of the queue. */
      beforeInputId?: string | null;
      scope?: 'session' | 'run';
    }
  ): Promise<SessionControlResult> {
    return apiCommand<SessionControlResult>(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/controls`,
      body
    );
  }

  /**
   * Tail the unified session envelope stream until the server closes it, the
   * signal aborts, or auth fails. Frames carry `event: session` with the
   * SessionStreamEnvelope JSON; reconnection policy belongs to the caller.
   */
  async function streamSessionEvents(
    sessionId: string,
    cursor: string | undefined,
    handlers: SessionStreamHandlers,
    signal: AbortSignal
  ): Promise<void> {
    const connection = new AbortController();
    const abort = () => connection.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) connection.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(timer);
      // The server emits a heartbeat every 15 seconds, even without new messages.
      timer = setTimeout(() => {
        if (connection.signal.aborted) return;
        handlers.onServerError?.('STREAM_IDLE_TIMEOUT');
        connection.abort();
      }, 45_000);
    };
    try {
      await readSessionEventStream(
        sessionId,
        cursor,
        {
          ...handlers,
          onOpen: () => {
            touch();
            handlers.onOpen?.();
          },
          onEnvelope: (envelope) => {
            touch();
            handlers.onEnvelope(envelope);
          },
          onServerError: (code) => {
            if (connection.signal.aborted) return;
            handlers.onServerError?.(code);
            if (code === 'STREAM_INVALID_FRAME') connection.abort();
          }
        },
        connection.signal
      );
    } catch (error) {
      if (!signal.aborted && error instanceof DOMException && error.name === 'TimeoutError')
        handlers.onServerError?.('STREAM_OPEN_TIMEOUT');
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      connection.abort();
    }
  }

  async function readSessionEventStream(
    sessionId: string,
    cursor: string | undefined,
    handlers: SessionStreamHandlers,
    signal: AbortSignal
  ): Promise<void> {
    // Keep the original signal attached to the response body after the opening deadline.
    const { response, failureCode } = await withRequestDeadline(signal, 45_000, async () => {
      const response = await apiResponse(
        `${BASE}/sessions/${encodeURIComponent(sessionId)}/events`,
        {
          method: 'GET',
          query: { stream: '1', ...(cursor ? { cursor } : { from: 'head' }) },
          signal
        }
      );
      // Only an explicit missing-session verdict is terminal. Bound the error body
      // by the opening deadline too, in case the connection stalls after headers.
      if (response.status !== 404 || signal.aborted) return { response };
      const failureCode = await response
        .json()
        .then((body: unknown) => (body as { error?: { code?: string } } | null)?.error?.code)
        .catch(() => undefined);
      return { response, failureCode };
    });
    if (signal.aborted) return;
    const contentType = response.headers?.get('content-type');
    if (
      !response.ok ||
      !response.body ||
      (contentType && !/^text\/event-stream(?:;|$)/i.test(contentType))
    ) {
      if (response.status === 401 || response.status === 403) {
        handlers.onServerError?.('SESSION_REVOKED');
        return;
      }
      if (failureCode === 'session_not_found') {
        handlers.onServerError?.('session_not_found');
        return;
      }
      handlers.onServerError?.('STREAM_UNAVAILABLE');
      return;
    }
    handlers.onOpen?.();
    const openingCursor = !cursor && response.headers?.get('x-keeco-session-cursor');
    if (openingCursor && !signal.aborted) handlers.onOpeningCursor?.(openingCursor);
    const reader = response.body.getReader();
    // A native reader or a suspended WebView may not observe fetch cancellation.
    const cancel = () => void reader.cancel().catch(() => undefined);
    signal.addEventListener('abort', cancel, { once: true });
    const decoder = new TextDecoder();
    let previews: SessionStreamEnvelope[] = [];
    const flush = () => {
      const batch = previews;
      previews = [];
      for (const envelope of batch) {
        if (signal.aborted) break;
        handlers.onEnvelope(envelope);
      }
    };
    const feed = sessionSseParser((data) => {
      if (signal.aborted) return;
      try {
        const envelope = JSON.parse(data) as SessionStreamEnvelope;
        if (envelope.kind === 'preview') {
          previews.push(envelope);
          if (previews.length >= 32) flush();
        } else {
          if (envelope.kind === 'resync_required' || envelope.kind === 'preview_reset')
            previews = [];
          flush();
          handlers.onEnvelope(envelope);
        }
      } catch {
        handlers.onServerError?.('STREAM_INVALID_FRAME');
      }
    });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        feed(decoder.decode(value, { stream: true }));
        // An abort on backgrounding must not discard already received deltas.
        flush();
      }
    } catch {
      if (signal.aborted) return;
      handlers.onServerError?.('STREAM_DISCONNECTED');
    } finally {
      signal.removeEventListener('abort', cancel);
      flush();
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  /** Download delivery content through an authenticated blob fetch. */
  async function downloadDeliveryContent(
    manifestId: string,
    resourceId: string,
    fallbackName: string
  ): Promise<void> {
    const response = await apiResponse(
      `${BASE}/delivery-manifests/${encodeURIComponent(manifestId)}/content`,
      { method: 'GET', query: { resourceId } }
    );
    if (!response.ok) throw await apiErrorFromResponse(response);
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fallbackName;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  /** Restore this session's effective conversation, without creating a branch. */
  function recoverSessionConversation(
    sessionId: string,
    input: SessionRecoveryRequest
  ): Promise<import('./types').SessionRecoveryView> {
    return apiCommand(BASE + '/sessions/' + encodeURIComponent(sessionId) + '/recovery', input);
  }

  function getSessionPlanReview(sessionId: string, signal?: AbortSignal) {
    return apiGet<{ plan: import('@keeco/contracts').SessionPlanReview | null }>(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/plan-review`,
      { signal }
    );
  }
  return {
    listPendingOperations,
    resolvePendingOperation,
    getSessionConnectionRequests,
    respondConnectionRequest,
    createEmptySession,
    getRunApprovalMode,
    changeRunApprovalMode,
    changeRunRetryModel,
    getReplyFeedback,
    saveReplyFeedback,
    forkSession,
    getSessionForkOrigin,
    listSessionSnapshots,
    listSessionBranches,
    adoptSessionBranch,
    readSessionResourceSnapshot,
    listSessionDeliveries,
    describeSessionResource,
    downloadSessionResource,
    readSessionResourceBlob,
    readSessionResourceText,
    listSessionGoals,
    createSessionGoal,
    controlSessionGoal,
    createSessionDraft,
    getSessionSubmissionStatus,
    submitSessionInput,
    keeBotHandoff,
    listSessions,
    getSessionDetail,
    listSessionMembers,
    compactSessionContext,
    getSessionItems,
    getSessionEventsPage,
    getSessionContextStatistics,
    renameSession,
    archiveSession,
    restoreSession,
    deleteSession,
    sessionControl,
    streamSessionEvents,
    downloadDeliveryContent,
    recoverSessionConversation,
    getSessionPlanReview
  };
}
const localSessionApi = createSessionApi();
export const {
  listPendingOperations,
  resolvePendingOperation,
  getSessionConnectionRequests,
  respondConnectionRequest,
  createEmptySession,
  getRunApprovalMode,
  changeRunApprovalMode,
  changeRunRetryModel,
  getReplyFeedback,
  saveReplyFeedback,
  forkSession,
  getSessionForkOrigin,
  listSessionSnapshots,
  listSessionBranches,
  adoptSessionBranch,
  readSessionResourceSnapshot,
  listSessionDeliveries,
  describeSessionResource,
  downloadSessionResource,
  readSessionResourceBlob,
  readSessionResourceText,
  listSessionGoals,
  createSessionGoal,
  controlSessionGoal,
  createSessionDraft,
  getSessionSubmissionStatus,
  submitSessionInput,
  keeBotHandoff,
  listSessions,
  getSessionDetail,
  listSessionMembers,
  compactSessionContext,
  getSessionItems,
  getSessionEventsPage,
  getSessionContextStatistics,
  renameSession,
  archiveSession,
  restoreSession,
  deleteSession,
  sessionControl,
  streamSessionEvents,
  downloadDeliveryContent,
  recoverSessionConversation,
  getSessionPlanReview
} = localSessionApi;
