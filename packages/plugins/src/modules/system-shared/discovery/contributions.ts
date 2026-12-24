import { systemDevicePlugins } from '../../../composition/system-device.generated.js';
import type { DeviceDiscovery } from '../../../libraries/devices/define.js';

const contributions = Object.values(systemDevicePlugins).flatMap(({ discovery, actions }) => {
  if (!discovery) return [];
  const tools = new Set(Object.keys(actions ?? {}).map((action) => 'device.' + action));
  const primary =
    'action' in discovery
      ? discovery.action
      : discovery.kind === 'job'
        ? discovery.status
        : undefined;
  if (primary && !tools.has('device.' + primary)) throw new Error('device_discovery_owner_changed');
  return [{ discovery, tools }];
});

function select<K extends DeviceDiscovery['kind']>(kind: K) {
  return contributions.flatMap(({ discovery, tools }) =>
    discovery.kind === kind
      ? [{ rule: discovery as Extract<DeviceDiscovery, { kind: K }>, tools }]
      : []
  );
}
export const drafts = select('draft').map(({ rule }) => rule);
export const jobs = select('job');
const entries = select('entry');
export const entryTools = new Set(entries.flatMap(({ tools }) => [...tools]));
export function entryRequest(part: string) {
  for (const { rule, tools } of entries) {
    const matches = rule.match(part);
    if (matches) return matches.filter((name) => tools.has(name));
  }
}

export const named = new Map(select('named').map(({ rule }) => ['device.' + rule.action, rule]));
// A previous tool binding does not authorize a different target on this turn.
export function checkRequestedName(prompt: string, tool: string, name: unknown) {
  const rule = named.get(tool);
  if (rule && (typeof name !== 'string' || !name || rule.requestedName(prompt) !== name))
    throw new Error(rule.failure);
}
