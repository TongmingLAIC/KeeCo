import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { LinkeeBriefing, LinkeeIssue } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  LinkeeCommunity,
  defaultCommunity,
  type CommunityOptions
} from '@keeco/plugins/linkee-community';
import type { SessionStore } from '@keeco/plugins/sessions';
import type { StorageEngine } from '@keeco/storage';
import type { LocalActor } from './app-core.js';
import type { LocalPluginAdmission } from './local-plugin-authority.js';
import {
  sessionApplicationFailureOf,
  type SessionApplicationGuard
} from './session-application-policy.js';

type Host = {
  storage: StorageEngine;
  workspaceId: string;
  resolveActor(): Promise<LocalActor | null | undefined>;
  plugin: LocalPluginAdmission;
  application: SessionApplicationGuard;
  store: Pick<SessionStore, 'getSession' | 'listMemberships' | 'createSession' | 'appendEvents'>;
  community: CommunityOptions | undefined;
};

const path = '/api/v1/knowledge-subscription/briefings';
const change = z.strictObject({ receiving: z.boolean() });
const unavailable = () => Object.assign(new Error('请先启用知识订阅插件。'), { statusCode: 409 });
const denied = () => Object.assign(new Error('请使用当前本机账号操作。'), { statusCode: 403 });

function message(issue: LinkeeIssue) {
  const plain = (text: string) => text.replace(/[\r\n[\]<>!*_`~|\\]/gu, ' ').trim();
  return [
    '灵玑快报 · ' + plain(issue.title),
    plain(issue.summary),
    ...issue.articles.map((article, i) =>
      [
        String(i + 1) + '. ' + plain(article.title) + ' · ' + plain(article.source),
        plain(article.description),
        article.url
      ].join('\n')
    )
  ].join('\n\n');
}

export function registerLinkeeBriefings(app: FastifyInstance, host: Host) {
  const { storage, store, workspaceId, plugin, application } = host;
  const stop = new AbortController();
  const publisher = new LinkeeCommunity(host.community ?? defaultCommunity, null, stop.signal);
  const origin = new URL((host.community ?? defaultCommunity).origin).origin;
  const current = async (actor: LocalActor) => {
    stop.signal.throwIfAborted();
    const active = await host.resolveActor();
    if (
      !active ||
      active.ownerId !== actor.ownerId ||
      active.tenantId !== actor.tenantId ||
      active.userId !== actor.userId
    )
      throw denied();
  };
  async function privateSession(actor: LocalActor, id: string) {
    const session = await store.getSession(actor, id);
    if (
      session?.lifecycle !== 'open' ||
      session.ownerType !== 'human' ||
      session.workspaceId !== workspaceId ||
      session.ownerId !== actor.userId
    )
      return false;
    const people = (await store.listMemberships(actor, id)).filter(
      (member) => member.principalType === 'human' && member.status === 'active'
    );
    return (
      people.length === 1 && people[0]?.principalId === actor.userId && people[0].role === 'owner'
    );
  }

  async function check(
    actor: LocalActor,
    receiving?: boolean,
    background = false
  ): Promise<LinkeeBriefing> {
    const principal = {
      tenantId: actor.tenantId,
      subjectId: actor.userId,
      subjectKind: 'user' as const
    };
    const empty = { receiving: false, linkeeBrief: null };
    await current(actor);
    const params = [actor.tenantId, actor.ownerId, origin];
    const where = 'tenant_id=? AND owner_id=? AND origin=?';
    const read = async () =>
      (
        await storage.query(
          'SELECT installation_id,session_id,last_edition FROM knowledge_linkee_delivery WHERE ' +
            where,
          params
        )
      ).rows[0];
    if (background && !(await read())) return empty;
    const binding = await plugin.resolve(principal);
    if (!binding) throw unavailable();
    const { installationId } = binding;
    let issue: LinkeeIssue | null = null;
    let failed = false;
    if (receiving !== false) {
      if (background && (await read())?.installation_id !== installationId) return empty;
      try {
        issue = await publisher.latestBriefing(principal);
      } catch {
        failed = true;
      }
    }
    return storage.coordinate('knowledge-linkee:' + actor.ownerId, async () => {
      await current(actor);
      await plugin.assert(principal, binding);
      return plugin.withCommit(principal, binding, async () => {
        const row = await read();
        const subscribed = row?.installation_id === installationId;
        if (receiving === false) {
          await storage.query('DELETE FROM knowledge_linkee_delivery WHERE ' + where, params);
          return empty;
        }
        const result: LinkeeBriefing = {
          receiving: subscribed,
          linkeeBrief: issue,
          ...(failed ? { unavailable: true } : {})
        };
        if (!subscribed && !receiving) return result;
        const existing = subscribed && row?.session_id ? String(row.session_id) : undefined;
        try {
          return await application.withPermissions(
            actor,
            existing
              ? ['sessions.read', 'sessions.send']
              : ['sessions.read', 'sessions.create', 'sessions.send'],
            async () => {
              if (existing && !(await privateSession(actor, existing)))
                return { ...result, paused: true };
              if (receiving && !subscribed) {
                await storage.query(
                  'INSERT INTO knowledge_linkee_delivery (tenant_id,owner_id,origin,installation_id) VALUES (?,?,?,?) ON CONFLICT(tenant_id,owner_id,origin) DO UPDATE SET installation_id=excluded.installation_id,session_id=NULL,last_edition=NULL',
                  [...params, installationId]
                );
                result.receiving = true;
              }
              if (existing) result.sessionId = existing;
              // GET is read-only. A subscription command or the local timer owns publication.
              if (
                !(background || receiving) ||
                !issue?.id ||
                (subscribed && row?.last_edition === issue.id)
              )
                return result;
              await current(actor);
              await plugin.assert(principal, binding);
              const sessionId =
                existing ??
                (
                  await store.createSession({
                    tenantId: actor.tenantId,
                    workspaceId,
                    sessionId: newEntityId(),
                    ownerType: 'human',
                    ownerId: actor.userId,
                    title: '灵玑快报',
                    titleSource: 'manual',
                    now: new Date()
                  })
                ).id;
              if (!existing)
                await storage.query(
                  'UPDATE knowledge_linkee_delivery SET session_id=? WHERE ' + where,
                  [sessionId, ...params]
                );
              if (!(await privateSession(actor, sessionId))) return { ...result, paused: true };
              await current(actor);
              await plugin.assert(principal, binding);
              const eventId = 'linkee-brief:' + sessionId + ':' + issue.id;
              await store.appendEvents(actor, sessionId, [
                {
                  eventId,
                  itemId: eventId,
                  type: 'knowledge.brief.published',
                  actor: { type: 'service', id: 'knowledge-subscription' },
                  source: { kind: 'session', id: sessionId, eventId },
                  payload: { text: message(issue), editionId: issue.id },
                  occurredAt: new Date()
                }
              ]);
              await storage.query(
                'UPDATE knowledge_linkee_delivery SET last_edition=? WHERE ' + where,
                [issue.id, ...params]
              );
              return { ...result, sessionId };
            }
          );
        } catch (error) {
          if (subscribed && sessionApplicationFailureOf(error)) return { ...result, paused: true };
          throw error;
        }
      });
    });
  }
  app.get(path, async (request) => {
    if (!request.localActor) throw denied();
    return check(request.localActor);
  });
  app.post(path, async (request, reply) => {
    if (!request.localActor) throw denied();
    const body = change.safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: { message: '请选择是否接收快报。' } });
    try {
      return await check(request.localActor, body.data.receiving);
    } catch (error) {
      const failure = sessionApplicationFailureOf(error);
      if (failure) return reply.code(failure.status).send({ error: failure });
      throw error;
    }
  });
  let running: Promise<void> | undefined;
  const tick = () => {
    if (running || stop.signal.aborted) return;
    running = host
      .resolveActor()
      .then(async (actor) => {
        if (actor) await check(actor, undefined, true);
      })
      .catch(() => {
        if (!stop.signal.aborted) app.log.warn('Linkee briefing delivery deferred');
      })
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, 15 * 60_000);
  timer.unref();
  app.addHook('onReady', async () => {
    tick();
  });
  app.addHook('onClose', async () => {
    clearInterval(timer);
    stop.abort();
    await publisher.close();
    await running;
  });
}
