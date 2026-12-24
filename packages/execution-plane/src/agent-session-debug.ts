import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import {
  canonicalizeSpec,
  debugPluginSealDigest,
  isGraphAgentSpec,
  parseAgentSpec,
  type AgentDebugPluginSealRecord,
  type AgentPlatformStore
} from '@keeco/agent-platform';
import { compileGraphSource } from '@keeco/agent-runtime/graph';
import type {
  AgentDebugAuthority,
  BoundAgentDebug,
  BoundWorkflowTask,
  ExecutionPrincipal,
  GraphConfigurationView
} from '@keeco/agent-runtime';
import type { ModelPublicationRevisionService } from '@keeco/model-gateway';
import type { SkillPublicationService } from '@keeco/skills';
import {
  assertExecutableGraphPlan,
  graphRuntimeRequirements,
  type SandboxLaneResolver
} from './harness/workflow-runtime.js';

/** Draft plugin selections (the authoring UI's picker output, wire-shaped). */
export interface AgentSessionDebugPluginSelection {
  readonly bindingId: string;
  readonly providerRevisionId?: string;
  readonly package?: {
    readonly installationHandle: string;
    readonly projectionDigest: string;
    readonly componentKey: string;
    readonly definitionRevisionDigest: string;
  };
}

/** The reused candidate-resolution core, snapshot-sealing variant. */
export interface AgentSessionDebugPluginResolutionPort {
  resolveSnapshotPluginSeals(
    actor: { tenantId: string; userId: string },
    spec: {
      pluginBindings: readonly {
        id: string;
        pluginDependencyId: string;
        operations: readonly string[];
      }[];
      dependencyRequirements: readonly {
        id: string;
        kind: string;
        revisionDigest: string;
      }[];
    },
    snapshot: { agentId: string; snapshotId: string; behaviorDigest: string },
    selections: readonly AgentSessionDebugPluginSelection[]
  ): Promise<readonly AgentDebugPluginSealRecord[]>;
}

/**
 * T4 workflow sub-task admission port (§5.1.3 接纳时固定工作流配置). The pin
 * shape is the workflow runtime's own production admission result, so the
 * snapshot seals and the execution row can never disagree:
 * - admitLatestProduction seals the agent's bound workflow to its latest
 *   unrevoked production revision at snapshot creation;
 * - verifyPinned re-proves a sealed pin at every later resolve — the pinned
 *   revision must still exist, unrevoked, at the sealed digests. A
 *   republication never rewrites a sealed snapshot (§6.2 既有固定绑定保持固定);
 *   revocation fails closed (§5.1.5 版本固定不豁免撤销检查).
 */
export interface AgentSessionDebugWorkflowPort {
  admitLatestProduction(
    actor: { tenantId: string },
    workflowId: string
  ): Promise<BoundWorkflowTask>;
  verifyPinned(actor: { tenantId: string }, pin: BoundWorkflowTask): Promise<void>;
}

/**
 * T8: the 24h window bounds NEW admission only (a fresh session-debug
 * submission must reference a recent snapshot). An ALREADY-ADMITTED run's
 * execution lease revalidates without it — a long task must not fail
 * mid-flight just because its snapshot aged past the admission window.
 * Revocation, ownership, digest and seal checks stay immediate on both paths.
 */
export const DEBUG_SNAPSHOT_ADMISSION_WINDOW_MS = 24 * 3600_000;

/**
 * Immutable owner-only drafts. Never updates an Agent, installation, model or
 * release. Plugin bindings resolve through the SAME materialization contract
 * as candidate resolutions and are sealed into the snapshot as capability
 * evidence; every later resolve re-verifies them against the live provider
 * (version pinning never exempts revocation checking). A bound workflow seals
 * through the workflow admission port the same way: pinned at create,
 * re-proved at every resolve.
 */
export class AgentSessionDebugAuthority implements AgentDebugAuthority {
  constructor(
    private readonly options: {
      store: AgentPlatformStore;
      checkGraph?: (plan: import('@keeco/agent-runtime/graph').GraphPlan) => void;
      models: ModelPublicationRevisionService;
      skills?: SkillPublicationService;
      pluginResolutions?: AgentSessionDebugPluginResolutionPort;
      workflows?: AgentSessionDebugWorkflowPort;
      /** T5: sandbox lane facts for sandbox-pinned executionRequirements. */
      sandbox?: SandboxLaneResolver | null;
      now?: () => Date;
    }
  ) {}

  private async owned(tenantId: string, userId: string, agentId: string) {
    const agent = await this.options.store.getAgent(tenantId, agentId);
    if (!agent || agent.createdBy !== userId) throw new Error('无权调试此智能体');
    return agent;
  }

  private plan(source: unknown) {
    const spec = parseAgentSpec(source);
    if (!isGraphAgentSpec(spec)) throw new Error('调试需要当前图定义');
    if (spec.dependencyRequirements.some((d) => !['model', 'skill', 'plugin'].includes(d.kind)))
      throw new Error('此草稿包含尚未支持调试绑定的能力，无法忽略这些配置运行');
    const compiled = compileGraphSource(spec);
    if (!compiled.ok) throw new Error('智能体配置无法编译');
    assertExecutableGraphPlan(compiled.plan);
    this.options.checkGraph?.(compiled.plan);
    const requirements = graphRuntimeRequirements(spec.executionRequirements, this.options.sandbox);
    return { spec, plan: compiled.plan, requirements, digest: canonicalizeSpec(spec).digest };
  }

  /**
   * Integrity anchor over the snapshot's full authority surface: the behavior
   * digest plus every sealed capability resolution and workflow pin. A
   * snapshot whose plugin evidence or workflow pin was altered no longer
   * matches its authority digest. The workflow contribution is included only
   * when non-empty so historical snapshots' digests stay valid.
   */
  private authorityDigest(
    behaviorDigest: string,
    seals: readonly AgentDebugPluginSealRecord[],
    workflowPins: readonly BoundWorkflowTask[]
  ) {
    const contribution = seals.map((seal) => seal.sealDigest).sort((a, b) => (a < b ? -1 : 1));
    return `sha256:${createHash('sha256')
      .update(
        JSON.stringify({
          schemaVersion: 'agent-debug-authority.tlaic.io/v1',
          behaviorDigest,
          capabilityResolutions: contribution,
          ...(workflowPins.length
            ? {
                workflowBindings: workflowPins
                  .map((pin) =>
                    JSON.stringify({
                      workflowId: pin.workflowId,
                      runtimeRevisionId: pin.runtimeRevisionId,
                      runtimeRevisionDigest: pin.runtimeRevisionDigest,
                      workflowPlanDigest: pin.workflowPlanDigest
                    })
                  )
                  .sort()
              }
            : {})
        }),
        'utf8'
      )
      .digest('hex')}`;
  }

  /**
   * Re-reads the snapshot's sealed workflow pins with full shape validation —
   * a tampered or malformed row fails the authority digest or this check,
   * never a looser interpretation.
   */
  private snapshotWorkflowPins(snapshot: {
    workflowBindings: readonly Record<string, unknown>[];
  }): readonly BoundWorkflowTask[] {
    const pins: BoundWorkflowTask[] = [];
    for (const entry of snapshot.workflowBindings) {
      if (entry === null || typeof entry !== 'object') throw new Error('调试快照工作流证据不完整');
      const pin = entry as Partial<BoundWorkflowTask>;
      if (
        typeof pin.workflowId !== 'string' ||
        typeof pin.runtimeRevisionId !== 'string' ||
        typeof pin.runtimeRevisionDigest !== 'string' ||
        typeof pin.workflowPlanDigest !== 'string' ||
        !pin.workflowId ||
        !pin.runtimeRevisionId ||
        !/^sha256:[0-9a-f]{64}$/.test(pin.runtimeRevisionDigest) ||
        !/^sha256:[0-9a-f]{64}$/.test(pin.workflowPlanDigest)
      )
        throw new Error('调试快照工作流证据不完整');
      pins.push({
        workflowId: pin.workflowId,
        runtimeRevisionId: pin.runtimeRevisionId,
        runtimeRevisionDigest: pin.runtimeRevisionDigest,
        workflowPlanDigest: pin.workflowPlanDigest
      });
    }
    return pins;
  }

  async create(
    actor: { tenantId: string; userId: string },
    agentId: string,
    source: unknown,
    pluginSelections: readonly AgentSessionDebugPluginSelection[] = [],
    boundWorkflowId?: string | null
  ): Promise<BoundAgentDebug> {
    const agent = await this.owned(actor.tenantId, actor.userId, agentId);
    const draftSpec = parseAgentSpec(source);
    const workflowId = boundWorkflowId === undefined ? agent.boundWorkflowId : boundWorkflowId;
    if (isGraphAgentSpec(draftSpec)) {
      if (workflowId) draftSpec.workflowId = workflowId;
      else delete draftSpec.workflowId;
    }
    const prepared = this.plan(draftSpec);
    const snapshotId = newEntityId();
    let seals: readonly AgentDebugPluginSealRecord[] = [];
    if (prepared.spec.pluginBindings.length) {
      if (!this.options.pluginResolutions)
        throw new Error('插件能力解析服务不可用，无法调试包含插件绑定的草稿');
      seals = await this.options.pluginResolutions.resolveSnapshotPluginSeals(
        actor,
        {
          pluginBindings: prepared.spec.pluginBindings,
          dependencyRequirements: prepared.spec.dependencyRequirements
        },
        { agentId, snapshotId, behaviorDigest: prepared.digest },
        pluginSelections
      );
      if (seals.length !== prepared.spec.pluginBindings.length)
        throw new Error('插件绑定未能全部解析，无法创建调试快照');
    }
    // T4: seal the agent's bound workflow at its CURRENT latest unrevoked
    // production revision — the pin becomes the snapshot's immutable workflow
    // evidence, exactly like a plugin capability seal.
    const workflowPins: BoundWorkflowTask[] = [];
    if (workflowId) {
      if (!this.options.workflows) throw new Error('工作流执行服务不可用，无法调试此智能体');
      workflowPins.push(
        await this.options.workflows.admitLatestProduction({ tenantId: actor.tenantId }, workflowId)
      );
    }
    await this.options.store.insertAgentSnapshot({
      id: snapshotId,
      tenantId: actor.tenantId,
      agentId,
      purpose: 'debug',
      behaviorDigest: prepared.digest,
      authorityDigest: this.authorityDigest(prepared.digest, seals, workflowPins),
      workflowBindings: workflowPins.map((pin) => ({ ...pin })),
      capabilityResolutions: seals,
      viewDigest: '',
      canonicalSpec: structuredClone(prepared.spec),
      createdBy: actor.userId,
      createdAt: this.options.now?.() ?? new Date()
    });
    return { agentId, snapshotId, behaviorDigest: prepared.digest };
  }

  async resolve(
    principal: ExecutionPrincipal,
    reference: BoundAgentDebug
  ): Promise<GraphConfigurationView> {
    return this.prove(principal, reference, true);
  }

  /**
   * T8 execution-lease revalidation (已接纳任务的执行租约): identical to
   * resolve() EXCEPT that the 24h new-admission window no longer applies —
   * an admitted long-running debug task keeps executing past the window.
   * Everything with teeth stays immediate: ownership, purpose, digest
   * agreement, seal/provider/revocation and workflow-pin re-proof, so a
   * revoked authorization still kills the run at its next dispatch claim.
   */
  async revalidateForExecution(
    principal: ExecutionPrincipal,
    reference: BoundAgentDebug
  ): Promise<GraphConfigurationView> {
    return this.prove(principal, reference, false);
  }

  private async prove(
    principal: ExecutionPrincipal,
    reference: BoundAgentDebug,
    enforceAdmissionWindow: boolean
  ): Promise<GraphConfigurationView> {
    if (principal.subject.kind !== 'user') throw new Error('调试仅允许本人操作');
    await this.owned(principal.tenantId, principal.subject.id, reference.agentId);
    const snapshot = await this.options.store.getAgentSnapshot(
      principal.tenantId,
      reference.snapshotId
    );
    const age =
      (this.options.now?.() ?? new Date()).getTime() - (snapshot?.createdAt.getTime() ?? 0);
    if (
      !snapshot ||
      snapshot.purpose !== 'debug' ||
      snapshot.createdBy !== principal.subject.id ||
      snapshot.agentId !== reference.agentId ||
      snapshot.behaviorDigest !== reference.behaviorDigest ||
      age < 0 ||
      (enforceAdmissionWindow && age >= DEBUG_SNAPSHOT_ADMISSION_WINDOW_MS)
    )
      throw new Error('调试快照不存在或已过期');
    const prepared = this.plan(snapshot.canonicalSpec);
    if (prepared.digest !== reference.behaviorDigest) throw new Error('调试快照内容已改变');
    const workflowPins = this.snapshotWorkflowPins(snapshot);
    if (
      (snapshot.capabilityResolutions.length || workflowPins.length) &&
      (snapshot.capabilityResolutions.some(
        (seal) => debugPluginSealDigest(seal) !== seal.sealDigest
      ) ||
        this.authorityDigest(prepared.digest, snapshot.capabilityResolutions, workflowPins) !==
          snapshot.authorityDigest)
    )
      // The PG codec re-derives each seal digest at decode; the authority
      // re-derives it here so every store enforces content↔digest equally —
      // plugin seals and workflow pins alike.
      throw new Error('调试快照能力证据不完整');
    const actor = { tenantId: principal.tenantId, userId: principal.subject.id };
    const models = await Promise.all(
      prepared.spec.dependencyRequirements
        .filter((d) => d.kind === 'model')
        .map(async (d) => {
          const model = await this.options.models.resolve(actor, d.revisionDigest);
          return {
            dependencyId: d.id,
            modelId: model.modelId,
            revisionDigest: model.revisionDigest,
            modelCatalogId: model.catalogId,
            ...(model.routing ? { routing: model.routing } : {}),
            routeId: model.providerRouteId,
            providerId: model.providerId,
            routeProtocol: model.upstreamProtocol,
            upstreamModelId: model.upstreamModelId,
            providerBaseUrl: model.baseUrl
          };
        })
    );
    const skills = await Promise.all(
      prepared.spec.dependencyRequirements
        .filter((d) => d.kind === 'skill')
        .map(async (d) => {
          if (!this.options.skills) throw new Error('技能授权服务不可用');
          const skill = await this.options.skills.resolve(actor.tenantId, d.revisionDigest);
          return {
            dependencyId: d.id,
            revisionId: skill.revisionId,
            revisionDigest: skill.revisionDigest
          };
        })
    );
    const plugins = await Promise.all(
      prepared.spec.pluginBindings.map(async (binding) => {
        const seal = snapshot.capabilityResolutions.find((row) => row.bindingId === binding.id);
        if (!seal) throw new Error(`插件绑定 ${binding.id} 没有已封印的能力解析`);
        const dependency = prepared.spec.dependencyRequirements.find(
          (d) => d.id === binding.pluginDependencyId
        );
        if (
          !dependency ||
          dependency.kind !== 'plugin' ||
          dependency.revisionDigest !== seal.definitionRevisionDigest
        )
          throw new Error(`插件依赖 ${binding.pluginDependencyId} 与快照封印不一致`);
        // Version pinning does not exempt revocation: the sealed provider
        // revision must still exist, unrevoked, at the pinned content.
        const provider = await this.options.store.getPluginProviderRevision(
          principal.tenantId,
          seal.providerRevisionId
        );
        if (
          !provider ||
          provider.revoked ||
          provider.revisionDigest !== seal.providerRevisionDigest ||
          provider.definitionRevisionDigest !== seal.definitionRevisionDigest
        )
          throw new Error(`插件 ${seal.pluginKey} 的授权已失效或变更`);
        const narrowed = binding.operations.filter(
          (operation) => !seal.allowedOperations.includes(operation)
        );
        if (narrowed.length)
          throw new Error(`插件 ${seal.pluginKey} 操作 ${narrowed.join('/')} 超出封印授权`);
        return {
          bindingId: seal.bindingId,
          dependencyId: seal.dependencyId,
          pluginKey: seal.pluginKey,
          resolutionDigest: seal.sealDigest,
          definitionRevisionDigest: seal.definitionRevisionDigest,
          allowedOperations: [...seal.allowedOperations],
          provider: {
            definitionRevisionDigest: seal.definitionRevisionDigest,
            providerRevisionId: seal.providerRevisionId,
            providerRevisionDigest: seal.providerRevisionDigest,
            kind: seal.providerKind,
            protocol: seal.providerProtocol,
            sourceId: seal.sourceId,
            sourceRevisionId: seal.sourceRevisionId,
            sourceRevisionDigest: seal.sourceRevisionDigest,
            interfaceSchemaDigest: seal.interfaceSchemaDigest,
            policyDigest: seal.policyDigest
          }
        };
      })
    );
    // T4: the sealed workflow pin must still be provable — the pinned revision
    // exists, is unrevoked, at the sealed digests. A republication never
    // rewrites this snapshot; a revocation fails closed here. (The agent's
    // CURRENT boundWorkflowId is irrelevant: the snapshot's own pin is the
    // authority, so a later rebind or unbind never rewrites a sealed run.)
    if (workflowPins.length) {
      if (!this.options.workflows) throw new Error('工作流执行服务不可用，无法调试此智能体');
      for (const pin of workflowPins) await this.options.workflows.verifyPinned(actor, pin);
    }
    return {
      spec: prepared.spec,
      configuration: {
        models,
        skills,
        plugins,
        ...(workflowPins.length ? { workflows: workflowPins } : {})
      },
      graph: {
        plan: prepared.plan,
        artifactRevisionDigest: prepared.digest,
        runtimeRequirements: prepared.requirements
      }
    };
  }
}
