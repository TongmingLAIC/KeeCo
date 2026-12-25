import type { PersonalApplication } from '../../../composition/slots/personal.application.js';
import { personalTodoToolDefinitions } from '../tools.js';

export default {
  order: 50,
  value: {
    domain: 'todos',
    destination: '本机个人待办',
    capabilities: personalTodoToolDefinitions.map((tool) => tool.id)
  } satisfies PersonalApplication
};
