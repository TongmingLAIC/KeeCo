import type { SkillService, SkillPublicationService } from '@keeco/skills';
import type { WebSkillPublication } from '../../../composition/slots/web.skill-publication.js';
import { SkillPublicationSource } from '../publication.js';

const value: WebSkillPublication<SkillService, SkillPublicationService, SkillPublicationSource> = (
  catalog,
  skills,
  publications,
  authority
) => new SkillPublicationSource(catalog, skills, publications, authority);
export default { order: 0, value };
