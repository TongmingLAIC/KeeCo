import type { ArtifactMetaStore, ArtifactService } from '@keeco/artifacts';
import { pluginMaterialDomain } from '@keeco/contracts';
import type {
  MaterialGuard,
  MaterialPublication
} from '@keeco/plugins/composition/bindings/personal.material';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import { DocumentHostAttachments } from './document-attachments.js';

export function sessionMaterialGuards(
  actor: { tenantId: string; userId: string },
  sessionId: string,
  write: boolean
): SqliteStatement[] {
  return [
    {
      sql: `SELECT 1 FROM sessions WHERE id=? AND tenant_id=? AND lifecycle ${write ? "='open'" : "!='tombstoned'"}`,
      repeatableRead: true,
      params: [sessionId, actor.tenantId],
      expectRows: 1
    },
    {
      sql: `SELECT 1 FROM session_memberships WHERE session_id=? AND tenant_id=? AND principal_type='human' AND principal_id=? AND status='active' ${write ? "AND role IN ('owner','editor')" : ''}`,
      repeatableRead: true,
      params: [sessionId, actor.tenantId, actor.userId],
      expectRows: 1
    }
  ];
}

export function localMaterialPublication(
  domain: string,
  db: SqliteDatabase,
  artifacts: ArtifactService,
  meta: ArtifactMetaStore,
  owner: MaterialPublication['owner']
): MaterialPublication {
  return {
    db,
    artifacts,
    meta,
    owner,
    sessionGuards: sessionMaterialGuards,
    publish(actor, namespace, attachment) {
      if (pluginMaterialDomain(namespace) !== domain) throw deny();
      return new DocumentHostAttachments(artifacts, meta, {
        namespace,
        recoveryPolicy: 'retire-on-interruption',
        personalSource: 'personal-file-v1'
      }).publish(actor, attachment);
    }
  };
}

type Actor = { ownerId: string; tenantId: string; userId: string };
const deny = () => Object.assign(new Error('材料来源或读取权限已变化。'), { statusCode: 403 });
export function localMaterialAccess(options: {
  db: SqliteDatabase;
  meta: ArtifactMetaStore;
  owner(): Promise<Actor | null>;
  guards: ReadonlyMap<string, MaterialGuard>;
}) {
  const owner = async (actor: { tenantId: string; userId: string }) => {
    const current = await options.owner();
    if (!current || current.tenantId !== actor.tenantId || current.userId !== actor.userId)
      throw deny();
    return current;
  };
  const association = async (actor: Actor, id: string, guards: SqliteStatement[]) => {
    const record =
      (await options.meta.findByIdempotencyKey(
        actor.tenantId,
        `document-host:${actor.userId}:${id}`
      )) ?? (await options.meta.get(actor.tenantId, id));
    if (!record) {
      guards.push({
        sql: 'SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM artifacts WHERE tenant_id=? AND (id=? OR idempotency_key=?))',
        params: [actor.tenantId, id, `document-host:${actor.userId}:${id}`],
        expectRows: 1
      });
      return;
    }
    const key = await options.meta.readPublicationKey(actor.tenantId, record.id);
    guards.push(
      {
        sql: 'SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM artifacts WHERE tenant_id=? AND idempotency_key=? AND id!=?)',
        params: [actor.tenantId, `document-host:${actor.userId}:${id}`, record.id],
        expectRows: 1
      },
      {
        sql: 'SELECT 1 FROM artifacts WHERE tenant_id=? AND id=? AND idempotency_key IS ? AND created_by IS ?',
        params: [actor.tenantId, record.id, key, record.createdBy],
        expectRows: 1
      }
    );
    if (!key) return;
    const domain = pluginMaterialDomain(key);
    if (domain === undefined) return;
    const provider = options.guards.get(domain);
    if (!provider) throw deny();
    guards.push(...provider.guards(actor, key, record.createdBy ?? null));
    return provider;
  };
  const readMany = async <T>(
    actor: { tenantId: string; userId: string },
    ids: readonly string[],
    action: () => Promise<T>
  ): Promise<T> => {
    if (!ids.length) return action();
    const current = await owner(actor),
      guards: SqliteStatement[] = [];
    const sources = await Promise.all(
      [...new Set(ids)].map((id) => association(current, id, guards))
    );
    const consume = async () => {
      const live = await owner(actor);
      if (live.ownerId !== current.ownerId) throw deny();
      await options.db.query('SELECT 1');
      const result = await action();
      await options.db.query('SELECT 1');
      return result;
    };
    // All source policies must enclose the read, including a mixed-provider batch.
    let read: () => Promise<T> = consume;
    for (const provider of new Set(sources)) {
      if (!provider) continue;
      const next = read;
      read = () => provider.withRead(current, next);
    }
    return options.db.withReadConsumerGuard(() => options.db.withCommitGuard(guards, read));
  };
  return {
    readMany,
    read: <T>(actor: { tenantId: string; userId: string }, id: string, action: () => Promise<T>) =>
      readMany(actor, [id], action),
    async assertTransferable(actor: { tenantId: string; userId: string }, id: string) {
      const current = await owner(actor),
        guards: SqliteStatement[] = [];
      const provider = await association(current, id, guards);
      provider?.assertTransferable();
    }
  };
}
