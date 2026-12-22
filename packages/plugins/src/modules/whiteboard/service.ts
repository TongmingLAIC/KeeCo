import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { z } from 'zod';
import {
  batchSchema,
  boardSvg,
  commandSchema,
  entityId,
  textLines,
  type BoardBatch,
  type BoardCommand,
  type BoardObject,
  type BoardOperation,
  type BoardScope,
  type Whiteboard
} from './model.js';
import type { WhiteboardStore } from './store.js';
import type { ApplicationInvocation } from '@keeco/contracts';

export type WhiteboardPermission =
  | 'whiteboard.read'
  | 'whiteboard.create'
  | 'whiteboard.edit'
  | 'whiteboard.notes'
  | 'whiteboard.share'
  | 'whiteboard.export';
export type WhiteboardApplicationGuard = <T>(
  actor: BoardActor,
  permission: WhiteboardPermission,
  action: () => Promise<T>
) => Promise<T>;
export interface WhiteboardServiceOptions {
  application?: WhiteboardApplicationGuard;
  snapshot?<T>(actor: BoardActor, board: Whiteboard, action: () => Promise<T>): Promise<T>;
  session?<T>(actor: BoardActor, write: boolean, action: () => Promise<T>): Promise<T>;
}

export const boardError = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });
export interface BoardActor {
  ownerId: string;
  source: 'human' | 'agent';
  runId?: string;
  sessionId?: string;
  scopeId?: string;
  signal?: AbortSignal;
  invocation?: ApplicationInvocation;
}
function isScopeActive(expiresAt: string, nowMs = Date.now()): boolean {
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed > nowMs;
}

export class WhiteboardService {
  private active = true;
  private pending = new Set<Promise<unknown>>();
  private disposers = new Set<() => void>();
  constructor(
    private readonly store: WhiteboardStore,
    private readonly options: WhiteboardServiceOptions = {}
  ) {}
  get lifecycle() {
    const isActive = () => this.active;
    const disposers = this.disposers;
    return {
      get active() {
        return isActive();
      },
      onDispose(callback: () => void) {
        disposers.add(callback);
        return () => {
          disposers.delete(callback);
        };
      }
    };
  }
  private check(actor: BoardActor) {
    actor.signal?.throwIfAborted();
    if (!this.active) throw boardError(503, '白板插件暂不可用。');
    if (!entityId.safeParse(actor.ownerId).success) throw boardError(403, '本机所有者不可用。');
  }
  private async admitted<T>(
    actor: BoardActor,
    permission: WhiteboardPermission,
    action: () => Promise<T>
  ): Promise<T> {
    this.check(actor);
    if (this.options.application && actor.source === 'agent' && actor.invocation?.kind !== 'agent')
      throw boardError(403, '白板调用缺少原始执行证明。');
    const work = async () => {
      this.check(actor);
      const result = await action();
      this.check(actor);
      return result;
    };
    const session = () =>
      actor.sessionId && this.options.session
        ? this.options.session(actor, permission !== 'whiteboard.read', work)
        : work();
    const access = () =>
      this.options.application ? this.options.application(actor, permission, session) : session();
    const consume = () =>
      permission !== 'whiteboard.read' &&
      permission !== 'whiteboard.create' &&
      this.options.application
        ? this.options.application(actor, 'whiteboard.read', access)
        : access();
    const task =
      actor.invocation?.kind === 'agent' ? actor.invocation.withCommitGuard(consume) : consume();
    this.pending.add(task);
    try {
      const result = await task;
      this.check(actor);
      return result;
    } finally {
      this.pending.delete(task);
    }
  }
  async dispose() {
    this.active = false;
    for (const callback of this.disposers) callback();
    this.disposers.clear();
    await Promise.allSettled([...this.pending]);
  }
  private async owned(actor: BoardActor, id: string) {
    this.check(actor);
    const board = await this.store.read(id);
    this.check(actor);
    if (!board || board.ownerId !== actor.ownerId) throw boardError(404, '白板不存在或无权访问。');
    return board;
  }
  private scope(actor: BoardActor, board: Whiteboard): BoardScope | undefined {
    if (actor.source === 'human') return;
    const scope = board.scopes.find(
      (s) => s.id === actor.scopeId && s.sessionId === actor.sessionId && isScopeActive(s.expiresAt)
    );
    if (!scope) throw boardError(403, '请先在白板中选择内容并交给当前会话。');
    return scope;
  }
  private snapshot<T>(actor: BoardActor, board: Whiteboard, action: () => Promise<T>) {
    const work = async () => {
      this.check(actor);
      this.scope(actor, board);
      const result = await action();
      this.check(actor);
      this.scope(actor, board);
      return result;
    };
    return this.options.snapshot ? this.options.snapshot(actor, board, work) : work();
  }
  /** Original board snapshot consumed under current permission; IDs are not an authority. */
  selection<T>(
    actor: BoardActor,
    id: string,
    version: number,
    ids: string[],
    permission: 'whiteboard.export' | 'whiteboard.share',
    action: (board: Whiteboard, objects: BoardObject[]) => Promise<T>
  ) {
    return this.admitted(actor, permission, async () => {
      const board = await this.owned(actor, id);
      if (board.version !== version) throw boardError(409, '白板已更新，请重新选择后重试。');
      if (ids.length > 2000 || new Set(ids).size !== ids.length)
        throw boardError(400, '选区无效。');
      const objects = ids.map((id) => {
        const object = board.objects.find((object) => object.id === id);
        if (!object) throw boardError(409, '选区已变化。');
        const scope = this.scope(actor, board);
        if (scope && ![...scope.ids, ...scope.createdIds].includes(id))
          throw boardError(403, '对象不在本次选区内。');
        return object;
      });
      return this.snapshot(actor, board, () => action(board, objects));
    });
  }
  list(actor: BoardActor) {
    return this.admitted(actor, 'whiteboard.read', () => this.store.list(actor.ownerId));
  }
  listPage(actor: BoardActor, input: { limit?: number; cursor?: string } = {}) {
    return this.admitted(actor, 'whiteboard.read', async () => {
      const parsed = z
        .strictObject({
          limit: z.number().int().min(1).max(200).default(50),
          cursor: z.string().max(100).optional()
        })
        .safeParse(input);
      if (!parsed.success) throw boardError(400, '白板分页参数无效。');
      const { limit, cursor } = parsed.data;
      const boundary =
        cursor === undefined
          ? undefined
          : z.tuple([z.iso.datetime({ precision: 3 }), entityId]).safeParse(cursor.split('|'));
      if (boundary && !boundary.success)
        throw boardError(400, '白板分页位置无效，请重新读取目录。');
      const before = boundary?.success
        ? { updatedAt: boundary.data[0], id: boundary.data[1] }
        : undefined;
      const rows = await this.store.list(actor.ownerId, {
        limit: limit + 1,
        ...(before ? { before } : {})
      });
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor: rows.length > limit && last ? `${last.updatedAt}|${last.id}` : null
      };
    });
  }
  create(actor: BoardActor, title: string, imported?: BoardObject[]) {
    return this.admitted(actor, 'whiteboard.create', async () => {
      if (actor.source !== 'human') throw boardError(403, '请从工作区创建白板。');
      const now = new Date().toISOString();
      const board: Whiteboard = {
        id: newEntityId(),
        ownerId: actor.ownerId,
        title: z.string().trim().min(1).max(160).parse(title),
        version: 1,
        objects: [],
        operations: [],
        scopes: [],
        notes: [],
        createdAt: now,
        updatedAt: now
      };
      if (imported) {
        if (new Set(imported.map((o) => o.id)).size !== imported.length)
          throw boardError(400, '备份包含重复对象。');
        const refs = new Map(imported.map((o, i) => [o.id, `import${i}`]));
        const mapped = (id: string) => {
          const ref = refs.get(id);
          if (!ref) throw boardError(400, '备份中有未包含的对象引用，请导出完整分组或白板。');
          return ref;
        };
        this.apply(
          board,
          batchSchema.parse({
            key: 'import',
            creates: imported.map(({ id, version: _version, ...body }) => ({
              ref: mapped(id),
              body: {
                ...body,
                ...(body.from ? { from: mapped(body.from) } : {}),
                ...(body.to ? { to: mapped(body.to) } : {}),
                ...(body.group ? { group: mapped(body.group) } : {})
              }
            }))
          }),
          actor
        );
        board.version = 2;
        if (board.objects.reduce((n, o) => n + o.points.length, 0) > 100000)
          throw boardError(413, '备份笔迹超出容量。');
      }
      this.check(actor);
      if (!(await this.store.save(board, null))) throw boardError(409, '创建白板失败，请重试。');
      return board;
    });
  }
  read(actor: BoardActor, id: string) {
    return this.admitted(actor, 'whiteboard.read', async () => {
      const board = await this.owned(actor, id),
        scope = this.scope(actor, board);
      return this.snapshot(actor, board, async () =>
        scope
          ? {
              ...board,
              objects: board.objects.filter((o) =>
                [...scope.ids, ...scope.createdIds].includes(o.id)
              ),
              notes: [],
              operations: [],
              scopes: [scope]
            }
          : board
      );
    });
  }
  async scopes(actor: BoardActor) {
    return this.admitted(actor, 'whiteboard.read', async () => {
      const result: { boardId: string; title: string; scopeId: string; expiresAt: string }[] = [];
      // Traverse every bounded page inside the original authorization lifetime.
      let before: { updatedAt: string; id: string } | undefined;
      for (;;) {
        const rows = await this.store.list(actor.ownerId, {
          limit: 200,
          ...(before ? { before } : {})
        });
        this.check(actor);
        for (const row of rows) {
          const board = await this.owned(actor, row.id);
          for (const s of board.scopes.filter(
            (s) => s.sessionId === actor.sessionId && isScopeActive(s.expiresAt)
          ))
            await this.snapshot({ ...actor, scopeId: s.id }, board, async () =>
              result.push({
                boardId: board.id,
                title: board.title,
                scopeId: s.id,
                expiresAt: s.expiresAt
              })
            );
        }
        if (rows.length < 200) break;
        const last = rows.at(-1)!;
        before = { updatedAt: last.updatedAt, id: last.id };
      }
      return result;
    });
  }
  command(actor: BoardActor, id: string, raw: unknown): Promise<Whiteboard> {
    const parsed = commandSchema.safeParse(raw);
    if (!parsed.success) return Promise.reject(boardError(400, '白板操作参数无效。'));
    const command = parsed.data;
    if (command.action === 'scope') actor = { ...actor, sessionId: command.sessionId };
    const permission =
      command.action === 'scope'
        ? 'whiteboard.share'
        : ['note', 'editNote'].includes(command.action)
          ? 'whiteboard.notes'
          : 'whiteboard.edit';
    return this.admitted(actor, permission, async () => {
      for (let retry = 0; retry < 5; retry++) {
        const board = await this.owned(actor, id),
          previous = board.version;
        const scope = this.scope(actor, board);
        const key =
          command.action === 'apply'
            ? command.batch.key
            : 'key' in command
              ? command.key
              : undefined;
        const digest = createHash('sha256')
          .update(JSON.stringify({ command, source: actor.source, scope: actor.scopeId ?? null }))
          .digest('hex');
        const repeated = key && board.operations.find((o) => o.key === key);
        if (repeated) {
          if (repeated.digest !== digest) throw boardError(409, '重复请求内容发生变化。');
          return this.snapshot(actor, board, async () => board);
        }
        if (scope) {
          if (!['apply', 'note'].includes(command.action))
            throw boardError(403, '此操作不在白板授权范围内。');
          // Explicit read versions let an agent recover after re-inspecting human edits.
          // Notes already require the exact current board version below.
          if (command.action === 'apply')
            for (const read of scope.reads)
              this.expect(board, command.batch.reads.find((r) => r.id === read.id) ?? read);
        }
        this.mutate(board, command, actor, scope, digest);
        board.version++;
        board.updatedAt = new Date().toISOString();
        if (
          board.objects.length > 2000 ||
          board.objects.reduce((n, o) => n + o.points.length, 0) > 100000
        )
          throw boardError(413, '内容超过当前白板容量，请分成多张白板。');
        this.check(actor);
        if (await this.store.save(board, previous))
          return this.snapshot(actor, board, async () => board);
      }
      throw boardError(409, '白板正在被修改，请刷新后重试。');
    });
  }
  private expect(board: Whiteboard, expected: { id: string; version: number }) {
    const object = board.objects.find((o) => o.id === expected.id);
    if (!object || object.version !== expected.version)
      throw boardError(409, '内容已被修改，请重新读取后合并，未覆盖已有内容。');
    return object;
  }
  /** Restoring an unchanged snapshot gives it a fresh version. Trace only proven
   * compensation edges; an independent edit, even with equal text, still conflicts. */
  private restoredVersion(board: Whiteboard, object: BoardObject): number {
    let version = object.version;
    for (let step = 0; step < board.operations.length; step++) {
      const restoration = board.operations.find((op) =>
        op.after.some((after) => after.id === object.id && after.version === version)
      );
      const original =
        restoration && board.operations.find((op) => op.revertedBy === restoration.id);
      const before = original?.before.find((before) => before.id === object.id);
      if (!before || before.version >= version) break;
      version = before.version;
    }
    return version;
  }
  private expectRevert(board: Whiteboard, expected: BoardObject) {
    const current = board.objects.find((object) => object.id === expected.id);
    if (!current || this.restoredVersion(board, current) !== this.restoredVersion(board, expected))
      throw boardError(409, '内容已被修改，请重新读取后合并，未覆盖已有内容。');
  }
  private apply(
    board: Whiteboard,
    batch: BoardBatch,
    actor: BoardActor,
    scope?: BoardScope
  ): Pick<BoardOperation, 'before' | 'after'> {
    for (const expected of batch.reads) this.expect(board, expected);
    const changed = [...batch.updates, ...batch.deletes];
    if (
      new Set(changed.map((o) => o.id)).size !== changed.length ||
      new Set(batch.creates.map((o) => o.ref)).size !== batch.creates.length
    )
      throw boardError(400, '同一批次不能重复修改对象或重复创建引用。');
    const allowed = scope ? new Set([...scope.ids, ...scope.createdIds]) : undefined;
    for (const expected of [...changed, ...batch.reads]) {
      const o = this.expect(board, expected);
      if (allowed && !allowed.has(o.id)) throw boardError(403, '对象不在本次选区内。');
      if (o.locked && actor.source === 'agent' && changed.some((c) => c.id === o.id))
        throw boardError(403, '锁定对象不可由智能体修改。');
    }
    const before = changed.map((o) => structuredClone(this.expect(board, o)));
    const refs = new Map(batch.creates.map((o) => [o.ref, newEntityId()]));
    const after: BoardObject[] = [
      ...batch.updates.map((o) => ({ ...o.body, id: o.id, version: board.version + 1 })),
      ...batch.creates.map((o) => ({ ...o.body, id: refs.get(o.ref)!, version: board.version + 1 }))
    ].map((o) => ({
      ...o,
      ...(o.from ? { from: refs.get(o.from) ?? o.from } : {}),
      ...(o.to ? { to: refs.get(o.to) ?? o.to } : {}),
      ...(o.group ? { group: refs.get(o.group) ?? o.group } : {})
    }));
    for (const o of after) {
      if (o.text) o.height = Math.max(o.height, textLines(o).length * o.fontSize * 1.4 + 20);
      if (o.height > 20000) throw boardError(413, '文字过长，请拆分为多个文字块。');
    }
    const next = [...board.objects.filter((o) => !changed.some((c) => c.id === o.id)), ...after];
    for (const o of next) {
      for (const target of [o.from, o.to, o.group].filter((r): r is string => Boolean(r))) {
        if (!next.some((n) => n.id === target))
          throw boardError(409, '对象仍有连接或分组引用，请一起调整。');
        if (
          allowed &&
          after.includes(o) &&
          !allowed.has(target) &&
          ![...refs.values()].includes(target)
        )
          throw boardError(403, '连接目标不在本次授权范围内。');
      }
      if (o.kind === 'image' && !o.image) throw boardError(400, '图片内容缺失。');
    }
    board.objects = next;
    if (scope) {
      scope.createdIds.push(...refs.values());
      scope.reads = board.objects
        .filter((o) => [...scope.ids, ...scope.createdIds].includes(o.id))
        .map((o) => ({ id: o.id, version: o.version }));
    }
    return { before, after };
  }
  private mutate(
    board: Whiteboard,
    command: BoardCommand,
    actor: BoardActor,
    scope: BoardScope | undefined,
    digest: string
  ) {
    const operation = (key: string, before: BoardObject[], after: BoardObject[]) => {
      const record: BoardOperation = {
        id: newEntityId(),
        key,
        digest,
        before,
        after,
        source: actor.source,
        ...(actor.runId ? { runId: actor.runId } : {}),
        version: board.version + 1,
        at: new Date().toISOString()
      };
      board.operations.push(record);
      return record;
    };
    if (command.action === 'apply') {
      const { before, after } = this.apply(board, batchSchema.parse(command.batch), actor, scope);
      operation(command.batch.key, before, after);
    } else if (command.action === 'revert') {
      const original = board.operations.find((o) => o.id === command.operationId);
      if (!original || original.revertedBy || (!original.before.length && !original.after.length))
        throw boardError(409, '这次修改无法撤销或已撤销。');
      for (const o of original.after) this.expectRevert(board, o);
      for (const o of original.before.filter((o) => !original.after.some((a) => a.id === o.id)))
        if (board.objects.some((n) => n.id === o.id))
          throw boardError(409, '对象已经恢复，不能再次覆盖。');
      const afterIds = new Set(original.after.map((o) => o.id));
      const restored = original.before.map((o) => ({ ...o, version: board.version + 1 }));
      const next = [...board.objects.filter((o) => !afterIds.has(o.id)), ...restored];
      for (const o of next)
        for (const ref of [o.from, o.to, o.group])
          if (ref && !next.some((n) => n.id === ref))
            throw boardError(409, '后续内容引用了这些对象，不能直接撤销。');
      board.objects = next;
      original.revertedBy = operation(command.key, original.after, restored).id;
    } else if (command.action === 'rename') {
      if (command.version !== board.version) throw boardError(409, '白板已更新，请重试。');
      board.title = command.title;
    } else if (command.action === 'scope') {
      if (command.version !== board.version)
        throw boardError(409, '白板已更新，请重新选择后分享。');
      const objects = command.ids.map((id) => {
        const o = board.objects.find((o) => o.id === id);
        if (!o) throw boardError(404, '选区已变化。');
        return o;
      });
      board.scopes = board.scopes.filter(
        (s) => s.sessionId !== command.sessionId && isScopeActive(s.expiresAt)
      );
      board.scopes.push({
        createdAtBoardVersion: board.version + 1,
        id: newEntityId(),
        sessionId: command.sessionId,
        ids: objects.map((o) => o.id),
        reads: objects.map((o) => ({ id: o.id, version: o.version })),
        createdIds: [],
        expiresAt: new Date(Date.now() + 3600000).toISOString()
      });
    } else if (command.action === 'note') {
      if (command.version !== board.version)
        throw boardError(409, '白板已更新，请重新确认整理版本。');
      const objects = command.ids.map((id) => {
        if (scope && ![...scope.ids, ...scope.createdIds].includes(id))
          throw boardError(403, '笔记内容超出选区。');
        const o = board.objects.find((o) => o.id === id);
        if (!o) throw boardError(404, '笔记来源已变化。');
        return o;
      });
      const markdown =
        command.markdown ??
        `# ${command.title}\n\n${objects
          .filter((o) => o.text)
          .map((o) => o.text)
          .join('\n\n')}\n\n![白板原图](whiteboard.svg)\n`;
      board.notes.push({
        id: newEntityId(),
        title: command.title,
        markdown,
        version: 1,
        sourceVersion: board.version,
        objectIds: objects.map((o) => o.id),
        svg: boardSvg(objects),
        createdAt: new Date().toISOString()
      });
      operation(command.key, [], []);
    } else {
      const note = board.notes.find((n) => n.id === command.noteId);
      if (!note || note.version !== command.version)
        throw boardError(409, '笔记已更新，请重新读取。');
      note.markdown = command.markdown;
      note.version++;
    }
  }
}
