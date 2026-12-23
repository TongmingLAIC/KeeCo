import contributions from '../bindings/host.profile.js';
import type { CompositionEntry } from './index.js';

type Stage =
  | 'platform'
  | 'creator'
  | 'optimizer'
  | 'evaluation.benchmark'
  | 'connections.runtime'
  | 'local.auth'
  | 'api.resources'
  | 'local.tools'
  | 'worker'
  | 'api.authoring'
  | 'api.services'
  | 'api.connections'
  | 'local.connections'
  | 'api.executors'
  | 'local.services'
  | 'mobile'
  | 'local.extensions'
  | 'api.readers'
  | 'call'
  | 'local.skill-check'
  | 'local.admission'
  | 'local.computer'
  | 'local.search'
  | 'local.resources';
export interface HostProfile {
  entries?: readonly (Pick<CompositionEntry, 'id' | 'name' | 'disabled'> & {
    slots: readonly Stage[];
    companionOf?: string;
    contentOrder?: number;
  })[];
  worker?: readonly string[];
}
const profiles: readonly HostProfile[] = contributions;
const stages = new Map<Stage, Map<string, CompositionEntry>>();
const companions: { id: string; name: string; owner: string }[] = [];
const content: { order: number; name: string }[] = [];
for (const profile of profiles) {
  for (const { slots, companionOf, contentOrder, ...entry } of profile.entries ?? []) {
    if (companionOf) companions.push({ id: entry.id, name: entry.name, owner: companionOf });
    if (contentOrder !== undefined) content.push({ name: entry.name, order: contentOrder });
    for (const slot of slots) {
      const group = stages.get(slot) ?? new Map<string, CompositionEntry>();
      if (group.has(entry.id)) throw new Error('Duplicate profile entry: ' + entry.id);
      group.set(entry.id, entry);
      stages.set(slot, group);
    }
  }
}
export const workerEntryIds = profiles.flatMap((profile) => profile.worker ?? []);
export const bundledContent = content.sort((a, b) => a.order - b.order).map((item) => item.name);
export const companionEntries = companions;
export const profileEntries = (slot: Stage) => [...(stages.get(slot)?.values() ?? [])];
