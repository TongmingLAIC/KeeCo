import { z } from 'zod';
import type {
  PersonalSharedPlugin,
  SharedPluginTool
} from '../../../composition/slots/personal.shared.js';
import type { PersonalTasks as PersonalTodos } from '../../../libraries/tasks.js';
import { personalTodoToolDefinitions } from '../tools.js';

declare module '../../../composition/slots/personal.shared.js' {
  interface PersonalSharedServices {
    todos?: PersonalTodos;
  }
}

export default {
  order: 10,
  value: {
    domain: 'todos',
    tools(options) {
      const service = options.todos;
      if (!service) return [];
      const listTodos = personalTodoToolDefinitions[0]!;
      const todos: SharedPluginTool[] = [
        {
          name: 'todos_read',
          title: listTodos.title,
          description: listTodos.description,
          schema: listTodos.schema,
          readOnly: true,
          call: (owner, args) =>
            service
              .forInvocation({ kind: 'background', principal: owner })
              .list(owner.ownerId, args.cursor as string | undefined)
        },
        {
          name: 'todos_get',
          title: '读取单条待办',
          description: 'Read a todo by its KeeCo ID.',
          schema: z.strictObject({ id: z.uuidv7() }),
          readOnly: true,
          call: (owner, args) =>
            service
              .forInvocation({ kind: 'background', principal: owner })
              .get(owner.ownerId, String(args.id))
        }
      ];

      return todos;
    }
  } satisfies PersonalSharedPlugin
};
