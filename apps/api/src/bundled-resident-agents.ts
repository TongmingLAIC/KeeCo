import entries, {
  type ResidentAgentDefinition
} from '@keeco/plugins/composition/bindings/resident.agent';
import type { SessionStore } from '@keeco/session/portable';
import type { ResidentAgentOwner } from './resident-agent-store.js';
import type { ResidentAgentPackage } from './resident-agents.js';

const residents: readonly ResidentAgentDefinition<ResidentAgentPackage['spec']>[] = entries;
const primary = residents.filter((entry) => entry.primary);
if (primary.length > 1 || new Set(residents.map((entry) => entry.key)).size !== residents.length)
  throw new Error('ambiguous_resident_agent');
export const primaryResidentKey = primary[0]?.key;

export function bundledResidentAgents(
  sessions: Pick<SessionStore, 'resolveAlias'>,
  legacyOwners?: (owner: ResidentAgentOwner) => Promise<readonly string[]>,
  host: { items?: boolean } = {}
): readonly ResidentAgentPackage[] {
  return residents.map(({ key, load, previousAlias }) => ({
    key,
    ...load(host),
    async previousHome(owner) {
      if (!previousAlias) return null;
      for (const id of [owner.ownerId, ...((await legacyOwners?.(owner)) ?? [])]) {
        const alias = await sessions.resolveAlias(owner.tenantId, previousAlias, id);
        if (alias) return alias.sessionId;
      }
      return null;
    }
  }));
}
