import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AutomationError,
  commandSchema,
  type AutomationActor,
  type AutomationCreationSession,
  type AutomationTask,
  type AutomationHost
} from './index.js';

const id = z.string().trim().min(1).max(256);
const limit = z.coerce.number().int().min(1).max(200).optional();
const listQuery = z.strictObject({ limit, includePaused: z.enum(['true', 'false']).optional() });
const runsQuery = z.strictObject({ limit, taskId: id.optional(), runId: id.optional() });
const taskQuery = z.strictObject({ id });
const enablement = z.strictObject({
  id,
  enabled: z.boolean(),
  expectedVersion: z.number().int().positive().optional(),
  expectedDefinitionDigest: z.string().optional()
});

export interface AutomationRouteOptions {
  withActiveProject?(
    actor: AutomationActor,
    projectId: string,
    commit: () => Promise<AutomationTask>
  ): Promise<AutomationTask>;
  creationSessions?(
    request: FastifyRequest,
    actor: AutomationActor,
    taskIds: readonly string[]
  ): Promise<ReadonlyMap<string, AutomationCreationSession>>;
  service?: AutomationHost | null;
  currentService?: () => AutomationHost | null;
  resolveActors?(request: FastifyRequest): readonly AutomationActor[];
  resolveActor(request: FastifyRequest): AutomationActor | null;
}

/** Original frontend contracts over the same authenticated, owner-scoped service. */
export function registerAutomationRoutes(
  app: FastifyInstance,
  options: AutomationRouteOptions
): void {
  const route =
    (
      action: (
        request: FastifyRequest,
        actor: AutomationActor,
        service: AutomationHost
      ) => Promise<unknown>
    ) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const actor = options.resolveActor(request);
      if (!actor)
        return reply.code(401).send({
          error: { code: 'authentication_required', message: 'Authentication is required.' }
        });
      const service = options.currentService ? options.currentService() : options.service;
      if (!service || service.available === false)
        return reply.code(503).send({
          error: {
            code: 'automation_unavailable',
            message: 'Automation execution is unavailable.'
          }
        });
      try {
        return await action(request, actor, service);
      } catch (error) {
        if (error instanceof AutomationError)
          return reply
            .code(error.status)
            .send({ error: { code: error.code, message: error.message, requestId: request.id } });
        if (error instanceof z.ZodError)
          return reply.code(400).send({
            error: {
              code: 'invalid_request',
              message: 'Invalid automation request.',
              requestId: request.id
            }
          });
        throw error;
      }
    };
  async function write(
    actor: AutomationActor,
    service: AutomationHost,
    command: z.infer<typeof commandSchema>,
    taskId?: string
  ) {
    const projectId = command.projectId;
    if (
      projectId &&
      (!taskId || !command.patchFields || command.patchFields.includes('projectId'))
    ) {
      return service.write(actor, command, taskId, (commit) => {
        if (!options.withActiveProject)
          throw new AutomationError(
            'project_not_accessible',
            403,
            '所属项目不可用，请检查项目状态与访问权限。'
          );
        return options.withActiveProject(actor, projectId, commit);
      });
    }
    return service.write(actor, command, taskId);
  }
  app.get(
    '/api/v1/automation-tasks',
    route(async (request, actor, service) => {
      const query = listQuery.parse(request.query);
      const subjects = options.resolveActors?.(request) ?? [];
      const actors = (subjects.length ? subjects : [actor]).filter((subject) => subject.tenantId);
      const pages = await Promise.all(
        actors.map((subject) => service.list(subject, query.limit, query.includePaused !== 'false'))
      );
      const data = pages
        .flat()
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
        .slice(0, query.limit ?? 50);
      const sessions = await Promise.all(
        actors.map((subject) => {
          const ids = data
            .filter(
              (task) =>
                task.source === 'conversation' &&
                task.tenantId === subject.tenantId &&
                task.ownerUserId === subject.userId
            )
            .map((task) => task.id);
          return ids.length ? options.creationSessions?.(request, subject, ids) : undefined;
        })
      );
      const creationSessions = new Map(sessions.flatMap((session) => [...(session ?? [])]));
      return {
        data: data.map((task) => {
          const creationSession = creationSessions.get(task.id);
          return creationSession ? { ...task, creationSession } : task;
        })
      };
    })
  );
  app.get(
    '/api/v1/automation-tasks/resources',
    route(async (_request, actor, service) => ({
      data: await service.listResources(actor)
    }))
  );
  app.get(
    '/api/v1/automation-tasks/write-result',
    route(async (request, actor, service) => {
      const query = z.strictObject({ idempotencyKey: id }).parse(request.query);
      const task = await service.findWrite(actor, query.idempotencyKey);
      return task ? { task } : {};
    })
  );
  app.get(
    '/api/v1/automation-tasks/detail',
    route(async (request, actor, service) => service.get(actor, taskQuery.parse(request.query).id))
  );
  app.get(
    '/api/v1/automation-runs',
    route(async (request, actor, service) => {
      const query = runsQuery.parse(request.query);
      if (query.taskId)
        return { data: await service.listRuns(actor, query.taskId, query.limit, query.runId) };
      const pages = await Promise.all(
        (options.resolveActors?.(request)?.length ? options.resolveActors(request) : [actor])
          .filter((subject) => subject.tenantId)
          .map((subject) => service.listRuns(subject, undefined, query.limit, query.runId))
      );
      return {
        data: pages
          .flat()
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
          .slice(0, query.limit ?? 50)
      };
    })
  );
  app.post(
    '/api/v1/automation-tasks',
    route(async (request, actor, service) =>
      write(actor, service, commandSchema.parse(request.body))
    )
  );
  app.post(
    '/api/v1/automation-tasks/update',
    route(async (request, actor, service) => {
      const { id: taskId, ...body } = commandSchema.extend({ id }).parse(request.body);
      return write(actor, service, body, taskId);
    })
  );
  app.post(
    '/api/v1/automation-tasks/enablement',
    route(async (request, actor, service) => {
      const body = enablement.parse(request.body);
      return service.setEnabled(actor, body.id, body.enabled, {
        ...(body.expectedDefinitionDigest
          ? { expectedDefinitionDigest: body.expectedDefinitionDigest }
          : {})
      });
    })
  );
  app.post(
    '/api/v1/automation-tasks/delete',
    route(async (request, actor, service) => {
      const body = taskQuery
        .extend({ expectedDefinitionDigest: z.string().min(1).max(256).optional() })
        .parse(request.body);
      const canceledInFlight = await service.delete(actor, body.id, body.expectedDefinitionDigest);
      // B08 additive fact: in-flight admitted occurrences whose native Runs
      // received a durable stop by this delete (best effort; never blocks it).
      return { deleted: true, id: body.id, canceledInFlight };
    })
  );
}
