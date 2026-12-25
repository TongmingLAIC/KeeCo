import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RunRecord } from '@keeco/agent-runtime';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import {
  createWhiteboardPlugin,
  objectBody,
  whiteboardTools,
  type BoardActor
} from '@keeco/plugins/whiteboard';
import { SqliteDatabase } from '@keeco/storage/local';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteWhiteboardStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const rectBody = (text: string) =>
  objectBody.parse({ kind: 'rect', x: 10, y: 20, width: 160, height: 80, text });

function makeRun(ownerId: string, sessionId: string): RunRecord {
  const now = new Date().toISOString();
  return {
    id: newEntityId(),
    workspaceId: 'ws-test',
    binding: { kind: 'local-owner' },
    input: {
      principal: {
        tenantId: 'tenant-test',
        subject: { kind: 'user', id: ownerId }
      },
      sessionContext: { sessionId }
    },
    createdAt: now,
    updatedAt: now
  } as unknown as RunRecord;
}

function formatOffsetTimestamp(ms: number, offsetHours: number): string {
  const shifted = new Date(ms + offsetHours * 3600_000);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  const sign = offsetHours >= 0 ? '+' : '-';
  const absHours = Math.abs(offsetHours);
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}` +
    `${sign}${pad(absHours)}:00`
  );
}

async function setupWorld() {
  const rootDir = await mkdtemp(join(tmpdir(), 'keeco-whiteboard-replay-'));
  cleanup.push(() => rm(rootDir, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(rootDir, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const { ownerId } = await ensureTestLocalOwner(db);
  const store = await openSqliteWhiteboardStore(db);
  const root = new Context();
  const plugin = root.plugin(createWhiteboardPlugin(store));
  await plugin;
  cleanup.push(() => plugin.dispose());
  const human: BoardActor = { ownerId, source: 'human' };
  const service = root.whiteboard;
  const board = await service.create(human, '白板安全测试');
  return { db, store, ownerId, human, service, board };
}

describe('whiteboard replay isolation and scope expiry', () => {
  it('returns the original operation result on whiteboard.apply replay without leaking later human edits', async () => {
    const { ownerId, human, service, board } = await setupWorld();
    const seeded = await service.command(human, board.id, {
      action: 'apply',
      batch: { key: 'seed', creates: [{ ref: 'a', body: rectBody('共享节点') }] }
    });
    const sessionId = newEntityId();
    const scoped = await service.command(human, board.id, {
      action: 'scope',
      version: seeded.version,
      sessionId,
      ids: [seeded.objects[0]!.id]
    });
    const scopeId = scoped.scopes[0]!.id;

    const tools = whiteboardTools(
      () => service,
      async () => ownerId
    );
    const applyTool = tools.find((t) => t.id === 'whiteboard.apply')!;
    const run = makeRun(ownerId, sessionId);
    const applyInput = {
      boardId: board.id,
      scopeId,
      batch: {
        reads: [{ id: seeded.objects[0]!.id, version: seeded.objects[0]!.version }],
        creates: [{ ref: 'agent-box', body: rectBody('AI 新增节点') }]
      }
    };

    const first = (await applyTool.run(applyInput, run, undefined, { callId: 'apply-1' })) as {
      boardId: string;
      version: number;
      changed?: { id: string; version: number }[];
    };
    expect(first.changed).toHaveLength(1);
    const agentObjectId = first.changed![0]!.id;

    const afterHumanEdit = await service.command(human, board.id, {
      action: 'apply',
      batch: { key: 'human-private', creates: [{ ref: 'p', body: rectBody('人类私有内容') }] }
    });
    const privateObjectId = afterHumanEdit.objects.find((o) => o.text === '人类私有内容')!.id;

    const replayed = (await applyTool.run(applyInput, run, undefined, { callId: 'apply-1' })) as {
      boardId: string;
      version: number;
      changed?: { id: string; version: number }[];
    };
    expect(replayed.changed).toEqual(first.changed);
    expect(replayed.changed?.map((o) => o.id)).toEqual([agentObjectId]);
    expect(replayed.changed?.map((o) => o.id)).not.toContain(privateObjectId);
  });

  it('returns the original note on whiteboard.note replay without leaking later private notes', async () => {
    const { ownerId, human, service, board } = await setupWorld();
    const seeded = await service.command(human, board.id, {
      action: 'apply',
      batch: {
        key: 'seed',
        creates: [
          { ref: 'shared', body: rectBody('共享内容') },
          { ref: 'secret', body: rectBody('机密内容') }
        ]
      }
    });
    const sharedObj = seeded.objects.find((o) => o.text === '共享内容')!;
    const secretObj = seeded.objects.find((o) => o.text === '机密内容')!;

    const sessionId = newEntityId();
    const scoped = await service.command(human, board.id, {
      action: 'scope',
      version: seeded.version,
      sessionId,
      ids: [sharedObj.id]
    });
    const scopeId = scoped.scopes[0]!.id;

    const tools = whiteboardTools(
      () => service,
      async () => ownerId
    );
    const noteTool = tools.find((t) => t.id === 'whiteboard.note')!;
    const run = makeRun(ownerId, sessionId);
    const noteInput = {
      boardId: board.id,
      scopeId,
      version: scoped.version,
      ids: [sharedObj.id],
      title: 'Agent 整理笔记',
      markdown: '# Agent 整理笔记\n\n![白板图示](whiteboard.svg)'
    };

    const first = (await noteTool.run(noteInput, run, undefined, { callId: 'note-1' })) as {
      boardId: string;
      version: number;
      note?: { id?: string; title?: string };
    };
    expect(first.note?.title).toBe('Agent 整理笔记');
    expect(first.note?.id).toBeTruthy();

    const afterHumanNote = await service.command(human, board.id, {
      action: 'note',
      key: 'human-private-note',
      version: first.version,
      ids: [secretObj.id],
      title: '人类私有笔记',
      markdown: '# 机密会议纪要'
    });
    const privateNote = afterHumanNote.notes.find((n) => n.title === '人类私有笔记')!;

    const replayed = (await noteTool.run(noteInput, run, undefined, { callId: 'note-1' })) as {
      boardId: string;
      version: number;
      note?: { id?: string; title?: string };
    };
    expect(replayed.note).toEqual(first.note);
    expect(replayed.note?.id).not.toBe(privateNote.id);
    expect(replayed.note?.title).not.toBe('人类私有笔记');
  });

  it('fails closed for malformed and expired non-UTC offset scope expiresAt timestamps', async () => {
    const { store, ownerId, human, service, board } = await setupWorld();
    const malformedSession = newEntityId();
    const offsetExpiredSession = newEntityId();
    const malformedScopeId = newEntityId();
    const offsetExpiredScopeId = newEntityId();

    // 1 hour in the past in UTC, but formatted with +08:00 so its local string is > current UTC ISO string.
    const expiredPlus8 = formatOffsetTimestamp(Date.now() - 3600_000, 8);
    expect(expiredPlus8 > new Date().toISOString()).toBe(true);

    const current = (await store.read(board.id))!;
    const saved = await store.save(
      {
        ...current,
        version: current.version + 1,
        scopes: [
          {
            id: malformedScopeId,
            sessionId: malformedSession,
            ids: [],
            reads: [],
            createdIds: [],
            createdAtBoardVersion: current.version + 1,
            expiresAt: 'not-a-date'
          },
          {
            id: offsetExpiredScopeId,
            sessionId: offsetExpiredSession,
            ids: [],
            reads: [],
            createdIds: [],
            createdAtBoardVersion: current.version + 1,
            expiresAt: expiredPlus8
          }
        ]
      },
      current.version
    );
    expect(saved).toBe(true);

    const malformedAgent: BoardActor = {
      ownerId,
      source: 'agent',
      sessionId: malformedSession,
      scopeId: malformedScopeId
    };
    const offsetAgent: BoardActor = {
      ownerId,
      source: 'agent',
      sessionId: offsetExpiredSession,
      scopeId: offsetExpiredScopeId
    };

    expect(await service.scopes(malformedAgent)).toEqual([]);
    expect(await service.scopes(offsetAgent)).toEqual([]);
    await expect(service.read(malformedAgent, board.id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(service.read(offsetAgent, board.id)).rejects.toMatchObject({ statusCode: 403 });

    const freshSession = newEntityId();
    const refreshed = await service.command(human, board.id, {
      action: 'scope',
      version: current.version + 1,
      sessionId: freshSession,
      ids: []
    });
    expect(refreshed.scopes.map((s) => s.sessionId)).toEqual([freshSession]);
  });
});
