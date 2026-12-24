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
            `Model dependency "${dependency.id}" is unavailable, unauthorized or changed.`
          );
        }
        throw new AgentPlatformError(
          'candidate_configuration_resolvers_unavailable',
          'Model revision authority unavailable.'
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
          'Agent dependency execution authority is unavailable.'
        );
      try {
        if (!(await authorize(actor, dependency.revisionDigest)))
          throw new SkillError('revision_not_found', 'Skill publication is not accessible');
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
            `Skill dependency "${dependency.id}" is unavailable, revoked or unverifiable.`
          );
        throw new AgentPlatformError(
          'candidate_configuration_resolvers_unavailable',
          'Skill revision authority unavailable.'
        );
      }
    }
  };
}
