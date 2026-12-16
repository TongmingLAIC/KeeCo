import { todoDueInstant, type PersonalTodo } from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import { NotificationService, SqlNotificationStore } from '@keeco/plugins/notifications/portable';
import { sqliteEngine, type SqliteDriverValue } from '@keeco/storage/driver';
import type { TrustedFacilities } from '../src/trusted-abi.js';
import type { openTrustedTodos } from './trusted-todo-entries.js';
/** The original todo revision is checked in the notification insert transaction. Native schedules are a bounded projection, never a second task authority. */
export function openTrustedTodoReminders(
  todos: Awaited<ReturnType<typeof openTrustedTodos>>,
  facility: TrustedFacilities['reminders']
) {
  let closed = false,
    active = false,
    dirty = false,
    flight: Promise<void> | undefined,
    timer: ReturnType<typeof setTimeout> | undefined,
    nextDue: number | undefined,
    lastOwner = '',
    systemState: unknown = { status: facility ? 'unknown' : 'unavailable' };
  async function native(
    operation: 'status' | 'request' | 'replace' | 'pending' | 'take',
    payload: unknown = {}
  ) {
    if (!facility) return { status: 'unavailable' };
    let result = JSON.parse(facility.call(operation, JSON.stringify(payload)));
    const deadline = Date.now() + 120000;
    while (result.status === 'pending' && typeof result.job === 'number') {
      if (closed || Date.now() > deadline) throw new Error('reminders_unconfirmed');
      await new Promise((resolve) => setTimeout(resolve, 100));
      result = JSON.parse(facility.call('poll', JSON.stringify({ job: result.job })));
    }
    if (result.error) throw new Error('reminders_native_failed');
    return result;
  }
  async function synchronize(refresh: boolean) {
    let access: Awaited<ReturnType<typeof todos.access>>;
    try {
      access = await todos.access();
    } catch (error) {
      if (lastOwner && facility) await native('replace', { ownerId: lastOwner, reminders: [] });
      throw error;
    }
    // While a native schedule is live, keep checking admission. Only writes,
    // foreground return and due dates need a fresh projection of the tasks.
    if (!refresh && lastOwner === access.owner && nextDue !== undefined && Date.now() < nextDue)
      return nextDue;
    lastOwner = access.owner;
    const now = Date.now(),
      candidates: { key: string; title: string; at: number; route: string }[] = [];
    let earliest = Infinity;
    let pending: Set<string> | undefined;
    const retain: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await access.repo.list(access.owner, cursor);
      for (const todo of page.todos) {
        const d = todo.details,
          due = d && todoDueInstant(d);
        if (!d || !due || todo.completed || d.status === 'cancelled') continue;
        for (const offset of d.reminders) {
          const at = Date.parse(due) - offset * 60000,
            sourceKey = `todo:${todo.id}:${new Date(due).toISOString()}:${offset}`,
            route = '/?homeView=todos&todoId=' + encodeURIComponent(todo.id);
          if (at > now) {
            earliest = Math.min(earliest, at);
            if (facility)
              candidates.push({ key: sha256Hex(sourceKey), title: todo.title, at, route });
          } else {
            await deliver(todo, sourceKey, route);
            if (facility) {
              // An inexact native alarm may still be queued after its due
              // instant. Keep it only while the same live todo still asks for it.
              pending ??= new Set((await native('pending', { ownerId: access.owner })).keys);
              if (pending.size) {
                const key = sha256Hex(sourceKey);
                if (pending.delete(key)) retain.push(key);
              }
            }
          }
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    async function deliver(todo: PersonalTodo, sourceKey: string, route: string) {
      const { driver, live } = access;
      const guarded = {
        ...driver,
        query: async (sql: string, params?: readonly SqliteDriverValue[]) => {
          const results = await driver.transaction([
            {
              sql: 'SELECT id FROM personal_todos WHERE owner_id=? AND id=? AND revision=? AND deleted=0',
              params: [access.owner, todo.id, todo.revision],
              expectRows: 1
            },
            { sql, ...(params ? { params } : {}) }
          ]);
          return results[1]!;
        }
      };
      await new NotificationService(new SqlNotificationStore(sqliteEngine(guarded))).create({
        tenantId: live.scope.tenantId,
        userId: live.scope.userId,
        title: '待办提醒',
        body: todo.title,
        level: 'info',
        actionLabel: '查看待办',
        actionRoute: route,
        sourceKey
      });
    }
    if (facility) {
      const selected = candidates
        .sort((a, b) => a.at - b.at || a.key.localeCompare(b.key))
        .slice(0, 60 - retain.length);
      // Revalidate owner and current application policy after scanning, before crossing the OS boundary.
      const fresh = await todos.access();
      if (fresh.owner !== access.owner) throw new Error('reminders_owner_changed');
      const result = await native('replace', {
        ownerId: access.owner,
        reminders: selected,
        ...(retain.length ? { retain } : {})
      });
      systemState = {
        ...result,
        pending: selected.length + retain.length,
        remaining: Math.max(0, candidates.length - selected.length)
      };
      if (result.status === 'failed') return undefined;
      if (retain.length) earliest = Math.min(earliest, Date.now() + 15000);
    }
    return earliest;
  }
  function clearWake() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }
  const tick = (refresh = true): Promise<void> => {
    if (closed) return Promise.resolve();
    clearWake();
    dirty = true;
    if (flight) return flight;
    return (flight = (async () => {
      do {
        dirty = false;
        try {
          nextDue = await synchronize(refresh);
        } catch {
          nextDue = undefined;
          systemState = { status: facility ? 'failed' : 'unavailable' };
        }
        refresh = true;
      } while (dirty && !closed);
      flight = undefined;
      if (!active || nextDue === Infinity || typeof setTimeout !== 'function') return;
      const delay = nextDue === undefined ? 15000 : Math.max(0, nextDue - Date.now());
      timer = setTimeout(() => void tick(false), Math.min(facility ? 15000 : 2147483647, delay));
      timer.unref?.();
    })());
  };

  return {
    tick,
    start() {
      active = true;
      return tick();
    },
    suspend() {
      active = false;
      clearWake();
    },
    async opened() {
      const { owner, repo } = await todos.access();
      const result = await native('take', { ownerId: owner });
      const match =
        typeof result.route === 'string' &&
        /^\/\?homeView=todos&todoId=([0-9a-f-]{36})$/.exec(result.route);
      if (!match) return { route: null };
      try {
        await repo.get(owner, match[1]!);
        return { route: result.route };
      } catch {
        return { route: null };
      }
    },
    async capabilities() {
      await todos.access();
      const nativeStatus = facility ? await native('status') : { status: 'unavailable' };
      return {
        reminders: 'in-app',
        systemReminders: nativeStatus.status === 'granted',
        systemReminderStatus: nativeStatus.status,
        ...(typeof nativeStatus.precision === 'string'
          ? { systemReminderPrecision: nativeStatus.precision }
          : {}),
        systemReminderDelivery: systemState,
        assignment: false,
        externalTasks: false
      };
    },
    async request() {
      await todos.access();
      const result = await native('request');
      await tick();
      return result;
    },
    async close() {
      closed = true;
      active = false;
      clearWake();
      await flight;
    }
  };
}
