import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AgentPlatformError, type NativeAgentBuildService } from '@keeco/agent-platform';

export function registerAgentNativeBuildRoutes(
  app: FastifyInstance,
  service: NativeAgentBuildService,
  resolveActor?: (request: FastifyRequest) => Promise<{ tenantId: string; userId: string }>
): void {
  app.post('/api/v1/agents/candidates/build', async (request, reply) => {
    const principal = request.sessionPrincipal;
    const actor = resolveActor
      ? await resolveActor(request)
      : principal
        ? { tenantId: principal.user.tenantId, userId: principal.user.id }
        : null;
    if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
    const query = request.query as Record<string, string | undefined>;
    const body = request.body as { expectedDraftVersion?: unknown } | null;
    if (!query['agentId']?.trim() || typeof body?.expectedDraftVersion !== 'number')
      return reply.code(400).send({
        error: { code: 'agent_invalid', message: 'agentId and expectedDraftVersion are required' }
      });
    try {
      const result = await service.build(actor, {
        agentId: query['agentId'].trim(),
        expectedDraftVersion: body.expectedDraftVersion
      });
      const { candidate, artifact } = result;
      return reply.code(result.replayed ? 200 : 201).send({
        candidate: {
          id: candidate.id,
          agentId: candidate.agentId,
          candidateDigest: candidate.candidateDigest,
          behaviorDigest: candidate.behaviorDigest,
          compilerVersion: candidate.compilerVersion,
          requiredSuites: candidate.requiredSuites,
          createdBy: candidate.createdBy,
          createdAt: candidate.createdAt.toISOString()
        },
        artifact: {
          id: artifact.id,
          sourceKind: artifact.sourceKind,
          artifactDigest: artifact.artifactDigest,
          revisionDigest: artifact.revisionDigest,
          inspectionChecks: artifact.inspectionChecks
        },
        replayed: result.replayed
      });
    } catch (error) {
      if (!(error instanceof AgentPlatformError)) throw error;
      const status =
        error.code === 'native_build_forbidden'
          ? 403
          : error.code === 'agent_not_found' || error.code === 'agent_draft_not_found'
            ? 404
            : error.code === 'agent_version_conflict'
              ? 409
              : error.code === 'native_build_too_large'
                ? 413
                : error.code === 'agent_invalid'
                  ? 400
                  : 422;
      return reply
        .code(status)
        .send({ error: { code: error.code, message: error.message, requestId: request.id } });
    }
  });
}
