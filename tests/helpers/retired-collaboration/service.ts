import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { toolUserArguments, requestedModelParameters } from '@keeco/agent-runtime';
import type { RunBudget, ToolApprovalMode } from '@keeco/contracts';
import type { CollaborationDefaultsStore } from './defaults.js';
import type { CollaborationObservations, CollaborationRunObservation } from './observations.js';
import type { CollaborationContextService } from './context.js';
import type { SessionJoinMirror } from './session-root.js';
import type { CollaborationResourceProjection } from './resources.js';
import type {
  AgentRunService,
  ExecutionBinding,
  ExecutionPrincipal,
  RunRecord,
  RunStore,
  ModelSubmissionReference,
  SubmissionRefusal
} from '@keeco/agent-runtime';
import type {
  BranchAgentBinding,
  CollaborationEventRow,
  CollaborationRecord,
  EntryPlanRecord,
  EntryPlanRef,
  MessageRecord,
  OuterBranch,
  OuterBranchStatus,
  OuterCommand,
  OuterFailureCode,
  OuterRunPrincipal,
  OuterRunRecord,
  OuterRunWaiting,
  OuterStatus,
  ParticipantRecord
} from './domain.js';
import {
  MAIN_THREAD_ID,
  approvalDecisionDigest,
  checkAddParticipant,
  commandAllowed,
  canTransitionOuter,
  entryPlanDigest,
  entryPlanRequestDigest,
  innerIdempotencyKey,
  isRetryableFailure,
  isTerminalOuter,
  isWaitingStatus,
  joinBranchOutputs,
  mergeBranches,
  requestDigest,
  validMessageContent
} from './domain.js';
import type {
  CollaborationStore,
  CreateOuterRunInput,
  CollabScope,
  EventsPage,
  OuterPatch,
  RenameCollaborationResult
} from './store.js';

export interface ServiceObservation {
  layer: 'L1';
  level: 'info' | 'warn' | 'error';
  component: 'collaboration';
  name: string;
  message: string;
  collaborationId?: string;
  runId?: string;
}

export interface CollaborationServiceOptions {
  resourceProjection?: CollaborationResourceProjection;
  observations?: CollaborationObservations;
  defaults?: CollaborationDefaultsStore;
  context?: CollaborationContextService;
  store: CollaborationStore;
  /** Inner execution authority (agent runtime service). */
  runs: AgentRunService;
  /** Inner authority for reconciliation and durable call approval decisions. */
  runLedger: RunStore;
  scope: CollabScope;
  now?: () => Date;
  makeId?: (prefix: string) => string;
  onObservation?: (observation: ServiceObservation) => void;
  /**
   * Resolves published Agent config (P12) into per-branch prompt/tools.
   * Missing bindings refuse the agent id; the default stand-in reuses the
   * outer prompt with no tools and is not a published catalog.
   */
  publishedAgents?: PublishedAgentResolver;
  /** Trusted, Collaboration-native capabilities; never Agent plugin selections. */
  nativeTools?: readonly string[];
  /**
   * B08 single-loop routing for INNER runs (§27.3 R09.2): called after each
   * durable inner accept. 'bridge' → the orchestrator's DSH loop advances
   * the inner run; 'legacy' → the ledger loop as before; 'unrouted' →
   * refused or awaiting a matching execution owner, never a silent legacy
   * handoff. Absent = always legacy.
   */
  routeInnerRun?: (run: {
    readonly id: string;
    readonly tenantId: string;
  }) => Promise<'bridge' | 'legacy' | 'unrouted'>;
  /**
   * B08: the budget sealed into inner submissions of BACKGROUND-sourced runs
   * (channel-originated turns). Interactive principals keep the ledger's
   * default budget exactly as before; absent = every inner run keeps today's
   * behavior. The budget rides the inner submission itself, so it is part of
   * the idempotency digest and survives crash recovery from the ledger.
   */
  backgroundBudget?: RunBudget;
  /**
   * US08 re-root: mirrors participation of a session-bound collaboration
   * into the unified session's membership surface (composition root wires
   * the real adapter over SessionParticipants). Absent = collaborations
   * run standalone exactly as before; binding without a mirror is allowed
   * for read-only migrations.
   */
  sessionRoot?: SessionJoinMirror;
}

/** Per-branch binding from a published Agent revision. P05 does not invent this. */
export interface BranchBinding {
  agentId: string;
  prompt: string;
  tools: string[];
  /** Exact non-secret plugin provider closures available on this publication. */
  plugins?: BranchPluginBinding[];
  /**
   * Installed-agent pin facts (E01): proven by the production resolver through
   * resolveInstalledConfig (installation → release → revision → candidate →
   * live decision) and persisted on the branch so retries/rebuilds inherit the
   * ORIGINAL revisions — a new publication can never drift an accepted branch.
   */
  pin?: BranchAgentBinding | null;
}

export interface BranchPluginBinding {
  pluginKey: string;
  capability: string;
  definitionRevisionDigest: string;
  providerRevisionId: string;
  providerRevisionDigest: string;
  providerKind: 'platform' | 'package' | 'skill' | 'agent';
  providerProtocol: 'builtin' | 'http' | 'mcp' | 'agent';
  sourceId: string;
  sourceRevisionId: string;
  sourceRevisionDigest: string;
  interfaceSchemaDigest: string;
  policyDigest: string;
  allowedOperations: string[];
}

export interface PlanAgentPluginBindings {
  agentId: string;
  plugins: BranchPluginBinding[];
}

const pluginBindingValue = (plugin: BranchPluginBinding): Record<string, unknown> => ({
  pluginKey: plugin.pluginKey,
  capability: plugin.capability,
  definitionRevisionDigest: plugin.definitionRevisionDigest,
  providerRevisionId: plugin.providerRevisionId,
  providerRevisionDigest: plugin.providerRevisionDigest,
  providerKind: plugin.providerKind,
  providerProtocol: plugin.providerProtocol,
  sourceId: plugin.sourceId,
  sourceRevisionId: plugin.sourceRevisionId,
  sourceRevisionDigest: plugin.sourceRevisionDigest,
  interfaceSchemaDigest: plugin.interfaceSchemaDigest,
  policyDigest: plugin.policyDigest,
  allowedOperations: [...plugin.allowedOperations]
});

const pluginBindingDigest = (plugin: BranchPluginBinding): string =>
  createHash('sha256')
    .update(JSON.stringify(pluginBindingValue(plugin)))
    .digest('hex');

function isBranchPluginBinding(value: unknown): value is BranchPluginBinding {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  const digest = (candidate: unknown) =>
    typeof candidate === 'string' && /^sha256:[0-9a-f]{64}$/.test(candidate);
  const operations = row['allowedOperations'];
  return (
    typeof row['pluginKey'] === 'string' &&
    row['pluginKey'].trim() === row['pluginKey'] &&
    row['pluginKey'].length > 0 &&
    row['capability'] === `plugin.${row['pluginKey']}` &&
    digest(row['definitionRevisionDigest']) &&
    typeof row['providerRevisionId'] === 'string' &&
    row['providerRevisionId'].length > 0 &&
    digest(row['providerRevisionDigest']) &&
    ['platform', 'package', 'skill', 'agent'].includes(String(row['providerKind'])) &&
    ['builtin', 'http', 'mcp', 'agent'].includes(String(row['providerProtocol'])) &&
    typeof row['sourceId'] === 'string' &&
    row['sourceId'].length > 0 &&
    typeof row['sourceRevisionId'] === 'string' &&
    row['sourceRevisionId'].length > 0 &&
    digest(row['sourceRevisionDigest']) &&
    digest(row['interfaceSchemaDigest']) &&
    digest(row['policyDigest']) &&
    Array.isArray(operations) &&
    operations.length > 0 &&
    operations.every((operation) => typeof operation === 'string' && operation.length > 0) &&
    new Set(operations).size === operations.length
  );
}

function planAgentPluginBindings(value: unknown): PlanAgentPluginBindings[] | null {
  if (!Array.isArray(value)) return null;
  const result: PlanAgentPluginBindings[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const row = entry as Record<string, unknown>;
    if (
      typeof row['agentId'] !== 'string' ||
      !Array.isArray(row['plugins']) ||
      !row['plugins'].every(isBranchPluginBinding)
    )
      return null;
    result.push({
      agentId: row['agentId'],
      plugins: row['plugins'].map((plugin) => structuredClone(plugin))
    });
  }
  return result;
}

export interface PublishedAgentResolver {
  resolve(input: {
    agentId: string;
    collaborationId: string;
    scope: CollabScope;
    outerPrompt: string;
  }): Promise<BranchBinding | null>;
}

const defaultPublishedAgents: PublishedAgentResolver = {
  async resolve(input) {
    return { agentId: input.agentId, prompt: input.outerPrompt, tools: [] };
  }
};

export type SubmitRunOutcome =
  | { outcome: 'created'; run: OuterRunRecord }
  | { outcome: 'duplicate'; run: OuterRunRecord }
  | { outcome: 'conflict' }
  | { outcome: 'rejected-model'; reason: SubmissionRefusal }
  | { outcome: 'rejected-plugin-plan' }
  | { outcome: 'rejected-agents' };

export type CommandOutcome =
  | { outcome: 'accepted'; run: OuterRunRecord; messageId?: string }
  | { outcome: 'rejected'; reason: string };

/** Legacy ChannelRunOutcome projection (P19 batch 45): durable state + answer. */
export interface ChannelRunProjection {
  /** Outer run state; the channels plane compares strings (legacy contract). */
  state: OuterStatus;
  /** Projected answer text on succeeded/partial; empty otherwise. */
  answer: string;
  /** Bounded failure taxonomy value, never raw provider text. */
  failureCode: string;
}

/** Inner agent-runtime failure codes map 1:1 onto the retryable subset here. */
function mapInnerFailure(code: string): OuterFailureCode {
  switch (code) {
    case 'budget_exhausted':
    case 'unknown_side_effect':
    case 'model_unavailable':
      return code;
    default:
      return 'internal_error';
  }
}

/** Branch status observed from one inner authority run. */
function branchStatusOf(innerStatus: string): OuterBranchStatus {
  switch (innerStatus) {
    case 'succeeded':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'cancelled';
    case 'pending':
      return 'queued';
    default:
      return 'running';
  }
}

const INNER_ACTIVE = ['pending', 'running', 'canceling'];

/** The retired product knows three levels. Risk-only confirmation asks for no
 * less than on-demand does, so a saved risk-only default runs as on-demand. */
const retiredPermission = (mode: ToolApprovalMode): 'always_ask' | 'on_demand' | 'full_access' =>
  mode === 'on_risk' ? 'on_demand' : mode;

/** Event names for observed branch transitions. */
const BRANCH_EVENT: Record<OuterBranchStatus, string> = {
  queued: 'run.branch_queued',
  running: 'run.branch_started',
  succeeded: 'run.branch_succeeded',
  failed: 'run.branch_failed',
  cancelled: 'run.branch_cancelled'
};

/**
 * Collaboration coordination above the agent-runtime ledger. The outer run is
 * the user-visible lifecycle from the collaboration baseline; the inner run
 * stays the execution authority. Every state change appends its event in the
 * same store transaction, so EventsAfter replay always matches the record.
 */
export class CollaborationService {
  private readonly store: CollaborationStore;
  private readonly runs: AgentRunService;
  private readonly runLedger: RunStore;
  private readonly scope: CollabScope;
  private readonly now: () => Date;
  private readonly makeId: (prefix: string) => string;
  private readonly observe: (observation: ServiceObservation) => void;
  private readonly publishedAgents: PublishedAgentResolver;
  private readonly nativeTools: readonly string[];
  /** B08 inner-run routing hook (R09.2); null = every inner run stays legacy. */
  private readonly routeInnerRun:
    | ((run: {
        readonly id: string;
        readonly tenantId: string;
      }) => Promise<'bridge' | 'legacy' | 'unrouted'>)
    | null;
  /** B08 background inner-run budget; null = the ledger default applies. */
  private readonly backgroundBudget: RunBudget | null;
  /** US08 re-root bridge; null = standalone collaborations, no mirroring. */
  private readonly sessionRoot: SessionJoinMirror | null;

  private readonly context: CollaborationContextService | null;
  private readonly defaults: CollaborationDefaultsStore | null;
  private readonly observations: CollaborationObservations | null;
  private readonly resourceProjection: CollaborationResourceProjection | null;

  constructor(options: CollaborationServiceOptions) {
    this.resourceProjection = options.resourceProjection ?? null;
    this.observations = options.observations ?? null;
    this.defaults = options.defaults ?? null;
    this.context = options.context ?? null;
    this.store = options.store;
    this.runs = options.runs;
    this.runLedger = options.runLedger;
    this.scope = options.scope;
    this.now = options.now ?? (() => new Date());
    this.makeId = options.makeId ?? (() => newEntityId());
    this.observe = (observation) => options.onObservation?.(observation);
    this.publishedAgents = options.publishedAgents ?? defaultPublishedAgents;
    this.nativeTools = [...new Set(options.nativeTools ?? [])];
    this.routeInnerRun = options.routeInnerRun ?? null;
    this.backgroundBudget = options.backgroundBudget ?? null;
    this.sessionRoot = options.sessionRoot ?? null;
  }

  /**
   * B08: the budget a background-sourced outer run forwards to its inner
   * submission. Only channel-originated principals qualify — interactive
   * sessions (ws/http/trusted-local/acp-stdio) and principal-less runs keep
   * the ledger default; the persisted source, never the transport, decides.
   */
  private backgroundBudgetOf(run: Pick<OuterRunRecord, 'principal'>): Partial<RunBudget> | null {
    if (!this.backgroundBudget || run.principal?.source !== 'channel') return null;
    return this.backgroundBudget;
  }

  /**
   * The unchanged composer always sends its neutral standard/balanced hints.
   * Preserve them when a model declares matching controls, but retry a
   * read-only preflight without only those hints when the model does not.
   * Explicit canonical parameters and non-neutral hints remain fail-closed.
   */
  private async prepareModelSelectionWithNeutralFallback(
    input: Parameters<AgentRunService['prepareModelSelection']>[0],
    context: Parameters<AgentRunService['prepareModelSelection']>[1]
  ): ReturnType<AgentRunService['prepareModelSelection']> {
    let result = await this.runs.prepareModelSelection(input, context);
    if (result.outcome !== 'refused' || result.reason !== 'model_parameters_invalid') return result;
    const neutralThinking = input.thinkingEffort === 'standard';
    const neutralSpeed = input.speedPreference === 'balanced';
    const attempts = [
      ...(neutralSpeed ? [{ ...input, speedPreference: undefined }] : []),
      ...(neutralThinking ? [{ ...input, thinkingEffort: undefined }] : []),
      ...(neutralThinking && neutralSpeed
        ? [{ ...input, thinkingEffort: undefined, speedPreference: undefined }]
        : [])
    ];
    for (const candidate of attempts) {
      result = await this.runs.prepareModelSelection(candidate, context);
      if (result.outcome === 'resolved' || result.reason !== 'model_parameters_invalid')
        return result;
    }
    return result;
  }

  async createCollaboration(
    input: {
      kind: CollaborationRecord['kind'];
      purpose: CollaborationRecord['purpose'];
      title: string;
      ownerId: string;
      /** US08: birth the collaboration already bound to a session. */
      sessionId?: string;
    },
    scope: CollabScope = this.scope
  ): Promise<CollaborationRecord> {
    const record = await this.store.createCollaboration({
      collaborationId: this.makeId('colb'),
      kind: input.kind,
      purpose: input.purpose,
      title: input.title,
      ownerId: input.ownerId,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      now: this.now()
    });
    this.observe({
      layer: 'L1',
      level: 'info',
      component: 'collaboration',
      name: 'collaboration.created',
      message: `Collaboration ${record.id} created (${record.kind}/${record.purpose})`,
      collaborationId: record.id
    });
    return record;
  }

  /**
   * P19 batch 43 (channel conversation starter bridge): legacy runtime
   * find-or-create by caller-supplied collaboration id. The channel session
   * id is the stable identity of the conversation workspace; the first
   * admission creates it, later turns reuse it. `created` is true only in
   * the transaction that creates the workspace — exactly the legacy
   * CollaborationCreated contract. An existing row under a DIFFERENT scope
   * fails closed (the channel session id embeds tenant+user in its hash, so
   * a mismatch means corruption, never reuse).
   */
  async ensureCollaboration(
    input: {
      collaborationId: string;
      kind: CollaborationRecord['kind'];
      purpose: CollaborationRecord['purpose'];
      title: string;
      ownerId: string;
      /** US08: bind at birth when creating; ignored if the row exists. */
      sessionId?: string;
    },
    scope: CollabScope = this.scope
  ): Promise<{ record: CollaborationRecord; created: boolean }> {
    const existing = await this.store.getCollaboration(input.collaborationId);
    if (existing) {
      if (existing.tenantId !== scope.tenantId || existing.workspaceId !== scope.workspaceId)
        throw new Error(`collaboration scope conflict: ${input.collaborationId}`);
      return { record: existing, created: false };
    }
    const record = await this.store.createCollaboration({
      collaborationId: input.collaborationId,
      kind: input.kind,
      purpose: input.purpose,
      title: input.title,
      ownerId: input.ownerId,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      now: this.now()
    });
    this.observe({
      layer: 'L1',
      level: 'info',
      component: 'collaboration',
      name: 'collaboration.created',
      message: `Collaboration ${record.id} created (${record.kind}/${record.purpose})`,
      collaborationId: record.id
    });
    return { record, created: true };
  }

  /**
   * US08 re-root: bind a standalone collaboration to the unified session
   * that owns its admission and execution facts from now on. Owner-gated
   * (an active owner participant must perform the bind); idempotent for the
   * same session; a bound collaboration NEVER moves to a different session
   * (协作加入不换会话 — the session identity is stable across the join).
   * On a fresh bind the binding owner is mirrored into the session (the
   * adapter maps owner→owner when the session lacks one, else editor).
   */
  async bindSession(input: {
    collaborationId: string;
    sessionId: string;
    actorType: 'human' | 'agent' | 'service';
    actorId: string;
  }): Promise<import('./store.js').BindSessionResult> {
    const participants = await this.store.listParticipants(input.collaborationId);
    const actor = participants.find(
      (row) =>
        row.principalType === input.actorType &&
        row.principalId === input.actorId &&
        row.status === 'active'
    );
    if (!actor || actor.role !== 'owner') {
      return { outcome: 'rejected', reason: '只有记录所有者能关联会话。' };
    }
    const result = await this.store.bindSession({
      collaborationId: input.collaborationId,
      sessionId: input.sessionId,
      actorType: input.actorType,
      actorId: input.actorId,
      now: this.now()
    });
    if (result.outcome === 'bound') {
      this.observe({
        layer: 'L1',
        level: 'info',
        component: 'collaboration',
        name: 'collaboration.session_bound',
        message: `Collaboration ${result.record.id} bound to session ${input.sessionId}`,
        collaborationId: result.record.id
      });
      if (this.sessionRoot && actor.principalType !== 'service')
        await this.sessionRoot.mirrorJoin({
          collaborationId: result.record.id,
          sessionId: input.sessionId,
          participant: actor,
          actorType: input.actorType,
          actorId: input.actorId
        });
    }
    return result;
  }

  /** First-turn replay is keyed by request digest, never by a derived entity ID. */
  async ensureImplicitCollaboration(
    input: {
      collaborationId: string;
      kind: CollaborationRecord['kind'];
      purpose: CollaborationRecord['purpose'];
      title: string;
      ownerId: string;
    },
    requestDigest: string,
    legacyId: string,
    scope: CollabScope = this.scope
  ): Promise<{ record: CollaborationRecord; created: boolean }> {
    const result = await this.store.claimImplicitCollaboration(
      { ...input, ...scope, now: this.now() },
      requestDigest,
      legacyId
    );
    if (result.created)
      this.observe({
        layer: 'L1',
        level: 'info',
        component: 'collaboration',
        name: 'collaboration.created',
        message: `Collaboration ${result.record.id} created (${result.record.kind}/${result.record.purpose})`,
        collaborationId: result.record.id
      });
    return result;
  }

  /**
   * Legacy rename (P19 batch 24): CAS-gated title update feeding the old
   * frontend's { collaborationId, name, expectedVersion, expectedName? }
   * contract; the store enforces the version guard and appends the
   * `collaboration.renamed` event in the same transaction.
   */
  async renameCollaboration(input: {
    collaborationId: string;
    title: string;
    expectedVersion: number;
    expectedTitle?: string;
    actorType: 'human' | 'agent' | 'service';
    actorId: string;
  }): Promise<RenameCollaborationResult> {
    const result = await this.store.renameCollaboration({ ...input, now: this.now() });
    if (result.outcome === 'renamed')
      this.observe({
        layer: 'L1',
        level: 'info',
        component: 'collaboration',
        name: 'collaboration.renamed',
        message: `Collaboration ${result.record.id} renamed to "${result.record.title}" (version ${result.record.version})`,
        collaborationId: result.record.id
      });
    return result;
  }

  async addParticipant(input: {
    collaborationId: string;
    principalType: ParticipantRecord['principalType'];
    principalId: string;
    role: ParticipantRecord['role'];
    participantScope: ParticipantRecord['participantScope'];
    actorType: ParticipantRecord['principalType'];
    actorId: string;
    reason?: string;
  }): Promise<
    | { outcome: 'added'; participant: ParticipantRecord }
    | { outcome: 'duplicate'; participant: ParticipantRecord }
    | { outcome: 'rejected'; reason: string }
  > {
    const check = checkAddParticipant(input);
    if (!check.allowed) {
      this.observe({
        layer: 'L1',
        level: 'warn',
        component: 'collaboration',
        name: 'participant.refused',
        message: `Participant add refused: ${check.reason}`,
        collaborationId: input.collaborationId
      });
      return { outcome: 'rejected', reason: check.reason! };
    }
    const result = await this.store.addParticipant({
      ...input,
      participantId: this.makeId('prt'),
      now: this.now()
    });
    if (result.outcome === 'added')
      this.observe({
        layer: 'L1',
        level: 'info',
        component: 'collaboration',
        name: 'participant.added',
        message: `Participant ${input.principalId} added as ${input.role} (${result.participant.status})`,
        collaborationId: input.collaborationId
      });
    // US08: a participant of a session-bound collaboration is mirrored into
    // the session membership surface — one join, both authorities, no session
    // switch. Humans land 'invited', which already counts as a member in the
    // collaboration baseline, so the mirror starts at add time; the reading
    // floor (join head) keeps pre-join history invisible either way, and
    // acceptance re-mirrors idempotently.
    if (result.outcome === 'added' && result.participant.status !== 'removed')
      await this.mirrorJoinIfBound(input.collaborationId, input, result.participant);
    return result;
  }

  /** US08: mirror one active participant into the bound session (best
   * effort AFTER the collaboration row commits — the mirror adapter is
   * idempotent, so a crash between commit and mirror converges on retry). */
  private async mirrorJoinIfBound(
    collaborationId: string,
    actor: { actorType: 'human' | 'agent' | 'service'; actorId: string; reason?: string },
    participant: ParticipantRecord
  ): Promise<void> {
    if (!this.sessionRoot) return;
    const record = await this.store.getCollaboration(collaborationId);
    if (!record?.sessionId || participant.principalType === 'service') return;
    const mirrored = await this.sessionRoot.mirrorJoin({
      collaborationId,
      sessionId: record.sessionId,
      participant,
      actorType: actor.actorType,
      actorId: actor.actorId,
      ...(actor.reason !== undefined ? { reason: actor.reason } : {})
    });
    if (mirrored.outcome !== 'mirrored')
      this.observe({
        layer: 'L1',
        level: 'warn',
        component: 'collaboration',
        name: 'collaboration.session_mirror',
        message: `Session join mirror ${mirrored.outcome}: ${mirrored.detail ?? ''}`,
        collaborationId
      });
  }

  async removeParticipant(input: {
    collaborationId: string;
    principalType: 'human' | 'agent' | 'service';
    principalId: string;
    actorType: 'human' | 'agent' | 'service';
    actorId: string;
    now: Date;
  }): Promise<import('./domain.js').ParticipantRecord | null> {
    const [record, removed] = await Promise.all([
      this.store.getCollaboration(input.collaborationId),
      this.store.removeParticipant(input)
    ]);
    // US08: revoking collaboration participation revokes the mirrored session
    // membership too — the session's policy_revision bump narrows open
    // streams. A null record or unbound collaboration stays legacy.
    if (removed && record?.sessionId && this.sessionRoot && removed.principalType !== 'service') {
      await this.sessionRoot
        .mirrorLeave({
          collaborationId: record.id,
          sessionId: record.sessionId,
          participant: removed,
          actorType: input.actorType,
          actorId: input.actorId
        })
        .catch(() => undefined);
    }
    return removed;
  }

  async listParticipants(collaborationId: string): Promise<ParticipantRecord[]> {
    return this.store.listParticipants(collaborationId);
  }

  /** The principal's current membership row, excluding removed memberships. */
  async membership(
    collaborationId: string,
    principalType: ParticipantRecord['principalType'],
    principalId: string
  ): Promise<ParticipantRecord | null> {
    const all = await this.store.listParticipants(collaborationId);
    return (
      all.find(
        (p) =>
          p.principalType === principalType &&
          p.principalId === principalId &&
          p.status !== 'removed'
      ) ?? null
    );
  }

  async postMessage(input: {
    collaborationId: string;
    threadId?: string;
    type: MessageRecord['type'];
    authorType: MessageRecord['authorType'];
    authorId: string;
    replyTo?: string | null;
    content: string;
  }): Promise<
    { outcome: 'posted'; message: MessageRecord } | { outcome: 'rejected'; reason: string }
  > {
    if (!validMessageContent(input.content))
      return { outcome: 'rejected', reason: 'invalid-content' };
    const result = await this.store.postMessage({
      messageId: this.makeId('msg'),
      collaborationId: input.collaborationId,
      threadId: input.threadId ?? MAIN_THREAD_ID,
      type: input.type,
      authorType: input.authorType,
      authorId: input.authorId,
      replyTo: input.replyTo ?? null,
      content: input.content,
      now: this.now()
    });
    if (result.outcome === 'posted')
      this.observe({
        layer: 'L1',
        level: 'info',
        component: 'collaboration',
        name: 'message.posted',
        message: `Message posted to ${result.message.threadId} (seq ${result.message.seq})`,
        collaborationId: input.collaborationId
      });
    return result;
  }

  async withdrawMessage(collaborationId: string, messageId: string): Promise<MessageRecord | null> {
    return this.store.withdrawMessage(collaborationId, messageId, this.now());
  }

  async listMessages(
    collaborationId: string,
    options: { limit: number; afterSeq?: number }
  ): Promise<MessageRecord[]> {
    return this.store.listMessages(collaborationId, options);
  }

  async listEvents(collaborationId: string, afterSeq: number, limit: number): Promise<EventsPage> {
    return this.store.listEvents(collaborationId, afterSeq, limit);
  }

  /** Live tail of the per-collaboration event log; see the store port. */
  subscribeEvents(
    collaborationId: string,
    afterSeq: number,
    listener: (events: CollaborationEventRow[]) => void
  ): () => void {
    return this.store.subscribeEvents(collaborationId, afterSeq, listener);
  }

  async getCollaboration(collaborationId: string): Promise<CollaborationRecord | null> {
    return this.store.getCollaboration(collaborationId);
  }

  async listCollaborations(
    options: {
      limit: number;
      afterCreatedAt?: Date;
      afterId?: string;
      memberId?: string;
    },
    scope: CollabScope = this.scope
  ): Promise<CollaborationRecord[]> {
    return this.store.listCollaborations(scope, options);
  }

  async getOuterRun(runId: string): Promise<OuterRunRecord | null> {
    return this.store.getOuterRun(runId);
  }

  async listOuterRuns(collaborationId: string | null, limit: number): Promise<OuterRunRecord[]> {
    return this.store.listOuterRuns({
      limit,
      newestFirst: true,
      ...(collaborationId ? { collaborationId } : {})
    });
  }

  /**
   * Submit one user message execution: outer run received → planning → inner
   * agent run(s) queued → running. Idempotent by request key + semantic digest
   * (collaboration, tenant/workspace, prompt, Agent set). `agents` (1–8 unique
   * ids) fans the run out to parallel branches bound through publishedAgents.
   */
  async submitRun(input: {
    thinkingEffort?: 'low' | 'standard' | 'high' | undefined;
    speedPreference?: 'fast' | 'balanced' | 'stable' | undefined;
    modelPreference?: string | undefined;
    modelParameters?: import('@keeco/agent-runtime').ModelParameterSelections | undefined;
    modelParameterProfileRevision?: string | undefined;
    /** Server-owned plan facts, never read from a transport body. */
    model?: ModelSubmissionReference;
    runtimeMode?: OuterRunRecord['runtimeMode'];
    /** Already validated against the submitting actor's current Document revision. */
    officeReviews?: OuterRunRecord['officeReviews'];
    collaborationId: string;
    requestKey: string;
    prompt: string;
    agents?: string[] | undefined;
    /** Exact participant revisions from a server-owned entry plan. */
    agentRevisions?: { agentId: string; revisionId: string; revisionDigest: string }[];
    /** Exact plugin provider closures selected by a server-owned entry plan. */
    agentPlugins?: PlanAgentPluginBindings[];
    /** Submitting principal (E01); persisted and inherited by every continuation. */
    principal?: OuterRunPrincipal | null;
    approvalMode?: OuterRunRecord['approvalMode'];
    contextPolicy?: 'smart' | 'isolated' | 'explicit' | undefined;
  }): Promise<SubmitRunOutcome> {
    return this.submitRunInternal(input);
  }

  private async submitRunInternal(
    input: Parameters<CollaborationService['submitRun']>[0],
    plan?: EntryPlanRef
  ): Promise<SubmitRunOutcome> {
    // A scoped run needs the immutable per-run snapshot to survive every
    // retry and cross-process execution. Never accept an in-memory-only scope.
    if (input.officeReviews?.length && !this.context)
      return { outcome: 'rejected-model', reason: 'missing_service' };
    // A caller cannot turn plugin declarations into runnable tools by passing
    // unreviewed provider closures to the direct submission port.
    if (!plan && input.agentPlugins) return { outcome: 'rejected-plugin-plan' };
    if (input.agents !== undefined) {
      if (input.agents.length < 1 || input.agents.length > 8) return { outcome: 'rejected-agents' };
      if (new Set(input.agents).size !== input.agents.length) return { outcome: 'rejected-agents' };
    }
    const collaboration = await this.store.getCollaboration(input.collaborationId);
    if (!collaboration) return { outcome: 'conflict' };
    const scope = { tenantId: collaboration.tenantId, workspaceId: collaboration.workspaceId };
    let selected =
      input.model ?? (input.modelPreference ? { identifier: input.modelPreference } : undefined);
    if (input.modelPreference && input.model && input.modelPreference !== input.model.identifier)
      return { outcome: 'rejected-model', reason: 'model_route_drift' };
    const digest = requestDigest({
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      collaborationId: input.collaborationId,
      prompt: input.prompt,
      ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
      ...(input.officeReviews ? { officeReviews: input.officeReviews } : {}),
      ...(input.thinkingEffort ? { thinkingEffort: input.thinkingEffort } : {}),
      ...(input.speedPreference ? { speedPreference: input.speedPreference } : {}),
      ...(selected ? { model: selected } : {}),
      ...(input.modelParameters ? { modelParameters: input.modelParameters } : {}),
      ...(input.modelParameterProfileRevision
        ? { modelParameterProfileRevision: input.modelParameterProfileRevision }
        : {}),
      ...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
      ...(input.contextPolicy ? { contextPolicy: input.contextPolicy } : {}),
      agents: input.agents ?? null,
      ...(input.agentRevisions ? { agentRevisions: input.agentRevisions } : {}),
      ...(input.agentPlugins
        ? {
            agentPlugins: input.agentPlugins.map((entry) => ({
              agentId: entry.agentId,
              plugins: entry.plugins.map(pluginBindingValue)
            }))
          }
        : {}),
      principal: input.principal
        ? {
            kind: input.principal.subjectKind,
            id: input.principal.subjectId,
            source: input.principal.source
          }
        : null
    });
    const existing = await this.store.getOuterRunByRequestKey(
      scope,
      input.collaborationId,
      input.requestKey
    );
    if (existing) {
      if (existing.requestDigest !== digest) return { outcome: 'conflict' };
      if (plan) {
        // Repair an old split receipt without resolving another publication.
        const admitted = await this.store.admitEntryPlan({
          ref: plan,
          run: {
            runId: existing.id,
            collaborationId: input.collaborationId,
            scope,
            requestKey: input.requestKey,
            requestDigest: digest,
            maxAttempts: existing.maxAttempts,
            prompt: input.prompt,
            ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
            principal: input.principal ?? null,
            now: this.now()
          }
        });
        if (admitted.outcome === 'rejected') return { outcome: 'conflict' };
      }
      return { outcome: 'duplicate', run: existing };
    }
    // Request identity is checked before consulting mutable settings. Plans already
    // contain reviewed effective values and must never inherit current defaults.
    if (
      !plan &&
      !input.model?.expected &&
      input.principal?.subjectKind === 'user' &&
      this.defaults
    ) {
      try {
        const defaults = await this.defaults.read({
          tenantId: scope.tenantId,
          userId: input.principal.subjectId
        });
        if (defaults?.pluginIds.length)
          return { outcome: 'rejected-model', reason: 'unknown_capability' };
        if (defaults)
          input = {
            ...input,
            ...(!input.modelPreference &&
            !input.model &&
            !input.agents?.length &&
            defaults.modelPreference
              ? { modelPreference: defaults.modelPreference }
              : {}),
            thinkingEffort: input.thinkingEffort ?? defaults.thinkingEffort,
            speedPreference: input.speedPreference ?? defaults.speedPreference,
            approvalMode: input.approvalMode ?? retiredPermission(defaults.permissionMode)
          };
      } catch {
        return { outcome: 'rejected-model', reason: 'missing_service' };
      }
      selected =
        input.model ?? (input.modelPreference ? { identifier: input.modelPreference } : undefined);
    }
    if (
      input.agentRevisions &&
      (input.agentRevisions.length !== input.agents?.length ||
        input.agentRevisions.some((pin) => !input.agents?.includes(pin.agentId)) ||
        new Set(input.agentRevisions.map((pin) => pin.agentId)).size !==
          input.agentRevisions.length)
    )
      return { outcome: 'rejected-agents' };
    if (
      input.agentPlugins &&
      (input.agentPlugins.length !== input.agents?.length ||
        input.agentPlugins.some((entry) => !input.agents?.includes(entry.agentId)) ||
        new Set(input.agentPlugins.map((entry) => entry.agentId)).size !==
          input.agentPlugins.length)
    )
      return { outcome: 'rejected-agents' };
    let branches: OuterBranch[] | null = null;
    if (input.agents && input.agents.length >= 1) {
      branches = [];
      for (const agentId of input.agents) {
        const binding = await this.publishedAgents.resolve({
          agentId,
          collaborationId: input.collaborationId,
          scope,
          outerPrompt: input.prompt
        });
        if (!binding) return { outcome: 'rejected-agents' };
        if (binding.agentId !== agentId) return { outcome: 'rejected-agents' };
        // Direct Agent runs remain valid only when no plugin capability is
        // exposed. Plugin-bearing Agents must be admitted via a confirmed
        // entry plan so exact provider/grant closures are sealed on the Run.
        if (
          !plan &&
          ((binding.plugins?.length ?? 0) > 0 ||
            binding.tools.some((capability) => capability.startsWith('plugin.')))
        )
          return { outcome: 'rejected-plugin-plan' };
        const expected = input.agentRevisions?.find((pin) => pin.agentId === agentId);
        if (
          expected &&
          (!binding.pin ||
            binding.pin.revisionId !== expected.revisionId ||
            `sha256:${binding.pin.revisionDigest.replace(/^sha256:/, '')}` !==
              expected.revisionDigest)
        )
          return { outcome: 'rejected-agents' };
        const selectedPlugins = input.agentPlugins?.find((entry) => entry.agentId === agentId);
        if (selectedPlugins) {
          const available = new Map(
            (binding.plugins ?? []).map((plugin) => [plugin.pluginKey, plugin] as const)
          );
          if (
            selectedPlugins.plugins.some((plugin) => {
              const current = available.get(plugin.pluginKey);
              return !current || pluginBindingDigest(current) !== pluginBindingDigest(plugin);
            })
          )
            return { outcome: 'rejected-agents' };
        }
        branches.push({
          agentId: binding.agentId,
          innerRunId: null,
          status: 'queued',
          prompt: binding.prompt,
          tools: selectedPlugins
            ? [
                ...binding.tools.filter((capability) => !capability.startsWith('plugin.')),
                ...selectedPlugins.plugins.map((plugin) => plugin.capability)
              ]
            : [...binding.tools],
          binding: binding.pin ?? null,
          output: null
        });
      }
    }
    let model: ModelSubmissionReference | undefined;
    if (
      selected ||
      input.modelParameters ||
      input.modelParameterProfileRevision ||
      input.thinkingEffort ||
      input.speedPreference
    ) {
      for (const branch of branches ?? [null]) {
        const resolved = await this.prepareModelSelectionWithNeutralFallback(
          {
            idempotencyKey: input.requestKey,
            prompt: branch?.prompt ?? input.prompt,
            ...(input.thinkingEffort ? { thinkingEffort: input.thinkingEffort } : {}),
            ...(input.speedPreference ? { speedPreference: input.speedPreference } : {}),
            ...(selected ? { modelPreference: selected.identifier } : {}),
            ...(input.modelParameters ? { modelParameters: { ...input.modelParameters } } : {}),
            ...(input.modelParameterProfileRevision
              ? { modelParameterProfileRevision: input.modelParameterProfileRevision }
              : {}),
            tools: branch?.tools ?? [...this.nativeTools]
          },
          {
            principal: this.executionPrincipal({ ...scope, principal: input.principal ?? null }),
            ...(selected ? { model: selected } : {}),
            agent: branch?.binding
              ? {
                  agentId: branch.agentId,
                  installationId: branch.binding.installationId,
                  expected: branch.binding
                }
              : null
          }
        );
        if (resolved.outcome === 'refused')
          return { outcome: 'rejected-model', reason: resolved.reason };
        if (
          model &&
          (model.expected?.modelCatalogId !== resolved.model.expected?.modelCatalogId ||
            model.expected?.semanticDigest !== resolved.model.expected?.semanticDigest ||
            model.expected?.parameterProfileDigest !==
              resolved.model.expected?.parameterProfileDigest)
        )
          return { outcome: 'rejected-model', reason: 'model_route_drift' };
        model = resolved.model;
      }
    }
    const record: CreateOuterRunInput = {
      ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
      ...(input.officeReviews ? { officeReviews: input.officeReviews } : {}),
      ...(model ? { model } : {}),
      runId: this.makeId('crun'),
      collaborationId: input.collaborationId,
      scope,
      requestKey: input.requestKey,
      requestDigest: digest,
      maxAttempts: 2,
      prompt: input.prompt,
      principal: input.principal ?? null,
      captureContext: !!this.context,
      ...(input.contextPolicy ? { contextPolicy: input.contextPolicy } : {}),
      ...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
      branches,
      now: this.now()
    };
    const admission = plan ? await this.store.admitEntryPlan({ ref: plan, run: record }) : null;
    if (admission?.outcome === 'rejected') return { outcome: 'conflict' };
    const created = admission
      ? {
          outcome: admission.created ? ('created' as const) : ('duplicate' as const),
          run: admission.run
        }
      : await this.store.createOuterRun(record);
    if (created.outcome !== 'created') return created;
    this.observe({
      layer: 'L1',
      level: 'info',
      component: 'collaboration',
      name: 'run.submitted',
      message: `Outer run ${created.run.id} received (${input.requestKey}${
        branches ? `, ${branches.length} branches` : ''
      })`,
      collaborationId: input.collaborationId,
      runId: created.run.id
    });
    const started = await this.startAttempt(created.run);
    return { outcome: 'created', run: started };
  }

  /** Drives one execution attempt: planning → inner submit(s) → queued → running. */
  private async startAttempt(run: OuterRunRecord): Promise<OuterRunRecord> {
    let current = run;
    // E01: harvest the sealed bindings of prior inner runs BEFORE the planning
    // CAS clears their ids — every continuation (retry, waiting_input, resume,
    // rewind, crash recovery) revalidates the ORIGINAL binding instead of
    // re-resolving current defaults, so a new publication or a moved release
    // pin can never drift an already-accepted request.
    const inherited = await this.inheritedBindings(current);
    const resetBranches =
      current.status === 'received' && current.branches
        ? current.branches.map((branch) => ({
            ...branch,
            innerRunId: null,
            status: 'queued' as const,
            output: null
          }))
        : undefined;
    current = await this.cas(current, {
      status: 'planning',
      ...(resetBranches ? { branches: resetBranches, innerRunId: null } : {}),
      event: { type: 'run.planning', payload: { runId: run.id, attempt: current.attemptCount + 1 } }
    });
    // A competing starter may have queued or finished this attempt while
    // the planning CAS rebased. Its newer attempt count must never become
    // authority to submit another native run from this stale start request.
    if (current.status !== 'planning' || current.attemptCount !== run.attemptCount) return current;
    const attempt = run.attemptCount + 1;
    if (current.branches) return this.startBranchAttempt(current, attempt, inherited);

    const backgroundBudget = this.backgroundBudgetOf(current);
    const submitted = await this.runs.submit(
      {
        idempotencyKey: innerIdempotencyKey(current.collaborationId, current.requestKey, attempt),
        prompt: current.prompt,
        ...(current.approvalMode ? { approvalMode: current.approvalMode } : {}),
        ...(backgroundBudget ? { budget: backgroundBudget } : {}),
        tools: [...this.nativeTools]
      },
      {
        principal: this.executionPrincipal(current),
        ...(current.model ? { model: current.model } : {}),
        ...(current.context ? { context: current.context } : {}),
        existingBinding: inherited.single
      }
    );
    if (submitted.outcome === 'refused')
      return this.refusedOuter(current, submitted.reason, submitted.message);
    if (submitted.outcome === 'conflict') {
      return this.cas(current, {
        status: 'failed',
        failure: { code: 'payload_invalid', message: 'Inner submission digest conflict' },
        event: { type: 'run.failed', payload: { runId: run.id, code: 'payload_invalid' } }
      });
    }
    current = await this.cas(current, {
      status: 'queued',
      innerRunId: submitted.run.id,
      attemptCount: attempt,
      event: {
        type: 'run.queued',
        payload: { runId: run.id, innerRunId: submitted.run.id, attempt }
      }
    });
    // B08 (R09.2): route the durably accepted inner run — sealed composition
    // first, never a silent legacy handoff.
    if (this.routeInnerRun)
      await this.routeInnerRun({ id: submitted.run.id, tenantId: submitted.run.tenantId });
    current = await this.cas(current, {
      status: 'running',
      event: { type: 'run.started', payload: { runId: run.id, innerRunId: submitted.run.id } }
    });
    return current;
  }

  /**
   * Sealed bindings of the prior inner runs of this outer run (E01): the
   * single continuation binding plus one per agent branch, keyed by agentId.
   * Read from the inner ledger — never from a request or a process Map.
   */
  private async inheritedBindings(run: OuterRunRecord): Promise<{
    single: ExecutionBinding | null;
    byAgent: Map<string, ExecutionBinding>;
  }> {
    const byAgent = new Map<string, ExecutionBinding>();
    const ids = new Set<string>();
    if (run.innerRunId) ids.add(run.innerRunId);
    if (run.continuationRunId) ids.add(run.continuationRunId);
    for (const branch of run.branches ?? []) if (branch.innerRunId) ids.add(branch.innerRunId);
    for (const innerId of ids) {
      const binding = (await this.runLedger.getRun(innerId))?.binding ?? null;
      if (binding?.agent) byAgent.set(binding.agent.agentId, binding);
    }
    const primary = run.continuationRunId ?? run.innerRunId;
    const single = primary ? ((await this.runLedger.getRun(primary))?.binding ?? null) : null;
    return { single, byAgent };
  }

  /** Persisted outer principal → execution principal; unknown sources stay null (fail closed). */
  private executionPrincipal(
    run: Pick<OuterRunRecord, 'tenantId' | 'workspaceId' | 'principal'>
  ): ExecutionPrincipal | null {
    const principal = run.principal;
    if (!principal) return null;
    if (
      principal.source !== 'http-session' &&
      principal.source !== 'ws-session' &&
      principal.source !== 'trusted-local' &&
      principal.source !== 'channel' &&
      principal.source !== 'acp-stdio'
    )
      return null;
    return {
      tenantId: run.tenantId,
      workspaceId: run.workspaceId,
      subject: { kind: principal.subjectKind, id: principal.subjectId },
      source: principal.source,
      delegatedBy: null
    };
  }

  /** Inner submission refused at admission: outer fails closed, nothing executes. */
  private refusedOuter(
    run: OuterRunRecord,
    reason: string,
    message: string
  ): Promise<OuterRunRecord> {
    const code: OuterFailureCode =
      reason === 'principal_missing' || reason === 'account_disabled'
        ? 'auth_invalid'
        : 'config_invalid';
    this.observe({
      layer: 'L1',
      level: 'warn',
      component: 'collaboration',
      name: 'run.submission_refused',
      message: `Inner submission refused: ${reason} (${message})`,
      runId: run.id,
      collaborationId: run.collaborationId
    });
    return this.cas(run, {
      status: 'failed',
      failure: { code, message: `Inner submission refused: ${reason}` },
      event: { type: 'run.failed', payload: { runId: run.id, code, refusal: reason } }
    });
  }

  /**
   * Fan-out attempt: one inner run per branch, submitted under collaboration-
   * scoped `{collaborationId}:{requestKey}:a{attempt}:b{index}` keys. Each
   * successful inner id is persisted before the next submit so a crash mid
   * fan-out can resume without duplicating work. Bindings already stored on
   * the branch are reused; P12 is not consulted again. New submissions carry
   * the persisted principal and the branch's agent pin, and inherit the
   * ORIGINAL sealed binding of a previous attempt for that agent (E01).
   */
  private async startBranchAttempt(
    run: OuterRunRecord,
    attempt: number,
    inherited: { single: ExecutionBinding | null; byAgent: Map<string, ExecutionBinding> }
  ): Promise<OuterRunRecord> {
    let current = run;
    const declared = current.branches ?? [];
    const backgroundBudget = this.backgroundBudgetOf(current);
    for (let index = 0; index < declared.length; index++) {
      const branch = (current.branches ?? declared)[index]!;
      if (branch.innerRunId) continue;
      const submitted = await this.runs.submit(
        {
          idempotencyKey: innerIdempotencyKey(
            current.collaborationId,
            current.requestKey,
            attempt,
            index
          ),
          prompt: branch.prompt ?? current.prompt,
          ...(current.approvalMode ? { approvalMode: current.approvalMode } : {}),
          ...(backgroundBudget ? { budget: backgroundBudget } : {}),
          tools: branch.tools ?? []
        },
        {
          principal: this.executionPrincipal(current),
          ...(current.model ? { model: current.model } : {}),
          ...(current.context ? { context: current.context } : {}),
          agent: branch.binding
            ? {
                agentId: branch.agentId,
                installationId: branch.binding.installationId,
                expected: branch.binding
              }
            : null,
          existingBinding: inherited.byAgent.get(branch.agentId) ?? null
        }
      );
      if (submitted.outcome === 'refused')
        return this.refusedOuter(current, submitted.reason, submitted.message);
      if (submitted.outcome === 'conflict') {
        return this.cas(current, {
          status: 'failed',
          failure: { code: 'payload_invalid', message: 'Inner submission digest conflict' },
          event: { type: 'run.failed', payload: { runId: run.id, code: 'payload_invalid' } }
        });
      }
      const branches: OuterBranch[] = (current.branches ?? declared).map(
        (candidate, candidateIndex) =>
          candidateIndex === index
            ? { ...candidate, innerRunId: submitted.run.id, status: 'queued' }
            : candidate
      );
      current = await this.cas(current, {
        branches,
        event: {
          type: 'run.branch_queued',
          payload: {
            runId: current.id,
            agentId: branch.agentId,
            innerRunId: submitted.run.id,
            attempt
          }
        }
      });
      // B08 (R09.2): route each durably accepted branch inner run as it is
      // persisted — sealed composition first, never a silent legacy handoff.
      if (this.routeInnerRun)
        await this.routeInnerRun({ id: submitted.run.id, tenantId: submitted.run.tenantId });
    }
    const branches = current.branches ?? declared;
    if (branches.some((branch) => branch.innerRunId === null)) {
      return this.cas(current, {
        status: 'failed',
        failure: { code: 'internal_error', message: 'Branch fan-out incomplete after recovery' },
        event: { type: 'run.failed', payload: { runId: run.id, code: 'internal_error' } }
      });
    }
    current = await this.cas(current, {
      status: 'queued',
      innerRunId: branches[0]!.innerRunId,
      attemptCount: attempt,
      branches,
      event: {
        type: 'run.queued',
        payload: {
          runId: run.id,
          attempt,
          branches: branches.map((branch) => ({
            agentId: branch.agentId,
            innerRunId: branch.innerRunId
          }))
        }
      }
    });
    current = await this.cas(current, {
      status: 'running',
      event: {
        type: 'run.started',
        payload: { runId: run.id, agents: branches.map((branch) => branch.agentId) }
      }
    });
    return current;
  }

  /**
   * Reconciles ONE known outer run against the inner authority ledger. This is
   * state convergence, not work discovery: the inner engine still finds work
   * exclusively through its own outbox.
   */
  async reconcile(runId: string): Promise<OuterRunRecord | null> {
    const run = await this.converge(runId);
    if (run && isTerminalOuter(run.status) && this.resourceProjection) {
      try {
        await this.resourceProjection.refresh(run.id);
      } catch {
        this.resourceProjectionFailed(run.id);
      }
    }
    return run;
  }

  private resourceProjectionFailed(runId?: string): void {
    try {
      this.observe({
        layer: 'L1',
        level: 'warn',
        component: 'collaboration',
        name: 'resource.projection_failed',
        message: 'Resource projection remains pending for repair',
        ...(runId ? { runId } : {})
      });
    } catch {
      /* Diagnostic observers cannot change execution convergence. */
    }
  }

  private async converge(runId: string): Promise<OuterRunRecord | null> {
    let run = await this.store.getOuterRun(runId);
    if (run && this.observations) {
      try {
        await this.observations.refresh(run.id);
      } catch {
        try {
          this.observe({
            layer: 'L1',
            level: 'warn',
            component: 'collaboration',
            name: 'activity.projection_failed',
            message: 'Public activity projection is unavailable',
            collaborationId: run.collaborationId,
            runId: run.id
          });
        } catch {
          // Diagnostics cannot prevent convergence of the native execution authority.
        }
      }
    }
    if (!run || isTerminalOuter(run.status)) return run;
    if (run.status === 'waiting_input' && run.waiting?.nativeCall) {
      const native = run.waiting.nativeCall;
      const inner = await this.runLedger.getRun(native.runId);
      const call = (await this.runLedger.listCalls(native.runId)).find(
        (item) => item.id === native.callId
      );
      const siblingFailed = (
        await Promise.all(
          (run.branches ?? [])
            .filter((branch) => branch.innerRunId && branch.innerRunId !== native.runId)
            .map((branch) => this.runLedger.getRun(branch.innerRunId!))
        )
      ).some((sibling) => sibling?.status === 'failed' || sibling?.status === 'canceled');
      if (
        !siblingFailed &&
        inner?.status === 'running' &&
        !inner.barrier.active &&
        call?.generation === inner.leaseGeneration &&
        call.status === 'intended' &&
        call.approval?.status === 'pending' &&
        call.approval.requestDigest === native.requestDigest
      )
        return run;
      // A decision may have committed before the process died. The native
      // ledger is authoritative; clear only the exact observed wait, no CAS rebase.
      const updated = await this.store.updateOuterRun(
        run.id,
        run.version,
        {
          status: 'running',
          waiting: null,
          event: {
            type: 'run.approval_resolved',
            payload: {
              runId: run.id,
              interactionId: run.waiting.interactionId,
              nativeCall: native,
              decision: call?.approval?.status ?? 'stale'
            }
          }
        },
        this.now()
      );
      if (!updated) return this.store.getOuterRun(run.id);
      run = updated;
    }
    if (isWaitingStatus(run.status)) return run;
    if (run.status === 'received' || run.status === 'planning') {
      // Crash between createOuterRun and inner submission: restart the attempt.
      return this.startAttempt(run);
    }
    if (run.branches) {
      const reconciled = await this.reconcileBranches(run);
      return this.projectNativeApproval(reconciled);
    }
    if (!run.innerRunId) return run;
    const inner = await this.runLedger.getRun(run.innerRunId);
    if (!inner) return run;
    if (inner.status === 'running' || inner.status === 'canceling' || inner.status === 'pending') {
      // cancelling and interrupted both record a stop intent: converge the
      // inner authority onto it (idempotent if the cancel already landed).
      if (run.status === 'cancelling' || run.status === 'interrupted')
        await this.runs.cancel(inner.id);
      return this.projectNativeApproval(run);
    }
    switch (inner.status) {
      case 'succeeded':
        return this.cas(run, {
          status: 'succeeded',
          event: {
            type: 'run.succeeded',
            payload: { runId: run.id, innerRunId: inner.id, output: inner.output }
          }
        });
      case 'failed':
        return this.cas(run, {
          status: 'failed',
          failure: {
            code: mapInnerFailure(inner.failure?.code ?? 'internal_error'),
            message: inner.failure?.message ?? 'Inner run failed'
          },
          event: {
            type: 'run.failed',
            payload: { runId: run.id, innerRunId: inner.id, code: inner.failure?.code }
          }
        });
      case 'canceled':
        if (run.status === 'cancelling' || run.status === 'running') {
          return this.cas(run, {
            status: 'cancelled',
            event: { type: 'run.cancelled', payload: { runId: run.id, via: 'convergence' } }
          });
        }
        // interrupted keeps its own state: the inner cancellation is expected.
        return run;
      default:
        return run;
    }
  }

  /** Serializes pending native approvals onto the original one-interaction UI.
   * Other branches keep their own pending intents and are never auto-approved. */
  private async projectNativeApproval(run: OuterRunRecord): Promise<OuterRunRecord> {
    if (run.status !== 'running') return run;
    const ids = run.branches
      ? run.branches.flatMap((branch) => (branch.innerRunId ? [branch.innerRunId] : []))
      : run.innerRunId
        ? [run.innerRunId]
        : [];
    for (const id of ids) {
      const inner = await this.runLedger.getRun(id);
      if (!inner || inner.status !== 'running' || inner.barrier.active) continue;
      const call = (await this.runLedger.listCalls(id)).find(
        (item) =>
          item.generation === inner.leaseGeneration &&
          item.status === 'intended' &&
          item.approval?.status === 'pending'
      );
      if (!call?.approval) continue;
      const preview = JSON.stringify(toolUserArguments(call.input));
      const waiting: OuterRunWaiting = {
        question: `批准工具调用 ${call.capabilityId}`,
        askedAt: call.approval.requestedAt,
        kind: 'approval',
        interactionId: this.makeId('ap'),
        expectedVersion: run.version + 1,
        nativeCall: {
          runId: id,
          callId: call.id,
          requestDigest: call.approval.requestDigest,
          capabilityId: call.capabilityId,
          preview: preview.slice(0, 4096),
          previewTruncated: preview.length > 4096
        }
      };
      return (
        (await this.store.updateOuterRun(
          run.id,
          run.version,
          {
            status: 'waiting_input',
            waiting,
            event: {
              type: 'run.waiting_approval',
              payload: { runId: run.id, question: waiting.question, waiting }
            }
          },
          this.now()
        )) ??
        (await this.store.getOuterRun(run.id)) ??
        run
      );
    }
    return run;
  }

  /**
   * Multi-branch convergence: reads every branch's inner authority run,
   * records per-branch transitions (with events), and joins:
   * all succeeded → outer succeeded with structured outputs; any failed after
   * at least one success → outer partial; otherwise failed, cancelling still-
   * active siblings. A cancelling outer settles cancelled once every branch
   * inner is settled. Old inner ids not on the current branch array are ignored.
   */
  private async reconcileBranches(run: OuterRunRecord): Promise<OuterRunRecord> {
    let current = run;
    const stopping = current.status === 'cancelling' || current.status === 'interrupted';
    let branches: OuterBranch[] = current.branches!;
    const innerById = new Map<string, RunRecord>();
    for (const branch of branches) {
      if (!branch.innerRunId) continue;
      const inner = await this.runLedger.getRun(branch.innerRunId);
      if (inner) innerById.set(branch.innerRunId, inner);
    }
    // Stop intent propagates to every active branch inner run first.
    if (stopping) {
      for (const branch of branches) {
        const inner = branch.innerRunId ? innerById.get(branch.innerRunId) : undefined;
        if (inner && INNER_ACTIVE.includes(inner.status)) await this.runs.cancel(inner.id);
      }
      if (current.status === 'interrupted') return current;
    }
    // Record branch transitions observed since the last pass, one event each.
    let failedBranch: { branch: OuterBranch; inner: RunRecord } | null = null;
    for (const branch of branches) {
      const inner = branch.innerRunId ? innerById.get(branch.innerRunId) : undefined;
      if (inner && (inner.status === 'failed' || inner.status === 'canceled')) {
        failedBranch = { branch, inner };
        break;
      }
    }
    for (const branch of branches) {
      const inner = branch.innerRunId ? innerById.get(branch.innerRunId) : undefined;
      if (!inner) continue;
      const observed = branchStatusOf(inner.status);
      const output =
        inner.status === 'succeeded' ? (inner.output ?? null) : (branch.output ?? null);
      if (observed === branch.status && output === (branch.output ?? null)) continue;
      const updated = branches.map((candidate) =>
        candidate.agentId === branch.agentId
          ? { ...candidate, status: observed, output }
          : candidate
      );
      branches = updated;
      current = await this.cas(current, {
        branches: updated,
        event: {
          type: BRANCH_EVENT[observed],
          payload: {
            runId: current.id,
            agentId: branch.agentId,
            innerRunId: branch.innerRunId,
            output
          }
        }
      });
      if (current.status === 'waiting_input' && current.waiting?.nativeCall) return current;
      if (observed === 'failed' && !failedBranch)
        failedBranch = { branch: { ...branch, status: observed, output }, inner };
    }
    if (current.status === 'cancelling') {
      const allSettled = branches.every((branch) => {
        const inner = branch.innerRunId ? innerById.get(branch.innerRunId) : undefined;
        return !inner || !INNER_ACTIVE.includes(inner.status);
      });
      if (allSettled)
        return this.cas(current, {
          status: 'cancelled',
          event: { type: 'run.cancelled', payload: { runId: current.id, via: 'convergence' } }
        });
      return current;
    }
    if (current.status !== 'running') return current;
    if (failedBranch) {
      for (const branch of branches) {
        const inner = branch.innerRunId ? innerById.get(branch.innerRunId) : undefined;
        if (inner && INNER_ACTIVE.includes(inner.status)) await this.runs.cancel(inner.id);
      }
      const join = joinBranchOutputs(current.branches ?? branches);
      const code = mapInnerFailure(failedBranch.inner.failure?.code ?? 'internal_error');
      const outerStatus =
        join.kind === 'partial'
          ? 'partial'
          : failedBranch.inner.status === 'canceled'
            ? 'cancelled'
            : 'failed';
      return this.cas(current, {
        status: outerStatus,
        failure:
          outerStatus === 'cancelled'
            ? null
            : {
                code,
                message:
                  failedBranch.inner.failure?.message ??
                  `Branch ${failedBranch.branch.agentId} failed`
              },
        event: {
          type:
            outerStatus === 'partial'
              ? 'run.partial'
              : outerStatus === 'cancelled'
                ? 'run.cancelled'
                : 'run.failed',
          payload: {
            runId: current.id,
            agentId: failedBranch.branch.agentId,
            innerRunId: failedBranch.branch.innerRunId,
            code: failedBranch.inner.failure?.code,
            join: join.items
          }
        }
      });
    }
    const allSucceeded = branches.every(
      (branch) =>
        branch.status === 'succeeded' ||
        (branch.innerRunId ? innerById.get(branch.innerRunId)?.status === 'succeeded' : false)
    );
    if (allSucceeded) {
      const joined = (current.branches ?? branches).map((branch) => {
        const inner = branch.innerRunId ? innerById.get(branch.innerRunId) : undefined;
        return {
          ...branch,
          status: 'succeeded' as const,
          output: branch.output ?? inner?.output ?? null
        };
      });
      const join = joinBranchOutputs(joined);
      return this.cas(current, {
        status: 'succeeded',
        branches: joined,
        event: {
          type: 'run.succeeded',
          payload: { runId: current.id, branches: joined.length, join: join.items }
        }
      });
    }
    return current;
  }

  /**
   * Background convergence for non-terminal outer runs (bounded). Called by
   * the gateway tick and safe after restart — all state lives in the store.
   */
  async reconcileAll(limit = 64): Promise<number> {
    const pending = await this.store.listOuterRuns({
      statuses: [
        'received',
        'planning',
        'queued',
        'running',
        'waiting_input',
        'paused',
        'interrupted',
        'cancelling'
      ],
      limit
    });
    let advanced = 0;
    for (const run of pending) {
      const before = run.status;
      const after = await this.reconcile(run.id);
      if (after && after.status !== before) advanced += 1;
    }
    if (this.resourceProjection) {
      try {
        await this.resourceProjection.drain(limit);
      } catch {
        this.resourceProjectionFailed();
      }
    }
    return advanced;
  }

  /** Authorized transports attach the same durable projection to REST and live snapshots. */
  async runObservations(runId: string): Promise<CollaborationRunObservation | null> {
    return this.observations?.runView(runId) ?? null;
  }

  /**
   * P19 batch 45 (channel run driver port): the legacy
   * CollaborationChannelDriver.Outcome projection. Reads the durable state of
   * one channel-admitted outer run and, for success outcomes, its answer text.
   * The answer is the inner authority run's durable output — the new-repo twin
   * of the legacy output.delta concatenation (the inner ledger is the only
   * authority on what the model produced; the outer record never copies it).
   * Returns null when the run is unknown to this scope.
   */
  async projectChannelOutcome(
    runId: string,
    scope: CollabScope = this.scope
  ): Promise<ChannelRunProjection | null> {
    const run = await this.store.getOuterRun(runId);
    if (!run) return null;
    // B08/G4: the store is shared across tenants, so a bare run id must not
    // become a cross-tenant read. A run outside this scope is unknown here —
    // exactly like a missing one — and the answer text stays unread.
    if (run.tenantId !== scope.tenantId || run.workspaceId !== scope.workspaceId) return null;
    const failureCode = run.failure?.code ?? '';
    let answer = '';
    if (run.status === 'succeeded' || run.status === 'partial') {
      answer = await this.projectedAnswer(run);
    }
    return { state: run.status, answer, failureCode };
  }

  /** Answer text for a terminal success outcome, straight from the inner ledger. */
  private async projectedAnswer(run: OuterRunRecord): Promise<string> {
    if (run.branches) {
      const parts: string[] = [];
      for (const branch of run.branches) {
        const output =
          branch.output ??
          (branch.innerRunId
            ? ((await this.runLedger.getRun(branch.innerRunId))?.output ?? null)
            : null);
        if (output !== null && output.trim() !== '') parts.push(output.trim());
      }
      return parts.join('\n\n');
    }
    const innerId = run.continuationRunId ?? run.innerRunId;
    if (!innerId) return '';
    return (await this.runLedger.getRun(innerId))?.output ?? '';
  }

  async command(runId: string, command: OuterCommand): Promise<CommandOutcome> {
    let run = await this.store.getOuterRun(runId);
    if (!run) return { outcome: 'rejected', reason: 'run-missing' };
    const allowed = commandAllowed(command, run.status);
    if (!allowed.allowed) {
      // Repeated cancel on an already-cancelling run is idempotent acceptance.
      if (command === 'cancel' && run.status === 'cancelling') return { outcome: 'accepted', run };
      return { outcome: 'rejected', reason: allowed.reason! };
    }
    switch (command) {
      case 'cancel': {
        const active = await this.activeInnerIds(run);
        if (active.length) {
          run = await this.cas(run, {
            status: 'cancelling',
            event: { type: 'run.cancel_requested', payload: { runId: run.id } }
          });
          let allCancelledNow = true;
          for (const innerId of active) {
            const cancelInner = await this.runs.cancel(innerId);
            if (cancelInner.outcome !== 'canceled') allCancelledNow = false;
          }
          if (allCancelledNow) {
            run = await this.cas(run, {
              status: 'cancelled',
              event: { type: 'run.cancelled', payload: { runId: run.id, via: 'immediate' } }
            });
          }
        } else {
          run = await this.cas(run, {
            status: 'cancelled',
            event: { type: 'run.cancelled', payload: { runId: run.id, via: 'immediate' } }
          });
        }
        this.observe({
          layer: 'L1',
          level: 'info',
          component: 'collaboration',
          name: 'run.cancel',
          message: `Cancel: outer ${run.id} → ${run.status}`,
          runId: run.id,
          collaborationId: run.collaborationId
        });
        return { outcome: 'accepted', run };
      }
      case 'interrupt': {
        run = await this.cas(run, {
          status: 'interrupted',
          event: { type: 'run.interrupted', payload: { runId: run.id } }
        });
        for (const innerId of await this.activeInnerIds(run)) await this.runs.cancel(innerId);
        return { outcome: 'accepted', run };
      }
      case 'resume': {
        if (run.attemptCount >= run.maxAttempts)
          return { outcome: 'rejected', reason: 'attempts-exhausted' };
        const previousInners = await this.recordedInnerIds(run);
        run = await this.cas(run, {
          status: 'received',
          continuationRunId: run.innerRunId,
          event: {
            type: 'run.resumed',
            payload: { runId: run.id, continuationRunId: run.innerRunId, previousInners }
          }
        });
        return { outcome: 'accepted', run: await this.startAttempt(run) };
      }
      case 'retry': {
        if (run.attemptCount >= run.maxAttempts)
          return { outcome: 'rejected', reason: 'attempts-exhausted' };
        if (run.failure && !isRetryableFailure(run.failure.code))
          return { outcome: 'rejected', reason: 'failure-not-retryable' };
        const previousInners = await this.recordedInnerIds(run);
        for (const innerId of await this.activeInnerIds(run)) await this.runs.cancel(innerId);
        run = await this.cas(run, {
          status: 'received',
          failure: null,
          event: {
            type: 'run.retried',
            payload: { runId: run.id, attempt: run.attemptCount + 1, previousInners }
          }
        });
        return { outcome: 'accepted', run: await this.startAttempt(run) };
      }
      case 'pause':
        return {
          outcome: 'accepted',
          run: await this.cas(run, {
            status: 'paused',
            event: { type: 'run.paused', payload: { runId: run.id } }
          })
        };
      case 'continue':
        return {
          outcome: 'accepted',
          run: await this.cas(run, {
            status: 'running',
            event: { type: 'run.continued', payload: { runId: run.id } }
          })
        };
    }
  }

  /** Model-driven ask: pauses advancement until input arrives. */
  async askInput(runId: string, question: string): Promise<CommandOutcome> {
    const run = await this.store.getOuterRun(runId);
    if (!run) return { outcome: 'rejected', reason: 'run-missing' };
    if (run.status !== 'running') return { outcome: 'rejected', reason: 'not-running' };
    // Continuation semantics are defined for a single branch; multi-agent runs
    // answer through their own protocol later, not by freezing all branches.
    if (run.branches && run.branches.length > 1)
      return { outcome: 'rejected', reason: 'multi-branch-unsupported' };
    const updated = await this.cas(run, {
      status: 'waiting_input',
      waiting: {
        question,
        askedAt: this.now().toISOString(),
        kind: 'input',
        interactionId: this.makeId('ia'),
        // The CAS bumps the version exactly once; bind the pending request to it.
        expectedVersion: run.version + 1
      },
      event: { type: 'run.waiting_input', payload: { runId: run.id, question } }
    });
    // The current attempt stops while waiting; a continuation attempt starts
    // when the input arrives. Explicit protocol stop, not a disconnect.
    if (updated.innerRunId) {
      const inner = await this.runLedger.getRun(updated.innerRunId);
      if (inner && ['pending', 'running', 'canceling'].includes(inner.status))
        await this.runs.cancel(updated.innerRunId);
    }
    return { outcome: 'accepted', run: updated };
  }

  /** Resolves waiting_input: records the answer and starts a continuation attempt. */
  async submitInput(
    runId: string,
    input: {
      authorId: string;
      answer: string;
      thinkingEffort?: 'low' | 'standard' | 'high';
      speedPreference?: 'fast' | 'balanced' | 'stable';
      modelPreference?: string;
      modelParameters?: import('@keeco/agent-runtime').ModelParameterSelections;
      modelParameterProfileRevision?: string;
      /** P06: when given, must match the pending interaction exactly. */
      interactionId?: string;
      /** P06: when given, must equal the run version at answer time. */
      expectedVersion?: number;
    }
  ): Promise<CommandOutcome> {
    let run = await this.store.getOuterRun(runId);
    if (!run) return { outcome: 'rejected', reason: 'run-missing' };
    if (run.status !== 'waiting_input') return { outcome: 'rejected', reason: 'not-waiting-input' };
    if (
      input.modelPreference ||
      input.modelParameters ||
      input.modelParameterProfileRevision ||
      input.thinkingEffort ||
      input.speedPreference
    ) {
      let requested;
      try {
        requested = requestedModelParameters(input);
      } catch {
        return { outcome: 'rejected', reason: 'model-selection-mismatch' };
      }
      const inherited = await this.inheritedBindings(run);
      const model = run.model ?? inherited.single?.model;
      const identifier = model?.identifier;
      const modelCatalogId =
        run.model?.expected?.modelCatalogId ?? inherited.single?.model?.modelCatalogId;
      const parameters = run.model?.parameters ?? inherited.single?.model?.parameters;
      const revision =
        run.model?.parameterProfileRevision ?? inherited.single?.model?.parameterProfileRevision;
      const differsFromPinnedParameters =
        requested &&
        Object.entries(requested).some(([key, value]) => {
          if (parameters?.[key] === value) return false;
          // A neutral shorthand that was unsupported at admission was not
          // pinned. It cannot change a waiting run's actual model behavior.
          if (parameters?.[key] !== undefined || Object.hasOwn(input.modelParameters ?? {}, key))
            return true;
          return !(
            (key === 'reasoning.effort' && input.thinkingEffort === 'standard') ||
            (key === 'execution.speed' && input.speedPreference === 'balanced')
          );
        });
      if (
        (input.modelPreference &&
          identifier !== input.modelPreference &&
          modelCatalogId !== input.modelPreference) ||
        (input.modelParameterProfileRevision && input.modelParameterProfileRevision !== revision) ||
        differsFromPinnedParameters
      )
        return { outcome: 'rejected', reason: 'model-selection-mismatch' };
    }
    if (run.waiting?.kind === 'approval')
      return { outcome: 'rejected', reason: 'waiting-approval' };
    if (
      (input.interactionId !== undefined && input.interactionId !== run.waiting?.interactionId) ||
      (input.expectedVersion !== undefined && input.expectedVersion !== run.version)
    )
      return { outcome: 'rejected', reason: 'input-mismatch' };
    const message = await this.store.postMessage({
      messageId: this.makeId('msg'),
      collaborationId: run.collaborationId,
      threadId: MAIN_THREAD_ID,
      type: 'text',
      authorType: 'human',
      authorId: input.authorId,
      replyTo: null,
      content: input.answer,
      now: this.now()
    });
    if (message.outcome !== 'posted') return { outcome: 'rejected', reason: message.reason };
    const previousPrompt = run.prompt;
    run = await this.cas(run, {
      status: 'received',
      continuationRunId: run.innerRunId,
      prompt: `${run.prompt}\n\n[User input]\n${input.answer}`,
      ...(run.branches?.length === 1
        ? {
            branches: run.branches.map((branch) => ({
              ...branch,
              prompt: `${branch.prompt ?? previousPrompt}\n\n[User input]\n${input.answer}`
            }))
          }
        : {}),
      waiting: null,
      event: {
        type: 'run.input_received',
        payload: { runId: run.id, continuationRunId: run.innerRunId }
      }
    });
    return {
      outcome: 'accepted',
      run: await this.startAttempt(run),
      messageId: message.message.id
    };
  }

  /**
   * Durable approval pause (baseline waiting_approval). Multi-branch runs reject
   * the same way as askInput; P06 maps approval.decide onto decideApproval.
   */
  async askApproval(runId: string, question: string): Promise<CommandOutcome> {
    const run = await this.store.getOuterRun(runId);
    if (!run) return { outcome: 'rejected', reason: 'run-missing' };
    if (run.status !== 'running') return { outcome: 'rejected', reason: 'not-running' };
    if (run.branches && run.branches.length > 1)
      return { outcome: 'rejected', reason: 'multi-branch-unsupported' };
    const updated = await this.cas(run, {
      status: 'waiting_input',
      waiting: {
        question,
        askedAt: this.now().toISOString(),
        kind: 'approval',
        interactionId: this.makeId('ap'),
        expectedVersion: run.version + 1
      },
      event: { type: 'run.waiting_approval', payload: { runId: run.id, question } }
    });
    if (updated.innerRunId) {
      const inner = await this.runLedger.getRun(updated.innerRunId);
      if (inner && INNER_ACTIVE.includes(inner.status)) await this.runs.cancel(updated.innerRunId);
    }
    return { outcome: 'accepted', run: updated };
  }

  async decideApproval(
    runId: string,
    decision: {
      authorId: string;
      approved: boolean;
      note?: string;
      /** P06: when given, must match the pending approval interaction exactly. */
      interactionId?: string;
      /** P06: when given, must equal the run version at decision time. */
      expectedVersion?: number;
      /** P06: server-issued action key/digest echoed by the client; verified when given. */
      decisionKey?: string;
      decisionDigest?: string;
    }
  ): Promise<CommandOutcome> {
    let run = await this.store.getOuterRun(runId);
    if (!run) return { outcome: 'rejected', reason: 'run-missing' };
    const interaction = decision.interactionId
      ? await this.store.getApprovalInteraction(runId, decision.interactionId)
      : null;
    if (interaction?.nativeCall) {
      const principal = this.executionPrincipal(run);
      if (
        !principal ||
        principal.subject.kind !== 'user' ||
        principal.subject.id !== decision.authorId
      )
        return { outcome: 'rejected', reason: 'approval-owner-required' };
      const key = decision.approved ? 'approve' : 'reject';
      if (
        decision.expectedVersion !== interaction.expectedVersion ||
        decision.decisionKey !== key ||
        decision.decisionDigest !==
          approvalDecisionDigest({
            runId,
            interactionId: decision.interactionId!,
            expectedVersion: interaction.expectedVersion!,
            decisionKey: key
          })
      )
        return { outcome: 'rejected', reason: 'approval-mismatch' };
      const native = interaction.nativeCall;
      const call = (await this.runLedger.listCalls(native.runId)).find(
        (item) => item.id === native.callId
      );
      const choice = decision.approved ? 'approved' : 'rejected';
      if (
        call?.approval?.status === 'pending' &&
        (run.status !== 'waiting_input' ||
          run.waiting?.interactionId !== interaction.interactionId ||
          run.version !== decision.expectedVersion)
      )
        return { outcome: 'rejected', reason: 'approval-mismatch' };
      const result = await this.runLedger.decideApproval({
        runId: native.runId,
        callId: native.callId,
        requestDigest: native.requestDigest,
        decision: choice,
        principal,
        now: this.now()
      });
      if (result.outcome === 'rejected')
        return { outcome: 'rejected', reason: 'approval-mismatch' };
      return { outcome: 'accepted', run: (await this.reconcile(runId)) ?? run };
    }
    if (run.waiting?.nativeCall) return { outcome: 'rejected', reason: 'approval-mismatch' };
    if (run.status !== 'waiting_input' || run.waiting?.kind !== 'approval')
      return { outcome: 'rejected', reason: 'not-waiting-approval' };
    if (
      (decision.interactionId !== undefined &&
        decision.interactionId !== run.waiting.interactionId) ||
      (decision.expectedVersion !== undefined && decision.expectedVersion !== run.version)
    )
      return { outcome: 'rejected', reason: 'approval-mismatch' };
    if (decision.decisionKey !== undefined || decision.decisionDigest !== undefined) {
      const key = decision.approved ? 'approve' : 'reject';
      const expected = approvalDecisionDigest({
        runId: run.id,
        interactionId: run.waiting.interactionId ?? '',
        expectedVersion: run.version,
        decisionKey: key
      });
      if (decision.decisionKey !== key || decision.decisionDigest !== expected)
        return { outcome: 'rejected', reason: 'approval-mismatch' };
    }
    if (!decision.approved) {
      return {
        outcome: 'accepted',
        run: await this.cas(run, {
          status: 'cancelled',
          waiting: null,
          event: {
            type: 'run.approval_rejected',
            payload: { runId: run.id, authorId: decision.authorId, note: decision.note ?? null }
          }
        })
      };
    }
    run = await this.cas(run, {
      status: 'received',
      continuationRunId: run.innerRunId,
      waiting: null,
      event: {
        type: 'run.approval_granted',
        payload: { runId: run.id, authorId: decision.authorId, continuationRunId: run.innerRunId }
      }
    });
    return { outcome: 'accepted', run: await this.startAttempt(run) };
  }

  // -------------------------------------------------------------------------
  // Entry plans (P06: plan.draft / plan.get / plan.confirm)
  // -------------------------------------------------------------------------

  /**
   * Drafts one immutable entry plan revision (P06). Replayed requestKeys
   * return the original revision (created=false); an `expected` ref chains a
   * new revision onto the stored latest — a stale or foreign ref mismatches.
   * Participants are resolved through the published-agent authority: agent ids
   * whose installation pin cannot be proven are omitted and recorded in
   * degradationReason instead of being invented.
   */
  async draftPlan(input: {
    principal?: OuterRunPrincipal | null;
    collaborationId: string;
    requestKey: string;
    goal: string;
    expected?: EntryPlanRef;
    contextPolicy?: 'smart' | 'isolated' | 'explicit';
    agentIds?: string[];
    plugins?: {
      collaborationPluginIds: string[];
      agentOverrides: { agentId: string; addPluginIds: string[]; excludePluginIds: string[] }[];
    };
    capabilityMode?: 'auto' | 'manual';
    permissionMode?: 'always_ask' | 'on_demand' | 'full_access';
    modelPreference?: string;
    runtimeMode?: OuterRunRecord['runtimeMode'];
    modelParameters?: import('@keeco/agent-runtime').ModelParameterSelections;
    modelParameterProfileRevision?: string;
    thinkingEffort?: 'low' | 'standard' | 'high';
    speedPreference?: 'fast' | 'balanced' | 'stable';
    knowledgeGrants?: Record<string, unknown>[];
    attachmentIds?: string[];
  }): Promise<
    | { outcome: 'drafted'; plan: EntryPlanRecord; created: boolean }
    | { outcome: 'rejected'; reason: string }
  > {
    const collaboration = await this.store.getCollaboration(input.collaborationId);
    if (!collaboration) return { outcome: 'rejected', reason: 'collaboration-missing' };
    if (!input.goal.trim()) return { outcome: 'rejected', reason: 'goal-empty' };
    if (
      input.agentIds &&
      (input.agentIds.length > 8 ||
        input.agentIds.some((id) => !id.trim()) ||
        new Set(input.agentIds).size !== input.agentIds.length)
    )
      return { outcome: 'rejected', reason: 'plan-agents-invalid' };
    const digest = entryPlanRequestDigest({
      ...(input.principal
        ? { draftPrincipal: { kind: input.principal.subjectKind, id: input.principal.subjectId } }
        : {}),
      ...(input.permissionMode ? { permissionInput: input.permissionMode } : {}),
      ...(input.plugins ? { pluginInputs: input.plugins } : {}),
      ...(input.capabilityMode === 'auto' ? { capabilityMode: 'auto' } : {}),
      collaborationId: input.collaborationId,
      goal: input.goal,
      expected: input.expected ?? null,
      contextPolicy: input.contextPolicy ?? 'smart',
      agentIds: input.agentIds ?? [],
      plugins: input.plugins ?? { collaborationPluginIds: [], agentOverrides: [] },
      permissionMode: input.permissionMode ?? 'on_demand',
      modelPreference: input.modelPreference ?? '',
      runtimeMode: input.runtimeMode ?? null,
      ...(input.modelParameters
        ? {
            modelParameters: Object.fromEntries(
              Object.entries(input.modelParameters).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            )
          }
        : {}),
      ...(input.modelParameterProfileRevision
        ? { modelParameterProfileRevision: input.modelParameterProfileRevision }
        : {}),
      thinkingEffort: input.thinkingEffort ?? 'standard',
      speedPreference: input.speedPreference ?? 'balanced',
      ...(input.thinkingEffort || input.speedPreference
        ? {
            preferenceInputs: {
              thinkingEffort: input.thinkingEffort ?? null,
              speedPreference: input.speedPreference ?? null
            }
          }
        : {}),
      knowledgeGrants: input.knowledgeGrants ?? [],
      attachmentIds: input.attachmentIds ?? []
    });
    const replay = await this.store.getEntryPlanByRequestKey(
      input.collaborationId,
      input.requestKey
    );
    if (replay) {
      if (
        replay.requestDigest !== digest ||
        entryPlanDigest(replay.planId, replay.planRevision, replay.content) !== replay.digest
      )
        return { outcome: 'rejected', reason: 'plan-request-conflict' };
      return { outcome: 'drafted', plan: replay, created: false };
    }

    if (input.principal?.subjectKind === 'user' && this.defaults) {
      try {
        const defaults = await this.defaults.read({
          tenantId: collaboration.tenantId,
          userId: input.principal.subjectId
        });
        if (defaults)
          input = {
            ...input,
            ...(!input.modelPreference && !input.agentIds?.length && defaults.modelPreference
              ? { modelPreference: defaults.modelPreference }
              : {}),
            thinkingEffort: input.thinkingEffort ?? defaults.thinkingEffort,
            speedPreference: input.speedPreference ?? defaults.speedPreference,
            permissionMode: input.permissionMode ?? retiredPermission(defaults.permissionMode),
            plugins: input.plugins ?? {
              collaborationPluginIds: [...defaults.pluginIds],
              agentOverrides: []
            }
          };
      } catch {
        return { outcome: 'rejected', reason: 'plan-defaults-unavailable' };
      }
    }

    let planId = this.makeId('plan');
    let planRevision = 1;
    let supersedes: EntryPlanRef | null = null;
    if (input.expected) {
      const latest = await this.store.getEntryPlan(input.collaborationId, input.expected.planId);
      if (
        !latest ||
        latest.planRevision !== input.expected.planRevision ||
        latest.digest !== input.expected.digest
      )
        return { outcome: 'rejected', reason: 'plan-mismatch' };
      planId = input.expected.planId;
      planRevision = input.expected.planRevision + 1;
      supersedes = { ...input.expected };
    }

    const executionAgents: import('@keeco/agent-runtime').AgentSubmissionReference[] = [];
    const participants: Array<{
      capability: { id: string; revision: string; digest: string };
      role: string;
      rationale: string;
    }> = [];
    let degradationReason = '';
    const unresolved: string[] = [];
    const publishedBindings = new Map<string, BranchBinding>();
    for (const agentId of input.agentIds ?? []) {
      const binding = await this.publishedAgents.resolve({
        agentId,
        collaborationId: input.collaborationId,
        scope: { tenantId: collaboration.tenantId, workspaceId: collaboration.workspaceId },
        outerPrompt: input.goal
      });
      const pin = binding?.pin;
      // Pins in the wild carry the authority-digest form ('sha256:<hex>');
      // normalize before minting the capability digest — never double-prefix.
      const hex = pin?.revisionDigest.startsWith('sha256:')
        ? pin.revisionDigest.slice('sha256:'.length)
        : (pin?.revisionDigest ?? '');
      if (!binding || !pin || !/^[0-9a-f]{64}$/.test(hex)) {
        unresolved.push(agentId);
        continue;
      }
      publishedBindings.set(agentId, binding);
      executionAgents.push({ agentId, installationId: pin.installationId, expected: pin });
      participants.push({
        capability: {
          id: agentId,
          revision: pin.revisionId,
          digest: `sha256:${hex}`
        },
        role: 'contributor',
        rationale: ''
      });
    }
    if (unresolved.length) degradationReason = `agent-pin-unresolved: ${unresolved.join(',')}`;

    const pluginSelection = input.plugins ?? {
      collaborationPluginIds: [],
      agentOverrides: []
    };
    const pluginIds = pluginSelection.collaborationPluginIds;
    if (
      pluginIds.length > 64 ||
      pluginIds.some((id) => !id.trim()) ||
      new Set(pluginIds).size !== pluginIds.length ||
      pluginSelection.agentOverrides.length > 8 ||
      new Set(pluginSelection.agentOverrides.map((entry) => entry.agentId)).size !==
        pluginSelection.agentOverrides.length ||
      pluginSelection.agentOverrides.some(
        (entry) =>
          !publishedBindings.has(entry.agentId) ||
          entry.addPluginIds.some((id) => !id.trim()) ||
          entry.excludePluginIds.some((id) => !id.trim()) ||
          new Set(entry.addPluginIds).size !== entry.addPluginIds.length ||
          new Set(entry.excludePluginIds).size !== entry.excludePluginIds.length ||
          entry.excludePluginIds.some((id) => !pluginIds.includes(id)) ||
          entry.addPluginIds.some((id) => entry.excludePluginIds.includes(id))
      )
    )
      return { outcome: 'rejected', reason: 'plan-plugins-invalid' };
    const pluginsRequested =
      pluginIds.length > 0 ||
      pluginSelection.agentOverrides.some(
        (entry) => entry.addPluginIds.length > 0 || entry.excludePluginIds.length > 0
      );
    if (pluginsRequested && publishedBindings.size === 0)
      return { outcome: 'rejected', reason: 'plan-plugins-require-agent' };
    const selectedPluginBindings: PlanAgentPluginBindings[] = [];
    const pluginCapabilities = new Map<string, { id: string; revision: string; digest: string }>();
    for (const [agentId, binding] of publishedBindings) {
      const available = new Map(
        (binding.plugins ?? []).map((plugin) => [plugin.pluginKey, plugin] as const)
      );
      const effective = new Set(input.capabilityMode === 'auto' ? available.keys() : pluginIds);
      const override = pluginSelection.agentOverrides.find((entry) => entry.agentId === agentId);
      for (const id of [...pluginIds, ...(override?.addPluginIds ?? [])]) {
        if (!available.has(id))
          return { outcome: 'rejected', reason: `plan-plugin-unavailable:${id}` };
        effective.add(id);
      }
      for (const id of override?.excludePluginIds ?? []) effective.delete(id);
      const selected: BranchPluginBinding[] = [];
      for (const id of [...effective].sort()) {
        const plugin = available.get(id);
        if (!plugin) return { outcome: 'rejected', reason: `plan-plugin-unavailable:${id}` };
        selected.push(structuredClone(plugin));
        const reference = {
          id: plugin.pluginKey,
          revision: plugin.providerRevisionId,
          digest: plugin.providerRevisionDigest
        };
        const known = pluginCapabilities.get(plugin.pluginKey);
        if (known && (known.revision !== reference.revision || known.digest !== reference.digest))
          return { outcome: 'rejected', reason: `plan-plugin-conflict:${plugin.pluginKey}` };
        pluginCapabilities.set(plugin.pluginKey, reference);
      }
      selectedPluginBindings.push({ agentId, plugins: selected });
    }

    let model: ModelSubmissionReference | undefined;
    if (
      input.modelPreference ||
      input.modelParameters ||
      input.modelParameterProfileRevision ||
      input.thinkingEffort ||
      input.speedPreference
    ) {
      for (const execution of executionAgents.length ? executionAgents : [null]) {
        const resolved = await this.prepareModelSelectionWithNeutralFallback(
          {
            idempotencyKey: input.requestKey,
            prompt: input.goal,
            ...(input.thinkingEffort ? { thinkingEffort: input.thinkingEffort } : {}),
            ...(input.speedPreference ? { speedPreference: input.speedPreference } : {}),
            ...(input.modelPreference ? { modelPreference: input.modelPreference } : {}),
            ...(input.modelParameters ? { modelParameters: { ...input.modelParameters } } : {}),
            ...(input.modelParameterProfileRevision
              ? { modelParameterProfileRevision: input.modelParameterProfileRevision }
              : {})
          },
          {
            ...(execution ? { agent: execution } : {}),
            principal: this.executionPrincipal({
              ...collaboration,
              principal: input.principal ?? null
            })
          }
        );
        if (resolved.outcome === 'refused')
          return { outcome: 'rejected', reason: `plan-model:${resolved.reason}` };
        if (
          model &&
          (model.expected?.modelCatalogId !== resolved.model.expected?.modelCatalogId ||
            model.expected?.semanticDigest !== resolved.model.expected?.semanticDigest ||
            model.expected?.parameterProfileDigest !==
              resolved.model.expected?.parameterProfileDigest)
        )
          return { outcome: 'rejected', reason: 'plan-model:model_route_drift' };
        model = resolved.model;
      }
    }

    const permissionMode = input.permissionMode ?? 'on_demand';
    const content: Record<string, unknown> = {
      ...(model ? { modelSelection: model } : {}),
      goal: input.goal,
      collaborationId: input.collaborationId,
      contextPolicy: input.contextPolicy ?? 'smart',
      participants,
      plugins: pluginSelection,
      capabilityMode: input.capabilityMode ?? 'manual',
      pluginCapabilities: [...pluginCapabilities.values()].sort((a, b) => a.id.localeCompare(b.id)),
      pluginBindings: selectedPluginBindings,
      knowledgeGrants: input.knowledgeGrants ?? [],
      runtimeMode: input.runtimeMode ?? null,
      permissionMode,
      attachmentIds: input.attachmentIds ?? [],
      rationale: [],
      degradationReason,
      artifacts: [],
      preferences: {
        permissionMode,
        modelPreference: input.modelPreference ?? '',
        ...(input.modelParameters ? { modelParameters: input.modelParameters } : {}),
        ...(input.modelParameterProfileRevision
          ? { modelParameterProfileRevision: input.modelParameterProfileRevision }
          : {}),
        thinkingEffort: input.thinkingEffort ?? 'standard',
        speedPreference: input.speedPreference ?? 'balanced'
      },
      compilationModelId: ''
    };
    const record: EntryPlanRecord = {
      planId,
      planRevision,
      digest: entryPlanDigest(planId, planRevision, content),
      collaborationId: input.collaborationId,
      tenantId: collaboration.tenantId,
      workspaceId: collaboration.workspaceId,
      requestKey: input.requestKey,
      requestDigest: digest,
      supersedes,
      content,
      createdAt: this.now(),
      confirmedRunId: null,
      confirmedAt: null
    };
    const stored = await this.store.createEntryPlan(record);
    if (!stored) return { outcome: 'rejected', reason: 'plan-mismatch' };
    return { outcome: 'drafted', plan: stored.record, created: stored.created };
  }

  /** Reads one exact plan revision; a digest mismatch is a conflict, not a read. */
  async getPlan(
    collaborationId: string,
    ref: EntryPlanRef
  ): Promise<
    { outcome: 'found'; plan: EntryPlanRecord } | { outcome: 'rejected'; reason: string }
  > {
    const plan = await this.store.getEntryPlan(collaborationId, ref.planId, ref.planRevision);
    if (!plan) return { outcome: 'rejected', reason: 'plan-not-found' };
    if (
      plan.digest !== ref.digest ||
      entryPlanDigest(plan.planId, plan.planRevision, plan.content) !== plan.digest
    )
      return { outcome: 'rejected', reason: 'plan-mismatch' };
    return { outcome: 'found', plan };
  }

  /** UI-safe selection and mode from the immutable plan that admitted this exact run. */
  async confirmedPluginAdmission(run: OuterRunRecord): Promise<{
    selection: {
      collaborationPluginIds: string[];
      agentOverrides: { agentId: string; addPluginIds: string[]; excludePluginIds: string[] }[];
    };
    capabilityMode: 'auto' | 'manual';
  } | null> {
    const match = /^plan-confirm:(.+):r([1-9]\d*)$/.exec(run.requestKey);
    if (!match) return null;
    const plan = await this.store.getEntryPlan(run.collaborationId, match[1]!, Number(match[2]));
    if (
      !plan ||
      plan.confirmedRunId !== run.id ||
      entryPlanDigest(plan.planId, plan.planRevision, plan.content) !== plan.digest
    )
      return null;
    const selection = plan.content['plugins'];
    if (!selection || typeof selection !== 'object' || Array.isArray(selection)) return null;
    const value = selection as Record<string, unknown>;
    if (
      !Array.isArray(value['collaborationPluginIds']) ||
      !value['collaborationPluginIds'].every((id) => typeof id === 'string') ||
      !Array.isArray(value['agentOverrides'])
    )
      return null;
    const overrides = value['agentOverrides'].map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const entry = item as Record<string, unknown>;
      if (
        typeof entry['agentId'] !== 'string' ||
        !Array.isArray(entry['addPluginIds']) ||
        !entry['addPluginIds'].every((id) => typeof id === 'string') ||
        !Array.isArray(entry['excludePluginIds']) ||
        !entry['excludePluginIds'].every((id) => typeof id === 'string')
      )
        return null;
      return {
        agentId: entry['agentId'],
        addPluginIds: [...entry['addPluginIds']] as string[],
        excludePluginIds: [...entry['excludePluginIds']] as string[]
      };
    });
    if (overrides.some((item) => !item)) return null;
    const mode = plan.content['capabilityMode'];
    if (mode !== undefined && mode !== 'auto' && mode !== 'manual') return null;
    return {
      selection: {
        collaborationPluginIds: [...value['collaborationPluginIds']] as string[],
        agentOverrides: overrides as {
          agentId: string;
          addPluginIds: string[];
          excludePluginIds: string[];
        }[]
      },
      capabilityMode: mode === 'auto' ? 'auto' : 'manual'
    };
  }

  /**
   * Confirms a plan revision into exactly one outer run (P06). The store CAS
   * on confirmedRunId makes retries idempotent: a replayed confirm returns
   * the original run with created=false. The run inherits the plan's goal and
   * resolved participant agents, and the caller's principal (E01).
   */
  async confirmPlan(
    collaborationId: string,
    ref: EntryPlanRef,
    principal?: OuterRunPrincipal | null
  ): Promise<
    | { outcome: 'confirmed'; plan: EntryPlanRecord; run: OuterRunRecord; created: boolean }
    | { outcome: 'rejected'; reason: string }
  > {
    const found = await this.getPlan(collaborationId, ref);
    if (found.outcome !== 'found') return found;
    const plan = found.plan;
    if (plan.confirmedRunId) {
      const run = await this.store.getOuterRun(plan.confirmedRunId);
      if (!run) return { outcome: 'rejected', reason: 'plan-run-missing' };
      if (
        run.collaborationId !== plan.collaborationId ||
        run.tenantId !== plan.tenantId ||
        run.workspaceId !== plan.workspaceId ||
        run.requestKey !== `plan-confirm:${plan.planId}:r${plan.planRevision}` ||
        (run.principal?.subjectKind ?? null) !== (principal?.subjectKind ?? null) ||
        (run.principal?.subjectId ?? null) !== (principal?.subjectId ?? null)
      )
        return { outcome: 'rejected', reason: 'plan-owner-mismatch' };
      return { outcome: 'confirmed', plan, run, created: false };
    }
    const content = plan.content as {
      goal?: unknown;
      permissionMode?: OuterRunRecord['approvalMode'];
      contextPolicy?: 'smart' | 'isolated' | 'explicit';
      runtimeMode?: unknown;
      participants?: Array<{ capability?: { id?: unknown; revision?: unknown; digest?: unknown } }>;
    };
    if (plan.content['degradationReason'])
      return { outcome: 'rejected', reason: 'plan-agents-unresolved' };
    const runtimeMode = content.runtimeMode;
    if (
      runtimeMode !== undefined &&
      runtimeMode !== null &&
      (typeof runtimeMode !== 'object' ||
        Array.isArray(runtimeMode) ||
        typeof (runtimeMode as Record<string, unknown>)['key'] !== 'string' ||
        typeof (runtimeMode as Record<string, unknown>)['packageKey'] !== 'string' ||
        typeof (runtimeMode as Record<string, unknown>)['revision'] !== 'string' ||
        !/^sha256:[0-9a-f]{64}$/.test(String((runtimeMode as Record<string, unknown>)['revision'])))
    )
      return { outcome: 'rejected', reason: 'plan-runtime-mode-invalid' };
    const goal = typeof content.goal === 'string' ? content.goal : '';
    const plugins = plan.content['plugins'] as
      | {
          collaborationPluginIds?: unknown[];
          agentOverrides?: Array<{
            agentId?: unknown;
            addPluginIds?: unknown[];
            excludePluginIds?: unknown[];
          }>;
        }
      | undefined;
    const capabilityMode = plan.content['capabilityMode'] ?? 'manual';
    if (capabilityMode !== 'auto' && capabilityMode !== 'manual')
      return { outcome: 'rejected', reason: 'plan-plugins-invalid' };
    const preferences = plan.content['preferences'] as
      | {
          modelPreference?: string;
          modelParameters?: import('@keeco/agent-runtime').ModelParameterSelections;
          modelParameterProfileRevision?: string;
          thinkingEffort?: string;
          speedPreference?: string;
        }
      | undefined;
    const unavailable = [
      [
        'attachments',
        Array.isArray(plan.content['attachmentIds']) && plan.content['attachmentIds'].length > 0
      ],
      [
        'knowledge',
        Array.isArray(plan.content['knowledgeGrants']) && plan.content['knowledgeGrants'].length > 0
      ]
    ].find(([, requested]) => requested);
    if (unavailable)
      return { outcome: 'rejected', reason: `plan-selection-unavailable:${unavailable[0]}` };
    const model = plan.content['modelSelection'] as ModelSubmissionReference | undefined;
    if (
      (preferences?.thinkingEffort &&
        preferences.thinkingEffort !== 'standard' &&
        (!model?.expected || model.thinkingEffort !== preferences.thinkingEffort)) ||
      (preferences?.speedPreference &&
        preferences.speedPreference !== 'balanced' &&
        (!model?.expected || model.speedPreference !== preferences.speedPreference))
    )
      return { outcome: 'rejected', reason: 'plan-preferences-unpinned' };
    if (
      (preferences?.modelParameters || preferences?.modelParameterProfileRevision) &&
      (!model?.expected ||
        (preferences.modelParameterProfileRevision &&
          preferences.modelParameterProfileRevision !== model.parameterProfileRevision) ||
        (preferences.modelParameters &&
          Object.entries(preferences.modelParameters).some(
            ([key, value]) => model.parameters?.[key] !== value
          )))
    )
      return { outcome: 'rejected', reason: 'plan-model-unpinned' };
    if (
      preferences?.modelPreference &&
      (!model?.expected ||
        (model.identifier !== preferences.modelPreference &&
          model.expected.modelCatalogId !== preferences.modelPreference))
    )
      return { outcome: 'rejected', reason: 'plan-model-unpinned' };
    const agentRevisions: { agentId: string; revisionId: string; revisionDigest: string }[] = [];
    for (const participant of content.participants ?? []) {
      const cap = participant.capability;
      if (
        !cap ||
        typeof cap.id !== 'string' ||
        !cap.id ||
        typeof cap.revision !== 'string' ||
        !cap.revision ||
        typeof cap.digest !== 'string' ||
        !/^sha256:[0-9a-f]{64}$/.test(cap.digest)
      )
        return { outcome: 'rejected', reason: 'plan-agents-invalid' };
      agentRevisions.push({
        agentId: cap.id,
        revisionId: cap.revision,
        revisionDigest: cap.digest
      });
    }
    const agents = agentRevisions.map((pin) => pin.agentId);
    const pluginBindings = planAgentPluginBindings(plan.content['pluginBindings']);
    const selectedPluginIds = Array.isArray(plugins?.collaborationPluginIds)
      ? plugins.collaborationPluginIds
      : [];
    const overrides = Array.isArray(plugins?.agentOverrides) ? plugins.agentOverrides : [];
    if (
      !selectedPluginIds.every((id): id is string => typeof id === 'string') ||
      !overrides.every(
        (entry) =>
          typeof entry.agentId === 'string' &&
          Array.isArray(entry.addPluginIds) &&
          entry.addPluginIds.every((id): id is string => typeof id === 'string') &&
          Array.isArray(entry.excludePluginIds) &&
          entry.excludePluginIds.every((id): id is string => typeof id === 'string')
      )
    )
      return { outcome: 'rejected', reason: 'plan-plugins-invalid' };
    const pluginsRequested =
      selectedPluginIds.length > 0 ||
      overrides.some(
        (entry) =>
          (entry.addPluginIds?.length ?? 0) > 0 || (entry.excludePluginIds?.length ?? 0) > 0
      );
    if (!pluginBindings) {
      if (pluginsRequested) return { outcome: 'rejected', reason: 'plan-plugins-unpinned' };
    } else if (
      pluginBindings.length !== agents.length ||
      new Set(pluginBindings.map((entry) => entry.agentId)).size !== pluginBindings.length ||
      pluginBindings.some((entry) => !agents.includes(entry.agentId))
    ) {
      return { outcome: 'rejected', reason: 'plan-plugins-invalid' };
    }
    const capabilityRefs = plan.content['pluginCapabilities'];
    if (!Array.isArray(capabilityRefs))
      return { outcome: 'rejected', reason: 'plan-plugins-invalid' };
    const selectedBindings = pluginBindings ?? agents.map((agentId) => ({ agentId, plugins: [] }));
    const expectedRefs = new Map<string, { revision: string; digest: string }>();
    for (const entry of selectedBindings) {
      const effective = new Set(selectedPluginIds);
      const override = overrides.find((candidate) => candidate.agentId === entry.agentId);
      for (const id of override?.addPluginIds ?? []) effective.add(String(id));
      for (const id of override?.excludePluginIds ?? []) effective.delete(String(id));
      const actual = new Set(entry.plugins.map((plugin) => plugin.pluginKey));
      if (
        actual.size !== entry.plugins.length ||
        (capabilityMode === 'manual'
          ? actual.size !== effective.size || [...actual].some((id) => !effective.has(id))
          : [...effective].some((id) => !actual.has(id)) ||
            (override?.excludePluginIds ?? []).some((id) => actual.has(String(id))))
      )
        return { outcome: 'rejected', reason: 'plan-plugins-invalid' };
      for (const plugin of entry.plugins) {
        const known = expectedRefs.get(plugin.pluginKey);
        if (
          known &&
          (known.revision !== plugin.providerRevisionId ||
            known.digest !== plugin.providerRevisionDigest)
        )
          return { outcome: 'rejected', reason: 'plan-plugins-invalid' };
        expectedRefs.set(plugin.pluginKey, {
          revision: plugin.providerRevisionId,
          digest: plugin.providerRevisionDigest
        });
      }
    }
    const seenCapabilityRefs = new Set<string>();
    if (
      capabilityRefs.length !== expectedRefs.size ||
      capabilityRefs.some((reference) => {
        if (typeof reference !== 'object' || reference === null || Array.isArray(reference))
          return true;
        const row = reference as Record<string, unknown>;
        const id = typeof row['id'] === 'string' ? row['id'] : '';
        const expected = expectedRefs.get(id);
        if (seenCapabilityRefs.has(id)) return true;
        seenCapabilityRefs.add(id);
        return (
          !expected || row['revision'] !== expected.revision || row['digest'] !== expected.digest
        );
      })
    )
      return { outcome: 'rejected', reason: 'plan-plugins-invalid' };
    const submitted = await this.submitRunInternal(
      {
        collaborationId,
        requestKey: `plan-confirm:${plan.planId}:r${plan.planRevision}`,
        prompt: goal,
        ...(model ? { model } : {}),
        ...(runtimeMode ? { runtimeMode: runtimeMode as OuterRunRecord['runtimeMode'] } : {}),
        approvalMode: content.permissionMode ?? 'on_demand',
        contextPolicy: content.contextPolicy ?? 'smart',
        ...(agents.length >= 1 ? { agents, agentRevisions, agentPlugins: selectedBindings } : {}),
        ...(principal ? { principal } : {})
      },
      ref
    );
    if (submitted.outcome === 'rejected-agents')
      return { outcome: 'rejected', reason: 'plan-agents-invalid' };
    if (submitted.outcome === 'rejected-plugin-plan')
      return { outcome: 'rejected', reason: 'plan-plugins-invalid' };
    if (submitted.outcome === 'rejected-model')
      return { outcome: 'rejected', reason: `plan-model:${submitted.reason}` };
    if (submitted.outcome === 'conflict')
      return { outcome: 'rejected', reason: 'plan-run-conflict' };
    const bound = await this.store.getEntryPlan(collaborationId, plan.planId, plan.planRevision);
    if (!bound || bound.confirmedRunId !== submitted.run.id)
      return { outcome: 'rejected', reason: 'plan-mismatch' };
    return {
      outcome: 'confirmed',
      plan: bound,
      run: submitted.run,
      created: submitted.outcome === 'created'
    };
  }

  /** Stores a derived context view; immutable model call intents and source
   * records remain unchanged. Subsequent model intents read this projection. */
  async compactContext(collaborationId: string): Promise<
    | {
        outcome: 'compacted';
        cycleId: string;
        created: boolean;
        memoryStatus: 'unavailable' | 'unchanged';
        dropped: { conversationTurns: number; observations: number };
      }
    | { outcome: 'rejected'; reason: string }
  > {
    if (!this.context) return { outcome: 'rejected', reason: 'context-unavailable' };
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await this.context.compact(collaborationId, this.now());
        if (!result) return { outcome: 'rejected', reason: 'collaboration-missing' };
        const changed =
          result.created &&
          result.projection.dropped.conversationTurns + result.projection.dropped.observations > 0;
        return {
          outcome: 'compacted',
          cycleId: result.projection.id,
          created: changed,
          memoryStatus: changed ? 'unavailable' : 'unchanged',
          dropped: changed ? result.projection.dropped : { conversationTurns: 0, observations: 0 }
        };
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'context_source_changed') throw error;
      }
    }
    return { outcome: 'rejected', reason: 'context-source-busy' };
  }

  /**
   * Collaboration rewind: drop the current attempt, keep prior inner ids as
   * continuation facts, and start a fresh attempt. Old inner completions cannot
   * advance the new generation because innerRunId/branches are replaced.
   */
  async rewind(runId: string): Promise<CommandOutcome> {
    let run = await this.store.getOuterRun(runId);
    if (!run) return { outcome: 'rejected', reason: 'run-missing' };
    if (run.status === 'succeeded') return { outcome: 'rejected', reason: 'run-terminal' };
    if (run.status === 'cancelling') return { outcome: 'rejected', reason: 'already-cancelling' };
    if (run.attemptCount >= run.maxAttempts && isTerminalOuter(run.status))
      return { outcome: 'rejected', reason: 'attempts-exhausted' };
    if (run.failure && !isRetryableFailure(run.failure.code) && isTerminalOuter(run.status))
      return { outcome: 'rejected', reason: 'failure-not-retryable' };
    const previousInners = this.recordedInnerIds(run);
    for (const innerId of await this.activeInnerIds(run)) await this.runs.cancel(innerId);
    if (!isTerminalOuter(run.status) && run.status !== 'interrupted' && run.status !== 'received') {
      run = await this.cas(run, {
        status: 'interrupted',
        event: {
          type: 'run.rewound',
          payload: { runId: run.id, previousInners, phase: 'barrier' }
        }
      });
    }
    if (run.status !== 'received') {
      run = await this.cas(run, {
        status: 'received',
        continuationRunId: run.innerRunId,
        failure: null,
        waiting: null,
        event: {
          type: 'run.rewound',
          payload: { runId: run.id, previousInners, phase: 'rebirth' }
        }
      });
    }
    return { outcome: 'accepted', run: await this.startAttempt(run) };
  }

  /** Inner run ids recorded on the outer row (active or settled). */
  private recordedInnerIds(run: OuterRunRecord): string[] {
    const ids = run.branches
      ? run.branches.map((branch) => branch.innerRunId).filter((id): id is string => id !== null)
      : run.innerRunId
        ? [run.innerRunId]
        : [];
    return ids;
  }

  /** Inner run ids of every still-active branch (or the single inner run). */
  private async activeInnerIds(run: OuterRunRecord): Promise<string[]> {
    const ids = run.branches
      ? run.branches.map((branch) => branch.innerRunId).filter((id): id is string => id !== null)
      : run.innerRunId
        ? [run.innerRunId]
        : [];
    const active: string[] = [];
    for (const id of ids) {
      const inner = await this.runLedger.getRun(id);
      if (inner && INNER_ACTIVE.includes(inner.status)) active.push(id);
    }
    return active;
  }

  /** Optimistic write with bounded retry; returns the updated record. */
  private async cas(run: OuterRunRecord, patch: OuterPatch): Promise<OuterRunRecord> {
    let current = run;
    let nextPatch = patch;
    for (let attempt = 0; attempt < 8; attempt++) {
      // Native interactions bind this exact outer version. Defer branch
      // bookkeeping until the approval is resolved rather than rebasing it.
      if (nextPatch.branches && current.status === 'waiting_input' && current.waiting?.nativeCall)
        return current;

      if (isTerminalOuter(current.status) && !nextPatch.status) return current;
      try {
        const updated = await this.store.updateOuterRun(
          current.id,
          current.version,
          nextPatch,
          this.now()
        );
        if (updated) return updated;
      } catch (error) {
        const reloaded = await this.store.getOuterRun(current.id);
        if (reloaded && isTerminalOuter(reloaded.status)) return reloaded;
        throw error;
      }
      const reloaded = await this.store.getOuterRun(current.id);
      if (!reloaded) throw new Error(`Outer run vanished: ${current.id}`);
      if (isTerminalOuter(reloaded.status)) return reloaded;
      if (
        nextPatch.status &&
        nextPatch.status !== reloaded.status &&
        !canTransitionOuter(reloaded.status, nextPatch.status)
      )
        return reloaded;
      if (nextPatch.branches && reloaded.branches) {
        nextPatch = {
          ...nextPatch,
          branches: mergeBranches(reloaded.branches, nextPatch.branches)
        };
      }
      current = reloaded;
    }
    throw new Error(`Optimistic write contention on outer run ${run.id}`);
  }
}
