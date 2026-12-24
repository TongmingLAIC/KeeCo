import type { PersonalTodoPage } from '@keeco/contracts';
import { optionalContribution } from './discovery';
export type TodoLinks = (
  kind: 'session' | 'calendar',
  target: string,
  signal?: AbortSignal
) => Promise<PersonalTodoPage>;
export const listLinkedPersonalTodos = optionalContribution<TodoLinks>(
  'todos.links',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/todos.links.ts',
    { eager: true, import: 'default' }
  )
);
