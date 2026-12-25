import { collaborationBridge } from '../collaboration-bridge.js';
import { z } from 'zod';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { feishuWorkSettingsSchema } from '@keeco/contracts';
import { applyFeishuWorkSchema } from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';
import { primaryResidentKey } from '../bundled-resident-agents.js';
import type { LocalActor } from '../app-core.js';
import type { RunLedgerScope } from './run-ledger.js';
import { createFeishuWorkReader } from './feishu-work-reader.js';
import { FeishuWork, reviewFailure } from '../feishu-work.js';
import {
  ReviewError,
  WorkStore,
  workTable,
  workRunsTable,
  requireReview
} from '../feishu-work-store.js';

const command = z.strictObject({
  revision: z.int().nonnegative(),
  action: z.enum(['enable', 'pause', 'resume', 'check', 'remove']),
  previewId: z.uuidv7().optional()
});
const response = z.strictObject({
  id: z.uuidv7(),
  revision: z.int().positive(),
  action: z.enum(['track', 'waiting', 'later', 'dismiss', 'done', 'recheck', 'separate', 'ignore']),
  refIndex: z.int().nonnegative().optional(),
  until: z.iso.datetime({ offset: true }).optional()
});
const chats = z.strictObject({
  installationId: z.uuidv7(),
  connectionId: z.uuidv7(),
  query: z.string().trim().min(1).max(64)
});

export async function mountFeishuWork(d: RunLedgerScope) {
  const { app, ownerItems, residentAgentStore, secrets, localAutomation } = d;
  if (
    !collaborationBridge() ||
    !ownerItems ||
    !residentAgentStore ||
    !secrets ||
    !localAutomation ||
    d.options.hostProfile === 'mobile'
  )
    return;
  await applyFeishuWorkSchema(d.database, workTable, workRunsTable);
  const reader = createFeishuWorkReader(d);
  const store = new WorkStore(sqliteEngine(d.database), () => secrets.box());
  const service = new FeishuWork({
    actor: d.resolveActor,
    home: async (actor) => {
      if (!primaryResidentKey) return null;
      const home = await residentAgentStore.get(actor, primaryResidentKey);
      if (!home || !d.localAgents) return null;
      const installed = await d.localAgents.lifecycle.resolveInstalledConfig({
        tenantId: actor.tenantId,
        agentId: home.agentId,
        personalUseBy: actor.userId
      });
      if (installed.installation.id !== home.installationId) return null;
      const session = await d.sessions.store.getSession(actor, home.homeSessionId);
      if (
        !session ||
        session.lifecycle !== 'open' ||
        session.ownerType !== 'human' ||
        session.ownerId !== actor.userId ||
        session.workspaceId !== d.config.runtime.workspaceId ||
        (await d.projects.sessionProjects(actor, [home.homeSessionId]))[home.homeSessionId]
      )
        return null;
      const members = (await d.sessions.store.listMemberships(actor, home.homeSessionId)).filter(
        (m) => m.status !== 'removed'
      );
      const member = members[0];
      return members.length === 1 &&
        member?.principalType === 'human' &&
        member.principalId === actor.userId &&
        member.role === 'owner' &&
        member.status === 'active'
        ? home
        : null;
    },
    items: ownerItems,
    reader,
    store,
    ...(d.notificationProducer ? { notify: d.notificationProducer } : {}),
    generate: async (actor, model, prompt, requestId, signal, revalidate) => {
      const result = await d.generateOwnerText(
        actor,
        model,
        prompt,
        requestId,
        signal,
        revalidate,
        'json_object'
      );
      return typeof result === 'string' ? result : (result.content ?? '');
    }
  });
  const guard =
    (run: (a: LocalActor, body: unknown) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('Cache-Control', 'no-store');
      try {
        const a = request.localActor,
          owner = await d.resolveActor();
        requireReview(
          a &&
            owner &&
            a.ownerId === owner.ownerId &&
            a.tenantId === owner.tenantId &&
            a.userId === owner.userId,
          '请先登录本人账号。',
          401
        );
        return await run(a, request.body);
      } catch (error) {
        const invalid = error instanceof z.ZodError;
        const status = invalid ? 422 : error instanceof ReviewError ? error.status : 409;
        return reply.code(status).send({
          error: {
            code: 'feishu_work_unavailable',
            message: invalid ? '请核对飞书来源、时间和审批字段。' : reviewFailure(error)
          }
        });
      }
    };
  app.get(
    '/api/v1/feishu/work',
    guard((a) => service.view(a))
  );
  app.post(
    '/api/v1/feishu/work',
    guard((a, body) => service.configure(a, command.parse(body)))
  );
  app.post(
    '/api/v1/feishu/work/preview',
    guard((a, body) => service.preview(a, feishuWorkSettingsSchema.parse(body)))
  );
  app.post(
    '/api/v1/feishu/work/respond',
    guard((a, body) => service.respond(a, response.parse(body)))
  );
  app.post(
    '/api/v1/feishu/work/chats',
    guard(async (a, body) => {
      const selection = chats.parse(body);
      return {
        chats: await reader.searchChats(selection, a, selection.query, AbortSignal.timeout(20000))
      };
    })
  );
  const off = localAutomation.service.registerOwnerReviewPump(() => service.wake());
  app.addHook('onClose', async () => {
    off();
    await service.close();
  });
  return store;
}
