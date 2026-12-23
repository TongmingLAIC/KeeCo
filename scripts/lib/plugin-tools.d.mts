export function pluginTool<T>(key: string): Promise<T>;
export function hasPluginTool(key: string): boolean;
export function collectPluginTools<T>(group: string): Promise<T[]>;
