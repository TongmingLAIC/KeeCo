import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, QueryResultRow } from 'pg';

/** Read-only compatibility for persisted legacy conversations.
 * New work uses the shared Session authority. No historical IDs or rows change. */

export interface AgentConvRouteOptions {
  pool: Pool;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

function convWire(row: QueryResultRow): Record<string, unknown> {
  return {
    id: row['id'],
    readOnly: true,
    tenantId: row['tenant_id'],
    userId: row['user_id'],
    agentId: row['agent_id'],
    agentName: row['agent_name'],
    modelId: row['model_id'],
    modelName: row['model_name'],
    title: row['title'],
    lastMessage: row['last_message'],
    messageCount: Number(row['message_count']),
    pinned: row['pinned'],
    createdAt: new Date(String(row['created_at'])).toISOString(),
    updatedAt: new Date(String(row['updated_at'])).toISOString()
  };
}

export function registerAgentConvRoutes(
  app: FastifyInstance,
  options: AgentConvRouteOptions
): void {
  const { pool, resolveActor } = options;

  const requireActor = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return null;
    }
    return actor;
  };

  const retired = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = await requireActor(request, reply);
    if (!actor) return reply;
    return reply.code(410).send({
      error: {
        code: 'legacy_conversation_read_only',
        message: 'Legacy conversations are read-only. Start new work in a Session.'
      }
    });
  };
  app.get('/api/self/v1/agent/runtime-config', retired);

  const offsetFor = (request: FastifyRequest, reply: FastifyReply): number | null => {
    const raw = (request.query as { offset?: string }).offset ?? '0';
    const offset = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(offset)) {
      reply.code(400).send({
        error: { code: 'invalid_request', message: '分页参数无效。' }
      });
      return null;
    }
    return offset;
  };

  app.post('/api/self/v1/agent/conversations/list', async (request, reply) => {
    const actor = await requireActor(request, reply);
    if (!actor) return reply;
    const offset = offsetFor(request, reply);
    if (offset === null) return reply;
    const rows = await pool.query<QueryResultRow>(
      `SELECT * FROM agent_conversations WHERE tenant_id = $1 AND user_id = $2 ORDER BY updated_at DESC, id DESC LIMIT 51 OFFSET $3`,
      [actor.tenantId, actor.userId, offset]
    );
    return reply.send({
      data: rows.rows.slice(0, 50).map(convWire),
      nextOffset: rows.rows.length > 50 ? offset + 50 : null
    });
  });

  app.post('/api/self/v1/agent/conversations', retired);

  app.get('/api/self/v1/agent/conversations/detail', async (request, reply) => {
    const actor = await requireActor(request, reply);
    if (!actor) return reply;
    const id = String((request.query as { id?: string }).id ?? '').trim();
    const row = (
      await pool.query<QueryResultRow>(
        `SELECT * FROM agent_conversations WHERE id = $1 AND tenant_id = $2 AND user_id = $3`,
        [id, actor.tenantId, actor.userId]
      )
    ).rows[0];
    if (!row)
      return reply
        .code(404)
        .send({ error: { code: 'not_found', message: 'Conversation not found.' } });
    const offset = offsetFor(request, reply);
    if (offset === null) return reply;
    const messages = await pool.query<QueryResultRow>(
      `SELECT * FROM agent_conversation_messages WHERE conversation_id = $1 ORDER BY created_at ASC, id ASC LIMIT 101 OFFSET $2`,
      [id, offset]
    );
    return reply.send({
      ...convWire(row),
      nextOffset: messages.rows.length > 100 ? offset + 100 : null,
      messages: messages.rows.slice(0, 100).map((m) => ({
        id: m['id'],
        role: m['role'],
        content: m['content'],
        createdAt: new Date(String(m['created_at'])).toISOString()
      }))
    });
  });

  app.post('/api/self/v1/agent/conversations/update', retired);
  app.post('/api/self/v1/agent/conversations/messages', retired);
  app.post('/api/self/v1/agent/conversations/delete', retired);
}
