import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { StorageEngine } from '@keeco/storage';
import { z } from 'zod';
import { truncateText } from '@keeco/contracts/utf8';
import { HighlightsError, type SqlHighlights } from '@keeco/highlights';
import type { HighlightView } from '@keeco/contracts';

export interface SessionRecommendation {
  id: string;
  title: string;
  prompt: string;
  source: '重点';
}
const flatten = (text: string, max: number) => truncateText(text.replace(/\s+/gu, ' ').trim(), max);

/** Grounded shortcuts, not new tasks or persisted memory. No source, no card. */
export function buildSessionRecommendations(
  highlights: readonly HighlightView[],
  now = new Date()
): SessionRecommendation[] {
  const seen = new Set<string>();
  const cards: SessionRecommendation[] = [];
  const add = (card: SessionRecommendation) => {
    if (!card.title || seen.has(card.title)) return;
    seen.add(card.title);
    cards.push(card);
  };
  const candidates = highlights
    .filter(
      (item) =>
        item.status === 'active' &&
        !item.hiddenForMe &&
        item.source.available &&
        item.excerptDrifted !== true &&
        !['authorization', 'memory_change'].includes(item.type) &&
        (item.pinnedForMe || now.getTime() - Date.parse(item.updatedAt) < 90 * 86_400_000)
    )
    .sort(
      (a, b) =>
        Number(b.pinnedForMe) - Number(a.pinnedForMe) ||
        Number(b.actor.kind === 'human') - Number(a.actor.kind === 'human') ||
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    );
  for (const item of candidates) {
    if (cards.length >= 3) break;
    const title = flatten(item.title, 60);
    const evidence = flatten(item.excerpt ?? item.note ?? item.title, 1800);
    add({
      id: item.id,
      title,
      source: '重点',
      prompt: `一起看看这个重点“${title}”现在进展如何，再梳理下一步。\n\n之前的内容：\n${evidence}`
    });
  }
  return cards;
}

type Actor = { tenantId: string; userId: string };

/** An active personal workspace: the user owns the active account it is linked to. */
export function accountPersonalWorkspace(engine: StorageEngine) {
  return async (actor: Actor) =>
    (
      await engine.query(
        `SELECT 1 FROM identity_users u
        JOIN identity_tenants t ON t.id=u.tenant_id AND t.status='active' AND NOT t.sso_required
        JOIN identity_account_memberships m ON m.user_id=u.id AND m.status='linked'
        JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' AND a.owner_user_id=u.id
        WHERE u.id=? AND u.tenant_id=? AND u.status='active'`,
        [actor.userId, actor.tenantId]
      )
    ).rows.length > 0;
}

export function registerSessionRecommendationRoutes(
  app: FastifyInstance,
  options: {
    engine: StorageEngine;
    highlights: SqlHighlights;
    resolveActor(request: FastifyRequest): Actor | null;
    personal(actor: Actor): Promise<boolean>;
  }
) {
  const { engine, highlights } = options;
  app.get('/api/v1/session-recommendations', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    const actor = options.resolveActor(request);
    if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
    const parsed = z
      .object({
        projectId: z.string().min(1).max(128).optional(),
        sessionId: z.string().min(1).max(128).optional()
      })
      .safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'invalid_request' } });
    try {
      let projectId = parsed.data.projectId;
      // Existing conversations must not receive another audience's personal shortcuts.
      if (parsed.data.sessionId) {
        const own = await engine.query(
          `SELECT (SELECT project_id FROM project_sessions WHERE session_id=s.id LIMIT 1) AS project_id
          FROM sessions s WHERE s.id=? AND s.tenant_id=?
          AND s.owner_type='human' AND s.owner_id=? AND s.lifecycle='open'
          AND NOT EXISTS(SELECT 1 FROM session_memberships m WHERE m.session_id=s.id AND m.status='active'
            AND (m.principal_type<>'human' OR m.principal_id<>?))`,
          [parsed.data.sessionId, actor.tenantId, actor.userId, actor.userId]
        );
        if (!own.rows.length) return { recommendations: [] };
        const attached = own.rows[0]!.project_id;
        if (projectId && projectId !== attached) return { recommendations: [] };
        projectId = typeof attached === 'string' ? attached : undefined;
      }
      if (projectId) {
        const page = await highlights.listProject(actor, projectId, { limit: 40 });
        return { recommendations: buildSessionRecommendations(page.highlights) };
      }
      if (!(await options.personal(actor))) return { recommendations: [] };
      const page = await highlights.listPersonal(actor, { limit: 40 });
      const privateSessions = new Set(
        (
          await engine.query(
            `SELECT s.id FROM sessions s WHERE s.tenant_id=? AND s.owner_type='human' AND s.owner_id=?
        AND s.lifecycle='open' AND NOT EXISTS(SELECT 1 FROM project_sessions ps WHERE ps.session_id=s.id)
        AND NOT EXISTS(SELECT 1 FROM session_memberships m WHERE m.session_id=s.id AND m.status='active'
          AND (m.principal_type<>'human' OR m.principal_id<>?))`,
            [actor.tenantId, actor.userId, actor.userId]
          )
        ).rows.map((row) => String(row.id))
      );
      // Personal launchers never copy organization/project content into an unrelated new task.
      const personalHighlights = page.highlights.filter(
        (item) =>
          item.scope.kind === 'personal' ||
          (item.scope.kind === 'session' && privateSessions.has(item.scope.id))
      );
      return { recommendations: buildSessionRecommendations(personalHighlights) };
    } catch (error) {
      if (error instanceof HighlightsError)
        return reply.code(403).send({ error: { code: 'recommendations_unavailable' } });
      throw error;
    }
  });
}
