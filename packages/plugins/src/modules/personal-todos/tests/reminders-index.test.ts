import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyTodoDetails } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { openSqliteLocalOwnerStore } from '@keeco/identity';
import { PersonalTodos, deliverTodoReminders } from '@keeco/plugins/todos';

describe('PersonalTodos partial reminder index and view decoding', () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) await fn();
  });

  it.each([false, true])(
    'preserves the page reader receiver (listPending: %s)',
    async (pending) => {
      const readPage = vi.fn(async (cursor?: string) => ({
        todos: [],
        ...(cursor ? {} : { nextCursor: 'next' })
      }));
      const port = {
        readPage,
        list(cursor?: string) {
          if (pending) throw new Error('listPending should take priority');
          return this.readPage(cursor);
        },
        ...(pending && {
          listPending(this: { readPage: typeof readPage }, cursor?: string) {
            return this.readPage(cursor);
          }
        }),
        deliver: vi.fn()
      };
      await deliverTodoReminders(port);
      expect(readPage.mock.calls).toEqual([[undefined], ['next']]);
    }
  );

  it('uses personal_todos_pending_reminders index, skips non-reminder rows, and skips parsing empty defaults', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-todos-idx-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const db = await SqliteDatabase.open(join(dir, 'todos.sqlite'));
    cleanups.push(() => db.close());

    const owner = await (
      await openSqliteLocalOwnerStore(db, {
        deviceName: 'Test',
        sessionTtlMs: 60_000,
        sealer: {
          activeKeyId: async () => 'k1',
          seal: async (text) => text,
          unseal: async (text) => text
        }
      })
    ).ensure();

    const migrate = db.migrate.bind(db);
    const beforeIndex = vi
      .spyOn(db, 'migrate')
      .mockImplementation(async (domain, version, steps) => {
        if (domain !== 'personal_todos_details' || version !== 2)
          await migrate(domain, version, steps);
      });
    (await PersonalTodos.sqlite(db)).dispose();
    beforeIndex.mockRestore();
    const todos = await PersonalTodos.sqlite(db);
    (await PersonalTodos.sqlite(db)).dispose();
    expect(
      (
        await db.query(
          "SELECT version FROM keeco_domain_migrations WHERE domain='personal_todos_details' ORDER BY version"
        )
      ).rows.map((row) => row['version'])
    ).toEqual([1, 2]);
    cleanups.push(async () => {
      todos.dispose();
    });

    const indexes = await db.query(
      "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='personal_todos'"
    );
    expect(indexes.rows.map((row) => row.name)).toContain('personal_todos_pending_reminders');

    // Create plain, completed-with-reminder, and active-with-reminder todos.
    const plain = await todos.create(owner.ownerId, {
      title: 'Plain todo without reminders',
      commandKey: 'cmd-plain'
    });
    const completedWithReminder = await todos.create(owner.ownerId, {
      title: 'Completed reminded todo',
      commandKey: 'cmd-done',
      details: {
        ...emptyTodoDetails('Asia/Shanghai'),
        due: { kind: 'instant', value: '2026-11-24T08:00:00.000Z' },
        reminders: [0]
      }
    });
    await todos.update(owner.ownerId, completedWithReminder.id, {
      title: completedWithReminder.title,
      completed: true,
      expectedRevision: completedWithReminder.revision
    });
    const pendingWithReminder = await todos.create(owner.ownerId, {
      title: 'Active reminded todo',
      commandKey: 'cmd-active',
      details: {
        ...emptyTodoDetails('Asia/Shanghai'),
        due: { kind: 'instant', value: '2026-11-24T08:00:00.000Z' },
        reminders: [0]
      }
    });

    // Verify EXPLAIN QUERY PLAN uses the partial index rather than scanning unrelated todos.
    const query = vi.spyOn(db, 'query');
    const candidates = await todos.listReminderCandidates(owner.ownerId);
    const [sql, params] = query.mock.calls[0]!;
    query.mockRestore();
    const plan = await db.query(`EXPLAIN QUERY PLAN ${sql}`, params);
    const planText = plan.rows.map((row) => String(row.detail)).join(' | ');
    expect(planText).toContain('USING INDEX personal_todos_pending_reminders');

    expect(candidates.todos.map((item) => item.id)).toEqual([pendingWithReminder.id]);

    // Default '{}' / '[]' SQLite defaults decode with 0 JSON.parse calls while created rows skip empty series.
    const defaultTodoId = newEntityId();
    await db.query(
      `INSERT INTO personal_todos(id, owner_id, title, completed, revision, command_key, initial_title, created_at, updated_at)
       VALUES(?, ?, 'Legacy default row', 0, 1, 'cmd-default', 'Legacy default row', '2026-11-24T00:00:00.000Z', '2026-11-24T00:00:00.000Z')`,
      [defaultTodoId, owner.ownerId]
    );

    const parseSpy = vi.spyOn(JSON, 'parse');
    const fetchedDefault = await todos.get(owner.ownerId, defaultTodoId);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(fetchedDefault.details).toEqual(emptyTodoDetails());
    expect(fetchedDefault.activity).toEqual([]);
    expect(fetchedDefault.series).toBeUndefined();

    parseSpy.mockClear();
    const fetchedCreated = await todos.get(owner.ownerId, plain.id);
    // Series is '{}' so only details and activity call JSON.parse (2 instead of 3).
    expect(parseSpy).toHaveBeenCalledTimes(2);
    expect(fetchedCreated.series).toBeUndefined();
    parseSpy.mockRestore();

    // deliverTodoReminders prefers listPending over full list() when provided.
    const listSpy = vi.fn(async () => ({ todos: [] }));
    const listPendingSpy = vi.fn(async () => candidates);
    const delivered: string[] = [];
    await deliverTodoReminders(
      {
        list: listSpy,
        listPending: listPendingSpy,
        deliver: async (todo, sourceKey) => {
          delivered.push(`${todo.id}:${sourceKey}`);
        }
      },
      new Date('2026-11-24T08:05:00.000Z')
    );
    expect(listPendingSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).not.toHaveBeenCalled();
    expect(delivered).toHaveLength(1);
  });
});
