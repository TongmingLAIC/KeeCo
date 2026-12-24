import type { UpgradeProvider } from '../../../composition/slots/skills.upgrades.js';
import { skillsRegistration } from '../capabilities/skills.registration.js';
const value: UpgradeProvider = skillsRegistration;
export default { order: 0, value };
