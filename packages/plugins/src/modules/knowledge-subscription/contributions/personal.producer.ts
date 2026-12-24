import { isKnowledgeSubscription } from '@keeco/contracts';
import { createPluginBriefContext } from '../host/brief-context.js';
import { registerLinkeeBriefings } from '../host/briefings.js';
import {
  registerKnowledgeBriefHistoryRoute,
  registerKnowledgePlanBriefRoute,
  registerKnowledgePlanRoutes,
  registerKnowledgeTtsModelsRoute
} from '../host/routes.js';
import { z } from 'zod';
import type { PersonalProducer } from '../../../composition/slots/personal.producer.js';
import { createKnowledgeSubscriptionPlugin } from '../index.js';
import { KnowledgeSubscriptionPlans, knowledgeAutomationResources } from '../host/plans.js';
import { KnowledgeSubscriptionHost, knowledgeTools, knowledgePlanOf } from '../host/service.js';

export default {
  order: 10,
  value: {
    name: 'knowledge-subscription',
    guides: [
      'skills/knowledge-subscription-plans/SKILL.md',
      'skills/knowledge-subscription-sources/SKILL.md',
      'skills/knowledge-subscription-speech/SKILL.md',
      'skills/knowledge-subscription-delivery/SKILL.md'
    ],
    createPlugin: createKnowledgeSubscriptionPlugin,
    create({
      directory,
      configuration,
      database,
      admission,
      network,
      speechModels,
      verifyNarration
    }) {
      const config = configuration('knowledgeSubscription');
      const host = new KnowledgeSubscriptionHost(directory, config, database);
      let plans: KnowledgeSubscriptionPlans;
      return {
        host,
        initiallyEnabled: !!config,
        tools: (opts) =>
          knowledgeTools(
            opts,
            () => [...host.networkHosts],
            () => plans,
            (plan) => Promise.resolve(host.videoOrientationFor(plan))
          ),
        async start() {
          plans = new KnowledgeSubscriptionPlans(
            database,
            host.settings,
            admission,
            (listing, actor, check, signal) =>
              host.preview(listing, network, actor.tenantId, check, signal),
            () => host.refreshCdnHosts()
          );
          if (speechModels) {
            plans.ttsModelIds = async (actor) =>
              (await speechModels(actor)).map((model) => model.modelId);
            plans.ttsModels = async (actor) =>
              (await speechModels(actor)).map(({ modelId, name }) => ({ modelId, name }));
          }
          if (verifyNarration) plans.verifyNarration = verifyNarration;
          plans.videoAvailable = async () => Boolean(await host.videoPaths());
          await plans.initialize();
        },
        registerRoutes(routes) {
          registerKnowledgePlanRoutes(routes, plans, host);
          if (speechModels) registerKnowledgeTtsModelsRoute(routes, speechModels);
        },
        registerSessionRoutes(routes) {
          registerKnowledgePlanBriefRoute(routes, plans);
          registerKnowledgeBriefHistoryRoute(routes, plans);
          registerLinkeeBriefings({
            ...routes,
            plugin: admission,
            community: configuration('pluginCommunity')
          });
        },
        automationResources: (owner) => knowledgeAutomationResources(plans, owner),
        onSpeechModelRemoved: (owner, modelId) => plans.forgetSpeechModel(owner, modelId),
        async sessionConfig(owner, requested) {
          if (!owner) throw Error('知识订阅插件不可用。');
          return plans.sessionConfig(owner, requested);
        },
        async sessionTitle(selections, current) {
          const labels: string[] = [];
          for (const selection of selections) {
            if (!isKnowledgeSubscription(selection)) continue;
            const planId = selection.config?.planId;
            if (typeof planId !== 'string') continue;
            const owner = await current();
            if (!owner) continue;
            const found = await plans.sessionConfig(owner, { planId }).catch(() => undefined);
            if (found?.plan)
              labels.push([found.plan.name, found.plan.focus].filter(Boolean).join('；'));
          }
          return labels.length ? '订阅方案：' + labels.join('、') : null;
        },
        artifactContext: createPluginBriefContext,
        legacyDelivery: {
          operation: 'knowledge.brief',
          applicationKey: 'community.knowledge-subscription'
        },
        deliveryPlan: (operation, composition) =>
          operation === 'knowledge.brief' ? knowledgePlanOf(composition)?.id : undefined,
        settingsOperations: [
          'knowledge.plans.list',
          'knowledge.plans.save',
          'knowledge.plans.remove',
          'knowledge.sources.preview',
          'knowledge.sources.add',
          'knowledge.sources.update',
          'knowledge.sources.remove',
          'knowledge.speech.get',
          'knowledge.speech.save',
          'knowledge.speech.verify',
          'knowledge.speech.voice.remove',
          'knowledge.config.get',
          'knowledge.config.save'
        ],
        async settings(owner, input, operation) {
          if (operation === 'knowledge.plans.list') return plans.list(owner);
          if (operation === 'knowledge.sources.preview')
            return plans.preview(owner, input.arguments, input.signal);
          if (operation === 'knowledge.sources.add') return plans.addSource(owner, input.arguments);
          if (operation === 'knowledge.sources.update')
            return plans.updateSource(owner, input.arguments);
          if (operation === 'knowledge.sources.remove')
            return plans.removeSource(owner, input.arguments);
          if (operation === 'knowledge.plans.remove') {
            const planId = z.uuidv7().parse((input.arguments as { planId?: unknown }).planId);
            return plans.removePlan(owner, planId);
          }
          if (operation === 'knowledge.config.get') {
            return Promise.resolve(host.hostSettingsView());
          }
          if (operation === 'knowledge.config.save') {
            return host.applyHostSettings(input.arguments);
          }
          if (operation === 'knowledge.speech.get') {
            // A conversation can ask for one model's voices by name-chosen id,
            // so it never has to switch to a model just to see its voices.
            const requested = (input.arguments as { modelId?: unknown } | undefined)?.modelId;
            const asked = z.uuidv7().safeParse(requested);
            if (requested && !asked.success) throw new Error('knowledge_speech_model_invalid');
            return Promise.all([
              plans.speechPrefs(owner),
              speechModels?.(owner) ?? [],
              Promise.resolve(plans.speechDefaults()),
              asked.success ? plans.voiceReport(owner, asked.data) : Promise.resolve(null)
            ]).then(([prefs, models, defaults, askedReport]) => ({
              // Names, never ids: the person reading the conversation chooses
              // from what a model is called, and so does the assistant.
              current: prefs
                ? {
                    ...prefs,
                    modelName:
                      models.find((row) => row.modelId === prefs.modelId)?.name ??
                      (prefs.modelId ? '（已不可用的语音模型）' : ''),
                    currentVoiceVerified: prefs.verified ?? false
                  }
                : null,
              ...(askedReport ? { askedModel: askedReport } : {}),
              models,
              defaults,
              macSupported: defaults.macSupported
            }));
          }
          if (operation === 'knowledge.speech.save')
            return plans.saveSpeechPrefs(owner, input.arguments);
          if (operation === 'knowledge.speech.verify')
            return plans.verifySpeechPrefs(owner, input.arguments, input.signal);
          if (operation === 'knowledge.speech.voice.remove')
            return plans.removeSpeechVoice(owner, input.arguments);
          if (operation !== 'knowledge.plans.save') throw Error('app_host_capability_unavailable');
          const { planId, ...fields } = input.arguments;
          return plans.save(owner, fields, z.uuidv7().optional().parse(planId));
        },
        videoPaths: () => host.videoPaths(),
        speechGuidance: {
          routeChanged:
            '所选语音模型已不可用（可能被停用或凭据失效）。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域重新选择语音模型。',
          modelRequired:
            '尚未选择语音合成模型。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域选择语音模型和音色。'
        },
        async narration(owner, configuration) {
          const prefs = await plans.speechPrefs(owner).catch(() => null);
          const provider = prefs?.provider ?? configuration['speechProvider'];
          const voice = prefs?.voice ?? configuration['speechVoice'] ?? '';
          const modelId = prefs?.modelId ?? configuration['speechTtsModel'];
          if (prefs && !voice)
            return {
              code: 'app_host_speech_unavailable',
              message:
                '更换配音方式或语音模型后尚未选择音色。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域（或会话中说“配置配音”）选择音色后再生成视频。'
            };
          if (
            prefs &&
            provider === 'gateway-tts' &&
            !(await plans.narrationVerified(owner.ownerId, provider, modelId ?? '', voice))
          )
            return {
              code: 'app_host_speech_unverified',
              message:
                '当前的语音模型和音色还没有验证。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域点击“验证配音”，通过后再生成视频。'
            };
          return { provider, voice, modelId };
        }
      };
    }
  } satisfies PersonalProducer
};
