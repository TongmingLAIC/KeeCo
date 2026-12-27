import {
  AgentPlatformError,
  type DependencyRevisionResolver,
  type ModelRevisionResolver
} from '@keeco/agent-platform';
import { CatalogError, type ModelPublicationRevisionService } from '@keeco/model-gateway';
import { SkillError, type SkillPublicationService } from '@keeco/skills';

/** Candidate closure consumes durable, authorized model snapshots, never keys. */
export function modelPublicationResolver(
  service: ModelPublicationRevisionService
): ModelRevisionResolver {
  return {
    async resolveModelRevision(actor, dependency) {
      try {
        const revision = await service.resolve(actor, dependency.revisionDigest);
        const { routing, ...snapshot } = revision;
        return { ...snapshot, ...(routing ? { routing } : {}), dependencyId: dependency.id };
      } catch (error) {
        if (error instanceof CatalogError) {
          throw new AgentPlatformError(
            'deployment_dependency_unresolved',
            `模型依赖 "${dependency.id}" 不可用、未授权或已变化。`
          );
        }
        throw new AgentPlatformError(
          'candidate_configuration_resolvers_unavailable',
          '模型版本授权服务暂不可用。'
        );
      }
    }
  };
}

export function skillPublicationResolver(
  service: SkillPublicationService,
  authorize: (
    actor: { tenantId: string; userId: string },
    revisionDigest: string
  ) => Promise<boolean>
): DependencyRevisionResolver {
  return {
    async resolveDependencyRevision(actor, dependency) {
      if (dependency.kind !== 'skill')
        throw new AgentPlatformError(
          'candidate_configuration_resolvers_unavailable',
          'Agent 依赖执行授权服务暂不可用。'
        );
      try {
        if (!(await authorize(actor, dependency.revisionDigest)))
          throw new SkillError('revision_not_found', '无法访问该技能发布版本。');
        const revision = await service.resolve(actor.tenantId, dependency.revisionDigest);
        return {
          id: dependency.id,
          kind: 'skill',
          revisionId: revision.revisionId,
          revisionDigest: revision.revisionDigest
        };
      } catch (error) {
        if (error instanceof SkillError)
          throw new AgentPlatformError(
            'deployment_dependency_unresolved',
            `技能依赖 "${dependency.id}" 不可用、已撤销或无法验证。`
          );
        throw new AgentPlatformError(
          'candidate_configuration_resolvers_unavailable',
          '技能版本授权服务暂不可用。'
        );
      }
    }
  };
}
