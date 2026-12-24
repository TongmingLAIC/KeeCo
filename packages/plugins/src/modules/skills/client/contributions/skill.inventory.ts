import type { SkillInventory } from '@keeco/shared/pluginUI/skillInventory';
import { useSelfSkills, useTenantSkills } from '../hooks/skills';

export default { value: { useTenantSkills, useSelfSkills } satisfies SkillInventory };
