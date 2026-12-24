import {
  permissionCommandPlugin as plugin,
  permissionCommandDefinition as definition
} from '../command.js';

export default { order: 60, value: { plugin, definition, installation: 'bundle-host' as const } };
