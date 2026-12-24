import { isBindingIntact } from '@keeco/agent-runtime';
import {
  createGoalModelBudgetResolver,
  createGovernedAdHocModelCall,
  deliveredDocumentHeadline,
  type CapabilityPermissions,
  type SessionTitleGeneration,
  type SqliteCapabilityPermissionStorage
} from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { PersonalLocalModelAccessPolicy, ProviderCredentialResolver } from '@keeco/model-gateway';
import { type PersonalLocalModelCatalogServices } from '@keeco/plugins';
import type { AppWeaveHost } from '@keeco/plugins/appweave/host/generated-plugins';
import { pluginFilesSchema } from '@keeco/plugins/composition/plugin-upload';
import type { KleinPluginHost } from '@keeco/plugins/klein/host/generated-plugins';
import type { KnowledgeSubscriptionPlans } from '@keeco/plugins/knowledge-subscription/host/plans';
import {
  knowledgePlanOf,
  type KnowledgeSubscriptionHost
} from '@keeco/plugins/knowledge-subscription/host/service';
import type { SecretsAccess } from '@keeco/secrets';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { SafeWebTransport } from '@keeco/websearch';
import type { FastifyBaseLogger } from 'fastify';
import { join } from 'node:path';
import { z } from 'zod';
import { type LocalActor } from './app-core.js';
import { synthesizeApplicationSpeech } from './application-host-speech.js';
import type { DocumentHostAttachments } from './document-attachments.js';
import {
  gatewayTtsSynthesize,
  gatewayTtsSynthesizeTimeline,
  resolveGatewayTts
} from './gateway-tts.js';
import {
  renderHostVideo,
  type HostVideoRenderInput,
  type HostVideoRenderResult
} from './host-video-render.js';
import { isConnectedModel, type LocalConnectedModels } from './local-connected-models.js';
import { localModelGovernance } from './local-data-models.js';
import { type PersonalLocalDelegationBilling } from './local-delegation.js';
import { createPluginBriefContext } from './plugin-brief-context.js';
import { PluginEngineHost, type PluginEngineCall } from './plugin-engine-host.js';
import {
  createPluginHostCapabilities,
  pluginHostErrorCode,
  pluginHostErrorLogFields
} from './plugin-host-capabilities.js';
import type { createLocalPlatformRuntime } from './runtime.js';

function renderHostVideoInput(value: unknown): HostVideoRenderInput {
  const parsed = value as Partial<HostVideoRenderInput>;
  const images = Array.isArray(parsed?.images) ? parsed.images : [];
  const stories = Array.isArray(parsed?.stories) ? parsed.stories : undefined;
  return {
    orientation: parsed?.orientation === 'portrait' ? 'portrait' : 'landscape',
    images,
    audio: typeof parsed?.audio === 'string' ? parsed.audio : '',
    subtitles: typeof parsed?.subtitles === 'string' ? parsed.subtitles : '',
    ...(typeof parsed?.title === 'string' ? { title: parsed.title } : {}),
    ...(Array.isArray(parsed?.sources) ? { sources: parsed.sources } : {}),
    // A story whose picture indexes do not all point at a picture is dropped
    // rather than trusted: the renderer indexes `images` with them.
    ...(stories?.length
      ? {
          stories: stories
            .filter(
              (story) =>
                typeof story?.title === 'string' &&
                Array.isArray(story.imageIndexes) &&
                story.imageIndexes.every(
                  (index) => Number.isInteger(index) && index >= 0 && index < images.length
                ) &&
                Number.isFinite(story.start) &&
                Number.isFinite(story.end)
            )
            .map((story) => ({
              title: story.title,
              imageIndexes: story.imageIndexes,
              start: story.start,
              end: story.end
            }))
        }
      : {})
  };
}

type LocalRuntime = Awaited<ReturnType<typeof createLocalPlatformRuntime>>;

/** The owner's services a plugin engine call may reach; the optional ones mount after the engine host. */
export interface LocalPluginEngineHost {
  readonly dataRoot: string;
  readonly log: FastifyBaseLogger;
  readonly runtime: LocalRuntime;
  readonly database: SqliteDatabase;
  readonly attachments: Pick<DocumentHostAttachments, 'metadata' | 'publish' | 'read'>;
  readonly network: SafeWebTransport;
  readonly secrets: SecretsAccess | null;
  readonly catalogServices: { get: () => PersonalLocalModelCatalogServices | null };
  readonly connectedModels: LocalConnectedModels;
  readonly delegationBilling: { billing?: PersonalLocalDelegationBilling };
  readonly ownerSettings: Awaited<
    ReturnType<typeof SqliteCapabilityPermissionStorage.openOwnerSettings>
  >;
  readonly knowledgePlans: KnowledgeSubscriptionPlans | undefined;
  readonly ttsSpeechList:
    | ((
        actor: LocalActor
      ) => Promise<
        Array<{ modelId: string; name: string; source: string; upstreamModelId: string }>
      >)
    | undefined;
  readonly kleinPlugins: KleinPluginHost | undefined;
  readonly appweavePlugins: AppWeaveHost | undefined;
  readonly knowledgeHost: KnowledgeSubscriptionHost | undefined;
  /** The host's public-network channel, for a speech protocol whose audio is downloaded from a URL it names. */
  readonly speechFetch: typeof fetch | undefined;
  readonly pluginProjectSource:
    | ((input: PluginEngineCall, value: unknown) => Promise<{ projectId: string; root: string }>)
    | undefined;
  readonly borrowPluginBrowser:
    | (<T>(
        input: PluginEngineCall,
        task: (page: unknown, assertCurrent: () => Promise<void>) => Promise<T>
      ) => Promise<T>)
    | undefined;
  readonly localPermissions: CapabilityPermissions | undefined;
  readonly sessionTitleGeneration: SessionTitleGeneration | undefined;
}

export function createLocalPluginEngines(host: LocalPluginEngineHost): PluginEngineHost {
  const { runtime, database } = host;
  const owners = runtime.context.device;
  const sessions = runtime.context.personalLocalSessions;
  return new PluginEngineHost({
    evidenceDirectory: join(host.dataRoot, 'application-engine-evidence'),
    onError: (error) => host.log.warn({ code: pluginHostErrorCode(error) }, 'plugin engine failed'),
    withHost: async (input, registration, task) => {
      const p = input.invocation.principal;
      const owner = await owners.current();
      if (
        !owner ||
        p.subjectKind !== 'user' ||
        p.tenantId !== owner.tenantId ||
        p.subjectId !== owner.userId
      )
        throw new Error('app_host_owner_required');
      const actor = { tenantId: owner.tenantId, userId: owner.userId };
      const guard = input.bundleGuard;
      if (!guard) throw new Error('plugin_host_dispatch_required');
      const pluginSource = {
        packageKey: input.executableId.slice('bundle.'.length),
        installationId: input.installationId,
        operation: input.toolName
      };
      const briefContext = createPluginBriefContext({
        installationId: input.installationId,
        legacyKnowledgeBrief: async (runId, callId) => {
          const store = runtime.context.personalLocalRuns?.store;
          const past = await store?.getRun(runId);
          if (
            !past?.binding ||
            !isBindingIntact(past.binding) ||
            past.sessionId !== input.invocation.sessionId
          )
            return false;
          const receipt = await store?.readToolEvidence?.(runId, callId);
          const pin =
            receipt && past.binding.tools.find((tool) => tool.capability === receipt.tool);
          if (
            !pin?.application ||
            !pin.applicationDisplay ||
            pin.operations.length !== 1 ||
            pin.operations[0] !== 'knowledge.brief'
          )
            return false;
          const archive = await database.query(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'applications'"
          );
          return (
            !!archive.rows.length &&
            !!(
              await database.query(
                "SELECT 1 FROM applications WHERE owner_kind='local-owner' AND owner_id=? AND app_key='community.knowledge-subscription' AND id=?",
                [owner.ownerId, pin.applicationDisplay.appId]
              )
            ).rows.length
          );
        },
        events: async () => {
          const run = await runtime.context.personalLocalRuns?.store.getRun(input.invocation.runId);
          if (!run || !input.invocation.sessionId || run.sessionId !== input.invocation.sessionId)
            throw new Error('app_host_brief_scope_denied');
          const deliveries: import('@keeco/session').SessionEventRow[] = [];
          let afterSeq = 0;
          for (let page = 0; page < 10; page++) {
            const batch = await sessions.store.listEvents(actor, input.invocation.sessionId, {
              afterSeq,
              limit: 1000
            });
            deliveries.push(
              ...batch.events.filter(
                (event) =>
                  (event.type === 'plugin.delivery' || event.type === 'application.delivery') &&
                  event.occurredAt.getTime() <= new Date(run.createdAt).getTime()
              )
            );
            if (batch.events.length < 1000) return deliveries;
            afterSeq = batch.lastSeq;
          }
          throw new Error('app_host_brief_context_limit');
        },
        read: async (id) => {
          await input.assertCurrent();
          const metadata = await host.attachments.metadata(actor, id);
          if (metadata.sizeBytes > 4000000) throw new Error('app_host_artifact_size_limit');
          const result = await host.attachments.read(actor, id);
          await input.assertCurrent();
          return result;
        }
      });
      return task(
        createPluginHostCapabilities({
          input,
          registration,
          network: host.network,
          knowledgePlans: (operation) => {
            if (!host.knowledgePlans) throw Error('app_host_capability_unavailable');
            if (operation === 'knowledge.plans.list') return host.knowledgePlans.list(owner);
            if (operation === 'knowledge.sources.preview')
              return host.knowledgePlans.preview(owner, input.arguments, input.signal);
            if (operation === 'knowledge.sources.add')
              return host.knowledgePlans.addSource(owner, input.arguments);
            if (operation === 'knowledge.sources.update')
              return host.knowledgePlans.updateSource(owner, input.arguments);
            if (operation === 'knowledge.sources.remove')
              return host.knowledgePlans.removeSource(owner, input.arguments);
            if (operation === 'knowledge.plans.remove') {
              const planId = z.uuidv7().parse((input.arguments as { planId?: unknown }).planId);
              return host.knowledgePlans.removePlan(owner, planId);
            }
            if (operation === 'knowledge.config.get') {
              if (!host.knowledgeHost) throw Error('app_host_capability_unavailable');
              return Promise.resolve(host.knowledgeHost.hostSettingsView());
            }
            if (operation === 'knowledge.config.save') {
              if (!host.knowledgeHost) throw Error('app_host_capability_unavailable');
              return host.knowledgeHost.applyHostSettings(input.arguments);
            }
            if (operation === 'knowledge.speech.get') {
              // A conversation can ask for one model's voices by name-chosen id,
              // so it never has to switch to a model just to see its voices.
              const requested = (input.arguments as { modelId?: unknown } | undefined)?.modelId;
              const asked = z.uuidv7().safeParse(requested);
              if (requested && !asked.success) throw new Error('knowledge_speech_model_invalid');
              return Promise.all([
                host.knowledgePlans.speechPrefs(owner),
                Promise.resolve(
                  host.ttsSpeechList
                    ? host.ttsSpeechList(owner)
                    : Promise.resolve(
                        [] as {
                          modelId: string;
                          name: string;
                          source: string;
                          upstreamModelId: string;
                        }[]
                      )
                ),
                Promise.resolve(host.knowledgePlans.speechDefaults()),
                asked.success
                  ? host.knowledgePlans.voiceReport(owner, asked.data)
                  : Promise.resolve(null)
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
              return host.knowledgePlans.saveSpeechPrefs(owner, input.arguments);
            if (operation === 'knowledge.speech.verify')
              return host.knowledgePlans.verifySpeechPrefs(owner, input.arguments, input.signal);
            if (operation === 'knowledge.speech.voice.remove')
              return host.knowledgePlans.removeSpeechVoice(owner, input.arguments);
            const { planId, ...fields } = input.arguments;
            return host.knowledgePlans.save(owner, fields, z.uuidv7().optional().parse(planId));
          },
          artifactContext: () => briefContext.context(),
          readArtifact: (id) => briefContext.read(id),
          // The sandboxed adapter asks before starting a video, so it can
          // stop early when the page cleared the paths or the files went
          // away instead of failing after narration was synthesized. The
          // narration voice is checked here too, for the same reason: an
          // unproven voice must stop the video before its script is drafted.
          videoAvailability: async () => {
            if (!host.knowledgeHost) throw new Error('app_host_capability_unavailable');
            if (!(await host.knowledgeHost.videoPaths())) return { available: false };
            const prefs = await host.knowledgePlans?.speechPrefs(owner).catch(() => null);
            if (!prefs) return { available: true };
            const configuration = registration.configuration;
            const provider = prefs.provider ?? configuration['speechProvider'];
            const voice = prefs.voice ?? configuration['speechVoice'] ?? '';
            if (!voice)
              return {
                available: false,
                code: 'app_host_speech_unavailable',
                message:
                  '更换配音方式或语音模型后尚未选择音色。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域（或会话中说“配置配音”）选择音色后再生成视频。'
              };
            if (
              provider === 'gateway-tts' &&
              host.knowledgePlans &&
              !(await host.knowledgePlans.narrationVerified(
                owner.ownerId,
                provider,
                prefs.modelId ?? configuration['speechTtsModel'] ?? '',
                voice
              ))
            )
              return {
                available: false,
                code: 'app_host_speech_unverified',
                message:
                  '当前的语音模型和音色还没有验证。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域点击“验证配音”，通过后再生成视频。'
              };
            return { available: true };
          },
          videoRender: async (value) => {
            // Read the live settings, never the registration snapshot:
            // the plugin page owns these paths and applies edits at once.
            if (!host.knowledgeHost) throw new Error('app_host_capability_unavailable');
            const paths = await host.knowledgeHost.videoPaths();
            if (!paths) throw new Error('app_host_video_unavailable');
            return renderHostVideo({
              ffmpeg: paths.ffmpeg,
              ffprobe: paths.ffprobe,
              input: renderHostVideoInput(value),
              signal: input.signal,
              assertCurrent: input.assertCurrent
            }) as Promise<HostVideoRenderResult>;
          },
          speech: async (value) => {
            // User preference (plugin page) wins over the operator config;
            // neither present falls back to the operator default below.
            const prefs = host.knowledgePlans
              ? await host.knowledgePlans.speechPrefs(owner).catch(() => null)
              : null;
            const provider = prefs?.provider ?? registration.configuration['speechProvider'];
            const ttsModel =
              provider === 'gateway-tts'
                ? (prefs?.modelId ?? registration.configuration['speechTtsModel'])
                : undefined;
            const voice = prefs?.voice ?? registration.configuration['speechVoice'] ?? '';
            // An explicitly saved-but-empty voice means the user reset it
            // by switching provider/model and has not picked a new one.
            if (prefs && !voice) {
              throw Object.assign(new Error('app_host_speech_unavailable'), {
                userGuidance:
                  '更换配音方式或语音模型后尚未选择音色。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域（或会话中说“配置配音”）选择音色后再生成视频。'
              });
            }
            // A gateway narration the person chose on the page must have been
            // proven with this exact model and voice. Operator-configured
            // defaults are not a person's choice and are not gated here.
            if (
              prefs &&
              host.knowledgePlans &&
              provider === 'gateway-tts' &&
              !(await host.knowledgePlans.narrationVerified(
                owner.ownerId,
                provider,
                ttsModel ?? '',
                voice
              ))
            ) {
              throw Object.assign(new Error('app_host_speech_unverified'), {
                userGuidance:
                  '当前的语音模型和音色还没有验证。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域点击“验证配音”，通过后再生成视频。'
              });
            }
            const effectiveVoice = voice || (provider === 'gateway-tts' ? 'Cherry' : 'Tingting');
            let gatewayTts;
            let timelineVoice;
            if (
              provider === 'gateway-tts' &&
              ttsModel &&
              host.secrets &&
              host.catalogServices.get()?.catalog
            ) {
              const ttsOptions = {
                ...(await localModelGovernance(database)),
                store: host.catalogServices.get()!.catalog,
                credentials: new ProviderCredentialResolver(await host.secrets.box()),
                principal: actor,
                assertCurrent: input.assertCurrent,
                // A protocol whose audio is downloaded from a URL it names uses
                // the host's own public-network channel.
                fetchMedia: host.speechFetch
              };
              const resolved = await resolveGatewayTts(ttsOptions, ttsModel);
              if (resolved) {
                const voice = {
                  modelId: resolved.binding.route.upstreamModelId,
                  voice: effectiveVoice
                };
                // The caption style is whatever the route's protocol declared.
                if (resolved.speechCues === 'word-timeline')
                  timelineVoice = {
                    ...voice,
                    synthesizeTimeline: gatewayTtsSynthesizeTimeline(ttsOptions, resolved.binding)
                  };
                else
                  gatewayTts = {
                    ...voice,
                    synthesize: gatewayTtsSynthesize(ttsOptions, resolved.binding)
                  };
              } else {
                // A selected model that no longer resolves must surface as an
                // actionable speech error, not a generic backend failure.
                throw Object.assign(new Error('app_host_speech_route_changed'), {
                  userGuidance:
                    '所选语音模型已不可用（可能被停用或凭据失效）。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域重新选择语音模型。'
                });
              }
            }
            if (provider === 'gateway-tts' && !ttsModel) {
              throw Object.assign(new Error('app_host_speech_unavailable'), {
                userGuidance:
                  '尚未选择语音合成模型。请到「能力 → 插件 → 知识订阅」页面的“视频配音”区域选择语音模型和音色。'
              });
            }
            return synthesizeApplicationSpeech(value, {
              configuration: {
                ...registration.configuration,
                speechProvider: provider ?? 'macos-speech',
                speechVoice: effectiveVoice || 'Tingting'
              },
              signal: input.signal,
              assertCurrent: input.assertCurrent,
              ...(gatewayTts ? { gatewayTts } : {}),
              ...(timelineVoice ? { timelineVoice } : {})
            });
          },
          projectSource: async (value) => {
            if (
              !host.kleinPlugins ||
              !input.bundleGuard ||
              input.executableId !== 'bundle.klein' ||
              !host.pluginProjectSource
            )
              throw new Error('app_host_project_source_unavailable');
            return host.pluginProjectSource(input, value);
          },
          validatePlugin: async (value) => {
            if (!host.kleinPlugins || !input.bundleGuard || input.executableId !== 'bundle.klein')
              throw new Error('app_host_package_authoring_unavailable');
            return host.kleinPlugins.validate(value);
          },
          installPlugin: async (value) => {
            if (
              host.appweavePlugins &&
              input.bundleGuard &&
              input.executableId === 'bundle.appweave'
            ) {
              const command = z
                .strictObject({
                  package: z.strictObject({ files: pluginFilesSchema }),
                  expectedArtifactDigest: z.string()
                })
                .parse(value);
              return host.appweavePlugins.installGenerated({
                ...command,
                actor: {
                  tenantId: owner.tenantId,
                  subjectKind: 'user',
                  subjectId: owner.userId
                },
                assertCurrent: input.assertCurrent
              });
            }
            if (
              !host.kleinPlugins ||
              !input.bundleGuard ||
              input.executableId !== 'bundle.klein' ||
              !host.pluginProjectSource
            )
              throw new Error('app_host_package_authoring_unavailable');
            const command = z
              .strictObject({
                package: z.strictObject({ files: pluginFilesSchema }),
                compiledPluginId: z.uuidv7(),
                projectId: z.string(),
                resourceId: z.string().optional(),
                expectedArtifactDigest: z.string()
              })
              .parse(value);
            if (command.compiledPluginId !== input.arguments.compiledPluginId)
              throw Error('klein_receipt_changed');
            if (command.resourceId !== input.arguments.resourceId)
              throw new Error('app_engine_resource_changed');
            await host.pluginProjectSource(input, { projectId: command.projectId });
            const install = (origin: string | null, check: () => Promise<void>) =>
              host.kleinPlugins!.installGenerated({
                ...command,
                producerId: input.installationId,
                origin,
                actor: {
                  tenantId: owner.tenantId,
                  subjectKind: 'user',
                  subjectId: owner.userId
                },
                assertCurrent: async () => {
                  await check();
                  await host.pluginProjectSource!(input, { projectId: command.projectId });
                }
              });
            if (!command.resourceId && input.arguments.bindCurrentWebsite !== true)
              return install(null, input.assertCurrent);
            if (!host.borrowPluginBrowser) throw Error('plugin_browser_unavailable');
            return host.borrowPluginBrowser(
              { ...input, useUniqueBrowser: true, readOnlyBrowser: true },
              async (page, check) => {
                const origin = new URL((page as { url(): string }).url());
                if (!['http:', 'https:'].includes(origin.protocol))
                  throw Error('plugin_browser_origin_invalid');
                return install(origin.origin, check);
              }
            );
          },
          guard,
          onOperation: (operation, phase, elapsedMs) =>
            host.log.info(
              { callId: input.invocation.callId, operation, phase, elapsedMs },
              'plugin host operation'
            ),
          progress: async ({ stage, message }) => {
            const invocation = input.invocation;
            const run = await runtime.context.personalLocalRuns?.store.getRun(invocation.runId);
            if (!run || !invocation.sessionId || run.sessionId !== invocation.sessionId)
              throw new Error('app_host_progress_scope_denied');
            const eventId = newEntityId();
            await sessions.store.appendEvents(actor, invocation.sessionId, [
              {
                eventId,
                type: 'plugin.progress',
                source: { kind: 'run', id: invocation.runId, eventId },
                actor: { type: 'service', id: 'plugin-host' },
                cause: { runId: invocation.runId, callId: invocation.callId },
                itemId: `plugin-progress:${invocation.runId}:${invocation.callId}`,
                audience: 'members',
                payload: {
                  runId: invocation.runId,
                  callId: invocation.callId,
                  pluginProgress: { ...pluginSource, stage },
                  stage,
                  text: message
                },
                occurredAt: new Date()
              }
            ]);
          },
          deliver: async ({
            title,
            text,
            artifactId,
            evidenceId,
            partial,
            mediaType,
            fileName,
            sizeBytes,
            posterId,
            attachments,
            document
          }) => {
            const invocation = input.invocation;
            const run = await runtime.context.personalLocalRuns?.store.getRun(invocation.runId);
            if (!run || !invocation.sessionId || run.sessionId !== invocation.sessionId)
              throw new Error('app_host_delivery_scope_denied');
            // Bind navigation to the plan sealed for this run, never to a title or model output.
            const subscriptionPlanId =
              pluginSource.packageKey === 'knowledge-subscription' &&
              pluginSource.operation === 'knowledge.brief' &&
              !partial &&
              document?.kind === 'brief'
                ? knowledgePlanOf(run.binding?.pluginComposition)?.id
                : undefined;
            const eventId = newEntityId();
            const now = new Date();
            await sessions.store.appendEvents(actor, invocation.sessionId, [
              {
                eventId,
                type: 'plugin.delivery',
                source: { kind: 'run', id: invocation.runId, eventId },
                actor: { type: 'service', id: 'plugin-host' },
                cause: { runId: invocation.runId, callId: invocation.callId },
                itemId: `plugin-delivery:${invocation.runId}:${invocation.callId}`,
                audience: 'members',
                payload: {
                  runId: invocation.runId,
                  callId: invocation.callId,
                  text,
                  title,
                  ...(document ? { document } : {}),
                  pluginDelivery: {
                    ...pluginSource,
                    ...(subscriptionPlanId ? { subscriptionPlanId } : {}),
                    name: registration.displayName ?? input.executableId,
                    artifactId,
                    evidenceId,
                    partial,
                    mediaType,
                    fileName,
                    sizeBytes,
                    ...(posterId ? { posterId } : {}),
                    ...(attachments ? { attachments } : {})
                  },
                  status: 'succeeded',
                  conversation: {
                    version: 1,
                    kind: 'document',
                    role: 'result',
                    status: 'succeeded',
                    title,
                    runId: invocation.runId,
                    startedAt: now.toISOString(),
                    endedAt: now.toISOString()
                  }
                },
                occurredAt: now
              }
            ]);
            // A delivered document names the conversation once its own title is known.
            const headline = partial ? '' : deliveredDocumentHeadline(document, text);
            const modelIdentifier = run.binding?.model?.identifier ?? invocation.modelIdentifier;
            if (headline && modelIdentifier && run.runRole !== 'child')
              host.sessionTitleGeneration?.afterDelivery(
                { tenantId: actor.tenantId },
                invocation.sessionId,
                {
                  runId: invocation.runId,
                  callId: invocation.callId,
                  inputSeq:
                    run.input.sessionContext?.answeringInputSeq ??
                    run.input.sessionContext?.sourceInputSeq ??
                    0,
                  principalUserId: actor.userId,
                  modelIdentifier,
                  pluginName: registration.displayName ?? input.executableId,
                  headline
                }
              );
          },
          onError: (operation, error) =>
            host.log.warn(
              {
                operation,
                code: pluginHostErrorCode(error),
                // Host-authored failure facts (endpoint, upstream model/voice,
                // transport reason, HTTP status); never credentials or narration.
                ...(pluginHostErrorLogFields(error) as Record<string, unknown>)
              },
              'plugin host port failed'
            ),
          model: async (request) => {
            const invocation = input.invocation;
            if (!invocation.modelIdentifier || !invocation.modelSemanticDigest)
              throw new Error('app_host_model_required');
            const governance = {
              ...(await localModelGovernance(database)),
              goalBudget: createGoalModelBudgetResolver({
                runs: {
                  getRun: async (id) => runtime.context.personalLocalRuns?.store.getRun(id) ?? null
                },
                admission: runtime.context.personalLocalSessions.admission,
                goals: runtime.context.personalLocalSessions.store
              })
            };
            if (isConnectedModel(invocation.modelIdentifier))
              return host.connectedModels.generateAuxiliary(
                actor,
                invocation.modelIdentifier,
                invocation.modelSemanticDigest,
                request,
                invocation,
                governance
              );
            const catalog = host.catalogServices.get()?.catalog;
            if (!catalog || !host.secrets) throw new Error('app_host_model_unavailable');
            const call = createGovernedAdHocModelCall({
              ...governance,
              store: catalog,
              policy: new PersonalLocalModelAccessPolicy(catalog, async (principal) => [principal]),
              credentials: new ProviderCredentialResolver(await host.secrets.box()),
              ...(host.delegationBilling.billing
                ? { wrap: host.delegationBilling.billing.wrap }
                : {})
            });
            return call({
              ...actor,
              modelIdentifier: invocation.modelIdentifier,
              ...(invocation.modelCatalogId ? { modelCatalogId: invocation.modelCatalogId } : {}),
              expectedModelFingerprint: invocation.modelSemanticDigest,
              ...(invocation.modelRouting
                ? { ingressProtocol: invocation.modelRouting.protocol }
                : {}),
              modelOrigin: invocation,
              generate: { ...request, stream: false }
            });
          },
          publish: async (artifact) => {
            if (!host.localPermissions) throw new Error('app_host_files_unavailable');
            const permissions = host.localPermissions;
            return host.ownerSettings.withApplicationPolicy(
              actor.userId,
              { ownerId: owner.ownerId, itemId: owner.ownerId },
              'files.import',
              () =>
                permissions.withApplicationPolicy(actor.userId, 'files.import', async () => {
                  await input.assertCurrent();
                  const result = await host.attachments.publish(actor, {
                    id: newEntityId(),
                    name: artifact.name,
                    mediaType: artifact.mime,
                    content: artifact.data
                  });
                  await input.assertCurrent();
                  return { id: result.artifactId!, mime: result.mediaType };
                })
            );
          }
        })
      );
    },
    withBrowser: async (input, task) => {
      if (!host.borrowPluginBrowser) throw new Error('app_engine_browser_unavailable');
      return host.borrowPluginBrowser(input, task);
    }
  });
}
