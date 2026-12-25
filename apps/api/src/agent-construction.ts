import {
  AgentPlatformError,
  adapterForKind,
  type ArtifactRevision,
  type ConstructionRun,
  type ConstructionRunSummary,
  type ConstructionService,
  type ConstructionSource,
  type ConstructionSourceRequest,
  type NativeAgentBuildService,
  type ResolutionItem
} from '@keeco/agent-platform';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/**
 * Construction (build plane) REST surface. Paths and wire
 * shapes follow the legacy frontend contract
 * (`/api/v1/agents/construction-runs*`):
 * - `POST /construction-runs?agentId=` starts a run for any of the supported source
 *   kinds (202; idempotent replay returns the existing run);
 * - `POST /construction-runs/list` and `GET /construction-runs/detail` are the
 *   read surface (detail assembles resolution items, the recorded source and
 *   the artifact inspection report);
 * - `GET /construction-runs/output` is the build-log stream and
 *   `POST /build-environment/diagnostics` the builder health probe; this
 *   profile ships no sandbox reader, so both fail bounded with the legacy
 *   503 codes instead of fabricating chunks;
 */

export interface AgentConstructionRouteOptions {
  construction: ConstructionService;
  nativeBuild: NativeAgentBuildService;
  resolveActor: (
    request: FastifyRequest
  ) =>
    | { tenantId: string; userId: string; admin: boolean }
    | Promise<{ tenantId: string; userId: string; admin: boolean }>;
}

const ERROR_STATUS: Record<string, number> = {
  agent_invalid: 400,
  agent_spec_not_valid: 422,
  native_build_forbidden: 403,
  native_build_too_large: 413,
  native_build_artifact_conflict: 422,
  native_graph_invalid: 422,
  native_execution_unsupported: 422,
  native_artifact_invalid: 422,
  agent_not_found: 404,
  agent_draft_not_found: 404,
  construction_not_found: 404,
  construction_invalid: 400,
  construction_source_invalid: 422,
  construction_candidate_ineligible: 422,
  construction_draft_version_conflict: 409,
  construction_idempotency_conflict: 409,
  construction_execution_conflict: 409,
  construction_source_snapshot_binding_conflict: 409,
  source_snapshot_binding_conflict: 409,
  construction_unavailable: 503,
  construction_output_unavailable: 503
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
  if (!(error instanceof AgentPlatformError)) return false;
  fail(reply, request, ERROR_STATUS[error.code] ?? 500, error.code, error.message);
  return true;
}

function queryOf(request: FastifyRequest, field: string): string {
  const query = request.query as Record<string, string | undefined>;
  const value = query[field]?.trim();
  if (!value) throw new AgentPlatformError('construction_invalid', `${field} query is required`);
  return value;
}

/** Stable diagnostic codes: lastErrorCode first, then item codes, de-duplicated. */
function diagnosticCodes(run: ConstructionRun, items: readonly ResolutionItem[]): string[] {
  const codes: string[] = [];
  const seen = new Set<string>();
  const push = (code: string): void => {
    const trimmed = code.trim();
    if (trimmed === '' || seen.has(trimmed)) return;
    seen.add(trimmed);
    codes.push(trimmed);
  };
  if (run.lastErrorCode !== null) push(run.lastErrorCode);
  for (const item of items) push(item.code);
  return codes;
}

function toResolutionItemView(item: ResolutionItem) {
  return {
    code: item.code,
    path: item.path,
    sourceElementId: item.sourceElementId,
    message: item.message
  };
}

function toSourceView(source: ConstructionSource) {
  return { kind: source.kind, version: source.version };
}

function toArtifactInspectionView(revision: ArtifactRevision) {
  return {
    revisionDigest: revision.revisionDigest,
    artifactReference: revision.artifactReference,
    artifactDigest: revision.artifactDigest,
    policyRevision: revision.policyRevision,
    builderIdentity: revision.builderIdentity,
    createdAt: revision.createdAt.toISOString(),
    checks: revision.inspectionChecks.map((check) => ({ ...check }))
  };
}

interface RunViewExtras {
  readonly sourceKind?: ConstructionRunSummary['sourceKind'];
  readonly resolutionItems?: readonly ResolutionItem[];
  readonly artifactInspection?: ArtifactRevision | null;
  readonly source?: ConstructionSource;
}

function toRunView(run: ConstructionRun, extras: RunViewExtras = {}) {
  const items = extras.resolutionItems ?? [];
  return {
    id: run.id,
    agentId: run.agentId,
    ...(extras.sourceKind !== undefined ? { sourceKind: extras.sourceKind } : {}),
    status: run.status,
    ...(run.candidateId !== null ? { candidateId: run.candidateId } : {}),
    diagnosticCodes: diagnosticCodes(run, items),
    resolutionItems: items.map(toResolutionItemView),
    version: run.version,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
    ...(extras.artifactInspection
      ? { artifactInspection: toArtifactInspectionView(extras.artifactInspection) }
      : {}),
    ...(extras.source !== undefined ? { source: toSourceView(extras.source) } : {})
  };
}

export function registerAgentConstructionRoutes(
  app: FastifyInstance,
  options: AgentConstructionRouteOptions
): void {
  const { construction, nativeBuild, resolveActor } = options;

  app.post('/api/v1/agents/construction-runs', async (request, reply) => {
    const who = await resolveActor(request);
    const body = (request.body ?? {}) as {
      expectedDraftVersion?: number;
      idempotencyKey?: string;
      source?: ConstructionSourceRequest;
    };
    try {
      if (typeof body.expectedDraftVersion !== 'number' || !body.source) {
        throw new AgentPlatformError(
          'construction_invalid',
          'expectedDraftVersion and source are required'
        );
      }
      if (!adapterForKind(body.source.kind)) {
        throw new AgentPlatformError(
          'construction_source_invalid',
          'construction source adapter is unavailable'
        );
      }
      if (body.source.kind === 'native') {
        const source = body.source;
        if (
          source.version !== 'native/v1' ||
          !source.native ||
          typeof source.native !== 'object' ||
          Array.isArray(source.native) ||
          Object.keys(source.native).length !== 0 ||
          Object.keys(source).some((key) => !['kind', 'version', 'native'].includes(key))
        )
          throw new AgentPlatformError(
            'construction_source_invalid',
            'native/v1 requires an empty native envelope; source comes from the versioned draft'
          );
        const result = await nativeBuild.construct(who, {
          agentId: queryOf(request, 'agentId'),
          expectedDraftVersion: body.expectedDraftVersion,
          idempotencyKey: body.idempotencyKey ?? ''
        });
        return reply.code(result.replayed ? 200 : 202).send(toRunView(result.run));
      }
      if (!who.admin)
        return fail(
          reply,
          request,
          403,
          'construction_unauthorized',
          'Tenant admin scope required for external construction'
        );
      const { run, replayed } = await construction.startConstruction(
        { tenantId: who.tenantId, userId: who.userId },
        {
          agentId: queryOf(request, 'agentId'),
          expectedDraftVersion: body.expectedDraftVersion,
          idempotencyKey: body.idempotencyKey ?? '',
          source: body.source
        }
      );
      return reply.code(replayed ? 200 : 202).send(toRunView(run));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.post('/api/v1/agents/construction-runs/list', async (request, reply) => {
    const who = await resolveActor(request);
    const query = request.query as Record<string, string | undefined>;
    try {
      const rawLimit = query['limit'];
      const limit = rawLimit === undefined ? 20 : Number.parseInt(rawLimit, 10);
      if (!Number.isFinite(limit)) {
        throw new AgentPlatformError('construction_invalid', 'limit query is invalid');
      }
      const summaries = await construction.listConstructions(
        who.tenantId,
        queryOf(request, 'agentId'),
        query['sourceKind'],
        limit
      );
      return summaries.map((summary) => toRunView(summary.run, { sourceKind: summary.sourceKind }));
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  app.get('/api/v1/agents/construction-runs/detail', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const agentId = queryOf(request, 'agentId');
      const runId = queryOf(request, 'runId');
      const run = await construction.getConstruction(who.tenantId, agentId, runId);
      const [resolutionItems, artifactInspection, source] = await Promise.all([
        construction.listResolutionItems(who.tenantId, agentId, runId),
        construction.getArtifactInspection(who.tenantId, agentId, runId),
        construction.getConstructionSource(who.tenantId, agentId, runId)
      ]);
      return toRunView(run, { resolutionItems, artifactInspection, source });
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  /**
   * Build-log stream. No BuildOutputReader adapter exists in this profile;
   * fail bounded with the legacy code (503) rather than fabricating chunks.
   */
  app.get('/api/v1/agents/construction-runs/output', async (request, reply) => {
    const who = await resolveActor(request);
    try {
      const agentId = queryOf(request, 'agentId');
      const runId = queryOf(request, 'runId');
      await construction.getConstruction(who.tenantId, agentId, runId);
      throw new AgentPlatformError(
        'construction_output_unavailable',
        'Construction output is unavailable.'
      );
    } catch (error) {
      if (sendError(error, request, reply)) return reply;
      throw error;
    }
  });

  /**
   * Builder health probe. No sandbox diagnostics reader exists in this
   * profile; fail bounded with the legacy code (503).
   */
  app.post('/api/v1/build-environment/diagnostics', async (request, reply) => {
    await resolveActor(request);
    return fail(
      reply,
      request,
      503,
      'build_environment_diagnostics_unavailable',
      'Build environment diagnostics are unavailable.'
    );
  });
}
