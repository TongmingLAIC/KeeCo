import { AppStoreError } from '@keeco/plugin-platform/resources';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AgentPlatformError,
  type AgentAdmissionService,
  type AdmissionDecisionRecord,
  type AgentCandidateRecord,
  type AgentInstallationRecord,
  type AgentLifecycleService,
  type AgentReleaseRecord,
  type AgentReleaseRevocationRecord,
  type ReleaseChannel
} from '@keeco/plugins/agents';
import type { AgentPlatformActor } from './agent-platform.js';

/** Existing frontend sends {}. There is deliberately no operator-result
 * fallback when the server evaluator is absent. */
export function requireServerValidationRequest(body: unknown): void {
  if (body === undefined || body === null) return;
  if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 0)
    throw new AgentPlatformError(
      'agent_invalid',
      'validation and admission accept only an empty request body'
    );
}

/**
 * Admission / release REST surface. Paths follow the legacy
 * frontend contract (`/api/v1/agents/candidates/*`, `releases`,
 * `releases/revocations`); installations use the legacy
 * `/api/v1/agent-installations` family. Admission uses actual server checks;
 * requests cannot specify results, evidence or attestation. Native candidates
 * use the native build plane; the older metadata-only candidate endpoint does
 * not establish an artifact or a right to publication.
 */

export interface AgentLifecycleRouteOptions {
  lifecycle: AgentLifecycleService;
  isManagedAgent?: (tenantId: string, agentId: string) => Promise<boolean>;
  admission?: AgentAdmissionService | null;
  publish?: (
    request: FastifyRequest,
    command: Parameters<AgentLifecycleService['publishRelease']>[0]
  ) => Promise<{ release: AgentReleaseRecord; replayed: boolean; store: unknown }>;
  resolveActor: (request: FastifyRequest) => AgentPlatformActor | Promise<AgentPlatformActor>;
  authorizeEnterprisePublication?: (
    request: FastifyRequest,
    actor: AgentPlatformActor,
    agentId: string
  ) => Promise<boolean>;
  coordinateReviewedPublication?: <T>(
    actor: AgentPlatformActor,
    agentId: string,
    revisionId: string,
    enterprise: boolean,
    publish: () => Promise<T>
  ) => Promise<T>;
  authorizeStoreRevocation?: (actor: AgentPlatformActor, agentId: string) => Promise<boolean>;
}

const ERROR_STATUS: Record<string, number> = {
  agent_not_found: 404,
  agent_draft_not_found: 404,
  agent_candidate_not_found: 404,
  agent_decision_not_found: 404,
  agent_revision_not_found: 404,
  agent_release_not_found: 404,
  agent_installation_not_found: 404,
  agent_invalid: 400,
  agent_version_conflict: 409,
  agent_spec_not_valid: 422,
  agent_approval_required: 422,
  agent_approval_unverified: 422,
  agent_approval_revoked: 422,
  agent_release_revoked: 422,
  agent_admission_forbidden: 403,
  agent_validation_unavailable: 503,
  agent_validation_expired: 409,
  candidate_configuration_binding_conflict: 409,
  deployment_dependency_unresolved: 422,
  native_artifact_invalid: 422,
  native_execution_unsupported: 422
};

function fail(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): boolean {
  if (error instanceof AppStoreError) {
    fail(
      reply,
      request,
      error.code === 'app_store_invalid'
        ? 400
        : error.code === 'app_store_unauthenticated'
          ? 401
          : error.code === 'app_store_forbidden'
            ? 403
            : error.code === 'app_store_unavailable'
              ? 503
              : 409,
      error.code,
      error.message
    );
    return true;
  }
  if (!(error instanceof AgentPlatformError)) return false;
  fail(reply, request, ERROR_STATUS[error.code] ?? 500, error.code, error.message);
  return true;
}

function queryOf(request: FastifyRequest, field: string): string {
  const query = request.query as Record<string, string | undefined>;
  const value = query[field]?.trim();
  if (!value) throw new AgentPlatformError('agent_invalid', `${field} query is required`);
  return value;
}

function toCandidateView(candidate: AgentCandidateRecord) {
  return {
    id: candidate.id,
    agentId: candidate.agentId,
    behaviorDigest: candidate.behaviorDigest,
    candidateDigest: candidate.candidateDigest,
    compilerVersion: candidate.compilerVersion,
    requiredSuites: candidate.requiredSuites,
    createdBy: candidate.createdBy,
    createdAt: candidate.createdAt.toISOString()
  };
}

function toDecisionView(decision: AdmissionDecisionRecord) {
  return {
    id: decision.id,
    agentId: decision.agentId,
    candidateId: decision.candidateId,
    candidateDigest: decision.candidateDigest,
    evidenceSetDigest: decision.evidenceSetDigest,
    waiverSetDigest: decision.waiverSetDigest,
    policyRevision: decision.policyRevision,
    outcome: decision.outcome,
    reasonCodes: decision.reasonCodes,
    decisionDigest: decision.decisionDigest,
    attestationKeyId: decision.attestationKeyId,
    supersedesDecisionId: decision.supersedesDecisionId,
    createdBy: decision.createdBy,
    createdAt: decision.createdAt.toISOString()
  };
}

function toReleaseView(release: AgentReleaseRecord) {
  return {
    id: release.id,
    agentId: release.agentId,
    revisionId: release.revisionId,
    revisionDigest: release.revisionDigest,
    channel: release.channel,
    audience: release.audience,
    releaseNotes: release.releaseNotes,
    i18n: release.i18n,
    rolloutConstraints: release.rolloutConstraints,
    releaseDigest: release.releaseDigest,
    createdBy: release.createdBy,
    createdAt: release.createdAt.toISOString()
  };
}

function toRevocationView(revocation: AgentReleaseRevocationRecord) {
  return {
    id: revocation.id,
    agentId: revocation.agentId,
    releaseId: revocation.releaseId,
    reasonCode: revocation.reasonCode
  };
}

function toInstallationView(installation: AgentInstallationRecord) {
  return {
    id: installation.id,
    agentId: installation.agentId,
    releaseId: installation.releaseId,
    status: installation.status,
    version: installation.version,
    installedBy: installation.installedBy,
    createdAt: installation.createdAt.toISOString(),
    updatedAt: installation.updatedAt.toISOString(),
    uninstalledAt: installation.uninstalledAt?.toISOString() ?? null
  };
}

export function registerAgentLifecycleRoutes(
  app: FastifyInstance,
  options: AgentLifecycleRouteOptions
): void {
  const { lifecycle, resolveActor } = options;

  async function requireUnmanaged(tenantId: string, agentId: string) {
    if (await options.isManagedAgent?.(tenantId, agentId))
      throw new AgentPlatformError('agent_admission_forbidden', '这个常驻智能体由宿主管理版本。');
  }

  app.post('/api/v1/agents/candidates', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { requiredSuites?: string[] };
    try {
      const { candidate, replayed } = await lifecycle.createCandidate({
        tenantId: who.tenantId,
        agentId: queryOf(request, 'agentId'),
        requiredSuites: body.requiredSuites ?? [],
        actor: who.userId
      });
      return reply.code(replayed ? 200 : 201).send(toCandidateView(candidate));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/candidates', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const candidates = await lifecycle.listCandidates(who.tenantId, queryOf(request, 'agentId'));
      return candidates.map(toCandidateView);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/candidates/admission', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const candidateId = queryOf(request, 'candidateId');
      const candidate = await lifecycle.getCandidate(who.tenantId, candidateId);
      const status = await lifecycle.admissionStatus(who.tenantId, candidateId);
      return { candidateId: candidate.id, agentId: candidate.agentId, status };
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/agents/candidates/admission-decisions', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      requireServerValidationRequest(request.body);
      if (!options.admission)
        throw new AgentPlatformError(
          'agent_validation_unavailable',
          'server admission unavailable'
        );
      const { decision, revision } = await options.admission.requestAdmission(who, {
        agentId: queryOf(request, 'agentId'),
        candidateId: queryOf(request, 'candidateId')
      });
      return reply.code(201).send({
        decision: toDecisionView(decision),
        ...(revision
          ? {
              revision: {
                id: revision.id,
                revisionDigest: revision.revisionDigest,
                candidateId: revision.candidateId,
                decisionId: revision.decisionId
              }
            }
          : {})
      });
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/agents/candidates/admission-decisions/revocations', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      requireServerValidationRequest(request.body);
      if (!options.admission)
        throw new AgentPlatformError(
          'agent_validation_unavailable',
          'server admission unavailable'
        );
      const agentId = queryOf(request, 'agentId');
      await requireUnmanaged(who.tenantId, agentId);
      const { decision } = await options.admission.revoke(who, {
        agentId,
        candidateId: queryOf(request, 'candidateId'),
        decisionId: queryOf(request, 'decisionId')
      });
      return reply.code(201).send({ decision: toDecisionView(decision) });
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/releases', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const agentId = queryOf(request, 'agentId');
      const releases = await lifecycle.listReleaseHistory(who.tenantId, agentId, who.userId);
      const canManage =
        releases.some(({ release, revocation }) => release.audience === 'store' && !revocation) &&
        ((await options.authorizeStoreRevocation?.(who, agentId)) ?? true);
      return releases.map(({ release, revocation }) => ({
        ...toReleaseView(release),
        canRevoke: release.audience === 'store' && !revocation && canManage,
        revokedAt: revocation?.createdAt.toISOString() ?? null,
        revocationReasonCode: revocation?.reasonCode ?? null
      }));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/agents/releases', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as {
      revisionId?: string;
      channel?: ReleaseChannel;
      releaseNotes?: string;
      i18n?: import('@keeco/contracts').AssetI18n | undefined;
      rolloutConstraints?: string[];
      publicationTarget?: unknown;
    };
    try {
      const agentId = queryOf(request, 'agentId');
      await requireUnmanaged(who.tenantId, agentId);
      if (body.publicationTarget !== undefined && body.publicationTarget !== 'enterprise')
        throw new AgentPlatformError('agent_invalid', 'publicationTarget is invalid');
      const enterprise = body.publicationTarget === 'enterprise';
      if (enterprise && !(await options.authorizeEnterprisePublication?.(request, who, agentId)))
        throw new AgentPlatformError(
          'agent_admission_forbidden',
          '当前身份没有此智能体的企业发布权限。'
        );
      const command = {
        tenantId: who.tenantId,
        agentId,
        revisionId: body.revisionId ?? '',
        channel: body.channel ?? 'stable',
        ...(body.i18n !== undefined ? { i18n: body.i18n } : {}),
        ...(body.releaseNotes !== undefined ? { releaseNotes: body.releaseNotes } : {}),
        ...(body.rolloutConstraints !== undefined
          ? { rolloutConstraints: body.rolloutConstraints }
          : {}),
        actor: who.userId
      } satisfies Parameters<AgentLifecycleService['publishRelease']>[0];
      const publish = () =>
        !enterprise && options.publish
          ? options.publish(request, command)
          : lifecycle.publishRelease(command);
      const result = options.coordinateReviewedPublication
        ? await options.coordinateReviewedPublication(
            who,
            agentId,
            command.revisionId,
            enterprise,
            publish
          )
        : await publish();
      return reply.code(result.replayed ? 200 : 201).send({
        ...toReleaseView(result.release),
        ...('store' in result ? { store: result.store } : {})
      });
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/agents/releases/revocations', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { reasonCode?: unknown };
    const resource = (request.query as { agentId?: unknown }).agentId;
    try {
      if (typeof body.reasonCode !== 'string')
        throw new AgentPlatformError('agent_invalid', 'reasonCode is required');
      if (resource !== undefined && (typeof resource !== 'string' || !resource.trim()))
        throw new AgentPlatformError('agent_invalid', 'agentId is invalid');
      const { revocation, replayed } = await lifecycle.revokeRelease({
        tenantId: who.tenantId,
        ...(typeof resource === 'string' ? { agentId: resource.trim() } : {}),
        releaseId: queryOf(request, 'releaseId'),
        reasonCode: body.reasonCode,
        authorizeRelease: (agentId) => requireUnmanaged(who.tenantId, agentId),
        actor: who.userId,
        ...(options.authorizeStoreRevocation
          ? { authorizeStoreRelease: (agentId) => options.authorizeStoreRevocation!(who, agentId) }
          : {})
      });
      return reply.code(replayed ? 200 : 201).send(toRevocationView(revocation));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agent-installations', async (request) => {
    const who = await resolveActor(request);
    const installations = await lifecycle.listInstallations(who.tenantId);
    return installations.map(toInstallationView);
  });

  app.post('/api/v1/agent-installations', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { agentId?: string; releaseId?: string };
    try {
      if (!body.agentId?.trim() || !body.releaseId?.trim())
        throw new AgentPlatformError('agent_invalid', 'agentId and releaseId are required');
      await requireUnmanaged(who.tenantId, body.agentId);
      const installation = await lifecycle.install({
        tenantId: who.tenantId,
        agentId: body.agentId,
        releaseId: body.releaseId,
        actor: who.userId
      });
      return reply.code(201).send(toInstallationView(installation));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/agent-installations/uninstall', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const agentId = queryOf(request, 'agentId');
      await requireUnmanaged(who.tenantId, agentId);
      const installation = await lifecycle.uninstall({
        tenantId: who.tenantId,
        agentId,
        actor: who.userId
      });
      return toInstallationView(installation);
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  /**
   * T7 用于会话 / 更新使用配置: the caller's OWN formal configuration in one
   * action — private (audience 'personal') stable release + installation pin.
   * Never creates a store listing; re-activating a revision replays, and
   * activating a new revision moves the pin (new submissions pick it up,
   * in-flight runs keep their sealed bindings).
   */
  app.post('/api/v1/agents/personal-use-activation', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { agentId?: string; revisionId?: string };
    try {
      if (!body.agentId?.trim() || !body.revisionId?.trim())
        throw new AgentPlatformError('agent_invalid', 'agentId and revisionId are required');
      await requireUnmanaged(who.tenantId, body.agentId);
      const { release, installation, replayed } = await lifecycle.activateForPersonalUse({
        tenantId: who.tenantId,
        agentId: body.agentId,
        revisionId: body.revisionId,
        actor: who.userId
      });
      return reply
        .code(replayed ? 200 : 201)
        .send({ release: toReleaseView(release), installation: toInstallationView(installation) });
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  /**
   * T7 instant A2A deactivation (0226): the runtime exposure switch. Takes
   * effect on the next card listing / read-card / submit; in-flight runs keep
   * their sealed bindings.
   */
  app.post('/api/v1/agents/a2a-settings', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as { agentId?: string; enabled?: boolean };
    try {
      if (!body.agentId?.trim() || typeof body.enabled !== 'boolean')
        throw new AgentPlatformError('agent_invalid', 'agentId and enabled (boolean) are required');
      const agent = await lifecycle.setA2ADisabled({
        tenantId: who.tenantId,
        agentId: body.agentId,
        disabled: !body.enabled,
        actor: who.userId
      });
      return { agentId: agent.id, a2aEnabled: !agent.a2aDisabled };
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  /** Published-config resolution probe (the same authority P02/P05 consume). */
  app.get('/api/v1/agents/published-config', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    try {
      const resolved = await lifecycle.resolvePublishedConfig({
        personalUseBy: who.userId,
        tenantId: who.tenantId,
        agentId: queryOf(request, 'agentId'),
        ...(query['channel'] !== undefined ? { channel: query['channel'] as ReleaseChannel } : {})
      });
      return {
        release: toReleaseView(resolved.release),
        revision: {
          id: resolved.revision.id,
          revisionDigest: resolved.revision.revisionDigest,
          behaviorDigest: resolved.revision.behaviorDigest
        },
        canonicalSpec: resolved.canonicalSpec
      };
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });
}
