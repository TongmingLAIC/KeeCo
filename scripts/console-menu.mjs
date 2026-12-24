import { hasPluginTool, pluginTool } from './lib/plugin-tools.mjs';

export const hasConsoleMenu = (key) => hasPluginTool('console.' + key);
export const consoleMenu = (key) => pluginTool('console.' + key);
