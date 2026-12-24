import { executionValueDigest } from '@keeco/agent-runtime';
import type { ApplicationInvocation } from '../application-invocation.js';
import type { TodoAdmission } from '../../libraries/tasks.js';
export type { TodoAdmission } from '../../libraries/tasks.js';
import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { pgExecutor, pgTransaction, type SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import {
  type TodoMeetingAction,
  personalTodoChangesSchema,
  personalTodoCreateSchema,
  personalTodoUpdateSchema,
  type PersonalTodoChange
} from '@keeco/contracts';
import { z } from 'zod';

import {
  TodoRepository,
  TodoError,
  todoInitialMigration,
  todoDetailsMigration,
  todoPendingRemindersIndexMigration,
  type TodoQuery,
  type TodoBatch
} from './repository.js';
export { TodoError } from './repository.js';

/** Both adapters use one account-scoped contract; a tenant switch never changes ownership. */
export class PersonalTodos {
  private readonly incarnation = newEntityId();
  private closed = false;
  constructor(
    private readonly query: TodoQuery,
    private readonly admission?: TodoAdmission,
    batch?: TodoBatch,
    private readonly abi = 'keeco-todos-local-v1',
    indexedPendingReminders = false
  ) {
    this.repository = new TodoRepository(
      query,
      batch ??
        (async () => {
          throw new Error('todos_atomic_batch_required');
        }),
      indexedPendingReminders
    );
  }
  private readonly repository: TodoRepository;
  async probe() {
    if (this.closed) throw new Error('todos_host_unavailable');
    await this.query('SELECT * FROM personal_todos LIMIT 0', []);
    if (this.closed) throw new Error('todos_host_unavailable');
    return { version: '0.1.0', abi: this.abi, incarnation: this.incarnation };
  }
  dispose() {
    this.closed = true;
  }
  forInvocation(invocation: ApplicationInvocation) {
    const execute = async <T>(
      ownerId: string,
      capability: string,
      args: Record<string, unknown>,
      action: () => Promise<T>
    ) => {
      if (this.closed || !this.admission) throw new Error('todos_invocation_unavailable');
      if (
        invocation.kind === 'agent' &&
        invocation.context.argumentsDigest !== executionValueDigest(args)
      )
        throw new Error('application_arguments_changed');
      const result = await this.admission(invocation, ownerId, capability, async () => {
        if (this.closed) throw new Error('todos_invocation_unavailable');
        const result = await action();
        if (this.closed) throw new Error('todos_invocation_unavailable');
        return result;
      });
      // The admission owner may await final guards after the domain action returns.
      if (this.closed) throw new Error('todos_invocation_unavailable');
      return result;
    };
    const requireCommand = (commandKey: string) => {
      if (
        invocation.kind === 'agent' &&
        commandKey !== `${invocation.principal.runId}:${invocation.context.callId?.slice(5)}`
      )
        throw new Error('application_command_changed');
    };
    return {
      list: (ownerId: string, cursor?: string) =>
        execute(ownerId, 'todos.read', cursor ? { cursor } : {}, () =>
          this.repository.list(ownerId, cursor)
        ),
      listReminderCandidates: (ownerId: string, cursor?: string) =>
        execute(ownerId, 'todos.read', cursor ? { cursor } : {}, () =>
          this.repository.listReminderCandidates(ownerId, cursor)
        ),
      create: async (
        ownerId: string,
        input: z.infer<typeof personalTodoCreateSchema>,
        source?: TodoMeetingAction
      ) => {
        const body = personalTodoCreateSchema.parse(input);
        return execute(
          ownerId,
          'todos.create',
          { title: body.title, ...(body.details ? { details: body.details } : {}) },
          async () => {
            if (invocation.kind === 'agent' && source)
              throw new Error('application_command_changed');
            requireCommand(body.commandKey);
            return this.repository.create(ownerId, body, source);
          }
        );
      },
      linked: (ownerId: string, kind: string, target: string) =>
        execute(ownerId, 'todos.read', { kind, target }, () =>
          this.repository.linked(ownerId, kind, target)
        ),
      get: (ownerId: string, id: string) =>
        execute(ownerId, 'todos.read', { id }, () => this.repository.get(ownerId, id)),
      remove: (ownerId: string, id: string, revision: number) =>
        execute(ownerId, 'todos.delete', { id, expectedRevision: revision }, () =>
          this.repository.remove(ownerId, id, revision)
        ),
      update: (ownerId: string, id: string, input: z.infer<typeof personalTodoUpdateSchema>) => {
        const body = personalTodoUpdateSchema.parse(input);
        return execute(ownerId, 'todos.update', { id, ...body }, () =>
          this.repository.update(ownerId, id, body)
        );
      },
      updateMany: (ownerId: string, input: PersonalTodoChange[], commandKey: string) => {
        const updates = personalTodoChangesSchema.parse(input);
        return execute(ownerId, 'todos.update', { updates }, async () => {
          requireCommand(commandKey);
          return this.repository.updateMany(ownerId, updates, commandKey);
        });
      }
    };
  }

  static postgres(pool: Pool, admission?: TodoAdmission) {
    const query: TodoQuery = async (sql, values) => {
      let index = 0;
      return (
        await pgExecutor(pool).query(
          sql.replace(/\bsubject_id\b/g, 'account_id').replace(/\?/g, () => `$${++index}`),
          values
        )
      ).rows;
    };
    return new PersonalTodos(
      query,
      admission,
      (statements) =>
        pgTransaction(pool, async () => {
          for (const statement of statements) {
            const rows = await query(
              statement.sql + (statement.expectRows !== undefined ? ' RETURNING *' : ''),
              statement.params
            );
            if (statement.expectRows !== undefined && rows.length !== statement.expectRows)
              throw new TodoError(409, '待办已发生变化，请刷新后重试。');
          }
        }),
      'keeco-todos-account-pg-v1'
    );
  }

  static async sqlite(database: SqliteDatabase, admission?: TodoAdmission) {
    await database.migrate('personal_todos', 1, [{ script: true, sql: todoInitialMigration }]);
    await migrateLocalOwnerTables(database, 'personal_todos', [
      { table: 'personal_todos', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ]);
    await database.coordinate('personal_todos_details:initialize', () =>
      applyDomainMigrations(database, 'personal_todos_details', [
        { version: 1, statements: todoDetailsMigration.map((sql) => ({ sql })) },
        { version: 2, statements: [{ sql: todoPendingRemindersIndexMigration }] }
      ])
    );
    return new PersonalTodos(
      async (sql, values) =>
        (await database.query(sql.replace(/\bsubject_id\b/g, 'owner_id'), values))
          .rows as unknown as import('./repository.js').TodoRow[],
      admission,
      async (statements) => {
        try {
          await database.transaction(
            statements.map((statement) => ({
              ...statement,
              sql: statement.sql.replace(/\bsubject_id\b/g, 'owner_id')
            }))
          );
        } catch (error) {
          if (
            error instanceof Error &&
            'code' in error &&
            error.code === 'sqlite_compare_and_swap_failed'
          )
            throw new TodoError(409, '待办已发生变化，请刷新后重试。');
          throw error;
        }
      },
      'keeco-todos-local-v1',
      true
    );
  }

  private requireUnboundStore() {
    if (this.closed || this.admission) throw new Error('todos_invocation_required');
  }
  list(subjectId: string, cursor?: string) {
    this.requireUnboundStore();
    return this.repository.list(subjectId, cursor);
  }
  listReminderCandidates(subjectId: string, cursor?: string) {
    this.requireUnboundStore();
    return this.repository.listReminderCandidates(subjectId, cursor);
  }
  create(
    subjectId: string,
    body: z.infer<typeof personalTodoCreateSchema>,
    source?: TodoMeetingAction
  ) {
    this.requireUnboundStore();
    return this.repository.create(subjectId, body, source);
  }
  update(subjectId: string, id: string, body: z.infer<typeof personalTodoUpdateSchema>) {
    this.requireUnboundStore();
    return this.repository.update(subjectId, id, body);
  }
  linked(subjectId: string, kind: string, target: string) {
    this.requireUnboundStore();
    return this.repository.linked(subjectId, kind, target);
  }
  get(subjectId: string, id: string) {
    this.requireUnboundStore();
    return this.repository.get(subjectId, id);
  }
  remove(subjectId: string, id: string, revision: number) {
    this.requireUnboundStore();
    return this.repository.remove(subjectId, id, revision);
  }
}
