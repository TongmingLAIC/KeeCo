import type { ShippedPlugin } from '../../../composition/slots/kernel.plugin.js';
import { todosRelease } from '../capabilities/todo.services.js';
export default { order: 10, value: todosRelease satisfies ShippedPlugin };
