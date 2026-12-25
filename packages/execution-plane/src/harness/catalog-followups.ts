import { catalogFollowupNames, type ModelToolSpec, type RunRecord } from '@keeco/agent-runtime';
import { selectToolNames } from '@keeco/plugin-platform/composition/portable';
import type { Agent } from '@keeco/harness/runtime/agent';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import {
  deferredSessionPlugins,
  loadDiscoveredSessionPlugins
} from './deferred-session-plugins.js';
import { discoverContinuedTools, fitLoadedTools, isCatalogSource } from './tool-visibility.js';

/** A catalog action can request a definition, never authorize or execute it. */
export async function loadCatalogFollowups(
  agent: Agent,
  run: RunRecord,
  source: ToolDefinition,
  args: Record<string, unknown>,
  catalog: readonly (ModelToolSpec & { capabilityId: string })[],
  result: Record<string, unknown>,
  signal: AbortSignal
) {
  const binding = run.binding;
  try {
    if (
      !binding ||
      !run.input.sessionContext ||
      !isCatalogSource(source, source.name) ||
      !binding.tools.some((tool) => tool.capability === 'tools.load') ||
      !binding.tools.some((tool) => tool.capability === source.name)
    )
      return result;
    const offered = catalogFollowupNames(source.name, args, result);
    if (!offered.length) return result;
    // Apply the budget before removing held definitions. Repeating a search
    // must not gradually load a product's entire inventory.
    const held = new Set(agent.session.requestHeader()?.tools?.map((tool) => tool.name));
    const requested = selectToolNames(offered, catalog, 'automatic').filter(
      (name) => !held.has(name)
    );
    if (!requested.length) return result;
    const get = (name: string) => agent.ctx.tools.get(name, agent);
    const discovery = get('tools.load');
    if (
      get(source.name)?.execute !== source.execute ||
      discovery?.executionPin?.capability !== 'tools.load' ||
      discovery.executionPin.operation !== undefined
    )
      return result;
    const deferred = deferredSessionPlugins.get(agent);
    const lookup = (name: string) => get(name) ?? deferred?.definitions.get(name);
    const pins = new Map(requested.map((name) => [name, lookup(name)?.executionPin]));
    const allowed = await discoverContinuedTools(
      ['tools.load', ...requested],
      binding,
      run.id,
      lookup,
      signal
    );
    if (
      !allowed.has('tools.load') ||
      get('tools.load')?.execute !== discovery.execute ||
      get(source.name)?.execute !== source.execute
    )
      return result;
    const loadedTools = requested.filter((name) => {
      const pin = pins.get(name);
      return (
        allowed.has(name) &&
        pin &&
        catalog.some(
          (tool) =>
            tool.id === name &&
            tool.capabilityId === pin.capability &&
            (tool.operation === undefined || tool.operation === pin.operation)
        )
      );
    });
    if (!loadedTools.length) return result;
    const loaded = await loadDiscoveredSessionPlugins(agent, binding, catalog, {
      ...result,
      toolDiscovery: 'catalog-v2',
      loadedTools
    });
    signal.throwIfAborted();
    // A deferred module may have registered a different fixed operation.
    for (const name of loaded.loadedTools as string[]) {
      const current = get(name)?.executionPin;
      const pin = pins.get(name);
      if (!current || current.capability !== pin?.capability || current.operation !== pin.operation)
        return result;
    }
    return fitLoadedTools(agent, loaded, true);
  } catch {
    signal.throwIfAborted();
    // Optional projection must not replace an otherwise successful catalog read.
    return result;
  }
}
