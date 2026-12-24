import type { SkillInstallation } from '@keeco/shared/pluginUI/skillInstallation';
import { useSkillHubInstalled } from '../hooks/skillHub';
import { skillHubApi } from '../api/skillHub';
import { SessionSkillInstall } from '../SessionSkillInstall';

export default {
  value: { useSkillHubInstalled, skillHubApi, SessionSkillInstall } satisfies SkillInstallation
};
