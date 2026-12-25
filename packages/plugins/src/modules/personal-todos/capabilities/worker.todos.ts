import type { Context } from '@keeco/cordis';
import native, { type Ports } from '../contributions/web.native.js';

export function workerTodoScope(parent: Context, owner: NonNullable<Ports['webTodos']>) {
  const scope = parent.isolate('personalTodos');
  const registration = native.value.startup(() => owner);
  if (!registration) throw new Error('todo_service_unavailable');
  return { scope, registration, current: () => scope.get('personalTodos') };
}
