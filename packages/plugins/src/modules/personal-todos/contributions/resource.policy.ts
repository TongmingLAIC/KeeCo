import type { ResourcePolicy } from '../../../composition/resource-policy.js';
import { personalTodoToolSchemas } from '../tools.js';

export default {
  order: 0,
  value: {
    module: 'todos',
    web(id) {
      if (!Object.hasOwn(personalTodoToolSchemas, id)) return;
      return {
        schema: personalTodoToolSchemas[id as keyof typeof personalTodoToolSchemas],
        componentPackage: '@keeco/plugins/todos'
      };
    }
  } satisfies ResourcePolicy
};
