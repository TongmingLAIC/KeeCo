import type { PluginRegistration } from '../../../composition/mount.js';
import { createPersonalTodosPlugin } from '@keeco/plugins/todos';
export {
  InternalTodos,
  PersonalTodos,
  TodoError,
  createPersonalTodosPlugin,
  deliverTodoReminders,
  personalTodoInvalid,
  personalTodoRefusal,
  personalTodoRoutes,
  personalTodoToolDefinitions,
  personalTodoTools,
  startTodoReminderPump
} from '@keeco/plugins/todos';
export type {
  ApplicationInvocation,
  PersonalTodoRouteContext,
  PersonalTodoRoutePort,
  TodoAdmission
} from '@keeco/plugins/todos';

export function todosRegistration(
  ...args: Parameters<typeof createPersonalTodosPlugin>
): PluginRegistration {
  return { name: '@keeco/plugins/todos', plugin: createPersonalTodosPlugin(...args) };
}
