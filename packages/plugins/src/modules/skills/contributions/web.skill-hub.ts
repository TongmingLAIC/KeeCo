import {
  SkillPublicationService,
  SqlSkillPublicationStore,
  SqlSkillHubStore,
  SkillHubClient,
  SkillHubAcquisitionService,
  PublicSkillSource,
  SkillHubError,
  SqlHubContributionStore,
  type SkillService,
  type HubContributionStore
} from '@keeco/skills';
import type { WebSkillHub } from '../../../composition/slots/web.skill-hub.js';

const value: WebSkillHub<
  SkillService,
  SkillPublicationService,
  SkillHubClient,
  SkillHubAcquisitionService,
  HubContributionStore
> = {
  publications: (skills, engine) =>
    new SkillPublicationService(skills, new SqlSkillPublicationStore(engine)),
  error: (code, message, cause) => new SkillHubError(code, message, { cause }),
  open({ skills, publications, artifacts, engine, isolatedEngine, target, sources }) {
    const store = new SqlSkillHubStore(isolatedEngine);
    return {
      contributions: new SqlHubContributionStore(engine),
      tenant({ credentials, readPublic }) {
        const client = new SkillHubClient({
          sources,
          credentials,
          ...(readPublic ? { publicSkills: new PublicSkillSource(readPublic) } : {})
        });
        return {
          client,
          acquisitions: new SkillHubAcquisitionService(
            client,
            skills,
            artifacts,
            publications,
            store,
            { target }
          )
        };
      }
    };
  }
};
export default { order: 0, value };
