import {
  inputEventIdentity,
  questionFollowUpRefusal,
  type QuestionSource
} from './input-event-identity.js';
import { readPlanForReview, reviewedPlanPrompt, turnTaskModeOf } from './plan-review.js';
import {
  parseLeadingSessionCommand,
  sessionModelBudgetSchema,
  type SessionModelBudget,
  type SessionCommandDefinition
} from '@keeco/contracts';
import type {
  SessionGoalExecution,
  SessionPlanReference,
  SessionPlanReview
} from '@keeco/contracts';
import { debugAgentOf, isPromotedInput } from './admission.js';
import { inputPluginHistory } from './plugin-history.js';
import { steerTextOf, validateSteerAnnotations } from './steer-annotations.js';
import type {
  SessionPluginSelection,
  SessionConnectorSelection,
  SessionDocumentReference
} from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import { encodeBase64UrlText } from './codec.js';
import type {
  AcceptSubmissionResult,
  SessionActorRef,
  SessionAdmissionStore,
  SessionInputRecord
} from './admission.js';
import { SessionError, effectiveRole, roleAllows } from './domain.js';
import type { SessionAction } from './domain.js';
import type { SessionStore } from './ports.js';

/**
 * Unified Session service: T1 admission, T2 evidence and T3 control.
 * It orchestrates the session/admission stores and delegates ALL execution to
 * the injected port — no model calls, no second engine. The same logic backs
 * the HTTP routes, the dispatch loop's resume pass and (later) worker/ACP.
 */

export type SessionExecutionOptions = import('@keeco/contracts').SessionExecutionOptions;
const unconfirmedQuestionMessage = '回答已保存。请先核对前次操作的结果，再从输入框继续。';

export interface SessionExecutionPort {
  /** Preflight model admission; a refusal must NOT consume the draft. */
  preflight(input: {
    kind?: 'advance' | 'steer' | 'queue' | 'context';
    budget?: SessionModelBudget;
    idempotencyKey: string;
    prompt: string;
    actor: SessionActorRef;
    /** Omitted means "no explicit selection": ordinary host plugin defaults
     *  apply. An explicit empty list opts a `queue` turn out of plugin
     *  admission, so it receives no host defaults, on-demand plugin context, or
     *  inherited session-plugin tools (agent, debug and workflow bindings keep
     *  their own sealed binding). */
    plugins?: readonly SessionPluginSelection[];
    attachmentVersionIds?: readonly string[];
    /** T6 connector selections: the submitter's own authorized external-service
     *  accounts; the port re-validates each authorization live and seals only
     *  the reference facts (credentials never ride this input). */
    connectors?: readonly SessionConnectorSelection[];
    /** Explicit fixed skill revisions; the execution port re-verifies and seals them. */
    skills?: readonly { skillId: string; revisionId: string }[];
    modelId?: string;
    externalAgent?: import('@keeco/contracts').ExternalAgentSelection;
    externalProjectGrantId?: string;
    agentId?: string;
    agentInstallationId?: string;
    agentInstallationRevisionId?: string;
    agentDebug?: import('@keeco/contracts').AgentSessionDebugReference;
    /** G1: validate a multi-agent selection up front (each entry resolved for
     *  real, honest refusal otherwise). Nothing here binds the MAINLINE run —
     *  each entry becomes a delegation child with its own binding. */
    agents?: readonly {
      agentId: string;
      installationId?: string;
      installationRevisionId?: string;
    }[];
    knowledgeBaseIds?: readonly string[];
    documentReferences?: readonly SessionDocumentReference[];
    resourceReferences?: readonly { resourceId: string; versionRef: string }[];
    runtimeMode?: { id: string; revision: string };
    executionOptions?: SessionExecutionOptions;
    targetRunId?: string;
    catalogTarget?: import('@keeco/contracts').SessionCatalogTarget;
    /** Internal delegation admission: resolve the parent from the real ledger. */
    parentRunId?: string;
    /** Internal question continuation; never selected by the public submission body. */
    continuationRunId?: string;
    retryRunId?: string;
    sessionId?: string;
  }): Promise<
    | {
        ok: true;
        recoveryRunId?: string;
        recoveredReview?: { inputId: string; policyRevision: number; originalRequestId: string };
        executionBinding?: unknown;
        modelRoute?: import('@keeco/contracts').SessionModelRoute;
        pluginHistory?: import('@keeco/contracts').SessionPluginHistory;
        commandBinding?: unknown;
        debugRunLimit?: number;
        historyFromInputSeq?: number;
        executionOptions?: SessionExecutionOptions;
        referenceContext?: unknown;
        runtimeMode?: { id: string; revision: string };
        documentReferences?: readonly SessionDocumentReference[];
        resourceReferences?: readonly { resourceId: string; versionRef: string; digest: string }[];
      }
    | { ok: false; reason: string }
  >;

  /** Submit the run intent into the ledger; idempotency lives there. */
  submitRun(input: {
    idempotencyKey: string;
    sessionId: string;
    inputId: string;
    prompt: string;
    actor: SessionActorRef;
    /** steer: the exact run to direct; continuation context otherwise. */
    targetRunId?: string;
    kind: 'advance' | 'steer' | 'queue' | 'context';
    stopEpoch?: number;
    parentRunId?: string;
    runRole?: 'root' | 'continuation' | 'child';
    sessionPlan?: import('@keeco/contracts').SessionPlanSubmission;
    /** Explicit child inputs only; a child never receives Session history. */
    contextInputs?: Record<string, unknown>;
  }): Promise<
    | { outcome: 'created' | 'duplicate'; runId: string; sessionBound?: boolean }
    | { outcome: 'refused'; reason: string; question?: QuestionSource }
    | {
        /** Accepted for deferred adoption by the fenced SessionScheduler. */
        outcome: 'deferred';
        reason: string;
      }
  >;

  cancelRun(tenantId: string, runId: string): Promise<boolean>;
  revalidateRun?(
    tenantId: string,
    runId: string
  ): Promise<{ ok: true } | { ok: false; reason: string }>;

  /** Ledger fact for delegation recovery. Optional so ports without a
   * run reader still typecheck; absence is reported honestly, never guessed. */
  runStatus?(
    tenantId: string,
    runId: string
  ): Promise<{
    status: string;
    sessionId?: string;
    sourceInputSeq?: number;
    /** The input a continuation run answers. */
    answeringInputSeq?: number;
    principalId?: string;
    output?: unknown;
    failure?: { code: string; message: string } | null;
  } | null>;

  /** Whether the Run may act while the Session queue is held: it claimed the
   * message the user sent now, or descends from a Run that did. */
  releasedFromHeldQueue?(tenantId: string, sessionId: string, runId: string): Promise<boolean>;
}

export interface SessionServiceOptions {
  store: SessionStore;
  admission: SessionAdmissionStore;
  execution: SessionExecutionPort;
  defaultAgent?: (
    tenantId: string,
    sessionId: string,
    userId: string
  ) => Promise<{ agentId: string; agentInstallationId: string } | null>;
  /** Current application authority, supplied by the host for all entry paths. */
  application?: {
    withPermissions<T>(
      principal: { tenantId: string; userId: string },
      permissions: readonly (
        'sessions.read' | 'sessions.create' | 'sessions.send' | 'sessions.manage'
      )[],
      task: () => Promise<T>
    ): Promise<T>;
  };
  /** Host diagnostics only; never publish raw execution errors into the Session. */
  onDeliveryError?: (
    error: unknown,
    input: { tenantId: string; sessionId: string; inputId: string }
  ) => void;
  draftTtlMs?: number;
  now?: () => Date;
  /** Kicked after a run intent lands (the app wires this to the pump). */
  kick?: () => void;
  /** Nonblocking background work after a new human input is durably accepted. */
  onInputAccepted?: (
    scope: { tenantId: string },
    sessionId: string,
    input: {
      inputId: string;
      inputSeq: number;
      actor: SessionActorRef;
      text: string;
      /** Public names of the plugins the person attached, as the timeline shows them. */
      plugins?: readonly string[];
      /** The same plugins as selected, for host-side context only; never shown or recorded. */
      selections?: readonly SessionPluginSelection[];
    }
  ) => void;
  /** G1: fan a multi-agent input's selection out to per-agent delegations
   *  once its mainline run intent is durable (wired to SessionDelegation's
   *  fanoutAgentSelections, which derives workspaceId from the session row).
   *  Best-effort here — the advance pass converges anything a crash between
   *  run submit and fan-out leaves behind. */
  fanoutAgents?: (
    scope: { tenantId: string },
    sessionId: string,
    hint: { inputId: string; mainlineRunId: string }
  ) => Promise<void>;
  /** Session commands enabled for a human submitter. When supplied by the
   *  host, a leading enabled command routes the input (see
   *  `parseLeadingSessionCommand`); a host without session commands leaves the
   *  text untouched. */
  leadingCommands?: (
    actor: {
      tenantId: string;
      userId: string;
    },
    text: string
  ) => Promise<readonly SessionCommandDefinition[]>;
}

/** What the goal engine supplies to submission: a natural goal starts from the person's accepted text. */
export interface SessionGoalHooks {
  launchGoal(
    scope: { tenantId: string },
    actor: SessionActorRef,
    sessionId: string,
    source: { inputId: string; inputSeq: number },
    objective: string,
    execution: SessionGoalExecution,
    budget?: SessionModelBudget
  ): Promise<{ id: string }>;
  pauseForStop(scope: { tenantId: string }, sessionId: string): Promise<void>;
}

type RoutedSubmission =
  | { input: SubmitBody; goal?: undefined }
  | { input: SubmitBody; goal: { objective: string; hooks: SessionGoalHooks } };

export type SubmitBody = {
  budget?: SessionModelBudget | undefined;
  retryRunId?: string | undefined;
  submissionToken: string;
  reviewedPlan?: SessionPlanReference | undefined;
  sessionId?: string | undefined;
  projectId?: string | undefined;
  kind: 'advance' | 'steer' | 'queue' | 'context';
  targetRunId?: string | undefined;
  expectedControlRevision?: number | undefined;
  discussionPolicyRevision?: number | undefined;
  discussionReference?: import('@keeco/contracts').SessionDiscussionReference | undefined;
  text?: string | undefined;
  content?: unknown | undefined;
  attachmentVersionIds?: string[] | undefined;
  /** Omitted keeps the ordinary host session-plugin defaults. An explicit
   *  empty list on a `queue` turn is its own plugin admission: no host
   *  defaults, no on-demand plugin context, and no session-plugin tools
   *  inherited from the target run (agent/debug/workflow keep their sealed binding). */
  plugins?: SessionPluginSelection[] | undefined;
  connectors?: SessionConnectorSelection[] | undefined;
  skills?: { skillId: string; revisionId: string }[] | undefined;
  modelId?: string | undefined;
  externalAgent?: import('@keeco/contracts').ExternalAgentSelection | undefined;
  externalProjectGrantId?: string | undefined;
  agentId?: string | undefined;
  agentInstallationId?: string | undefined;
  agentInstallationRevisionId?: string | undefined;
  agentDebug?: import('@keeco/contracts').AgentSessionDebugReference | undefined;
  /** G1: multi-agent selection — one delegation child per entry under this
   *  input's mainline run; per-agent execution options ride the child. */
  agents?:
    | {
        agentId: string;
        installationId?: string | undefined;
        installationRevisionId?: string | undefined;
        executionOptions?: SessionExecutionOptions | undefined;
      }[]
    | undefined;
  knowledgeBaseIds?: string[] | undefined;
  documentReferences?: SessionDocumentReference[] | undefined;
  resourceReferences?: { resourceId: string; versionRef: string }[] | undefined;
  runtimeMode?: { id: string; revision: string } | undefined;
  executionOptions?: SessionExecutionOptions | undefined;
  /** Trusted provenance a host entry supplies when IT moves a message to
   *  another session (KeeBot handoff); never part of the public request
   *  schema and never read from a body. */
  handoffOrigin?: { sourceSessionId: string } | undefined;
};

export type ServiceSubmitResult =
  | {
      ok: true;
      sessionId: string;
      inputId: string;
      inputSeq: number;
      disposition: string;
      cursor: string;
      /** True when this token was seen before: the stored receipt replayed
       * (US11 channel entry maps it to created=false, legacy redelivery). */
      replayed: boolean;
      /** The natural goal this input started, when a leading /goal carried it. */
      goalId?: string;
    }
  | { ok: false; code: string; status: number; message: string };

export type ControlBody = {
  controlToken: string;
  action: SessionControlAction;
  targetRunId?: string;
  expectedControlRevision?: number | undefined;
  inputId?: string | undefined;
  text?: string | undefined;
  /** reorder_queued: the message this one precedes; null is the end of the queue. */
  beforeInputId?: string | null | undefined;
  scope?: 'session' | 'run' | undefined;
};

export type ControlResult =
  | { ok: true; outcome: string; runId: string | null; controlRevision: number; stopEpoch: number }
  | { ok: false; code: string; status: number; message: string; controlRevision?: number };

type SessionControlAction = import('./admission.js').SessionControlIntent['action'];
/** Controls that order or release the user's own queued messages. */
const QUEUED_INPUT_ACTIONS: readonly SessionControlAction[] = [
  'cancel_queued',
  'edit_queued',
  'steer_queued',
  'send_queued',
  'reorder_queued'
];
/** Controls that send new visible work, so they need the Sessions application. */
const SENDING_ACTIONS: readonly SessionControlAction[] = [
  'continue',
  'edit_queued',
  'steer_queued',
  'send_queued',
  'reorder_queued'
];

const DEFAULT_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export class SessionService {
  private readonly store: SessionStore;
  private readonly admission: SessionAdmissionStore;
  private readonly execution: SessionExecutionPort;
  private readonly defaultAgent: SessionServiceOptions['defaultAgent'];
  private readonly draftTtlMs: number;
  private readonly now: () => Date;
  private readonly kick: () => void;
  private readonly fanoutAgents: SessionServiceOptions['fanoutAgents'];
  private readonly onInputAccepted: SessionServiceOptions['onInputAccepted'];
  private readonly application: SessionServiceOptions['application'];
  private readonly onDeliveryError: SessionServiceOptions['onDeliveryError'];
  private readonly leadingCommands: SessionServiceOptions['leadingCommands'];
  private goals: SessionGoalHooks | undefined;

  constructor(options: SessionServiceOptions) {
    this.store = options.store;
    this.admission = options.admission;
    this.execution = options.execution;
    this.defaultAgent = options.defaultAgent;
    this.draftTtlMs = options.draftTtlMs ?? DEFAULT_DRAFT_TTL_MS;
    this.now = options.now ?? (() => new Date());
    this.kick = options.kick ?? (() => undefined);
    this.fanoutAgents = options.fanoutAgents;
    this.onInputAccepted = options.onInputAccepted;
    this.application = options.application;
    this.onDeliveryError = options.onDeliveryError;
    this.leadingCommands = options.leadingCommands;
  }

  attachGoals(goals: SessionGoalHooks): void {
    this.goals = goals;
  }

  /** A goal round that is due again needs the pump now; a host tick alone would keep it waiting. */
  nudge(): void {
    this.kick();
  }

  /** Top-level routing: a leading enabled session command decides how a fresh human turn is carried out; the receipt digest stays over the request as sent, so a retry replays the same admission. */
  private async routeLeadingCommand(
    scope: { tenantId: string },
    actor: SessionActorRef,
    body: SubmitBody
  ): Promise<RoutedSubmission | Extract<ServiceSubmitResult, { ok: false }> | undefined> {
    if (
      !this.leadingCommands ||
      actor.type !== 'human' ||
      (body.kind !== 'advance' && body.kind !== 'queue') ||
      typeof body.text !== 'string' ||
      !body.text.trimStart().startsWith('/') ||
      !mirrorsOwnText(body) ||
      body.reviewedPlan ||
      body.discussionReference ||
      body.retryRunId
    )
      return undefined;
    const command = parseLeadingSessionCommand(
      body.text,
      await this.leadingCommands({ tenantId: scope.tenantId, userId: actor.id }, body.text)
    );
    if (!command) return undefined;
    if (command.type === 'task-mode') {
      if (!command.argument)
        return argumentRequired('请在命令后写下要处理的内容，例如“/plan 梳理登录流程”。');
      return { input: routedInput(body, body.kind, command.argument, command.mode) };
    }
    // Local commands and goal controls create no input; the composer carries them out.
    if (command.type !== 'goal' || command.control || !this.goals)
      return {
        ok: false,
        code: 'session_command_client_required',
        status: 422,
        message: '此命令需要在输入框中发送才能执行。'
      };
    if (!command.argument)
      return argumentRequired('请在命令后写下要达成的目标，例如“/goal 完成登录页并通过自测”。');
    if (
      body.externalAgent ||
      body.externalProjectGrantId ||
      body.agentDebug ||
      body.agents?.length ||
      body.documentReferences?.length
    )
      return {
        ok: false,
        code: 'session_command_incompatible_selection',
        status: 422,
        message: '目标请使用原生助手或智能体；文档修改选区和外部智能体请先单独发送。'
      };
    if (body.sessionId) {
      const session = await this.store.getSession(scope, body.sessionId);
      if (session?.lifecycle === 'open' && session.dispatchPaused)
        return {
          ok: false,
          code: 'goal_launch_refused',
          status: 422,
          message: '会话已暂停，请先继续会话再设置目标。'
        };
    }
    return {
      input: routedInput(body, 'context', command.argument, 'execute'),
      goal: { objective: command.argument, hooks: this.goals }
    };
  }

  private async withApplication<T>(
    scope: { tenantId: string },
    actor: SessionActorRef,
    permissions: readonly (
      'sessions.read' | 'sessions.create' | 'sessions.send' | 'sessions.manage'
    )[],
    task: () => Promise<T>,
    application = this.application
  ): Promise<T> {
    if (!application) return task();
    const represented = (actor.authorityCeiling as { onBehalfOf?: { userId?: unknown } } | null)
      ?.onBehalfOf?.userId;
    const userId = actor.type === 'human' ? actor.id : represented;
    if (typeof userId !== 'string' || !userId)
      throw new SessionError('permission_denied', '会话权限主体缺失。');
    return application.withPermissions({ tenantId: scope.tenantId, userId }, permissions, task);
  }

  // ---- Drafts and submission status (T1 entry) --------------------------------

  async createDraft(
    tenantId: string,
    actor: SessionActorRef
  ): Promise<{
    draftId: string;
    submissionToken: string;
    expiresAt: string;
  }> {
    const draft = await this.admission.createDraft(tenantId, actor.id, this.draftTtlMs, this.now());
    return {
      draftId: draft.draftId,
      submissionToken: draft.submissionToken,
      expiresAt: draft.expiresAt.toISOString()
    };
  }

  async submissionStatus(
    tenantId: string,
    actorId: string,
    token: string
  ): Promise<
    | {
        status: 'accepted' | 'pending' | 'not_accepted';
        sessionId?: string;
        inputId?: string;
        reason?: string;
      }
    | { status: 'not_found' }
  > {
    const existing = await this.admission.getSubmission(tenantId, actorId, token);
    if (existing) return existing;
    if (await this.admission.draftIsLive(tenantId, actorId, token, this.now())) {
      return { status: 'pending' };
    }
    // A concurrent admission can commit its receipt and consume the draft between the two reads.
    const committed = await this.admission.getSubmission(tenantId, actorId, token);
    return committed ?? { status: 'not_found' };
  }

  /** Reconcile a persisted stop after process loss; cancellation is idempotent. */
  async reconcileStopped(scope: { tenantId: string }, sessionId: string): Promise<void> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session?.dispatchPaused) return;
    for (const runId of await this.admission.liveRuns(scope, sessionId, session.stopEpoch)) {
      await this.execution.cancelRun(scope.tenantId, runId);
    }
  }

  /** A task the user sent now continues while its queue stays held: its answer
   * leaves the queue like the message did, and only when it still waits. */
  async releaseHeldInput(
    scope: { tenantId: string },
    sessionId: string,
    inputId: string
  ): Promise<boolean> {
    const released = await this.admission.releaseQueuedInput?.(
      scope,
      sessionId,
      inputId,
      this.now()
    );
    if (released) this.kick();
    return released === true;
  }

  /** Covers already-running calls after membership or delegation revocation. */
  async reconcileAuthorization(scope: { tenantId: string }, sessionId: string): Promise<void> {
    if (!this.execution.revalidateRun) return;
    for (const runId of await this.admission.liveRuns(scope, sessionId)) {
      const authorization = await this.execution.revalidateRun(scope.tenantId, runId);
      if (authorization.ok) continue;
      await this.execution.cancelRun(scope.tenantId, runId);
      await this.store.appendEvents(scope, sessionId, [
        {
          eventId: `run:${runId}:authorization-revoked`,
          type: 'run.authorization_revoked',
          source: { kind: 'run', id: runId, eventId: `run:${runId}:authorization-revoked` },
          actor: { type: 'service', id: 'session-authorization' },
          payload: { runId, reason: authorization.reason },
          occurredAt: this.now()
        }
      ]);
    }
  }

  planForReview(scope: { tenantId: string }, actor: SessionActorRef, sessionId: string) {
    return this.withApplication(scope, actor, ['sessions.read'], () =>
      readPlanForReview(
        { store: this.store, admission: this.admission, execution: this.execution },
        scope,
        actor,
        sessionId
      )
    );
  }

  /** Task mode of the turn an input opens or continues; an answer keeps the mode of the turn that asked. */
  turnTaskMode(scope: { tenantId: string }, input: SessionInputRecord, historyFromInputSeq = 0) {
    return turnTaskModeOf(
      { admission: this.admission, execution: this.execution },
      scope,
      input,
      historyFromInputSeq
    );
  }

  private async withDefaultAgent(
    scope: { tenantId: string },
    actor: SessionActorRef,
    body: SubmitBody
  ): Promise<SubmitBody> {
    if (
      !this.defaultAgent ||
      !body.sessionId ||
      actor.type !== 'human' ||
      body.agentId ||
      body.agents?.length ||
      body.externalAgent ||
      body.agentDebug ||
      body.retryRunId
    )
      return body;
    const agent = await this.defaultAgent(scope.tenantId, body.sessionId, actor.id);
    return agent ? { ...body, ...agent } : body;
  }

  // ---- Submit ---------------------------------------------------------------

  async submit(
    scope: { tenantId: string; workspaceId: string },
    actor: SessionActorRef,
    body: SubmitBody,
    application = this.application,
    onScheduled?: (receipt: Extract<ServiceSubmitResult, { ok: true }>) => void
  ): Promise<ServiceSubmitResult> {
    return this.submitAuthorized(scope, actor, body, application, onScheduled);
  }

  private async submitAuthorized(
    scope: { tenantId: string; workspaceId: string },
    actor: SessionActorRef,
    body: SubmitBody,
    application: SessionServiceOptions['application'],
    onScheduled?: (receipt: Extract<ServiceSubmitResult, { ok: true }>) => void
  ): Promise<ServiceSubmitResult> {
    const represented = (actor.authorityCeiling as { onBehalfOf?: { userId?: string } } | undefined)
      ?.onBehalfOf?.userId;
    if (body.sessionId && (actor.type === 'human' || represented)) {
      const members = await this.store.listMemberships(scope, body.sessionId);
      const role = effectiveRole(members, 'human', represented ?? actor.id);
      if (!role || !roleAllows(role, 'input.submit')) {
        return {
          ok: false,
          code: 'permission_denied',
          status: 403,
          message: '无权向该会话发送内容。'
        };
      }
    }
    if (
      body.budget !== undefined &&
      (actor.type !== 'human' ||
        (body.kind !== 'advance' && body.kind !== 'queue') ||
        body.externalAgent ||
        body.agentDebug ||
        body.targetRunId ||
        body.retryRunId ||
        (actor.authorityCeiling as { continuationRunId?: string } | null)?.continuationRunId ||
        !sessionModelBudgetSchema.safeParse(body.budget).success)
    )
      return {
        ok: false,
        code: 'model_budget_unsupported',
        status: 422,
        message: '只能为新发起的原生任务设置模型预算。'
      };
    if (
      body.kind === 'steer' &&
      (body.executionOptions ||
        body.modelId ||
        body.agentId ||
        body.agents?.length ||
        body.plugins?.length ||
        body.connectors?.length ||
        body.skills?.length ||
        body.knowledgeBaseIds?.length ||
        body.resourceReferences?.length ||
        body.documentReferences?.length ||
        body.runtimeMode)
    )
      return {
        ok: false,
        code: 'steer_execution_options_unsupported',
        status: 422,
        message: '更改执行选项的内容请作为下一轮发送。'
      };
    // WP09 §10.3 step 4: steer inputs carry attachments (附图) and target
    // annotations (元素标注). The annotations block is validated HERE — the
    // delivery seam renders exactly the validated marks; a malformed block
    // never reaches a run. Attachments ride the input row and are prepared
    // owner-scoped at the delivery seam.
    if (body.kind === 'steer' && validateSteerAnnotations(body.content) === null)
      return {
        ok: false,
        code: 'steer_annotations_invalid',
        status: 422,
        message: '目标标注格式不正确，请重新标注后发送。'
      };
    if (body.kind === 'steer' && body.content !== undefined && body.content !== null) {
      const text = steerTextOf(body.content);
      if (!text && (validateSteerAnnotations(body.content) ?? []).length === 0)
        return {
          ok: false,
          code: 'steer_content_invalid',
          status: 422,
          message: '运行中补充内容需要文本或目标标注。'
        };
    }
    if (body.kind === 'context' && body.documentReferences?.length)
      return {
        ok: false,
        code: 'document_context_unsupported',
        status: 422,
        message: '文档修改引用请作为下一轮发送。'
      };
    const review = body.discussionReference?.kind === 'review';
    if (
      review &&
      (!body.agentId ||
        (body.kind !== 'advance' && body.kind !== 'queue') ||
        !body.text?.trim() ||
        body.content !== undefined ||
        body.executionOptions?.taskMode !== 'ask' ||
        body.reviewedPlan ||
        body.retryRunId ||
        body.targetRunId ||
        body.externalAgent ||
        body.agentDebug ||
        body.agents?.length ||
        body.attachmentVersionIds?.length ||
        body.plugins?.length ||
        body.connectors?.length ||
        body.skills?.length ||
        body.knowledgeBaseIds?.length ||
        body.resourceReferences?.length ||
        body.documentReferences?.length ||
        body.runtimeMode)
    ) {
      return {
        ok: false,
        code: 'invalid_discussion_review',
        status: 422,
        message: '请选择一条成员发言和一个智能体，写下本次核对的问题。'
      };
    }
    if (
      (body.discussionPolicyRevision !== undefined || body.discussionReference !== undefined) &&
      (!body.sessionId ||
        (!review && body.kind !== 'context') ||
        actor.type !== 'human' ||
        body.discussionPolicyRevision === undefined)
    ) {
      return {
        ok: false,
        code: 'invalid_discussion',
        status: 422,
        message: '参与方发言需要已打开的共同会话。'
      };
    }
    const submissionFacts = {
      token: body.submissionToken,
      sessionId: body.sessionId ?? null,
      ...(body.handoffOrigin ? { handoffOrigin: body.handoffOrigin } : {}),
      ...(body.projectId ? { projectId: body.projectId } : {}),
      kind: body.kind,
      targetRunId: body.targetRunId ?? null,
      ...(body.retryRunId ? { retryRunId: body.retryRunId } : {}),
      expectedControlRevision: body.expectedControlRevision ?? null,
      ...(body.discussionReference ? { discussionReference: body.discussionReference } : {}),
      ...(body.discussionPolicyRevision !== undefined
        ? { discussionPolicyRevision: body.discussionPolicyRevision }
        : {}),
      content: body.content ?? body.text ?? null,
      attachmentVersionIds: body.attachmentVersionIds ?? [],
      // Older clients sent an empty applications list and treated omitted/empty
      // plugins alike. Keep omitted (`null`) and explicit empty (`'none'`)
      // distinct from both each other and legacy `[]` receipts.
      applications: undefined,
      plugins:
        body.plugins === undefined ? null : body.plugins.length === 0 ? 'none' : body.plugins,
      connectors: body.connectors ?? [],
      skills: body.skills ?? [],
      modelId: body.modelId ?? null,
      ...(body.externalAgent ? { externalAgent: body.externalAgent } : {}),
      ...(body.externalProjectGrantId
        ? { externalProjectGrantId: body.externalProjectGrantId }
        : {}),
      agentId: body.agentId ?? null,
      ...(body.agentInstallationId ? { agentInstallationId: body.agentInstallationId } : {}),
      ...(body.agentInstallationRevisionId
        ? { agentInstallationRevisionId: body.agentInstallationRevisionId }
        : {}),
      ...(body.agentDebug ? { agentDebug: body.agentDebug } : {}),
      agents: body.agents ?? null,
      knowledgeBaseIds: body.knowledgeBaseIds ?? [],
      resourceReferences: body.resourceReferences ?? [],
      ...(body.documentReferences?.length ? { documentReferences: body.documentReferences } : {}),
      runtimeMode: body.runtimeMode ?? null,
      ...(body.budget ? { budget: body.budget } : {}),
      executionOptions: body.executionOptions ?? null,
      ...(body.reviewedPlan ? { reviewedPlan: body.reviewedPlan } : {})
    };
    const payloadDigest = digestOf(submissionFacts);

    // Preflight admission BEFORE consuming anything: a refusal leaves the
    // draft usable and writes no session facts.
    const prior = await this.admission.getSubmission(
      scope.tenantId,
      actor.id,
      body.submissionToken
    );
    const routed =
      prior?.status === 'accepted' ? undefined : await this.routeLeadingCommand(scope, actor, body);
    if (routed && 'ok' in routed) return routed;
    const input = routed?.input ?? body;
    const goalLaunch = routed?.goal;
    let prompt = promptOf(input);
    const admit = <T>(task: () => Promise<T>) =>
      prior?.status === 'accepted'
        ? task()
        : this.withApplication(
            scope,
            actor,
            body.discussionReference || body.retryRunId
              ? ['sessions.read', 'sessions.send']
              : body.sessionId
                ? ['sessions.send']
                : ['sessions.create', 'sessions.send'],
            task,
            application
          );
    if (review && prior?.status !== 'accepted') {
      if (!this.admission.reviewTargetPolicy || !this.admission.readDiscussionReview)
        return {
          ok: false,
          code: 'discussion_review_unavailable',
          status: 422,
          message: '当前宿主无法核验这条发言的执行权限。'
        };
      const policy = await admit(() =>
        this.admission.reviewTargetPolicy!(
          scope.tenantId,
          body.sessionId!,
          actor.id,
          body.discussionReference!.inputId
        )
      );
      if (policy === null) return this.mapAccept({ outcome: 'discussion_reference_changed' });
      if (policy !== body.discussionPolicyRevision)
        return this.mapAccept({ outcome: 'discussion_audience_changed' });
    }
    // Durable replay remains the original admission transaction's decision;
    // no new input or dispatch can happen on an accepted token.
    let reviewedPlan: SessionPlanReview | undefined;
    let recoveredReview:
      { inputId: string; policyRevision: number; originalRequestId: string } | undefined;
    if (body.reviewedPlan && prior?.status !== 'accepted') {
      if (
        !body.sessionId ||
        body.kind !== 'advance' ||
        actor.type !== 'human' ||
        body.executionOptions?.taskMode !== 'execute'
      )
        return {
          ok: false,
          code: 'plan_review_invalid',
          status: 422,
          message: '请在同一会话中以执行方式确认方案。'
        };
      const current = await this.planForReview(scope, actor, body.sessionId);
      if (
        !current ||
        !Object.entries(current.reference).every(
          ([key, value]) => body.reviewedPlan?.[key as keyof SessionPlanReference] === value
        )
      )
        return {
          ok: false,
          code: 'plan_review_stale',
          status: 409,
          message: '方案或会话已变化，请重新审阅后执行。'
        };
      reviewedPlan = current;
      prompt = reviewedPlanPrompt(prompt, current);
    }
    let debugRunLimit: number | undefined;
    let acceptedActor: SessionActorRef = {
      ...actor,
      authorityCeiling: {
        ...(actor.authorityCeiling && typeof actor.authorityCeiling === 'object'
          ? actor.authorityCeiling
          : {}),
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        ...(reviewedPlan ? { reviewedPlan } : {})
      }
    };
    if (input.kind !== 'context' && prior?.status !== 'accepted') {
      if (input.kind === 'advance' || input.kind === 'queue')
        body = await admit(() => this.withDefaultAgent(scope, actor, body));
      const continuationRunId = (acceptedActor.authorityCeiling as { continuationRunId?: string })
        .continuationRunId;
      const preflight = await admit(() =>
        this.execution.preflight({
          kind: body.kind,
          idempotencyKey: `session-preflight:${body.submissionToken}`,
          prompt,
          actor: acceptedActor,
          ...(input.budget ? { budget: input.budget } : {}),
          ...(continuationRunId ? { continuationRunId } : {}),
          ...(body.retryRunId ? { retryRunId: body.retryRunId } : {}),
          ...(body.plugins === undefined ? {} : { plugins: body.plugins }),
          ...(body.attachmentVersionIds?.length
            ? { attachmentVersionIds: body.attachmentVersionIds }
            : {}),
          ...(body.connectors?.length ? { connectors: body.connectors } : {}),
          ...(body.skills?.length ? { skills: body.skills } : {}),
          ...(body.sessionId ? { sessionId: body.sessionId } : {}),
          ...(input.executionOptions ? { executionOptions: input.executionOptions } : {}),
          ...(body.modelId ? { modelId: body.modelId } : {}),
          ...(body.externalAgent ? { externalAgent: body.externalAgent } : {}),
          ...(body.externalProjectGrantId
            ? { externalProjectGrantId: body.externalProjectGrantId }
            : {}),
          ...(body.agentId ? { agentId: body.agentId } : {}),
          ...(body.agentInstallationId ? { agentInstallationId: body.agentInstallationId } : {}),
          ...(body.agentInstallationRevisionId
            ? { agentInstallationRevisionId: body.agentInstallationRevisionId }
            : {}),
          ...(body.agentDebug ? { agentDebug: body.agentDebug } : {}),
          ...(body.agents?.length
            ? {
                agents: body.agents.map(({ agentId, installationId, installationRevisionId }) => ({
                  agentId,
                  ...(installationId ? { installationId } : {}),
                  ...(installationRevisionId ? { installationRevisionId } : {})
                }))
              }
            : {}),
          ...(body.knowledgeBaseIds?.length ? { knowledgeBaseIds: body.knowledgeBaseIds } : {}),
          ...(body.documentReferences?.length
            ? { documentReferences: body.documentReferences }
            : {}),
          ...(body.resourceReferences?.length
            ? { resourceReferences: body.resourceReferences }
            : {}),
          ...(body.runtimeMode ? { runtimeMode: body.runtimeMode } : {}),
          ...(body.targetRunId ? { targetRunId: body.targetRunId } : {})
        })
      );
      if (!preflight.ok) {
        if (continuationRunId && preflight.reason === 'unknown_side_effect')
          return {
            ok: false,
            code: preflight.reason,
            status: 409,
            message: unconfirmedQuestionMessage
          };
        if (preflight.reason === 'agent_selection_unauthorized')
          return {
            ok: false,
            code: preflight.reason,
            status: 403,
            message: '当前身份无法使用这个智能体，请重新选择。'
          };
        if (preflight.reason === 'discussion_review_origin_required')
          return {
            ok: false,
            code: 'discussion_review_origin_required',
            status: 409,
            message: '请从受托核对的原发言重新委托，以使用当前版本和参与方权限。'
          };
        if (body.documentReferences?.length) {
          const stale = preflight.reason === 'document_selection_stale';
          const forbidden = preflight.reason === 'document_selection_not_authorized';
          return {
            ok: false,
            code: stale
              ? 'document_selection_stale'
              : forbidden
                ? 'document_selection_not_authorized'
                : 'document_collaboration_unavailable',
            status: stale ? 409 : forbidden ? 403 : 422,
            message: stale
              ? '文档已更新，请重新选择需要修改的内容。修改要求已保留。'
              : forbidden
                ? '这份文档已不可访问，请检查文件权限。'
                : '无法提交文档修改，请使用默认助手并确认文档工具可用。'
          };
        }
        // Missing authority/configuration cannot recover by retrying the same
        // sealed continuation. Infrastructure/model outages retain the bounded
        // answer-recovery retry path instead.
        const continuationRefused =
          !!continuationRunId &&
          ([
            'missing_service',
            'service_execution_grant_required',
            'continuation_not_authorized',
            'delegation_parent_not_authorized',
            'target_not_authorized',
            'runtime_mode_unavailable_or_changed',
            'missing_execution_binding',
            'invalid_execution_binding',
            'principal_missing',
            'unknown_capability',
            'account_disabled',
            'release_revoked',
            'installation_uninstalled',
            'agent_pin_drift',
            'model_parameters_invalid',
            'model_parameter_profile_drift',
            'model_route_drift',
            'plugin_operation_revoked',
            'skill_revoked',
            'skill_selection_unauthorized',
            'skill_plugin_unavailable',
            'graph_semantics_unsupported',
            'binding_digest_drift',
            'history_invalid',
            'history_access_denied',
            'history_drift',
            'credential_revoked',
            'account_scope_narrowed'
          ].includes(preflight.reason) ||
            preflight.reason.endsWith('_not_authorized') ||
            preflight.reason.endsWith('_authorization_changed'));
        return {
          ok: false,
          code: continuationRefused
            ? 'continuation_authorization_unavailable'
            : preflight.reason === 'steer_not_supported'
              ? 'steer_not_supported'
              : preflight.reason === 'debug_quota_exceeded'
                ? 'debug_quota_exceeded'
                : 'model_admission_refused',
          status: continuationRefused ? 403 : 422,
          message:
            preflight.reason === 'recovery_not_authorized'
              ? '暂时不能继续此任务。请刷新执行记录；结果尚未确认的操作需先完成核对，已保存的文档仍保留。'
              : preflight.reason === 'skill_plugin_unavailable'
                ? '所需插件未启用，无法使用该技能。'
                : preflight.reason === 'debug_quota_exceeded'
                  ? '调试任务并发已达上限，请等待正在运行的调试完成或稍后重试。'
                  : preflight.reason === 'session_command_requires_next_turn'
                    ? '创建命令需要作为下一轮发送，请将发送模式设为排队。'
                    : preflight.reason === 'session_command_requires_default_assistant'
                      ? '创建命令由会话助手执行，请移除当前智能体选择后重试。'
                      : preflight.reason
        };
      }
      debugRunLimit = preflight.debugRunLimit;
      recoveredReview = preflight.recoveredReview;
      acceptedActor = {
        ...acceptedActor,
        authorityCeiling: {
          ...(acceptedActor.authorityCeiling as Record<string, unknown>),
          ...(preflight.recoveryRunId
            ? {
                recoveryRunId: preflight.recoveryRunId,
                continuationRunId: preflight.recoveryRunId
              }
            : {}),
          // Only the options the submitter actually sent join the DURABLE
          // ceiling (S04/S13 fidelity: the queued input keeps the actor's
          // original authority shape) — an omitted selection stays omitted,
          // exactly like executionBinding below.
          ...(preflight.executionOptions || input.executionOptions
            ? { executionOptions: preflight.executionOptions ?? input.executionOptions }
            : {}),
          ...(body.externalAgent ? { externalAgent: body.externalAgent } : {}),
          ...(body.externalProjectGrantId
            ? { externalProjectGrantId: body.externalProjectGrantId }
            : {}),
          ...(input.budget ? { modelBudget: input.budget } : {}),
          ...(review
            ? {
                discussionReview: {
                  inputId: body.discussionReference!.inputId,
                  policyRevision: body.discussionPolicyRevision
                }
              }
            : {}),
          ...(recoveredReview ? { discussionReview: recoveredReview } : {}),
          ...(body.agents === undefined ? {} : { agentSelection: body.agents }),
          ...(preflight.executionBinding === undefined
            ? {}
            : { executionBinding: preflight.executionBinding }),
          ...(preflight.modelRoute ? { modelRoute: preflight.modelRoute } : {}),
          ...(preflight.pluginHistory?.length ? { pluginHistory: preflight.pluginHistory } : {}),
          ...(preflight.commandBinding === undefined
            ? {}
            : { commandBinding: preflight.commandBinding }),
          ...(preflight.referenceContext === undefined
            ? {}
            : { referenceContext: preflight.referenceContext }),
          ...(preflight.documentReferences === undefined
            ? {}
            : { documentReferences: preflight.documentReferences }),
          ...(preflight.resourceReferences === undefined
            ? {}
            : { resourceReferences: preflight.resourceReferences }),
          ...(preflight.runtimeMode ? { runtimeMode: preflight.runtimeMode } : {})
        }
      };
    }

    const accepted = await admit(() =>
      this.admission.accept({
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        actor: acceptedActor,
        ...(body.reviewedPlan ? { reviewedPlan: body.reviewedPlan } : {}),
        ...(debugRunLimit === undefined ? {} : { debugRunLimit }),
        submissionToken: body.submissionToken,
        payloadDigest,
        ...(prior?.status === 'accepted'
          ? {
              legacyAcceptedDigests: [
                digestOf({
                  ...submissionFacts,
                  applications: undefined,
                  plugins: body.plugins ?? []
                }),
                digestOf({
                  ...submissionFacts,
                  applications: [],
                  plugins: body.plugins ?? []
                })
              ]
            }
          : {}),
        ...(body.sessionId === undefined ? {} : { sessionId: body.sessionId }),
        ...(body.projectId ? { projectId: body.projectId } : {}),
        kind: input.kind,
        ...(body.targetRunId === undefined ? {} : { targetRunId: body.targetRunId }),
        ...(body.discussionReference ? { discussionReference: body.discussionReference } : {}),
        ...(body.discussionPolicyRevision !== undefined
          ? { discussionPolicyRevision: body.discussionPolicyRevision }
          : {}),
        ...(recoveredReview
          ? {
              discussionReference: { kind: 'review' as const, inputId: recoveredReview.inputId },
              discussionPolicyRevision: recoveredReview.policyRevision
            }
          : {}),
        ...(body.expectedControlRevision === undefined
          ? {}
          : { expectedControlRevision: body.expectedControlRevision }),
        content: input.content ?? input.text ?? null,
        ...(body.attachmentVersionIds === undefined
          ? {}
          : { attachmentVersionIds: body.attachmentVersionIds }),
        ...(body.handoffOrigin ? { handoffOrigin: body.handoffOrigin } : {}),
        now: this.now()
      })
    );
    const mapped = this.mapAccept(accepted);
    if (!mapped.ok) return mapped;
    if (accepted.outcome === 'replay') return this.replayedGoal(scope, actor, body, mapped);
    if (goalLaunch)
      return this.startGoal(scope, actor, mapped, goalLaunch.hooks, goalLaunch.objective, body);
    if (!debugAgentOf(acceptedActor.authorityCeiling))
      this.onInputAccepted?.(scope, mapped.sessionId, {
        inputId: mapped.inputId,
        inputSeq: mapped.inputSeq,
        actor: acceptedActor,
        text: prompt,
        plugins: (inputPluginHistory(acceptedActor.authorityCeiling).plugins ?? []).map(
          (plugin) => plugin.name
        ),
        selections: body.plugins ?? []
      });

    if (mapped.disposition === 'scheduled') onScheduled?.(mapped);

    // Delivery happens AFTER the durable accept: submit the run intent and
    // bind it as the session's mainline run.
    if (mapped.disposition === 'scheduled' || mapped.disposition === 'steer_pending') {
      await this.deliver(
        scope,
        acceptedActor,
        {
          sessionId: mapped.sessionId,
          inputId: mapped.inputId,
          prompt,
          kind: input.kind,
          ...(body.targetRunId ? { targetRunId: body.targetRunId } : {})
        },
        application
      );
    }
    return mapped;
  }

  /** A retry answers with the stored receipt; a goal it should have started is healed here. */
  private async replayedGoal(
    scope: { tenantId: string },
    actor: SessionActorRef,
    body: SubmitBody,
    receipt: Extract<ServiceSubmitResult, { ok: true }>
  ): Promise<ServiceSubmitResult> {
    const goals = this.goals;
    if (!goals || !this.leadingCommands || actor.type !== 'human' || typeof body.text !== 'string')
      return receipt;
    const command = parseLeadingSessionCommand(
      body.text,
      await this.leadingCommands({ tenantId: scope.tenantId, userId: actor.id }, body.text)
    );
    if (command?.type !== 'goal' || command.control) return receipt;
    const stored = await this.admission.getInput(scope, receipt.sessionId, receipt.inputId);
    // Text accepted before this command could route it stays an ordinary turn.
    if (stored?.kind !== 'context') return receipt;
    return this.startGoal(scope, actor, receipt, goals, command.argument, body);
  }

  /** The objective already sits in the session as context; a failed launch leaves it there for the retry. */
  private async startGoal(
    scope: { tenantId: string },
    actor: SessionActorRef,
    receipt: Extract<ServiceSubmitResult, { ok: true }>,
    hooks: SessionGoalHooks,
    objective: string,
    body: SubmitBody
  ): Promise<ServiceSubmitResult> {
    try {
      const { id } = await hooks.launchGoal(
        scope,
        actor,
        receipt.sessionId,
        { inputId: receipt.inputId, inputSeq: receipt.inputSeq },
        objective,
        goalExecutionOf(
          await this.withDefaultAgent(scope, actor, { ...body, sessionId: receipt.sessionId })
        ),
        ...(body.budget ? [body.budget] : [])
      );
      this.kick();
      return { ...receipt, goalId: id };
    } catch (error) {
      return {
        ok: false,
        code: 'goal_launch_failed',
        status: 409,
        message:
          error instanceof SessionError
            ? error.message
            : '任务内容已保存，但目标没有启动。请重试原提交。'
      };
    }
  }

  /**
   * Submit the run intent for an accepted input and bind it as root /
   * continuation. A live-root race re-queues the input instead of forcing a
   * second mainline run; a ledger refusal records honest evidence.
   */
  private async deliver(
    scope: { tenantId: string },
    actor: SessionActorRef,
    input: {
      sessionId: string;
      inputId: string;
      prompt: string;
      kind: 'advance' | 'steer' | 'queue' | 'context';
      targetRunId?: string;
      /** A message sent now leaves a held queue without releasing the rest. */
      bypassPause?: boolean;
    },
    application = this.application
  ): Promise<void> {
    const current = await this.store.getSession(scope, input.sessionId);
    if (
      !current ||
      current.lifecycle !== 'open' ||
      (current.dispatchPaused && !input.bypassPause)
    ) {
      await this.admission.requeueIfUnclaimed(scope, input.sessionId, input.inputId, this.now());
      return;
    }
    const submitted = await this.withApplication(
      scope,
      actor,
      ['sessions.read', 'sessions.send'],
      () =>
        this.execution.submitRun({
          idempotencyKey: `session-input:${input.inputId}`,
          sessionId: input.sessionId,
          inputId: input.inputId,
          prompt: input.prompt,
          actor,
          ...(input.targetRunId ? { targetRunId: input.targetRunId } : {}),
          kind: input.kind,
          stopEpoch: current.stopEpoch,
          runRole: current.mainRunId ? 'continuation' : 'root'
        }),
      application
    ).catch(async (error: unknown) => {
      const denied = (failure: unknown) =>
        (failure instanceof Error &&
          typeof (failure as { applicationPublicMessage?: unknown }).applicationPublicMessage ===
            'string') ||
        (failure instanceof SessionError && failure.code === 'permission_denied');
      let applicationDenied = denied(error);
      if (!applicationDenied && application) {
        // A retained policy predicate may fail at the ledger commit. Recheck
        // outside that expired interval; an unrelated failure keeps its original
        // retry accounting unless the live authority now confirms denial.
        try {
          await this.withApplication(
            scope,
            actor,
            ['sessions.read', 'sessions.send'],
            async () => undefined,
            application
          );
        } catch (currentError) {
          applicationDenied = denied(currentError);
        }
      }
      if (applicationDenied) {
        // Current application denial pauses delivery, not the original user's
        // input. Keep its durable identity/claim recoverable after re-grant.
        await this.admission.requeueIfUnclaimed(scope, input.sessionId, input.inputId, this.now());
        return null;
      }
      // An ambiguous transport failure may already have committed the run.
      // The admission owner checks that binding before changing input state.
      try {
        this.onDeliveryError?.(error, {
          tenantId: scope.tenantId,
          sessionId: input.sessionId,
          inputId: input.inputId
        });
      } catch {
        // A diagnostic sink cannot change the original input's recovery state.
      }
      await this.recordDeliveryFailure(scope, actor, input, 'delivery_unavailable');
      return null;
    });
    if (!submitted) return;
    if (submitted.outcome === 'refused' || submitted.outcome === 'deferred') {
      if (
        submitted.outcome === 'deferred' &&
        ['session_busy', 'session_stopped', 'missing_service', 'unknown_capability'].includes(
          submitted.reason
        )
      ) {
        if (['missing_service', 'unknown_capability'].includes(submitted.reason))
          await this.recordDeliveryFailure(scope, actor, input, submitted.reason);
        else
          await this.admission.requeueIfUnclaimed(
            scope,
            input.sessionId,
            input.inputId,
            this.now()
          );
        return;
      }
      // A refusal is terminal evidence. A deferral changes NO status: the
      // input truthfully stays accepted/steer_pending while the delivery seam
      // that will carry it lands with US04 run-input adoption.
      if (submitted.outcome === 'refused') {
        await this.admission.markInputEvidence(
          scope,
          input.sessionId,
          input.inputId,
          'rejected',
          { blockedReason: submitted.reason },
          this.now()
        );
      }
      await this.store.appendEvents(scope, input.sessionId, [
        {
          eventId: `input:${input.inputId}:${submitted.outcome === 'refused' ? 'rejected' : 'delivery_deferred'}`,
          type: submitted.outcome === 'refused' ? 'input.rejected' : 'input.delivery_deferred',
          source: {
            kind: 'session',
            id: input.sessionId,
            eventId: `input:${input.inputId}:${submitted.outcome === 'refused' ? 'rejected' : 'delivery_deferred'}`
          },
          actor: { type: actor.type, id: actor.id },
          itemId: `input:${input.inputId}`,
          payload: { inputId: input.inputId, reason: submitted.reason },
          occurredAt: this.now()
        },
        ...(submitted.outcome === 'refused' &&
        submitted.reason === 'unknown_side_effect' &&
        submitted.question
          ? [
              questionFollowUpRefusal(
                submitted.question,
                submitted.reason,
                unconfirmedQuestionMessage,
                this.now()
              )
            ]
          : [])
      ]);
      if (submitted.outcome === 'deferred') {
        if (input.kind === 'steer' && submitted.reason === 'steer_run_input_adoption_pending')
          this.kick();
        else await this.recordDeliveryFailure(scope, actor, input, submitted.reason);
      }
      return;
    }
    // G1: a multi-agent input fans its selection out to per-agent delegation
    // children as soon as the mainline run intent is durable — the children
    // re-derive their own bindings from the RECORDED selection, so this is
    // best-effort by design: a crash here is converged by the advance pass
    // (deterministic delegation ids replay), never by failing the input.
    if (
      ((actor.authorityCeiling as { agentSelection?: unknown[] } | null)?.agentSelection ?? [])
        .length > 0 &&
      this.fanoutAgents
    ) {
      try {
        await this.fanoutAgents(scope, input.sessionId, {
          inputId: input.inputId,
          mainlineRunId: submitted.runId
        });
      } catch {
        // The accepted input stays accepted; the advance scan converges.
      }
    }
    if (input.kind === 'steer') {
      // Steer targets an existing run; record the request ref as evidence.
      await this.admission.markInputEvidence(
        scope,
        input.sessionId,
        input.inputId,
        'runtime_received',
        { claim: { adoptedByRun: input.targetRunId, requestRef: submitted.runId } },
        this.now()
      );
      await this.store.appendEvents(scope, input.sessionId, [
        {
          eventId: `input:${input.inputId}:delivered`,
          type: 'input.delivered',
          source: {
            kind: 'session',
            id: input.sessionId,
            eventId: `input:${input.inputId}:delivered`
          },
          actor: { type: 'service', id: 'session-service' },
          itemId: `input:${input.inputId}`,
          payload: { inputId: input.inputId, runId: input.targetRunId },
          occurredAt: this.now()
        }
      ]);
      return;
    }
    if (submitted.sessionBound) {
      this.kick();
      return;
    }
    const live = await this.admission.liveRootRun(scope, input.sessionId);
    const isMainline = !live || live.runId === submitted.runId;
    if (isMainline) {
      const session = await this.store.getSession(scope, input.sessionId);
      // Mainline lineage: the first run is the root; every later mainline run
      // is a continuation. Both compete for the one live-root slot via the
      // no-parent predicate — parent_run_id stays NULL (lineage is carried by
      // the session's main-run chain and events, not by run parenting).
      const binding = await this.store.bindRun(
        scope,
        {
          sessionId: input.sessionId,
          runId: submitted.runId,
          runRole: session?.mainRunId ? 'continuation' : 'root',
          inputId: input.inputId,
          sealedStrategy: 'agent',
          stopEpoch: session?.stopEpoch ?? null
        },
        this.now()
      );
      if (binding.outcome === 'bound') {
        await this.store.setMainRun(scope, input.sessionId, submitted.runId);
        await this.admission.markInputEvidence(
          scope,
          input.sessionId,
          input.inputId,
          'runtime_received',
          {
            claim: { claimedByRun: submitted.runId, requestRef: `session-input:${input.inputId}` }
          },
          this.now()
        );
        this.kick();
        return;
      }
      // Lost the mainline race: re-queue honestly.
    }
    await this.admission.requeueIfUnclaimed(scope, input.sessionId, input.inputId, this.now());
  }

  private async recordDeliveryFailure(
    scope: { tenantId: string },
    actor: SessionActorRef,
    input: { sessionId: string; inputId: string },
    reason: string
  ): Promise<void> {
    const changed = await this.admission.requeueIfUnclaimed(
      scope,
      input.sessionId,
      input.inputId,
      this.now(),
      reason
    );
    if (!changed) return;
    const current = await this.admission.getInput(scope, input.sessionId, input.inputId);
    if (current?.status === 'queued' && reason === 'delivery_unavailable') {
      const eventId = `input:${input.inputId}:deferred:${current.blockedReason}`;
      await this.store.appendEvents(scope, input.sessionId, [
        {
          eventId,
          type: 'input.delivery_deferred',
          source: { kind: 'session', id: input.sessionId, eventId },
          actor: { type: actor.type, id: actor.id },
          itemId: `input:${input.inputId}`,
          payload: {
            ...inputEventIdentity(current),
            reason: 'delivery_unavailable',
            retrying: true
          },
          occurredAt: this.now()
        }
      ]);
    }
    if (current?.status === 'rejected') {
      await this.store.appendEvents(scope, input.sessionId, [
        {
          eventId: `input:${input.inputId}:rejected`,
          type: 'input.rejected',
          source: {
            kind: 'session',
            id: input.sessionId,
            eventId: `input:${input.inputId}:rejected`
          },
          actor: { type: actor.type, id: actor.id },
          itemId: `input:${input.inputId}`,
          payload: { inputId: input.inputId, reason: current.blockedReason },
          occurredAt: this.now()
        }
      ]);
    }
    this.kick();
  }

  /**
   * Terminal-hook: claim the next queued input (if any) and deliver it as
   * the continuation run. Called by the pump after a mainline run settles.
   */
  /** With a person: the options they last sent with a turn, since a note or a
   * service input records no choice of its own. Without one: the last input's. */
  async recordedExecutionOptions(
    scope: { tenantId: string },
    sessionId: string,
    actorId?: string
  ): Promise<SessionExecutionOptions | undefined> {
    let afterSeq = 0;
    let options: SessionExecutionOptions | undefined;
    for (;;) {
      const page = await this.admission.listInputs(scope, sessionId, {
        afterSeq,
        limit: 1000,
        withAuthorityCeiling: true
      });
      for (const input of page) {
        if (actorId !== undefined && (input.actorType !== 'human' || input.actorId !== actorId))
          continue;
        const recorded = (
          input.authorityCeiling as { executionOptions?: SessionExecutionOptions } | null
        )?.executionOptions;
        if (actorId === undefined || recorded) options = recorded;
      }
      if (page.length < 1000) return options;
      afterSeq = page[page.length - 1]!.inputSeq;
    }
  }

  /** A goal launched from a composer starts from a human's accepted context,
   * before any model execution. The reference is never a client authority grant. */
  async requireGoalSource(
    scope: { tenantId: string },
    actor: SessionActorRef,
    sessionId: string,
    source: import('@keeco/contracts').SessionGoalSource
  ): Promise<void> {
    const [input] = await this.admission.listInputs(scope, sessionId, {
      afterSeq: source.inputSeq - 1,
      limit: 1,
      withAuthorityCeiling: false
    });
    if (
      actor.type !== 'human' ||
      !input ||
      input.id !== source.inputId ||
      input.inputSeq !== source.inputSeq ||
      input.actorType !== 'human' ||
      input.actorId !== actor.id ||
      input.kind !== 'context' ||
      input.status !== 'attached'
    )
      throw new SessionError('goal_revision_conflict', '目标来源已变化，请重新确认任务内容。');
  }

  async resumeSession(scope: { tenantId: string }, sessionId: string): Promise<boolean> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session || session.lifecycle !== 'open') return false;
    // A held queue still releases a message the user sent now, and only that one.
    if (session.dispatchPaused) {
      const pending = await this.admission.listInputs(scope, sessionId, {
        pendingOnly: true,
        limit: 1000
      });
      if (!pending.some(isPromotedInput)) return false;
    }
    const claimed = await this.admission.claimNextQueued(
      scope,
      sessionId,
      session.mainRunId ?? 'unknown',
      `resume:${this.now().toISOString()}`,
      this.now()
    );
    if (!claimed) return false;
    const actor: SessionActorRef = {
      type: claimed.input.actorType,
      id: claimed.input.actorId,
      authorityCeiling: claimed.input.authorityCeiling
    };
    await this.deliver(scope, actor, {
      sessionId,
      inputId: claimed.input.id,
      prompt: promptOfRecord(claimed.input),
      kind: claimed.input.kind,
      ...(claimed.input.queuePosition != null && claimed.input.queuePosition < 0
        ? { bypassPause: true }
        : {})
    });
    return true;
  }

  // ---- Control -----------------------------------------------------------------

  async control(
    scope: { tenantId: string },
    actor: SessionActorRef,
    sessionId: string,
    body: ControlBody
  ): Promise<ControlResult> {
    if (SENDING_ACTIONS.includes(body.action))
      return this.withApplication(scope, actor, ['sessions.send'], () =>
        this.controlAuthorized(scope, actor, sessionId, body)
      );
    return this.controlAuthorized(scope, actor, sessionId, body);
  }

  private async controlAuthorized(
    scope: { tenantId: string },
    actor: SessionActorRef,
    sessionId: string,
    body: ControlBody
  ): Promise<ControlResult> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session) {
      return { ok: false, code: 'session_not_found', status: 404, message: '会话不存在。' };
    }
    if (session.lifecycle !== 'open') {
      return { ok: false, code: 'session_not_writable', status: 409, message: '会话不可写入。' };
    }
    const memberships = await this.store.listMemberships(scope, sessionId);
    const role = effectiveRole(memberships, actor.type, actor.id);
    const requiredAction: SessionAction =
      body.action === 'stop'
        ? 'control.stop'
        : body.action === 'continue'
          ? 'control.continue'
          : 'input.withdraw';
    if (!role || !roleAllows(role, requiredAction)) {
      return { ok: false, code: 'permission_denied', status: 403, message: '无控制权限。' };
    }
    if (QUEUED_INPUT_ACTIONS.includes(body.action) && !body.inputId)
      return { ok: false, code: 'invalid_request', status: 400, message: '缺少 inputId。' };
    if (body.action === 'edit_queued' && (!body.text?.trim() || body.text.length > 100_000))
      return { ok: false, code: 'invalid_request', status: 400, message: '请输入有效的消息内容。' };
    let steerAuthorityCeiling: unknown;
    if (body.action === 'steer_queued') {
      if (!body.targetRunId || body.expectedControlRevision === undefined)
        return {
          ok: false,
          code: 'invalid_request',
          status: 400,
          message: '缺少当前任务信息，请刷新后重试。'
        };
      // A lost response replays the same committed transition, even after adoption.
      const previous = await this.admission.getControl(scope, sessionId, body.controlToken);
      if (previous) {
        if (
          previous.intent.actorType !== actor.type ||
          previous.intent.actorId !== actor.id ||
          previous.intent.action !== body.action ||
          previous.intent.inputId !== body.inputId ||
          previous.intent.targetRunId !== body.targetRunId ||
          previous.intent.scope !== (body.scope ?? 'session') ||
          JSON.stringify(previous.intent.peerAccess ?? null) !==
            JSON.stringify(
              (actor.authorityCeiling as { peerAccess?: unknown } | null)?.peerAccess ?? null
            )
        )
          return {
            ok: false,
            code: 'control_conflict',
            status: 409,
            message: '该请求已变化，请刷新后重试。'
          };
        if (previous.receipt.outcome === 'steered') {
          await this.finishControl(previous.intent, previous.receipt);
          this.kick();
          return {
            ok: true,
            outcome: 'steered',
            runId: previous.receipt.runId,
            controlRevision: previous.receipt.controlRevision,
            stopEpoch: previous.receipt.stopEpoch
          };
        }
      }
      const queued = await this.admission.getInput(scope, sessionId, body.inputId!);
      if (!queued || queued.actorType !== actor.type || queued.actorId !== actor.id)
        return {
          ok: false,
          code: 'permission_denied',
          status: 403,
          message: '只能追加自己发送的排队消息。'
        };
      if (queued.status !== 'queued' || queued.claim !== null)
        return {
          ok: false,
          code: 'not_queued',
          status: 409,
          message: '消息已开始处理，请查看会话中的最新状态。'
        };
      if (session.dispatchPaused || session.controlRevision !== body.expectedControlRevision)
        return {
          ok: false,
          code: 'control_revision_conflict',
          status: 409,
          message: '任务状态已变化，消息仍在队列中，请刷新后重试。'
        };
      const ceiling = (queued.authorityCeiling ?? {}) as Record<string, unknown>;
      // These inputs carry work that a steer cannot execute. Keep it intact in the queue.
      if (
        [
          'commandBinding',
          'documentReferences',
          'resourceReferences',
          'referenceContext',
          'runtimeMode',
          'modelBudget',
          'agentSelection',
          'externalAgent',
          'discussionReview',
          'reviewedPlan',
          'goal',
          'questionContinuation'
        ].some((key) => {
          const value = ceiling[key];
          return Array.isArray(value) ? value.length > 0 : value != null;
        }) ||
        validateSteerAnnotations(queued.content) === null ||
        !steerTextOf(queued.content).trim()
      )
        return {
          ok: false,
          code: 'steer_requires_next_turn',
          status: 422,
          message: '这条消息包含独立任务或资源配置，请保留在队列中处理。'
        };
      const preflight = await this.execution.preflight({
        kind: 'steer',
        idempotencyKey: 'session-queue-steer:' + body.controlToken,
        sessionId,
        targetRunId: body.targetRunId,
        prompt: steerTextOf(queued.content),
        actor,
        plugins: [],
        attachmentVersionIds: queued.attachmentVersionIds
      });
      if (!preflight.ok)
        return {
          ok: false,
          code: preflight.reason,
          status: 409,
          message: '当前任务暂时无法接收追加内容，消息仍在队列中，可稍后重试。'
        };
      steerAuthorityCeiling = {
        ...ceiling,
        ...(preflight.executionBinding === undefined
          ? {}
          : { executionBinding: preflight.executionBinding })
      };
    }
    if (body.action === 'send_queued' || body.action === 'reorder_queued') {
      // A lost response replays the same committed transition.
      const previous = await this.admission.getControl(scope, sessionId, body.controlToken);
      if (previous) {
        if (
          previous.intent.actorType !== actor.type ||
          previous.intent.actorId !== actor.id ||
          previous.intent.action !== body.action ||
          previous.intent.inputId !== body.inputId ||
          previous.intent.targetRunId !== body.targetRunId ||
          (previous.intent.beforeInputId ?? null) !== (body.beforeInputId ?? null) ||
          previous.intent.scope !== (body.scope ?? 'session') ||
          JSON.stringify(previous.intent.peerAccess ?? null) !==
            JSON.stringify(
              (actor.authorityCeiling as { peerAccess?: unknown } | null)?.peerAccess ?? null
            )
        )
          return {
            ok: false,
            code: 'control_conflict',
            status: 409,
            message: '该请求已变化，请刷新后重试。'
          };
        if (previous.receipt.outcome === 'promoted' || previous.receipt.outcome === 'reordered') {
          await this.finishControl(previous.intent, previous.receipt);
          this.kick();
          return {
            ok: true,
            outcome: previous.receipt.outcome,
            runId: previous.receipt.runId,
            controlRevision: previous.receipt.controlRevision,
            stopEpoch: previous.receipt.stopEpoch
          };
        }
      }
      const queued = await this.admission.getInput(scope, sessionId, body.inputId!);
      if (!queued || queued.actorType !== actor.type || queued.actorId !== actor.id)
        return {
          ok: false,
          code: 'permission_denied',
          status: 403,
          message:
            body.action === 'send_queued'
              ? '只能立即发送自己发送的排队消息。'
              : '只能调整自己发送的排队消息。'
        };
      if (queued.status !== 'queued' || queued.claim !== null)
        return {
          ok: false,
          code: 'not_queued',
          status: 409,
          message: '消息已开始处理，请查看会话中的最新状态。'
        };
      // A held queue still releases the one message sent now.
      if (session.controlRevision !== body.expectedControlRevision)
        return {
          ok: false,
          code: 'control_revision_conflict',
          status: 409,
          message: '任务状态已变化，消息仍在队列中，请刷新后重试。'
        };
    }
    const intent: import('./admission.js').SessionControlIntent = {
      ...((
        actor.authorityCeiling as {
          peerAccess?: import('./peer-access-sqlite.js').SessionPeerBinding;
        } | null
      )?.peerAccess
        ? {
            peerAccess: (
              actor.authorityCeiling as {
                peerAccess: import('./peer-access-sqlite.js').SessionPeerBinding;
              }
            ).peerAccess
          }
        : {}),
      controlToken: body.controlToken,
      sessionId,
      tenantId: scope.tenantId,
      actorType: actor.type,
      actorId: actor.id,
      action: body.action,
      expectedControlRevision: body.expectedControlRevision ?? session.controlRevision,
      scope: body.scope ?? 'session',
      inputId: body.inputId ?? null,
      ...(body.action === 'edit_queued' ? { text: body.text!.trim() } : {}),
      ...(body.action === 'steer_queued'
        ? { targetRunId: body.targetRunId!, steerAuthorityCeiling }
        : {}),
      ...(body.action === 'send_queued' ? { targetRunId: body.targetRunId } : {}),
      ...(body.action === 'reorder_queued' ? { beforeInputId: body.beforeInputId ?? null } : {}),
      now: this.now()
    };
    const receipt = await this.admission.applyControl(intent);
    await this.finishControl(intent, receipt);
    if (
      ![
        'stopped',
        'stopping',
        'target_settled',
        'continued',
        'withdrawn',
        'edited',
        'steered',
        'promoted',
        'reordered'
      ].includes(receipt.outcome)
    ) {
      return {
        ok: false,
        code: receipt.outcome,
        // Cancellation recovery exposes only the original authorized receipt's
        // revision. Never use a protected detail read or omit the next CAS.
        ...(receipt.outcome === 'control_revision_conflict' &&
        (body.action === 'stop' || body.action === 'cancel_queued')
          ? { controlRevision: receipt.controlRevision }
          : {}),
        status:
          receipt.outcome === 'permission_denied'
            ? 403
            : receipt.outcome === 'not_found'
              ? 404
              : 409,
        message:
          receipt.outcome === 'control_revision_conflict'
            ? body.action === 'stop' || body.action === 'cancel_queued'
              ? '控制状态已变化，请重试。'
              : '控制状态已变化，请刷新后重试。'
            : receipt.outcome === 'steer_target_settled'
              ? '当前任务已结束或暂停，消息仍保留在队列中。'
              : receipt.outcome === 'send_target_settled'
                ? '当前任务已变化，消息仍保留在队列中，请刷新后重试。'
                : receipt.outcome === 'not_queued'
                  ? '消息已开始处理，请查看会话中的最新状态。'
                  : '该控制请求未生效。'
      };
    }
    this.kick();
    return {
      ok: true,
      outcome: receipt.outcome,
      runId: receipt.runId,
      controlRevision: receipt.controlRevision,
      stopEpoch: receipt.stopEpoch
    };
  }

  /** Effects have already committed; recover cancellation and event delivery. */
  async confirmControl(
    scope: { tenantId: string },
    actor: SessionActorRef,
    sessionId: string,
    token: string
  ): Promise<boolean> {
    const stored = await this.admission.getControl(scope, sessionId, token);
    if (
      !stored ||
      stored.intent.actorType !== actor.type ||
      stored.intent.actorId !== actor.id ||
      ![
        'stopped',
        'stopping',
        'target_settled',
        'continued',
        'withdrawn',
        'edited',
        'steered',
        'promoted',
        'reordered'
      ].includes(stored.receipt.outcome)
    )
      return false;
    await this.finishControl(stored.intent, stored.receipt);
    return true;
  }

  async reconcileControls(scope: { tenantId: string }, sessionId: string): Promise<void> {
    for (const control of await this.admission.unsettledControls(scope, sessionId))
      await this.finishControl(control.intent, control.receipt);
  }

  private async finishControl(
    intent: import('./admission.js').SessionControlIntent,
    receipt: import('./admission.js').SessionControlReceipt
  ): Promise<void> {
    if (!receipt.committed) return;
    const scope = { tenantId: intent.tenantId };
    const accepted = [
      'stopped',
      'stopping',
      'target_settled',
      'continued',
      'withdrawn',
      'edited',
      'steered',
      'promoted',
      'reordered'
    ].includes(receipt.outcome);
    if (accepted) {
      for (const runId of receipt.runIds) await this.execution.cancelRun(intent.tenantId, runId);
      const eventId = `control:${intent.controlToken}`;
      await this.store.appendEvents(scope, intent.sessionId, [
        {
          eventId,
          type: 'control.acknowledged',
          source: { kind: 'session', id: intent.sessionId, eventId },
          actor: { type: intent.actorType, id: intent.actorId },
          ...(['edited', 'steered', 'promoted', 'reordered'].includes(receipt.outcome)
            ? { itemId: `input:${intent.inputId}` }
            : {}),
          payload: {
            action: intent.action,
            scope: intent.scope,
            inputId: intent.inputId,
            ...(receipt.outcome === 'edited' ? { text: intent.text } : {}),
            ...(receipt.outcome === 'steered'
              ? { kind: 'steer', disposition: 'steer_pending', targetRunId: intent.targetRunId }
              : {}),
            ...receipt
          },
          occurredAt: intent.now
        }
      ]);
      if (intent.action === 'stop') await this.pauseGoalsForStop(scope, intent.sessionId);
    }
    await this.admission.settleControl(
      intent.tenantId,
      intent.controlToken,
      accepted
        ? 'acknowledged'
        : receipt.outcome === 'control_revision_conflict'
          ? 'control_revision_conflict'
          : 'rejected',
      receipt,
      this.now()
    );
    if (accepted && intent.action === 'continue') await this.resumeSession(scope, intent.sessionId);
  }

  /** A stop also pauses natural goals, also between rounds; it must never hold back the stop itself. */
  private async pauseGoalsForStop(scope: { tenantId: string }, sessionId: string): Promise<void> {
    try {
      await this.goals?.pauseForStop(scope, sessionId);
    } catch (error) {
      this.onDeliveryError?.(error, { tenantId: scope.tenantId, sessionId, inputId: '' });
    }
  }

  // ---- Helpers -------------------------------------------------------------------------

  private mapAccept(accepted: AcceptSubmissionResult): ServiceSubmitResult {
    if (accepted.outcome === 'goal_state_changed')
      return {
        ok: false,
        code: 'goal_state_changed',
        status: 409,
        message: '目标状态、授权或有效期已变化，本次续行未接收。'
      };
    if (accepted.outcome === 'session_busy')
      return {
        ok: false,
        code: 'session_busy',
        status: 409,
        message: '会话仍有任务或待处理输入，目标将在空闲后继续。'
      };
    if (accepted.outcome === 'queue_capacity_exceeded')
      return {
        ok: false,
        code: 'queue_capacity_exceeded',
        status: 429,
        message: '待处理输入已达资源上限，请等待任务完成或取消排队输入。'
      };
    if (accepted.outcome === 'debug_quota_exceeded')
      return {
        ok: false,
        code: 'debug_quota_exceeded',
        status: 429,
        message: '调试任务并发已达上限，请等待正在运行的调试完成。'
      };
    if (accepted.outcome === 'execution_service_conflict')
      return {
        ok: false,
        code: 'execution_service_conflict',
        status: 409,
        message: '此会话仍有其他服务负责的任务，当前服务不会自动接管。请在任务结束后重试。'
      };
    if (accepted.outcome === 'permission_denied') {
      return {
        ok: false,
        code: 'permission_denied',
        status: 403,
        message: '无权向该会话发送内容。'
      };
    }
    if (accepted.outcome === 'plan_review_stale')
      return {
        ok: false,
        code: 'plan_review_stale',
        status: 409,
        message: '方案或会话已变化，请重新审阅后执行。'
      };
    if (accepted.outcome === 'submission_conflict') {
      return {
        ok: false,
        code: 'submission_conflict',
        status: 409,
        message: '同一提交凭据已受理过不同内容。'
      };
    }
    if (accepted.outcome === 'draft_invalid') {
      return { ok: false, code: 'draft_expired', status: 410, message: '提交凭据不存在或已过期。' };
    }
    if (accepted.outcome === 'session_not_found') {
      return { ok: false, code: 'session_not_found', status: 404, message: '会话不存在。' };
    }
    if (accepted.outcome === 'session_not_writable') {
      return { ok: false, code: 'session_not_writable', status: 409, message: '会话已归档。' };
    }
    if (accepted.outcome === 'target_settled') {
      return { ok: false, code: 'target_settled', status: 409, message: '目标运行已结束。' };
    }
    if (accepted.outcome === 'discussion_reference_changed')
      return {
        ok: false,
        status: 409,
        code: 'discussion_reference_changed',
        message: '原发言无法引用或已有更正，请重新核对。'
      };
    if (accepted.outcome === 'discussion_audience_changed')
      return {
        ok: false,
        code: 'discussion_audience_changed',
        status: 409,
        message: '参与方已变，请核对当前会话成员后再发言。'
      };
    if (accepted.outcome === 'control_revision_conflict') {
      return {
        ok: false,
        code: 'control_revision_conflict',
        status: 409,
        message: '控制版本冲突。'
      };
    }
    if (accepted.outcome === 'replay') {
      return {
        ok: true,
        sessionId: accepted.sessionId,
        inputId: accepted.inputId,
        inputSeq: accepted.receipt.inputSeq,
        disposition: accepted.receipt.disposition,
        cursor: cursorOf(accepted.receipt.eventSeq),
        replayed: true
      };
    }
    return {
      ok: true,
      sessionId: accepted.sessionId,
      inputId: accepted.inputId,
      inputSeq: accepted.inputSeq,
      disposition: accepted.disposition,
      cursor: cursorOf(accepted.eventSeq),
      replayed: false
    };
  }
}

// ---- Pure helpers -------------------------------------------------------------------

function digestOf(value: unknown): string {
  // The shared portable SHA-256 — byte-identical to the
  // `createHash('sha256').update(json, 'utf8').digest('hex')` this used to be
  // (parity pinned by the contracts suite), so digests computed by any runtime
  // agree and no Node builtin remains in the service's module graph.
  return sha256Hex(JSON.stringify(value));
}

function cursorOf(eventSeq: number): string {
  return encodeBase64UrlText(`seq:${eventSeq}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function argumentRequired(message: string): Extract<ServiceSubmitResult, { ok: false }> {
  return { ok: false, code: 'session_command_argument_required', status: 422, message };
}

/** The HTTP route repeats the human text inside the content object; other shapes are not routed. */
function mirrorsOwnText(body: SubmitBody): boolean {
  const content = body.content;
  return content === undefined || (isRecord(content) && content.text === body.text);
}

function routedInput(
  body: SubmitBody,
  kind: SubmitBody['kind'],
  text: string,
  taskMode: SessionExecutionOptions['taskMode']
): SubmitBody {
  const content = body.content;
  return {
    ...body,
    kind,
    text,
    ...(isRecord(content) ? { content: { ...content, text } } : {}),
    ...(kind === 'context' ? { targetRunId: undefined } : {}),
    executionOptions: { ...body.executionOptions, taskMode }
  };
}

function goalExecutionOf(body: SubmitBody): SessionGoalExecution {
  return {
    ...(body.plugins === undefined ? {} : { plugins: body.plugins }),
    connectors: body.connectors ?? [],
    attachmentVersionIds: body.attachmentVersionIds ?? [],
    ...(body.modelId ? { modelId: body.modelId } : {}),
    ...(body.agentId ? { agentId: body.agentId } : {}),
    ...(body.agentInstallationId ? { agentInstallationId: body.agentInstallationId } : {}),
    ...(body.agentInstallationRevisionId
      ? { agentInstallationRevisionId: body.agentInstallationRevisionId }
      : {}),
    ...(body.skills?.length ? { skills: body.skills } : {}),
    ...(body.knowledgeBaseIds?.length ? { knowledgeBaseIds: body.knowledgeBaseIds } : {}),
    ...(body.resourceReferences?.length ? { resourceReferences: body.resourceReferences } : {}),
    ...(body.runtimeMode ? { runtimeMode: body.runtimeMode } : {}),
    executionOptions: { ...body.executionOptions, taskMode: 'execute' as const }
  };
}

function promptOf(body: SubmitBody): string {
  if (typeof body.text === 'string' && body.text.length > 0) return body.text;
  // Aligned with promptOfRecord: a content object's text field IS the human
  // text (steer annotations ride alongside it, not inside the prompt).
  const content = body.content;
  if (
    content &&
    typeof content === 'object' &&
    !Array.isArray(content) &&
    typeof (content as { text?: unknown }).text === 'string' &&
    (content as { text: string }).text.length > 0
  )
    return (content as { text: string }).text;
  return JSON.stringify(content ?? '');
}

/** G1: the task prompt a fan-out delegation child receives — the input's own
 *  recorded content, never derived history (B09: the task, not the log). */
export function promptOfRecord(record: SessionInputRecord): string {
  const content = record.content as { text?: string } | string | null;
  const text =
    typeof content === 'string'
      ? content
      : content && typeof content.text === 'string'
        ? content.text
        : JSON.stringify(content ?? '');
  return reviewedPlanPrompt(
    text,
    (record.authorityCeiling as { reviewedPlan?: SessionPlanReview } | null)?.reviewedPlan
  );
}
