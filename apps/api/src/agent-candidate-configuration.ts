import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AgentPlatformError,
  type CandidateConfigurationResolutionRecord,
  type CandidateConfigurationService
} from '@keeco/agent-platform';
import type { AgentPlatformActor } from './agent-platform.js';

/**
 * Candidate configuration resolution REST surface (P12c batch 6 b-4c). Paths
 * and response shape follow the legacy frontend contract (`agentLifecycle.ts`:
 * `resolveCandidateConfiguration` POSTs `/configuration-resolution`, and
 * `getCandidateConfiguration` POSTs `/configuration-resolution/detail` — the
 * legacy apiCommand issues POST for both). The wire view is the legacy
 * mapCandidateConfiguration trim: model entries drop providerKey/baseUrl and
 * the route/limit internals, plugin entries drop source/interfaceSchema/mcp.
 * Provider vocabularies carry the platform values (`builtin`, not the legacy
 * frontend union member `native`) — same documented deviation as b-4b.
 */

export interface AgentCandidateConfigurationRouteOptions {
  configurations: CandidateConfigurationService;
  resolveActor: (request: FastifyRequest) => AgentPlatformActor | Promise<AgentPlatformActor>;
}

const ERROR_STATUS: Record<string, number> = {
  candidate_configuration_target_invalid: 400,
  candidate_configuration_invalid: 400,
  candidate_configuration_artifact_missing: 400,
  deployment_dependency_unresolved: 400,
  plugin_resolution_identity_mismatch: 400,
  plugin_resolution_duplicate: 400,
  plugin_resolution_unreferenced: 400,
  agent_candidate_not_found: 404,
  candidate_configuration_not_found: 404,
  artifact_revision_not_found: 404,
  plugin_definition_not_found: 404,
  plugin_provider_revision_not_found: 404,
  plugin_permission_contracted: 403,
  candidate_configuration_binding_conflict: 409,
  plugin_provider_revoked: 409,
  plugin_provider_schema_drift: 409,
  candidate_configuration_resolvers_unavailable: 503
};

function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): boolean {
  if (!(error instanceof AgentPlatformError)) return false;
  const status = ERROR_STATUS[error.code] ?? 500;
  void reply
    .code(status)
    .send({ error: { code: error.code, message: error.message, requestId: request.id } });
  return true;
}

/** Legacy mapCandidateConfiguration wire trim. */
function toConfigurationView(resolution: CandidateConfigurationResolutionRecord) {
  return {
    id: resolution.id,
    agentId: resolution.agentId,
    candidateId: resolution.candidateId,
    candidateDigest: resolution.candidateDigest,
    artifactRevisionId: resolution.artifactRevisionId,
    artifactRevisionDigest: resolution.artifactRevisionDigest,
    closureDigest: resolution.closureDigest,
    dependencies: resolution.dependencies.map((dependency) => ({
      id: dependency.id,
      kind: dependency.kind,
      revisionId: dependency.revisionId,
      revisionDigest: dependency.revisionDigest
    })),
    models: resolution.models.map((model) => ({
      dependencyId: model.dependencyId,
      modelId: model.modelId,
      catalogId: model.catalogId,
      ...(model.routing ? { routing: model.routing } : {}),
      providerId: model.providerId,
      providerRouteId: model.providerRouteId,
      ingressProtocol: model.ingressProtocol,
      upstreamProtocol: model.upstreamProtocol,
      revisionDigest: model.revisionDigest,
      routeRevisionDigest: model.routeRevisionDigest,
      policyDigest: model.policyDigest
    })),
    plugins: resolution.plugins.map((plugin) => ({
      dependencyId: plugin.dependencyId,
      bindingId: plugin.bindingId,
      pluginKey: plugin.pluginKey,
      resolutionId: plugin.resolutionId,
      resolutionDigest: plugin.resolutionDigest,
      providerRevisionId: plugin.providerRevisionId,
      providerRevisionDigest: plugin.providerRevisionDigest,
      providerKind: plugin.providerKind,
      providerProtocol: plugin.providerProtocol,
      allowedOperations: [...plugin.allowedOperations]
    })),
    tools: resolution.tools.map((tool) => ({
      bindingId: tool.bindingId,
      pluginResolutionDigest: tool.pluginResolutionDigest,
      operations: [...tool.operations]
    })),
    createdAt: resolution.createdAt.toISOString()
  };
}

export function registerAgentCandidateConfigurationRoutes(
  app: FastifyInstance,
  options: AgentCandidateConfigurationRouteOptions
): void {
  const { configurations, resolveActor } = options;

  app.post('/api/v1/agents/candidates/configuration-resolution', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    try {
      const resolved = await configurations.resolveCandidateConfiguration(
        { tenantId: who.tenantId, userId: who.userId },
        { agentId: query['agentId'] ?? '', candidateId: query['candidateId'] ?? '' }
      );
      return reply.code(201).send(toConfigurationView(resolved));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/agents/candidates/configuration-resolution/detail', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    try {
      const detail = await configurations.getCandidateConfiguration(
        { tenantId: who.tenantId, userId: who.userId },
        query['agentId'] ?? '',
        query['candidateId'] ?? ''
      );
      return toConfigurationView(detail);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });
}
