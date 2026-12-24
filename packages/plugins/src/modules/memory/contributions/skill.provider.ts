import type { SkillProvider } from '../../../composition/slots/skill.provider.js';
import { readyMemoryLibraries } from '../host/library-registration.js';
import { linkeeMemOffer } from '../host/offer.js';

export default {
  order: 50,
  value: {
    packageKey: linkeeMemOffer.agentPlugin.packageKey,
    guide: {
      supply: linkeeMemOffer.agentPlugin,
      memberKey: 'skill:linkeemem',
      actor: 'system:memory-skills',
      key: 'builtin.memory.linkeemem',
      available: async (session, actor, source) =>
        (await readyMemoryLibraries(session, actor, source)).length > 0
    }
  } satisfies SkillProvider
};
