import type { Plugin } from '@keeco/cordis';
import type { PersonalTasks as PersonalTodos } from '../../libraries/tasks.js';
export * from './service.js';
export * from './routes.js';
export * from './tools.js';
export type { ApplicationInvocation } from '../application-invocation.js';
export function createPersonalTodosPlugin(service: PersonalTodos): Plugin.Object {
  return {
    name: 'keeco-personal-todos',
    provide: ['personalTodos'],
    apply(ctx) {
      ctx.effect(() => () => service.dispose());
      ctx.provide('personalTodos', service);
    }
  };
}
export * from './reminders.js';
export * from './plugin.js';

export { InternalTodos } from './sharing.js';
