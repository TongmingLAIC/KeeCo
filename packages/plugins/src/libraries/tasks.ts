import type {
  ApplicationInvocation,
  PersonalTodo,
  PersonalTodoPage,
  PersonalTodoChange,
  MeetingActionPosition,
  MeetingActionSelection,
  MeetingDigest,
  TodoMeetingAction,
  personalTodoCreateSchema,
  personalTodoUpdateSchema,
  internalTodoCreateSchema
} from '@keeco/contracts';
import type { z } from 'zod';

export type TodoAdmission = <T>(
  invocation: ApplicationInvocation,
  ownerId: string,
  capability: string,
  action: () => Promise<T>
) => Promise<T>;
export type PersonalTodoRouteCommand = 'list' | 'get' | 'create' | 'update' | 'delete';

/** The caller's todos, already bound to the caller. */
export interface PersonalTodoRoutePort {
  list(cursor?: string): Promise<unknown>;
  linked(kind: string, target: string): Promise<unknown>;
  get(id: string): Promise<unknown>;
  create(
    input: z.infer<typeof internalTodoCreateSchema>,
    source?: TodoMeetingAction
  ): Promise<unknown>;
  update(id: string, input: z.infer<typeof personalTodoUpdateSchema>): Promise<unknown>;
  remove(id: string, expectedRevision: number): Promise<unknown>;
}

export interface PersonalTodoRouteContext {
  /** The create body this host accepts. */
  readonly createInput: typeof personalTodoCreateSchema | typeof internalTodoCreateSchema;
  /**
   * Runs the action under the host's policy for the command. Input is parsed
   * inside the action, so a refused caller never learns whether it was valid.
   */
  admitted<T>(
    command: PersonalTodoRouteCommand,
    body: unknown,
    action: (todos: PersonalTodoRoutePort) => Promise<T>
  ): Promise<T>;
  /** Resolves the selected meeting action point the caller may read. */
  fromMeeting?<T>(
    selection: MeetingActionSelection,
    consume: (point: MeetingDigest['actions'][number], origin: MeetingActionPosition) => Promise<T>
  ): Promise<T>;
}

export interface TaskOperations {
  list(owner: string, cursor?: string): Promise<PersonalTodoPage>;
  linked(owner: string, kind: string, target: string): Promise<PersonalTodoPage>;
  get(owner: string, id: string): Promise<PersonalTodo>;
  create(
    owner: string,
    input: z.infer<typeof personalTodoCreateSchema>,
    source?: TodoMeetingAction
  ): Promise<PersonalTodo>;
  update(
    owner: string,
    id: string,
    input: z.infer<typeof personalTodoUpdateSchema>
  ): Promise<unknown>;
  remove(owner: string, id: string, revision: number): Promise<{ deleted: true; id: string }>;
}
export interface PersonalTasks extends TaskOperations {
  probe(): Promise<{ version: string; abi: string; incarnation: string }>;
  dispose(): void;
  forInvocation(invocation: ApplicationInvocation): TaskOperations & {
    listReminderCandidates(owner: string, cursor?: string): Promise<PersonalTodoPage>;
    updateMany(
      owner: string,
      changes: PersonalTodoChange[],
      key: string
    ): Promise<
      {
        before: PersonalTodo;
        after: PersonalTodo;
        expected: import('@keeco/contracts').TodoDetails;
      }[]
    >;
  };
}
export interface SharedTasks extends TaskOperations {
  owned(owner: string, cursor?: string): Promise<PersonalTodoPage>;
  remindAssignee(owner: string, todo: PersonalTodo, sourceKey: string): Promise<void>;
  people(owner: string, query: string, accountId?: string): Promise<unknown>;
  share(owner: string, id: string, raw: unknown): Promise<unknown>;
  command(owner: string, raw: unknown): Promise<unknown>;
}

declare module '@keeco/cordis' {
  interface Context {
    personalTodos: PersonalTasks;
  }
}
