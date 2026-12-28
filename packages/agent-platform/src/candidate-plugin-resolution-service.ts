import { AgentPlatformError } from './types.js';
import type { AgentCandidateRecord } from './lifecycle.js';
import type { WorkflowCandidateRecord } from './workflow-lifecycle.js';
import { parseWorkflowSpec } from './workflow-spec.js';
import type { AgentPlatformStore } from './store.js';
import {
  newAgentDebugPluginSeal,
  newPluginDefinition,
  newPluginDefinitionId,
  newPluginProviderRevision,
  newPluginProviderRevisionId,
  newPluginResolution,
  newPluginResolutionId,
  newWorkflowPluginResolution,
  type AgentDebugPluginSealRecord,
  type PluginDefinitionRecord,
  type PluginProviderRevisionRecord,
  type PluginResolutionRecord,
  type WorkflowPluginResolutionRecord
} from './plugin-resolution.js';
import type {
  PackageProviderSelection,
  PackageProviderSource,
  PackageProviderSourceResolver,
  PluginBinder,
  PluginBinding
} from './plugin-catalog.js';

/**
 * Candidate plugin resolution service (P12c batch 6 b-4b), ported from the
 * legacy Go `agent/service/dependency_resolution.go`
 * (DependencyResolutionService.ResolveCandidatePlugins /
 * ListCandidatePluginResolutions).
 *
 * Documented platform deviations:
 * - The legacy service re-reads the AgentAuthoringSnapshot and re-decodes the
 *   canonical spec bytes inside the transaction. This platform folds the
 *   snapshot into the candidate row itself (canonicalSpec + behaviorDigest +
 *   candidateDigest on AgentCandidateRecord), so that consistency check is an
 *   identity by construction and the spec is taken from the candidate.
 * - Materialized definitions/providers are immutable content-addressed rows.
 *   The candidate's complete resolution set is sealed in one store transaction;
 *   all package bindings are checked before that transaction commits.
 * - The legacy PluginProviderSourceValidator adapter lives in the plugin
 *   bridge (not ported, P10 projection plane). The validator port here is
 *   optional and only consulted on the package materialization path, which
 *   itself requires the (also absent) resolver + binder ports and otherwise
 *   fails bounded with 503 plugin_materialization_unavailable.
 * - Candidate cross-tenant/agent mismatch answers agent_candidate_not_found
 *   (platform convention) instead of the legacy agent_lifecycle_not_found.
 */
export interface PluginResolutionActor {
  readonly tenantId: string;
  readonly userId: string;
}

/** Legacy service.PluginProviderSelection (exactly one variant per entry). */
export interface PluginProviderSelectionInput {
  readonly bindingId: string;
  readonly providerRevisionId?: string;
  readonly package?: PackageProviderSelection;
}

export interface ResolveCandidatePluginsCommand {
  readonly agentId: string;
  readonly candidateId: string;
  readonly selections: readonly PluginProviderSelectionInput[];
}

export interface ResolveWorkflowCandidatePluginsCommand {
  readonly workflowId: string;
  readonly candidateId: string;
  readonly selections: readonly PluginProviderSelectionInput[];
}

type ResolutionSpec = {
  readonly pluginBindings: readonly {
    readonly id: string;
    readonly pluginDependencyId: string;
    readonly operations: readonly string[];
    readonly packageSource?:
      { readonly installationHandle: string; readonly componentKey: string } | undefined;
  }[];
  readonly dependencyRequirements: readonly {
    readonly id: string;
    readonly kind: string;
    readonly revisionDigest: string;
  }[];
};

type ResolutionBuilder<T> = (source: {
  dependency: ResolutionSpec['dependencyRequirements'][number];
  binding: ResolutionSpec['pluginBindings'][number];
  definition: PluginDefinitionRecord;
  provider: PluginProviderRevisionRecord;
}) => T;

/** Legacy service.PluginProviderSourceValidator (optional; see header). */
export interface PluginProviderSourceValidator {
  validateProviderSource(provider: PluginProviderRevisionRecord): Promise<void>;
}

export interface CandidatePluginResolutionServiceOptions {
  readonly packageSources?: PackageProviderSourceResolver | null;
  readonly binder?: PluginBinder | null;
  readonly sourceValidator?: PluginProviderSourceValidator | null;
  readonly now?: () => Date;
  readonly ids?: {
    definition?: () => string;
    providerRevision?: () => string;
    resolution?: () => string;
  };
}

export class CandidatePluginResolutionService {
  private readonly now: () => Date;
  private readonly packageSources: PackageProviderSourceResolver | null;
  private readonly binder: PluginBinder | null;
  private readonly sourceValidator: PluginProviderSourceValidator | null;
  private readonly ids: Required<NonNullable<CandidatePluginResolutionServiceOptions['ids']>>;

  constructor(
    private readonly store: AgentPlatformStore,
    options: CandidatePluginResolutionServiceOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.packageSources = options.packageSources ?? null;
    this.binder = options.binder ?? null;
    this.sourceValidator = options.sourceValidator ?? null;
    this.ids = {
      definition: options.ids?.definition ?? newPluginDefinitionId,
      providerRevision: options.ids?.providerRevision ?? newPluginProviderRevisionId,
      resolution: options.ids?.resolution ?? newPluginResolutionId
    };
  }

  /** Legacy normalizeProviderSelections. */
  private normalizeSelections(
    values: readonly PluginProviderSelectionInput[]
  ): Map<string, PluginProviderSelectionInput> {
    const normalized = new Map<string, PluginProviderSelectionInput>();
    for (const raw of values) {
      const bindingId = raw.bindingId.trim();
      const providerRevisionId = raw.providerRevisionId?.trim() ?? '';
      const packageSelected = raw.package != null;
      const registeredSelected = providerRevisionId !== '';
      if (bindingId === '' || packageSelected === registeredSelected)
        throw new AgentPlatformError('plugin_provider_selection_invalid', '插件提供方选择无效。');
      if (normalized.has(bindingId))
        throw new AgentPlatformError(
          'plugin_provider_selection_duplicate',
          '插件绑定包含多个提供方选择。'
        );
      if (raw.package != null) {
        const pack: PackageProviderSelection = {
          installationHandle: raw.package.installationHandle.trim(),
          projectionDigest: raw.package.projectionDigest.trim(),
          componentKey: raw.package.componentKey.trim(),
          definitionRevisionDigest: raw.package.definitionRevisionDigest.trim()
        };
        if (
          pack.installationHandle === '' ||
          pack.projectionDigest === '' ||
          pack.componentKey === '' ||
          pack.definitionRevisionDigest === ''
        )
          throw new AgentPlatformError(
            'plugin_provider_selection_invalid',
            '插件包提供方选择无效。'
          );
        normalized.set(bindingId, { bindingId, package: pack });
        continue;
      }
      normalized.set(bindingId, { bindingId, providerRevisionId });
    }
    return normalized;
  }

  /** Legacy materializePlugin. */
  private async materializePlugin(
    actor: PluginResolutionActor,
    source: PackageProviderSource
  ): Promise<{ definition: PluginDefinitionRecord; provider: PluginProviderRevisionRecord }> {
    const requestedDefinition = newPluginDefinition({
      id: this.ids.definition(),
      key: source.pluginKey,
      interfaceSchemaDigest: source.interfaceSchemaDigest,
      operations: source.operations,
      actor: actor.userId,
      now: this.now()
    });
    if (requestedDefinition.revisionDigest !== source.definitionRevisionDigest)
      throw new AgentPlatformError('plugin_definition_mismatch', '插件定义与其确切来源不匹配。');
    const { definition } = await this.store.createOrGetPluginDefinition(requestedDefinition);
    if (
      definition.revisionDigest !== source.definitionRevisionDigest ||
      definition.key !== source.pluginKey ||
      definition.interfaceSchemaDigest !== source.interfaceSchemaDigest
    )
      throw new AgentPlatformError(
        'plugin_definition_conflict',
        '插件定义与已存储的不可变内容冲突。'
      );
    const provider = newPluginProviderRevision({
      tenantId: actor.tenantId,
      id: this.ids.providerRevision(),
      definition,
      kind: source.providerKind ?? 'package',
      protocol: source.protocol,
      sourceId: source.installationHandle,
      sourceRevisionId: source.componentKey,
      sourceRevisionDigest: source.projectionDigest,
      operations: source.operations,
      policyDigest: source.policyDigest,
      mcp: source.mcp,
      revoked: false,
      actor: actor.userId,
      now: this.now()
    });
    if (this.sourceValidator) await this.sourceValidator.validateProviderSource(provider);
    const { provider: stored } = await this.store.createOrGetPluginProviderRevision(provider);
    if (
      stored.definitionRevisionDigest !== definition.revisionDigest ||
      stored.sourceId !== source.installationHandle ||
      stored.sourceRevisionId !== source.componentKey ||
      stored.sourceRevisionDigest !== source.projectionDigest ||
      stored.policyDigest !== source.policyDigest
    )
      throw new AgentPlatformError(
        'plugin_provider_conflict',
        '插件提供方与已存储的不可变内容冲突。'
      );
    return { definition, provider: stored };
  }

  /** Legacy ResolveCandidatePlugins. */
  async resolveCandidatePlugins(
    actor: PluginResolutionActor,
    command: ResolveCandidatePluginsCommand
  ): Promise<PluginResolutionRecord[]> {
    const agentId = command.agentId.trim();
    const candidateId = command.candidateId.trim();
    if (agentId === '' || candidateId === '')
      throw new AgentPlatformError(
        'plugin_resolution_candidate_required',
        '插件解析需要精确的候选版本。'
      );
    const candidate = await this.store.getCandidate(actor.tenantId, candidateId);
    if (!candidate || candidate.agentId !== agentId || candidate.tenantId !== actor.tenantId)
      throw new AgentPlatformError('agent_candidate_not_found', '未找到候选版本。');
    return this.resolveBindings(
      actor,
      candidate.canonicalSpec,
      command.selections,
      ({ dependency, binding, definition, provider }) =>
        newPluginResolution({
          id: this.ids.resolution(),
          candidate: this.candidatePin(candidate),
          dependency,
          binding,
          definition,
          provider,
          actor: actor.userId,
          now: this.now()
        }),
      (resolutions) => this.store.createOrGetPluginResolutionsBatch(resolutions)
    );
  }

  async resolveWorkflowCandidatePlugins(
    actor: PluginResolutionActor,
    command: ResolveWorkflowCandidatePluginsCommand
  ): Promise<WorkflowPluginResolutionRecord[]> {
    const workflowId = command.workflowId.trim();
    const candidateId = command.candidateId.trim();
    if (workflowId === '' || candidateId === '')
      throw new AgentPlatformError(
        'plugin_resolution_candidate_required',
        '插件解析需要精确的候选版本。'
      );
    const candidate = await this.store.getWorkflowCandidate(actor.tenantId, candidateId);
    if (!candidate || candidate.workflowId !== workflowId || candidate.tenantId !== actor.tenantId)
      throw new AgentPlatformError('workflow_candidate_not_found', '未找到候选版本。');
    return this.resolveBindings(
      actor,
      parseWorkflowSpec(candidate.canonicalSpec),
      command.selections,
      ({ dependency, binding, definition, provider }) =>
        newWorkflowPluginResolution({
          id: this.ids.resolution(),
          candidate: this.workflowCandidatePin(candidate),
          dependency,
          binding,
          definition,
          provider,
          actor: actor.userId,
          now: this.now()
        }),
      (resolutions) => this.store.createOrGetWorkflowPluginResolutionsBatch(resolutions)
    );
  }

  /**
   * Debug-snapshot capability sealing (agent-development plan T2): the SAME
   * selection normalization, package materialization and binder attestation
   * as candidate resolution, but the output is sealed into the caller's
   * snapshot instead of candidate-keyed resolution rows. There is no
   * candidate to pin, so the snapshot identity stands in: the caller supplies
   * the already-minted snapshotId plus the digest the snapshot will pin.
   */
  async resolveSnapshotPluginSeals(
    actor: PluginResolutionActor,
    spec: ResolutionSpec,
    snapshot: { agentId: string; snapshotId: string; behaviorDigest: string },
    selections: readonly PluginProviderSelectionInput[]
  ): Promise<AgentDebugPluginSealRecord[]> {
    return this.resolveBindings(
      actor,
      spec,
      selections,
      ({ dependency, binding, definition, provider }) =>
        newAgentDebugPluginSeal({
          agentId: snapshot.agentId,
          snapshotId: snapshot.snapshotId,
          candidate: {
            tenantId: actor.tenantId,
            id: snapshot.snapshotId,
            candidateDigest: snapshot.behaviorDigest
          },
          dependency,
          binding,
          definition,
          provider
        }),
      (seals) => Promise.resolve([...seals])
    );
  }

  private async resolveBindings<
    T extends PluginResolutionRecord | WorkflowPluginResolutionRecord | AgentDebugPluginSealRecord
  >(
    actor: PluginResolutionActor,
    spec: ResolutionSpec,
    selected: readonly PluginProviderSelectionInput[],
    build: ResolutionBuilder<T>,
    persist: (resolutions: readonly T[]) => Promise<T[]>
  ): Promise<T[]> {
    const selections = this.normalizeSelections(selected);
    const pluginSources = new Map<string, PackageProviderSource>();
    for (const [bindingId, selection] of selections) {
      if (selection.package == null) continue;
      if (this.packageSources === null || this.binder === null)
        throw new AgentPlatformError(
          'plugin_materialization_unavailable',
          '插件实例化服务暂不可用。'
        );
      pluginSources.set(
        bindingId,
        await this.packageSources.resolvePackageProviderSource(
          { tenantId: actor.tenantId, userId: actor.userId },
          selection.package
        )
      );
    }

    if (selections.size !== spec.pluginBindings.length)
      throw new AgentPlatformError(
        'plugin_provider_selection_incomplete',
        '每个插件绑定必须且只能指定一个提供方修订版本。'
      );
    const dependencies = new Map(
      spec.dependencyRequirements.map((dependency) => [dependency.id, dependency] as const)
    );
    const requested: T[] = [];
    for (const binding of spec.pluginBindings) {
      const selection = selections.get(binding.id);
      if (!selection)
        throw new AgentPlatformError(
          'plugin_provider_selection_incomplete',
          '每个插件绑定必须且只能指定一个提供方修订版本。'
        );
      const dependency = dependencies.get(binding.pluginDependencyId);
      if (!dependency || dependency.kind !== 'plugin')
        throw new AgentPlatformError(
          'plugin_dependency_unresolved',
          '插件绑定未引用已关闭的插件定义。'
        );
      let definition: PluginDefinitionRecord;
      let provider: PluginProviderRevisionRecord;
      const source = pluginSources.get(binding.id);
      if (source) {
        if (source.definitionRevisionDigest !== dependency.revisionDigest)
          throw new AgentPlatformError('plugin_definition_mismatch', '插件与候选版本依赖不匹配。');
        ({ definition, provider } = await this.materializePlugin(actor, source));
      } else {
        const found = await this.store.getPluginDefinitionByDigest(dependency.revisionDigest);
        if (!found) throw new AgentPlatformError('plugin_definition_not_found', '未找到插件定义。');
        definition = found;
        const foundProvider = await this.store.getPluginProviderRevision(
          actor.tenantId,
          selection.providerRevisionId as string
        );
        if (!foundProvider)
          throw new AgentPlatformError(
            'plugin_provider_revision_not_found',
            '未找到插件提供方修订版本。'
          );
        provider = foundProvider;
      }
      const resolution = build({ dependency, binding, definition, provider });
      requested.push(resolution);
    }

    // A binder must attest the current exact installation without durable side
    // effects. A failed or withdrawn component cannot leave a readable subset.
    for (const resolution of requested) {
      const source = pluginSources.get(resolution.bindingId);
      if (!source) continue;
      await this.binder?.bindPlugin(
        { tenantId: actor.tenantId, userId: actor.userId },
        pluginBindingFromResolution(resolution, source.endpoint)
      );
    }
    return persist(requested);
  }

  /** Legacy ListCandidatePluginResolutions. */
  listCandidatePluginResolutions(
    actor: PluginResolutionActor,
    candidateId: string
  ): Promise<PluginResolutionRecord[]> {
    return this.store.listPluginResolutions(actor.tenantId, candidateId.trim());
  }

  listWorkflowCandidatePluginResolutions(
    actor: PluginResolutionActor,
    candidateId: string
  ): Promise<WorkflowPluginResolutionRecord[]> {
    return this.store.listWorkflowPluginResolutions(actor.tenantId, candidateId.trim());
  }

  private candidatePin(candidate: AgentCandidateRecord): {
    tenantId: string;
    agentId: string;
    id: string;
    candidateDigest: string;
  } {
    return {
      tenantId: candidate.tenantId,
      agentId: candidate.agentId,
      id: candidate.id,
      candidateDigest: candidate.candidateDigest
    };
  }

  private workflowCandidatePin(candidate: WorkflowCandidateRecord): {
    tenantId: string;
    workflowId: string;
    id: string;
    candidateDigest: string;
  } {
    return {
      tenantId: candidate.tenantId,
      workflowId: candidate.workflowId,
      id: candidate.id,
      candidateDigest: candidate.candidateDigest
    };
  }
}

/** Legacy pluginBindingFromResolution (seals attest by snapshot id + seal digest). */
export function pluginBindingFromResolution(
  resolution: PluginResolutionRecord | WorkflowPluginResolutionRecord | AgentDebugPluginSealRecord,
  endpoint: string
): PluginBinding {
  const isSeal = (value: typeof resolution): value is AgentDebugPluginSealRecord =>
    (value as AgentDebugPluginSealRecord).sealDigest !== undefined;
  return {
    subjectHandle: isSeal(resolution) ? resolution.snapshotId : resolution.id,
    subjectDigest: isSeal(resolution) ? resolution.sealDigest : resolution.resolutionDigest,
    bindingSlot: resolution.bindingId,
    installationHandle: resolution.sourceId,
    projectionDigest: resolution.sourceRevisionDigest,
    policyReceiptDigest: resolution.policyDigest,
    componentKey: resolution.sourceRevisionId,
    descriptorDigest: resolution.interfaceSchemaDigest,
    endpoint:
      resolution.mcp === null
        ? endpoint
        : resolution.mcp.transport === 'streamable-http'
          ? resolution.mcp.endpoint
          : '',
    pluginKey: resolution.pluginKey,
    providerRevisionHandle: resolution.providerRevisionId,
    providerRevisionDigest: resolution.providerRevisionDigest,
    allowedOperations: [...resolution.allowedOperations],
    protocol: resolution.providerProtocol
  };
}
