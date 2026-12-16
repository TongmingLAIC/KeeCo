import type { ArtifactMetaStore, ArtifactService } from '@keeco/artifacts';
import { isEntityId } from '@keeco/ids';
import {
  boardSvg,
  type WhiteboardApplicationGuard,
  type WhiteboardService
} from '@keeco/plugins/whiteboard';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import { createHash } from 'node:crypto';
import { DocumentHostAttachments } from './document-attachments.js';
import { meetingSessionGuards } from './local-meeting-audio.js';

type Actor = { ownerId: string; tenantId: string; userId: string };
const deny = () => Object.assign(new Error('白板来源或读取权限已变化。'), { statusCode: 403 });
export function parseWhiteboardPublication(key: string | null) {
  if (!key?.startsWith('whiteboard-image-')) return null;
  const p = key.split(':');
  if (
    p.length !== 9 ||
    !['whiteboard-image-v1', 'whiteboard-image-v2'].includes(p[0]!) ||
    ![p[1], p[2], p[7]].every((id) => !!id && isEntityId(id)) ||
    !(p[0] === 'whiteboard-image-v1' ? isEntityId(p[8]!) : p[8] === 'snapshot') ||
    !/^[1-9][0-9]*$/.test(p[3]!) ||
    !Number.isSafeInteger(Number(p[3])) ||
    !/^[a-f0-9]{64}$/.test(p[6]!) ||
    !((p[4] === 'none' && p[5] === 'none') || (isEntityId(p[4]!) && isEntityId(p[5]!)))
  )
    throw deny();
  return {
    ownerId: p[1]!,
    boardId: p[2]!,
    version: Number(p[3]),
    sessionId: p[4] === 'none' ? undefined : p[4],
    scopeId: p[5] === 'none' ? undefined : p[5],
    selectionDigest: p[6]!,
    creatorId: p[7]!,
    publicationId: p[8]!
  };
}

/** Provenance remains on the original immutable artifact publication; no new resource ledger. */
export function localWhiteboardMaterial(options: {
  db: SqliteDatabase;
  artifacts: ArtifactService;
  meta: ArtifactMetaStore;
  owner(): Promise<Actor | null>;
  service(): WhiteboardService;
  application: WhiteboardApplicationGuard;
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
      return false;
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
    const source = parseWhiteboardPublication(key);
    if (!source) return false;
    if (
      source.ownerId !== actor.ownerId ||
      source.creatorId !== actor.userId ||
      record.createdBy !== actor.userId
    )
      throw deny();
    guards.push({
      sql: 'SELECT 1 FROM whiteboards WHERE id=? AND owner_id=?',
      params: [source.boardId, actor.ownerId],
      expectRows: 1
    });
    if (source.sessionId && source.scopeId)
      guards.push(...meetingSessionGuards(actor, source.sessionId, false), {
        sql: "SELECT 1 FROM whiteboards b,json_each(b.body,'$.scopes') s WHERE b.id=? AND json_extract(s.value,'$.id')=? AND json_extract(s.value,'$.sessionId')=? AND json_extract(s.value,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now')",
        params: [source.boardId, source.scopeId, source.sessionId],
        expectRows: 1
      });
    return true;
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
    return options.db.withReadConsumerGuard(() =>
      options.db.withCommitGuard(guards, () =>
        sources.some(Boolean)
          ? options.application(
              { ownerId: current.ownerId, source: 'human' },
              'whiteboard.read',
              consume
            )
          : consume()
      )
    );
  };
  return {
    readMany,
    read: <T>(actor: { tenantId: string; userId: string }, id: string, action: () => Promise<T>) =>
      readMany(actor, [id], action),
    async assertTransferable(actor: { tenantId: string; userId: string }, id: string) {
      const current = await owner(actor),
        guards: SqliteStatement[] = [];
      if (await association(current, id, guards))
        throw Object.assign(new Error('此白板快照暂不支持跨设备转移，请保留原设备上的内容。'), {
          statusCode: 409
        });
    },
    async publish(
      actor: { tenantId: string; userId: string },
      boardId: string,
      input: { version: number; ids: string[]; sessionId?: string }
    ) {
      const service = options.service(),
        lifecycle = service.lifecycle;
      try {
        return await options.db.withLifecycleCommitGuard(lifecycle, async () => {
          const current = await owner(actor);
          const human = { ownerId: current.ownerId, source: 'human' as const };
          const work = async () => {
            let version = input.version,
              scopeId: string | undefined;
            if (input.sessionId) {
              const currentBoard = await service.read(human, boardId);
              const existingScope = currentBoard.scopes.find(
                (scope) => scope.sessionId === input.sessionId
              );
              if (currentBoard.version === input.version + 1) {
                if (
                  !existingScope ||
                  existingScope.createdAtBoardVersion !== currentBoard.version ||
                  existingScope.expiresAt <= new Date().toISOString() ||
                  existingScope.createdIds.length ||
                  JSON.stringify(existingScope.ids) !== JSON.stringify(input.ids)
                )
                  throw Object.assign(new Error('白板分享范围已变化，请重新选择后重试。'), {
                    statusCode: 409
                  });
                version = currentBoard.version;
                scopeId = existingScope.id;
              } else {
                const board = await service.command(human, boardId, {
                  action: 'scope',
                  sessionId: input.sessionId,
                  version,
                  ids: input.ids
                });
                version = board.version;
                scopeId = board.scopes.find((scope) => scope.sessionId === input.sessionId)?.id;
              }
              if (!scopeId) throw deny();
            }
            return service.selection(
              human,
              boardId,
              version,
              input.ids,
              'whiteboard.share',
              async (board, objects) => {
                const digest = createHash('sha256')
                  .update(
                    JSON.stringify({
                      objects: objects.map(({ id, version }) => ({ id, version })),
                      svg: boardSvg(objects)
                    })
                  )
                  .digest('hex');
                const namespace = `whiteboard-image-v2:${current.ownerId}:${boardId}:${version}:${input.sessionId ?? 'none'}:${scopeId ?? 'none'}:${digest}`;
                const publication = new DocumentHostAttachments(options.artifacts, options.meta, {
                  namespace,
                  recoveryPolicy: 'retire-on-interruption',
                  personalSource: 'personal-file-v1'
                });
                const { renderWhiteboardPng } =
                  await import('@keeco/plugins/whiteboard/host/render');
                const bytes = await renderWhiteboardPng(objects);
                const guards = input.sessionId
                  ? [
                      ...meetingSessionGuards(current, input.sessionId, true),
                      {
                        sql: "SELECT 1 FROM whiteboards b,json_each(b.body,'$.scopes') s WHERE b.id=? AND json_extract(s.value,'$.id')=? AND json_extract(s.value,'$.sessionId')=? AND json_extract(s.value,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now')",
                        params: [boardId, scopeId!, input.sessionId],
                        expectRows: 1
                      }
                    ]
                  : [];
                return options.db.withCommitGuard(guards, async () => {
                  const key = `${namespace}:${current.userId}:snapshot`;
                  const existing = await options.meta.findByIdempotencyKey(current.tenantId, key);
                  if (existing?.status === 'deleted')
                    throw Object.assign(
                      new Error('此版本的白板快照已删除，请更改选区或白板内容后重新分享。'),
                      { statusCode: 409 }
                    );
                  if (existing && !['available', 'failed'].includes(existing.status))
                    throw Object.assign(
                      new Error('上次白板分享尚未完成恢复，请稍后重试或重新选择内容。'),
                      { statusCode: 409 }
                    );
                  if (existing?.status === 'failed') {
                    await options.artifacts.retryRetiredPublication({
                      tenantId: current.tenantId,
                      createdBy: current.userId,
                      idempotencyKey: key,
                      name: `${board.title}-选区.png`,
                      mediaType: 'image/png',
                      expectedDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
                      recoveryPolicy: 'retire-on-interruption',
                      personalSource: 'personal-file-v1',
                      content: (async function* () {
                        yield bytes;
                      })()
                    });
                  }
                  const attachment = await publication.publish(current, {
                    // Internal immutable publication alias, never a data entity ID.
                    id: 'snapshot',
                    name: `${board.title}-选区.png`,
                    mediaType: 'image/png',
                    content: bytes
                  });
                  await options.db.query('SELECT 1');
                  return {
                    attachmentId: attachment.artifactId ?? attachment.id,
                    boardVersion: version
                  };
                });
              }
            );
          };
          return options.db.withCommitGuard(
            input.sessionId ? meetingSessionGuards(current, input.sessionId, true) : [],
            async () => {
              await options.db.query('SELECT 1');
              return work();
            }
          );
        });
      } catch (error) {
        if (!lifecycle.active) {
          const message = '白板插件暂不可用，请在插件设置中重试。';
          throw Object.assign(new Error(message), {
            statusCode: 503,
            code: 'whiteboard_lifecycle_unavailable'
          });
        }
        throw error;
      }
    }
  };
}
