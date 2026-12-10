import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, pgTransaction, postgresEngine } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { InternalTodos } from '@keeco/plugins/todos';
import { NotificationService, SqlNotificationStore } from '@keeco/plugins/notifications';
import { emptyTodoDetails } from '@keeco/contracts';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
it('shares original todo authority with role limits, exact retries, notification receipts and revocation', async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent PostgreSQL required');
  const schema = 'todo_share_' + randomBytes(8).toString('hex'),
    pool = createPool(boundedTestDatabase(config.database, schema), () => {});
  try {
    await migrate(pool, resolve('migrations'), schema);
    const identity = new AccountIdentityService(pool, {
      sessionTtlMs: 60000,
      rememberMeTtlMs: 60000,
      throttle: new LoginThrottle({ maxAttempts: 10, lockoutMs: 60000 })
    });
    const users = [];
    for (const name of ['owner', 'assignee', 'participant'])
      users.push(
        await identity.register({
          email: name + '@share.example.test',
          password: 'Shared-Task-Isolated-2026!',
          ip: null,
          userAgent: null
        })
      );
    const [owner, assignee, participant] = users.map(
      (u) => u.login.principal.authentication.accountId
    ) as [string, string, string];
    const notifications = new NotificationService(new SqlNotificationStore(postgresEngine(pool)));
    const service = new InternalTodos(pool, notifications);
    const command = {
      title: '内部协作',
      commandKey: 'create-one',
      details: { ...emptyTodoDetails(), subtasks: [{ title: '第一步', completed: false }] },
      members: [
        { accountId: assignee, role: 'assignee' as const, organizationId: null },
        { accountId: participant, role: 'participant' as const, organizationId: null }
      ]
    };
    const todo = await service.create(owner, command);
    expect((await service.create(owner, command)).id).toBe(todo.id);
    expect((await service.list(assignee)).todos).toMatchObject([
      { id: todo.id, sharing: { role: 'assignee', canEdit: true, canShare: false } }
    ]);
    expect((await service.list(participant)).todos).toMatchObject([
      { id: todo.id, sharing: { role: 'participant', canEdit: false } }
    ]);
    const inbox = (await service.command(assignee, { action: 'notifications', limit: 20 })) as {
      data: { id: string; readAt: unknown }[];
      unreadCount: number;
    };
    expect(inbox.data).toHaveLength(1);
    expect(inbox.unreadCount).toBe(1);
    await expect(
      service.command(owner, { action: 'notification-read', id: inbox.data[0]!.id })
    ).rejects.toThrow('不可访问');
    await service.command(assignee, { action: 'notification-read', id: inbox.data[0]!.id });
    expect(await service.command(assignee, { action: 'notifications', limit: 20 })).toMatchObject({
      unreadCount: 0
    });
    const patch = { title: todo.title, completed: true, expectedRevision: todo.revision };
    await expect(service.update(participant, todo.id, patch)).rejects.toThrow('参与人');
    await expect(
      service.share(assignee, todo.id, {
        expectedRevision: todo.revision,
        commandKey: 'bad-share',
        members: []
      })
    ).rejects.toThrow('创建人');
    const completed = await service.update(assignee, todo.id, patch);
    expect(completed).toMatchObject({ completed: true });
    expect(completed.activity?.at(-1)).toMatchObject({ actorAccountId: assignee });
    const commented = await service.update(participant, todo.id, {
      title: completed.title,
      completed: true,
      expectedRevision: completed.revision,
      comment: { commandKey: 'comment-one', text: '收到' }
    });
    expect(commented.activity?.at(-1)).toMatchObject({
      kind: 'comment',
      actorAccountId: participant
    });
    const share = { expectedRevision: commented.revision, commandKey: 'revoke-one', members: [] };
    const revoked = await service.share(owner, todo.id, share);
    expect((await service.share(owner, todo.id, share)).revision).toBe(revoked.revision);
    await expect(service.get(assignee, todo.id)).rejects.toThrow('不可访问');
    await expect(
      service.update(participant, todo.id, {
        title: todo.title,
        completed: false,
        expectedRevision: revoked.revision
      })
    ).rejects.toThrow('不可访问');
    expect((await service.list(assignee)).todos).toEqual([]);
    const organization = newEntityId();
    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'协作验收','organization','active')",
      [organization]
    );
    for (const account of [owner, assignee]) {
      const userId = newEntityId();
      await pool.query(
        "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'协作成员','active','[]','!',now(),now())",
        [userId, organization, userId + '@org.example.test']
      );
      await pool.query(
        "INSERT INTO identity_account_memberships(user_id,account_id,tenant_id,status) VALUES($1,$2,$3,'linked')",
        [userId, account, organization]
      );
    }
    const scoped = await service.share(owner, todo.id, {
      expectedRevision: revoked.revision,
      commandKey: 'org-share',
      members: [{ accountId: assignee, role: 'assignee', organizationId: organization }]
    });
    expect((await service.get(assignee, todo.id)).sharing?.role).toBe('assignee');
    await pgTransaction(pool, () =>
      service.remindAssignee(owner, scoped, 'todo:isolated-reminder')
    );
    await pgTransaction(pool, () =>
      service.remindAssignee(owner, scoped, 'todo:isolated-reminder')
    );
    expect(
      (
        await pool.query(
          "SELECT id FROM app_notifications WHERE source_key LIKE 'todo:isolated-reminder:%'"
        )
      ).rowCount
    ).toBe(1);
    await pool.query(
      "UPDATE identity_users SET status='suspended' WHERE tenant_id=$1 AND id IN (SELECT user_id FROM identity_account_memberships WHERE account_id=$2)",
      [organization, assignee]
    );
    await expect(service.get(assignee, todo.id)).rejects.toThrow('不可访问');
    expect((await service.list(assignee)).todos).toEqual([]);
    await pgTransaction(pool, () => service.remindAssignee(owner, scoped, 'todo:after-departure'));
    expect(
      (
        await pool.query(
          "SELECT id FROM app_notifications WHERE source_key LIKE 'todo:after-departure:%'"
        )
      ).rowCount
    ).toBe(0);
    const before = (await pool.query('SELECT count(*) count FROM personal_todos')).rows[0].count;
    const failing = new InternalTodos(pool, {
      create: async () => {
        throw new Error('notification store unavailable');
      }
    });
    await expect(
      failing.create(owner, { ...command, commandKey: 'atomic-failure' })
    ).rejects.toThrow('notification store unavailable');
    expect((await pool.query('SELECT count(*) count FROM personal_todos')).rows[0].count).toBe(
      before
    );
    const rows = (
      await pool.query('SELECT source_key FROM app_notifications WHERE source_key LIKE $1', [
        'todo-share:%'
      ])
    ).rows;
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(new Set(rows.map((r) => r.source_key)).size).toBe(rows.length);
  } finally {
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 120000);
