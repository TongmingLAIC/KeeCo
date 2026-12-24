import {
  AgentPlatformError,
  type CandidatePluginResolutionService,
  type PluginProviderSelectionInput,
  type PluginResolutionRecord
} from '@keeco/agent-platform';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AgentPlatformActor } from './agent-platform.js';

/**
 * Candidate plugin resolution REST surface (P12c batch 6 b-4b). Paths and the
 * bare-array response follow the legacy frontend contract
 * (`POST/GET /api/v1/agents/candidates/plugin-resolutions`, response
 * `PluginResolution[]`). The legacy RBAC verbs (agent.manage on POST,
 * workspace.access on GET) fold into the session guard — the same convention
 * as the rest of the lifecycle surface in this profile. The response carries
 * the legacy `mcp` block when the provider is an MCP provider even though the
 * current frontend type does not declare it (the legacy handler emits it via
 * mapPluginResolution; the field is additive on the wire).
 */

/** B03: one plugin's live capability projection row. */
export interface LiveCapabilityRow {
  readonly operations: readonly string[];
}

export interface AgentPluginResolutionRouteOptions {
  resolutions: CandidatePluginResolutionService;
  /**
   * B03: live capability projection over the mounted harness generation.
   * When provided, every resolved plugin's allowed operations are verified
   * against the CURRENT view — a resolution naming operations the live
   * generation does not expose is refused here, not discovered at dispatch
   * (I-03: discovery, permission binding, and execution reference the same
   * capability identity).
   */
  liveCapabilityOf?: (pluginKey: string) => LiveCapabilityRow | undefined;
  resolveActor: (request: FastifyRequest) => AgentPlatformActor | Promise<AgentPlatformActor>;
  authorize: (
    actor: AgentPlatformActor,
    permission: 'agent.manage' | 'workspace.access',
    resource: { agentId?: string; candidateId?: string }
  ) => Promise<boolean>;
}

const ERROR_STATUS: Record<string, number> = {
  plugin_resolution_candidate_required: 400,
  plugin_provider_selection_invalid: 400,
  plugin_provider_selection_duplicate: 400,
  plugin_provider_selection_incomplete: 400,
  plugin_dependency_unresolved: 400,
  plugin_invalid: 400,
  agent_candidate_not_found: 404,
  plugin_definition_not_found: 404,
  plugin_provider_revision_not_found: 404,
  plugin_definition_mismatch: 409,
  plugin_definition_conflict: 409,
  plugin_provider_conflict: 409,
  plugin_resolution_binding_conflict: 409,
  plugin_provider_revoked: 409,
  plugin_operation_not_allowed: 403,
  plugin_materialization_unavailable: 503
};

function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): boolean {
  if (!(error instanceof AgentPlatformError)) return false;
  const status = ERROR_STATUS[error.code] ?? 500;
  void reply
    .code(status)
    .send({ error: { code: error.code, message: error.message, requestId: request.id } });
  return true;
}

function toResolutionView(resolution: PluginResolutionRecord) {
  return {
    id: resolution.id,
    agentId: resolution.agentId,
    candidateId: resolution.candidateId,
    candidateDigest: resolution.candidateDigest,
    dependencyId: resolution.dependencyId,
    bindingId: resolution.bindingId,
    pluginDefinitionId: resolution.pluginDefinitionId,
    pluginKey: resolution.pluginKey,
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
    allowedOperations: resolution.allowedOperations,
    ...(resolution.mcp !== null ? { mcp: resolution.mcp } : {}),
    resolutionDigest: resolution.resolutionDigest,
    createdAt: resolution.createdAt.toISOString()
  };
}

function toSelectionInputs(body: unknown): PluginProviderSelectionInput[] {
  const selections = (body as { selections?: unknown } | null)?.selections;
  if (!Array.isArray(selections))
    throw new AgentPlatformError(
      'plugin_provider_selection_invalid',
      'Plugin provider selection is invalid.'
    );
  return selections.map((entry) => {
    const value = entry as {
      bindingId?: unknown;
      providerRevisionId?: unknown;
      package?: unknown;
    } | null;
    const bindingId = typeof value?.bindingId === 'string' ? value.bindingId : '';
    if (value?.package != null && typeof value.package === 'object') {
      const pack = value.package as Record<string, unknown>;
      return {
        bindingId,
        package: {
          installationHandle:
            typeof pack['installationHandle'] === 'string' ? pack['installationHandle'] : '',
          projectionDigest:
            typeof pack['projectionDigest'] === 'string' ? pack['projectionDigest'] : '',
          componentKey: typeof pack['componentKey'] === 'string' ? pack['componentKey'] : '',
          definitionRevisionDigest:
            typeof pack['definitionRevisionDigest'] === 'string'
              ? pack['definitionRevisionDigest']
              : ''
        }
      };
    }
    return {
      bindingId,
      providerRevisionId:
        typeof value?.providerRevisionId === 'string' ? value.providerRevisionId : ''
    };
  });
}

export function registerAgentPluginResolutionRoutes(
  app: FastifyInstance,
  options: AgentPluginResolutionRouteOptions
): void {
  const { resolutions, resolveActor, authorize } = options;

  app.post('/api/v1/agents/candidates/plugin-resolutions', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    if (!(await authorize(who, 'agent.manage', query)))
      return reply
        .code(403)
        .send({ error: { code: 'plugin_resolution_forbidden', requestId: request.id } });
    try {
      const resolved = await resolutions.resolveCandidatePlugins(
        { tenantId: who.tenantId, userId: who.userId },
        {
          agentId: query['agentId'] ?? '',
          candidateId: query['candidateId'] ?? '',
          selections: toSelectionInputs(request.body)
        }
      );
      const capabilityError = verifyAgainstLiveCapabilities(options.liveCapabilityOf, resolved);
      if (capabilityError)
        return reply.code(409).send({
          error: {
            code: capabilityError.code,
            message: capabilityError.message,
            requestId: request.id
          }
        });
      return reply.code(201).send(resolved.map(toResolutionView));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/candidates/plugin-resolutions', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    if (!(await authorize(who, 'workspace.access', query)))
      return reply
        .code(403)
        .send({ error: { code: 'plugin_resolution_forbidden', requestId: request.id } });
    try {
      const listed = await resolutions.listCandidatePluginResolutions(
        { tenantId: who.tenantId, userId: who.userId },
        query['candidateId'] ?? ''
      );
      return listed.map(toResolutionView);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });
}

/**
 * B03: verify resolved plugins against the live capability projection. A
 * resolution is refused when the mounted generation does not expose an
 * allowed operation — the gap surfaces at resolution time, not at dispatch
 * (I-03). Absent projection (no mounted generation) changes nothing.
 */
function verifyAgainstLiveCapabilities(
  liveCapabilityOf: AgentPluginResolutionRouteOptions['liveCapabilityOf'],
  resolved: readonly PluginResolutionRecord[]
): { code: string; message: string } | null {
  if (!liveCapabilityOf) return null;
  for (const record of resolved) {
    const live = liveCapabilityOf(record.pluginKey);
    if (!live) continue;
    const missing = record.allowedOperations.filter(
      (operation) => !live.operations.includes(operation)
    );
    if (missing.length > 0)
      return {
        code: 'plugin_operation_not_available',
        message: `plugin ${record.pluginKey} operations ${missing.join('/')} are not exposed by the live capability view; resolution refused`
      };
  }
  return null;
}
