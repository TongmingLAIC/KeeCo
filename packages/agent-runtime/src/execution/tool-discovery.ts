import { catalogSearchTools } from '@keeco/contracts';
import type { DriverState } from '../domain/driver.js';
import type { ModelToolSpec } from './model.js';

/** Visibility is a projection of the sealed tools, never an execution grant. */
export function discoveredModelTools(
  tools: ModelToolSpec[],
  state: DriverState,
  initiallyVisible: readonly string[]
): ModelToolSpec[] {
  if (!state.toolDiscovery) return tools;
  if (state.toolDiscovery !== 'catalog-v2') throw new Error('tool_discovery_protocol_retired');
  const byName = new Map(tools.map((tool) => [tool.id, tool]));
  const discovery = byName.get('tools.load');
  // A pinned catalog that is unavailable must not silently expand to all schemas.
  if (!discovery) throw new Error('tool_discovery_unavailable');
  const names = new Set([
    'tools.load',
    ...catalogSearchTools,
    'agent.result',
    'agent.plan',
    ...initiallyVisible
  ]);
  for (const name of state.discoveredTools ?? []) names.add(name);
  for (const entry of state.transcript)
    for (const call of entry.toolCalls ?? []) names.add(call.name);
  if (state.plan?.length || state.requireCompletion) names.add('agent.finish');
  return [...names].flatMap((name) => {
    const tool = byName.get(name);
    return tool ? [tool] : [];
  });
}
