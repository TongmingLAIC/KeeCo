import type { ResourceEvaluator } from '@keeco/identity';
import type { Plugin } from '@keeco/cordis';
import { PersonalTodos } from './service.js';
export * from './service.js';
export * from './routes.js';
export * from './tools.js';
export type { ApplicationInvocation } from '../application-invocation.js';
declare module '@keeco/cordis' {
  interface Context {
    personalTodos: PersonalTodos;
  }
}
export function createPersonalTodosPlugin(
  service: PersonalTodos,
  evaluator?: ResourceEvaluator,
  ownership: 'plugin' | 'host' = 'plugin'
): Plugin.Object {
  return {
    name: 'keeco-personal-todos',
    provide: ['personalTodos'],
    inject: evaluator ? ['authorization'] : [],
    apply(ctx) {
      if (evaluator) ctx.effect(() => ctx.authorization.evaluator('todos', evaluator));
      if (ownership === 'plugin') ctx.effect(() => () => service.dispose());
      ctx.provide('personalTodos', service);
    }
  };
}
export * from './reminders.js';

export { InternalTodos } from './sharing.js';
