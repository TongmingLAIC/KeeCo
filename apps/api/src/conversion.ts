import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CONVERSION_ERROR_STATUS,
  ConversionError,
  type ConversionActor,
  type ConversionJob,
  type ConversionService,
  type ExperienceSnapshot
} from '@keeco/conversion';

/**
 * P21e legacy-interface adapter for the capability-conversion domain: the
 * self-scope surface (create / list / detail / experience preview / cancel)
 * and the runtime-scope variant (plus the legacy `agent.manage` permission
 * gate). Behavior mirrors the legacy Go transport: principal from the session
 * (never the body), strict single-JSON bodies capped at 1 MiB, the legacy
 * RFC-9457 problem envelope, 201 create, `{data: [...]}` list, camelCase job
 * views with optional fields omitted when empty.
 */

export interface ConversionRoutesOptions {
  service: ConversionService;
  /** Session→actor mapping from the composition root; null/absent principal
   * resolves to an anonymous actor and the surface answers 401. */
  resolveActor?: (request: FastifyRequest) => ConversionActor | null;
  /**
   * Legacy runtime-scope permission gate (`agent.manage`). When absent the
   * runtime routes still mount but answer 503 — an unavailable authority is a
   * rejection, never an implicit allow.
   */
  authorizeRuntime?: (actor: ConversionActor) => Promise<'allow' | 'deny'>;
}

/** Legacy body cap: 1 MiB of JSON. */
const BODY_LIMIT = 1 << 20;

const ANONYMOUS: ConversionActor = { tenantId: '', userId: '' };

function actorOf(options: ConversionRoutesOptions, request: FastifyRequest): ConversionActor {
  return options.resolveActor?.(request) ?? ANONYMOUS;
}

/** Legacy problem envelope: `error` duplicates `detail` (message + [code]) as
 * the string the old client's readErrorMessage expects. */
function problem(
  reply: FastifyReply,
  request: FastifyRequest,
  error: ConversionError
): FastifyReply {
  const status = CONVERSION_ERROR_STATUS[error.kind];
  const detail = `${error.message} [${error.code}]`;
  return reply.code(status).send({
    type: 'about:blank',
    title: error.message,
    status,
    code: error.code,
    detail,
    error: detail,
    requestId: request.id
  });
}

function invalidRequest(reply: FastifyReply, request: FastifyRequest): FastifyReply {
  return problem(
    reply,
    request,
    new ConversionError('invalid', 'conversion_request_invalid', '请求无效。')
  );
}

const createBodySchema = z.strictObject({
  targetKind: z.string(),
  prompt: z.string(),
  attachmentIds: z.array(z.string()).optional(),
  sandboxId: z.string().optional(),
  serviceName: z.string().optional(),
  idempotencyKey: z.string().optional(),
  experience: z.strictObject({ matterId: z.string(), expectedDigest: z.string() }).optional()
});

const cancelBodySchema = z.strictObject({ id: z.string().optional() });

function queryParam(request: FastifyRequest, name: string): string {
  const query = request.query as Record<string, string | string[] | undefined>;
  const value = query[name];
  return typeof value === 'string' ? value.trim() : '';
}

function experienceDto(snapshot: ExperienceSnapshot) {
  return {
    version: snapshot.version,
    id: snapshot.id,
    digest: snapshot.digest,
    tenantId: snapshot.tenantId,
    ownerUserId: snapshot.ownerUserId,
    matterId: snapshot.matterId,
    rowVersion: snapshot.rowVersion,
    factRevision: snapshot.factRevision,
    title: snapshot.title,
    description: snapshot.description,
    memory: snapshot.memory,
    memoryRevision: snapshot.memoryRevision,
    goals: snapshot.goals.map((goal) => ({
      goalId: goal.goalId,
      runId: goal.runId,
      checkpointVersion: goal.checkpointVersion,
      goalRevision: goal.goalRevision,
      goalDigest: goal.goalDigest,
      bindingId: goal.bindingId,
      bindingRevision: goal.bindingRevision,
      bindingDigest: goal.bindingDigest,
      criteria: [...goal.criteria]
    })),
    acceptance: {
      eventId: snapshot.acceptance.eventId,
      sequence: snapshot.acceptance.sequence,
      actorId: snapshot.acceptance.actorId,
      occurredAt: snapshot.acceptance.occurredAt.toISOString(),
      summary: snapshot.acceptance.summary,
      evidenceRefs: [...snapshot.acceptance.evidenceRefs]
    }
  };
}

/** Legacy jobView: fixed fields always present, optional fields omitted when
 * empty, timestamps RFC3339 UTC. */
function jobDto(job: ConversionJob) {
  const view: Record<string, unknown> = {
    id: job.id,
    targetKind: job.targetKind,
    status: job.status,
    prompt: job.prompt,
    events: job.events.map((event) => {
      const item: Record<string, unknown> = {
        kind: event.kind,
        seq: event.seq,
        terminal: event.terminal,
        occurredAt: event.occurredAt.toISOString()
      };
      if (event.runId !== '') item['runId'] = event.runId;
      if (event.taskId !== '') item['taskId'] = event.taskId;
      if (event.agentId !== '') item['agentId'] = event.agentId;
      if (event.text !== '') item['text'] = event.text;
      if (event.toolName !== '') item['toolName'] = event.toolName;
      if (event.filePath !== '') item['filePath'] = event.filePath;
      return item;
    }),
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString()
  };
  if (job.taskId !== '') view['taskId'] = job.taskId;
  if (job.experience !== null) view['experience'] = experienceDto(job.experience);
  if (job.runId !== '') view['runId'] = job.runId;
  if (job.agentId !== '') view['agentId'] = job.agentId;
  if (job.collaborationId !== '') view['collaborationId'] = job.collaborationId;
  if (job.grantId !== '') view['grantId'] = job.grantId;
  if (job.route !== '') view['route'] = job.route;
  if (job.reasonCode !== '') view['reasonCode'] = job.reasonCode;
  if (job.policyRevisionId !== '') view['policyRevisionId'] = job.policyRevisionId;
  if (job.policyDigest !== '') view['policyDigest'] = job.policyDigest;
  if (job.agentSlotBindingRef !== '') view['agentSlotBindingRef'] = job.agentSlotBindingRef;
  if (job.authoringPluginKey !== '') view['authoringPluginKey'] = job.authoringPluginKey;
  const external = job.externalExecution;
  if (
    external.taskId !== '' ||
    external.runId !== '' ||
    external.queueId !== '' ||
    external.traceId !== ''
  ) {
    view['externalExecution'] = {
      taskId: external.taskId,
      queueId: external.queueId,
      runId: external.runId,
      traceId: external.traceId
    };
  }
  if (job.resultText !== '') view['resultText'] = job.resultText;
  if (job.sandboxId !== '') view['sandboxId'] = job.sandboxId;
  if (job.serviceName !== '') view['serviceName'] = job.serviceName;
  if (job.productId !== '') view['productId'] = job.productId;
  if (job.productName !== '') view['productName'] = job.productName;
  if (job.productRevision !== '') view['productRevision'] = job.productRevision;
  if (job.writeReceipt.operationId !== '') {
    const receipt: Record<string, unknown> = {
      operationId: job.writeReceipt.operationId,
      idempotencyKey: job.writeReceipt.idempotencyKey
    };
    if (job.writeReceipt.definitionDigest !== '') {
      receipt['definitionDigest'] = job.writeReceipt.definitionDigest;
    }
    if (job.writeReceipt.occurredAt !== null) {
      receipt['occurredAt'] = job.writeReceipt.occurredAt.toISOString();
    }
    view['writeReceipt'] = receipt;
  }
  if (job.lastError !== '') view['lastError'] = job.lastError;
  return view;
}

export function registerConversionRoutes(
  app: FastifyInstance,
  options: ConversionRoutesOptions
): void {
  const { service } = options;

  // Encapsulated scope: body-parse/oversize failures answer the legacy
  // conversion_request_invalid problem instead of the default fastify JSON.
  void app.register(async (scope) => {
    scope.setErrorHandler((error, request, reply) => {
      const code = (error as { code?: string }).code ?? '';
      if (code.startsWith('FST_ERR_CTP') || code === 'FST_ERR_VALIDATION') {
        return invalidRequest(reply, request);
      }
      if (error instanceof ConversionError) return problem(reply, request, error);
      const detail = 'Internal error. [internal_error]';
      return reply.code(500).send({
        type: 'about:blank',
        title: '服务暂时异常，请稍后重试。',
        status: 500,
        code: 'internal_error',
        detail,
        error: detail,
        requestId: request.id
      });
    });

    const createHandler = async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = createBodySchema.safeParse(request.body);
      if (!parsed.success) return invalidRequest(reply, request);
      const job = await service.create(actorOf(options, request), {
        targetKind: parsed.data.targetKind,
        prompt: parsed.data.prompt,
        attachmentIds: parsed.data.attachmentIds ?? [],
        sandboxId: parsed.data.sandboxId ?? '',
        serviceName: parsed.data.serviceName ?? '',
        idempotencyKey: parsed.data.idempotencyKey ?? '',
        experience: parsed.data.experience ?? null
      });
      return reply.code(201).send(jobDto(job));
    };

    const listHandler = async (request: FastifyRequest, reply: FastifyReply) => {
      const jobs = await service.listJobs(actorOf(options, request), 50);
      return reply.send({ data: jobs.map(jobDto) });
    };

    const detailHandler = async (request: FastifyRequest, reply: FastifyReply) => {
      const job = await service.getJob(actorOf(options, request), queryParam(request, 'id'));
      return reply.send(jobDto(job));
    };

    const cancelHandler = async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = cancelBodySchema.safeParse(request.body);
      if (!parsed.success) return invalidRequest(reply, request);
      const id = parsed.data.id?.trim() ?? '';
      const job = await service.cancel(
        actorOf(options, request),
        id === '' ? queryParam(request, 'id') : id
      );
      return reply.send(jobDto(job));
    };

    const experienceHandler = async (request: FastifyRequest, reply: FastifyReply) => {
      const snapshot = await service.previewExperience(
        actorOf(options, request),
        queryParam(request, 'matterId')
      );
      return reply.send(experienceDto(snapshot));
    };

    // Self scope (legacy /api/self/v1/conversion-jobs*).
    scope.post('/api/self/v1/conversion-jobs', { bodyLimit: BODY_LIMIT }, createHandler);
    scope.get('/api/self/v1/conversion-jobs', listHandler);
    scope.get('/api/self/v1/conversion-jobs/detail', detailHandler);
    scope.get('/api/self/v1/conversion-jobs/experience', experienceHandler);
    scope.post('/api/self/v1/conversion-jobs/cancel', { bodyLimit: BODY_LIMIT }, cancelHandler);

    // Runtime scope (legacy /api/runtime/v1/conversion-jobs*, agent.manage).
    void scope.register(async (runtime) => {
      runtime.addHook('preHandler', async (request, reply) => {
        const actor = actorOf(options, request);
        if (actor.tenantId.trim() === '' || actor.userId.trim() === '') {
          return problem(
            reply,
            request,
            new ConversionError('unauthenticated', 'authentication_required', '请先登录。')
          );
        }
        if (!options.authorizeRuntime) {
          return problem(
            reply,
            request,
            new ConversionError(
              'unavailable',
              'conversion_runtime_unbound',
              '运行时权限服务暂不可用，请稍后重试。'
            )
          );
        }
        const decision = await options.authorizeRuntime(actor);
        if (decision !== 'allow') {
          return problem(
            reply,
            request,
            new ConversionError('forbidden', 'conversion_runtime_unbound', '没有执行此操作的权限。')
          );
        }
        return undefined;
      });
      runtime.post('/api/runtime/v1/conversion-jobs', { bodyLimit: BODY_LIMIT }, createHandler);
      runtime.get('/api/runtime/v1/conversion-jobs', listHandler);
      runtime.get('/api/runtime/v1/conversion-jobs/detail', detailHandler);
      runtime.post(
        '/api/runtime/v1/conversion-jobs/cancel',
        { bodyLimit: BODY_LIMIT },
        cancelHandler
      );
    });
  });
}
