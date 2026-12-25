import type { ShippedPlugin } from '../../../../composition/slots/kernel.plugin.js';
import { release } from '../entry.js';

export default { order: 40, value: release satisfies ShippedPlugin };
