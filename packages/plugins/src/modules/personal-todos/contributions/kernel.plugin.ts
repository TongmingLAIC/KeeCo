import type { ShippedPlugin } from '../../../composition/slots/kernel.plugin.js';
import { todosRelease } from '../plugin.js';

export default { order: 30, value: todosRelease satisfies ShippedPlugin };
