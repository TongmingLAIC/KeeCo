import {
  pluginControlKeys,
  pluginKeyEnabled as keysEnabled
} from '@keeco/plugin-platform/composition/portable';
import aliases from './bindings/control.aliases.js';

const controlKeys = pluginControlKeys(aliases);

export const pluginKeyEnabled = (
  query: Parameters<typeof keysEnabled>[0],
  scope: string,
  pluginKey: string,
  options?: { requireActive: boolean }
) => keysEnabled(query, scope, controlKeys(pluginKey), options);
