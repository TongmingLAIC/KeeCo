import { newEntityId } from '@keeco/ids';
import {
  emptyTodoDetails,
  nextTodoOccurrence,
  todoDate,
  personalTodoCreateSchema,
  personalTodoUpdateSchema,
  todoDetailsSchema,
  type PersonalTodo,
  type PersonalTodoChange,
  type TodoMeetingAction,
  type PersonalTodoPage,
  type TodoDetails,
  type TodoActivity
} from '@keeco/contracts';
import type { z } from 'zod';

export type TodoRow = {
  id: string;
  title: string;
  completed: number;
  revision: number;
  initial_title: string;
  command_key: string;
  created_at: string;
  updated_at: string;
  details: string;
  initial_payload: string;
  activity: string;
  comment_receipts: string;
  series: string;
  deleted: number;
  total?: number | string;
};
export type TodoQuery = (sql: string, values: (string | number)[]) => Promise<TodoRow[]>;
export type TodoStatement = { sql: string; params: (string | number)[]; expectRows?: number };
export type TodoBatch = (statements: TodoStatement[]) => Promise<void>;
export class TodoError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export const todoDetailsMigration = [
  "ALTER TABLE personal_todos ADD COLUMN details TEXT NOT NULL DEFAULT '{}'",
  "ALTER TABLE personal_todos ADD COLUMN initial_payload TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE personal_todos ADD COLUMN activity TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE personal_todos ADD COLUMN comment_receipts TEXT NOT NULL DEFAULT '{}'",
  "ALTER TABLE personal_todos ADD COLUMN series TEXT NOT NULL DEFAULT '{}'",
  'ALTER TABLE personal_todos ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1))'
];
function meetingSource(row: TodoRow): TodoMeetingAction | undefined {
  if (row.command_key.startsWith('meeting-action:') && row.initial_payload)
    return JSON.parse(row.initial_payload).meetingAction;
}
const view = (row: TodoRow): PersonalTodo => {
  const source = meetingSource(row);
  const parsedDetails = row.details && row.details !== '{}' ? JSON.parse(row.details) : undefined;
  const parsedSeries = row.series && row.series !== '{}' ? JSON.parse(row.series) : undefined;
  return {
    ...(source ? { meetingAction: source } : {}),
    id: row.id,
    title: row.title,
    completed: row.completed === 1,
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    details: {
      ...emptyTodoDetails(),
      status: row.completed ? 'completed' : 'pending',
      ...(parsedDetails ?? {})
    },
    activity: row.activity && row.activity !== '[]' ? JSON.parse(row.activity) : [],
    ...(parsedSeries?.rootId
      ? {
          series: {
            rootId: parsedSeries.rootId,
            index: parsedSeries.index,
            ...(parsedSeries.nextId ? { nextId: parsedSeries.nextId } : {})
          }
        }
      : {})
  };
};
const event = (kind: TodoActivity['kind'], text = ''): TodoActivity => ({
  id: newEntityId(),
  kind,
  text,
  at: new Date().toISOString()
});
const normalize = (input: TodoDetails, previous?: TodoDetails): TodoDetails => ({
  ...input,
  tags: [...new Set(input.tags)],
  reminders: [...new Set(input.reminders)].sort((a, b) => b - a),
  subtasks: input.subtasks.map((item) => {
    if (item.id && !previous?.subtasks.some((old) => old.id === item.id))
      throw new TodoError(400, '子待办标识不属于此待办。');
    return { ...item, id: item.id ?? newEntityId() };
  })
});

/** The whole update a partial change stands for, over the todo it was read from. */
function completeChange(change: PersonalTodoChange, current: PersonalTodo, commandKey: string) {
  const completed =
    change.completed ??
    (change.details?.status ? change.details.status === 'completed' : current.completed);
  const status =
    completed === current.completed
      ? current.details!.status
      : completed
        ? ('completed' as const)
        : ('pending' as const);
  const details = todoDetailsSchema.safeParse({ ...current.details!, status, ...change.details });
  if (!details.success)
    throw new TodoError(400, details.error.issues.map(({ message }) => message).join(' '));
  return {
    title: change.title,
    completed,
    expectedRevision: change.expectedRevision,
    details: details.data,
    ...(change.comment ? { comment: { text: change.comment, commandKey } } : {}),
    ...(change.repeatScope ? { repeatScope: change.repeatScope } : {})
  };
}

export const todoPendingRemindersIndexMigration =
  "CREATE INDEX IF NOT EXISTS personal_todos_pending_reminders ON personal_todos(owner_id, id DESC) WHERE deleted=0 AND completed=0 AND json_array_length(details,'$.reminders')>0";

/** Portable domain, shared by the server and trusted mobile host. The adapter supplies owner-scoped SQL and atomic batches. */
export class TodoRepository {
  constructor(
    readonly query: TodoQuery,
    private readonly batch: TodoBatch,
    /** Told which to-dos a write may have changed, before the write is read back. */
    private readonly wrote: (ids: readonly string[]) => void = () => {}
  ) {}
  private async listPage(
    whereSql: string,
    owner: string,
    cursor?: string,
    counted = false
  ): Promise<PersonalTodoPage> {
    const rows = await this.query(
      `SELECT *${counted ? `,(SELECT COUNT(*) FROM personal_todos WHERE ${whereSql}) AS total` : ''} FROM personal_todos WHERE ${whereSql}${cursor ? ' AND id<?' : ''} ORDER BY id DESC LIMIT 51`,
      [...(counted ? [owner] : []), owner, ...(cursor ? [cursor] : [])]
    );
    const total = rows[0]?.total ?? (counted && !cursor ? 0 : undefined);
    return {
      todos: rows.slice(0, 50).map(view),
      ...(rows.length > 50 ? { nextCursor: rows[49]!.id } : {}),
      ...(total === undefined ? {} : { total: Number(total) })
    };
  }
  async list(owner: string, cursor?: string): Promise<PersonalTodoPage> {
    return this.listPage('subject_id=? AND deleted=0', owner, cursor, true);
  }
  /** The open to-dos, without a total. */
  async listOpen(owner: string, cursor?: string): Promise<PersonalTodoPage> {
    return this.listPage('subject_id=? AND deleted=0 AND completed=0', owner, cursor);
  }
  async linked(owner: string, kind: string, target: string): Promise<PersonalTodoPage> {
    const rows = await this.query(
      'SELECT * FROM personal_todos WHERE subject_id=? AND deleted=0 ORDER BY id DESC',
      [owner]
    );
    return {
      todos: rows
        .map(view)
        .filter(
          (todo) =>
            (kind === 'session' && todo.meetingAction?.sessionId === target) ||
            todo.details!.links.some((link) => link.kind === kind && link.target === target)
        )
    };
  }
  private async row(owner: string, id: string, includeDeleted = false) {
    const [row] = await this.query(
      `SELECT * FROM personal_todos WHERE subject_id=? AND id=?${includeDeleted ? '' : ' AND deleted=0'}`,
      [owner, id]
    );
    if (!row) throw new TodoError(404, '待办不存在或不可访问。');
    return row;
  }
  async get(owner: string, id: string) {
    return view(await this.row(owner, id));
  }
  async find(owner: string, id: string): Promise<PersonalTodo | null> {
    const [row] = await this.query(
      'SELECT * FROM personal_todos WHERE subject_id=? AND id=? AND deleted=0',
      [owner, id]
    );
    return row ? view(row) : null;
  }
  async create(
    owner: string,
    raw: z.infer<typeof personalTodoCreateSchema>,
    source?: TodoMeetingAction
  ) {
    const body = personalTodoCreateSchema.parse(raw);
    const payload = JSON.stringify({
      ...(source ? { meetingAction: source } : {}),
      title: body.title,
      ...(body.details ? { details: body.details } : {})
    });
    const details = normalize(body.details ?? emptyTodoDetails());
    const now = new Date().toISOString();
    await this.query(
      `INSERT INTO personal_todos(id,subject_id,title,completed,revision,command_key,initial_title,created_at,updated_at,details,initial_payload,activity)
      VALUES(?,?,?,?,1,?,?,?,?,?,?,?) ON CONFLICT(subject_id,command_key) DO NOTHING`,
      [
        newEntityId(),
        owner,
        body.title,
        Number(details.status === 'completed'),
        body.commandKey,
        body.title,
        now,
        now,
        JSON.stringify(details),
        payload,
        JSON.stringify([event('created')])
      ]
    );
    const [row] = await this.query(
      'SELECT * FROM personal_todos WHERE subject_id=? AND command_key=?',
      [owner, body.commandKey]
    );
    const original = row && source ? meetingSource(row) : undefined;
    const sameMeetingAction =
      original &&
      source &&
      original.sessionId === source.sessionId &&
      original.meetingId === source.meetingId &&
      original.originRevision === source.originRevision &&
      original.originIndex === source.originIndex;
    if (
      !row ||
      (!sameMeetingAction &&
        (row.initial_payload
          ? row.initial_payload !== payload
          : row.initial_title !== body.title || !!body.details))
    )
      throw new TodoError(409, '新增请求已变化，请重试原内容或另建待办。');
    if (row.deleted) throw new TodoError(410, '此新增请求对应的待办已删除。');
    this.wrote([row.id]);
    return view(row);
  }
  async update(owner: string, id: string, raw: z.infer<typeof personalTodoUpdateSchema>) {
    const body = personalTodoUpdateSchema.parse(raw);
    const { statements, written } = await this.plan(owner, await this.row(owner, id), body);
    if (statements.length) await this.batch(statements);
    this.wrote(written);
    return this.get(owner, id);
  }
  /** Writes every change or none, then reads each todo back beside what was asked of it. */
  async updateMany(owner: string, changes: PersonalTodoChange[], commandKey: string) {
    const planned: { id: string; before: PersonalTodo; expected: TodoDetails }[] = [];
    const statements: TodoStatement[] = [];
    const written = new Set<string>();
    const refused: string[] = [];
    let status = 409;
    for (const change of changes) {
      try {
        const row = await this.row(owner, change.id);
        const before = view(row);
        const body = completeChange(change, before, commandKey);
        const plan = await this.plan(owner, row, body, JSON.stringify(change));
        if (plan.written.some((id) => written.has(id)))
          throw new TodoError(409, '与同一批里的另一条属于同一重复待办，请分开修改。');
        for (const id of plan.written) written.add(id);
        statements.push(...plan.statements);
        planned.push({ id: change.id, before, expected: body.details });
      } catch (error) {
        if (!(error instanceof TodoError)) throw error;
        if (!refused.length) status = error.status;
        refused.push(`${change.title}（${change.id}）：${error.message}`);
      }
    }
    if (refused.length)
      throw new TodoError(status, `这一批没有写入任何修改。${refused.join('；')}`);
    if (statements.length) await this.batch(statements);
    this.wrote([...written]);
    const results = [];
    for (const { id, ...plan } of planned)
      results.push({ ...plan, after: await this.get(owner, id) });
    return results;
  }
  /** What one update writes, for the caller to commit; nothing when it is already in place. */
  private async plan(
    owner: string,
    row: TodoRow,
    body: z.infer<typeof personalTodoUpdateSchema>,
    request = JSON.stringify(body)
  ): Promise<{ statements: TodoStatement[]; written: string[] }> {
    const { id } = row;
    const current = view(row);
    const unchanged = { statements: [], written: [] };
    const written = [id];
    const receipts = JSON.parse(row.comment_receipts || '{}') as Record<string, string>;
    if (body.comment && receipts[body.comment.commandKey] !== undefined) {
      if (receipts[body.comment.commandKey] !== body.comment.text)
        throw new TodoError(409, '评论请求已变化。');
      return unchanged;
    }
    // Compare user intent before assigning identities to new child entries.
    const requested = body.details ?? {
      ...current.details!,
      status: body.completed
        ? ('completed' as const)
        : current.completed
          ? ('pending' as const)
          : current.details!.status
    };
    if ((requested.status === 'completed') !== body.completed)
      throw new TodoError(400, '待办状态与完成状态不一致。');
    if (row.revision !== body.expectedRevision) {
      const receipt = JSON.parse(row.series || '{}').lastUpdate;
      if (!body.comment && row.revision === body.expectedRevision + 1 && receipt === request)
        return unchanged;
      if (
        !body.comment &&
        row.title === body.title &&
        current.completed === body.completed &&
        JSON.stringify(requested) === JSON.stringify(current.details)
      )
        return unchanged;
      throw new TodoError(409, '待办已发生变化。已保留本次输入，请读取最新版本后核对。');
    }
    const details = normalize(requested, current.details);
    const activity = current.activity ?? [];
    if (body.comment) {
      receipts[body.comment.commandKey] = body.comment.text;
      activity.push(event('comment', body.comment.text));
    } else
      activity.push(
        event(
          details.status === 'cancelled'
            ? 'cancelled'
            : body.completed && !current.completed
              ? 'completed'
              : !body.completed && current.completed
                ? 'reopened'
                : 'updated'
        )
      );
    const now = new Date().toISOString();
    const series = JSON.parse(row.series || '{}') as {
      rootId?: string;
      index?: number;
      nextId?: string;
      anchorDay?: number;
      template?: TodoDetails;
      templateTitle?: string;
      lastUpdate?: string;
    };
    const nextTemplate =
      body.repeatScope === 'future'
        ? details
        : (series.template ?? (body.repeatScope === 'this' ? current.details! : details));
    if (body.repeatScope === 'this') {
      series.template = nextTemplate;
      series.templateTitle ??= current.title;
    } else if (body.repeatScope === 'future') {
      delete series.template;
      delete series.templateTitle;
    }
    if (!body.comment) series.lastUpdate = request;
    const nextTitle = series.templateTitle ?? body.title;
    const next =
      body.completed && !current.completed && !series.nextId
        ? nextTodoOccurrence(nextTemplate, series.index ?? 0, series.anchorDay)
        : null;
    const statements: TodoStatement[] = [];
    if (next) {
      const nextId = newEntityId();
      written.push(nextId);
      series.rootId ??= id;
      series.index ??= 0;
      series.anchorDay ??= Number(todoDate(nextTemplate.due!, nextTemplate.timeZone).slice(-2));
      series.nextId = nextId;
      const childSeries = {
        rootId: series.rootId,
        index: series.index + 1,
        anchorDay: series.anchorDay
      };
      statements.push({
        sql: `INSERT INTO personal_todos(id,subject_id,title,completed,revision,command_key,initial_title,created_at,updated_at,details,initial_payload,activity,series) VALUES(?,?,?,0,1,?,?,?,?,?,?,?,?)`,
        params: [
          nextId,
          owner,
          nextTitle,
          'repeat:' + id,
          nextTitle,
          now,
          now,
          JSON.stringify(normalize(next)),
          '',
          JSON.stringify([event('created')]),
          JSON.stringify(childSeries)
        ]
      });
    }
    // Existing future instances stay in the same authority. CAS every affected row in the
    // completion/update transaction; never rewrite completed occurrence history.
    if (body.repeatScope === 'future' && current.series?.nextId) {
      const changed = (Object.keys(details) as (keyof TodoDetails)[]).filter(
        (key) =>
          key !== 'status' && JSON.stringify(details[key]) !== JSON.stringify(current.details![key])
      );
      let nextId: string | undefined = current.series.nextId;
      let previous = details;
      let previousIndex = series.index ?? 0;
      const visited = new Set([id]);
      while (nextId) {
        if (visited.has(nextId) || visited.size > 10000)
          throw new TodoError(409, '重复待办关联异常，请重新读取。');
        visited.add(nextId);
        const futureRow = await this.row(owner, nextId, true);
        const future = view(futureRow);
        const futureSeries = JSON.parse(futureRow.series || '{}');
        if (!futureRow.deleted && !future.completed && future.details!.status !== 'cancelled') {
          let updated = { ...future.details! };
          for (const key of changed) Object.assign(updated, { [key]: details[key] });
          if (changed.some((key) => ['due', 'start', 'recurrence', 'timeZone'].includes(key))) {
            const occurrence = nextTodoOccurrence(
              previous,
              previousIndex,
              changed.includes('due') ? undefined : series.anchorDay
            );
            updated = occurrence
              ? { ...updated, due: occurrence.due, start: occurrence.start }
              : { ...updated, status: 'cancelled' };
          }
          if (details.status === 'cancelled') updated.status = 'cancelled';
          if (changed.includes('subtasks'))
            updated.subtasks = details.subtasks.map(({ title }) => ({ title, completed: false }));
          updated = normalize(updated, future.details);
          if (changed.length || body.title !== current.title || details.status === 'cancelled') {
            delete futureSeries.template;
            delete futureSeries.templateTitle;
            delete futureSeries.lastUpdate;
            if (changed.includes('due') && updated.due)
              futureSeries.anchorDay = Number(todoDate(details.due!, details.timeZone).slice(-2));
            written.push(nextId);
            statements.push({
              sql: 'UPDATE personal_todos SET title=?,details=?,series=?,activity=?,revision=revision+1,updated_at=? WHERE subject_id=? AND id=? AND revision=? AND deleted=0',
              params: [
                body.title !== current.title ? body.title : future.title,
                JSON.stringify(updated),
                JSON.stringify(futureSeries),
                JSON.stringify([...(future.activity ?? []), event('updated')]),
                now,
                owner,
                nextId,
                future.revision
              ],
              expectRows: 1
            });
          }
          previous = updated;
        } else previous = future.details!;
        previousIndex = futureSeries.index ?? previousIndex + 1;
        nextId = futureSeries.nextId;
      }
    }
    statements.unshift({
      sql: `UPDATE personal_todos SET title=?,completed=?,details=?,activity=?,comment_receipts=?,series=?,revision=revision+1,updated_at=? WHERE subject_id=? AND id=? AND revision=? AND deleted=0`,
      params: [
        body.title,
        Number(body.completed),
        JSON.stringify(details),
        JSON.stringify(activity),
        JSON.stringify(receipts),
        JSON.stringify(series),
        now,
        owner,
        id,
        body.expectedRevision
      ],
      expectRows: 1
    });
    return { statements, written };
  }

  async remove(owner: string, id: string, revision: number) {
    const row = await this.row(owner, id, true);
    if (row.deleted) return { deleted: true as const, id };
    await this.batch([
      {
        sql: 'UPDATE personal_todos SET deleted=1,revision=revision+1,updated_at=? WHERE subject_id=? AND id=? AND revision=? AND deleted=0',
        params: [new Date().toISOString(), owner, id, revision],
        expectRows: 1
      }
    ]);
    if (!(await this.row(owner, id, true)).deleted)
      throw new TodoError(409, '待办没有删除，请重新读取。');
    this.wrote([id]);
    return { deleted: true as const, id };
  }
}

export const todoInitialMigration = `
      CREATE TABLE personal_todos (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL,
        title TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0,1)),
        revision INTEGER NOT NULL DEFAULT 1, command_key TEXT NOT NULL, initial_title TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(account_id,command_key));
      CREATE INDEX personal_todos_account_page ON personal_todos(account_id,id DESC);
    `;
