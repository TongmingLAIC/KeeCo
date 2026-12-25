import {
  executeCommandPlugin as plugin,
  executeCommandDefinition as definition
} from '../index.js';

export default { order: 30, value: { plugin, definition } };
