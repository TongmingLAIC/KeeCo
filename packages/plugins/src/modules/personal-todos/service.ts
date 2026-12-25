import { executionValueDigest } from '@keeco/agent-runtime';
import type { ApplicationInvocation } from '../application-invocation.js';
import type { TodoAdmission } from '../../libraries/tasks.js';
export type { TodoAdmission } from '../../libraries/tasks.js';
import { pgExecutor, pgTransaction } from '@keeco/storage';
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

import { TodoRepository, TodoError, type TodoQuery, type TodoStatement } from './repository.js';
export { TodoError } from './repository.js';

type TodoAction<T> = (todos: TodoRepository) => Promise<T>;
export interface TodoStore {
  readonly abi: string;
  /** Runs one operation on the owner's to-dos after the host admitted the caller. */
  admitted<T>(
    invocation: ApplicationInvocation,
    ownerId: string,
    capability: string,
    action: TodoAction<T>
  ): Promise<T>;
  /** Set only where the host itself has already decided who may call. */
  readonly unbound?: TodoRepository;
  probe(): Promise<unknown>;
}

/** The to-do operations, whatever keeps the rows. A tenant switch never changes ownership. */
export class PersonalTodos {
  private readonly incarnation = newEntityId();
  private closed = false;
  constructor(private readonly store: TodoStore) {}
  async probe() {
    if (this.closed) throw new Error('todos_host_unavailable');
    await this.store.probe();
    if (this.closed) throw new Error('todos_host_unavailable');
    return { version: '0.1.0', abi: this.store.abi, incarnation: this.incarnation };
  }
  dispose() {
    this.closed = true;
  }
  forInvocation(invocation: ApplicationInvocation) {
    const execute = async <T>(
      ownerId: string,
      capability: string,
      args: Record<string, unknown>,
      action: TodoAction<T>
    ) => {
      if (this.closed) throw new Error('todos_invocation_unavailable');
      if (
        invocation.kind === 'agent' &&
        invocation.context.argumentsDigest !== executionValueDigest(args)
      )
        throw new Error('application_arguments_changed');
      const result = await this.store.admitted(invocation, ownerId, capability, async (todos) => {
        if (this.closed) throw new Error('todos_invocation_unavailable');
        const result = await action(todos);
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
        execute(ownerId, 'todos.read', cursor ? { cursor } : {}, (todos) =>
          todos.list(ownerId, cursor)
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
          async (todos) => {
            if (invocation.kind === 'agent' && source)
              throw new Error('application_command_changed');
            requireCommand(body.commandKey);
            return todos.create(ownerId, body, source);
          }
        );
      },
      linked: (ownerId: string, kind: string, target: string) =>
        execute(ownerId, 'todos.read', { kind, target }, (todos) =>
          todos.linked(ownerId, kind, target)
        ),
      get: (ownerId: string, id: string) =>
        execute(ownerId, 'todos.read', { id }, (todos) => todos.get(ownerId, id)),
      remove: (ownerId: string, id: string, revision: number) =>
        execute(ownerId, 'todos.delete', { id, expectedRevision: revision }, (todos) =>
          todos.remove(ownerId, id, revision)
        ),
      update: (ownerId: string, id: string, input: z.infer<typeof personalTodoUpdateSchema>) => {
        const body = personalTodoUpdateSchema.parse(input);
        return execute(ownerId, 'todos.update', { id, ...body }, (todos) =>
          todos.update(ownerId, id, body)
        );
      },
      updateMany: (ownerId: string, input: PersonalTodoChange[], commandKey: string) => {
        const updates = personalTodoChangesSchema.parse(input);
        return execute(ownerId, 'todos.update', { updates }, async (todos) => {
          requireCommand(commandKey);
          return todos.updateMany(ownerId, updates, commandKey);
        });
      }
    };
  }

  private unboundStore() {
    if (this.closed || !this.store.unbound) throw new Error('todos_invocation_required');
    return this.store.unbound;
  }
  list(subjectId: string, cursor?: string) {
    return this.unboundStore().list(subjectId, cursor);
  }
  create(
    subjectId: string,
    body: z.infer<typeof personalTodoCreateSchema>,
    source?: TodoMeetingAction
  ) {
    return this.unboundStore().create(subjectId, body, source);
  }
  update(subjectId: string, id: string, body: z.infer<typeof personalTodoUpdateSchema>) {
    return this.unboundStore().update(subjectId, id, body);
  }
  linked(subjectId: string, kind: string, target: string) {
    return this.unboundStore().linked(subjectId, kind, target);
  }
  get(subjectId: string, id: string) {
    return this.unboundStore().get(subjectId, id);
  }
  remove(subjectId: string, id: string, revision: number) {
    return this.unboundStore().remove(subjectId, id, revision);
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
    const todos = new TodoRepository(query, (statements) =>
      pgTransaction(pool, () => writeTodos(query, statements))
    );
    return new PersonalTodos({
      abi: 'keeco-todos-account-pg-v1',
      admitted: async (invocation, ownerId, capability, action) => {
        if (!admission) throw new Error('todos_invocation_unavailable');
        return admission(invocation, ownerId, capability, () => action(todos));
      },
      ...(admission ? {} : { unbound: todos }),
      probe: () => query('SELECT * FROM personal_todos LIMIT 0', [])
    });
  }
}

/** Runs a batch inside the caller's open transaction. */
export async function writeTodos(query: TodoQuery, statements: readonly TodoStatement[]) {
  for (const { sql, params, expectRows } of statements) {
    const rows = await query(sql + (expectRows === undefined ? '' : ' RETURNING *'), params);
    if (expectRows !== undefined && rows.length !== expectRows)
      throw new TodoError(409, '待办已发生变化，请刷新后重试。');
  }
}
