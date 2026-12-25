import type { ResidentAgentDefinition } from '../../../composition/slots/resident.agent.js';
import {
  keeAttentionDefaults,
  keePackageKey,
  keeRetiredAttention,
  loadKeePackage
} from '../index.js';

import type { AgentSpec } from '@keeco/agent-platform';
const resident: ResidentAgentDefinition<AgentSpec> = {
  key: keePackageKey,
  primary: true,
  previousAlias: 'personal-companion',
  load(host) {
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
    return {
      version: root.resource.metadata.version,
      name: root.display.name,
      spec: root.asset.definition,
      defaultTasks: (resident) => keeAttentionDefaults(resident, skills, host),
      retiredTasks: (resident) => keeRetiredAttention(resident.id),
      skills
    };
  }
};
export default { order: 0, value: resident };
