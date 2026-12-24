import { builtinToolCatalog, type ToolCatalog } from '@keeco/plugins/catalog/portable';
import type { CapabilityProvider, ToolDefinition } from '@keeco/harness/runtime/tools';

/** A plugin contributes existing handlers to the one runtime. It owns no
 * permission store or alternate dispatcher. IDs here are package aliases. */
export interface CapabilityPlugin {
  readonly provider: CapabilityProvider;
  readonly tools: readonly ToolDefinition[];
}

export function builtinCapabilityProvider(
  tool: Pick<ToolDefinition, 'name' | 'display'>,
  catalog: ToolCatalog = builtinToolCatalog
): CapabilityProvider | undefined {
  const provider = catalog.tool(tool.name)?.provider;
  return provider && { ...provider, kind: 'builtin' };
}

/** One lifecycle handle per provided bundle; plugin IDs are not UI domains. */
export function capabilityPlugins(
  definitions: readonly ToolDefinition[],
  catalog: ToolCatalog = builtinToolCatalog
): readonly CapabilityPlugin[] {
  const groups = new Map<string, { provider: CapabilityProvider; tools: ToolDefinition[] }>();
  for (const tool of definitions) {
    const provider = tool.capabilityProvider ??
      builtinCapabilityProvider(tool, catalog) ?? {
        id: tool.executionPin?.capability ?? tool.name,
        name: tool.executionPin?.capability ?? tool.name,
        kind: 'plugin' as const
      };
    const previous = groups.get(provider.id);
    if (
      previous &&
      (previous.provider.name !== provider.name || previous.provider.kind !== provider.kind)
    )
      throw new Error(`capability_provider_conflict:${provider.id}`);
    const group = previous ?? { provider, tools: [] };
    group.tools.push({ ...tool, capabilityProvider: provider });
    groups.set(provider.id, group);
  }
  return [...groups.values()];
}
