import {
  JsonRpcTransportHandler,
  ServerCallContext,
  type A2ARequestHandler
} from '@a2a-js/sdk/server';
import {
  ContentTypeNotSupportedError,
  ExtendedAgentCardNotConfiguredError,
  JsonRpcTransportError,
  PushNotificationNotSupportedError,
  RequestMalformedError,
  TaskNotCancelableError,
  TaskNotFoundError
} from '@a2a-js/sdk/errors';
import type {
  AgentCard,
  CancelTaskRequest,
  DeleteTaskPushNotificationConfigRequest,
  GetExtendedAgentCardRequest,
  GetTaskPushNotificationConfigRequest,
  GetTaskRequest,
  ListTaskPushNotificationConfigsRequest,
  ListTaskPushNotificationConfigsResponse,
  ListTasksRequest,
  ListTasksResponse,
  Message,
  SendMessageRequest,
  StreamResponse,
  SubscribeToTaskRequest,
  Task,
  TaskPushNotificationConfig,
  TaskStatusUpdateEvent
} from '@a2a-js/sdk';
import { Role, TaskState } from '@a2a-js/sdk';
import type { AgentRunService, EventsPage, RunRecord, RunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import type { A2AAuthorizationPort, A2ATransportPrincipal } from './authz.js';
import { isA2ATransportPrincipal } from './authz.js';
import type { A2ACardSource, A2APublishedAgent } from './card.js';
import { agentEndpointUrl, projectAgentCard } from './card.js';
import {
  inboundRequestDigest,
  isTerminalRunStatus,
  peerKeyOf,
  sleep,
  sliceHistory,
  stableSubmitKey,
  taskOfRun,
  taskStateEnumOf,
  textOfParts,
  textPart,
  wireStateOfRun
} from './mapping.js';
import type { A2AProtocolStore } from './store.js';
import type { A2AInboundIntentRecord, A2ATaskBindingRecord, A2AWireTaskState } from './types.js';
import { A2A_DEPTH_METADATA_KEY, A2A_SERVER_ERROR } from './types.js';

/**
 * Inbound A2A 1.0 server adapter. One RunBackedA2ARequestHandler per
 * published agent, driven through the official SDK JsonRpcTransportHandler
 * (mounted by http.ts). Every method hits the REAL AgentRunService/RunStore:
 * submission goes through AgentRunService.submit with a server-derived
 * ExecutionPrincipal, cancel through AgentRunService.cancel, reads through
 * RunStore queries/events. No production DefaultRequestHandler, no
 * InMemoryTaskStore — the run ledger stays the authority; this adapter maps
 * protocol facts onto it.
 */

/**
 * T7 inbound abuse budgets (rate / recursion / run cost). Absent budgets stay
 * unbounded — deployment composition decides; defaults live in the API root.
 */
export interface A2AInboundBudgets {
  /** Max recorded inbound intents per peer per window (refusals count too). */
  readonly maxSubmissionsPerWindow: number;
  /** Sliding window length in milliseconds. */
  readonly windowMs: number;
  /** Max accepted value of the keeco.a2a.depth metadata stamp. */
  readonly maxDepth: number;
  /** Optional per-run cost budget sealed into every admitted submission. */
  readonly runBudget?: {
    readonly maxCalls: number;
    readonly maxAttemptsPerCall: number;
    readonly runDeadlineMs: number;
  };
}

export interface A2AInboundConfig {
  /** A2A mount prefix, e.g. "http://host:port/a2a" (per-agent URLs are derived). */
  readonly baseUrl: string;
  /** Explicit per-agent endpoint URL override (default: <baseUrl>/<agentKey>/jsonrpc). */
  readonly urlFor?: (agentKey: string) => string;
  /** Deadline for blocking SendMessage (returnImmediately=false). */
  readonly blockingWaitMs: number;
  /** Poll interval for run-event following (streams and blocking waits). */
  readonly pollIntervalMs: number;
  /** App-owned dispatch pump, called after a durable accept (non-blocking). */
  readonly kickExecution?: () => void;
  readonly makeId?: (prefix: 'a2atask' | 'a2actx', seed: string) => string;
  readonly now?: () => Date;
  /** T7 rate / recursion / run-cost budgets; absent = unbounded (legacy). */
  readonly budgets?: A2AInboundBudgets;
}

/**
 * US11 unified-Session projection for one durably accepted inbound peer task
 * (migration map §2: 对端任务作为 Session 的 child Run + 参与者事实).
 * Structural by design — the real adapter lives in the composition root over
 * the session stores; this package stays session-agnostic. Failures throw
 * AFTER the durable accept; the intent replay re-projects idempotently.
 */
export interface A2ASessionProjection {
  projectPeerTask(input: {
    readonly cardConversation?: boolean;
    readonly run: { readonly id: string; readonly tenantId: string; readonly workspaceId: string };
    /** The addressed local agent endpoint key. */
    readonly agentKey: string;
    /** Pinned installation identity when the publication pins one; null for free agents. */
    readonly agent: { readonly agentId: string; readonly installationId: string } | null;
    /** Stable composite peer identity (peerKeyOf). */
    readonly peerKey: string;
    /** The A2A conversation id (the intent's contextId). */
    readonly contextId: string;
    /** The authenticated boundary principal — the session owner subject. */
    readonly ownerSubject: { readonly kind: 'user' | 'service'; readonly id: string };
    /** The origin message text (session title derivation). */
    readonly prompt: string;
  }): Promise<void | string>;
}

export interface A2AInboundDeps {
  readonly agents: A2ACardSource;
  readonly authorization: A2AAuthorizationPort;
  readonly runService: AgentRunService;
  /**
   * B08 single-loop routing (I-12 either/or): called after a durable
   * accept. 'bridge' → the orchestrator's DSH loop advances this run;
   * 'legacy' → the ledger loop as before; 'unrouted' → refused or awaiting
   * a matching execution owner, never a silent legacy handoff.
   */
  readonly routeRun?: (run: {
    readonly id: string;
    readonly tenantId: string;
  }) => Promise<'bridge' | 'legacy' | 'unrouted'>;
  /**
   * US11 unified-Session projection for accepted peer tasks (child Run +
   * participant facts). Absent keeps legacy behavior; the composition root
   * injects the real adapter whenever the session surface exists.
   */
  readonly sessionProjection?: A2ASessionProjection | null;
  readonly runStore: RunStore;
  readonly protocolStore: A2AProtocolStore;
  readonly config: A2AInboundConfig;
}

/** Principal the HTTP bridge parks in the ServerCallContext state bag. */
export const A2A_PRINCIPAL_STATE_KEY = 'keeco.a2a.principal';

function rpcError(code: number, message: string, data?: Record<string, unknown>): Error {
  return new JsonRpcTransportError({
    jsonrpc: '2.0',
    id: null,
    error: { code, message, ...(data === undefined ? {} : { data }) }
  });
}

interface AdmittedSend {
  readonly sessionId: string | void;
  readonly intent: A2AInboundIntentRecord;
  readonly binding: A2ATaskBindingRecord;
  readonly run: RunRecord;
}

const RUN_EVENT_TO_STATE: Readonly<Record<string, A2AWireTaskState>> = {
  'run.started': 'TASK_STATE_WORKING',
  'run.cancel_requested': 'TASK_STATE_WORKING',
  'run.succeeded': 'TASK_STATE_COMPLETED',
  'run.failed': 'TASK_STATE_FAILED',
  'run.canceled': 'TASK_STATE_CANCELED'
};

export class RunBackedA2ARequestHandler implements A2ARequestHandler {
  private readonly deps: A2AInboundDeps;
  private readonly agent: A2APublishedAgent;
  private readonly admission: { isClosed(): boolean; abortSignal(): AbortSignal };
  private readonly now: () => Date;
  private readonly makeId: (prefix: 'a2atask' | 'a2actx', seed: string) => string;

  constructor(
    deps: A2AInboundDeps,
    agent: A2APublishedAgent,
    admission: { isClosed(): boolean; abortSignal(): AbortSignal }
  ) {
    this.deps = deps;
    this.agent = agent;
    this.admission = admission;
    this.now = deps.config.now ?? (() => new Date());
    this.makeId = deps.config.makeId ?? (() => newEntityId());
  }

  async getAgentCard(): Promise<AgentCard> {
    return projectAgentCard({
      agent: this.agent,
      url: agentEndpointUrl(this.deps.config.baseUrl, this.agent.agentKey, this.deps.config.urlFor)
    });
  }

  async getAuthenticatedExtendedAgentCard(
    _params: GetExtendedAgentCardRequest,
    _context: ServerCallContext
  ): Promise<AgentCard> {
    // Deliberately not implemented; the card declares extendedAgentCard:false.
    // Spec-correct refusal, never a business success.
    throw new ExtendedAgentCardNotConfiguredError(
      'Extended agent card is not configured on this endpoint'
    );
  }

  async sendMessage(
    params: SendMessageRequest,
    context: ServerCallContext
  ): Promise<Message | Task> {
    const admitted = await this.admitSend(params, context);
    const returnImmediately = params.configuration?.returnImmediately ?? false;
    const settled = returnImmediately
      ? null
      : await this.waitTerminal(admitted.run.id, this.deps.config.blockingWaitMs);
    const task = this.snapshotTask(settled ?? admitted.run, admitted.binding, {
      historyLength: params.configuration?.historyLength
    });
    if (admitted.sessionId) task.metadata = { 'keeco.sessionId': admitted.sessionId };
    return task;
  }

  async *sendMessageStream(
    params: SendMessageRequest,
    context: ServerCallContext
  ): AsyncGenerator<StreamResponse, void, undefined> {
    const admitted = await this.admitSend(params, context);
    const fresh = await this.deps.runStore.getRun(admitted.run.id);
    yield {
      payload: {
        $case: 'task',
        value: this.snapshotTask(fresh ?? admitted.run, admitted.binding, {
          historyLength: params.configuration?.historyLength
        })
      }
    };
    yield* this.followRunEvents(admitted.run.id, admitted.binding);
  }

  async getTask(params: GetTaskRequest, context: ServerCallContext): Promise<Task> {
    const { binding } = await this.requireTaskAccess(params.id, context, 'read-task');
    const run = await this.deps.runStore.getRun(binding.runId);
    if (!run) throw new TaskNotFoundError(`Task not found: ${params.id}`);
    return this.snapshotTask(run, binding, { historyLength: params.historyLength });
  }

  async listTasks(
    params: ListTasksRequest,
    context: ServerCallContext
  ): Promise<ListTasksResponse> {
    const principal = this.requirePrincipal(context);
    await this.requireAuthorized(principal, { kind: 'list-tasks', agentKey: this.agent.agentKey });
    const requested =
      params.pageSize === undefined || params.pageSize < 1 ? 50 : Math.min(params.pageSize, 100);
    const bindings = await this.deps.protocolStore.listTaskBindings({
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      ownerSubjectId: principal.id,
      ownerSubjectKind: principal.kind,
      agentKey: this.agent.agentKey,
      ...(params.contextId ? { contextId: params.contextId } : {}),
      limit: requested
    });
    const tasks: Task[] = [];
    for (const binding of bindings) {
      if (binding.agentKey !== this.agent.agentKey) continue;
      const run = await this.deps.runStore.getRun(binding.runId);
      if (!run) continue;
      if (
        params.status !== undefined &&
        params.status !== TaskState.TASK_STATE_UNSPECIFIED &&
        TaskState[params.status] !== wireStateOfRun(run.status)
      )
        continue;
      tasks.push(this.snapshotTask(run, binding, { historyLength: 0 }));
    }
    const page = tasks.slice(0, requested);
    return { tasks: page, nextPageToken: '', pageSize: page.length, totalSize: tasks.length };
  }

  async cancelTask(params: CancelTaskRequest, context: ServerCallContext): Promise<Task> {
    const { binding } = await this.requireTaskAccess(params.id, context, 'cancel-task');
    const run = await this.deps.runStore.getRun(binding.runId);
    if (!run) throw new TaskNotFoundError(`Task not found: ${params.id}`);
    if (isTerminalRunStatus(run.status)) {
      if (run.status === 'canceled')
        return this.snapshotTask(run, binding, { historyLength: undefined });
      throw new TaskNotCancelableError(
        `Task ${params.id} is already terminal (${wireStateOfRun(run.status)})`
      );
    }
    const result = await this.deps.runService.cancel(run.id);
    if (result.outcome === 'rejected' && result.reason === 'run-missing')
      throw new TaskNotFoundError(`Task not found: ${params.id}`);
    const after = result.outcome === 'rejected' ? run : result.run;
    return this.snapshotTask(after, binding, { historyLength: undefined });
  }

  async *resubscribe(
    params: SubscribeToTaskRequest,
    context: ServerCallContext
  ): AsyncGenerator<StreamResponse, void, undefined> {
    const { binding } = await this.requireTaskAccess(params.id, context, 'read-task');
    const run = await this.deps.runStore.getRun(binding.runId);
    if (!run) throw new TaskNotFoundError(`Task not found: ${params.id}`);
    yield {
      payload: {
        $case: 'task',
        value: this.snapshotTask(run, binding, { historyLength: undefined })
      }
    };
    yield* this.followRunEvents(binding.runId, binding);
  }

  async createTaskPushNotificationConfig(
    _params: TaskPushNotificationConfig,
    _context: ServerCallContext
  ): Promise<TaskPushNotificationConfig> {
    throw new PushNotificationNotSupportedError(
      'Push notification configs are not supported; the card declares pushNotifications:false'
    );
  }

  async getTaskPushNotificationConfig(
    _params: GetTaskPushNotificationConfigRequest,
    _context: ServerCallContext
  ): Promise<TaskPushNotificationConfig> {
    throw new PushNotificationNotSupportedError(
      'Push notification configs are not supported; the card declares pushNotifications:false'
    );
  }

  async listTaskPushNotificationConfigs(
    _params: ListTaskPushNotificationConfigsRequest,
    _context: ServerCallContext
  ): Promise<ListTaskPushNotificationConfigsResponse> {
    throw new PushNotificationNotSupportedError(
      'Push notification configs are not supported; the card declares pushNotifications:false'
    );
  }

  async deleteTaskPushNotificationConfig(
    _params: DeleteTaskPushNotificationConfigRequest,
    _context: ServerCallContext
  ): Promise<void> {
    throw new PushNotificationNotSupportedError(
      'Push notification configs are not supported; the card declares pushNotifications:false'
    );
  }

  // ---- shared machinery ----------------------------------------------------

  private requirePrincipal(context: ServerCallContext): A2ATransportPrincipal {
    const value = context.state.get(A2A_PRINCIPAL_STATE_KEY);
    if (!isA2ATransportPrincipal(value))
      throw rpcError(A2A_SERVER_ERROR.AUTH_REQUIRED, 'A2A transport principal missing');
    return value;
  }

  private async requireAuthorized(
    principal: A2ATransportPrincipal,
    operation: Parameters<A2AAuthorizationPort['authorize']>[1]
  ): Promise<void> {
    let decision;
    try {
      decision = await this.deps.authorization.authorize(principal, operation);
    } catch {
      // Stable public message only — the port's own failure text may embed
      // credentials or internals and never reaches the wire.
      throw rpcError(A2A_SERVER_ERROR.FORBIDDEN, 'Authorization dependency failed (fail closed)');
    }
    if (!decision.allowed)
      throw rpcError(A2A_SERVER_ERROR.FORBIDDEN, 'request forbidden by policy');
  }

  /**
   * Task-scoped access: cross-tenant or cross-subject access is deliberately
   * indistinguishable from a missing task (no existence leak). The owner
   * compare is the FULL subject identity — kind+id+tenant+workspace — a
   * same-string user/service pair is two different owners, never one bucket
   * keyed by a bare owner string.
   */
  private async requireTaskAccess(
    externalTaskId: string,
    context: ServerCallContext,
    action: 'read-task' | 'cancel-task'
  ): Promise<{ principal: A2ATransportPrincipal; binding: A2ATaskBindingRecord }> {
    const principal = this.requirePrincipal(context);
    const binding = await this.deps.protocolStore.getTaskBinding(externalTaskId);
    if (!binding) throw new TaskNotFoundError(`Task not found: ${externalTaskId}`);
    if (
      binding.tenantId !== principal.tenantId ||
      binding.workspaceId !== principal.workspaceId ||
      binding.agentKey !== this.agent.agentKey
    )
      throw new TaskNotFoundError(`Task not found: ${externalTaskId}`);
    await this.requireAuthorized(principal, {
      kind: action,
      agentKey: this.agent.agentKey,
      owner: {
        kind: binding.ownerSubjectKind,
        id: binding.ownerSubjectId,
        tenantId: binding.tenantId,
        workspaceId: binding.workspaceId
      }
    });
    return { principal, binding };
  }

  private normalizeMessage(message: Message): { messageId: string; text: string } {
    if (!message.messageId)
      throw new RequestMalformedError('message.messageId is required (business idempotency id)');
    const extraction = textOfParts(message.parts);
    if (!extraction.ok) {
      if (extraction.reason === 'non-text')
        throw new ContentTypeNotSupportedError(extraction.detail);
      throw new RequestMalformedError(`message parts rejected: ${extraction.detail}`);
    }
    if (extraction.text.length > 20_000)
      throw new RequestMalformedError('prompt exceeds the 20000 character submission bound');
    return { messageId: message.messageId, text: extraction.text };
  }

  /**
   * T7 recursion-depth gate: reads the keeco.a2a.depth metadata stamp. Absent
   * stamps count as depth 0 (foreign peers never set the key); a present but
   * non-integer / negative value is malformed and rejected as such — never
   * silently coerced. Above maxDepth: RECURSION_DEPTH_EXCEEDED, before any
   * intent is recorded (no run, no ledger write).
   */
  private refuseAboveDepth(metadata: unknown, maxDepth: number): void {
    if (metadata === null || metadata === undefined) return;
    if (typeof metadata !== 'object' || Array.isArray(metadata)) return;
    const raw = (metadata as Record<string, unknown>)[A2A_DEPTH_METADATA_KEY];
    if (raw === undefined || raw === null) return;
    const depth =
      typeof raw === 'number'
        ? raw
        : typeof raw === 'string' && raw.trim() !== ''
          ? Number(raw)
          : NaN;
    if (!Number.isInteger(depth) || depth < 0)
      throw new RequestMalformedError(`${A2A_DEPTH_METADATA_KEY} must be a non-negative integer`);
    if (depth > maxDepth)
      throw rpcError(
        A2A_SERVER_ERROR.RECURSION_DEPTH_EXCEEDED,
        `a2a recursion depth ${depth} exceeds the configured maximum ${maxDepth}`,
        { reason: 'a2a_recursion_depth_exceeded', depth, maxDepth }
      );
  }

  /** Admission shared by SendMessage and SendStreamingMessage. */
  private async admitSend(
    params: SendMessageRequest,
    context: ServerCallContext
  ): Promise<AdmittedSend> {
    if (this.admission.isClosed())
      throw rpcError(A2A_SERVER_ERROR.ADMISSION_CLOSED, 'A2A admission is closed');
    if (!params.message) throw new RequestMalformedError('SendMessageRequest.message is required');
    const principal = this.requirePrincipal(context);
    await this.requireAuthorized(principal, { kind: 'submit', agentKey: this.agent.agentKey });
    const cardConversation = params.metadata?.['keeco.openSession'] === true;
    if (
      cardConversation &&
      (!this.agent.publicCard ||
        principal.kind !== 'user' ||
        principal.authenticatedBy !== 'http-session' ||
        !this.deps.sessionProjection ||
        params.message.contextId ||
        params.message.taskId)
    )
      throw rpcError(
        A2A_SERVER_ERROR.FORBIDDEN,
        'A new card conversation requires a published card and an authorized user session.'
      );
    const { messageId, text } = this.normalizeMessage(params.message);
    const budgets = this.deps.config.budgets;
    if (budgets) this.refuseAboveDepth(params.message.metadata, budgets.maxDepth);

    const peerKey = peerKeyOf({
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      subject: { kind: principal.kind, id: principal.id }
    });
    const digest = inboundRequestDigest({
      agentKey: this.agent.agentKey,
      message: {
        messageId,
        contextId: params.message.contextId || null,
        taskId: params.message.taskId || null,
        role: params.message.role,
        text,
        referenceTaskIds: params.message.referenceTaskIds,
        metadata: params.message.metadata ?? null
      },
      configuration: params.configuration ?? null,
      metadata: params.metadata ?? null
    });
    const intentOutcome = await this.deps.protocolStore.recordInboundIntent({
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      peerKey,
      messageId,
      requestDigest: digest,
      agentKey: this.agent.agentKey,
      contextId:
        params.message.contextId ||
        this.makeId('a2actx', `${peerKey}\n${this.agent.agentKey}\n${messageId}`),
      // The addressed agent is part of the idempotency identity: the same
      // messageId sent to another agent endpoint is a different intent AND a
      // different local run, never the other agent's run.
      localSubmitKey: stableSubmitKey('a2ai', `${peerKey}\n${this.agent.agentKey}`, messageId),
      now: this.now()
    });
    if (intentOutcome.outcome === 'conflict')
      throw rpcError(
        A2A_SERVER_ERROR.IDEMPOTENCY_CONFLICT,
        `messageId ${messageId} was already accepted with a different request digest`,
        { reason: intentOutcome.reason }
      );
    const intent = intentOutcome.record;

    // Duplicates (same digest) never resubmit when the run is already bound.
    if (intent.externalTaskId !== null) {
      const existingBinding = await this.deps.protocolStore.getTaskBinding(intent.externalTaskId);
      const existingRun = existingBinding
        ? await this.deps.runStore.getRun(existingBinding.runId)
        : null;
      if (existingBinding && existingRun) {
        // The binding must belong to THIS agent endpoint; anything else is a
        // ledger inconsistency, never a cross-agent run handover.
        if (existingBinding.agentKey !== this.agent.agentKey)
          throw rpcError(-32603, 'bound task does not belong to this agent endpoint');
        let resolvedIntent = intent;
        if (intent.state !== 'submitted') {
          resolvedIntent =
            (await this.deps.protocolStore.updateInboundIntent({
              intentId: intent.intentId,
              state: 'submitted',
              externalTaskId: existingBinding.externalTaskId,
              runId: existingRun.id,
              now: this.now()
            })) ?? intent;
        }
        // Replay also (re)projects: a first attempt may have failed between
        // the durable accept and the session binding.
        const sessionId = await this.project(
          existingRun,
          peerKey,
          principal,
          intent.contextId,
          text,
          cardConversation
        );
        if (cardConversation && this.deps.routeRun && !isTerminalRunStatus(existingRun.status))
          await this.deps.routeRun(existingRun);
        return { intent: resolvedIntent, binding: existingBinding, run: existingRun, sessionId };
      }
    }

    // T7 rate budget — AFTER the bound-replay fast path (replays of accepted
    // intents never re-count) and BEFORE the run submission. The count
    // includes the just-recorded intent, so the limit reads "at most N
    // intents per window"; refused intents stay counted, keeping a spamming
    // peer over the cap until the window slides.
    if (budgets) {
      const since = new Date(this.now().getTime() - budgets.windowMs);
      const recent = await this.deps.protocolStore.countRecentInboundIntents({
        tenantId: principal.tenantId,
        peerKey,
        since
      });
      if (recent > budgets.maxSubmissionsPerWindow) {
        await this.deps.protocolStore.updateInboundIntent({
          intentId: intent.intentId,
          state: 'refused',
          refusalReason: 'a2a_rate_limited',
          now: this.now()
        });
        throw rpcError(
          A2A_SERVER_ERROR.RATE_LIMITED,
          `inbound submission budget exceeded (${recent} > ${budgets.maxSubmissionsPerWindow} per ${budgets.windowMs}ms window)`,
          { reason: 'a2a_rate_limited' }
        );
      }
    }

    const submission = await this.deps.runService.submit(
      {
        idempotencyKey: intent.localSubmitKey,
        prompt: text,
        tools: [...this.agent.tools],
        ...(budgets?.runBudget === undefined ? {} : { budget: budgets.runBudget })
      },
      {
        principal: this.deps.authorization.executionPrincipalOf(principal),
        agent: this.agent.agent
      }
    );
    if (submission.outcome === 'refused') {
      await this.deps.protocolStore.updateInboundIntent({
        intentId: intent.intentId,
        state: 'refused',
        refusalReason: submission.reason,
        now: this.now()
      });
      throw rpcError(
        A2A_SERVER_ERROR.SUBMISSION_REFUSED,
        `Submission refused (${submission.reason}): ${submission.message}`,
        { reason: submission.reason }
      );
    }
    if (submission.outcome === 'conflict')
      throw rpcError(
        A2A_SERVER_ERROR.IDEMPOTENCY_CONFLICT,
        `local submit key ${intent.localSubmitKey} exists with a different digest`
      );
    if (this.deps.routeRun && !cardConversation)
      await this.deps.routeRun({ id: submission.run.id, tenantId: submission.run.tenantId });
    const run = submission.run;

    // Concurrent duplicate sends mint different ids; arbitrate the canonical
    // externalTaskId atomically on the inbound intent row (first-writer-wins)
    // BEFORE bindTask so every concurrent caller and crash replay binds and
    // returns the exact same externalTaskId for this run.
    let minted = intent.externalTaskId;
    if (minted === null) {
      const candidate = this.makeId('a2atask', `${peerKey}\n${run.id}`);
      const claimed = await this.deps.protocolStore.updateInboundIntent({
        intentId: intent.intentId,
        state: 'pending',
        externalTaskId: candidate,
        runId: run.id,
        now: this.now()
      });
      minted = claimed?.externalTaskId ?? candidate;
    }
    const bind = await this.deps.protocolStore.bindTask({
      externalTaskId: minted,
      externalContextId: intent.contextId,
      runId: run.id,
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      ownerSubjectId: principal.id,
      ownerSubjectKind: principal.kind,
      agentKey: this.agent.agentKey,
      originMessageId: messageId,
      originMessageText: text,
      now: this.now()
    });
    if (bind.outcome === 'exists' && bind.record.runId !== run.id)
      throw rpcError(-32603, 'external task id collision; refusing to rebind');
    const externalTaskId = bind.record.externalTaskId;
    if (intent.state !== 'submitted' || intent.externalTaskId !== externalTaskId) {
      await this.deps.protocolStore.updateInboundIntent({
        intentId: intent.intentId,
        state: 'submitted',
        externalTaskId,
        runId: run.id,
        now: this.now()
      });
    }
    // US11: project the accepted peer task into the unified Session (child
    // run + participant facts) after the durable intent/binding writes.
    const sessionId = await this.project(
      run,
      peerKey,
      principal,
      intent.contextId,
      text,
      cardConversation
    );
    if (cardConversation && this.deps.routeRun) await this.deps.routeRun(run);
    this.deps.config.kickExecution?.();
    return { intent, binding: bind.record, run, sessionId };
  }

  /** US11: delegate the unified-Session projection to the composed adapter. */
  private async project(
    run: RunRecord,
    peerKey: string,
    principal: A2ATransportPrincipal,
    contextId: string,
    prompt: string,
    cardConversation: boolean
  ): Promise<string | void> {
    return this.deps.sessionProjection?.projectPeerTask({
      ...(cardConversation ? { cardConversation } : {}),
      run: { id: run.id, tenantId: run.tenantId, workspaceId: run.workspaceId },
      agentKey: this.agent.agentKey,
      agent: this.agent.agent,
      peerKey,
      contextId,
      ownerSubject: { kind: principal.kind, id: principal.id },
      prompt
    });
  }

  private snapshotTask(
    run: RunRecord,
    binding: A2ATaskBindingRecord,
    options: { historyLength: number | undefined }
  ): Task {
    const userMessage: Message = {
      messageId: binding.originMessageId,
      contextId: binding.externalContextId,
      taskId: binding.externalTaskId,
      role: Role.ROLE_USER,
      parts: [textPart(binding.originMessageText ?? '')],
      metadata: {},
      extensions: [],
      referenceTaskIds: []
    };
    const history = sliceHistory([userMessage], options.historyLength);
    return taskOfRun(
      run,
      { externalTaskId: binding.externalTaskId, externalContextId: binding.externalContextId },
      history
    );
  }

  /** Wait until the run is terminal, the deadline passes, or admission aborts. */
  private async waitTerminal(runId: string, deadlineMs: number): Promise<RunRecord | null> {
    const deadline = this.now().getTime() + deadlineMs;
    for (;;) {
      const run = await this.deps.runStore.getRun(runId);
      if (!run || isTerminalRunStatus(run.status)) return run;
      if (this.now().getTime() >= deadline || this.admission.isClosed()) return run;
      try {
        await sleep(this.deps.config.pollIntervalMs, this.admission.abortSignal());
      } catch {
        return run;
      }
    }
  }

  /**
   * Real event following over RunStore.listEvents. A consumer disconnecting
   * mid-stream simply stops observing — it never cancels the run.
   */
  private async *followRunEvents(
    runId: string,
    binding: A2ATaskBindingRecord
  ): AsyncGenerator<StreamResponse, void, undefined> {
    let cursor = 0;
    for (;;) {
      if (this.admission.isClosed()) return;
      const page: EventsPage = await this.deps.runStore.listEvents(runId, cursor, 100);
      for (const event of page.events) {
        cursor = event.eventSeq;
        const mapped = RUN_EVENT_TO_STATE[event.type];
        if (mapped === undefined) continue;
        const update: TaskStatusUpdateEvent = {
          taskId: binding.externalTaskId,
          contextId: binding.externalContextId,
          status: {
            state: taskStateEnumOf(mapped),
            message: undefined,
            timestamp: event.occurredAt.toISOString()
          },
          metadata: undefined
        };
        yield { payload: { $case: 'statusUpdate', value: update } };
      }
      const run = await this.deps.runStore.getRun(runId);
      if (run && isTerminalRunStatus(run.status)) {
        const final: TaskStatusUpdateEvent = {
          taskId: binding.externalTaskId,
          contextId: binding.externalContextId,
          status: {
            state: taskStateEnumOf(wireStateOfRun(run.status)),
            message: undefined,
            timestamp: run.updatedAt.toISOString()
          },
          metadata: undefined
        };
        yield { payload: { $case: 'statusUpdate', value: final } };
        return;
      }
      if (page.events.length === 0) {
        try {
          await sleep(this.deps.config.pollIntervalMs, this.admission.abortSignal());
        } catch {
          return;
        }
      }
    }
  }
}

/**
 * Owns admission state and one handler per published agent. The HTTP bridge
 * (http.ts) resolves the agent key and delegates here; closing stops
 * admission, aborts observations and waits for in-flight requests — it never
 * closes the borrowed run service or stores.
 */
export class A2AInboundService {
  private readonly deps: A2AInboundDeps;
  private closed = false;
  private closing: Promise<void> | null = null;
  private readonly abort = new AbortController();
  private readonly inflight = new Set<Promise<void>>();
  private agents: readonly A2APublishedAgent[] = [];

  constructor(deps: A2AInboundDeps) {
    this.deps = deps;
  }

  /** Loads published agents (card projection source for this process). */
  async start(): Promise<void> {
    this.agents = await this.deps.agents.listPublishedAgents(null);
  }

  agentOf(agentKey: string): A2APublishedAgent | null {
    return this.agents.find((agent) => agent.agentKey === agentKey) ?? null;
  }

  isClosed(): boolean {
    return this.closed;
  }

  abortSignal(): AbortSignal {
    return this.abort.signal;
  }

  /** Card projection for an agent with the principal-scoped publication check applied. */
  async cardFor(
    agentKey: string,
    principal: A2ATransportPrincipal | null,
    publicOnly = false
  ): Promise<{ ok: true; card: AgentCard } | { ok: false; reason: 'unknown-agent' | 'forbidden' }> {
    const agent = await this.findLiveAgent(agentKey, principal);
    if (!agent || (publicOnly && !agent.publicCard)) return { ok: false, reason: 'unknown-agent' };
    if (principal) {
      let decision;
      try {
        decision = await this.deps.authorization.authorize(principal, {
          kind: 'read-card',
          agentKey
        });
      } catch {
        return { ok: false, reason: 'forbidden' };
      }
      if (!decision.allowed) return { ok: false, reason: 'forbidden' };
    }
    return {
      ok: true,
      card: projectAgentCard({
        agent,
        url: agentEndpointUrl(this.deps.config.baseUrl, agentKey, this.deps.config.urlFor)
      })
    };
  }

  async findLiveAgent(agentKey: string, principal: A2ATransportPrincipal | null) {
    const source = this.deps.agents;
    if (source.findPublishedAgent) return source.findPublishedAgent(agentKey, principal);
    return (
      (await source.listPublishedAgents(principal)).find(
        (candidate) => candidate.agentKey === agentKey
      ) ?? null
    );
  }

  handlerFor(agentKey: string, agent = this.agentOf(agentKey)): RunBackedA2ARequestHandler | null {
    if (!agent) return null;
    return new RunBackedA2ARequestHandler(this.deps, agent, {
      isClosed: () => this.closed,
      abortSignal: () => this.abort.signal
    });
  }

  /** Official SDK transport handler over the domain handler (per agent). */
  transportHandlerFor(
    agentKey: string,
    agent = this.agentOf(agentKey)
  ): JsonRpcTransportHandler | null {
    const handler = this.handlerFor(agentKey, agent);
    if (!handler) return null;
    return new JsonRpcTransportHandler(handler);
  }

  /** Registers an in-flight request so close() waits for it to settle. */
  track<T>(promise: Promise<T>): Promise<T> {
    const settled: Promise<void> = promise
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        this.inflight.delete(settled);
      });
    this.inflight.add(settled);
    return promise;
  }

  async close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed = true;
      this.abort.abort(new Error('a2a inbound service closed'));
      while (this.inflight.size > 0) {
        await Promise.allSettled([...this.inflight]);
      }
    })();
    return this.closing;
  }
}
