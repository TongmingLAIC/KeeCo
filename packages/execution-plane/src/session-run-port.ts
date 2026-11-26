import { externalAgentRunCapability } from '@keeco/contracts';
import { catalogDelegateDigest } from '@keeco/agent-runtime';
import {
  meetingResearchBasisSchema,
  MEETING_RESEARCH_TOOLS,
  MEETING_RESEARCH_BUDGET
} from '@keeco/contracts';
// h2hAllows is contract data (@keeco/contracts re-export); the former
// `import { type H2hService } from '@keeco/h2h'` pulled a Cordis/pg barrel
// for ONE structural method. The port declares that method locally — the
// composition's H2hService satisfies it unchanged (phase 5d portability).
import { h2hAllows, companionTaskAllows } from '@keeco/contracts';
import {
  recordedSessionPreset,
  nativeSessionPresets,
  isCompanionGreetingActor
} from '@keeco/plugins/sessions';
import { prepareAttachmentInput } from './attachment-understanding.js';
import { authorizedExecutionGoal, type GoalExecutionStore } from './session-goal-execution.js';
import { inheritedTaskMode } from './harness/task-mode.js';
import {
  sessionPluginSelectionKey,
  type SessionPluginHistory,
  type SessionPluginSelection,
  type SessionDocumentReference
} from '@keeco/contracts';
import { verifySessionDocumentReferences } from './session-document-context.js';
import {
  isBindingIntact,
  effectiveApprovalMode,
  buildExecutionBinding,
  isOnDemandSessionTool,
  executionValueDigest,
  SessionRunAdmissionError,
  type AgentRunService,
  type ExecutionBinding,
  type ExecutionPrincipal,
  type RunSessionContext,
  type RunStore
} from '@keeco/agent-runtime';
import {
  SessionContextService,
  goalAdmissionFence,
  isGoalContinuationActor,
  SessionItemProjection,
  readingPositionOf,
  type ContextSection,
  type ContextSnapshot,
  type SessionActorRef,
  type SessionExecutionPort,
  type SessionProjectionStore,
  type SessionAdmissionStore
} from '@keeco/plugins/sessions';
import { requireDefaultAgentProtocolHash } from '@keeco/agent-protocol/platform-facilities';
import type { SteerDeliveryPort } from './session-advance.js';
import { readSessionArtifactContext } from './session-resource-context.js';
import type { DocumentStore, DocumentAttachments } from '@keeco/document';
import {
  FIRST_PARTY_ORCHESTRATION_MODES,
  modeRevision,
  runtimeModeSelectionId
} from '@keeco/plugins/agents';

/**
 * A queued turn with an explicit empty plugin selection (`plugins: []`) is its
 * own plugin admission: it keeps the target run's preset, model, skills and
 * connector pins, but none of its Session plugin tools or composition (while
 * agent, debug and workflow bindings preserve their sealed binding). Re-seal
 * the reduced binding so the closure digest still verifies and every inherited
 * pin stays enforced by the binding authority.
 */
function withoutSessionPlugins(binding: ExecutionBinding): ExecutionBinding {
  const {
    bindingId,
    createdAt,
    schemaVersion,
    closureDigest,
    pluginComposition,
    onDemandPluginContext,
    ...rest
  } = binding;
  return buildExecutionBinding({
    ...rest,
    tools: binding.tools.filter(
      (tool) => !tool.plugin && !tool.sessionPlugin && !tool.cordis && !tool.automaticSessionPlugin
    )
  });
}

/** Capture only the user's explicit choices after authority sealed the binding. */
function selectedPluginHistory(
  binding: ExecutionBinding,
  selections: readonly SessionPluginSelection[]
): SessionPluginHistory {
  return selections.flatMap((selection) => {
    const key = sessionPluginSelectionKey(selection);
    const entry = binding.pluginComposition?.find(
      (row) => sessionPluginSelectionKey(row.selection) === key
    );
    const tool = binding.tools.find(
      (row) => row.sessionPlugin && sessionPluginSelectionKey(row.sessionPlugin) === key
    );
    const product = entry?.sessionPluginProduct ?? tool?.sessionPluginProduct;
    const name =
      product?.name || entry?.entry.name || tool?.plugin?.packageKey || tool?.cordis?.packageKey;
    const version = entry?.version ?? tool?.plugin?.packageVersion ?? tool?.cordis?.version;
    if (!name || !version) return [];
    // Component-qualified operation IDs share a human-readable operation suffix.
    const operations = (entry?.selection ?? tool!.sessionPlugin!).operations.map(
      (id) => id.slice(id.lastIndexOf('#') + 1) || id
    );
    return [{ name, version, operations, ...(product ? { product } : {}) }];
  });
}

interface KnowledgeReferenceContext {
  sources: {
    baseId: string;
    hits: { text: string; sourceRef: string; score: number; engineDocumentId: string }[];
  }[];
}
export interface SessionKnowledgePort {
  authorize(tenantId: string, userId: string, baseId: string): Promise<void>;
  retrieve(
    tenantId: string,
    userId: string,
    baseId: string,
    query: string
  ): Promise<KnowledgeReferenceContext['sources'][number]['hits']>;
}

/** API and worker adapt the same knowledge owner; no Session-side index. */
export function createSessionKnowledgePort(service: {
  get(
    actor: { tenantId: string; userId: string; permissions: readonly string[] },
    id: string
  ): Promise<{ enabled: boolean; status: string }>;
  retrieve(
    actor: { tenantId: string; userId: string; permissions: readonly string[] },
    id: string,
    query: { query: string; topK: number; filter: Record<string, unknown> }
  ): Promise<KnowledgeReferenceContext['sources'][number]['hits']>;
}): SessionKnowledgePort {
  const actor = (tenantId: string, userId: string) => ({ tenantId, userId, permissions: [] });
  return {
    authorize: async (tenantId, userId, id) => {
      const base = await service.get(actor(tenantId, userId), id);
      if (!base.enabled || base.status === 'disabled') throw new Error('knowledge_disabled');
    },
    retrieve: (tenantId, userId, id, query) =>
      service.retrieve(actor(tenantId, userId), id, { query, topK: 5, filter: {} })
  };
}

/**
 * Adapt SessionService's execution port onto the existing AgentRunService
 * ledger. This adds NO second engine: submit goes through the same
 * AgentRunService.submit all entrypoints use; cancel is the
 * ledger's own cancel. Steer attempts durable adoption immediately; the
 * SessionScheduler retries when the owning runtime is not ready yet.
 *
 * US11: moved from apps/api/src/sessions.ts so the API composition root and
 * the execution worker compose the SAME adapter — a session child run seals
 * its binding identically whichever process converges it. Both callers pass
 * their own mounted native-tool inventory; everything else is the shared
 * ledger.
 */
/**
 * A first-party lane's on-behalf-of fact, bound into the submitting actor's
 * authority ceiling: the lane (channel conversation, legacy collaboration
 * translator) is the EVENT-LOG attribution, while the human it names is the
 * EXECUTION principal with lane provenance. `source` follows binding.ts's
 * PrincipalSource vocabulary — 'channel' is the messaging-channel user
 * channel, 'automation' the machine-mediated submission of a signed-in user.
 */
export interface LaneOnBehalfOf {
  readonly userId: string;
  readonly source: 'channel' | 'automation' | 'http-session';
}

/**
 * T8 调试配额: how many live session-debug runs one user may hold in a scope.
 * Preflight gives early feedback; Session admission reserves the slot atomically.
 * A steer/retry bound
 * to an already-admitted run (inherited binding) never consumes or needs a
 * new slot, so quota pressure can never wedge an in-flight conversation.
 */
export interface DebugRunQuota {
  countActiveDebugRuns(principal: { tenantId: string; subjectId: string }): Promise<number>;
  maxConcurrentDebugRuns: number;
}

/** Adapts the run ledger's debug-run count into the preflight quota port. */
export function createDebugRunQuota(
  runStore: Pick<RunStore, 'countActiveDebugRuns'>,
  input: { workspaceId: string; maxConcurrentDebugRuns: number }
): DebugRunQuota {
  return {
    maxConcurrentDebugRuns: Math.max(1, Math.floor(input.maxConcurrentDebugRuns)),
    async countActiveDebugRuns(principal) {
      if (!runStore.countActiveDebugRuns) throw new Error('debug_run_quota_unavailable');
      return runStore.countActiveDebugRuns(
        { tenantId: principal.tenantId, workspaceId: input.workspaceId },
        principal.subjectId
      );
    }
  };
}

type SourceRefreshRanges = NonNullable<RunSessionContext['sourceRefreshes']>;
export type SessionHistoryRefresh = (input: {
  principal: ExecutionPrincipal;
  sessionId: string;
  snapshot: ContextSnapshot;
  previous: SourceRefreshRanges;
}) => Promise<{
  sections: readonly ContextSection[];
  ranges: SourceRefreshRanges;
  changed: boolean;
}>;

/** A message the user sent now leaves a held queue on its own. */
const sentNow = (input: { queuePosition: number | null } | null | undefined) =>
  (input?.queuePosition ?? 0) < 0;

const MAINLINE_INPUT_KEY = 'session-input:';

/** The lineage of one Run; a full RunRecord satisfies it. */
export interface ReleasedRun {
  tenantId: string;
  idempotencyKey: string;
  parentRunId?: string | null;
  input: { sessionContext?: { sessionId?: string; parentRunId?: string | null } | null };
}

/**
 * Whether the Run may act while the Session queue is held: it claimed the
 * message the user sent now, or descends through its parents from a Run that
 * did. The ledger reads the same release before dispatch; this tells the
 * Session service whether to start the work at all.
 */
export async function releasedFromHeldQueue(
  readers: {
    getRun(runId: string): Promise<ReleasedRun | null>;
    getSession(
      scope: { tenantId: string },
      sessionId: string
    ): Promise<{ dispatchPaused?: boolean } | null>;
    getInput(
      scope: { tenantId: string },
      sessionId: string,
      inputId: string
    ): Promise<{ queuePosition: number | null } | null>;
  },
  tenantId: string,
  sessionId: string,
  runId: string
): Promise<boolean> {
  const scope = { tenantId };
  if (!(await readers.getSession(scope, sessionId))?.dispatchPaused) return true;
  const seen = new Set<string>();
  for (let id: string | undefined = runId; id && !seen.has(id);) {
    seen.add(id);
    const run = await readers.getRun(id);
    if (!run || run.tenantId !== tenantId || run.input.sessionContext?.sessionId !== sessionId)
      return false;
    id = run.parentRunId ?? run.input.sessionContext?.parentRunId ?? undefined;
    if (id) continue;
    // A mainline Run is released by the message it claimed.
    if (!run.idempotencyKey.startsWith(MAINLINE_INPUT_KEY)) return false;
    const input = await readers.getInput(
      scope,
      sessionId,
      run.idempotencyKey.slice(MAINLINE_INPUT_KEY.length)
    );
    return sentNow(input);
  }
  return false;
}

export function createAgentRunSessionExecutionPort(options: {
  refreshHistory?: SessionHistoryRefresh;
  runs: AgentRunService;
  graphRuns?: () => AgentRunService | null;
  runStore: Pick<
    RunStore,
    'getRun' | 'revalidateSessionRun' | 'reserveChildBudget' | 'listNativeDiscoveredTools'
  >;
  workspaceId: string;
  nativeTools: readonly string[];
  /** The trusted host supplies versioned discovery context and checks use on demand. */
  onDemandPluginContext?: boolean;
  /** Host-owned defaults for fresh ordinary conversations; sealed runs keep their original bindings. */
  defaultSessionPlugins?: (
    principal: ExecutionPrincipal,
    nativeTools: readonly string[]
  ) => Promise<readonly SessionPluginSelection[]>;
  catalogDelegates?: (
    principal: ExecutionPrincipal,
    target?: import('@keeco/contracts').SessionCatalogTarget
  ) => Promise<
    (
      | {
          kind: 'agent';
          id: string;
          agent: import('@keeco/agent-runtime').AgentSubmissionReference;
        }
      | { kind: 'skill'; id: string; skills: import('@keeco/contracts').CatalogSkillPin[] }
    )[]
  >;
  namedSkill?: (
    principal: ExecutionPrincipal,
    reference: string
  ) => Promise<import('@keeco/contracts').CatalogSkillPin[]>;
  /** Optional governed pre-binding choice; absence preserves existing explicit/default resolution. */
  modelSelection?: import('./model-selection-port.js').SessionModelSelectionPort;
  h2h?: {
    isSession(sessionId: string): Promise<boolean>;
    execution?: Pick<import('@keeco/h2h').CompanionExecution, 'prepare' | 'validate'>;
  };
  autoCompaction?: ReturnType<
    typeof import('./session-auto-compaction.js').createSessionAutoCompaction
  >;
  /** Fresh host-owned facts for this conversation; never model-supplied instructions. */
  sessionNotices?: (
    principal: ExecutionPrincipal,
    sessionId: string
  ) => Promise<readonly (string | import('@keeco/contracts').MeetingContextNotice)[]>;
  externalAgents?: {
    require(
      principal: ExecutionPrincipal,
      provider: import('@keeco/contracts').ExternalAgentSelection
    ): Promise<void>;
  };
  commands?: {
    resolve(
      principal: ExecutionPrincipal,
      text: string,
      sessionId?: string
    ): Promise<unknown | null>;
    accept(
      principal: ExecutionPrincipal,
      sessionId: string,
      source: { inputId: string; inputSeq: number; text: string },
      binding: unknown
    ): Promise<string>;
  };
  debugQuota?: DebugRunQuota;
  steer?: SteerDeliveryPort;
  // T11: typed against the NEUTRAL SessionModelMessages base (the Pg* subclass
  // only adapts the evidence source), so the personal-local SQLite owner
  // composes its own twin without naming a PG type. Any structural match works.
  messages?: Pick<
    import('./session-messages.js').SessionModelMessages,
    'reconcile' | 'getMessage' | 'getCall'
  > &
    Partial<
      Pick<
        import('./session-messages.js').SessionModelMessages,
        'createContextReader' | 'recoverableEffects'
      >
    >;
  knowledge?: SessionKnowledgePort;
  resolveAgent?: (
    tenantId: string,
    agentId: string,
    selection?: {
      installationId?: string;
      installationRevisionId?: string;
      principal: ExecutionPrincipal;
    }
  ) => Promise<import('@keeco/agent-runtime').AgentSubmissionReference>;
  session?: {
    store: GoalExecutionStore & SessionProjectionStore;
    admission: SessionAdmissionStore;
    documents?: Pick<DocumentStore, 'readDocument'> | null;
    documentInput?: <T>(
      principal: ExecutionPrincipal,
      validate: () => Promise<void>,
      action: () => Promise<T>
    ) => Promise<T>;
    attachments?: DocumentAttachments | null;
    /** Original immutable input evidence; hosts may add application policy without inventing a Run. */
    validateAttachmentInput?: (
      actor: import('@keeco/document').DocumentActor,
      validate: () => Promise<void>
    ) => Promise<void>;
    resources?: import('@keeco/plugins/sessions').SessionResources;
    understandAttachment?: (
      actor: import('@keeco/document').DocumentActor,
      id: string
    ) => Promise<import('@keeco/plugins/documents').AttachmentUnderstanding>;
    extractAttachmentText?: (
      actor: import('@keeco/document').DocumentActor,
      id: string
    ) => Promise<import('@keeco/plugins/documents').AttachmentTextExtraction>;
  };
}): SessionExecutionPort {
  const { runs, workspaceId, nativeTools } = options;
  const principalOf = (actor: SessionActorRef): ExecutionPrincipal => {
    const ceiling = (actor.authorityCeiling ?? {}) as {
      tenantId?: string;
      accountAuthentication?: ExecutionPrincipal['accountAuthentication'];
      localOwnerAuthentication?: ExecutionPrincipal['localOwnerAuthentication'];
      onBehalfOf?: LaneOnBehalfOf;
      peerAccess?: ExecutionPrincipal['peerAccess'];
    };
    if (actor.type === 'agent') {
      // A delegation child: the delegating principal acting through the
      // delegation lane — user identity, automation provenance. Never
      // relabeled as an http-session.
      return {
        tenantId: ceiling.tenantId ?? '',
        workspaceId,
        subject: { kind: 'user', id: actor.id },
        source: 'automation',
        ...(ceiling.localOwnerAuthentication
          ? { localOwnerAuthentication: ceiling.localOwnerAuthentication }
          : {}),
        ...(ceiling.accountAuthentication
          ? { accountAuthentication: ceiling.accountAuthentication }
          : {}),
        delegatedBy: null
      };
    }
    if (actor.type === 'service') {
      // A first-party lane acting for a resolved human: the human is the
      // execution principal (the automation lane's owner-user precedent), so
      // the account/model authorities judge the PERSON, not a lane-shaped
      // service account that was never registered. A service actor naming no
      // human keeps the registered-service-account semantics below.
      if (ceiling.onBehalfOf) {
        return {
          tenantId: ceiling.tenantId ?? '',
          workspaceId,
          subject: { kind: 'user', id: ceiling.onBehalfOf.userId },
          source:
            ceiling.localOwnerAuthentication && ceiling.onBehalfOf.source === 'http-session'
              ? 'trusted-local'
              : ceiling.onBehalfOf.source,
          ...(ceiling.localOwnerAuthentication
            ? { localOwnerAuthentication: ceiling.localOwnerAuthentication }
            : {}),
          ...(ceiling.accountAuthentication
            ? { accountAuthentication: ceiling.accountAuthentication }
            : {}),
          delegatedBy: null
        };
      }
      // The lane itself is the subject (goal-continuation, delegation
      // answers): kind 'service', automation provenance.
      return {
        tenantId: ceiling.tenantId ?? '',
        workspaceId,
        subject: { kind: 'service', id: actor.id },
        source: 'automation',
        delegatedBy: null
      };
    }
    return {
      tenantId: ceiling.tenantId ?? '',
      workspaceId,
      subject: { kind: 'user', id: actor.id },
      source: ceiling.peerAccess
        ? 'peer-device'
        : ceiling.localOwnerAuthentication
          ? 'trusted-local'
          : ceiling.accountAuthentication?.kind === 'device-resource'
            ? 'http-device'
            : 'http-session',
      ...(ceiling.localOwnerAuthentication
        ? { localOwnerAuthentication: ceiling.localOwnerAuthentication }
        : {}),
      ...(ceiling.peerAccess ? { peerAccess: ceiling.peerAccess } : {}),
      ...(ceiling.accountAuthentication
        ? { accountAuthentication: ceiling.accountAuthentication }
        : {}),
      delegatedBy: null
    };
  };
  return {
    async preflight(input) {
      // An omitted plugin list means "no explicit selection" (host defaults
      // apply); an explicit empty list opts this turn out of plugin admission.
      const plugins = input.plugins ?? [];
      const pluginsOmitted = input.plugins === undefined;
      const researchLane = input.actor.type === 'service' && input.actor.id === 'meeting-research';
      const researchBasis = (
        input.actor.authorityCeiling as { meetingResearch?: unknown } | undefined
      )?.meetingResearch;
      if (
        (researchLane || researchBasis !== undefined) &&
        (!researchLane ||
          !meetingResearchBasisSchema.safeParse(researchBasis).success ||
          !input.sessionId ||
          input.executionOptions?.taskMode !== 'ask' ||
          input.parentRunId ||
          input.agentId ||
          input.agents?.length ||
          input.externalAgent ||
          plugins.length ||
          input.connectors?.length ||
          input.skills?.length ||
          input.runtimeMode)
      )
        return { ok: false, reason: 'meeting_research_authorization_invalid' };
      const executionGoal = await authorizedExecutionGoal(
        options.session?.store,
        input,
        workspaceId
      );
      const goalSelection = !!executionGoal;
      const decision = executionGoal?.authorization?.calendarDecision;
      if (
        decision &&
        (!nativeTools.includes('agenda.events.update') ||
          input.agentId ||
          input.runtimeMode ||
          input.skills?.length ||
          plugins.length ||
          input.connectors?.length ||
          input.resourceReferences?.length ||
          input.attachmentVersionIds?.length ||
          input.knowledgeBaseIds?.length)
      )
        return { ok: false, reason: 'goal_operation_unavailable' };
      if (isGoalContinuationActor(input.actor) && !goalSelection)
        return { ok: false, reason: 'goal_execution_not_authorized' };
      const selectedByUser = input.actor.type === 'human' || goalSelection;
      // Only an exact, current durable goal can carry a human's choices on
      // the automatic lane. Other service lanes retain their consent gate.
      if (!selectedByUser && (plugins.length || input.connectors?.length || input.skills?.length))
        return { ok: false, reason: 'service_execution_grant_required' };
      let principal = principalOf(input.actor);
      const isH2h = !!(input.sessionId && (await options.h2h?.isSession(input.sessionId)));
      let companionPolicy:
        Awaited<ReturnType<import('@keeco/h2h').CompanionExecution['prepare']>> | undefined;
      try {
        companionPolicy =
          isH2h && !isCompanionGreetingActor(input.actor) && input.sessionId
            ? await options.h2h?.execution?.prepare(
                principal,
                input.sessionId,
                isGoalContinuationActor(input.actor)
              )
            : null;
      } catch {
        return { ok: false, reason: 'companion_policy_unavailable' };
      }
      if (isH2h && isGoalContinuationActor(input.actor)) {
        const fence = (
          input.actor.authorityCeiling as {
            goalContinuation?: { goalId?: string };
          }
        )?.goalContinuation;
        const goal =
          fence?.goalId && input.sessionId
            ? await options.session?.store.getGoal?.(
                { tenantId: principal.tenantId },
                input.sessionId,
                fence.goalId
              )
            : null;
        try {
          if (
            !goal?.authorization?.companionPolicy?.continuous ||
            !options.h2h?.execution ||
            !input.sessionId
          )
            throw new Error('missing_goal_policy');
          await options.h2h.execution.validate(
            principal,
            input.sessionId,
            goal.authorization.companionPolicy
          );
        } catch {
          return { ok: false, reason: 'companion_goal_authorization_changed' };
        }
      }
      const companionAllows = (capability: string) =>
        companionPolicy
          ? companionTaskAllows(capability, companionPolicy.delegatedTools)
          : h2hAllows(capability);
      if (
        isH2h &&
        (input.agentId ||
          input.agents?.length ||
          (!companionPolicy && input.skills?.length) ||
          input.connectors?.length ||
          plugins.length ||
          (input.parentRunId && !companionAllows('session.delegate')) ||
          input.runtimeMode ||
          input.documentReferences?.length)
      )
        return { ok: false, reason: 'h2h_task_requires_intent_suggestion' };
      const externalAgent = input.externalAgent;
      if (
        input.externalProjectGrantId &&
        ![
          'codex',
          'zcode',
          'workbuddy',
          'deepseek-harness',
          'hermes-agent',
          'openclaw',
          'cursor'
        ].includes(externalAgent ?? '')
      )
        return { ok: false, reason: 'external_project_unavailable' };
      if (externalAgent) {
        if (
          !options.externalAgents ||
          input.actor.type !== 'human' ||
          isH2h ||
          (input.kind !== 'advance' && input.kind !== 'queue') ||
          input.agentId ||
          input.agentDebug ||
          input.agents?.length ||
          plugins.length ||
          input.connectors?.length ||
          input.skills?.length ||
          input.documentReferences?.length ||
          input.resourceReferences?.length ||
          input.knowledgeBaseIds?.length ||
          input.runtimeMode ||
          input.targetRunId ||
          input.parentRunId
        )
          return { ok: false, reason: 'external_agent_selection_unavailable' };
        try {
          await options.externalAgents.require(principal, externalAgent);
        } catch (error) {
          const reason =
            error instanceof Error &&
            ['external_agent_authorization_required', 'external_agent_login_required'].includes(
              error.message
            )
              ? error.message
              : 'external_agent_not_ready';
          return { ok: false, reason };
        }
      }
      let commandBinding: unknown;
      try {
        commandBinding =
          !isH2h && input.actor.type === 'human' && options.commands
            ? await options.commands.resolve(principal, input.prompt, input.sessionId)
            : null;
      } catch (error) {
        return {
          ok: false,
          reason: (error as { code?: string }).code ?? 'session_command_unavailable'
        };
      }
      if (externalAgent && commandBinding)
        return { ok: false, reason: 'external_agent_selection_unavailable' };
      if (commandBinding && input.kind === 'steer')
        return { ok: false, reason: 'session_command_requires_next_turn' };
      if (commandBinding && (input.agentId || input.agentDebug || input.agents?.length))
        return { ok: false, reason: 'session_command_requires_default_assistant' };
      let documentReferences: SessionDocumentReference[] = [];
      if (input.documentReferences?.length) {
        if (
          input.actor.type !== 'human' ||
          principal.subject.kind !== 'user' ||
          !options.session?.documents
        )
          return { ok: false, reason: 'document_selection_unavailable' };
        if (input.agents?.length || input.agentId || plugins.length || input.connectors?.length)
          return { ok: false, reason: 'document_selection_requires_direct_session' };
        try {
          const validate = async () => {
            if (!input.sessionId) return; // Fresh authenticated admission has no Session relation yet.
            const scope = { tenantId: principal.tenantId },
              session = await options.session!.store.getSession(scope, input.sessionId);
            const members = await options.session!.store.listMemberships(scope, input.sessionId);
            if (!session || !readingPositionOf(session, members, 'human', principal.subject.id))
              throw new Error('document_session_access_revoked');
          };
          const read = () =>
            verifySessionDocumentReferences(
              options.session!.documents!,
              { tenantId: principal.tenantId, userId: principal.subject.id },
              input.documentReferences!
            );
          documentReferences = options.session.documentInput
            ? await options.session.documentInput(principal, validate, read)
            : await read();
        } catch (error) {
          return {
            ok: false,
            reason: error instanceof Error ? error.message : 'document_selection_unavailable'
          };
        }
        if (!nativeTools.includes('session.office'))
          return { ok: false, reason: 'document_editing_unavailable' };
      }
      const resourceReferences: { resourceId: string; versionRef: string; digest: string }[] = [];
      if (input.resourceReferences?.length) {
        if (!input.sessionId || !options.session?.resources || !selectedByUser)
          return { ok: false, reason: 'resource_reference_unavailable' };
        for (const reference of input.resourceReferences) {
          const version = await options.session.resources.describe(
            { tenantId: principal.tenantId },
            goalSelection ? { type: 'human', id: principal.subject.id } : input.actor,
            input.sessionId,
            reference.resourceId,
            reference.versionRef
          );
          if (!version) return { ok: false, reason: 'resource_reference_not_authorized' };
          resourceReferences.push({ ...reference, digest: version.digest });
        }
      }
      if (input.runtimeMode) {
        const mode = FIRST_PARTY_ORCHESTRATION_MODES.find((entry) => entry.key === 'adaptive')!;
        if (
          principal.subject.kind !== 'user' ||
          input.runtimeMode.id !==
            runtimeModeSelectionId(principal.tenantId, principal.subject.id, mode) ||
          input.runtimeMode.revision !== modeRevision(mode)
        )
          return { ok: false, reason: 'runtime_mode_unavailable_or_changed' };
      }
      let referenceContext: KnowledgeReferenceContext | undefined;
      if (input.knowledgeBaseIds?.length) {
        if (!options.knowledge || principal.subject.kind !== 'user' || !selectedByUser)
          return { ok: false, reason: 'knowledge_selection_unavailable' };
        referenceContext = { sources: [] };
        try {
          for (const baseId of [...new Set(input.knowledgeBaseIds)]) {
            const hits = await options.knowledge.retrieve(
              principal.tenantId,
              principal.subject.id,
              baseId,
              input.prompt
            );
            const bounded: KnowledgeReferenceContext['sources'][number]['hits'] = [];
            for (const hit of hits) {
              const text = hit.text;
              bounded.push({
                text,
                sourceRef: hit.sourceRef,
                score: hit.score,
                engineDocumentId: hit.engineDocumentId
              });
            }
            referenceContext.sources.push({ baseId, hits: bounded });
          }
        } catch (error) {
          return {
            ok: false,
            reason: (error as { code?: string }).code ?? 'knowledge_retrieval_failed'
          };
        }
      }
      if (
        [input.retryRunId, input.continuationRunId, input.parentRunId, input.targetRunId].filter(
          Boolean
        ).length > 1
      ) {
        return {
          ok: false,
          reason: input.retryRunId
            ? 'recovery_not_authorized'
            : input.continuationRunId
              ? 'continuation_not_authorized'
              : 'delegation_parent_not_authorized'
        };
      }
      const targetId =
        input.retryRunId ?? input.continuationRunId ?? input.parentRunId ?? input.targetRunId;
      const target = targetId ? await options.runStore.getRun(targetId) : null;
      const nonRetryContinuation = Boolean(input.continuationRunId && !input.retryRunId);
      if (input.retryRunId) {
        if (
          input.actor.type !== 'human' ||
          input.kind !== 'advance' ||
          !input.sessionId ||
          input.continuationRunId ||
          input.parentRunId ||
          input.targetRunId ||
          target?.status !== 'failed' ||
          target.barrier.active ||
          target.tenantId !== principal.tenantId ||
          target.workspaceId !== principal.workspaceId ||
          target.input.sessionContext?.sessionId !== input.sessionId ||
          target.input.sessionContext.parentRunId ||
          target.input.principal?.subject.kind !== 'user' ||
          target.input.principal.subject.id !== principal.subject.id ||
          target.input.principal.delegatedBy ||
          !(await options.runStore.revalidateSessionRun?.(target.id))?.ok ||
          !(await options.messages?.recoverableEffects?.(target.id))
        )
          return { ok: false, reason: 'recovery_not_authorized' };
        // Reuse the existing sealed-continuation binding path after verification.
        input = { ...input, continuationRunId: target.id };
      }
      let inherited = target?.binding;
      const entry =
        input.actor.type === 'service' && input.actor.id === 'execution-entry'
          ? (input.actor.authorityCeiling as {
              entryBinding?: ExecutionBinding;
              entryBudget?: import('@keeco/contracts').RunSubmit['budget'];
            })
          : undefined;
      if (entry?.entryBinding) {
        const binding = entry.entryBinding;
        if (
          targetId ||
          isH2h ||
          !isBindingIntact(binding) ||
          binding.principal.tenantId !== principal.tenantId ||
          binding.principal.workspaceId !== principal.workspaceId ||
          binding.principal.subject.kind !== principal.subject.kind ||
          binding.principal.subject.id !== principal.subject.id ||
          binding.principal.source !== principal.source
        )
          return { ok: false, reason: 'entry_binding_not_authorized' };
        inherited = binding;
      }
      if (targetId && (!target || target.tenantId !== principal.tenantId || !inherited))
        return { ok: false, reason: 'target_not_authorized' };
      // `targetRunId` is caller-supplied and is not re-checked for non-steer
      // inputs by session admission. Require an explicit matching sessionId and
      // workspace, and verify that the sealed binding matches this principal and
      // is intact before reading any inherited metadata or pin from it.
      if (
        input.targetRunId &&
        target &&
        inherited &&
        (target.workspaceId !== principal.workspaceId ||
          !input.sessionId ||
          target.input.sessionContext?.sessionId !== input.sessionId ||
          inherited.principal.tenantId !== principal.tenantId ||
          inherited.principal.workspaceId !== principal.workspaceId ||
          inherited.principal.subject.kind !== principal.subject.kind ||
          inherited.principal.subject.id !== principal.subject.id ||
          !isBindingIntact(inherited))
      )
        return { ok: false, reason: 'target_not_authorized' };
      if (input.kind === 'steer' && target?.input.sessionContext?.externalAgent)
        return { ok: false, reason: 'steer_not_supported' };
      if (input.kind === 'steer' && input.targetRunId && inherited?.graph) {
        const supported = await options.graphRuns?.()?.supportsGraphSteerInput(input.targetRunId);
        if (supported === false) return { ok: false, reason: 'steer_not_supported' };
        if (supported !== true) return { ok: false, reason: 'graph_execution_unavailable' };
      }
      if (input.continuationRunId) {
        if (
          (input.actor.type !== 'service' && !input.retryRunId) ||
          !input.sessionId ||
          target?.input.sessionContext?.sessionId !== input.sessionId ||
          target.input.principal?.subject.kind !== principal.subject.kind ||
          target.input.principal.subject.id !== principal.subject.id ||
          !(await options.runStore.revalidateSessionRun?.(target.id))?.ok
        )
          return { ok: false, reason: 'continuation_not_authorized' };
        // Continue under the original authenticated account, not the answerer's
        // credentials. The ledger run above has been revalidated; only recover
        // an omitted authentication reference, never overwrite a supplied one.
        if (!principal.accountAuthentication && inherited?.principal.accountAuthentication)
          principal = {
            ...principal,
            accountAuthentication: inherited.principal.accountAuthentication
          };
        if (!principal.localOwnerAuthentication && inherited?.principal.localOwnerAuthentication)
          principal = {
            ...principal,
            localOwnerAuthentication: inherited.principal.localOwnerAuthentication
          };
      }
      // A conversational prompt starts a new turn. Revalidate its source above
      // to recover the owner, then resolve today's authorized conversation tools
      // (a greeting deliberately had only session.prompt). Task questions retain
      // their original sealed binding.
      if (
        input.continuationRunId &&
        (input.actor.authorityCeiling as { questionResponseMode?: string } | null)
          ?.questionResponseMode === 'respond'
      )
        inherited = undefined;
      if (
        input.parentRunId &&
        (!target ||
          !input.sessionId ||
          target?.input.sessionContext?.sessionId !== input.sessionId ||
          target.input.principal?.subject.id !== principal.subject.id ||
          !(await options.runStore.revalidateSessionRun?.(target.id))?.ok)
      )
        return { ok: false, reason: 'delegation_parent_not_authorized' };
      if (
        (nonRetryContinuation || input.parentRunId) &&
        target?.input.sessionContext?.discussionReview
      )
        return { ok: false, reason: 'discussion_review_origin_required' };
      let catalogSelection:
        Awaited<ReturnType<NonNullable<typeof options.catalogDelegates>>>[number] | undefined;
      if (input.catalogTarget) {
        const ref = input.catalogTarget;
        const pin = inherited?.catalogCandidates?.find(
          (item) => item.kind === ref.kind && item.id === ref.id
        );
        if (
          !pin ||
          !inherited ||
          !isBindingIntact(inherited) ||
          !options.catalogDelegates ||
          !input.parentRunId ||
          input.kind ||
          input.agentId ||
          plugins.length ||
          input.connectors?.length ||
          input.skills?.length ||
          input.agents?.length ||
          externalAgent ||
          isH2h ||
          target?.input.principal?.delegatedBy ||
          target?.parentRunId ||
          target?.input.sessionContext?.parentRunId ||
          inherited.agent ||
          inherited.agentDebug ||
          !inherited.tools.some((tool) => tool.capability === 'catalog.consult') ||
          target?.barrier.active ||
          target?.status !== 'running'
        )
          return { ok: false, reason: 'catalog_target_not_admitted' };
        const live = await options.catalogDelegates(principal, ref);
        catalogSelection = live.find(
          (item) =>
            item.kind === pin.kind &&
            item.id === pin.id &&
            catalogDelegateDigest(item) === pin.digest
        );
        if (!catalogSelection) return { ok: false, reason: 'catalog_target_changed' };
      }
      if (inherited) {
        if (input.modelId && input.modelId !== inherited.model?.identifier)
          return { ok: false, reason: 'steer_cannot_change_model' };
        for (const selected of plugins) {
          const composed = inherited.pluginComposition?.find(
            (row) => JSON.stringify(row.selection) === JSON.stringify(selected)
          );
          if (composed) continue;
          if ('cordis' in selected && inherited.pluginComposition)
            return { ok: false, reason: 'steer_cannot_change_plugin_composition' };
          const pinned = inherited.tools.find((t) =>
            'cordis' in selected
              ? t.cordis?.sourceNamespace === selected.cordis.sourceNamespace &&
                t.cordis.packageKey === selected.cordis.packageKey
              : t.plugin?.installationId === selected.installationId
          );
          if (
            !pinned ||
            ('installationId' in selected &&
              pinned.plugin?.installationControlVersion !== selected.controlVersion) ||
            selected.operations.some(
              (op) =>
                !(
                  'cordis' in selected
                    ? (pinned.cordis?.selectionOperations ?? [])
                    : pinned.operations
                ).includes(op)
            )
          )
            return { ok: false, reason: 'steer_cannot_expand_plugin_authority' };
        }
        for (const selected of input.skills ?? []) {
          const pinned = inherited.skills.find((skill) => skill.skillId === selected.skillId);
          if (!pinned || pinned.revisionId !== selected.revisionId)
            return { ok: false, reason: 'steer_cannot_expand_skill_authority' };
        }
        // T6: a steer (or any inherited-binding submission) may only re-assert
        // the connector authorizations already sealed on the target run — never
        // a different account, and never operations beyond the sealed consent.
        for (const selected of input.connectors ?? []) {
          const pinned = inherited.tools.find(
            (t) => t.connector?.connectionId === selected.connectionId
          );
          if (
            !pinned ||
            pinned.connector?.connectorId !== selected.connectorId ||
            selected.operations.some((op) => !pinned.connector!.grantedOperations.includes(op))
          )
            return { ok: false, reason: 'steer_cannot_expand_connector_authority' };
        }
      }
      const agentDebug = input.agentDebug ?? inherited?.agentDebug;
      if (
        input.agentDebug &&
        (input.actor.type !== 'human' ||
          input.agentId ||
          input.agents?.length ||
          input.modelId ||
          input.connectors?.length ||
          input.skills?.length ||
          input.runtimeMode ||
          input.parentRunId ||
          input.targetRunId ||
          input.executionOptions)
      )
        return { ok: false, reason: 'agent_debug_isolation_required' };
      if (agentDebug && !options.graphRuns?.())
        return { ok: false, reason: 'graph_execution_unavailable' };
      // T8 调试配额: only a FRESH admission (no inherited debug binding to
      // continue from) consumes a slot. The count is live runs, so a settled
      // turn frees its slot immediately; the refusal reason maps to a friendly
      // message at the session surface instead of a generic admission refusal.
      if (input.agentDebug && !inherited?.agentDebug && options.debugQuota) {
        if (principal.subject.kind !== 'user')
          return { ok: false, reason: 'agent_debug_isolation_required' };
        const active = await options.debugQuota.countActiveDebugRuns({
          tenantId: principal.tenantId,
          subjectId: principal.subject.id
        });
        if (active >= options.debugQuota.maxConcurrentDebugRuns)
          return { ok: false, reason: 'debug_quota_exceeded' };
      }
      if (input.agentInstallationId && !input.agentId)
        return { ok: false, reason: 'agent_selection_unavailable' };
      const resolveSelectedAgent = async (
        agentId: string,
        installationId?: string,
        installationRevisionId?: string
      ) => {
        if (!options.resolveAgent) throw new Error('agent_selection_unavailable');
        const reference = installationId
          ? await options.resolveAgent(principal.tenantId, agentId, {
              principal,
              installationId,
              ...(installationRevisionId ? { installationRevisionId } : {})
            })
          : await options.resolveAgent(principal.tenantId, agentId);
        if (
          reference.agentId !== agentId ||
          (installationId && reference.installationId !== installationId)
        )
          throw new Error('agent_installation_selection_mismatch');
        return reference;
      };
      let agent: import('@keeco/agent-runtime').AgentSubmissionReference | undefined =
        inherited?.agent
          ? {
              agentId: inherited.agent.agentId,
              installationId: inherited.agent.installationId,
              expected: inherited.agent
            }
          : undefined;
      // G1 delegation lane: a fan-out child may bind exactly the agent the
      // user RECORDED in the delegating actor's durable ceiling — that is the
      // only way a non-human actor (dispatch/recovery rebuild the child as
      // {type:'agent'}) ever resolves an agent. No lane picks agents itself.
      const recordedSelection = (
        input.actor.authorityCeiling as {
          agentSelection?: { agentId: string; installationId?: string }[];
        } | null
      )?.agentSelection;
      const delegationLaneAgent =
        input.parentRunId !== undefined &&
        input.agentId !== undefined &&
        recordedSelection?.some(
          (entry) =>
            entry.agentId === input.agentId && entry.installationId === input.agentInstallationId
        ) === true;
      let freshAgent = false;
      if (catalogSelection?.kind === 'agent') {
        agent = catalogSelection.agent;
        freshAgent = true;
      }
      if (input.agentId) {
        if (!options.resolveAgent || (!selectedByUser && !delegationLaneAgent))
          return { ok: false, reason: 'agent_selection_unavailable' };
        if (
          inherited &&
          input.parentRunId === undefined &&
          input.agentInstallationId &&
          (inherited.agent?.agentId !== input.agentId ||
            inherited.agent.installationId !== input.agentInstallationId)
        )
          return {
            ok: false,
            reason: input.targetRunId
              ? 'steer_cannot_change_agent'
              : 'agent_installation_selection_mismatch'
          };
        // Steer may only re-assert the target run's OWN agent (never change
        // it); the delegation lane is a NEW run with its own binding, so the
        // parent's agent is irrelevant there.
        if (
          input.targetRunId !== undefined &&
          inherited &&
          input.agentId !== inherited.agent?.agentId
        )
          return { ok: false, reason: 'steer_cannot_change_agent' };
        // Fresh binding whenever there is no run to inherit from, or an
        // explicit agent choice on the delegation lane (a recorded selection
        // or a human's direct consent) — the child seals its OWN binding.
        if (!inherited || input.parentRunId !== undefined) {
          try {
            agent = await resolveSelectedAgent(
              input.agentId,
              input.agentInstallationId,
              input.agentInstallationRevisionId
            );
            freshAgent = true;
          } catch (error) {
            return {
              ok: false,
              reason: (error as { code?: string }).code ?? 'agent_selection_unavailable'
            };
          }
        }
      }
      // G1: validate a multi-agent selection up front — every entry must
      // resolve for real or the refusal is honest and the draft stays usable
      // (S02). The mainline run itself stays GENERIC: each entry binds its
      // own delegation child later, so nothing here widens this binding.
      if (input.agents?.length) {
        if (input.actor.type !== 'human' || !options.resolveAgent)
          return { ok: false, reason: 'agent_selection_unavailable' };
        for (const entry of input.agents) {
          try {
            await resolveSelectedAgent(
              entry.agentId,
              entry.installationId,
              entry.installationRevisionId
            );
          } catch (error) {
            return {
              ok: false,
              reason: (error as { code?: string }).code ?? 'agent_selection_unavailable'
            };
          }
        }
      }
      if (agent && input.connectors?.length)
        return { ok: false, reason: 'agent_publication_controls_connector_selection' };
      if (agent && input.skills?.length)
        return { ok: false, reason: 'agent_publication_controls_skill_selection' };
      let inheritedOptions = target?.input.sessionContext?.executionOptions;
      if (
        !inheritedOptions &&
        target &&
        input.sessionId &&
        options.session &&
        (input.parentRunId || input.continuationRunId)
      ) {
        const sequence =
          target.input.sessionContext?.answeringInputSeq ??
          target.input.sessionContext?.sourceInputSeq;
        if (sequence !== undefined && sequence > 0) {
          const recorded = (
            await options.session.admission.listInputs(
              { tenantId: principal.tenantId },
              input.sessionId,
              { afterSeq: sequence - 1, limit: 1, withAuthorityCeiling: true }
            )
          )[0];
          if (recorded?.inputSeq === sequence)
            inheritedOptions = (
              recorded.authorityCeiling as {
                executionOptions?: import('@keeco/plugins/sessions').SessionExecutionOptions;
              } | null
            )?.executionOptions;
        }
      }
      const executionOptions = {
        ...inheritedOptions,
        ...(target && effectiveApprovalMode(target)
          ? { approvalMode: effectiveApprovalMode(target) }
          : {}),
        ...input.executionOptions
      };
      const taskMode = inheritedTaskMode(
        inheritedOptions?.taskMode,
        input.executionOptions?.taskMode
      );
      if (taskMode) executionOptions.taskMode = taskMode;
      if (externalAgent && taskMode && taskMode !== 'execute')
        return {
          ok: false,
          reason: '当前外部执行器尚未验证问答或计划模式约束，请使用原生会话或选择执行。'
        };
      const requestedPreset = input.executionOptions?.preset;
      const pinnedPreset = inherited?.sessionPreset;
      if (inherited && requestedPreset && requestedPreset !== (pinnedPreset?.id ?? 'standard'))
        return { ok: false, reason: '续跑沿用已接纳的能力预设。要切换预设，请发送新任务。' };
      // A queued input with an explicit empty plugin selection is its own
      // admission: host plugin defaults are skipped and the target binding's
      // plugin tools are not reused. An omitted list is not a selection at all,
      // so it keeps the ordinary host defaults (channel `/queue`, for example).
      const queuedWithoutPlugins =
        input.kind === 'queue' && !pluginsOmitted && plugins.length === 0;
      // The queued turn still runs under the target's preset, model, skills and
      // connector pins. Agent, debug and workflow bindings own their tool set
      // and stay sealed; an ordinary session binding is reused with only its
      // Session plugin tools and composition removed.
      const queuedBinding =
        queuedWithoutPlugins && inherited && !catalogSelection
          ? inherited.agent || inherited.agentDebug || inherited.graph
            ? inherited
            : withoutSessionPlugins(inherited)
          : undefined;
      const inheritedForExecution = queuedWithoutPlugins ? undefined : inherited;
      const ordinaryNative =
        !externalAgent &&
        !agent &&
        !agentDebug &&
        !decision &&
        !researchLane &&
        !isH2h &&
        !commandBinding &&
        !documentReferences.length &&
        !input.agents?.length &&
        !catalogSelection &&
        !input.parentRunId &&
        selectedByUser;
      let presetId = requestedPreset ?? pinnedPreset?.id ?? 'standard';
      if (
        !requestedPreset &&
        !inherited &&
        ordinaryNative &&
        options.session &&
        input.sessionId &&
        input.actor.type === 'human'
      ) {
        const scope = { tenantId: principal.tenantId };
        const session = await options.session.store.getSession(scope, input.sessionId);
        if (session) {
          const members = await options.session.store.listMemberships(scope, input.sessionId);
          const position = readingPositionOf(session, members, 'human', input.actor.id);
          if (position)
            presetId = await recordedSessionPreset(
              options.session.admission,
              session,
              input.actor.id,
              position.historyFromInputSeq
            );
        }
      }
      const preset =
        !inheritedForExecution && ordinaryNative ? nativeSessionPresets[presetId] : undefined;
      const scopedPreset =
        preset && preset.capabilities !== 'host' ? preset.capabilities : undefined;
      if (
        (requestedPreset && requestedPreset !== 'standard' && !ordinaryNative && !pinnedPreset) ||
        (pinnedPreset && pinnedPreset.id !== 'standard' && input.parentRunId) ||
        ((scopedPreset || (pinnedPreset && pinnedPreset.id !== 'standard')) &&
          (plugins.length || input.connectors?.length))
      )
        return {
          ok: false,
          reason: '当前组合需要使用通用能力预设。请在新任务中切换预设或移除额外选择。'
        };
      const presetTools = scopedPreset
        ? nativeTools.filter((id) => scopedPreset.includes(id))
        : nativeTools;
      // Task intent is sealed by Session, not forwarded as model parameters.
      const runOptions = { ...executionOptions };
      delete runOptions.taskMode;
      delete runOptions.preset;
      // Existing, goal-authorized and published-agent bindings own their model selection.
      // Policy choice is allowed only for a fresh native admission and is then reauthorized
      // by prepareSessionExecution through the original model authority.
      let selectedModel =
        input.modelId ??
        (input.parentRunId || queuedWithoutPlugins ? inherited?.model?.identifier : undefined) ??
        companionPolicy?.modelId;
      if (
        options.modelSelection &&
        !externalAgent &&
        !inherited &&
        !agent &&
        !agentDebug &&
        !isGoalContinuationActor(input.actor)
      ) {
        const selected = await options.modelSelection.select(
          {
            principal,
            prompt: input.prompt,
            idempotencyKey: input.idempotencyKey,
            role: input.parentRunId ? 'worker' : 'main',
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            ...(runOptions.modelParameters && Object.keys(runOptions.modelParameters).length
              ? { requireMatchingParameterProfile: true }
              : {}),
            ...(selectedModel ? { explicitKey: selectedModel } : {})
          },
          AbortSignal.timeout(5000)
        );
        if (selected) selectedModel = selected.key;
      }
      let automaticPlugins: readonly SessionPluginSelection[] | undefined;
      let skills = catalogSelection?.kind === 'skill' ? catalogSelection.skills : input.skills;
      let candidates: ExecutionBinding['catalogCandidates'];
      const namedSkill = /^\s*\/([\p{L}\p{N}_.-]+)(?=\s|$)/u.exec(input.prompt)?.[1];
      if (
        (options.defaultSessionPlugins || options.namedSkill || options.catalogDelegates) &&
        !plugins.length &&
        !skills?.length &&
        !input.connectors?.length &&
        !input.agents?.length &&
        !commandBinding &&
        principal.subject.kind === 'user' &&
        !externalAgent &&
        !decision &&
        !researchLane &&
        !isCompanionGreetingActor(input.actor) &&
        !isH2h &&
        !inherited &&
        !agent &&
        !agentDebug &&
        !documentReferences.length &&
        !isGoalContinuationActor(input.actor)
      ) {
        if (namedSkill && options.namedSkill) {
          try {
            skills = await options.namedSkill(principal, namedSkill);
          } catch (error) {
            return {
              ok: false,
              reason: error instanceof Error ? error.message : 'skill_selection_unavailable'
            };
          }
        }
        if (
          !scopedPreset &&
          !skills?.length &&
          !principal.delegatedBy &&
          options.catalogDelegates
        ) {
          candidates = (await options.catalogDelegates(principal)).map((item) => ({
            id: item.id,
            kind: item.kind,
            digest: catalogDelegateDigest(item)
          }));
        }
        if (!scopedPreset && !skills?.length && !principal.delegatedBy && !queuedWithoutPlugins)
          automaticPlugins = await options
            .defaultSessionPlugins?.(principal, nativeTools)
            .catch(() => []);
      }
      const result = await runs.prepareSessionExecution(
        {
          ...(decision
            ? { ...runOptions, approvalMode: 'always_ask' as const }
            : externalAgent
              ? { approvalMode: executionOptions.approvalMode }
              : runOptions),
          ...(researchLane
            ? { budget: MEETING_RESEARCH_BUDGET }
            : entry?.entryBudget
              ? { budget: entry.entryBudget }
              : {}),
          idempotencyKey: input.idempotencyKey,
          prompt: input.prompt,
          ...(catalogSelection?.kind === 'skill'
            ? { tools: [] }
            : decision
              ? { tools: ['agenda.events.update'] }
              : externalAgent
                ? {
                    tools: [externalAgentRunCapability(externalAgent)]
                  }
                : researchLane
                  ? {
                      tools: nativeTools.filter((tool) =>
                        (MEETING_RESEARCH_TOOLS as readonly string[]).includes(tool)
                      )
                    }
                  : isCompanionGreetingActor(input.actor)
                    ? { tools: ['session.prompt'] }
                    : isH2h
                      ? { tools: nativeTools.filter(companionAllows) }
                      : inheritedForExecution && !freshAgent
                        ? { tools: inheritedForExecution.tools.map((t) => t.capability) }
                        : agent || agentDebug
                          ? {}
                          : {
                              tools: documentReferences.length
                                ? ['session.office']
                                : [...presetTools]
                            }),
          ...(!externalAgent && selectedModel ? { modelPreference: selectedModel } : {})
        },
        {
          principal,
          plugins,
          onDemandPluginContext:
            options.onDemandPluginContext === true &&
            ordinaryNative &&
            !scopedPreset &&
            !queuedWithoutPlugins &&
            !plugins.length &&
            !skills?.length &&
            !input.connectors?.length &&
            !documentReferences.length,
          ...(automaticPlugins?.length ? { automaticPlugins } : {}),
          includeConnectionTools:
            !scopedPreset &&
            !decision &&
            !isH2h &&
            !researchLane &&
            !externalAgent &&
            !documentReferences.length &&
            !inherited &&
            !queuedWithoutPlugins,
          ...(input.connectors?.length ? { connectors: input.connectors } : {}),
          ...(skills?.length ? { skills } : {}),
          ...(agent ? { agent } : {}),
          ...(agentDebug ? { agentDebug } : {}),
          ...(queuedBinding
            ? { existingBinding: queuedBinding }
            : inheritedForExecution && !freshAgent && !catalogSelection
              ? { existingBinding: inheritedForExecution }
              : {})
        }
      );
      if (result.outcome === 'refused') return { ok: false, reason: result.reason };
      if (
        scopedPreset &&
        !queuedBinding &&
        result.binding.tools.some((tool) => !scopedPreset.includes(tool.capability))
      )
        return { ok: false, reason: '会话执行器返回了能力预设范围之外的工具。' };
      const binding = preset
        ? buildExecutionBinding({
            ...result.binding,
            sessionPreset: {
              id: presetId,
              revision: executionValueDigest(preset),
              initialTools: preset.initialTools.filter((id) =>
                result.binding.tools.some((tool) => tool.capability === id)
              ),
              ...(preset.instruction ? { instruction: preset.instruction } : {})
            }
          })
        : result.binding;
      if (
        catalogSelection &&
        (binding.graph ||
          !inherited ||
          !inherited.model ||
          executionValueDigest(binding.model) !== executionValueDigest(inherited.model))
      )
        return { ok: false, reason: 'catalog_consultation_model_changed' };
      if (
        decision &&
        (binding.agent ||
          binding.graph ||
          binding.applicationInstructions?.length ||
          binding.skills.length ||
          binding.applicationInstructions?.length ||
          binding.pluginComposition?.length ||
          binding.tools.length !== 1 ||
          binding.tools[0]?.capability !== 'agenda.events.update')
      )
        return { ok: false, reason: 'goal_operation_binding_unavailable' };
      if (binding.graph && taskMode && taskMode !== 'execute')
        return {
          ok: false,
          reason: '当前工作流尚未验证问答或计划模式约束，请使用原生会话或选择执行。'
        };
      if (
        isH2h &&
        (binding.agent ||
          binding.graph ||
          binding.tools.some((t) => !companionAllows(t.capability)))
      )
        return { ok: false, reason: 'h2h_task_requires_intent_suggestion' };
      // Fan-out Agents receive the same user-approved session composition,
      // retaining its pins instead of resolving newer versions mid-task.
      const inheritedPlugins = freshAgent
        ? (inherited?.tools.filter(
            (tool) =>
              tool.sessionPlugin && !isOnDemandSessionTool(tool, inherited?.pluginComposition)
          ) ?? [])
        : [];
      const inheritedComposition = freshAgent
        ? inherited?.pluginComposition?.filter((entry) => !entry.onDemand)
        : undefined;
      const inheritedCapabilities = new Set(inheritedPlugins.map((tool) => tool.capability));
      const childTools = [
        ...binding.tools.filter((tool) => !inheritedCapabilities.has(tool.capability)),
        ...inheritedPlugins
      ];
      return {
        ok: true,
        ...(plugins.length ? { pluginHistory: selectedPluginHistory(binding, plugins) } : {}),
        ...(input.retryRunId ? { recoveryRunId: input.retryRunId } : {}),
        ...(companionPolicy ? { companionPolicy: companionPolicy.stamp } : {}),
        ...(input.retryRunId && target?.input.sessionContext?.discussionReview
          ? {
              recoveredReview: {
                inputId: target.input.sessionContext.discussionReview.inputId,
                policyRevision: target.input.sessionContext.policyRevision,
                originalRequestId:
                  target.input.sessionContext.discussionReview.originalRequestId ??
                  target.input.sessionContext.discussionReview.requestId
              }
            }
          : {}),
        ...(commandBinding ? { commandBinding } : {}),
        ...(agentDebug && !inherited?.agentDebug
          ? { debugRunLimit: options.debugQuota?.maxConcurrentDebugRuns ?? 2 }
          : {}),
        executionBinding:
          decision && executionGoal
            ? buildExecutionBinding({
                ...binding,
                goalOperation: {
                  goalId: executionGoal.id,
                  decisionRevision: decision.revision,
                  capability: 'agenda.events.update',
                  arguments: decision.arguments,
                  argumentsDigest: executionValueDigest(decision.arguments)
                }
              })
            : input.parentRunId
              ? buildExecutionBinding({
                  ...binding,
                  ...(!catalogSelection && inheritedComposition?.length
                    ? { pluginComposition: inheritedComposition }
                    : {}),
                  workspaceSkillDiscovery: undefined,
                  onDemandPluginContext: undefined,
                  catalogCandidates: [],
                  ...(catalogSelection ? { pluginComposition: [], catalogConsultation: true } : {}),
                  tools:
                    catalogSelection ||
                    (input.actor.authorityCeiling as { revisionTask?: boolean } | undefined)
                      ?.revisionTask
                      ? []
                      : childTools.filter((tool) => tool.capability !== 'session.question')
                })
              : candidates
                ? buildExecutionBinding({
                    ...binding,
                    workspaceSkillDiscovery: true,
                    catalogCandidates: candidates
                  })
                : binding,
        ...(input.parentRunId || input.continuationRunId
          ? { executionOptions }
          : scopedPreset
            ? { executionOptions: { ...executionOptions, preset: presetId } }
            : {}),
        ...(documentReferences.length ? { documentReferences } : {}),
        ...(resourceReferences.length ? { resourceReferences } : {}),
        ...(referenceContext ? { referenceContext } : {}),
        ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
        ...((input.parentRunId || input.continuationRunId) && target?.input.sessionContext
          ? { historyFromInputSeq: target.input.sessionContext.sourceInputSeq }
          : {})
      };
    },
    async submitRun(input) {
      let saved = (
        input.actor.authorityCeiling as { executionBinding?: ExecutionBinding } | undefined
      )?.executionBinding;
      try {
        if (!saved || !isBindingIntact(saved))
          return { outcome: 'refused', reason: 'missing_execution_binding' };
        if (saved.catalogConsultation && (input.runRole !== 'child' || !input.parentRunId))
          return { outcome: 'refused', reason: 'catalog_target_not_admitted' };
      } catch {
        return { outcome: 'refused', reason: 'invalid_execution_binding' };
      }
      let executionPrincipal = principalOf(input.actor);
      const companionStamp = (
        input.actor.authorityCeiling as { companionPolicy?: unknown } | undefined
      )?.companionPolicy;
      if (companionStamp) {
        if (!options.h2h?.execution)
          return { outcome: 'refused', reason: 'companion_runtime_not_connected' };
        try {
          await options.h2h.execution.validate(executionPrincipal, input.sessionId, companionStamp);
        } catch {
          return { outcome: 'refused', reason: 'companion_policy_changed' };
        }
      }
      const continuationRunId = (
        input.actor.authorityCeiling as { continuationRunId?: string } | undefined
      )?.continuationRunId;
      if (
        input.actor.type === 'service' &&
        continuationRunId &&
        !executionPrincipal.accountAuthentication &&
        saved.principal.accountAuthentication
      )
        executionPrincipal = {
          ...executionPrincipal,
          accountAuthentication: saved.principal.accountAuthentication
        };
      if (
        input.actor.type === 'service' &&
        continuationRunId &&
        !executionPrincipal.localOwnerAuthentication &&
        saved.principal.localOwnerAuthentication
      )
        executionPrincipal = {
          ...executionPrincipal,
          localOwnerAuthentication: saved.principal.localOwnerAuthentication
        };
      if (input.kind === 'steer') {
        if (input.targetRunId && options.steer) {
          const outcome = await options.steer.deliver({
            tenantId: principalOf(input.actor).tenantId,
            runId: input.targetRunId,
            inputId: input.inputId,
            text: input.prompt
          });
          if (outcome === 'delivered') return { outcome: 'duplicate', runId: input.targetRunId };
          if (outcome === 'steer_not_supported') return { outcome: 'refused', reason: outcome };
        }
        return {
          outcome: 'deferred',
          reason: 'steer_run_input_adoption_pending'
        };
      }
      let snapshot: import('@keeco/agent-runtime').RunSessionContext | undefined;
      const ceiling = input.actor.authorityCeiling as
        | {
            discussionReview?: {
              inputId: string;
              policyRevision: number;
              originalRequestId?: string;
            };
            executionOptions?: import('@keeco/contracts').SessionExecutionOptions;
          }
        | undefined;
      if (ceiling?.discussionReview) {
        const review = ceiling.discussionReview;
        if (
          input.actor.type !== 'human' ||
          input.runRole === 'child' ||
          !saved.agent ||
          ceiling.executionOptions?.taskMode !== 'ask'
        )
          return { outcome: 'refused', reason: 'discussion_reference_changed' };
        const source = await options.session?.admission.readDiscussionReview?.(
          executionPrincipal.tenantId,
          input.sessionId,
          input.actor.id,
          input.inputId,
          review.inputId,
          saved.agent.agentId,
          saved.agent.revisionId
        );
        if (!source || source.policyRevision !== review.policyRevision)
          return { outcome: 'refused', reason: 'discussion_reference_changed' };
        // The member commissioned this statement. Other conversation, private artifacts
        // and ambient memory do not belong in its model context.
        const sections = [
          {
            role: 'notice' as const,
            inputId: review.inputId,
            text: JSON.stringify({ memberStatement: source.text, authorId: source.authorId })
          }
        ];
        if (review.originalRequestId) {
          const original = await options.session?.admission.readDiscussionReview?.(
            executionPrincipal.tenantId,
            input.sessionId,
            input.actor.id,
            review.originalRequestId,
            review.inputId,
            saved.agent.agentId,
            saved.agent.revisionId
          );
          if (!original || original.policyRevision !== review.policyRevision)
            return { outcome: 'refused', reason: 'discussion_reference_changed' };
          sections.push({
            role: 'notice',
            inputId: review.originalRequestId,
            text: JSON.stringify({ originalReviewRequest: original.instruction })
          });
        }
        snapshot = {
          sessionId: input.sessionId,
          policyRevision: source.policyRevision,
          sourceInputSeq: source.sourceSeq,
          answeringInputSeq: source.requestSeq,
          discussionReview: {
            requestId: input.inputId,
            inputId: review.inputId,
            ...(review.originalRequestId ? { originalRequestId: review.originalRequestId } : {})
          },
          executionOptions: ceiling.executionOptions,
          sections,
          digest: requireDefaultAgentProtocolHash().sha256Hex(JSON.stringify(sections))
        };
      } else if (options.session) {
        const principal = principalOf(input.actor);
        const scope = { tenantId: principal.tenantId };
        const session = await options.session.store.getSession(scope, input.sessionId);
        const accepted = await options.session.admission.getInput(
          scope,
          input.sessionId,
          input.inputId
        );
        if (!session || (!accepted && input.runRole !== 'child'))
          return { outcome: 'refused', reason: 'session_input_unavailable' };
        const memberships = await options.session.store.listMemberships(scope, session.id);
        const currentPosition = readingPositionOf(
          session,
          memberships,
          principal.subject.kind === 'user' ? 'human' : 'service',
          principal.subject.id
        );
        // Internal lanes must carry a current Session grant too; a model binding
        // alone is not permission to read all conversation history.
        if (!currentPosition)
          return { outcome: 'refused', reason: 'session_context_not_authorized' };
        const ceiling = (
          input.actor.authorityCeiling as { historyFromInputSeq?: number } | undefined
        )?.historyFromInputSeq;
        const position = {
          ...currentPosition,
          historyFromInputSeq: Math.max(currentPosition.historyFromInputSeq, ceiling ?? 0)
        };
        await options.messages?.reconcile(scope, session.id);
        await new SessionItemProjection({ store: options.session.store }).advance(
          scope,
          session.id
        );
        const context = new SessionContextService({
          ...options.session,
          runs: {
            getRun: async (tenantId, runId) => {
              const run = await options.runStore.getRun(runId);
              return run?.tenantId === tenantId ? { runId, output: run.output } : null;
            },
            ...(options.messages
              ? {
                  ...(options.messages.createContextReader
                    ? {
                        createContextReader: (tenantId: string, sessionId: string) =>
                          options.messages!.createContextReader!(tenantId, sessionId)
                      }
                    : {}),
                  getMessage: (
                    tenantId: string,
                    sessionId: string,
                    runId: string,
                    callId: string
                  ) => options.messages!.getMessage(tenantId, sessionId, runId, callId),
                  getCall: (tenantId: string, sessionId: string, runId: string, callId: string) =>
                    options.messages!.getCall(tenantId, sessionId, runId, callId)
                }
              : {})
          }
        });
        // Follow only server-sealed question continuations. A fresh advance/queue
        // starts a new request even when older plans remain in the timeline.
        const planRunIds: string[] = [];
        const recovery =
          accepted?.actorType === 'human' && accepted.actorId === principal.subject.id
            ? (accepted.authorityCeiling as { recoveryRunId?: string } | null)?.recoveryRunId
            : undefined;
        const continuation =
          recovery ??
          (accepted?.actorType === 'service' && accepted.actorId === 'delegation'
            ? (accepted.authorityCeiling as { continuationRunId?: string } | null)
                ?.continuationRunId
            : undefined);
        const questionResponseMode =
          (
            accepted?.authorityCeiling as {
              questionResponseMode?: 'continue' | 'respond';
            } | null
          )?.questionResponseMode ?? 'continue';
        let continuedToolNames: string[] = [];
        if (continuation) {
          const prior = await options.runStore.getRun(continuation);
          if (
            prior?.tenantId === scope.tenantId &&
            prior.input.sessionContext?.sessionId === session.id
          ) {
            planRunIds.push(continuation);
            const previous = prior.input.sessionContext;
            if (
              !recovery &&
              input.runRole !== 'child' &&
              questionResponseMode === 'continue' &&
              prior.executionKind === 'harness' &&
              prior.status === 'succeeded' &&
              prior.input.principal?.workspaceId === principal.workspaceId &&
              principal.subject.kind === 'user' &&
              prior.input.principal.subject.kind === 'user' &&
              prior.input.principal.subject.id === principal.subject.id &&
              previous.sourceInputSeq >= position.historyFromInputSeq
            ) {
              // Prefer the most recent search. Carry names across consecutive questions,
              // never tool definitions, binding grants or provider replay state.
              const recent = await options.runStore
                .listNativeDiscoveredTools?.(prior.id)
                .catch(() => []);
              continuedToolNames = [
                ...new Set([...(recent ?? []), ...(previous.continuedToolNames ?? [])])
              ]
                .filter((name) => name.length > 0 && name.length <= 256)
                .slice(0, 32);
            }
            // A yielded continuation may have inherited the original plan without
            // writing another one; the previous snapshot already limits its ancestry.
            for (const section of prior.input.sessionContext.sections) {
              if (section.role !== 'notice') continue;
              try {
                const id = (JSON.parse(section.text) as { historicalPlan?: { runId?: unknown } })
                  .historicalPlan?.runId;
                if (typeof id === 'string' && !planRunIds.includes(id)) planRunIds.push(id);
              } catch {
                /* ordinary notices are not JSON */
              }
            }
          }
        }
        // A members-visible answer cannot consume owner-only reference data.
        let built =
          input.runRole === 'child'
            ? { sections: [] }
            : await context.buildSnapshot(scope, session.id, {
                position: { ...position, audience: 'members' },
                beforeInputSeq: accepted!.inputSeq,
                planRunIds
              });
        if (
          'digest' in built &&
          options.autoCompaction &&
          saved.model &&
          input.runRole !== 'child' &&
          input.actor.type === 'human' &&
          position.audience === 'owner' &&
          position.historyFromInputSeq <= 1
        ) {
          const sourceDigest = built.digest;
          const validateControl = async () => {
            const fresh = await options.session!.store.getSession(scope, session.id);
            const members = await options.session!.store.listMemberships(scope, session.id);
            const current =
              fresh && readingPositionOf(fresh, members, 'human', principal.subject.id);
            const freshInput = await options.session!.admission.getInput(
              scope,
              session.id,
              input.inputId
            );
            if (
              !fresh ||
              fresh.lifecycle !== 'open' ||
              (fresh.dispatchPaused && !sentNow(freshInput)) ||
              fresh.stopEpoch !== input.stopEpoch ||
              current?.audience !== 'owner' ||
              current.historyFromInputSeq > 1
            )
              throw new Error('session_auto_compaction_unauthorized');
            if (
              !freshInput ||
              ['canceled', 'rejected', 'failed', 'withdrawn', 'blocked'].includes(freshInput.status)
            )
              throw new Error('session_auto_compaction_input_unavailable');
            return current;
          };
          const validate = async () => {
            const current = await validateControl();
            const freshSnapshot = await context.buildSnapshot(scope, session.id, {
              position: { ...current, audience: 'members' },
              beforeInputSeq: accepted!.inputSeq,
              planRunIds
            });
            if (freshSnapshot.digest !== sourceDigest)
              throw new Error('session_auto_compaction_source_changed');
          };
          let summary;
          try {
            summary = await options.autoCompaction({
              snapshot: built,
              principal,
              model: saved.model,
              prompt: input.prompt,
              sessionId: session.id,
              validateControl,
              validate,
              persist: async (result) => {
                await context.compactAutomatically(scope, session.id, {
                  ...result,
                  sourceDigest,
                  beforeInputSeq: accepted!.inputSeq,
                  planRunIds,
                  actor: { type: 'human', id: principal.subject.id },
                  now: new Date()
                });
              }
            });
          } catch (error) {
            if (
              error instanceof Error &&
              [
                'session_auto_compaction_source_changed',
                'session_auto_compaction_control_unavailable'
              ].includes(error.message)
            )
              return { outcome: 'deferred', reason: error.message };
            // Concurrent state changes are about THIS input/session, not about
            // compaction — keep them terminal (with the real cause: the bare
            // generic sentence made every refusal look identical and hid the
            // actual failure layer; run-15 named `model_call_budget_unverifiable`
            // only after the cause was appended).
            if (
              error instanceof Error &&
              (error.message === 'session_auto_compaction_unauthorized' ||
                error.message === 'session_auto_compaction_input_unavailable')
            ) {
              return {
                outcome: 'refused',
                reason: `会话自动压缩未完成，原始历史已保留，请重试。（原因: ${error.message}）`
              };
            }
            // Any other compaction failure is a failure of a best-effort
            // optimization, never of the input: the history the summary would
            // replace is still intact, so skip compaction and run on the
            // original sections. Terminal refusal here is a dead end the user
            // cannot retry out of — e.g. a windowless personal-provider model
            // (contextLength null) can never verify a capacity-reservation
            // budget, so every resubmission would fail identically with zero
            // model requests dispatched. The run's own budget check still
            // refuses honestly if the input genuinely cannot fit.
            summary = null;
          }
          if (summary && 'pending' in summary)
            return { outcome: 'deferred', reason: 'session_auto_compaction_pending' };
          if (summary) {
            built = await context.buildSnapshot(scope, session.id, {
              position: { ...position, audience: 'members' },
              beforeInputSeq: accepted!.inputSeq,
              planRunIds
            });
          }
        }
        let refresh: Awaited<ReturnType<SessionHistoryRefresh>> | undefined;
        if (
          options.refreshHistory &&
          'digest' in built &&
          built.sections.length &&
          input.actor.type === 'human' &&
          position.audience === 'owner' &&
          position.historyFromInputSeq <= 1
        ) {
          const previous = session.mainRunId
            ? await options.runStore.getRun(session.mainRunId)
            : null;
          const previousContext = previous?.input.sessionContext;
          refresh = await options.refreshHistory({
            principal,
            sessionId: session.id,
            snapshot: built,
            previous:
              previous?.tenantId === principal.tenantId &&
              previous.workspaceId === principal.workspaceId &&
              previous.input.principal?.subject.id === principal.subject.id &&
              previousContext?.sessionId === session.id
                ? (previousContext.sourceRefreshes ?? [])
                : []
          });
        }
        const sections = [...(refresh?.sections ?? built.sections)];
        if (refresh?.changed)
          sections.push({
            role: 'notice',
            sourceItemId: null,
            inputId: accepted!.id,
            runId: null,
            adoptedByRequest: null,
            seq: 0,
            text: '项目来源文件已更新。依赖旧版本的读取结果和分析已从本轮上下文移除。请根据用户先前的要求，重新接入并读取所需项目文件的最新版，继续完成当前任务。'
          });
        const externalProjectGrantId = (
          accepted?.authorityCeiling as { externalProjectGrantId?: string } | undefined
        )?.externalProjectGrantId;
        const externalAgent = (
          accepted?.authorityCeiling as
            { externalAgent?: import('@keeco/contracts').ExternalAgentSelection } | undefined
        )?.externalAgent;
        if (externalAgent) {
          if (
            !options.externalAgents ||
            accepted?.actorType !== 'human' ||
            input.runRole === 'child'
          )
            return { outcome: 'refused', reason: 'external_agent_selection_unavailable' };
          try {
            await options.externalAgents.require(principal, externalAgent);
          } catch {
            return { outcome: 'refused', reason: 'external_agent_not_ready' };
          }
          sections.push({
            role: 'notice',
            text: `The user explicitly selected ${externalAgent}. Delegate this input's exact verbatim text (including any leading mention) through ${externalAgentRunCapability(externalAgent)}. Do not answer the task yourself or use another provider. Send only this input's explicit task text, without history or memory. If delegation fails, report the failure; never claim completion without the external result.`,
            inputId: accepted.id,
            sourceItemId: null,
            runId: null,
            adoptedByRequest: null,
            seq: 0
          });
        }
        const commandBinding = (
          accepted?.authorityCeiling as { commandBinding?: unknown } | undefined
        )?.commandBinding;
        if (commandBinding && accepted?.actorType === 'human' && input.runRole !== 'child') {
          if (
            !options.commands ||
            principal.subject.kind !== 'user' ||
            accepted.actorId !== principal.subject.id
          )
            return { outcome: 'refused', reason: 'session_command_authority_unavailable' };
          const text = await options.commands.accept(
            principal,
            session.id,
            { inputId: accepted.id, inputSeq: accepted.inputSeq, text: input.prompt },
            commandBinding
          );
          sections.push({
            role: 'notice',
            text,
            inputId: accepted.id,
            sourceItemId: null,
            runId: null,
            adoptedByRequest: null,
            seq: 0
          });
        }
        if (input.runRole !== 'child' && options.sessionNotices) {
          for (const notice of await options.sessionNotices(principal, session.id))
            sections.push({
              role: 'notice',
              text: typeof notice === 'string' ? notice : notice.text,
              ...(typeof notice === 'string' ? {} : { meetingSource: notice.meetingSource }),
              inputId: null,
              sourceItemId: null,
              runId: null,
              adoptedByRequest: null,
              seq: 0
            });
        }
        if (input.runRole === 'child')
          sections.push({
            role: 'notice',
            text: '你正在执行父任务委派的子任务。需要用户澄清时，请在结果中将问题返回父任务，由父任务发起 session.question；不要直接向用户提问。',
            inputId: null,
            sourceItemId: null,
            runId: input.parentRunId ?? null,
            adoptedByRequest: null,
            seq: 0
          });
        if (
          options.session.resources &&
          principal.subject.kind === 'user' &&
          input.runRole !== 'child'
        ) {
          const artifacts = await readSessionArtifactContext({
            resources: options.session.resources,
            scope,
            actor: { type: 'human', id: principal.subject.id },
            sessionId: session.id,
            position,
            beforeInputSeq: accepted!.inputSeq
          });
          if (artifacts)
            sections.push({
              role: 'notice',
              text: artifacts,
              inputId: null,
              sourceItemId: null,
              runId: null,
              adoptedByRequest: null,
              seq: 0
            });
        }
        const documentReferences = (
          input.actor.authorityCeiling as
            { documentReferences?: SessionDocumentReference[] } | undefined
        )?.documentReferences;
        if (documentReferences?.length && input.runRole !== 'child') {
          if (!options.session.documents || principal.subject.kind !== 'user')
            return { outcome: 'refused', reason: 'document_selection_unavailable' };
          try {
            const validate = async () => {
              const fresh = await options.session!.store.getSession(scope, session.id),
                members = await options.session!.store.listMemberships(scope, session.id);
              const original = await options.session!.admission.getInput(
                scope,
                session.id,
                input.inputId
              );
              if (
                !fresh ||
                fresh.lifecycle !== 'open' ||
                (fresh.dispatchPaused && !sentNow(original)) ||
                fresh.stopEpoch !== input.stopEpoch ||
                fresh.policyRevision !== session.policyRevision ||
                !readingPositionOf(fresh, members, 'human', principal.subject.id) ||
                !original ||
                !accepted ||
                original.id !== accepted.id ||
                JSON.stringify(original.authorityCeiling) !==
                  JSON.stringify(accepted.authorityCeiling) ||
                ['canceled', 'rejected', 'failed', 'withdrawn', 'blocked'].includes(original.status)
              )
                throw new Error('document_session_input_changed');
            };
            const read = () =>
              verifySessionDocumentReferences(
                options.session!.documents!,
                { tenantId: principal.tenantId, userId: principal.subject.id },
                documentReferences
              );
            if (options.session.documentInput)
              await options.session.documentInput(principal, validate, read);
            else await read();
          } catch (error) {
            return {
              outcome: 'refused',
              reason: error instanceof Error ? error.message : 'document_selection_unavailable'
            };
          }
          sections.push({
            role: 'input',
            text:
              '用户明确引用了以下文档范围。先用 session.office inspect 读取原文。每条引用的 intent 是受信操作边界：analyze 只读并回答；edit 允许用 transact 在选区内一次提交并保存；suggest（含未指定）只能 propose 等待人工采纳。不能自行更改意图、扩大范围或代替用户确认。直接修改的保存回执即已提交证据，旧选区随后失效；不要为回读而重试已成功写入。普通回复使用文件名和内容位置，不输出内部编号。\n' +
              JSON.stringify({ documentReferences }),
            inputId: accepted!.id,
            sourceItemId: null,
            runId: null,
            adoptedByRequest: null,
            seq: 0
          });
        }
        const resourceReferences = (
          input.actor.authorityCeiling as
            | { resourceReferences?: { resourceId: string; versionRef: string; digest: string }[] }
            | undefined
        )?.resourceReferences;
        if (resourceReferences?.length && input.runRole !== 'child') {
          if (!options.session.resources || principal.subject.kind !== 'user')
            return { outcome: 'refused', reason: 'resource_reference_unavailable' };
          const resolvedReferences: Record<string, unknown>[] = [];
          for (const reference of resourceReferences) {
            const version = await options.session.resources.describe(
              scope,
              { type: 'human', id: principal.subject.id },
              session.id,
              reference.resourceId,
              reference.versionRef
            );
            if (!version || version.digest !== reference.digest)
              return { outcome: 'refused', reason: 'resource_reference_authorization_changed' };
            resolvedReferences.push({
              ...reference,
              ...(version.name ? { name: version.name } : {}),
              ...(version.documentId && version.documentVersion
                ? { documentId: version.documentId, documentVersion: version.documentVersion }
                : {})
            });
          }
          // The model reads bytes through the governed resource tool. A pinned
          // reference is context, not invented extraction or a mutable latest alias.
          sections.push({
            role: 'input',
            text:
              '用户引用的是以下固定文件版本。读取 Office 原文时使用 session.office inspect 的 documentId 和 targetVersion=documentVersion，不能用当前版本替代，也不要重新导入副本。这些地址不扩大工具或写权限。\n' +
              JSON.stringify({ resourceReferences: resolvedReferences }),
            inputId: accepted!.id,
            sourceItemId: null,
            runId: null,
            adoptedByRequest: null,
            seq: 0
          });
        }
        const references = (
          input.actor.authorityCeiling as
            { referenceContext?: KnowledgeReferenceContext } | undefined
        )?.referenceContext;
        if (references && input.runRole !== 'child') {
          if (!options.knowledge || principal.subject.kind !== 'user')
            return { outcome: 'refused', reason: 'knowledge_authority_unavailable' };
          try {
            for (const source of references.sources)
              await options.knowledge.authorize(
                principal.tenantId,
                principal.subject.id,
                source.baseId
              );
          } catch {
            return { outcome: 'refused', reason: 'knowledge_authorization_changed' };
          }
          sections.push({
            role: 'input',
            text: JSON.stringify({ knowledge: references.sources }),
            inputId: accepted!.id,
            sourceItemId: null,
            runId: null,
            adoptedByRequest: null,
            seq: 0
          });
        }
        if (
          input.runRole === 'child' &&
          input.contextInputs &&
          Object.keys(input.contextInputs).length
        ) {
          const text = JSON.stringify(input.contextInputs);
          if (text.length > 60_000)
            return { outcome: 'refused', reason: 'delegation_context_too_large' };
          sections.push({
            role: (input.actor.authorityCeiling as { revisionTask?: boolean } | undefined)
              ?.revisionTask
              ? 'notice'
              : 'input',
            text,
            inputId: null,
            sourceItemId: null,
            runId: input.parentRunId ?? null,
            adoptedByRequest: null,
            seq: 0
          });
        }
        // Only inputs visible in the authorized history contribute attachments. Re-read
        // their immutable versions under this run's principal, including later turns.
        const attachmentInputs = new Map<string, NonNullable<typeof accepted>>();
        for (const section of built.sections) {
          if (!section.inputId || attachmentInputs.has(section.inputId)) continue;
          const historical = await options.session.admission.getInput(
            scope,
            session.id,
            section.inputId
          );
          if (historical) attachmentInputs.set(historical.id, historical);
        }
        if (accepted) attachmentInputs.set(accepted.id, accepted);
        let currentAttachmentPartial = false;
        const seenAttachments = new Set<string>();
        for (const attachmentInput of attachmentInputs.values())
          for (const attachmentId of attachmentInput.attachmentVersionIds) {
            if (seenAttachments.has(attachmentId)) continue;
            seenAttachments.add(attachmentId);
            if (!options.session.attachments || principal.subject.kind !== 'user')
              return { outcome: 'refused', reason: 'attachment_reader_unavailable' };
            const validateAttachment = async () => {
              const fresh = await options.session!.store.getSession(scope, session.id);
              const members = await options.session!.store.listMemberships(scope, session.id);
              const visible =
                fresh && readingPositionOf(fresh, members, 'human', principal.subject.id);
              const original = await options.session!.admission.getInput(
                scope,
                session.id,
                attachmentInput.id
              );
              if (
                !fresh ||
                fresh.lifecycle !== 'open' ||
                (fresh.dispatchPaused && !sentNow(original)) ||
                fresh.stopEpoch !== input.stopEpoch ||
                fresh.policyRevision !== session.policyRevision ||
                !visible ||
                visible.audience !== position.audience ||
                visible.historyFromInputSeq > attachmentInput.inputSeq ||
                !original ||
                original.inputSeq !== attachmentInput.inputSeq ||
                JSON.stringify(original.attachmentVersionIds) !==
                  JSON.stringify(attachmentInput.attachmentVersionIds) ||
                ['canceled', 'rejected', 'failed', 'withdrawn', 'blocked'].includes(original.status)
              )
                throw new Error('session_attachment_input_changed');
            };
            const validateInput = async () => {
              await validateAttachment();
              await options.session!.validateAttachmentInput?.(
                { tenantId: scope.tenantId, userId: principal.subject.id },
                validateAttachment
              );
              await validateAttachment();
            };
            let attachment;
            try {
              await validateInput();
              attachment = await options.session.attachments.read(
                { tenantId: scope.tenantId, userId: principal.subject.id },
                attachmentId
              );
            } catch {
              return { outcome: 'refused', reason: 'attachment_unavailable' };
            }
            let prepared;
            try {
              const actor = { tenantId: scope.tenantId, userId: principal.subject.id };
              const parse = <T>(work: () => Promise<T>) =>
                options.session!.documentInput
                  ? options.session!.documentInput(principal, validateAttachment, work)
                  : work();
              prepared = await prepareAttachmentInput({
                attachment,
                protocol:
                  saved.model?.routing?.protocol ?? saved.model?.routeProtocol ?? 'openai.chat',
                ...(options.session.understandAttachment
                  ? {
                      understand: () =>
                        parse(() => options.session!.understandAttachment!(actor, attachmentId))
                    }
                  : {}),
                ...(options.session.extractAttachmentText
                  ? {
                      extractText: () =>
                        parse(() => options.session!.extractAttachmentText!(actor, attachmentId))
                    }
                  : {})
              });
            } catch {
              return { outcome: 'refused', reason: 'attachment_understanding_failed' };
            }
            try {
              await validateInput();
            } catch {
              return { outcome: 'refused', reason: 'attachment_authorization_changed' };
            }
            if (prepared.partial && accepted?.attachmentVersionIds.includes(attachmentId))
              currentAttachmentPartial = true;
            if (options.session.resources && attachmentInput.id === accepted?.id) {
              const linked = await options.session.resources.link(
                scope,
                { type: 'human', id: principal.subject.id },
                session.id,
                {
                  linkId: `attachment:${attachmentInput.id}:${attachmentId}`,
                  relation: 'message_reference',
                  resourceId: `artifact:${attachment.artifactId ?? attachmentId}`,
                  versionRef: prepared.contentDigest,
                  sourceRef: `input:${attachmentInput.id}`,
                  sourceInputSeq: attachmentInput.inputSeq,
                  audience: 'members'
                }
              );
              if (linked.outcome === 'refused')
                return { outcome: 'refused', reason: 'attachment_relation_refused' };
            }
            sections.push({
              role: 'input',
              text: prepared.text,
              contentParts: prepared.contentParts,
              inputId: attachmentInput.id,
              sourceItemId: null,
              runId: null,
              adoptedByRequest: null,
              seq: 0
            });
          }
        const answeringInputSeq =
          accepted?.inputSeq ??
          (input.parentRunId
            ? (await options.runStore.getRun(input.parentRunId))?.input.sessionContext
                ?.answeringInputSeq
            : undefined);
        const executionOptions = structuredClone(
          (
            input.actor.authorityCeiling as
              | {
                  executionOptions?: import('@keeco/plugins/sessions').SessionExecutionOptions;
                }
              | undefined
          )?.executionOptions ?? { approvalMode: 'on_demand' as const }
        );
        const goalFence = input.runRole === 'child' ? null : goalAdmissionFence(input.actor);
        const initial = executionOptions.initialTools ?? [];
        if (
          currentAttachmentPartial &&
          initial.length < 16 &&
          !initial.includes('session.attachment.read') &&
          saved.tools.some((tool) => tool.capability === 'session.attachment.read')
        ) {
          executionOptions.initialTools = [...initial, 'session.attachment.read'];
        }
        if (
          input.runRole !== 'child' &&
          (!executionOptions.taskMode || executionOptions.taskMode === 'execute') &&
          new Set(accepted?.attachmentVersionIds ?? []).size > 1
        ) {
          const visible = executionOptions.initialTools ?? initial;
          const memberTools = ['session.delegate', 'session.delegations'].filter(
            (name) =>
              !visible.includes(name) && saved?.tools.some((tool) => tool.capability === name)
          );
          executionOptions.initialTools = [...visible, ...memberTools].slice(0, 16);
        }
        snapshot = {
          ...(refresh?.ranges.length ? { sourceRefreshes: refresh.ranges } : {}),
          ...(refresh?.changed ? { sourceRevisionChanged: true } : {}),
          ...(externalAgent ? { externalAgent } : {}),
          ...(externalProjectGrantId ? { externalProjectGrantId } : {}),
          sessionId: session.id,
          policyRevision: session.policyRevision,
          sourceInputSeq: position.historyFromInputSeq || 1,
          ...(answeringInputSeq !== undefined ? { answeringInputSeq } : {}),
          ...(input.parentRunId ? { parentRunId: input.parentRunId } : {}),
          ...(continuation && planRunIds.includes(continuation) && input.runRole !== 'child'
            ? {
                continuationRunId: continuation,
                questionResponseMode,
                ...(continuedToolNames.length ? { continuedToolNames } : {})
              }
            : {}),
          ...(goalFence
            ? { goalContinuation: { goalId: goalFence.goalId, wake: goalFence.wake } }
            : {}),
          executionOptions,
          digest: requireDefaultAgentProtocolHash().sha256Hex(JSON.stringify(sections)),
          sections
        };
      }
      let result: Awaited<ReturnType<AgentRunService['submit']>>;
      try {
        if (input.runRole === 'child' && input.parentRunId) {
          const reservation = await options.runStore.reserveChildBudget?.(
            principalOf(input.actor).tenantId,
            input.parentRunId,
            input.inputId,
            saved.budget,
            new Date()
          );
          if (!reservation || !snapshot)
            return { outcome: 'refused', reason: 'parent_budget_unavailable' };
          saved = buildExecutionBinding({ ...saved, budget: reservation.budget });
          if (reservation.deadlineAt !== null) snapshot.budgetDeadlineAt = reservation.deadlineAt;
        }
        const executor = saved.graph || input.sessionPlan ? options.graphRuns?.() : runs;
        if (!executor) return { outcome: 'refused', reason: 'graph_execution_unavailable' };
        result = await executor.submit(
          {
            idempotencyKey: input.idempotencyKey,
            prompt: input.prompt,
            tools: saved.tools.map((t) => t.capability),
            ...(input.runRole === 'child' ||
            (input.actor.type === 'service' && input.actor.id === 'execution-entry')
              ? { budget: saved.budget }
              : {}),
            ...((
              input.actor.authorityCeiling as
                | {
                    executionOptions?: import('@keeco/plugins/sessions').SessionExecutionOptions;
                  }
                | undefined
            )?.executionOptions ?? { approvalMode: 'on_demand' as const })
          },
          {
            principal: executionPrincipal,
            existingBinding: saved,
            ...(input.sessionPlan ? { sessionPlan: input.sessionPlan } : {}),
            ...(saved.agentDebug ? { agentDebug: saved.agentDebug } : {}),
            ...(saved.agent
              ? {
                  agent: {
                    agentId: saved.agent.agentId,
                    installationId: saved.agent.installationId,
                    expected: saved.agent
                  }
                }
              : {}),
            ...(snapshot ? { sessionContext: snapshot } : {}),
            sessionAdmission: {
              sessionId: input.sessionId,
              inputId: input.inputId,
              stopEpoch: input.stopEpoch ?? 0,
              ...(snapshot ? { policyRevision: snapshot.policyRevision } : {}),
              role: input.runRole ?? 'root',
              ...(input.parentRunId ? { parentRunId: input.parentRunId } : {})
            }
          }
        );
      } catch (error) {
        if (error instanceof SessionRunAdmissionError) {
          return error.reason === 'session_input_unavailable'
            ? { outcome: 'refused', reason: error.reason }
            : { outcome: 'deferred', reason: error.reason };
        }
        throw error;
      }
      if (result.outcome === 'refused')
        return {
          outcome: ['missing_service', 'unknown_capability'].includes(result.reason)
            ? 'deferred'
            : 'refused',
          reason: result.reason
        };
      if (result.outcome === 'conflict')
        return { outcome: 'refused', reason: 'run_idempotency_conflict' };
      const captured = result.run.input.sessionContext;
      if (captured && options.session) {
        const references = (
          input.actor.authorityCeiling as
            { referenceContext?: KnowledgeReferenceContext } | undefined
        )?.referenceContext;
        if (references && input.runRole !== 'child')
          for (const source of references.sources) {
            const eventId = `knowledge:${input.inputId}:${source.baseId}:retrieved`;
            await options.session.store.appendEvents(
              { tenantId: result.run.tenantId },
              input.sessionId,
              [
                {
                  eventId,
                  type: 'knowledge.retrieved',
                  source: { kind: 'session', id: input.sessionId, eventId },
                  actor: { type: input.actor.type, id: input.actor.id },
                  cause: { inputId: input.inputId, runId: result.run.id },
                  itemId: eventId,
                  payload: {
                    sourceInputSeq: captured.sourceInputSeq,
                    answeringInputSeq: captured.answeringInputSeq,
                    tool: 'knowledge.retrieve',
                    status: 'succeeded',
                    detail: JSON.stringify(source),
                    baseId: source.baseId,
                    hitCount: source.hits.length
                  },
                  occurredAt: result.run.createdAt
                }
              ]
            );
          }
        await options.session.store.appendEvents(
          { tenantId: result.run.tenantId },
          input.sessionId,
          [
            ...(captured.sourceRevisionChanged
              ? [
                  {
                    eventId: `context:${result.run.id}:source-change`,
                    type: 'input.source_changed',
                    source: {
                      kind: 'session',
                      id: input.sessionId,
                      eventId: `context:${result.run.id}:source-change`
                    },
                    actor: { type: 'service' as const, id: 'context-builder' },
                    itemId: `input:${input.inputId}`,
                    cause: { runId: result.run.id, inputId: input.inputId },
                    payload: {
                      sourceRevisionChanged: true,
                      sourceInputSeq: captured.answeringInputSeq
                    },
                    occurredAt: result.run.createdAt
                  }
                ]
              : []),
            {
              eventId: `context:${result.run.id}:snapshot`,
              type: 'context.snapshot',
              source: {
                kind: 'run',
                id: result.run.id,
                eventId: `context:${result.run.id}:snapshot`
              },
              actor: { type: 'service', id: 'context-builder' },
              cause: { runId: result.run.id },
              payload: {
                runId: result.run.id,
                digest: captured.digest,
                sourceInputSeq: captured.sourceInputSeq,
                answeringInputSeq: captured.answeringInputSeq,
                policyRevision: captured.policyRevision,
                ...(captured.sourceRevisionChanged ? { sourceRevisionChanged: true } : {}),
                sectionCount: captured.sections.length
              },
              occurredAt: result.run.createdAt
            }
          ]
        );
      }

      return {
        outcome: result.outcome === 'created' ? 'created' : 'duplicate',
        runId: result.run.id,
        sessionBound: true
      };
    },
    async cancelRun(tenantId, runId) {
      const run = await options.runStore.getRun(runId);
      if (!run || run.tenantId !== tenantId) return false;
      const executor = run.binding?.graph ? options.graphRuns?.() : runs;
      if (!executor) return false;
      const result = await executor.cancel(runId);
      return result.outcome !== 'rejected';
    },
    async revalidateRun(tenantId, runId) {
      const run = await options.runStore.getRun(runId);
      if (!run || run.tenantId !== tenantId) return { ok: false, reason: 'run_missing' };
      return options.runStore.revalidateSessionRun
        ? options.runStore.revalidateSessionRun(runId)
        : { ok: false, reason: 'session_authorization_unavailable' };
    },
    async runStatus(tenantId, runId) {
      const run = await options.runStore.getRun(runId);
      return run?.tenantId === tenantId
        ? {
            status: run.status,
            output: run.output,
            failure: run.failure,
            ...(run.input.sessionContext
              ? {
                  sessionId: run.input.sessionContext.sessionId,
                  sourceInputSeq: run.input.sessionContext.sourceInputSeq,
                  ...(run.input.sessionContext.answeringInputSeq !== undefined
                    ? { answeringInputSeq: run.input.sessionContext.answeringInputSeq }
                    : {}),
                  ...(run.input.sessionContext.executionOptions?.taskMode
                    ? { taskMode: run.input.sessionContext.executionOptions.taskMode }
                    : {})
                }
              : {}),
            ...(run.input.principal ? { principalId: run.input.principal.subject.id } : {})
          }
        : null;
    },
    async releasedFromHeldQueue(tenantId, sessionId, runId) {
      const session = options.session;
      if (!session) return false;
      return releasedFromHeldQueue(
        {
          getRun: (id) => options.runStore.getRun(id),
          getSession: (scope, id) => session.store.getSession(scope, id),
          getInput: (scope, id, inputId) => session.admission.getInput(scope, id, inputId)
        },
        tenantId,
        sessionId,
        runId
      );
    }
  };
}
