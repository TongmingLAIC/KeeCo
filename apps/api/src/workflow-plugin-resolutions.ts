import {
  AgentPlatformError,
  type CandidatePluginResolutionService,
  type PluginProviderSelectionInput,
  type WorkflowPluginResolutionRecord
} from '@keeco/agent-platform';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** B03: one plugin's live capability projection row. */
export interface LiveCapabilityRow {
  readonly operations: readonly string[];
}

export interface WorkflowPluginResolutionRouteOptions {
  resolutions: CandidatePluginResolutionService;
  /**
   * B03: live capability projection over the mounted harness generation —
   * the same check the agent resolutions route applies: a resolution naming
   * operations the live generation does not expose is refused at resolution
   * time, not discovered at dispatch (I-03).
   */
  liveCapabilityOf?: (pluginKey: string) => LiveCapabilityRow | undefined;
  resolveActor: (
    request: FastifyRequest
  ) => { tenantId: string; userId: string } | Promise<{ tenantId: string; userId: string }>;
  authorize: (
    actor: { tenantId: string; userId: string },
    permission: 'agent.manage' | 'workspace.access',
    resource: { workflowId?: string; candidateId?: string }
  ) => Promise<boolean>;
}

const ERROR_STATUS: Record<string, number> = {
  plugin_resolution_candidate_required: 400,
  plugin_provider_selection_invalid: 400,
  plugin_provider_selection_duplicate: 400,
  plugin_provider_selection_incomplete: 400,
  plugin_dependency_unresolved: 400,
  plugin_invalid: 400,
  workflow_candidate_not_found: 404,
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
  void reply.code(ERROR_STATUS[error.code] ?? 500).send({
    error: { code: error.code, message: error.message, requestId: request.id }
  });
  return true;
}

function toView(resolution: WorkflowPluginResolutionRecord) {
  return {
    id: resolution.id,
    workflowId: resolution.workflowId,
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

function selectionInputs(body: unknown): PluginProviderSelectionInput[] {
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

export function registerWorkflowPluginResolutionRoutes(
  app: FastifyInstance,
  options: WorkflowPluginResolutionRouteOptions
): void {
  const { resolutions, resolveActor, authorize } = options;

  app.post('/api/v1/workflows/candidates/plugin-resolutions', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    if (!(await authorize(who, 'agent.manage', query)))
      return reply.code(403).send({
        error: { code: 'plugin_resolution_forbidden', requestId: request.id }
      });
    try {
      const resolved = await resolutions.resolveWorkflowCandidatePlugins(who, {
        workflowId: query['workflowId'] ?? '',
        candidateId: query['candidateId'] ?? '',
        selections: selectionInputs(request.body)
      });
      const capabilityError = verifyAgainstLiveCapabilities(options.liveCapabilityOf, resolved);
      if (capabilityError)
        return reply.code(409).send({
          error: {
            code: capabilityError.code,
            message: capabilityError.message,
            requestId: request.id
          }
        });
      return reply.code(201).send(resolved.map(toView));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/workflows/candidates/plugin-resolutions', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    if (!(await authorize(who, 'workspace.access', query)))
      return reply.code(403).send({
        error: { code: 'plugin_resolution_forbidden', requestId: request.id }
      });
    try {
      const listed = await resolutions.listWorkflowCandidatePluginResolutions(
        who,
        query['candidateId'] ?? ''
      );
      return listed.map(toView);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });
}

/**
 * B03: verify resolved workflow plugins against the live capability
 * projection — the same rule the agent resolutions route applies. Absent
 * projection (no mounted generation) changes nothing.
 */
function verifyAgainstLiveCapabilities(
  liveCapabilityOf: WorkflowPluginResolutionRouteOptions['liveCapabilityOf'],
  resolved: readonly WorkflowPluginResolutionRecord[]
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
