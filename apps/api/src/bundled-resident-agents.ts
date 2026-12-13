import { keeAttentionDefaults, keePackageKey, loadKeePackage } from '@keeco/plugins/kee';
import type { SessionStore } from '@keeco/plugins/sessions';
import type { ResidentAgentOwner } from './resident-agent-store.js';
import type { ResidentAgentPackage } from './resident-agents.js';

export function bundledResidentAgents(
  sessions: Pick<SessionStore, 'resolveAlias'>,
  legacyOwners?: (owner: ResidentAgentOwner) => Promise<readonly string[]>,
  host: { items?: boolean } = {}
): readonly ResidentAgentPackage[] {
  const assembly = loadKeePackage();
  const root = assembly.parts.get(assembly.root)!;
  if (
    root.asset.kind !== 'Agent' ||
    !('definition' in root.asset) ||
    !root.resource.metadata.version
  )
    throw new Error('Bundled resident Agent definition missing');
  const skills = [...assembly.parts.values()].flatMap((part) =>
    part.asset.kind === 'Skill'
      ? [
          {
            name: part.asset.skill.name,
            title: part.display.name,
            description: String(part.asset.skill.metadata.description),
            instruction: part.asset.skill.body
          }
        ]
      : []
  );
  return [
    {
      key: keePackageKey,
      version: root.resource.metadata.version,
      name: root.display.name,
      spec: root.asset.definition,
      defaultTasks: (resident) => keeAttentionDefaults(resident, skills, host),
      skills,
      async previousHome(owner) {
        for (const id of [owner.ownerId, ...((await legacyOwners?.(owner)) ?? [])]) {
          const alias = await sessions.resolveAlias(owner.tenantId, 'personal-companion', id);
          if (alias) return alias.sessionId;
        }
        return null;
      }
    }
  ];
}
