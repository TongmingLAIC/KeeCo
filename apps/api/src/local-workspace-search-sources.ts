import type { Principal } from '@keeco/contracts';
import type { NotificationDelivery } from '@keeco/plugins/composition/bindings/notification.delivery';
import type { SearchRow, WorkspaceSearchSource } from './workspace-search.js';

type Actor = { tenantId: string; userId: string };
type Invocation = { kind: 'human'; principal: Principal & { kind: 'local-owner' } };
type Dated = string | Date;

/** The personal host's own services; each search goes through the same invocation or owner
 * scope its product route applies, never a direct table read. */
export interface LocalSearchServices {
  notifications?: Pick<NotificationDelivery, 'list'> | null;
  automation?:
    | {
        list(
          actor: Actor,
          limit?: number,
          includePaused?: boolean
        ): Promise<{ id: string; name: string; prompt: string; updatedAt: string }[]>;
      }
    | null
    | undefined;
  memory?:
    | {
        listPersonalEntries(actor: {
          user: { id: string; tenantId: string };
        }): Promise<{ id: string; text: string; createdAt: string; updatedAt?: string }[]>;
      }
    | null
    | undefined;
  knowledge?:
    | {
        list(
          actor: Actor & { permissions: readonly string[] },
          scope: 'self' | 'tenant',
          limit: number
        ): Promise<
          {
            id: string;
            name: string;
            description: string;
            ownerUserId: string;
            enabled: boolean;
            updatedAt: Dated;
          }[]
        >;
        listDocuments(
          actor: Actor & { permissions: readonly string[] },
          knowledgeBaseId: string,
          limit: number
        ): Promise<{ id: string; name: string; status: string; updatedAt: Dated }[]>;
      }
    | null
    | undefined;
}

const LIST_LIMIT = 50;
const contains = (value: string, query: string) =>
  query === '' || value.toLocaleLowerCase().includes(query);
const excerpt = (value: string, query: string) => {
  const at = query ? value.toLocaleLowerCase().indexOf(query) : -1;
  return value.slice(Math.max(0, at - 60), Math.max(0, at - 60) + 180);
};
const newest = (rows: SearchRow[], take: number) =>
  rows.sort((a, b) => b.updated_at.getTime() - a.updated_at.getTime()).slice(0, take);

export function localSearchSources(input: {
  actor: Actor;
  principal: Principal | null | undefined;
  ownerId: string | undefined;
  services: LocalSearchServices;
}): WorkspaceSearchSource[] {
  const { actor, principal, services } = input;
  const invocation =
    principal?.kind === 'local-owner' ? ({ kind: 'human', principal } as Invocation) : null;
  const sources: WorkspaceSearchSource[] = [];

  if (services.memory) {
    const memory = services.memory;
    sources.push({
      category: 'memory',
      async search(query, take) {
        const entries = await memory.listPersonalEntries({
          user: { id: actor.userId, tenantId: actor.tenantId }
        });
        return newest(
          entries
            .filter((entry) => contains('个人记忆 ' + entry.text, query))
            .map((entry) => ({
              id: entry.id,
              kind: 'memory',
              title: '个人记忆',
              excerpt: excerpt(entry.text, query),
              location: '个人记忆',
              updated_at: new Date(entry.updatedAt ?? entry.createdAt),
              matched_field: contains('个人记忆', query) ? 'title' : 'content'
            })),
          take
        );
      }
    });
  }

  if (services.knowledge) {
    const knowledge = services.knowledge;
    const reader = { ...actor, permissions: [] as const };
    sources.push({
      category: 'knowledge',
      async search(query, take) {
        const bases = (
          await Promise.all(
            (['self', 'tenant'] as const).map((scope) => knowledge.list(reader, scope, LIST_LIMIT))
          )
        )
          .flat()
          .filter(
            (base, index, all) =>
              base.enabled && all.findIndex((other) => other.id === base.id) === index
          );
        const rows: SearchRow[] = [];
        for (const base of bases) {
          const scope = base.ownerUserId === actor.userId ? 'self' : 'tenant';
          const location = scope === 'self' ? '个人知识' : '团队知识';
          if (contains(base.name + ' ' + base.description, query))
            rows.push({
              id: base.id,
              kind: 'knowledge-base',
              title: base.name,
              excerpt: base.description.slice(0, 180),
              location,
              updated_at: new Date(base.updatedAt),
              matched_field: 'title',
              scope
            });
          if (!query) continue;
          for (const document of await knowledge.listDocuments(reader, base.id, LIST_LIMIT))
            if (document.status !== 'deleted' && contains(document.name, query))
              rows.push({
                id: document.id,
                kind: 'knowledge-document',
                title: document.name,
                excerpt: '',
                location: location + ' · ' + base.name,
                updated_at: new Date(document.updatedAt),
                matched_field: 'title',
                parent_id: base.id,
                scope
              });
        }
        return newest(rows, take);
      }
    });
  }

  const { automation, notifications } = services;
  if (automation || (notifications && invocation)) {
    sources.push({
      category: 'other',
      async search(query, take) {
        const rows: SearchRow[] = [];
        if (automation)
          for (const task of await automation.list(
            { tenantId: actor.tenantId, userId: actor.userId },
            LIST_LIMIT,
            true
          ))
            if (contains(task.name + ' ' + task.prompt, query))
              rows.push({
                id: task.id,
                kind: 'automation',
                title: task.name,
                excerpt: excerpt(task.prompt, query),
                location: '自动化',
                updated_at: new Date(task.updatedAt),
                matched_field: contains(task.name, query) ? 'title' : 'content'
              });
        if (notifications && invocation) {
          const list = await notifications.list(actor.tenantId, actor.userId, LIST_LIMIT);
          for (const notice of list.data)
            if (contains(notice.title + ' ' + notice.body, query))
              rows.push({
                id: notice.id,
                kind: 'notification',
                title: notice.title,
                excerpt: excerpt(notice.body, query),
                location: '通知中心',
                updated_at: new Date(notice.updatedAt),
                matched_field: contains(notice.title, query) ? 'title' : 'content'
              });
        }
        return newest(rows, take);
      }
    });
  }
  return sources;
}
