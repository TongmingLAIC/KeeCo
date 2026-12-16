import type { MonitorService } from '@keeco/monitor';
import { reportedCosts } from '@keeco/usage';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { HostPrincipal, StoredHost } from './host.js';
import { PluginUnavailableError } from './plugin-errors.js';
import {
  sessionApplicationFailureOf,
  sessionApplicationFor,
  type SessionHttpApplication
} from './session-application-policy.js';
import { readAgentPerformance } from './storage/agent-performance.js';
import { readAgentTimeline } from './storage/agent-timeline.js';

export interface AgentMonitorAccess {
  monitor: Pick<MonitorService, 'performance' | 'timeline'>;
  /** A read must finish under the same active installation that admitted it. */
  admit(actor: HostPrincipal): Promise<(() => Promise<void>) | null>;
}

const cursor = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,256}$/)
  .optional();
const query = z.strictObject({ days: z.enum(['1', '7', '30']).default('7'), cursor });
const timeline = z.strictObject({ cursor });
const run = z.strictObject({ runId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });

export function registerAgentMonitor(
  app: FastifyInstance,
  host: Pick<StoredHost, 'principal' | 'permits' | 'engine' | 'workspaceId'>,
  session: SessionHttpApplication,
  access: AgentMonitorAccess
) {
  async function authorized<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    read: (actor: HostPrincipal, includeUsage: boolean) => Promise<T | null>
  ) {
    reply.header('Cache-Control', 'private, no-store');
    const actor = host.principal(request);
    const deny = () => reply.code(403).send({ error: { code: 'permission_denied' } });
    if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
    if (!(await host.permits(actor, 'workspace.access'))) return deny();
    try {
      const check = await access.admit(actor);
      if (!check) throw new PluginUnavailableError('Monitor');
      const includeUsage = await host.permits(actor, 'usage.view_self');
      const snapshot = await sessionApplicationFor(session, request).withPermissions(
        actor,
        ['sessions.read'],
        () => read(actor, includeUsage)
      );
      if (
        !(await host.permits(actor, 'workspace.access')) ||
        (includeUsage && !(await host.permits(actor, 'usage.view_self')))
      )
        return deny();
      await check();
      if (snapshot === null) return reply.code(404).send({ error: { code: 'run_not_found' } });
      return snapshot;
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === 'invalid_monitor_cursor' || error.message === 'invalid_query')
      )
        return reply.code(400).send({ error: { code: error.message } });
      if (error instanceof PluginUnavailableError)
        return reply
          .code(503)
          .send({ error: { code: error.code, message: error.pluginPublicMessage } });
      const failure = sessionApplicationFailureOf(error);
      if (failure)
        return reply
          .code(failure.status)
          .send({ error: { code: failure.code, message: failure.message } });
      if ((error as { statusCode?: number })?.statusCode === 403) return deny();
      throw error;
    }
  }
  const base = '/api/v1/agent-activity/monitor';
  app.get(base, (request, reply) =>
    authorized(request, reply, async (actor, includeUsage) => {
      const parsed = query.safeParse(request.query);
      if (!parsed.success) throw new Error('invalid_query');
      const { days, cursor } = parsed.data;
      return access.monitor.performance({
        days: Number(days) as 1 | 7 | 30,
        ...(cursor ? { cursor } : {}),
        read: (scope) =>
          readAgentPerformance(host.engine, actor, host.workspaceId, { ...scope, includeUsage }),
        sumCosts: reportedCosts
      });
    })
  );
  app.get(base + '/:runId/timeline', (request, reply) =>
    authorized(request, reply, async (actor, includeUsage) => {
      const params = run.safeParse(request.params);
      const parsed = timeline.safeParse(request.query);
      if (!parsed.success || !params.success) throw new Error('invalid_query');
      const { cursor } = parsed.data;
      return access.monitor.timeline((limit) =>
        readAgentTimeline(host.engine, actor, host.workspaceId, {
          runId: params.data.runId,
          limit,
          includeUsage,
          ...(cursor ? { cursor } : {})
        })
      );
    })
  );
}
