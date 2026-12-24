import { sha256Hex } from '@keeco/contracts/sha256';
import type { Pool } from 'pg';
import { pgExecutor, pgTransaction } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  todoShareSchema,
  accountTodoCommandSchema,
  todoDetailsSchema,
  type PersonalTodo,
  type TodoSharing,
  type internalTodoCreateSchema,
  type personalTodoUpdateSchema
} from '@keeco/contracts';
import type { z } from 'zod';
import type {
  NotificationDelivery,
  NotificationSink
} from '../../composition/slots/notification.delivery.js';
import { PersonalTodos, TodoError } from './service.js';
/** Internal collaboration uses the original todo row and account authority. Sharing is explicit and never moves local content. */
export class InternalTodos {
  private readonly todos: PersonalTodos;
  constructor(
    private readonly pool: Pool,
    private readonly notifications?: NotificationSink &
      Partial<Pick<NotificationDelivery, 'markRead'>>
  ) {
    this.todos = PersonalTodos.postgres(pool);
  }
  /** The account reminder pump only visits the actual owner's rows. */
  owned(accountId: string, cursor?: string) {
    return this.todos.list(accountId, cursor);
  }
  private async account(id: string) {
    const row = (
      await pgExecutor(this.pool).query<{
        id: string;
        name: string;
        user_id: string;
        tenant_id: string;
      }>(
        `SELECT a.id,u.display_name name,u.id user_id,u.tenant_id FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id WHERE a.id=$1 AND a.status='active' AND u.status='active' FOR SHARE OF a,u`,
        [id]
      )
    ).rows[0];
    if (!row) throw new TodoError(403, '账号当前不可用。');
    return row;
  }
  private async relationship(owner: string, recipient: string, organization: string) {
    const rows = await pgExecutor(this.pool).query(
      `SELECT m.account_id FROM identity_account_memberships m JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id JOIN identity_tenants t ON t.id=m.tenant_id WHERE m.account_id=ANY($1::text[]) AND m.tenant_id=$2 AND m.status='linked' AND u.status='active' AND t.status='active' AND t.kind='organization' FOR SHARE OF m,u,t`,
      [[owner, recipient], organization]
    );
    return new Set(rows.rows.map((r) => r.account_id)).size === 2;
  }
  private async visible(actor: string, id: string, write = false) {
    await this.account(actor);
    const row = (
      await pgExecutor(this.pool).query<{ account_id: string }>(
        `SELECT account_id FROM personal_todos WHERE id=$1 AND deleted=0 FOR ${write ? 'UPDATE' : 'SHARE'}`,
        [id]
      )
    ).rows[0];
    if (!row) throw new TodoError(404, '待办不存在或不可访问。');
    await this.account(row.account_id);
    if (row.account_id === actor) return { owner: row.account_id, role: 'owner' as const };
    const member = (
      await pgExecutor(this.pool).query<{
        role: 'assignee' | 'participant';
        organization_id: string | null;
      }>(
        'SELECT role,organization_id FROM personal_todo_members WHERE todo_id=$1 AND account_id=$2 AND active',
        [id, actor]
      )
    ).rows[0];
    if (
      !member ||
      (member.organization_id &&
        !(await this.relationship(row.account_id, actor, member.organization_id)))
    )
      throw new TodoError(404, '待办不存在或不可访问。');
    return { owner: row.account_id, role: member.role };
  }
  private async decorate(
    actor: string,
    todo: PersonalTodo,
    owner: string,
    role: TodoSharing['role']
  ): Promise<PersonalTodo> {
    const account = await this.account(owner);
    const rows = (
      await pgExecutor(this.pool).query<{
        accountId: string;
        name: string;
        role: 'assignee' | 'participant';
        organizationId: string | null;
      }>(
        `SELECT m.account_id "accountId",u.display_name name,m.role,m.organization_id "organizationId" FROM personal_todo_members m JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' JOIN identity_users u ON u.id=a.owner_user_id AND u.status='active' WHERE m.todo_id=$1 AND m.active ORDER BY m.created_at,m.id`,
        [todo.id]
      )
    ).rows;
    const members = [];
    for (const member of rows)
      if (
        !member.organizationId ||
        (await this.relationship(owner, member.accountId, member.organizationId))
      )
        members.push(member);
    return {
      ...todo,
      sharing: {
        ownerAccountId: owner,
        ownerName: account.name,
        role,
        canEdit: role !== 'participant',
        canShare: role === 'owner',
        canDelete: role === 'owner',
        members
      }
    };
  }
  /** Called in the original reminder transaction after locking the observed todo revision. */
  async remindAssignee(owner: string, todo: PersonalTodo, sourceKey: string) {
    if (!this.notifications) return;
    const recipients = (
      await pgExecutor(this.pool).query<{ account_id: string; organization_id: string | null }>(
        `SELECT m.account_id,m.organization_id FROM personal_todo_members m JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' JOIN identity_users u ON u.id=a.owner_user_id AND u.status='active' WHERE m.todo_id=$1 AND m.active AND m.role='assignee'`,
        [todo.id]
      )
    ).rows;
    for (const recipient of recipients) {
      if (
        recipient.organization_id &&
        !(await this.relationship(owner, recipient.account_id, recipient.organization_id))
      )
        continue;
      const account = await this.account(recipient.account_id);
      await this.notifications.create({
        sourceKey: sourceKey + ':' + account.id,
        tenantId: account.tenant_id,
        userId: account.user_id,
        title: todo.title.slice(0, 160),
        body: todo.details?.description.slice(0, 2000) ?? '',
        level: 'info',
        actionLabel: '查看待办',
        actionRoute: '/?homeView=todos&todoId=' + todo.id
      });
    }
  }
  async get(actor: string, id: string) {
    return pgTransaction(this.pool, async () => {
      const access = await this.visible(actor, id);
      return this.decorate(
        actor,
        await this.todos.get(access.owner, id),
        access.owner,
        access.role
      );
    });
  }
  async list(actor: string, cursor?: string) {
    return pgTransaction(this.pool, async () => {
      await this.account(actor);
      // Organization-scoped grants disappear on departure; no workspace switch can bypass membership.
      const rows = (
        await pgExecutor(this.pool).query<{ id: string }>(
          `SELECT t.id FROM personal_todos t JOIN identity_accounts a ON a.id=t.account_id AND a.status='active' WHERE t.deleted=0 AND ($2::text IS NULL OR t.id<$2) AND (t.account_id=$1 OR EXISTS(SELECT 1 FROM personal_todo_members m WHERE m.todo_id=t.id AND m.account_id=$1 AND m.active AND (m.organization_id IS NULL OR (EXISTS(SELECT 1 FROM identity_account_memberships x JOIN identity_users u ON u.id=x.user_id AND u.status='active' JOIN identity_tenants o ON o.id=x.tenant_id AND o.status='active' WHERE x.account_id=$1 AND x.tenant_id=m.organization_id AND x.status='linked') AND EXISTS(SELECT 1 FROM identity_account_memberships x JOIN identity_users u ON u.id=x.user_id AND u.status='active' WHERE x.account_id=t.account_id AND x.tenant_id=m.organization_id AND x.status='linked'))))) ORDER BY t.id DESC LIMIT 51`,
          [actor, cursor ?? null]
        )
      ).rows;
      const todos = [];
      for (const row of rows.slice(0, 50)) {
        todos.push(await this.get(actor, row.id));
      }
      return { todos, ...(rows.length > 50 ? { nextCursor: rows[49]!.id } : {}) };
    });
  }
  async create(
    actor: string,
    body: z.infer<typeof internalTodoCreateSchema>,
    source?: import('@keeco/contracts').TodoMeetingAction
  ) {
    return pgTransaction(this.pool, async () => {
      await this.account(actor);
      const { members, ...content } = body;
      const created = await this.todos.create(actor, content, source);
      if (members?.length)
        return this.share(actor, created.id, {
          members,
          commandKey: 'create:' + sha256Hex(body.commandKey),
          expectedRevision: 1
        });
      return this.decorate(actor, created, actor, 'owner');
    });
  }
  async update(actor: string, id: string, body: z.infer<typeof personalTodoUpdateSchema>) {
    return pgTransaction(this.pool, async () => {
      const access = await this.visible(actor, id, true),
        previous = await this.todos.get(access.owner, id);
      if (
        access.role === 'participant' &&
        (!body.comment ||
          body.title !== previous.title ||
          body.completed !== previous.completed ||
          body.repeatScope ||
          (body.details &&
            JSON.stringify(todoDetailsSchema.parse(body.details)) !==
              JSON.stringify(todoDetailsSchema.parse(previous.details))))
      )
        throw new TodoError(403, '参与人可以查看和评论，只有负责人可修改待办。');
      if (access.role !== 'owner' && body.repeatScope === 'future') {
        let next = previous.series?.nextId;
        const seen = new Set([id]);
        while (next) {
          if (seen.has(next)) throw new TodoError(409, '重复待办链发生冲突。');
          seen.add(next);
          const future = await this.visible(actor, next, true);
          if (future.role === 'participant')
            throw new TodoError(403, '没有后续待办的修改权限，请仅修改本次。');
          next = (await this.todos.get(future.owner, next)).series?.nextId;
        }
      }
      const updated = await this.todos.update(access.owner, id, body);
      if (updated.revision !== previous.revision) {
        const who = await this.account(actor),
          known = new Set(previous.activity?.map((e) => e.id));
        const activity = updated.activity?.map((e) =>
          known.has(e.id) ? e : { ...e, actorAccountId: actor, actorName: who.name }
        );
        await pgExecutor(this.pool).query('UPDATE personal_todos SET activity=$1 WHERE id=$2', [
          JSON.stringify(activity ?? []),
          id
        ]);
        if (activity) updated.activity = activity;
        if (updated.series?.nextId && updated.series.nextId !== previous.series?.nextId) {
          const members = (
            await pgExecutor(this.pool).query<{
              account_id: string;
              role: string;
              organization_id: string | null;
            }>(
              'SELECT account_id,role,organization_id FROM personal_todo_members WHERE todo_id=$1 AND active',
              [id]
            )
          ).rows;
          for (const member of members)
            await pgExecutor(this.pool).query(
              'INSERT INTO personal_todo_members(id,todo_id,account_id,role,organization_id,active) VALUES($1,$2,$3,$4,$5,true) ON CONFLICT(todo_id,account_id) DO NOTHING',
              [
                newEntityId(),
                updated.series.nextId,
                member.account_id,
                member.role,
                member.organization_id
              ]
            );
        }
        await this.notify(updated, actor, '更新了待办');
      }
      return this.decorate(actor, updated, access.owner, access.role);
    });
  }
  async remove(actor: string, id: string, revision: number) {
    return pgTransaction(this.pool, async () => {
      await this.account(actor);
      const row = (
        await pgExecutor(this.pool).query<{ account_id: string }>(
          'SELECT account_id FROM personal_todos WHERE id=$1 FOR UPDATE',
          [id]
        )
      ).rows[0];
      if (!row || row.account_id !== actor) throw new TodoError(404, '待办不存在或不可访问。');
      return this.todos.remove(actor, id, revision);
    });
  }
  async linked(actor: string, kind: string, target: string) {
    return this.todos.linked(actor, kind, target);
  }
  async share(actor: string, id: string, raw: unknown) {
    return pgTransaction(this.pool, async () => {
      const input = todoShareSchema.parse(raw),
        access = await this.visible(actor, id, true);
      if (access.role !== 'owner') throw new TodoError(403, '只有创建人可以管理指派与共享。');
      if (input.members.some((m) => m.accountId === actor))
        throw new TodoError(400, '创建人已拥有访问权限。');
      const payload = JSON.stringify({
        ...input,
        members: [...input.members].sort((a, b) => a.accountId.localeCompare(b.accountId))
      });
      const receipt = (
        await pgExecutor(this.pool).query<{ payload: string }>(
          'SELECT payload FROM personal_todo_share_commands WHERE todo_id=$1 AND actor_account_id=$2 AND command_key=$3',
          [id, actor, input.commandKey]
        )
      ).rows[0];
      if (receipt) {
        if (receipt.payload !== payload)
          throw new TodoError(409, '指派请求已变化，请核对后重新提交。');
        return this.get(actor, id);
      }
      const todo = await this.todos.get(actor, id);
      if (todo.revision !== input.expectedRevision)
        throw new TodoError(409, '待办已变化，请刷新后重新指派。');
      for (const member of [...input.members].sort((a, b) =>
        a.accountId.localeCompare(b.accountId)
      )) {
        await this.account(member.accountId);
        if (
          member.organizationId &&
          !(await this.relationship(actor, member.accountId, member.organizationId))
        )
          throw new TodoError(403, '成员已离开企业或无法访问。');
      }
      await pgExecutor(this.pool).query(
        'UPDATE personal_todo_members SET active=false,updated_at=now() WHERE todo_id=$1',
        [id]
      );
      for (const member of input.members)
        await pgExecutor(this.pool).query(
          `INSERT INTO personal_todo_members(id,todo_id,account_id,role,organization_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT(todo_id,account_id) DO UPDATE SET role=excluded.role,organization_id=excluded.organization_id,active=true,updated_at=now()`,
          [newEntityId(), id, member.accountId, member.role, member.organizationId]
        );
      const who = await this.account(actor),
        activity = [
          ...(todo.activity ?? []),
          {
            id: newEntityId(),
            kind: 'shared',
            text: input.members.length ? '更新了负责人和参与人' : '停止了共享',
            at: new Date().toISOString(),
            actorAccountId: actor,
            actorName: who.name
          }
        ];
      await pgExecutor(this.pool).query(
        'UPDATE personal_todos SET activity=$1,revision=revision+1,updated_at=$2 WHERE id=$3',
        [JSON.stringify(activity), new Date().toISOString(), id]
      );
      await pgExecutor(this.pool).query(
        'INSERT INTO personal_todo_share_commands(id,todo_id,actor_account_id,command_key,payload) VALUES($1,$2,$3,$4,$5)',
        [newEntityId(), id, actor, input.commandKey, payload]
      );
      const updated = await this.todos.get(actor, id);
      await this.notify(updated, actor, '指派或分享了待办');
      return this.get(actor, id);
    });
  }
  private async notify(todo: PersonalTodo, actor: string, action: string) {
    if (!this.notifications) return;
    const owner = (
      await pgExecutor(this.pool).query<{ account_id: string }>(
        'SELECT account_id FROM personal_todos WHERE id=$1',
        [todo.id]
      )
    ).rows[0]!.account_id;
    const targets = (
      await pgExecutor(this.pool).query<{ account_id: string; organization_id: string | null }>(
        `SELECT m.account_id,m.organization_id FROM personal_todo_members m JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' JOIN identity_users u ON u.id=a.owner_user_id AND u.status='active' WHERE m.todo_id=$1 AND m.active`,
        [todo.id]
      )
    ).rows;
    if (owner !== actor) targets.push({ account_id: owner, organization_id: null });
    for (const target of targets) {
      if (
        target.account_id === actor ||
        (target.organization_id &&
          !(await this.relationship(owner, target.account_id, target.organization_id)))
      )
        continue;
      const recipient = await this.account(target.account_id);
      await this.notifications.create({
        tenantId: recipient.tenant_id,
        userId: recipient.user_id,
        title: '待办协作',
        body: action + '：' + todo.title.slice(0, 500),
        level: 'info',
        actionLabel: '查看待办',
        actionRoute: '/?homeView=todos&todoId=' + todo.id,
        sourceKey: `todo-share:${todo.id}:${todo.revision}:${target.account_id}`
      });
    }
  }
  async people(actor: string, query: string, accountId?: string) {
    return pgTransaction(this.pool, async () => {
      await this.account(actor);
      if (accountId) {
        const account = await this.account(accountId);
        return {
          people:
            accountId === actor ? [] : [{ accountId, name: account.name, organizationId: null }]
        };
      }
      const rows = (
        await pgExecutor(this.pool).query<{
          accountId: string;
          name: string;
          organizationId: string;
        }>(
          `SELECT DISTINCT a.id "accountId",u.display_name name,m.tenant_id "organizationId" FROM identity_account_memberships m JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active' JOIN identity_tenants t ON t.id=m.tenant_id AND t.status='active' AND t.kind='organization' WHERE m.status='linked' AND a.id<>$1 AND EXISTS(SELECT 1 FROM identity_account_memberships mine JOIN identity_users me ON me.id=mine.user_id AND me.status='active' WHERE mine.account_id=$1 AND mine.tenant_id=m.tenant_id AND mine.status='linked') AND ($2='' OR position(lower($2) in lower(u.display_name))>0) ORDER BY name,"accountId" LIMIT 50`,
          [actor, query]
        )
      ).rows;
      return { people: rows };
    });
  }
  async notices(actor: string, limit: number, readId?: string) {
    if (!this.notifications) throw new TodoError(503, '通知暂不可用。');
    return pgTransaction(this.pool, async () => {
      const account = await this.account(actor);
      const predicate =
        "tenant_id=$1 AND user_id=$2 AND (source_key LIKE 'todo:%' OR source_key LIKE 'todo-share:%')";
      if (readId) {
        const exists = await pgExecutor(this.pool).query(
          `SELECT id FROM app_notifications WHERE ${predicate} AND id=$3 FOR UPDATE`,
          [account.tenant_id, account.user_id, readId]
        );
        if (!exists.rowCount) throw new TodoError(404, '通知不存在或不可访问。');
        if (!this.notifications?.markRead) throw new TodoError(503, '通知暂不可用。');
        const saved = await this.notifications.markRead(account.tenant_id, account.user_id, readId);
        return { id: saved.id, readAt: saved.readAt, updatedAt: saved.updatedAt };
      }
      const result = await pgExecutor(this.pool).query(
        `SELECT id,tenant_id AS "tenantId",user_id AS "userId",title,body,level,action_label AS "actionLabel",action_route AS "actionRoute",read_at AS "readAt",created_at AS "createdAt",updated_at AS "updatedAt", SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) OVER () AS unread_count FROM app_notifications WHERE ${predicate} ORDER BY created_at DESC,id DESC LIMIT $3`,
        [account.tenant_id, account.user_id, limit]
      );
      return {
        data: result.rows.map(({ unread_count: _count, ...row }) => row),
        unreadCount: Number(result.rows[0]?.unread_count ?? 0)
      };
    });
  }
  async command(actor: string, raw: unknown) {
    const p = accountTodoCommandSchema.parse(raw);
    switch (p.action) {
      case 'notifications':
        return this.notices(actor, p.limit);
      case 'notification-read':
        return this.notices(actor, 20, p.id);
      case 'list':
        return this.list(actor, p.cursor);
      case 'get':
        return { todo: await this.get(actor, p.id) };
      case 'create':
        return { todo: await this.create(actor, p.body) };
      case 'update':
        return { todo: await this.update(actor, p.id, p.body) };
      case 'delete':
        return this.remove(actor, p.id, p.body.expectedRevision);
      case 'share':
        return { todo: await this.share(actor, p.id, p.body) };
      case 'people':
        return this.people(actor, p.query, p.accountId);
      case 'capabilities':
        return {
          assignment: true,
          reminders: this.notifications ? 'in-app' : 'unavailable',
          systemReminders: false,
          externalTasks: false
        };
    }
  }
}
