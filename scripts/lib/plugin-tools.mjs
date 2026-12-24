import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function openPluginTools(entries) {
  const tools = new Map();
  for (const { file, contributions } of entries) {
    for (const [key, load] of Object.entries(contributions)) {
      if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(key) || typeof load !== 'function')
        throw new Error('Invalid plugin tool: ' + key + ' in ' + file);
      if (tools.has(key)) throw new Error('Duplicate plugin tool: ' + key + ' in ' + file);
      tools.set(key, load);
    }
  }
  const load = async (key) => {
    const provider = tools.get(key);
    if (!provider)
      throw Object.assign(new Error('Plugin tool unavailable: ' + key), {
        code: 'PLUGIN_TOOL_UNAVAILABLE'
      });
    const result = await provider();
    for (const [name, value] of Object.entries(result ?? {}))
      if (value === undefined) throw new Error('Missing plugin tool export: ' + key + '/' + name);
    return result;
  };
  return {
    load,
    has: (key) => tools.has(key),
    collect: (group) =>
      Promise.all([...tools.keys()].filter((key) => key.startsWith(group + '.')).map(load))
  };
}

export async function discoverPluginTools() {
  const cwd = resolve(import.meta.dirname, '../../packages/plugins/src/modules');
  const files = globSync(['*/tooling.mjs', 'system/*/*/tooling.mjs'], { cwd }).sort();
  return Promise.all(
    files.map(async (file) => ({
      file,
      contributions: (await import(pathToFileURL(resolve(cwd, file)))).default
    }))
  );
}

const tools = openPluginTools(await discoverPluginTools());
export const pluginTool = tools.load;
export const hasPluginTool = tools.has;
export const collectPluginTools = tools.collect;
