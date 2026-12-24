import {
  createSkillCreatorPlugin,
  skillCreatorContribution,
  createCreatorSkillDomain,
  type CreatorSkillDomainOptions
} from '@keeco/skill-creator';
import { CreatorError, type CreatorDomain } from '@keeco/creator-runtime';
import type { CreatorModule } from '../../../capabilities/authoring.domains.js';
import { creator } from './host.profile.js';

export default {
  order: 0,
  value: {
    name: creator.name,
    kind: 'skill',
    factory: 'skillCreatorContribution',
    create: skillCreatorContribution,
    plugin: createSkillCreatorPlugin,
    domain(host, module): CreatorDomain {
      const factory = module ? module['createCreatorSkillDomain'] : createCreatorSkillDomain;
      if (typeof factory !== 'function') throw new CreatorError('creator_code_factory_missing');
      const { skills, publications, authorize, test, selectedModel } = host;
      const options: CreatorSkillDomainOptions = {
        ...(host.execution?.pin ? { pinExecution: host.execution.pin.bind(host.execution) } : {}),
        skills,
        publications,
        authorize,
        model: selectedModel,
        ...(host.execution
          ? { validateExecution: (actor, policy) => host.execution!.validate(actor, policy) }
          : {}),
        test
      };

      return factory(options);
    }
  } satisfies CreatorModule
};
