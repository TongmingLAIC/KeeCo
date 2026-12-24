import { assetLocalization } from '@keeco/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AgentPlatformError,
  type AgentAuthoringService,
  type AgentSpec,
  type AgentReleaseRecord,
  type AgentLifecycleService
} from '@keeco/plugins/agents';

/**
 * Legacy agent-center self-service read surface (`/api/self/v1/agent-center/*`)
 * consumed by the imported frontend (home, market, agent launch).
 *
 * Honesty rule: this projects the KeeCo agent-authoring domain, which is a
 * different (finer-grained) model than the legacy agent catalog. Until the
 * legacy agent catalog is migrated into KeeCo, the projection lists only
 * installed agents with a live execution pin and its public metadata — no ratings,
 * no fake usage counts or launch routes. Web grants are read through the
 * release catalog and filtered by each server-resolved membership.
 */

export type AgentReleaseAccess = (
  actor: { tenantId: string; userId: string },
  releases: readonly AgentReleaseRecord[]
) => Promise<Set<string>>;

export interface AgentCenterRouteOptions {
  initialize?: (request: FastifyRequest) => Promise<void>;
  grantedReleases?: AgentReleaseAccess;
  resolveActor?: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  enterpriseSource?: (tenantId: string) => Promise<boolean>;
  service: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  selfGrants?: (actor: { tenantId: string; userId: string }) => Promise<unknown[]>;
  checkGraph?: (spec: AgentSpec) => void;
}

export async function executableAgentIds(
  lifecycle: AgentLifecycleService,
  tenantId: string,
  checkGraph?: (spec: AgentSpec) => void
): Promise<Set<string>> {
  return new Set((await executableAgentConfigs(lifecycle, tenantId, checkGraph)).keys());
}

export async function executableAgentConfigs(
  lifecycle: AgentLifecycleService,
  tenantId: string,
  checkGraph?: (spec: AgentSpec) => void,
  personalUseBy?: string,
  grantedReleases?: (releases: readonly AgentReleaseRecord[]) => Promise<Set<string>>
): Promise<Map<string, AgentSpec | undefined>> {
  const installations = await lifecycle.listInstallations(tenantId);
  const specs = new Map<string, AgentSpec | undefined>();
  const releases: AgentReleaseRecord[] = [];
  for (const installation of installations) {
    if (installation.status !== 'installed') continue;
    try {
      const resolved = await lifecycle.resolveInstalledConfig({
        tenantId,
        agentId: installation.agentId,
        ...(personalUseBy === undefined ? {} : { personalUseBy }),
        ...(checkGraph ? { allowGraph: true } : {})
      });
      if (checkGraph && resolved.candidate.canonicalSpec.graph.nodes.length)
        checkGraph(resolved.candidate.canonicalSpec);
      if (grantedReleases) releases.push(resolved.release);
      specs.set(installation.agentId, resolved.canonicalSpec);
    } catch (error) {
      if (!(error instanceof AgentPlatformError)) throw error;
    }
  }
  if (grantedReleases && releases.length) {
    const visible = await grantedReleases(releases);
    for (const release of releases) if (!visible.has(release.id)) specs.delete(release.agentId);
  }
  return specs;
}

interface AgentView {
  conversation?: {
    i18n?: import('@keeco/contracts').AssetI18n;
    greeting?: import('@keeco/contracts').AssetText | undefined;
    suggestedQuestions?: import('@keeco/contracts').AssetText[] | undefined;
  };
  id: string;
  tenantId: string;
  name?: import('@keeco/contracts').AssetText | undefined;
  subtitle: string;
  description?: import('@keeco/contracts').AssetText | undefined;
  plugin: string;
  department: string;
  tags: string[];
  listTags: string[];
  icon: string;
  accent: string;
  rating: number;
  usageCount: number;
  launchRoute: string;
  launchQuery: Record<string, never>;
  status: string;
  ownerUserId: string;
  sortOrder: number;
  availablePlugins: string[];
  availableSkills: string[];
  createdAt: string;
  updatedAt: string;
}

function toAgentView(
  record: {
    id: string;
    tenantId: string;
    name: import('@keeco/contracts').AssetText;
    createdBy: string;
    createdAt: Date;
    updatedAt: Date;
  },
  spec?: AgentSpec
): AgentView {
  return {
    id: record.id,
    tenantId: record.tenantId,
    name: spec?.metadata.name || record.name,
    ...assetLocalization(spec?.metadata),
    ...(spec?.conversation
      ? {
          conversation: {
            ...(spec.conversation.i18n ? { i18n: spec.conversation.i18n } : {}),
            greeting: spec.conversation.greeting,
            suggestedQuestions: spec.conversation.suggestedQuestions
          }
        }
      : {}),
    subtitle: '',
    description:
      assetLocalization(spec?.metadata).description ??
      assetLocalization({ description: spec?.metadata.description }).description ??
      '',
    plugin: '',
    department: '',
    tags: spec?.metadata.tags ?? [],
    listTags: [],
    icon: '',
    accent: '',
    rating: 0,
    usageCount: 0,
    launchRoute: '',
    launchQuery: {},
    status: 'enabled',
    ownerUserId: record.createdBy,
    sortOrder: 0,
    availablePlugins:
      spec?.dependencyRequirements
        .filter((item) => item.kind === 'plugin')
        .map((item) => item.id) ?? [],
    availableSkills:
      spec?.dependencyRequirements.filter((item) => item.kind === 'skill').map((item) => item.id) ??
      [],
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString()
  };
}

function unauthorized(reply: FastifyReply, request: FastifyRequest): FastifyReply {
  return reply.code(401).send({
    error: { code: 'E100002', message: 'Authentication required', requestId: request.id }
  });
}

export function registerAgentCenterRoutes(
  app: FastifyInstance,
  options: AgentCenterRouteOptions
): void {
  const listAgents = async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const principal = request.sessionPrincipal;
    const actor = options.resolveActor
      ? options.resolveActor(request)
      : principal
        ? { tenantId: principal.user.tenantId, userId: principal.user.id }
        : null;
    if (!actor) return unauthorized(reply, request);
    await options
      .initialize?.(request)
      .catch((error: unknown) =>
        request.log.error({ err: error }, 'Resident Agent initialization failed')
      );
    const tenantId = actor.tenantId;
    const executable = await executableAgentConfigs(
      options.lifecycle,
      tenantId,
      options.checkGraph,
      actor.userId,
      options.grantedReleases?.bind(null, actor)
    );
    const agents = (await options.service.listAgents(tenantId)).filter((agent) =>
      executable.has(agent.id)
    );
    // Only public metadata from the installed pin. Never expose draft instructions,
    // node configuration, credentials or the complete canonical specification.
    const enterpriseProvided = (await options.enterpriseSource?.(tenantId)) === true;
    const data = agents.map((agent) => ({
      ...toAgentView(agent, executable.get(agent.id)),
      enterpriseProvided
    }));
    return reply.send({ data, total: data.length, hasMore: false });
  };

  app.get('/api/self/v1/agent-center/agents', listAgents);
  app.get('/api/self/v1/agent-center/agents/mine', listAgents);
  app.get('/api/self/v1/agent-center/agents/discover', listAgents);

  app.get('/api/self/v1/agent-center/grants', async (request, reply) => {
    const principal = request.sessionPrincipal;
    const actor = options.resolveActor
      ? options.resolveActor(request)
      : principal
        ? { tenantId: principal.user.tenantId, userId: principal.user.id }
        : null;
    if (!actor) return unauthorized(reply, request);
    const actors = request.resourceActors ?? [actor];
    const data = options.selfGrants
      ? (await Promise.all(actors.map(options.selfGrants))).flat()
      : [];
    return reply.send({ data, total: data.length, hasMore: false });
  });
}
