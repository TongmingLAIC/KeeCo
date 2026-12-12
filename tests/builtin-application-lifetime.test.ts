import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ApplicationInvocation } from '@keeco/contracts';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/plugins/sessions';
import { PersonalTodos } from '@keeco/plugins/todos';
import { PersonalContacts } from '@keeco/plugins/directory';
import { NotificationService } from '@keeco/plugins/notifications';
import { createAgendaService, createAgendaMeetingPort } from '@keeco/plugins/agenda';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openSqliteAgendaStore, openSqliteNotificationStore } from './helpers/local-stores.js';

function gate() {
  let release!: () => void;
  let enter!: () => void;
  const ready = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    ready,
    release,
    wait: async () => {
      enter();
      await waiting;
    }
  };
}

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-builtin-lifetime-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  const owner = await ensureTestLocalOwner(db);
  const invocation: ApplicationInvocation = {
    kind: 'human',
    principal: {
      kind: 'local-owner',
      ownerId: owner.ownerId,
      deviceId: owner.deviceId,
      scope: { tenantId: owner.tenantId, userId: owner.userId },
      proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
    }
  };
  return {
    db,
    owner,
    invocation,
    close: async () => {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it('does not create a todo when its host closes during admission', async () => {
  const w = await world();
  const pending = gate();
  const service = await PersonalTodos.sqlite(
    w.db,
    async (_invocation, _ownerId, _capability, action) => {
      await pending.wait();
      return action();
    }
  );
  try {
    const operation = service
      .forInvocation(w.invocation)
      .create(w.owner.ownerId, { title: '不能写入', commandKey: 'closed' });
    await pending.ready;
    service.dispose();
    pending.release();
    await expect(operation).rejects.toThrow('todos_invocation_unavailable');
    expect((await w.db.query('SELECT * FROM personal_todos')).rows).toHaveLength(0);
  } finally {
    pending.release();
    service.dispose();
    await w.close();
  }
});

it('does not mark a notification read when its host closes during admission', async () => {
  const w = await world();
  const pending = gate();
  const store = await openSqliteNotificationStore(w.db);
  const { service, producer } = NotificationService.managed(
    store,
    async (_invocation, _scope, _capability, _args, action) => {
      await pending.wait();
      return action();
    },
    async () => {}
  );
  try {
    const notification = await producer.create({
      tenantId: w.owner.tenantId,
      userId: w.owner.userId,
      title: '通知',
      body: '正文',
      level: 'info',
      actionRoute: '',
      actionLabel: ''
    });
    const operation = service
      .forInvocation(w.invocation)
      .markRead(w.owner.tenantId, w.owner.userId, notification.id);
    await pending.ready;
    service.dispose();
    pending.release();
    await expect(operation).rejects.toMatchObject({ code: 'notification_unavailable' });
    expect((await store.list(w.owner.tenantId, w.owner.userId, 20)).data[0]!.readAt).toBeNull();
  } finally {
    pending.release();
    service.dispose();
    await w.close();
  }
});

it('does not disclose a completed agenda read after host disposal', async () => {
  const w = await world();
  const pending = gate();
  const store = await openSqliteAgendaStore(w.db);
  let defer = false;
  const service = createAgendaService({
    store: new Proxy(store, {
      get(target, property, receiver) {
        if (property === 'events')
          return async (id: string) => {
            const rows = await target.events(id);
            if (defer) await pending.wait();
            return rows;
          };
        return Reflect.get(target, property, receiver);
      }
    }),
    validateAccount: async (id) => {
      if (id !== w.owner.ownerId) throw new Error('owner_mismatch');
    },
    admission: async (_invocation, _operation, _args, action) => action()
  });
  try {
    defer = true;
    const operation = service.forInvocation(w.invocation).snapshot(w.owner.ownerId);
    await pending.ready;
    service.dispose();
    pending.release();
    await expect(operation).rejects.toMatchObject({ statusCode: 503 });
  } finally {
    pending.release();
    service.dispose();
    await w.close();
  }
});

it.each(['todos', 'contacts', 'notifications'] as const)(
  'does not publish %s readiness after disposal during its real store probe',
  async (domain) => {
    const w = await world();
    const pending = gate();
    const service =
      domain === 'todos'
        ? await PersonalTodos.sqlite(w.db, async (_invocation, _ownerId, _capability, action) =>
            action()
          )
        : domain === 'contacts'
          ? await PersonalContacts.sqlite(
              w.db,
              async (_invocation, _ownerId, _capability, action) => action()
            )
          : NotificationService.managed(
              await openSqliteNotificationStore(w.db),
              async (_invocation, _owner, _capability, _args, action) => action(),
              async () => {
                await w.db.query('SELECT * FROM app_notifications LIMIT 0');
              }
            ).service;
    const original = w.db.query.bind(w.db);
    const query = vi.spyOn(w.db, 'query').mockImplementation(async (sql, params) => {
      const result = await original(sql, params);
      if (sql.includes('LIMIT 0')) await pending.wait();
      return result;
    });
    try {
      const probe = service.probe();
      await pending.ready;
      service.dispose();
      pending.release();
      await expect(probe).rejects.toThrow();
    } finally {
      pending.release();
      query.mockRestore();
      service.dispose();
      await w.close();
    }
  }
);

it.each(['todos', 'contacts', 'notifications', 'agenda'] as const)(
  'does not disclose %s after disposal during the outer admission finalizer',
  async (domain) => {
    const w = await world();
    const pending = gate();
    let defer = false;
    const finalize = async <T>(action: () => Promise<T>) => {
      const result = await action();
      if (defer) await pending.wait();
      return result;
    };
    const sourceId = newEntityId();
    const open = async () => {
      if (domain === 'todos') {
        const service = await PersonalTodos.sqlite(
          w.db,
          async (_invocation, _ownerId, _capability, action) => finalize(action)
        );
        const access = service.forInvocation(w.invocation);
        await access.create(w.owner.ownerId, { title: 'Private task', commandKey: 'retained' });
        return { service, read: () => access.list(w.owner.ownerId) };
      }
      if (domain === 'contacts') {
        const service = await PersonalContacts.sqlite(
          w.db,
          async (_invocation, _ownerId, _capability, action) => finalize(action)
        );
        const access = service.forInvocation(w.invocation);
        await access.create(w.owner.ownerId, { name: 'Private contact', commandKey: 'retained' });
        return { service, read: () => access.list(w.owner.ownerId, {}) };
      }
      if (domain === 'notifications') {
        const { service, producer } = NotificationService.managed(
          await openSqliteNotificationStore(w.db),
          async (_invocation, _scope, _capability, _args, action) => finalize(action),
          async () => {
            await w.db.query('SELECT id FROM app_notifications LIMIT 0');
          }
        );
        await producer.create({
          tenantId: w.owner.tenantId,
          userId: w.owner.userId,
          sourceKey: 'retained',
          title: 'Private notification',
          body: 'Private body',
          level: 'info',
          actionRoute: '',
          actionLabel: ''
        });
        const access = service.forInvocation(w.invocation);
        return { service, read: () => access.list(w.owner.tenantId, w.owner.userId) };
      }
      const store = await openSqliteAgendaStore(w.db);
      await SqliteRunStore.open(w.db);
      const sessions = await openSqliteSessionStore(w.db);
      const projects = await openSqliteProjects(w.db);
      if (!(await store.sources(w.owner.ownerId)).length)
        await store.saveSource(w.owner.ownerId, {
          id: sourceId,
          provider: 'keeco',
          label: 'Private calendar',
          enabled: true,
          connection: 'manual',
          createdAt: '2026-11-02T00:00:00.000Z'
        });
      const service = createAgendaService({
        store,
        meeting: createAgendaMeetingPort({
          ownerKind: 'local-owner',
          projects,
          sessions,
          actor: async (id) => (id === w.owner.ownerId ? w.owner : null),
          workspaceId: 'isolated-agenda-finalizer'
        }),
        validateAccount: async (id) => {
          if (id !== w.owner.ownerId) throw new Error('owner_mismatch');
        },
        admission: async (_invocation, _operation, _args, action) => finalize(action)
      });
      const access = service.forInvocation(w.invocation);
      return { service, read: () => access.snapshot(w.owner.ownerId) };
    };
    let current = await open();
    try {
      const original = await current.read();
      const incarnation = (await current.service.probe()).incarnation;
      defer = true;
      const operation = current.read();
      await pending.ready;
      current.service.dispose();
      pending.release();
      await expect(operation).rejects.toThrow();
      defer = false;
      current = await open();
      expect((await current.service.probe()).incarnation).not.toBe(incarnation);
      expect(await current.read()).toEqual(original);
    } finally {
      pending.release();
      current.service.dispose();
      await w.close();
    }
  }
);
