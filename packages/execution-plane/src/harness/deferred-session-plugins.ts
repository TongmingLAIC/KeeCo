import { sessionPluginSelectionKey } from '@keeco/contracts';
import { scopeOf } from '@keeco/harness/runtime/scope';
import type { Context } from '@keeco/cordis';
import type { Agent } from '@keeco/harness/runtime/agent';
import {
  isOnDemandSessionTool,
  type ExecutionBinding,
  type BoundSessionPlugin,
  type BoundTool
} from '@keeco/agent-runtime';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';

/** Catalog definitions are scoped to the calling agent. Only a mounted module can dispatch. */
export interface DeferredSessionPlugins {
  definitions: ReadonlyMap<string, ToolDefinition>;
  load(capability: string): Promise<void>;
  isReady(capability: string): boolean;
}

export const deferredSessionPlugins = new WeakMap<object, DeferredSessionPlugins>();

/** Entries of one installation and modules sharing Cordis services mount in one loader scope. */
export function sessionPluginGroups(
  entries: readonly BoundSessionPlugin[]
): BoundSessionPlugin[][] {
  const remaining = new Set(entries);
  const groups: BoundSessionPlugin[][] = [];
  for (const entry of remaining) {
    const group = [entry];
    remaining.delete(entry);
    for (const member of group) {
      for (const sibling of remaining) {
        if (
          sessionPluginSelectionKey(member.selection) ===
            sessionPluginSelectionKey(sibling.selection) ||
          member.inject.some((service) => sibling.provide.includes(service)) ||
          sibling.inject.some((service) => member.provide.includes(service))
        ) {
          group.push(sibling);
          remaining.delete(sibling);
        }
      }
    }
    groups.push(group);
  }
  return groups;
}

export function registerDeferredSessionPlugins(
  ctx: Context,
  groups: readonly { tools: readonly BoundTool[]; mount(owner: Context): Promise<void> }[],
  describe: (tool: BoundTool) => readonly ToolDefinition[]
) {
  const agent = scopeOf(ctx);
  if (!agent) throw new Error('session_plugin_agent_scope_required');
  const loaders = new Map<string, () => Promise<void>>();
  const ready = new Set<string>();
  for (const group of groups) {
    let pending: Promise<void> | undefined;
    const mount = async () => {
      const fiber = ctx.plugin((owner) => group.mount(owner));
      try {
        await fiber;
        for (const tool of group.tools) ready.add(tool.capability);
      } catch (error) {
        await fiber.dispose();
        pending = undefined;
        throw error;
      }
    };
    const load = () => (pending ??= mount());
    for (const tool of group.tools) loaders.set(tool.capability, load);
  }
  const isReady = (capability: string) => !loaders.has(capability) || ready.has(capability);
  // Inherited schemas for the same capability must wait for the module's guards too.
  ctx.tools.guard((exec) => {
    const id = ctx.tools.dispatchFacts(exec)?.executionPin?.capability;
    return id && !isReady(id) ? 'session_plugin_requires_tools_load' : undefined;
  });
  let definitions: Map<string, ToolDefinition> | undefined;
  deferredSessionPlugins.set(agent, {
    get definitions() {
      if (definitions) return definitions;
      definitions = new Map();
      for (const { tools } of groups)
        for (const tool of tools) {
          try {
            for (const def of describe(tool)) definitions.set(def.name, def);
          } catch {
            ctx.logger('session-tools').warn('optional_tool_unavailable: %s', tool.capability);
          }
        }
      return definitions;
    },
    isReady,
    async load(capability) {
      await loaders.get(capability)?.();
    }
  });
  ctx.effect(() => () => {
    deferredSessionPlugins.delete(agent);
  });
}

/** Complete the host's filtered tools.load result before its receipt is committed. */
export async function loadDiscoveredSessionPlugins(
  agent: Agent,
  binding: ExecutionBinding,
  catalog: readonly { id: string; capabilityId: string }[],
  result: Record<string, unknown>
) {
  if (result.toolDiscovery !== 'catalog-v2' || !Array.isArray(result.loadedTools)) return result;
  const loaded = new Set(result.loadedTools);
  const matches = catalog.filter(
    (item) =>
      loaded.has(item.id) &&
      binding.tools.some(
        (tool) =>
          tool.capability === item.capabilityId &&
          isOnDemandSessionTool(tool, binding.pluginComposition)
      )
  );
  if (!matches.length) return result;
  const deferred = deferredSessionPlugins.get(agent);
  const outcomes = await Promise.allSettled(
    matches.map(async (tool) => {
      await deferred?.load(tool.capabilityId);
      if (agent.ctx.tools.get(tool.id, agent)?.executionPin?.capability !== tool.capabilityId)
        throw new Error(`请求的工具不可用：${tool.id}`);
      return tool.capabilityId;
    })
  );
  const unavailable = new Set(
    matches.filter((_, index) => outcomes[index]?.status === 'rejected').map((tool) => tool.id)
  );
  const loadedTools = result.loadedTools.filter((name) => !unavailable.has(name));
  if (!loadedTools.length) throw new Error(`请求的工具不可用：${[...unavailable].join(', ')}`);
  return {
    ...result,
    loadedTools,
    loadedPluginCapabilities: [
      ...new Set(outcomes.flatMap((item) => (item.status === 'fulfilled' ? [item.value] : [])))
    ],
    ...(unavailable.size ? { unavailableTools: [...unavailable] } : {})
  };
}
