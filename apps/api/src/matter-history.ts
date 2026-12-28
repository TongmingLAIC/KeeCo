import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  MatterError,
  type CollaborationMatterBinding,
  type Matter,
  type MatterActor,
  type MatterEvent,
  type MatterFact,
  type MatterMemberRecord,
  type MatterMemoryView,
  type MatterHistoryReader,
  type MatterStats,
  type MatterSummary,
  type MatterWorkspaceFields
} from '@keeco/legacy-history';

export interface MatterRouteOptions {
  service: MatterHistoryReader;
  resolveActor: (request: FastifyRequest) => MatterActor;
}

const ERROR_STATUS: Record<string, number> = {
  matter_invalid: 400,
  constraint_violation: 400,
  resource_not_found: 404,
  matter_memory_edit_forbidden: 403,
  matter_collaboration_entry_unavailable: 403,
  matter_conflict: 409,
  resource_conflict: 409,
  reference_conflict: 409,
  matter_completion_blocked: 409,
  matter_capture_request_conflict: 409,
  matter_collaboration_entry_busy: 409,
  matter_unavailable: 503,
  transaction_retry_required: 503,
  query_canceled: 503,
  database_error: 500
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

function sendError(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  if (error instanceof MatterError) {
    fail(reply, request, ERROR_STATUS[error.code] ?? 500, error.code, error.message);
    return;
  }
  fail(reply, request, 503, 'matter_unavailable', '事项服务暂不可用。');
}

function queryInt(request: FastifyRequest, key: string, fallback: number): number {
  const raw = (request.query as Record<string, string | undefined>)[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0)
    throw new MatterError('matter_invalid', '事项请求无效。');
  return value;
}

function principalWire(item: { type: string; id: string }): Record<string, unknown> {
  return { type: item.type, id: item.id };
}

function matterWire(item: Matter): Record<string, unknown> {
  return {
    matterId: item.id,
    kind: item.kind,
    title: item.title,
    description: item.description,
    factRevision: item.factRevision,
    accountableOwner: principalWire(item.accountableOwner),
    businessObjectRefs: [...item.businessObjectRefs],
    policyRefs: [...item.policyRefs],
    closurePolicyRef: item.closurePolicyRef,
    state: item.state,
    rowVersion: item.rowVersion,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString()
  };
}

function workspaceWire(fields: MatterWorkspaceFields): Record<string, unknown> {
  return {
    priority: fields.priority || 'normal',
    external: fields.external,
    tags: fields.tags ?? [],
    dueAt: fields.dueAt ? fields.dueAt.toISOString() : null,
    stages: fields.stages.map((stage) => ({
      key: stage.key,
      label: stage.label,
      state: stage.state
    })),
    stageKey: fields.stageKey
  };
}

function aggregatesWire(aggregates: MatterSummary['aggregates']): Record<string, unknown> {
  const view: Record<string, unknown> = {
    discussionCount: aggregates.discussionCount,
    openTodoCount: aggregates.openTodoCount,
    pendingDecisionCount: aggregates.pendingDecisionCount,
    memberCount: aggregates.memberCount,
    members: aggregates.members.map((member) => ({
      id: member.id,
      displayName: member.displayName,
      role: member.role
    }))
  };
  if (aggregates.latestProgress) {
    view['latestProgress'] = {
      type: aggregates.latestProgress.type,
      actorName: aggregates.latestProgress.actorName,
      summary: aggregates.latestProgress.summary,
      at: aggregates.latestProgress.at.toISOString()
    };
  }
  return view;
}

function summaryWire(item: MatterSummary): Record<string, unknown> {
  return {
    ...matterWire(item.matter),
    ownerDisplayName: item.ownerDisplayName,
    workspace: workspaceWire(item.workspace),
    aggregates: aggregatesWire(item.aggregates)
  };
}

function memberWire(item: MatterMemberRecord): Record<string, unknown> {
  return {
    matterId: item.matterId,
    principal: principalWire(item.principal),
    role: item.role,
    status: item.status,
    addedBy: principalWire(item.addedBy),
    joinedAt: item.joinedAt.toISOString(),
    leftAt: item.leftAt ? item.leftAt.toISOString() : null,
    rowVersion: item.rowVersion
  };
}

function bindingWire(item: CollaborationMatterBinding): Record<string, unknown> {
  return {
    bindingId: item.id,
    collaborationId: item.collaborationId,
    matterId: item.matterId,
    createdBy: principalWire(item.createdBy),
    createdAt: item.createdAt.toISOString()
  };
}

function memoryWire(view: MatterMemoryView): Record<string, unknown> {
  return {
    matterId: view.memory.matterId,
    text: view.memory.text,
    revision: view.memory.revision,
    updatedBy: view.memory.updatedBy,
    updatedAt: view.memory.updatedAt.toISOString(),
    canEdit: false
  };
}

function eventWire(event: MatterEvent): Record<string, unknown> {
  let payload: unknown;
  try {
    payload = JSON.parse(event.payload);
  } catch {
    payload = {};
  }
  const kind = event.type.startsWith('case.') ? `matter.${event.type.slice(5)}` : event.type;
  return {
    eventId: event.id,
    matterId: event.matterId,
    type: kind,
    sequence: event.sequence,
    actor: principalWire(event.actor),
    payload,
    occurredAt: event.createdAt.toISOString()
  };
}

function statsWire(stats: MatterStats): Record<string, unknown> {
  return {
    needsAction: stats.needsAction,
    inProgress: stats.inProgress,
    waiting: stats.waiting,
    completedRecent: stats.completedRecent
  };
}

function factWire(fact: MatterFact): Record<string, unknown> {
  return {
    factId: fact.id,
    matterId: fact.matterId,
    kind: fact.kind,
    key: fact.key,
    value: fact.value === undefined ? null : fact.value,
    summary: fact.summary,
    sourceRef: fact.sourceRef,
    occurredAt: fact.occurredAt.toISOString(),
    recordedAt: fact.recordedAt.toISOString(),
    revision: fact.revision,
    validity: fact.validity,
    supersedes: fact.supersedes,
    recordedById: fact.recordedBy.id
  };
}

export function registerMatterHistoryRoutes(
  app: FastifyInstance,
  options: MatterRouteOptions
): void {
  const service = options.service;
  const actorOf = (request: FastifyRequest): MatterActor => options.resolveActor(request);

  app.get('/api/self/v1/matter-goal-bindings', async (request, reply) => {
    try {
      return reply.send({
        data: await service.goalBindings(
          actorOf(request),
          (request.query as { matterId?: string }).matterId ?? ''
        )
      });
    } catch (error) {
      return sendError(error, request, reply);
    }
  });
  for (const path of [
    '/api/self/v1/matter-goal-bindings',
    '/api/self/v1/matter-goal-bindings/remove',
    '/api/self/v1/matter-goal-bindings/revise',
    '/api/self/v1/matter-reentry/viewed'
  ]) {
    app.post(path, async (_request, reply) =>
      reply.code(410).send({ error: { code: 'matter_retired', message: '事项已保留为只读历史。' } })
    );
  }
  for (const path of ['/api/self/v1/matter-reentry', '/api/self/v1/matter-reentry/viewed']) {
    app.get(path, async (_request, reply) =>
      reply.code(410).send({ error: { code: 'matter_retired', message: '事项已保留为只读历史。' } })
    );
  }
  app.get('/api/self/v1/matters', async (request, reply) => {
    try {
      const query = request.query as Record<string, string | undefined>;
      const page = await service.query(actorOf(request), {
        limit: queryInt(request, 'limit', 50),
        relationship: query['relationship'] ?? '',
        state: (query['state'] ?? '') as '' | Matter['state'],
        keyword: query['keyword'] ?? '',
        cursor: query['cursor'] ?? ''
      });
      return reply.send({ data: page.items.map(summaryWire), nextCursor: page.nextCursor });
    } catch (error) {
      return sendError(error, request, reply);
    }
  });

  app.post('/api/self/v1/matters', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.post('/api/self/v1/matters/capture', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.post('/api/self/v1/matter/collaboration', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.get('/api/self/v1/matter', async (request, reply) => {
    try {
      const query = request.query as Record<string, string | undefined>;
      const item = await service.getSummary(actorOf(request), query['matterId'] ?? '');
      return reply.send(summaryWire(item));
    } catch (error) {
      return sendError(error, request, reply);
    }
  });

  app.post('/api/self/v1/matter/update', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.get('/api/self/v1/matter/update', async (_request, reply) => {
    return reply.code(405).send({
      error: {
        code: 'method_not_allowed',
        message: '请使用 POST /api/self/v1/matter/update。'
      }
    });
  });

  app.post('/api/self/v1/matter/complete', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.get('/api/self/v1/matter-stats', async (request, reply) => {
    try {
      return reply.send(statsWire(await service.stats(actorOf(request))));
    } catch (error) {
      return sendError(error, request, reply);
    }
  });

  app.post('/api/self/v1/matter-workspace/update', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.get('/api/self/v1/matter-documents', async (request, reply) => {
    try {
      const query = request.query as Record<string, string | undefined>;
      // The verified-artifact reader belongs to the run authority; the
      // service returns an honest empty projection until it is bound.
      await service.documents(actorOf(request), query['matterId'] ?? '');
      return reply.send({ data: [], unavailable: [] });
    } catch (error) {
      return sendError(error, request, reply);
    }
  });

  app.get('/api/self/v1/matter-memory', async (request, reply) => {
    try {
      const query = request.query as Record<string, string | undefined>;
      return reply.send(
        memoryWire(await service.memory(actorOf(request), query['matterId'] ?? ''))
      );
    } catch (error) {
      return sendError(error, request, reply);
    }
  });

  app.post('/api/self/v1/matter-memory/update', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.get('/api/self/v1/matter-events', async (request, reply) => {
    try {
      const query = request.query as Record<string, string | undefined>;
      const events = await service.events(
        actorOf(request),
        query['matterId'] ?? '',
        queryInt(request, 'after', 0),
        queryInt(request, 'limit', 100)
      );
      return reply.send({ data: events.map(eventWire) });
    } catch (error) {
      return sendError(error, request, reply);
    }
  });

  app.get('/api/self/v1/matter-members', async (request, reply) => {
    try {
      const query = request.query as Record<string, string | undefined>;
      const items = await service.members(actorOf(request), query['matterId'] ?? '');
      return reply.send({ data: items.map(memberWire) });
    } catch (error) {
      return sendError(error, request, reply);
    }
  });

  app.post('/api/self/v1/matter-members', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.post('/api/self/v1/matter-members/remove', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.get('/api/self/v1/collaboration-matter-context', async (request, reply) => {
    try {
      const query = request.query as Record<string, string | undefined>;
      const context = await service.collaborationContext(
        actorOf(request),
        query['collaborationId'] ?? ''
      );
      return reply.send({
        collaborationId: context.collaborationId,
        mode: context.mode,
        matters: context.matters.map((item) => ({
          matter: {
            ...matterWire(item.matter),
            workspace: workspaceWire(item.workspace),
            aggregates: aggregatesWire(item.aggregates),
            ownerDisplayName: item.ownerDisplayName
          },
          binding: bindingWire(item.binding),
          purposeReadiness: item.purposeReadiness
        }))
      });
    } catch (error) {
      return sendError(error, request, reply);
    }
  });

  app.post('/api/self/v1/collaboration-matter-bindings', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.post('/api/self/v1/collaboration-matter-bindings/remove', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.get('/api/self/v1/matter-facts', async (request, reply) => {
    try {
      const query = request.query as Record<string, string | undefined>;
      const facts = await service.matterFacts(
        actorOf(request),
        query['matterId'] ?? '',
        query['effective'] === 'true'
      );
      return reply.send({ data: facts.map(factWire) });
    } catch (error) {
      return sendError(error, request, reply);
    }
  });

  app.post('/api/self/v1/matter-facts', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );

  app.post('/api/self/v1/matter-facts/evidence', async (_request, reply) =>
    reply.code(410).send({
      error: { code: 'matter_retired', message: '事项已归档为历史记录，请在会话或项目中继续。' }
    })
  );
}
