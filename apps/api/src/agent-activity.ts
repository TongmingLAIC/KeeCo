import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { SessionEventRouteOptions } from './session-events.js';
import { REPLY_FEEDBACK_SOURCE } from './feedback-store.js';

interface Actor {
  tenantId: string;
  userId: string;
}

type Reader = (sql: string, params: string[]) => Promise<Record<string, unknown>[]>;

const membership = `JOIN session_memberships m ON m.tenant_id=s.tenant_id AND m.session_id=s.id
  AND m.principal_type='human' AND m.principal_id=$2 AND m.status='active'`;
const executor = `r.binding->'agent'->>'installationId'=$3
  AND r.binding->'principal'->'subject'->>'kind'='user' AND r.binding->'principal'->'subject'->>'id'=$2`;
const historyAllows = (sourceSeq: string) => `(m.history_grant=TRUE OR CAST(${sourceSeq} AS BIGINT)
  >=COALESCE(m.history_from_input_seq,s.next_input_seq))`;
const runHistory = historyAllows("r.input->'sessionContext'->>'sourceInputSeq'");
const itemHistory = historyAllows("COALESCE(i.payload->>'sourceInputSeq',i.payload->>'inputSeq')");
const goalHistory = historyAllows("g.authorization->>'sourceInputSeq'");
const date = (value: unknown) =>
  new Date(
    value instanceof Date || typeof value === 'number' ? value : String(value)
  ).toISOString();
const params = z.object({ installationId: z.uuidv7() });
const query = z.object({ cursor: z.uuidv7().optional() });

export function registerAgentActivityRoutes(
  app: FastifyInstance,
  options: {
    read: Reader;
    dialect: 'pg' | 'sqlite';
    store: Pick<SessionEventRouteOptions['store'], 'listItems'>;
    hydrateItems?: SessionEventRouteOptions['hydrateItems'];
    resolveActor: (request: FastifyRequest) => Actor | null;
    authorize?: (request: FastifyRequest, actor: Actor) => Promise<boolean>;
  }
) {
  const feedback = `LEFT JOIN feedback_records f ON f.tenant_id=i.tenant_id AND f.user_id=$2
    AND f.source='${REPLY_FEEDBACK_SOURCE}'
    AND f.title=${
      options.dialect === 'pg'
        ? `'['||to_json(i.session_id)::text||','||to_json(i.id)::text||']'`
        : 'json_array(i.session_id,i.id)'
    }`;
  const occurrences =
    options.dialect === 'pg'
      ? `JOIN agent_executions x ON x.tenant_id=r.tenant_id AND x.created_by=$2 AND x.native_run_id=r.id
       JOIN automation_runs a ON a.id=x.automation_run_id AND a.tenant_id=r.tenant_id AND a.owner_user_id=$2
         AND a.input->>'deliveryPolicy'='owner_review'`
      : `JOIN automation_executions x ON x.tenant_id=r.tenant_id AND x.native_run_id=r.id
         AND x.owner_user_id=$2
       JOIN automation_runs a ON a.id=x.occurrence_id AND a.tenant_id=r.tenant_id AND a.owner_user_id=$2
         AND a.input->>'deliveryPolicy'='owner_review'`;
  app.get('/api/v1/agent-activity/:installationId', async (request, reply) => {
    const actor = options.resolveActor(request);
    if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
    if (options.authorize && !(await options.authorize(request, actor)))
      return reply.code(403).send({ error: { code: 'permission_denied' } });
    const path = params.safeParse(request.params);
    const pagination = query.safeParse(request.query);
    if (!path.success || !pagination.success)
      return reply.code(400).send({ error: { code: 'invalid_query' } });

    const values = [actor.tenantId, actor.userId, path.data.installationId];
    const cursor = pagination.data.cursor;
    const runs = await options.read(
      `SELECT r.id,s.id AS session_id,s.title,r.status,r.updated_at,
          r.binding->'principal'->>'source' AS source
        FROM agent_runs r JOIN sessions s ON s.tenant_id=r.tenant_id AND s.id=r.session_id
        ${membership}
        WHERE s.tenant_id=$1 AND s.lifecycle<>'tombstoned' AND ${executor} AND ${runHistory}
          ${cursor ? 'AND r.id<$4' : ''}
        ORDER BY r.id DESC LIMIT 21`,
      cursor ? [...values, cursor] : values
    );
    const page = runs.slice(0, 20);
    const itemReferences = page.length
      ? await options.read(
          `SELECT i.id,i.session_id,i.payload->>'runId' AS run_id,f.category AS rating
           FROM session_items i JOIN sessions s ON s.id=i.session_id AND s.tenant_id=i.tenant_id
           ${membership} JOIN agent_runs r ON r.id=i.payload->>'runId' AND r.tenant_id=i.tenant_id
           ${feedback}
           WHERE i.tenant_id=$1 AND r.session_id=s.id AND ${executor}
             AND i.kind='agent_message' AND ${runHistory} AND ${itemHistory}
             AND (i.audience='members' OR m.role='owner' OR (m.role='editor' AND i.audience='editors'))
             AND r.id IN (${page.map((_, index) => '$' + (index + 4)).join(',')})
           ORDER BY i.updated_at DESC,i.id DESC LIMIT 40`,
          [...values, ...page.map((run) => String(run.id))]
        )
      : [];
    const sessionScope = { tenantId: actor.tenantId };
    const idsBySession = new Map<string, string[]>();
    for (const row of itemReferences) {
      const sessionId = String(row.session_id);
      const ids = idsBySession.get(sessionId) ?? [];
      ids.push(String(row.id));
      idsBySession.set(sessionId, ids);
    }
    const authorizedItems = (
      await Promise.all(
        [...idsBySession].map(([sessionId, itemIds]) =>
          options.store.listItems(sessionScope, sessionId, { itemIds })
        )
      )
    ).flat();
    const hydrated =
      options.hydrateItems && authorizedItems.length
        ? await options.hydrateItems(sessionScope, authorizedItems)
        : authorizedItems;
    const replies = new Map(
      hydrated.map((item) => [JSON.stringify([item.sessionId, item.itemId]), item])
    );
    const goals = cursor
      ? []
      : await options.read(
          `SELECT g.id,g.objective,g.status,s.id AS session_id,s.title,g.updated_at
        FROM session_goals g JOIN sessions s ON s.tenant_id=g.tenant_id AND s.id=g.session_id
        ${membership}
        WHERE s.tenant_id=$1 AND s.lifecycle='open' AND g.status IN ('active','paused')
          AND g.authorization->>'principalId'=$2 AND ${goalHistory} AND (
            g.authorization->'execution'->>'agentInstallationId'=$3 OR EXISTS (
              SELECT 1 FROM agent_runs r WHERE r.tenant_id=g.tenant_id AND r.session_id=g.session_id
                AND ${executor} AND r.input->'sessionContext'->'goalContinuation'->>'goalId'=g.id
            ))
        ORDER BY g.updated_at DESC,g.id DESC LIMIT 50`,
          values
        );
    const ratings = cursor
      ? []
      : await options.read(
          `WITH replies AS (
        SELECT a.task_id,f.category,
          row_number() OVER (PARTITION BY a.task_id ORDER BY f.updated_at DESC,i.id DESC) AS position
        FROM agent_runs r JOIN sessions s ON s.tenant_id=r.tenant_id AND s.id=r.session_id
        ${membership} ${occurrences}
        JOIN session_items i ON i.tenant_id=s.tenant_id AND i.session_id=s.id AND i.payload->>'runId'=r.id
          AND i.kind='agent_message' AND (i.audience='members' OR m.role='owner' OR (m.role='editor' AND i.audience='editors'))
        ${feedback}
        WHERE r.tenant_id=$1 AND ${executor} AND ${runHistory} AND ${itemHistory} AND f.category IN ('up','down')
      )
      SELECT task_id,COUNT(*) AS total,SUM(CASE WHEN category='up' THEN 1 ELSE 0 END) AS adopted,
        SUM(CASE WHEN position<=3 AND category='down' THEN 1 ELSE 0 END) AS recently_ignored
      FROM replies GROUP BY task_id`,
          values
        );
    return {
      runs: page.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        title: row.title,
        status: row.status,
        source: row.source,
        updatedAt: date(row.updated_at)
      })),
      items: itemReferences.flatMap((row) => {
        const item = replies.get(JSON.stringify([row.session_id, row.id]));
        const payload = item?.payload as { runId?: string; text?: string } | null | undefined;
        if (
          item?.kind !== 'agent_message' ||
          typeof payload?.runId !== 'string' ||
          payload?.runId !== row.run_id ||
          typeof payload?.text !== 'string' ||
          !payload.text.trim()
        )
          return [];
        return [
          {
            id: item.itemId,
            sessionId: item.sessionId,
            runId: payload.runId,
            rating: row.rating,
            text: payload.text.slice(0, 700)
          }
        ];
      }),
      goals: goals.map((row) => ({
        id: row.id,
        sessionId: row.session_id,
        title: row.title,
        status: row.status,
        objective: row.objective,
        updatedAt: date(row.updated_at)
      })),
      ratings: ratings.map((row) => ({
        taskId: row.task_id,
        total: Number(row.total),
        adopted: Number(row.adopted),
        suggestAdjustment: Number(row.recently_ignored) >= 3
      })),
      nextCursor: runs.length > 20 ? runs[19]!.id : null
    };
  });
}
