import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SkillsAdmin, SkillsHost } from '@keeco/skills';
import { readingPositionOf, contentVisible, type SessionStore } from '@keeco/session';

/** Skill upgrade proposals stay reviewable; only an explicit human decision publishes. */
export function registerSessionSkillRoutes(
  app: FastifyInstance,
  options: {
    host: SkillsHost;
    admin: SkillsAdmin;
    store: SessionStore;
    resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
  }
) {
  const read = async (request: FastifyRequest) => {
    const actor = options.resolveActor(request);
    if (!actor) return null;
    const { sessionId, requestId } = request.params as { sessionId: string; requestId: string };
    const scope = { tenantId: actor.tenantId };
    const session = await options.store.getSession(scope, sessionId);
    const position = session
      ? readingPositionOf(
          session,
          await options.store.listMemberships(scope, sessionId),
          'human',
          actor.userId
        )
      : null;
    if (!position) return null;
    let upgrade;
    try {
      upgrade = await options.host.enter((service) => service.getUpgrade(actor, requestId));
    } catch (error) {
      if ((error as { code?: string }).code === 'ako_upgrade_not_found') return null;
      throw error;
    }
    if (
      upgrade.sessionId !== sessionId ||
      !contentVisible(position, 'members', upgrade.sourceInputSeq ?? null)
    )
      return null;
    return { actor, sessionId, requestId, upgrade, owner: position.audience === 'owner' };
  };
  const path = '/api/v1/sessions/:sessionId/skill-upgrades/:requestId';
  app.get(path, async (request, reply) => {
    const value = await read(request);
    return value
      ? { upgrade: publicUpgrade(value.upgrade), canApprove: value.owner }
      : reply.code(404).send({ error: { code: 'skill_upgrade_not_found' } });
  });
  app.post(`${path}/decision`, async (request, reply) => {
    const parsed = z.strictObject({ approved: z.boolean() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'invalid_request' } });
    const value = await read(request);
    if (!value || !value.owner)
      return reply.code(404).send({ error: { code: 'skill_upgrade_not_found' } });
    try {
      const upgrade = await options.admin.decideFromHumanMessage({
        actor: value.actor,
        sessionId: value.sessionId,
        content: `${parsed.data.approved ? '同意' : '拒绝'}技能升级 ${value.requestId}`
      });
      return { upgrade: upgrade ? publicUpgrade(upgrade) : null };
    } catch (error) {
      return reply.code(409).send({
        error: {
          code: (error as { code?: string }).code ?? 'skill_upgrade_conflict',
          message: error instanceof Error ? error.message : '技能升级未完成。'
        }
      });
    }
  });
}

function publicUpgrade(
  upgrade: Awaited<ReturnType<import('@keeco/skills').AkoService['getUpgrade']>>
) {
  const { id, sessionId, reportId, candidateId, baseRevisionId, status, revisionId, createdAt } =
    upgrade;
  return { id, sessionId, reportId, candidateId, baseRevisionId, status, revisionId, createdAt };
}
