import { localizedAssetField } from '@keeco/contracts';
import {
  assetLocalization,
  type AssetLocalization,
  type SessionPluginProduct
} from '@keeco/contracts';
import type { SessionAdmissionStore, SessionService, SessionStore } from '@keeco/session';
import {
  readingPositionOf,
  SessionRunProjection,
  steerTextOf,
  validateSteerAnnotations,
  type RunSettlementFacts
} from '@keeco/session';
import { reconcileSessionGoalCompletion } from './session-goal-completion.js';
import { boundPluginAdoption, boundPluginInstallations } from './session-plugin-adoption.js';
import type { PluginLifecycleInstallation } from '@keeco/session';
import { hasEnteredMemory } from './session-memory-event.js';
import { SessionTaskHandoff } from './session-task-handoff.js';
import {
  isOnDemandSessionTool,
  nativeDiscoveryNames,
  toolUserArguments,
  type BoundSessionPlugin,
  type BoundTool,
  type ModelContentPart
} from '@keeco/agent-runtime';
import { sessionActivityOutcomeSchema, skillActivationSnapshotSchema } from '@keeco/contracts';
import {
  legacyResultItemId,
  projectSessionModelMessage,
  projectLegacySessionModelMessage,
  readSessionAssistantMessage,
  sessionModelMessageItemId
} from './session-messages.js';
import { prepareAttachmentInput } from './attachment-understanding.js';
import { sessionAttachmentOptions } from './attachment-text-window.js';
import { sessionMemberFacts } from './session-member-participation.js';
import { reviewedApplicationDeclaration } from './session-call-permission.js';
import type { SessionTitleGeneration } from './session-title-generation.js';
import type { EngineValue, StorageEngine } from '@keeco/storage/driver';

/**
 * US04 session advance: one convergence pass over one session, integrating
 * mechanisms that already exist — the ledger (run facts), the admission store
 * (input evidence), the session service (queue claim / resume) and the bridge
 * (steer delivery). It owns no state and adds no ledger; every outcome is
 * honest evidence, never a fabricated completion.
 */

/** Terminal/execution facts the scheduler needs about a bound run. */
export interface RunFacts {
  readonly goalAttachmentVersions?: readonly {
    attachmentId: string;
    contentDigest: string;
    name?: string | undefined;
  }[];
  readonly runId: string;
  readonly status: string;
  readonly executionKind: string | null;
  readonly runRole: string;
  readonly output: string | null;
  readonly sourceInputSeq?: number;
  readonly answeringInputSeq?: number;
  /** Task mode the run was sealed with; an answer continues the turn that asked. */
  readonly taskMode?: import('@keeco/contracts').SessionTaskMode;
  readonly adoptedSteerInputIds?: readonly string[];
  readonly calls?: readonly import('@keeco/agent-runtime').CallRecord[];
  readonly nativeCalls?: readonly import('@keeco/harness').CallCorrelationRecord[];
  readonly enteredMemory?: (sessionId: string, callId: string) => Promise<boolean>;
  readonly nativeApprovals?: readonly NativeApprovalFacts[];
  readonly approvalMode?: import('@keeco/contracts').ToolApprovalMode;
  readonly tools?: readonly BoundTool[];
  readonly pluginComposition?: readonly BoundSessionPlugin[];
  readonly enterpriseToolCapabilities?: readonly string[];
  readonly skills?: readonly {
    skillId: string;
    revisionId: string;
    name?: string | undefined;
    i18n?: import('@keeco/contracts').AssetI18n | undefined;
    description?: string | undefined;
    enterpriseProvided?: boolean | undefined;
  }[];
  readonly failure: { readonly code: string; readonly message: string } | null;
  /** The submitting user, when the run acts for one. */
  readonly principalUserId?: string;
  /** Catalog identifier of the run's sealed model. */
  readonly modelIdentifier?: string;
  /** Actual upstream model name, without provider routing metadata. */
  readonly modelName?: string;
  readonly modelEnterpriseProvided?: boolean;
  readonly modelOrigin?: import('@keeco/contracts').ModelOrigin;
}

const unprovenOutcome = (label: string, en: string) => ({
  label,
  tone: 'warning' as const,
  i18n: { defaultLocale: 'zh-CN', translations: { en: { label: en } } }
});
const unprovenOutcomes: Record<string, ReturnType<typeof unprovenOutcome>> = {
  incomplete: unprovenOutcome('已执行，结果与要求不一致', 'Ran, but the result differs'),
  unknown: unprovenOutcome('已执行，无法核验', 'Ran, but not verified')
};

/** The activity a tool's owner declared for it, sealed with the run's tool facts. */
function declaredActivity(
  run: Pick<RunFacts, 'tools'>,
  capability: string | undefined,
  operation?: unknown
): string | undefined {
  const bound = run.tools?.find((tool) => tool.capability === capability);
  const activities = bound?.operationActivities;
  return activities && typeof operation === 'string' && Object.hasOwn(activities, operation)
    ? activities[operation]
    : bound?.activity;
}

export interface NativeApprovalFacts {
  readonly explanation?: string | null;
  readonly approvalReason?:
    'delegation-required' | 'operation-confirmation' | 'mandatory-confirmation';
  readonly callId: string;
  readonly toolName?: string;
  readonly argumentsJson?: string | null;
  readonly argumentsDigest: string;
  readonly status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  readonly requestedAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
}

/** Read-only run facts from the single execution authority (the ledger). */
export interface RunFactsPort {
  getRun(tenantId: string, runId: string): Promise<RunFacts | null>;
}

/** Why a steer delivery did not land (each keeps the input's honest state). */
export type SteerDeliveryOutcome =
  | 'delivered'
  | 'run_not_found'
  | 'run_not_live'
  | 'not_bridge_run'
  | 'delivery_refused'
  | 'steer_not_supported';

/**
 * Steer delivery seam. Harness runs go over the EXISTING bridged-run input
 * protocol (agent_run_inputs + session mapping fence); legacy-loop runs go
 * over AgentRunService.steerInput, which CAS-appends the supplementary text
 * to the live driver transcript so the run's NEXT model call is built from
 * state that already carries it. A kind this port cannot serve stays
 * deferred evidence (the input keeps its accepted state and the scheduler
 * retries) until the run settles, when the projection rejects it with
 * `target_settled`.
 */
export interface SteerDeliveryPort {
  deliver(input: {
    tenantId: string;
    runId: string;
    inputId: string;
    text: string;
    /**
     * WP09 §10.3 step 4 — attachment-sourced model parts prepared under the
     * input's principal (the steer's 附图). Ports that cannot carry parts
     * refuse an input that has them instead of silently dropping them.
     */
    parts?: readonly ModelContentPart[];
  }): Promise<SteerDeliveryOutcome>;
}

/**
 * Owner-scoped attachment access for steer supplements: the same ports the
 * run-request path uses (`DocumentAttachments.read` under the human actor),
 * narrowed to what supplement preparation needs.
 */
export interface SteerAttachmentPorts {
  nativePdfMaxBytes?: number;
  parseDocument?: import('@keeco/document').DocumentConsumerGuard;
  validateInput?(
    actor: import('@keeco/document').DocumentActor,
    validate: () => Promise<void>
  ): Promise<void>;
  read(
    actor: import('@keeco/document').DocumentActor,
    id: string
  ): Promise<import('@keeco/document').DocumentAttachmentBytes>;
  understand?(
    actor: import('@keeco/document').DocumentActor,
    id: string
  ): Promise<import('@keeco/document/portable').AttachmentUnderstanding>;
  extractText?(
    actor: import('@keeco/document').DocumentActor,
    id: string
  ): Promise<import('@keeco/document/portable').AttachmentTextExtraction>;
}

/** The sealed binding a steer input carries in its authority ceiling. */
interface SealedSteerBinding {
  model?: { routeProtocol?: unknown; routing?: { version?: unknown; protocol?: unknown } } | null;
  tools?: Parameters<typeof sessionAttachmentOptions>[0];
}

/**
 * Prepare one steer supplement's attachment parts under the input's own actor
 * and its sealed model route. Returns undefined when the parts cannot be
 * prepared YET (missing binding, unreadable attachment, failed understanding)
 * — the caller keeps the input's deferred evidence and retries.
 */
async function prepareSteerAttachments(input: {
  ports: SteerAttachmentPorts;
  validate: () => Promise<void>;
  tenantId: string;
  actor: { type: string; id: string };
  authorityCeiling: unknown;
  attachmentVersionIds: readonly string[];
}): Promise<readonly ModelContentPart[] | undefined> {
  // The steer's authority ceiling seals the target run's binding (the same
  // fact submitRun refuses without); the route protocol decides PDF handling.
  const ceiling = input.authorityCeiling as { executionBinding?: SealedSteerBinding } | undefined;
  const model = ceiling?.executionBinding?.model;
  const protocol = model?.routing?.version === 1 ? model.routing.protocol : model?.routeProtocol;
  if (typeof protocol !== 'string' || protocol.length === 0) return undefined;
  // Human consent surface: attachments on a steer are the submitting human's
  // own files, read under their own account — no lane widens this.
  if (input.actor.type !== 'human') return undefined;
  const actor = { tenantId: input.tenantId, userId: input.actor.id };
  const parts: ModelContentPart[] = [];
  const tools = ceiling?.executionBinding?.tools;
  const options = sessionAttachmentOptions(
    Array.isArray(tools) ? tools : [],
    input.attachmentVersionIds.length
  );
  for (const attachmentId of input.attachmentVersionIds) {
    let attachment;
    try {
      attachment = await input.ports.read(actor, attachmentId);
    } catch {
      return undefined;
    }
    try {
      const parse = <T>(work: () => Promise<T>) =>
        input.ports.parseDocument
          ? input.ports.parseDocument(actor, 'read', input.validate, work)
          : work();
      const prepared = await prepareAttachmentInput({
        attachment,
        ...options,
        nativePdfMaxBytes: input.ports.nativePdfMaxBytes,
        protocol,
        ...(input.ports.understand
          ? { understand: () => parse(() => input.ports.understand!(actor, attachmentId)) }
          : {}),
        ...(input.ports.extractText
          ? { extractText: () => parse(() => input.ports.extractText!(actor, attachmentId)) }
          : {})
      });
      parts.push(...prepared.contentParts);
    } catch {
      return undefined;
    }
  }
  return parts.length > 0 ? parts : undefined;
}

export interface SessionAdvanceOptions {
  readonly currentCodingSource?: Parameters<
    typeof reconcileSessionGoalCompletion
  >[0]['currentCodingSource'];
  readonly goals?: import('@keeco/session').SessionGoalStore;
  readonly service: SessionService;
  readonly admission: SessionAdmissionStore;
  readonly store: SessionStore;
  readonly runs: RunFactsPort;
  /** Absent ⇒ steer inputs keep their deferred evidence (honest no-op). */
  readonly steer?: SteerDeliveryPort | undefined;
  /**
   * WP09 §10.3 step 4 — owner-scoped attachment reads for steer supplements
   * (the steer's 附图). Absent ⇒ steer inputs WITH attachments keep their
   * deferred evidence (honest no-op), exactly like an absent steer port;
   * text-only steers deliver normally either way.
   */
  readonly steerAttachments?: SteerAttachmentPorts | undefined;
  readonly delegations?: Pick<import('@keeco/session').SessionDelegationStore, 'listDelegations'>;
  /**
   * G1 convergence: fan multi-agent inputs whose inline fan-out was lost
   * (crash between run submit and delegation create) out to their per-agent
   * children. Absent ⇒ no convergence in this composition (honest no-op) —
   * wired to SessionDelegation.fanoutAgentSelections at the composition roots.
   */
  readonly fanoutAgents?: (scope: { tenantId: string }, sessionId: string) => Promise<void>;
  /** Started once when a non-child settlement is projected, including displaced mainline runs. */
  readonly titles?: Pick<SessionTitleGeneration, 'afterTurn'>;
  /** Deliver committed files during convergence, even when no timeline reader is connected. */
  readonly artifacts?: Pick<import('./session-artifacts.js').SessionArtifacts, 'reconcile'>;
  /**
   * A scheduled input older than this with no run claim is treated as a
   * crashed delivery and re-queued for the resume pass. The grace
   * keeps the scheduler from racing a legitimately in-flight submission
   * (accept commits before deliver by design).
   */
  readonly requeueGraceMs?: number;
  /** Exclusive local owner restart: deliveries last updated before this
   * boundary belonged to the previous process, so no grace wait is needed.
   * Shared/multi-worker owners must leave this unset. */
  readonly interruptedBefore?: Date;
  readonly now?: () => Date;
  /**
   * Closes the plugin rows of a run that ended without writing its releases, as after a host
   * restart. Absent ⇒ such rows keep their last checkpoint.
   */
  readonly pluginLifecycle?: {
    releaseInterrupted(input: {
      tenantId: string;
      sessionId: string;
      runId: string;
      installations: readonly PluginLifecycleInstallation[];
    }): Promise<unknown>;
  };
}

const TERMINAL = new Set(['succeeded', 'failed', 'canceled']);

/**
 * How a composition names the skills a run pinned. Read-only enrichment for
 * timeline titles, never a second skills authority.
 */
export interface SkillMetadataPort {
  describe(
    tenantId: string,
    skillIds: readonly string[]
  ): Promise<
    ReadonlyMap<
      string,
      AssetLocalization & {
        name: import('@keeco/contracts').AssetText;
        description: import('@keeco/contracts').AssetText;
        enterpriseProvided?: boolean;
      }
    >
  >;
}

const storedJson = (value: EngineValue | undefined): unknown =>
  value === null || value === undefined ? undefined : JSON.parse(String(value));

/** A skill is enterprise-provided exactly when its tenant is an organization. */
export function createSkillMetadataSource(engine: Pick<StorageEngine, 'query'>): SkillMetadataPort {
  return {
    async describe(tenantId, skillIds) {
      const ids = [...new Set(skillIds)];
      if (!ids.length) return new Map();
      const { rows } = await engine.query(
        `SELECT s.id, CAST(s.name AS TEXT) AS name, CAST(s.description AS TEXT) AS description,
           CAST(s.i18n AS TEXT) AS i18n,
           CASE WHEN EXISTS (SELECT 1 FROM identity_tenants t
             WHERE t.id = s.tenant_id AND t.kind = 'organization') THEN 1 ELSE 0 END AS enterprise_provided
         FROM skills s WHERE s.tenant_id = ? AND s.id IN (${ids.map(() => '?').join(', ')})`,
        [tenantId, ...ids]
      );
      return new Map(
        rows.map((row) => {
          const stored = {
            name: storedJson(row['name']),
            description: storedJson(row['description']),
            i18n: storedJson(row['i18n'])
          };
          const localized = assetLocalization(stored);
          return [
            String(row['id']),
            {
              ...localized,
              name: localized.name ?? assetLocalization({ name: stored.name }).name ?? '',
              description:
                localized.description ??
                assetLocalization({ description: stored.description }).description ??
                '',
              enterpriseProvided: Number(row['enterprise_provided']) === 1
            }
          ];
        })
      );
    }
  };
}

/** Capture human-readable skill metadata when adoption is recorded, not on every render. */
export async function describeSessionSkills<T extends { skillId: string; revisionId: string }>(
  skills: SkillMetadataPort,
  tenantId: string,
  pins: readonly T[]
): Promise<
  readonly (T & {
    skillId: string;
    revisionId: string;
    name?: string | undefined;
    i18n?: import('@keeco/contracts').AssetI18n | undefined;
    description?: string | undefined;
    enterpriseProvided?: boolean | undefined;
  })[]
> {
  if (!pins.length) return pins;
  const metadata = await skills.describe(
    tenantId,
    pins.map((pin) => pin.skillId)
  );
  return pins.map((pin) => ({
    ...pin,
    ...(metadata.has(pin.skillId)
      ? {
          ...assetLocalization(metadata.get(pin.skillId)),
          ...assetLocalization(pin),
          name:
            assetLocalization(metadata.get(pin.skillId)).name ??
            assetLocalization({ name: metadata.get(pin.skillId)!.name }).name ??
            '',
          enterpriseProvided: metadata.get(pin.skillId)!.enterpriseProvided,
          description:
            assetLocalization(metadata.get(pin.skillId)).description ??
            assetLocalization({ description: metadata.get(pin.skillId)!.description })
              .description ??
            {}
        }
      : {})
  }));
}

/** The neutral no-metadata port: describe finds nothing, so pins pass
 *  through unchanged — honest degradation, never invented names. The shared
 *  constant so the PG lane, the SQLite run-facts twin and the bridge router
 *  degrade identically. */
export const EMPTY_SKILL_METADATA: SkillMetadataPort = {
  async describe() {
    return new Map();
  }
};

export async function recordSessionSkillAdoption(
  store: Pick<SessionStore, 'appendEvents'>,
  input: {
    tenantId: string;
    runId: string;
    context?: { sessionId: string; sourceInputSeq?: number; answeringInputSeq?: number };
    occurredAt?: Date;
    parentItemId?: string;
    skills: readonly (AssetLocalization & {
      skillId: string;
      revisionId: string;
      snapshot?: import('@keeco/contracts').SkillActivationSnapshot;
      name?: string | undefined;
      i18n?: import('@keeco/contracts').AssetI18n | undefined;
      description?: string | undefined;
      enterpriseProvided?: boolean | undefined;
    })[];
  }
): Promise<void> {
  const context = input.context;
  if (!context) return;
  for (const skill of input.skills) {
    const eventId = `skill:${input.runId}:${skill.revisionId}:context-applied`;
    await store.appendEvents({ tenantId: input.tenantId }, context.sessionId, [
      {
        eventId,
        type: 'skill.applied',
        source: { kind: 'run', id: input.runId, eventId },
        actor: { type: 'service', id: 'native-prompt' },
        itemId: eventId,
        payload: {
          ...(input.parentItemId ? { parentItemId: input.parentItemId } : {}),
          runId: input.runId,
          title: skill.name ? `载入技能 ${localizedAssetField(skill, 'name')}` : '载入技能',
          enterpriseProvided: skill.enterpriseProvided === true,
          status: 'succeeded',
          ...(input.occurredAt ? { timelineAt: input.occurredAt.toISOString() } : {}),
          sourceInputSeq: context.sourceInputSeq ?? null,
          answeringInputSeq: context.answeringInputSeq ?? null,
          detail: JSON.stringify({
            ...assetLocalization(skill),
            skillId: skill.skillId,
            revisionId: skill.revisionId,
            ...(skill.snapshot ? { snapshot: skill.snapshot } : {}),
            adoption: 'prompt_context'
          })
        },
        occurredAt: input.occurredAt ?? new Date()
      }
    ]);
  }
}

/** Earliest confirmed load or successful use. A catalog listing grants no visibility. */
function pluginLoadTimes(calls: RunFacts['calls'], nativeCalls: RunFacts['nativeCalls']) {
  const times = new Map<string, Date>();
  function record(capability: string, at: Date, discovery?: unknown) {
    const value = discovery as {
      toolDiscovery?: unknown;
      loadedTools?: unknown;
      loadedPluginCapabilities?: unknown;
    } | null;
    const loaded =
      capability === 'tools.load' &&
      value?.toolDiscovery === 'catalog-v2' &&
      Array.isArray(value.loadedTools)
        ? Array.isArray(value.loadedPluginCapabilities)
          ? value.loadedPluginCapabilities
          : value.loadedTools
        : [capability];
    for (const name of loaded) {
      if (typeof name === 'string' && (!times.has(name) || at < times.get(name)!))
        times.set(name, at);
    }
  }
  for (const call of calls ?? []) {
    if (call.kind === 'tool' && call.status === 'succeeded')
      record(call.capabilityId, call.updatedAt, call.result);
  }
  for (const call of nativeCalls ?? []) {
    const result = call.receipt?.result as { isError?: unknown; value?: unknown } | undefined;
    const pin = call.intent?.executionPin;
    if (
      call.kind !== 'tool' ||
      !pin ||
      call.intent?.notDispatched ||
      call.dispatchState !== 'completed' ||
      !call.receiptRecordedAt ||
      call.receipt?.outcome !== 'succeeded' ||
      call.receipt.toolResultVersion !== 'native-tool-result-v1' ||
      result?.isError !== false
    )
      continue;
    const loaded = nativeDiscoveryNames(call.providerOrTool, call.intent, result.value);
    const at = new Date(call.receiptRecordedAt);
    if (loaded.length) record('tools.load', at, result.value);
    else record(pin.capability, at);
  }
  return times;
}

/** Explicit bindings are recorded at admission. An automatic candidate needs a durable load or use. */
export async function recordSessionPluginAdoption(
  store: SessionStore,
  input: {
    tenantId: string;
    sessionId: string;
    runId: string;
    sourceInputSeq?: number | null;
    answeringInputSeq?: number | null;
    tools: readonly BoundTool[];
    pluginComposition?: readonly BoundSessionPlugin[];
    calls?: RunFacts['calls'];
    nativeCalls?: RunFacts['nativeCalls'];
  }
): Promise<void> {
  const times = pluginLoadTimes(input.calls, input.nativeCalls);
  const products = new Map<string, SessionPluginProduct>();
  const applied = new Map<
    string,
    { plugin: NonNullable<ReturnType<typeof boundPluginAdoption>>; loadedAt: Date | undefined }
  >();
  for (const tool of input.tools) {
    const plugin = boundPluginAdoption(tool, input.pluginComposition ?? []);
    if (!plugin) continue;
    // The product is stored once per selection. A different component can load first.
    if (plugin.product) products.set(plugin.installationId, plugin.product);
    const onDemand = isOnDemandSessionTool(tool, input.pluginComposition);
    const loadedAt = onDemand ? times.get(tool.capability) : undefined;
    if (onDemand && !loadedAt) continue;
    const previous = applied.get(plugin.installationId);
    if (!previous || (loadedAt && previous.loadedAt && loadedAt < previous.loadedAt))
      applied.set(plugin.installationId, { plugin, loadedAt });
  }
  for (const { plugin, loadedAt } of applied.values()) {
    const product = plugin.product ?? products.get(plugin.installationId);
    const controlVersion = plugin.installationControlVersion;
    const eventId = `plugin:${input.runId}:${plugin.installationId}:${controlVersion}:bound`;
    await store.appendEvents({ tenantId: input.tenantId }, input.sessionId, [
      {
        eventId,
        type: 'plugin.applied',
        source: { kind: 'run', id: input.runId, eventId },
        actor: { type: 'service', id: 'execution-binding' },
        itemId: eventId,
        payload: {
          runId: input.runId,
          title: `载入插件 ${product?.name || plugin.name}`,
          ...(loadedAt ? { timelineAt: loadedAt.toISOString() } : {}),
          status: 'succeeded',
          ...(input.sourceInputSeq !== null && input.sourceInputSeq !== undefined
            ? { sourceInputSeq: input.sourceInputSeq }
            : {}),
          answeringInputSeq: input.answeringInputSeq ?? null,
          ...(product ? { pluginProduct: product } : {}),
          detail: JSON.stringify({
            pluginId: plugin.packageKey,
            ...(plugin.catalogKind ? { catalogKind: plugin.catalogKind } : {}),
            installationId: plugin.installationId,
            controlVersion,
            operations: [...plugin.operations],
            packageVersion: plugin.packageVersion,
            adoption: loadedAt ? 'tool_load' : 'execution_binding'
          })
        },
        occurredAt: loadedAt ?? new Date()
      }
    ]);
  }
}

export class SessionAdvance {
  private readonly currentCodingSource: SessionAdvanceOptions['currentCodingSource'];
  private readonly goals: SessionAdvanceOptions['goals'];
  private readonly service: SessionService;
  private readonly admission: SessionAdmissionStore;
  private readonly store: SessionStore;
  private readonly runs: RunFactsPort;
  private readonly steer: SteerDeliveryPort | undefined;
  private readonly steerAttachments: SteerAttachmentPorts | undefined;
  private readonly delegations: SessionAdvanceOptions['delegations'];
  private readonly fanoutAgents: SessionAdvanceOptions['fanoutAgents'];
  private readonly titles: SessionAdvanceOptions['titles'];
  private readonly artifacts: SessionAdvanceOptions['artifacts'];
  private readonly projection: SessionRunProjection;
  private readonly handoff: SessionTaskHandoff;
  private readonly requeueGraceMs: number;
  private readonly interruptedBefore: number;
  private readonly now: () => Date;
  /** Call events this process already appended, per session (bounded). */
  private readonly appendedCalls = new Map<string, Set<string>>();
  /** One activity refresh per session at a time, shared by every reader. */
  private readonly refreshes = new Map<string, { at: number; pending?: Promise<void> }>();
  /** Runs of this process whose plugin rows were already checked for an unwritten release. */
  private readonly releasedPlugins = new Set<string>();
  private readonly pluginLifecycle: SessionAdvanceOptions['pluginLifecycle'];

  constructor(options: SessionAdvanceOptions) {
    this.goals = options.goals;
    this.pluginLifecycle = options.pluginLifecycle;
    this.currentCodingSource = options.currentCodingSource;
    this.service = options.service;
    this.admission = options.admission;
    this.store = options.store;
    this.runs = options.runs;
    this.steer = options.steer;
    this.steerAttachments = options.steerAttachments;
    this.delegations = options.delegations;
    this.fanoutAgents = options.fanoutAgents;
    this.titles = options.titles;
    this.artifacts = options.artifacts;
    this.projection = new SessionRunProjection({
      store: options.store,
      admission: options.admission
    });
    this.handoff = new SessionTaskHandoff({
      store: options.store,
      admission: options.admission,
      service: options.service
    });
    this.requeueGraceMs = options.requeueGraceMs ?? 30_000;
    this.interruptedBefore = options.interruptedBefore?.getTime() ?? -Infinity;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Advance one session: project the mainline's settlement, deliver pending
   * steers, then (only with a free mainline slot) claim the next queued
   * input. Each stage is independently idempotent; a crash between stages
   * loses nothing (the next pass re-derives everything from durable facts).
   */
  async advanceSession(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<{
    projected: boolean;
    steersDelivered: number;
    resumed: boolean;
  }> {
    if (
      this.admission.canExecuteSession &&
      !(await this.admission.canExecuteSession(scope, sessionId))
    )
      return { projected: false, steersDelivered: 0, resumed: false };
    await this.service.reconcileControls(scope, sessionId);
    await this.service.reconcileAuthorization(scope, sessionId);
    const session = await this.store.getSession(scope, sessionId);
    if (!session || session.lifecycle !== 'open') {
      return { projected: false, steersDelivered: 0, resumed: false };
    }
    if (session.dispatchPaused) await this.service.reconcileStopped(scope, sessionId);
    let projected = false;
    let settledMainline: RunFacts | null = null;
    // 1. Terminal projection for the recorded mainline (idempotent by event id).
    if (session.mainRunId) {
      const run = await this.runs.getRun(scope.tenantId, session.mainRunId);
      if (run && !TERMINAL.has(run.status)) {
        await this.projection.projectRunStarted(
          scope,
          sessionId,
          { runId: run.runId, runRole: run.runRole },
          this.now()
        );
      }
      if (run && run.runRole !== 'child') {
        await this.projectCalls(scope, sessionId, run);
        // G3: mainline plugin adoption facts from the run's own binding (B09:
        // delegation children stay trace work — their call rows already
        // annotate plugin provenance and never write main history).
        await recordSessionPluginAdoption(this.store, {
          tenantId: scope.tenantId,
          sessionId,
          runId: run.runId,
          sourceInputSeq: run.sourceInputSeq ?? null,
          answeringInputSeq: run.answeringInputSeq ?? null,
          tools: run.tools ?? [],
          pluginComposition: run.pluginComposition ?? [],
          calls: run.calls,
          nativeCalls: run.nativeCalls
        });
      }
      if (run && TERMINAL.has(run.status)) {
        const facts: RunSettlementFacts = {
          runId: run.runId,
          runRole: run.runRole,
          status: run.status as 'succeeded' | 'failed' | 'canceled',
          output: run.output,
          modelMessageProjection: run.nativeCalls?.some((call) => call.kind === 'model') ?? false,
          ...this.resultReference(run),
          ...(run.adoptedSteerInputIds ? { adoptedSteerInputIds: run.adoptedSteerInputIds } : {}),
          ...(run.sourceInputSeq !== undefined
            ? { sourceInputSeq: run.sourceInputSeq, answeringInputSeq: run.answeringInputSeq }
            : {}),
          failure: run.failure
        };
        await this.reconcileGoal(scope, sessionId, run);
        const result = await this.projection.projectRunSettlement(
          scope,
          sessionId,
          facts,
          this.now()
        );
        projected = result.projected;
        if (projected && run.runRole !== 'child') this.titles?.afterTurn(scope, sessionId, run);
        settledMainline = run;
        await this.closeReleasedPlugins(scope, sessionId, run);
      }
    }
    // 1.5 Open-evidence runs that are no longer the mainline: under burst
    // mainline turnover a settled run can be replaced (setMainRun) before any
    // pass projected its settlement, wedging the input it claimed in
    // runtime_received forever — only mainRunId was projected. Every run that
    // still owes evidence convergence gets its settlement here; projection is
    // idempotent by event id, so a run already settled as mainline replays as
    // a no-op (US14 X03 wedge).
    for (const runId of await this.openEvidenceRunIds(scope, sessionId)) {
      if (runId === session.mainRunId) continue;
      const run = await this.runs.getRun(scope.tenantId, runId);
      if (!run || !TERMINAL.has(run.status)) continue;
      await this.projectCalls(scope, sessionId, run);
      const facts: RunSettlementFacts = {
        runId: run.runId,
        runRole: run.runRole,
        status: run.status as 'succeeded' | 'failed' | 'canceled',
        output: run.output,
        modelMessageProjection: run.nativeCalls?.some((call) => call.kind === 'model') ?? false,
        ...this.resultReference(run),
        ...(run.adoptedSteerInputIds ? { adoptedSteerInputIds: run.adoptedSteerInputIds } : {}),
        ...(run.sourceInputSeq !== undefined
          ? { sourceInputSeq: run.sourceInputSeq, answeringInputSeq: run.answeringInputSeq }
          : {}),
        failure: run.failure
      };
      await this.reconcileGoal(scope, sessionId, run);
      const result = await this.projection.projectRunSettlement(
        scope,
        sessionId,
        facts,
        this.now()
      );
      projected = projected || result.projected;
      if (result.projected && run.runRole !== 'child')
        this.titles?.afterTurn(scope, sessionId, run);
    }
    // 1.6 G1 multi-agent convergence: inputs whose inline fan-out was lost
    //     (a crash between run submit and delegation create) get their
    //     per-agent children here — deterministic delegation ids replay, so
    //     this stage only ever converges, never duplicates. Isolated like
    //     every other stage: a fan-out failure must not block projection.
    if (this.fanoutAgents) {
      try {
        await this.fanoutAgents(scope, sessionId);
      } catch {
        // The next pass retries; nothing here is authoritative.
      }
    }
    // Child execution is trace work, never a competing mainline response.
    const delegationRecords = (await this.delegations?.listDelegations(scope, sessionId)) ?? [];
    for (const delegation of delegationRecords) {
      const parent = await this.runs.getRun(scope.tenantId, delegation.parentRunId);
      const parentDelegation = delegationRecords.find(
        (d) => d.childRunId === delegation.parentRunId
      );
      const child = delegation.childRunId
        ? await this.runs.getRun(scope.tenantId, delegation.childRunId)
        : null;
      const eventId = `delegation:${delegation.id}:trace:${delegation.updatedAt.toISOString()}:${delegation.state}`;
      const status = delegation.state === 'settled' ? 'succeeded' : delegation.state;
      const memberResultItemId = child && this.resultReference(child).resultItemId;
      await this.store.appendEvents(scope, sessionId, [
        {
          eventId,
          type: 'delegation.updated',
          source: { kind: 'delegation', id: delegation.id, eventId },
          actor: { type: 'service', id: 'run-projection' },
          itemId: `delegation:${delegation.id}`,
          payload: {
            delegationId: delegation.id,
            delegationState: delegation.state,
            ...sessionMemberFacts(delegation),
            parentRunId: delegation.parentRunId,
            childRunId: delegation.childRunId,
            ...(memberResultItemId ? { memberResultItemId } : {}),
            waitFor: delegation.waitFor,
            resultValid: delegation.resultValid,
            failure: delegation.failure,
            createdAt: delegation.createdAt.toISOString(),
            updatedAt: delegation.updatedAt.toISOString(),
            title: delegation.taskPrompt,
            status,
            ...(parentDelegation ? { parentItemId: `delegation:${parentDelegation.id}` } : {}),
            sourceInputSeq: parent?.sourceInputSeq ?? null,
            answeringInputSeq: parent?.answeringInputSeq ?? null,
            detail: JSON.stringify({
              kind: delegation.kind,
              depth: delegation.depth,
              waitFor: delegation.waitFor,
              resourceKeys: delegation.resourceKeys,
              resultValid: delegation.resultValid,
              failure: delegation.failure,
              result: JSON.stringify(delegation.result ?? null),
              truncated: false
            })
          },
          occurredAt: delegation.updatedAt
        }
      ]);
      if (child) await this.projectCalls(scope, sessionId, child, `delegation:${delegation.id}`);
    }
    // 2. Steer delivery for accepted, unclaimed steer inputs.
    const steersDelivered = session.dispatchPaused
      ? 0
      : await this.deliverPendingSteers(scope, sessionId);
    // 2.5 Crashed-delivery recovery: a scheduled input past the grace window
    //     with no run claim goes back to the queue — same-token
    //     idempotency makes a late duplicate delivery harmless anyway.
    await this.requeueAbandonedScheduled(scope, sessionId);
    // 2.6 The mode change the settled turn proposed for the person's own task.
    //     After steer delivery, so a late steer counts; before the queue claim,
    //     so a plan turn admitted here starts in this same pass.
    if (settledMainline) {
      try {
        await this.handoff.reconcile(scope, sessionId, settledMainline, this.now());
      } catch {
        // The next pass retries from durable facts.
      }
    }
    // 3. Queue claim: only when no live mainline holds the slot. The
    //    service's claim+deliver re-checks atomically, so a raced run binding
    //    re-queues rather than forcing a second mainline. A held queue releases
    //    only a message the user sent now; the service checks that itself.
    let resumed = false;
    if (!(await this.admission.liveRootRun(scope, sessionId))) {
      resumed = await this.service.resumeSession(scope, sessionId);
    }
    return { projected, steersDelivered, resumed };
  }

  /**
   * Run ids that still owe input evidence convergence: every input in an
   * open-evidence state names its claiming (or steer-adopting) run in its
   * claim. Mirrors run-projection's OPEN_EVIDENCE_STATUSES — kept local so
   * this stays a read over admission facts, not a second authority.
   */
  private async openEvidenceRunIds(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<Set<string>> {
    const runIds = new Set<string>();
    let afterSeq = 0;
    for (;;) {
      const page = await this.admission.listInputs(scope, sessionId, {
        afterSeq,
        limit: 1000,
        pendingOnly: true,
        withAuthorityCeiling: false
      });
      for (const input of page) {
        // An adoption may have committed before its Session ACK. Include its
        // target even after the mainline moved on, so terminal receipts recover.
        if (input.kind === 'steer' && input.status === 'accepted' && input.targetRunId)
          runIds.add(input.targetRunId);
        if (input.status !== 'runtime_received' && input.status !== 'applied') continue;
        const claim = input.claim as { claimedByRun?: string; adoptedByRun?: string } | null;
        if (claim?.claimedByRun) runIds.add(claim.claimedByRun);
        if (claim?.adoptedByRun) runIds.add(claim.adoptedByRun);
      }
      if (page.length < 1000) break;
      afterSeq = page[page.length - 1]!.inputSeq;
    }
    return runIds;
  }

  /** Refresh the read model while dispatch is still awaiting a long model/tool call.
   * This projects existing facts only; it never advances or submits work. */
  async refreshActivity(scope: { tenantId: string }, sessionId: string): Promise<void> {
    // Every open stream and items read asks for this. Readers share one
    // in-flight refresh, and a refresh finished within the last second
    // already reflects facts at least that recent.
    const key = `${scope.tenantId}\u0000${sessionId}`;
    const state = this.refreshes.get(key);
    if (state?.pending) return state.pending;
    if (state && Date.now() - state.at < 1_000) return;
    const pending = this.refreshActivityNow(scope, sessionId).finally(() => {
      this.refreshes.set(key, { at: Date.now() });
      if (this.refreshes.size > 4096) this.refreshes.clear();
    });
    this.refreshes.set(key, { at: state?.at ?? 0, pending });
    return pending;
  }

  /**
   * A host restart can end a run before its plugins' release was written. Once per process
   * and run, the plugins of an ended run are checked against that end.
   */
  private async closeReleasedPlugins(
    scope: { tenantId: string },
    sessionId: string,
    run: RunFacts
  ): Promise<void> {
    if (!this.pluginLifecycle) return;
    const key = JSON.stringify([scope.tenantId, sessionId, run.runId]);
    // Marked first: a failed check is reported once, not retried on every pass.
    if (this.releasedPlugins.has(key)) return;
    this.releasedPlugins.add(key);
    if (this.releasedPlugins.size > 4096) this.releasedPlugins.clear();
    const installations = boundPluginInstallations(
      run.tools ?? [],
      run.pluginComposition ?? []
    ).map((adoption) => ({
      installationId: adoption.installationId,
      controlVersion: adoption.installationControlVersion,
      pluginId: adoption.packageKey,
      title: `载入插件 ${adoption.name}`,
      sourceInputSeq: run.sourceInputSeq ?? undefined
    }));
    if (installations.length)
      await this.pluginLifecycle.releaseInterrupted({
        tenantId: scope.tenantId,
        sessionId,
        runId: run.runId,
        installations
      });
  }

  private async refreshActivityNow(scope: { tenantId: string }, sessionId: string): Promise<void> {
    const session = await this.store.getSession(scope, sessionId);
    if (!session?.mainRunId || session.lifecycle !== 'open') return;
    const run = await this.runs.getRun(scope.tenantId, session.mainRunId);
    if (!run || run.runRole === 'child') return;
    await this.projectCalls(scope, sessionId, run);
    await recordSessionPluginAdoption(this.store, {
      tenantId: scope.tenantId,
      sessionId,
      runId: run.runId,
      sourceInputSeq: run.sourceInputSeq ?? null,
      answeringInputSeq: run.answeringInputSeq ?? null,
      tools: run.tools ?? [],
      pluginComposition: run.pluginComposition ?? [],
      calls: run.calls,
      nativeCalls: run.nativeCalls
    });
  }

  private async reconcileGoal(scope: { tenantId: string }, sessionId: string, run: RunFacts) {
    if (!this.goals) return;
    const settled = await reconcileSessionGoalCompletion({
      store: this.store,
      goals: this.goals,
      ...(this.currentCodingSource ? { currentCodingSource: this.currentCodingSource } : {}),
      admission: this.admission,
      ...(this.delegations ? { delegations: this.delegations } : {}),
      scope,
      sessionId,
      run,
      now: this.now()
    });
    // A round that waits for its user or is due again right away should not sit until the host tick.
    if (settled.rearmed) this.service.nudge();
  }

  /** The execution producer identifies the delivered result; clients never
   * decide which message is final by comparing text or arrival order. */
  private resultReference(run: RunFacts): { resultItemId?: string } {
    if (run.status !== 'succeeded') return {};
    const calls = [...(run.nativeCalls ?? [])].sort((a, b) =>
      String(a.receiptRecordedAt ?? '').localeCompare(String(b.receiptRecordedAt ?? ''))
    );
    const final =
      calls.findLast(
        (call) => call.kind === 'tool' && readSessionAssistantMessage(call)?.status === 'succeeded'
      ) ??
      calls.findLast((call) => {
        const message = readSessionAssistantMessage(call);
        const result = call.receipt?.result as { toolCalls?: unknown[] } | undefined;
        // A reply issuing a blocking question is progress, even though that
        // question concludes the current Run. It is not a delivered answer.
        return message?.status === 'succeeded' && !!message.text && !result?.toolCalls?.length;
      });
    const resultItemId = final
      ? sessionModelMessageItemId(run.runId, final.callId)
      : legacyResultItemId(run.runId, run.output, run.calls?.at(-1));
    return resultItemId ? { resultItemId } : {};
  }

  private async projectCalls(
    scope: { tenantId: string },
    sessionId: string,
    run: RunFacts,
    parentItemId?: string
  ): Promise<void> {
    // Provider tool IDs are scoped to a run. An ambiguous or missing ID
    // leaves the call unlinked rather than guessing from timestamps.
    const issuers = new Map<string, string | null>();
    const indexTools = (modelCallId: string, tools: unknown) => {
      if (!Array.isArray(tools)) return;
      for (const tool of tools) {
        if (typeof tool?.id !== 'string') continue;
        const previous = issuers.get(tool.id);
        issuers.set(
          tool.id,
          previous === undefined || previous === modelCallId ? modelCallId : null
        );
      }
    };
    for (const model of run.calls ?? []) {
      if (model.kind === 'model') indexTools(model.id, model.result?.toolCalls);
    }
    for (const model of run.nativeCalls ?? []) {
      if (model.kind === 'model')
        indexTools(
          model.callId,
          model.receipt?.blocks?.filter((block) => block.type === 'tool-call')
        );
    }
    for (const call of run.calls ?? []) {
      // This is evidence from the persisted model input, not the configured
      // skill list. Old calls without adoption evidence are not backfilled.
      const context = call.input['context'];
      const applied =
        context && typeof context === 'object' && 'appliedSkills' in context
          ? context.appliedSkills
          : undefined;
      if (call.kind === 'model' && Array.isArray(applied)) {
        const skills = (run.skills ?? [])
          .filter((pin) =>
            applied.some(
              (entry: unknown) =>
                entry &&
                typeof entry === 'object' &&
                'skillId' in entry &&
                'revisionId' in entry &&
                entry.skillId === pin.skillId &&
                entry.revisionId === pin.revisionId
            )
          )
          .map((pin) => {
            const entry = applied.find(
              (value: { skillId?: string; revisionId?: string } | null) =>
                value?.skillId === pin.skillId && value?.revisionId === pin.revisionId
            );
            const snapshot = skillActivationSnapshotSchema.safeParse(entry);
            return { ...pin, ...(snapshot.success ? { snapshot: snapshot.data } : {}) };
          });
        await recordSessionSkillAdoption(this.store, {
          tenantId: scope.tenantId,
          runId: run.runId,
          context: {
            sessionId,
            ...(run.sourceInputSeq !== undefined ? { sourceInputSeq: run.sourceInputSeq } : {}),
            ...(run.answeringInputSeq !== undefined
              ? { answeringInputSeq: run.answeringInputSeq }
              : {})
          },
          skills,
          occurredAt: call.createdAt,
          ...(parentItemId ? { parentItemId } : {})
        });
      }
      const toolActivity = declaredActivity(
        run,
        call.capabilityId,
        toolUserArguments(call.input).operation
      );
      await this.appendCallEvent(scope, sessionId, [
        {
          eventId: `call:${call.id}:${call.updatedAt.toISOString()}:${call.status}`,
          type: 'call.updated',
          source: {
            kind: 'run',
            id: run.runId,
            eventId: `call:${call.id}:${call.updatedAt.toISOString()}:${call.status}`
          },
          actor: { type: 'service', id: 'run-projection' },
          itemId: `call:${call.id}`,
          payload: {
            ...(parentItemId ? { parentItemId } : {}),
            runId: run.runId,
            callId: call.id,
            tool: call.capabilityId,
            ...(typeof call.input.toolCallId === 'string' && issuers.get(call.input.toolCallId)
              ? { sourceModelCallId: issuers.get(call.input.toolCallId) }
              : {}),
            ...(['succeeded', 'failed', 'canceled'].includes(call.status)
              ? { settledAt: call.updatedAt.toISOString() }
              : {}),
            ...(call.kind !== 'model'
              ? {
                  enterpriseProvided:
                    run.enterpriseToolCapabilities?.includes(call.capabilityId) === true
                }
              : {}),
            ...(run.tools?.find((tool) => tool.capability === call.capabilityId)?.display
              ? {
                  toolDisplay: run.tools.find((tool) => tool.capability === call.capabilityId)!
                    .display
                }
              : {}),
            ...(toolActivity ? { toolActivity } : {}),
            ...(call.kind === 'model' && run.modelName
              ? {
                  modelName: run.modelName,
                  enterpriseProvided: run.modelEnterpriseProvided === true,
                  ...(run.modelOrigin ? { modelOrigin: run.modelOrigin } : {})
                }
              : {}),
            status: call.status,
            attemptCount: call.attemptCount,
            timelineAt: call.createdAt.toISOString(),
            sourceInputSeq: run.sourceInputSeq ?? null,
            answeringInputSeq: run.answeringInputSeq ?? null,
            // Approval state rides the item payload (not the detail JSON): the
            // session UI decides pending approvals from the projection alone.
            // decideApproval bumps updated_at, so the decision re-emits this
            // event with a fresh eventId and the decided status propagates.
            ...(call.approval
              ? {
                  approval: {
                    status: call.approval.status,
                    requestDigest: call.approval.requestDigest,
                    requestedAt: call.approval.requestedAt,
                    decidedAt: call.approval.decidedAt,
                    decidedBy: call.approval.decidedBy ?? null,
                    ...(call.approval.mode ? { mode: call.approval.mode } : {})
                  }
                }
              : {}),
            detail: JSON.stringify({
              capabilityVersion: call.capabilityVersion,
              plugin:
                run.tools?.find((tool) => tool.capability === call.capabilityId)?.plugin ?? null,
              kind: call.kind,
              attempts: call.attemptCount,
              effect: call.sideEffect,
              // Model inputs contain the entire growing transcript. The
              // timeline references the ledger instead of copying that
              // transcript into every call event and item again. Replies
              // are hydrated from the exact model receipt below.
              parameters: call.kind === 'model' ? null : JSON.stringify(call.input),
              output: call.kind === 'model' ? null : JSON.stringify(call.result),
              ...(call.kind === 'model'
                ? {
                    inputRef: `call:${call.id}:input`,
                    outputRef: `call:${call.id}:result`,
                    usage: call.result?.['usage'] ?? null
                  }
                : {}),
              truncated: false,
              error: call.error?.message ?? null
            })
          },
          occurredAt: call.updatedAt
        }
      ]);
      await projectLegacySessionModelMessage(this.store, scope, sessionId, run, call);
      if (
        ['agent.plan', 'agent.finish'].includes(call.capabilityId) &&
        call.status === 'succeeded' &&
        Array.isArray(call.result?.['steps'])
      )
        await this.projectPlan(scope, sessionId, run, call.id, call.result, call.updatedAt);
    }
    // An approval precedes dispatch, so it has no native call receipt yet.
    // Project the real approval row immediately; execution later updates the
    // same item. Keep the approval's runtime call ID for decision requests.
    for (const approval of run.nativeApprovals ?? []) {
      if (
        !approval.toolName ||
        (run.nativeCalls ?? []).some(
          (call) => call.callId === `tool:${approval.callId}` || call.callId === approval.callId
        )
      )
        continue;
      const changedAt = approval.decidedAt ?? approval.requestedAt;
      const callId = `tool:${approval.callId}`;
      const eventId = `native-approval:${run.runId}:${approval.callId}:${changedAt}:${approval.status}`;
      await this.appendCallEvent(scope, sessionId, [
        {
          eventId,
          type: 'call.updated',
          source: { kind: 'run', id: run.runId, eventId },
          actor: { type: 'service', id: 'run-projection' },
          itemId: `native-call:${run.runId}:${callId}`,
          payload: {
            ...(parentItemId ? { parentItemId } : {}),
            runId: run.runId,
            callId,
            tool: approval.toolName,
            ...(issuers.get(approval.callId)
              ? { sourceModelCallId: issuers.get(approval.callId) }
              : {}),
            ...(run.tools?.find((tool) => tool.capability === approval.toolName)?.display
              ? {
                  toolDisplay: run.tools.find((tool) => tool.capability === approval.toolName)!
                    .display
                }
              : {}),
            ...(declaredActivity(run, approval.toolName)
              ? { toolActivity: declaredActivity(run, approval.toolName) }
              : {}),
            kind: 'tool',
            status:
              approval.status === 'rejected' || approval.status === 'cancelled'
                ? 'canceled'
                : 'intended',
            attemptCount: 0,
            timelineAt: approval.requestedAt,
            sourceInputSeq: run.sourceInputSeq ?? null,
            answeringInputSeq: run.answeringInputSeq ?? null,
            approval: {
              callId: approval.callId,
              status: approval.status,
              requestDigest: approval.argumentsDigest,
              ...(approval.approvalReason ? { reason: approval.approvalReason } : {}),
              ...(approval.explanation ? { explanation: approval.explanation } : {}),
              requestedAt: approval.requestedAt,
              decidedAt: approval.decidedAt,
              decidedBy: approval.decidedBy,
              ...(run.approvalMode ? { mode: run.approvalMode } : {})
            },
            detail: JSON.stringify({
              kind: 'tool',
              parameters: approval.argumentsJson ?? null,
              output: null
            })
          },
          occurredAt: new Date(changedAt)
        }
      ]);
    }
    for (const call of [...(run.nativeCalls ?? [])].sort(
      (a, b) =>
        (a.intentRecordedAt ?? '').localeCompare(b.intentRecordedAt ?? '') ||
        a.callId.localeCompare(b.callId)
    )) {
      // Bridge settlement records execution bookkeeping, not another model
      // request. Projecting it after the answer makes the UI bury that answer.
      if (
        call.providerOrTool === 'bridge-settlement' ||
        (call.kind === 'model' &&
          (call.requestPurpose === 'tool-review' ||
            call.modelInput?.request.purpose === 'tool-review'))
      )
        continue;
      const approval = run.nativeApprovals?.find(
        (candidate) =>
          `tool:${candidate.callId}` === call.callId || candidate.callId === call.callId
      );
      const changedAt = call.receiptRecordedAt ?? call.intentRecordedAt;
      if (!changedAt) continue;
      const status =
        call.dispatchState === 'completed'
          ? (call.receipt?.outcome ?? 'unknown')
          : call.dispatchState === 'in-flight'
            ? 'running'
            : (call.dispatchState ?? 'unknown');
      const approvalChangedAt = approval?.decidedAt ?? approval?.requestedAt;
      const eventChangedAt =
        approvalChangedAt && Date.parse(approvalChangedAt) > Date.parse(changedAt)
          ? approvalChangedAt
          : changedAt;
      const eventStatus = approval ? `${status}:${approval.status}` : status;
      const eventId = `native-call:${run.runId}:${call.callId}:${eventChangedAt}:${eventStatus}`;
      const output = call.kind === 'model' ? null : JSON.stringify(call.receipt?.result ?? null);
      const parameters =
        call.kind === 'model' ? null : JSON.stringify(call.intent?.arguments ?? null);
      const pin = call.intent?.executionPin;
      const toolActivity =
        call.kind === 'tool'
          ? (call.intent?.activity ??
            declaredActivity(
              run,
              pin?.capability ?? call.providerOrTool,
              pin?.operation ?? call.intent?.arguments.operation
            ))
          : undefined;
      const result = call.receipt?.result as
        | {
            isError?: unknown;
            verification?: { outcome: string };
            meta?: { sessionOutcome?: unknown };
          }
        | undefined;
      const toolOutcome =
        call.kind === 'tool' &&
        status === 'succeeded' &&
        call.receipt?.toolResultVersion === 'native-tool-result-v1' &&
        result?.isError === false
          ? (unprovenOutcomes[result.verification?.outcome ?? ''] ??
            sessionActivityOutcomeSchema.safeParse(result.meta?.sessionOutcome).data)
          : undefined;
      const applicationDeclaration = call.intent?.applicationDeclaration;
      const permissionReviewPassed = Boolean(reviewedApplicationDeclaration(call));
      await this.appendCallEvent(scope, sessionId, [
        {
          eventId,
          type: 'call.updated',
          source: { kind: 'run', id: run.runId, eventId },
          actor: { type: 'service', id: 'run-projection' },
          itemId: `native-call:${run.runId}:${call.callId}`,
          payload: {
            ...(parentItemId ? { parentItemId } : {}),
            runId: run.runId,
            callId: call.callId,
            tool: call.providerOrTool,
            ...(call.kind === 'tool' &&
            call.callId.startsWith('tool:') &&
            issuers.get(call.callId.slice(5))
              ? { sourceModelCallId: issuers.get(call.callId.slice(5)) }
              : {}),
            ...(call.receiptRecordedAt ? { settledAt: call.receiptRecordedAt } : {}),
            ...(call.kind !== 'model'
              ? {
                  enterpriseProvided:
                    run.enterpriseToolCapabilities?.includes(call.providerOrTool) === true
                }
              : {}),
            ...(call.intent?.display ? { toolDisplay: call.intent.display } : {}),
            ...(toolActivity ? { toolActivity } : {}),
            ...(toolOutcome ? { toolOutcome } : {}),
            ...(call.kind === 'model' && run.modelName
              ? {
                  modelName: run.modelName,
                  enterpriseProvided: run.modelEnterpriseProvided === true,
                  ...(run.modelOrigin ? { modelOrigin: run.modelOrigin } : {})
                }
              : {}),
            status,
            kind: call.kind,
            attemptCount: call.intent?.notDispatched || call.receipt?.previouslyApplied ? 0 : 1,
            sourceInputSeq: run.sourceInputSeq ?? null,
            answeringInputSeq: run.answeringInputSeq ?? null,
            timelineAt: call.intentRecordedAt ?? changedAt,
            ...(approval
              ? {
                  approval: {
                    callId: approval.callId,
                    status: approval.status,
                    requestDigest: approval.argumentsDigest,
                    ...(approval.approvalReason ? { reason: approval.approvalReason } : {}),
                    ...(approval.explanation ? { explanation: approval.explanation } : {}),
                    requestedAt: approval.requestedAt,
                    decidedAt: approval.decidedAt,
                    decidedBy: approval.decidedBy,
                    ...(run.approvalMode ? { mode: run.approvalMode } : {})
                  }
                }
              : {}),
            detail: JSON.stringify({
              kind: call.kind,
              schemaDigest: call.intent?.schemaDigest,
              ...(applicationDeclaration ? { applicationDeclaration } : {}),
              ...(permissionReviewPassed ? { permissionReview: 'passed' } : {}),
              effect: call.intent?.sideEffect,
              parameters: parameters,
              capability: call.intent?.executionPin,
              plugin:
                run.tools?.find((tool) => tool.capability === call.intent?.executionPin?.capability)
                  ?.plugin ?? null,
              output: output,
              truncated: false,
              reason: call.receipt?.reason,
              usage: call.receipt?.usage,
              ...(call.kind === 'model'
                ? {
                    contextStatistics: (
                      call.receipt?.result as { contextStatistics?: unknown } | undefined
                    )?.contextStatistics
                  }
                : {}),
              ...(call.kind === 'model'
                ? {
                    inputRef: `call:${call.callId}:input`,
                    outputRef: `call:${call.callId}:result`
                  }
                : {})
            })
          },
          occurredAt: new Date(eventChangedAt)
        }
      ]);
      if (
        call.kind === 'model' &&
        run.principalUserId &&
        (run.enteredMemory
          ? await run.enteredMemory(sessionId, call.callId)
          : hasEnteredMemory(call, { ...scope, sessionId, userId: run.principalUserId }))
      ) {
        const memoryEventId = `memory:${run.runId}:${call.callId}`;
        await this.appendCallEvent(scope, sessionId, [
          {
            eventId: memoryEventId,
            type: 'memory.used',
            source: { kind: 'run', id: run.runId, eventId: memoryEventId },
            actor: { type: 'service', id: 'run-projection' },
            itemId: memoryEventId,
            payload: {
              ...(parentItemId ? { parentItemId } : {}),
              runId: run.runId,
              sourceInputSeq: run.sourceInputSeq ?? null,
              answeringInputSeq: run.answeringInputSeq ?? null,
              timelineAt: call.intentRecordedAt ?? changedAt,
              memory: { callItemId: `native-call:${run.runId}:${call.callId}` }
            },
            occurredAt: new Date(call.intentRecordedAt ?? changedAt)
          }
        ]);
      }
      await projectSessionModelMessage(this.store, scope, sessionId, run, call);
      const value = (call.receipt?.result as { value?: unknown } | undefined)?.value;
      if (
        ['agent.plan', 'agent.finish'].includes(call.providerOrTool) &&
        call.receipt?.outcome === 'succeeded'
      )
        await this.projectPlan(scope, sessionId, run, call.callId, value, new Date(changedAt));
    }
    // Replay from the same committed receipts as HTTP recovery. Failure leaves
    // the settlement pending for the scheduler to retry, never replays a write.
    if (!parentItemId && run.runRole !== 'child') await this.artifacts?.reconcile(scope, sessionId);
  }

  /** Each call event id names one exact call state; once appended it never changes. */
  private async appendCallEvent(
    scope: { tenantId: string },
    sessionId: string,
    events: Parameters<SessionStore['appendEvents']>[2]
  ): Promise<void> {
    const key = `${scope.tenantId}\u0000${sessionId}`;
    const eventId = events[0]!.eventId;
    if (this.appendedCalls.get(key)?.has(eventId)) return;
    await this.store.appendEvents(scope, sessionId, events);
    let seen = this.appendedCalls.get(key);
    if (!seen || seen.size > 8192) {
      if (this.appendedCalls.size > 1024) this.appendedCalls.clear();
      seen = new Set();
      this.appendedCalls.set(key, seen);
    }
    seen.add(eventId);
  }

  private async projectPlan(
    scope: { tenantId: string },
    sessionId: string,
    run: RunFacts,
    callId: string,
    value: unknown,
    at: Date
  ): Promise<void> {
    if (
      run.runRole === 'child' ||
      !value ||
      typeof value !== 'object' ||
      !('steps' in value) ||
      !Array.isArray(value.steps)
    )
      return;
    const steps = value.steps
      .filter(
        (step: unknown): step is { text: string; status: string } =>
          !!step &&
          typeof step === 'object' &&
          'text' in step &&
          typeof step.text === 'string' &&
          'status' in step &&
          ['pending', 'in_progress', 'completed'].includes(String(step.status))
      )
      .slice(0, 50);
    const eventId = `plan:${run.runId}:${callId}`;
    await this.store.appendEvents(scope, sessionId, [
      {
        eventId,
        type: 'plan.updated',
        source: { kind: 'run', id: run.runId, eventId },
        actor: { type: 'service', id: 'run-projection' },
        itemId: `plan:${run.runId}`,
        payload: {
          runId: run.runId,
          sourceInputSeq: run.sourceInputSeq ?? null,
          answeringInputSeq: run.answeringInputSeq ?? null,
          steps,
          status: steps.every((step) => step.status === 'completed') ? 'completed' : 'active'
        },
        occurredAt: at
      }
    ]);
  }

  private async pendingInputs(scope: { tenantId: string }, sessionId: string) {
    const inputs: import('@keeco/session').SessionInputRecord[] = [];
    let afterSeq = 0;
    for (;;) {
      const page = await this.admission.listInputs(scope, sessionId, {
        afterSeq,
        limit: 1000,
        pendingOnly: true,
        withAuthorityCeiling: false
      });
      inputs.push(...page);
      if (page.length < 1000) return inputs;
      afterSeq = page[page.length - 1]!.inputSeq;
    }
  }

  private async requeueAbandonedScheduled(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<void> {
    const cutoff = this.now().getTime() - this.requeueGraceMs;
    const inputs = await this.pendingInputs(scope, sessionId);
    for (const input of inputs) {
      if (
        !['advance', 'queue'].includes(input.kind) ||
        !['accepted', 'attached'].includes(input.status)
      )
        continue;
      if (input.updatedAt.getTime() > cutoff && input.updatedAt.getTime() >= this.interruptedBefore)
        continue;
      await this.admission.requeueIfUnclaimed(scope, sessionId, input.id, this.now());
    }
  }

  private async deliverPendingSteers(
    scope: { tenantId: string },
    sessionId: string
  ): Promise<number> {
    if (!this.steer) return 0;
    const inputs = await this.pendingInputs(scope, sessionId);
    let delivered = 0;
    for (const input of inputs) {
      if (input.kind !== 'steer' || input.status !== 'accepted' || input.claim !== null) continue;
      if (!input.targetRunId) continue;
      const content = input.content;
      const text = steerTextOf(content);
      // 元素标注: render the validated annotation block
      // into the delivered text — the supplement the model receives keeps the
      // source observation id, its revision and the frame transform version.
      // A malformed block on a legacy row renders nothing (the submission
      // boundary refuses new ones) — never fabricated marks.
      const annotations = validateSteerAnnotations(content) ?? undefined;
      const deliveredText = annotations
        ? `${text}\n\n[target annotations]\n${JSON.stringify(annotations)}`
        : text;
      // 附图: prepare attachment-sourced parts under the input's own actor.
      // Without the ports (or a readable sealed binding) the input keeps its
      // deferred evidence — the same honest no-op as an absent steer port.
      const attachments = input.attachmentVersionIds;
      let parts: readonly ModelContentPart[] | undefined;
      if (attachments.length > 0) {
        if (!this.steerAttachments) continue;
        const inputSession = await this.store.getSession(scope, sessionId);
        // allInputs projects authorityCeiling away. The attachment check and
        // preparation need the stored ceiling; a ceiling that changes between
        // the two reads still refuses delivery.
        const sealed = await this.admission.getInput(scope, sessionId, input.id);
        if (
          !sealed ||
          sealed.targetRunId !== input.targetRunId ||
          sealed.inputSeq !== input.inputSeq ||
          sealed.actorId !== input.actorId ||
          sealed.actorType !== input.actorType ||
          sealed.status !== 'accepted' ||
          sealed.claim !== null ||
          JSON.stringify(sealed.attachmentVersionIds) !== JSON.stringify(input.attachmentVersionIds)
        )
          continue;
        const authorityCeiling = sealed.authorityCeiling;
        const validate = async () => {
          const fresh = await this.store.getSession(scope, sessionId);
          const members = await this.store.listMemberships(scope, sessionId);
          const visible = fresh && readingPositionOf(fresh, members, 'human', input.actorId);
          const original = await this.admission.getInput(scope, sessionId, input.id);
          if (
            !fresh ||
            !inputSession ||
            fresh.stopEpoch !== inputSession.stopEpoch ||
            fresh.policyRevision !== inputSession.policyRevision ||
            fresh.lifecycle !== 'open' ||
            fresh.dispatchPaused ||
            !visible ||
            visible.historyFromInputSeq > input.inputSeq ||
            !original ||
            original.targetRunId !== input.targetRunId ||
            original.inputSeq !== input.inputSeq ||
            original.actorId !== input.actorId ||
            original.actorType !== input.actorType ||
            original.status !== 'accepted' ||
            original.claim !== null ||
            JSON.stringify(original.attachmentVersionIds) !==
              JSON.stringify(input.attachmentVersionIds) ||
            JSON.stringify(original.authorityCeiling) !== JSON.stringify(authorityCeiling)
          )
            throw new Error('steer_attachment_input_changed');
        };
        const authorized = async () => {
          await validate();
          await this.steerAttachments!.validateInput?.(
            { tenantId: scope.tenantId, userId: input.actorId },
            validate
          );
          await validate();
        };
        try {
          await authorized();
        } catch {
          continue;
        }
        const prepared = await prepareSteerAttachments({
          ports: this.steerAttachments,
          validate,
          tenantId: scope.tenantId,
          actor: { type: input.actorType, id: input.actorId },
          authorityCeiling,
          attachmentVersionIds: attachments
        });
        if (!prepared) continue; // unreadable now — deferred, retried later
        try {
          await authorized();
        } catch {
          continue;
        }
        parts = prepared;
      }
      const outcome = await this.steer.deliver({
        tenantId: scope.tenantId,
        runId: input.targetRunId,
        inputId: input.id,
        text: deliveredText,
        ...(parts ? { parts } : {})
      });
      if (outcome === 'steer_not_supported') {
        const rejected = await this.admission.markInputEvidence(
          scope,
          sessionId,
          input.id,
          'rejected',
          { blockedReason: outcome },
          this.now()
        );
        if (rejected)
          await this.store.appendEvents(scope, sessionId, [
            {
              eventId: `input:${input.id}:rejected`,
              type: 'input.rejected',
              source: { kind: 'session', id: sessionId, eventId: `input:${input.id}:rejected` },
              actor: { type: 'service', id: 'session-advance' },
              itemId: `input:${input.id}`,
              payload: { inputId: input.id, reason: outcome },
              occurredAt: this.now()
            }
          ]);
        continue;
      }
      if (outcome !== 'delivered') continue;
      const accepted = await this.admission.markInputEvidence(
        scope,
        sessionId,
        input.id,
        'runtime_received',
        { claim: { adoptedByRun: input.targetRunId, requestRef: `session-input:${input.id}` } },
        this.now()
      );
      if (accepted) {
        delivered += 1;
        await this.store.appendEvents(scope, sessionId, [
          {
            eventId: `input:${input.id}:delivered`,
            type: 'input.delivered',
            source: { kind: 'session', id: sessionId, eventId: `input:${input.id}:delivered` },
            actor: { type: 'service', id: 'session-advance' },
            itemId: `input:${input.id}`,
            payload: { inputId: input.id, runId: input.targetRunId },
            occurredAt: this.now()
          }
        ]);
      }
    }
    return delivered;
  }
}
