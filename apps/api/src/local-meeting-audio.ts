import { isEntityId } from '@keeco/ids';
import type { SqliteDatabase, SqliteStatement } from '@keeco/storage';
import type { ArtifactMetaStore, ArtifactService } from '@keeco/artifacts';
import type { SessionStore } from '@keeco/plugins/sessions';
import {
  authorizeMeeting,
  type MeetingApplicationGuard,
  type MeetingActor
} from '@keeco/plugins/meeting';
import { DocumentHostAttachments } from './document-attachments.js';
import type { DocumentActor, DocumentAttachment } from '@keeco/document';

const deny = () =>
  Object.assign(new Error('会议录音来源或权限已变化，请保留录音并重试。'), { statusCode: 403 });
export function meetingSessionGuards(
  actor: MeetingActor,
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
/** Original artifact publication key records trusted source identity before bytes become available. */
export function localMeetingAudio(options: {
  db: SqliteDatabase;
  meta: ArtifactMetaStore;
  artifacts: ArtifactService;
  sessions: SessionStore;
  owner(): Promise<{ ownerId: string; userId: string; tenantId: string } | null>;
  application: MeetingApplicationGuard;
}) {
  const actorOf = async (actor: DocumentActor) => {
    const current = await options.owner();
    if (!current || actor.tenantId !== current.tenantId || actor.userId !== current.userId)
      throw deny();
    return current;
  };
  const associations = async (
    actor: Awaited<ReturnType<typeof actorOf>>,
    id: string,
    guards?: SqliteStatement[]
  ) => {
    const record =
      (await options.meta.findByIdempotencyKey(
        actor.tenantId,
        `document-host:${actor.userId}:${id}`
      )) ?? (await options.meta.get(actor.tenantId, id));
    if (!record) {
      guards?.push({
        sql: 'SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM artifacts WHERE tenant_id=? AND (id=? OR idempotency_key=?))',
        repeatableRead: true,
        params: [actor.tenantId, id, `document-host:${actor.userId}:${id}`],
        expectRows: 1
      });
      return [];
    }
    // Match the original attachment owner's alias-first resolution and freeze that identity.
    guards?.push({
      sql: 'SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM artifacts WHERE tenant_id=? AND idempotency_key=? AND id!=?)',
      repeatableRead: true,
      params: [actor.tenantId, `document-host:${actor.userId}:${id}`, record.id],
      expectRows: 1
    });
    const sessions = new Set<string>();
    const aliases = new Set([id, record.id]);
    const key = await options.meta.readPublicationKey(actor.tenantId, record.id);
    guards?.push({
      sql: 'SELECT 1 FROM artifacts WHERE tenant_id=? AND id=? AND idempotency_key IS ? AND created_by IS ?',
      repeatableRead: true,
      params: [actor.tenantId, record.id, key, record.createdBy ?? null],
      expectRows: 1
    });
    const personalPrefix = `document-host:${actor.userId}:`;
    if (key?.startsWith(personalPrefix)) aliases.add(key.slice(personalPrefix.length));
    if (key?.startsWith('meeting-audio-v1:')) {
      const parts = key.split(':');
      if (
        parts.length !== 6 ||
        parts.slice(1).some((part) => !isEntityId(part)) ||
        parts[1] !== actor.ownerId ||
        parts[4] !== actor.userId ||
        record.createdBy !== actor.userId
      )
        throw deny();
      const source = (
        await options.db.query(
          "SELECT 1 FROM session_meetings m WHERE m.session_id=? AND m.owner_id=? AND EXISTS(SELECT 1 FROM json_each(m.body,'$.captureIds') WHERE value=?)",
          [parts[2]!, actor.ownerId, parts[3]!]
        )
      ).rows;
      guards?.push({
        sql: "SELECT 1 FROM session_meetings m WHERE m.session_id=? AND m.owner_id=? AND EXISTS(SELECT 1 FROM json_each(m.body,'$.captureIds') WHERE value=?)",
        repeatableRead: true,
        params: [parts[2]!, actor.ownerId, parts[3]!],
        expectRows: 1
      });
      if (!source.length) throw deny();
      sessions.add(parts[2]!);
      aliases.add(parts[5]!);
    }
    const aliasesJson = JSON.stringify([...aliases].sort());
    const relationFilter =
      "EXISTS(SELECT 1 FROM json_each(m.body,'$.audioIds') WHERE value IN (SELECT value FROM json_each(?))) OR EXISTS(SELECT 1 FROM json_each(m.body,'$.audioSegments') WHERE json_extract(value,'$.attachmentId') IN (SELECT value FROM json_each(?)))";
    const rows = (
      await options.db.query(
        `SELECT session_id,owner_id FROM session_meetings m WHERE ${relationFilter}`,
        [aliasesJson, aliasesJson]
      )
    ).rows;
    guards?.push({
      sql: `SELECT 1 WHERE (SELECT coalesce(group_concat(session_id || ':' || owner_id, ','),'') FROM (SELECT session_id,owner_id FROM session_meetings m WHERE ${relationFilter} ORDER BY session_id,owner_id))=?`,
      repeatableRead: true,
      params: [
        aliasesJson,
        aliasesJson,
        rows
          .map((row) => `${row.session_id}:${row.owner_id}`)
          .sort()
          .join(',')
      ],
      expectRows: 1
    });
    for (const row of rows) {
      if (row.owner_id !== actor.ownerId) throw deny();
      sessions.add(String(row.session_id));
    }
    return [...sessions].sort();
  };
  const read = async <T>(actor: DocumentActor, id: string, action: () => Promise<T>) => {
    const owner = await actorOf(actor);
    const validate = async () => {
      const live = await actorOf(actor);
      if (live.ownerId !== owner.ownerId) throw deny();
      const ids = await associations(owner, id);
      for (const sessionId of ids)
        await authorizeMeeting({ sessions: options.sessions }, owner, sessionId, false);
      if (ids.length) await options.application(owner, 'meeting.read', async () => undefined);
      return ids;
    };
    const ids = await validate();
    const consume = async () => {
      const result = await action();
      await validate();
      return result;
    };
    return ids.length
      ? options.application(owner, 'meeting.read', () =>
          options.db.withCommitGuard(
            ids.flatMap((id) => meetingSessionGuards(owner, id, false)),
            consume
          )
        )
      : consume();
  };
  /** One interval protects every dependency while original final model checks await. */
  const readMany = async <T>(
    actor: DocumentActor,
    attachmentIds: readonly string[],
    action: () => Promise<T>
  ) => {
    if (!attachmentIds.length) return action();
    const owner = await actorOf(actor);
    const ids = [...new Set(attachmentIds)].sort();
    const guards: SqliteStatement[] = [];
    const sources = await Promise.all(ids.map((id) => associations(owner, id, guards)));
    const sessionIds = [...new Set(sources.flat())].sort();
    const validate = async () => {
      const live = await actorOf(actor);
      if (live.ownerId !== owner.ownerId) throw deny();
      for (let index = 0; index < ids.length; index++) {
        if (
          JSON.stringify(await associations(owner, ids[index]!)) !== JSON.stringify(sources[index])
        )
          throw deny();
      }
      for (const sessionId of sessionIds)
        await authorizeMeeting({ sessions: options.sessions }, owner, sessionId, false);
    };
    const consume = async () => {
      await validate();
      const result = await action();
      await validate();
      // Same-worker atomic predicates cover ALL identities and memberships, including
      // ordinary attachments becoming linked while another dependency is being checked.
      await options.db.query('SELECT 1');
      return result;
    };
    return options.db.withReadConsumerGuard(() =>
      options.db.withCommitGuard(
        [...guards, ...sessionIds.flatMap((id) => meetingSessionGuards(owner, id, false))],
        () => (sessionIds.length ? options.application(owner, 'meeting.read', consume) : consume())
      )
    );
  };
  return {
    read,
    readMany,
    async publish<T>(
      actor: DocumentActor,
      query: Record<string, unknown>,
      attachment: DocumentAttachment,
      original: () => Promise<DocumentAttachment>,
      consume: (published: DocumentAttachment) => Promise<T>
    ) {
      if (query.meetingSessionId === undefined && query.meetingCaptureId === undefined)
        return consume(await original());
      const sessionId = query.meetingSessionId,
        captureId = query.meetingCaptureId;
      if (
        typeof sessionId !== 'string' ||
        typeof captureId !== 'string' ||
        !isEntityId(sessionId) ||
        !isEntityId(captureId)
      )
        throw deny();
      const owner = await actorOf(actor);
      await authorizeMeeting({ sessions: options.sessions }, owner, sessionId, true);
      const capture: SqliteStatement = {
        sql: "SELECT 1 FROM session_meetings m WHERE m.session_id=? AND m.owner_id=? AND EXISTS(SELECT 1 FROM json_each(m.body,'$.captureIds') WHERE value=?)",
        params: [sessionId, owner.ownerId, captureId],
        expectRows: 1
      };
      if (!(await options.db.query(capture.sql, capture.params)).rows.length) throw deny();
      return options.application(owner, 'meeting.read', () =>
        options.application(owner, 'meeting.capture', () =>
          options.db.withCommitGuard(
            [...meetingSessionGuards(owner, sessionId, true), capture],
            async () => {
              const scoped = new DocumentHostAttachments(options.artifacts, options.meta, {
                recoveryPolicy: 'retire-on-interruption',
                namespace: `meeting-audio-v1:${owner.ownerId}:${sessionId}:${captureId}`,
                personalSource: 'personal-file-v1'
              });
              const result = await scoped.publish(actor, attachment);
              await authorizeMeeting({ sessions: options.sessions }, owner, sessionId, true);
              await options.db.query('SELECT 1');
              return consume(result);
            }
          )
        )
      );
    }
  };
}
