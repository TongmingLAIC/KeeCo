import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AgentPlatformError,
  type InstallationConfigurationService,
  type InstallationConfigurationView
} from '@keeco/agent-platform';
import type { AgentPlatformActor } from './agent-platform.js';

/**
 * Installation desired-configuration REST surface (P12c batch 6 b-4e). Legacy
 * frontend contract (src/client/shared/api/agentLifecycle.ts, read-only
 * authority):
 * - GET  /api/v1/agent-installations/configuration?environmentId=&installationId=
 *   (environmentId defaults to "production", same as the legacy handler);
 * - POST /api/v1/agent-installations/configuration/upsert?installationId=
 *   with body { environmentId, expectedGeneration, configuration } — a missing
 *   field answers 400 installation_configuration_target_invalid exactly like
 *   the legacy requiredField branch.
 * Wire shape: empty binding value/secretRef keys and empty declaration
 * defaults are omitted (legacy omitempty); createdBy/updatedBy/createdAt/
 * updatedAt always present (the virtual generation-0 row carries empty/zero
 * values, serialized as "" and the epoch).
 */

export interface AgentInstallationConfigurationRouteOptions {
  configuration: InstallationConfigurationService;
  resolveActor: (request: FastifyRequest) => AgentPlatformActor | Promise<AgentPlatformActor>;
}

const ERROR_STATUS: Record<string, number> = {
  installation_configuration_target_invalid: 400,
  installation_configuration_unknown: 400,
  installation_configuration_duplicate: 400,
  installation_configuration_value_invalid: 400,
  installation_configuration_secret_invalid: 400,
  installation_configuration_type_invalid: 400,
  installation_configuration_not_supported: 400,
  installation_manifest_invalid: 400,
  agent_installation_not_found: 404,
  agent_release_not_found: 404,
  agent_revision_not_found: 404,
  artifact_revision_not_found: 404,
  installation_configuration_corrupt: 409,
  installation_configuration_generation_conflict: 409,
  installation_manifest_digest_mismatch: 409,
  installation_configuration_unavailable: 503,
  agent_lifecycle_required_field_missing: 400
};

function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): boolean {
  if (!(error instanceof AgentPlatformError)) return false;
  const status = ERROR_STATUS[error.code] ?? 500;
  void reply
    .code(status)
    .send({ error: { code: error.code, message: error.message, requestId: request.id } });
  return true;
}

/** Legacy mapInstallationConfiguration wire shape. */
function toConfigurationView(view: InstallationConfigurationView) {
  const { desired, schema } = view;
  return {
    installationId: desired.installationId,
    environmentId: desired.environmentId,
    generation: desired.generation,
    specDigest: desired.specDigest,
    configuration: desired.configuration.map((binding) => ({
      name: binding.name,
      ...(binding.value !== '' ? { value: binding.value } : {}),
      ...(binding.secretRef !== '' ? { secretRef: binding.secretRef } : {})
    })),
    schema: schema.map((declaration) => ({
      name: declaration.name,
      type: declaration.type,
      required: declaration.required,
      ...(declaration.default !== '' ? { default: declaration.default } : {}),
      sensitive: declaration.sensitive,
      changeImpact: declaration.changeImpact
    })),
    createdBy: desired.createdBy,
    updatedBy: desired.updatedBy,
    createdAt: desired.createdAt.toISOString(),
    updatedAt: desired.updatedAt.toISOString()
  };
}

interface UpsertBody {
  environmentId?: unknown;
  expectedGeneration?: unknown;
  configuration?: unknown;
}

function parseBindings(raw: unknown): { name: string; value: string; secretRef: string }[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    return {
      name: typeof record['name'] === 'string' ? record['name'] : '',
      value: typeof record['value'] === 'string' ? record['value'] : '',
      secretRef: typeof record['secretRef'] === 'string' ? record['secretRef'] : ''
    };
  });
}

export function registerAgentInstallationConfigurationRoutes(
  app: FastifyInstance,
  options: AgentInstallationConfigurationRouteOptions
): void {
  const { configuration, resolveActor } = options;

  app.get('/api/v1/agent-installations/configuration', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    try {
      const view = await configuration.getInstallationConfiguration(
        { tenantId: who.tenantId, userId: who.userId },
        {
          installationId: query['installationId'] ?? '',
          environmentId: query['environmentId'] ?? 'production'
        }
      );
      return toConfigurationView(view);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/agent-installations/configuration/upsert', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    const body = (request.body ?? {}) as UpsertBody;
    try {
      if (
        typeof body.environmentId !== 'string' ||
        typeof body.expectedGeneration !== 'number' ||
        !Number.isInteger(body.expectedGeneration) ||
        !Array.isArray(body.configuration)
      )
        throw new AgentPlatformError(
          'agent_lifecycle_required_field_missing',
          'Required Agent lifecycle field is missing: environmentId, expectedGeneration and configuration.'
        );
      const view = await configuration.updateInstallationConfiguration(
        { tenantId: who.tenantId, userId: who.userId },
        {
          installationId: query['installationId'] ?? '',
          environmentId: body.environmentId,
          expectedGeneration: body.expectedGeneration,
          configuration: parseBindings(body.configuration)
        }
      );
      return toConfigurationView(view);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });
}
