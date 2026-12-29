import type { PluginStdioContribution } from './local-host-contracts.js';

/** Executable aliases are trusted registrations, never a last-writer-wins plugin namespace. */
export function resolvePluginStdioContributions(
  contributions: readonly PluginStdioContribution[],
  configured: readonly { id: string }[]
) {
  const executables: Record<string, { entry: string; args?: readonly string[] }> = {};
  const sessionPackages = new Set<string>();
  const configuredIds = new Set(configured.map((entry) => entry.id));
  for (const contribution of contributions) {
    for (const [id, executable] of Object.entries(contribution.executables)) {
      if (id === 'node' || configuredIds.has(id) || Object.hasOwn(executables, id))
        throw new Error(`plugin_stdio_executable_duplicate：重复的可执行文件 ${id}`);
      executables[id] = executable;
    }
    for (const packageKey of contribution.sessionPackages) sessionPackages.add(packageKey);
  }
  return { executables, holdSession: (packageKey: string) => sessionPackages.has(packageKey) };
}
