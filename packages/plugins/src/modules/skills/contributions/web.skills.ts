import { SkillService, SqlSkillStore, type SkillArtifactAccess } from '@keeco/skills';
import type { WebSkills } from '../../../composition/slots/web.skills.js';

const value: WebSkills<SkillService, SkillArtifactAccess> = (engine, artifacts) =>
  new SkillService(new SqlSkillStore(engine), undefined, artifacts);
export default { order: 0, value };
