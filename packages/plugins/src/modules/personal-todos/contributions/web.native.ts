import { createPersonalTodosPlugin } from '@keeco/plugins/todos';
import type { PersonalTasks as PersonalTodos } from '../../../libraries/tasks.js';
import type { BuiltinToolContribution } from '../../types.js';
import type { WebNativeContribution } from '../../../composition/slots/web.native.js';

export interface Ports {
  webTodos: { service: PersonalTodos; tools: readonly BuiltinToolContribution[] } | null;
}

export default {
  order: 40,
  value: {
    packageKey: '@keeco/plugins/todos',
    startup(lookup) {
      const owner = lookup('webTodos');
      if (owner) return { name: this.packageKey, plugin: createPersonalTodosPlugin(owner.service) };
    },
    tools: (lookup) => lookup('webTodos')?.tools ?? []
  } satisfies WebNativeContribution<Ports>
};
