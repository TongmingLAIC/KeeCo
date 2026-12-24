import {
  createAgentCreatorPlugin,
  agentCreatorContribution,
  createCreatorAgentDomain,
  type CreatorAgentDomainOptions,
  creatorAgentSpec
} from '@keeco/agent-creator';
import { CreatorError, type CreatorDomain } from '@keeco/creator-runtime';
import type { CreatorModule } from '../../../capabilities/authoring.domains.js';
import { creator } from './host.profile.js';

export default {
  order: 1,
  value: {
    name: creator.name,
    kind: 'agent',
    factory: 'agentCreatorContribution',
    create: agentCreatorContribution,
    plugin: createAgentCreatorPlugin,
    domain(host, module): CreatorDomain {
      const factory = module ? module['createCreatorAgentDomain'] : createCreatorAgentDomain;
      if (typeof factory !== 'function') throw new CreatorError('creator_code_factory_missing');
      const {
        agents,
        lifecycle,
        build,
        admission,
        plugins,
        creationOrigin,
        skills,
        publications,
        authorize,
        test
      } = host;
      const options: CreatorAgentDomainOptions = {
        agents,
        lifecycle,
        build,
        admission,
        plugins,
        creationOrigin,
        authorize,
        test,
        ...(host.execution?.pin ? { pinExecution: host.execution.pin.bind(host.execution) } : {}),
        resources: {
          async resolve(actor, content) {
            if (
              content.research &&
              (!host.research ||
                (content.research.sources.length && !host.research.availability().webFetch) ||
                (content.research.htmlReports && !host.research.availability().htmlReports))
            )
              throw new CreatorError('creator_research_unavailable');
            if (content.authoringExecution) {
              if (!host.execution) throw new CreatorError('creator_tool_executor_unavailable');
              await host.execution.validate(actor, content.authoringExecution);
            }
            // Only expose capabilities with an implemented isolated test lane.
            if (
              (content.pluginSelections.length && !host.resolvePluginExecution) ||
              content.workflowId
            )
              throw new CreatorError(
                'creator_resource_test_executor_required',
                '所选资源没有可用的测试执行器，已保留草稿。'
              );
            if (content.sandbox)
              host.sandbox({
                sandbox: true,
                networkPolicy: content.research?.sources.length ? 'declared' : 'denied'
              });
            const execution = content.pluginSelections.length
              ? await host.resolvePluginExecution!(actor, content)
              : content.authoringExecution;
            if (execution) {
              if (!host.execution) throw new CreatorError('creator_tool_executor_unavailable');
              await host.execution.validate(actor, execution);
            }
            const model = await host.agentModel(actor, content.modelId);
            return {
              ...(execution ? { execution } : {}),
              ...(model ? { model } : {}),
              plugins: [],
              skills: await Promise.all(
                content.existingSkillIds.map(async (id) => {
                  const skill = await skills.getSkill(actor.tenantId, { id });
                  if (skill.status !== 'active' || !skill.latestRevisionId)
                    throw new CreatorError('creator_skill_unavailable');
                  const pin = await publications.capture(actor.tenantId, skill.latestRevisionId);
                  await host.readSkill(actor, pin.revisionDigest);
                  return { id, revisionId: pin.revisionId, revisionDigest: pin.revisionDigest };
                })
              )
            };
          },
          async validate(actor, resources, content) {
            if (content.authoringExecution) {
              if (!host.execution) throw new CreatorError('creator_tool_executor_unavailable');
              await host.execution.validate(actor, content.authoringExecution);
            }
            if (resources.execution) {
              if (!host.execution) throw new CreatorError('creator_tool_executor_unavailable');
              await host.execution.validate(actor, resources.execution);
            }
            if (content.sandbox) host.sandbox({ sandbox: true });
            await authorize(actor);
            if (resources.model) await host.resolveModel(actor, resources.model.revisionDigest);
            for (const skill of resources.skills) await host.readSkill(actor, skill.revisionDigest);
            if (resources.plugins.length)
              throw new CreatorError('creator_resource_test_executor_required');
          }
        },
        async verifySkillPublication(actor, artifact) {
          const pin = await publications.resolve(actor.tenantId, artifact.publication!.digest);
          if (
            pin.skillId !== artifact.draft.entityId ||
            pin.revisionId !== artifact.publication!.revisionId ||
            (await host.readSkill(actor, pin.revisionDigest)) !==
              artifact.candidate?.snapshot['instruction']
          )
            throw new CreatorError('creator_dependency_mapping_invalid');
        }
      };

      return factory(options);
    },
    example(model) {
      return creatorAgentSpec({
        key: 'my-agent',
        content: {
          name: '我的智能体',
          description: '',
          instruction: '根据用户输入执行已声明的任务。',
          existingSkillIds: [],
          pluginSelections: [],
          sandbox: false
        },
        resources: {
          model,
          skills: [],
          plugins: []
        },
        newSkills: [],
        output: 'text'
      });
    }
  } satisfies CreatorModule
};
