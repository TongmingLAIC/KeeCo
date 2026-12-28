import { AgentPlatformError } from './types.js';
import type { AgentPlatformStore } from './store.js';
import type { AgentCandidateRecord } from './lifecycle.js';
import { verifyNativeCandidate } from './native-build.js';
import {
  newCandidateConfigurationId,
  newCandidateConfigurationResolution,
  type CandidateConfigurationDependency,
  type CandidateConfigurationModel,
  type CandidateConfigurationPlugin,
  type CandidateConfigurationResolutionRecord
} from './candidate-configuration.js';
import { assertProviderGate, type PluginResolutionRecord } from './plugin-resolution.js';

/**
 * Candidate configuration resolution service (P12c batch 6 b-4c), ported from
 * the legacy Go `agent/service/candidate_configuration.go` (333 行).
 *
 * Documented platform deviations:
 * - the authoring-snapshot consistency re-check degenerates to an identity
 *   (the candidate row carries canonicalSpec + digests; same collapse as the
 *   plugin resolution plane, b-4b);
 * - the legacy transactor/audit (`recordAudit`,
 *   agent.candidate.configuration.resolved) has no audit facility in this
 *   profile — persistence is a single atomic createOrGet;
 * - candidate/artifact absence answers the platform 404 codes
 *   agent_candidate_not_found / artifact_revision_not_found instead of the
 *   legacy agent_lifecycle_not_found;
 * - model/dependency resolver ports are required only for dependency kinds
 *   actually declared by this candidate. The API supplies a durable model
 *   revision adapter and an exact Skill publication adapter; Agent dependencies
 *   remain unavailable until their execution semantics are implemented
 *   with candidate_configuration_resolvers_unavailable. GET /detail reads
 *   the immutable closure without resolving live dependencies again.
 */
export interface CandidateConfigurationActor {
  readonly tenantId: string;
  readonly userId: string;
}

/** Legacy service.configurationModels port (ResolveModelRevision). */
export interface ModelRevisionResolver {
  resolveModelRevision(
    actor: CandidateConfigurationActor,
    dependency: { id: string; kind: string; revisionDigest: string }
  ): Promise<CandidateConfigurationModel>;
}

/** Legacy service.configurationDependencies port (ResolveDependencyRevision). */
export interface DependencyRevisionResolver {
  resolveDependencyRevision(
    actor: CandidateConfigurationActor,
    dependency: { id: string; kind: string; revisionDigest: string }
  ): Promise<CandidateConfigurationDependency>;
}

export interface CandidateConfigurationServiceOptions {
  readonly models?: ModelRevisionResolver | null;
  readonly dependencies?: DependencyRevisionResolver | null;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

/** Legacy unresolvedDependency. */
function unresolvedDependency(id: string): never {
  throw new AgentPlatformError(
    'deployment_dependency_unresolved',
    `依赖 "${id}" 未解析到其确切修订版本。`
  );
}

/** Legacy exactPluginDependencyPin. */
function exactPluginDependencyPin(
  dependency: { id: string; kind: string; revisionDigest: string },
  plugins: readonly CandidateConfigurationPlugin[]
): CandidateConfigurationDependency | null {
  for (const plugin of plugins) {
    if (
      (plugin.dependencyId === dependency.id &&
        plugin.definitionRevisionDigest === dependency.revisionDigest) ||
      (plugin.sourceId === dependency.id &&
        plugin.sourceRevisionDigest === dependency.revisionDigest)
    )
      return {
        id: dependency.id,
        kind: dependency.kind as CandidateConfigurationDependency['kind'],
        revisionId: plugin.resolutionId,
        revisionDigest: dependency.revisionDigest
      };
  }
  return null;
}

/** Legacy candidateConfigurationPluginPin. */
function candidateConfigurationPluginPin(
  resolution: PluginResolutionRecord
): CandidateConfigurationPlugin {
  return {
    dependencyId: resolution.dependencyId,
    bindingId: resolution.bindingId,
    pluginKey: resolution.pluginKey,
    resolutionId: resolution.id,
    resolutionDigest: resolution.resolutionDigest,
    definitionRevisionDigest: resolution.definitionRevisionDigest,
    providerRevisionId: resolution.providerRevisionId,
    providerRevisionDigest: resolution.providerRevisionDigest,
    providerKind: resolution.providerKind,
    providerProtocol: resolution.providerProtocol,
    sourceId: resolution.sourceId,
    sourceRevisionId: resolution.sourceRevisionId,
    sourceRevisionDigest: resolution.sourceRevisionDigest,
    interfaceSchemaDigest: resolution.interfaceSchemaDigest,
    policyDigest: resolution.policyDigest,
    allowedOperations: [...resolution.allowedOperations],
    mcp: resolution.mcp !== null ? { ...resolution.mcp } : null
  };
}

/** Legacy candidateConfigurationPluginGateError. */
function mapPluginGateError(error: unknown): never {
  if (error instanceof AgentPlatformError) {
    if (error.code === 'plugin_provider_revoked')
      throw new AgentPlatformError('plugin_provider_revoked', '插件提供方修订版本已撤销。');
    if (error.code === 'plugin_operation_not_allowed')
      throw new AgentPlatformError(
        'plugin_permission_contracted',
        '插件提供方不再允许已解析的操作。'
      );
  }
  throw new AgentPlatformError(
    'plugin_provider_schema_drift',
    '插件提供方摘要或架构已不再与解析结果匹配。'
  );
}

export class CandidateConfigurationService {
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly models: ModelRevisionResolver | null;
  private readonly dependencies: DependencyRevisionResolver | null;

  constructor(
    private readonly store: AgentPlatformStore,
    options: CandidateConfigurationServiceOptions = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? newCandidateConfigurationId;
    this.models = options.models ?? null;
    this.dependencies = options.dependencies ?? null;
  }

  /** Legacy ResolveCandidateConfiguration. */
  async resolveCandidateConfiguration(
    actor: CandidateConfigurationActor,
    command: { agentId: string; candidateId: string }
  ): Promise<CandidateConfigurationResolutionRecord> {
    const agentId = command.agentId.trim();
    const candidateId = command.candidateId.trim();
    if (agentId === '' || candidateId === '')
      throw new AgentPlatformError(
        'candidate_configuration_target_invalid',
        '必须提供智能体和候选版本。'
      );
    const result = await this.resolveClosure(actor, agentId, candidateId);
    const { resolution: stored } =
      await this.store.createOrGetCandidateConfigurationResolution(result);
    if (stored.closureDigest !== result.closureDigest)
      throw new AgentPlatformError(
        'candidate_configuration_binding_conflict',
        '候选版本已绑定到其他已解析的配置闭包。'
      );
    return stored;
  }

  /** Legacy GetCandidateConfiguration (reads the durable row; no ports). */
  async getCandidateConfiguration(
    actor: CandidateConfigurationActor,
    agentId: string,
    candidateId: string
  ): Promise<CandidateConfigurationResolutionRecord> {
    const value = await this.store.getCandidateConfigurationResolution(
      actor.tenantId,
      candidateId.trim()
    );
    if (!value || value.agentId !== agentId.trim())
      throw new AgentPlatformError(
        'candidate_configuration_not_found',
        '未找到候选版本的配置解析结果。'
      );
    return value;
  }

  /** Legacy resolveCandidateConfigurationClosure. */
  private async resolveClosure(
    actor: CandidateConfigurationActor,
    agentId: string,
    candidateId: string
  ): Promise<CandidateConfigurationResolutionRecord> {
    const candidate = await this.store.getCandidate(actor.tenantId, candidateId);
    if (!candidate || candidate.agentId !== agentId || candidate.tenantId !== actor.tenantId)
      throw new AgentPlatformError('agent_candidate_not_found', '未找到候选版本。');
    const spec = candidate.canonicalSpec;
    const artifact = await this.store.getCandidateArtifactRevision(actor.tenantId, candidate.id);
    if (!artifact)
      throw new AgentPlatformError('artifact_revision_not_found', '未找到候选版本的产物修订版本。');

    if (artifact.sourceKind === 'native') verifyNativeCandidate(candidate, artifact);
    const pluginPins = await this.resolveConfigurationPlugins(actor, candidate);
    const pins: CandidateConfigurationDependency[] = [];
    const models: CandidateConfigurationModel[] = [];
    let artifactBound = false;
    for (const dependency of spec.dependencyRequirements) {
      switch (dependency.kind) {
        case 'model': {
          if (!this.models)
            throw new AgentPlatformError(
              'candidate_configuration_resolvers_unavailable',
              '模型修订版本解析服务暂不可用。'
            );
          const resolution = await this.models.resolveModelRevision(actor, dependency);
          if (
            resolution.dependencyId !== dependency.id ||
            resolution.revisionDigest !== dependency.revisionDigest
          )
            unresolvedDependency(dependency.id);
          models.push(resolution);
          pins.push({
            id: dependency.id,
            kind: dependency.kind,
            revisionId: resolution.catalogId,
            revisionDigest: resolution.revisionDigest
          });
          break;
        }
        case 'plugin': {
          const pin = exactPluginDependencyPin(dependency, pluginPins);
          if (pin === null) unresolvedDependency(dependency.id);
          pins.push(pin);
          break;
        }
        case 'artifact': {
          if (artifactBound || dependency.revisionDigest !== artifact.revisionDigest)
            unresolvedDependency(dependency.id);
          artifactBound = true;
          pins.push({
            id: dependency.id,
            kind: dependency.kind,
            revisionId: artifact.id,
            revisionDigest: artifact.revisionDigest
          });
          break;
        }
        case 'skill':
        case 'agent': {
          if (!this.dependencies)
            throw new AgentPlatformError(
              'candidate_configuration_resolvers_unavailable',
              '技能或智能体依赖修订版本解析服务暂不可用。'
            );
          const pin = await this.dependencies.resolveDependencyRevision(actor, dependency);
          if (
            pin.id !== dependency.id ||
            pin.kind !== dependency.kind ||
            pin.revisionDigest !== dependency.revisionDigest
          )
            unresolvedDependency(dependency.id);
          pins.push(pin);
          break;
        }
        default:
          unresolvedDependency(dependency.id);
      }
    }
    if (!artifactBound)
      throw new AgentPlatformError(
        'candidate_configuration_artifact_missing',
        '候选版本配置需要精确的产物依赖。'
      );
    return newCandidateConfigurationResolution({
      tenantId: actor.tenantId,
      id: this.newId(),
      agentId,
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest,
      artifactRevisionId: artifact.id,
      artifactRevisionDigest: artifact.revisionDigest,
      dependencies: pins,
      models,
      plugins: pluginPins,
      actor: actor.userId,
      now: this.now()
    });
  }

  /** Legacy resolveCandidateConfigurationPlugins. */
  private async resolveConfigurationPlugins(
    actor: CandidateConfigurationActor,
    candidate: AgentCandidateRecord
  ): Promise<CandidateConfigurationPlugin[]> {
    const resolutions = await this.store.listPluginResolutions(actor.tenantId, candidate.id);
    const byBinding = new Map<string, PluginResolutionRecord>();
    for (const resolution of resolutions) {
      if (
        resolution.tenantId !== actor.tenantId ||
        resolution.agentId !== candidate.agentId ||
        resolution.candidateId !== candidate.id ||
        resolution.candidateDigest !== candidate.candidateDigest
      )
        throw new AgentPlatformError(
          'plugin_resolution_identity_mismatch',
          '插件解析结果未绑定到候选版本配置。'
        );
      if (byBinding.has(resolution.bindingId))
        throw new AgentPlatformError('plugin_resolution_duplicate', '插件绑定包含多个解析结果。');
      byBinding.set(resolution.bindingId, resolution);
    }
    const requirements = new Map(
      candidate.canonicalSpec.dependencyRequirements.map(
        (requirement) => [requirement.id, requirement] as const
      )
    );
    const pins: CandidateConfigurationPlugin[] = [];
    for (const binding of candidate.canonicalSpec.pluginBindings) {
      const resolution = byBinding.get(binding.id);
      const requirement = requirements.get(binding.pluginDependencyId);
      if (
        !resolution ||
        !requirement ||
        requirement.kind !== 'plugin' ||
        resolution.dependencyId !== requirement.id ||
        resolution.definitionRevisionDigest !== requirement.revisionDigest
      )
        unresolvedDependency(binding.pluginDependencyId);
      const provider = await this.store.getPluginProviderRevision(
        actor.tenantId,
        resolution.providerRevisionId
      );
      if (!provider)
        throw new AgentPlatformError(
          'plugin_provider_revision_not_found',
          '未找到插件提供方修订版本。'
        );
      try {
        assertProviderGate(resolution, provider);
      } catch (error) {
        mapPluginGateError(error);
      }
      pins.push(candidateConfigurationPluginPin(resolution));
      byBinding.delete(binding.id);
    }
    if (byBinding.size !== 0)
      throw new AgentPlatformError(
        'plugin_resolution_unreferenced',
        '候选版本包含其快照未声明的插件解析结果。'
      );
    return pins;
  }
}
