import { currentCapabilityId } from '@keeco/contracts';
import { builtinCapabilityOwner } from '../modules/catalog.js';
import contributions from './bindings/tool.results.js';
import type { ToolResultPolicy, ToolResultProvider } from '../tool-results.js';

const providers = new Map<string, ToolResultProvider>();
const aliases = new Map<string, ToolResultProvider>();
const entries: readonly {
  module: string;
  provider: ToolResultProvider;
  aliases?: readonly string[];
}[] = contributions;
for (const { module, provider, aliases: legacy } of entries) {
  if (providers.has(module)) throw new Error('Duplicate tool result provider: ' + module);
  providers.set(module, provider);
  for (const id of legacy ?? []) {
    if (builtinCapabilityOwner(currentCapabilityId(id)) || aliases.has(id))
      throw new Error('Conflicting result alias: ' + id);
    aliases.set(id, provider);
  }
}

export function toolResultPolicy(tool: string): ToolResultPolicy | undefined {
  const owner = builtinCapabilityOwner(currentCapabilityId(tool));
  return (owner ? providers.get(owner) : aliases.get(tool))?.(tool);
}
