import type { TaskProvider } from '../../../composition/slots/personal.tasks.js';
import { workerTodoScope } from '../capabilities/worker.todos.js';
import {
  todosRegistration,
  PersonalTodos,
  InternalTodos,
  personalTodoTools,
  startTodoReminderPump,
  deliverTodoReminders,
  personalTodoRoutes,
  personalTodoRefusal,
  personalTodoInvalid
} from '../capabilities/todo.services.js';

export default {
  order: 10,
  value: {
    local: PersonalTodos.sqlite,
    web: PersonalTodos.postgres,
    shared: (pool, sink) => new InternalTodos(pool, sink),
    worker: workerTodoScope,
    register: todosRegistration,
    tools: personalTodoTools,
    watch: startTodoReminderPump,
    deliver: deliverTodoReminders,
    routes: personalTodoRoutes,
    refusal: personalTodoRefusal,
    invalid: personalTodoInvalid
  } satisfies TaskProvider
};
