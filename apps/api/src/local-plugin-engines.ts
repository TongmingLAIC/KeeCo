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
import type { PersonalProducerHost } from '@keeco/plugins/composition/bindings/personal.producer';
import type { SecretsAccess } from '@keeco/secrets';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { SafeWebTransport } from '@keeco/websearch';
import type { FastifyBaseLogger } from 'fastify';
import { join } from 'node:path';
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
  readonly producers: ReadonlyMap<string, PersonalProducerHost>;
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
      const producer = host.producers.get(input.executableId);
      const pluginSource = {
        packageKey: input.executableId.slice('bundle.'.length),
        installationId: input.installationId,
        operation: input.toolName
      };
      const artifacts = producer?.artifactContext?.({
        installationId: input.installationId,
        verifyLegacyDelivery: async (runId, callId) => {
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
            !producer?.legacyDelivery ||
            pin.operations[0] !== producer.legacyDelivery.operation
          )
            return false;
          const archive = await database.query(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'applications'"
          );
          return (
            !!archive.rows.length &&
            !!(
              await database.query(
                "SELECT 1 FROM applications WHERE owner_kind='local-owner' AND owner_id=? AND app_key=? AND id=?",
                [
                  owner.ownerId,
                  producer.legacyDelivery.applicationKey,
                  pin.applicationDisplay.appId
                ]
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
          ...(producer?.settings && producer.settingsOperations
            ? {
                settings: {
                  executableId: input.executableId,
                  operations: producer.settingsOperations,
                  invoke: (operation: string) => producer.settings!(owner, input, operation)
                }
              }
            : {}),
          ...(artifacts
            ? {
                artifactContext: () => artifacts.context(),
                readArtifact: (id: string) => artifacts.read(id)
              }
            : {}),
          videoAvailability: async () => {
            if (!producer?.videoPaths) throw new Error('app_host_capability_unavailable');
            if (!(await producer.videoPaths())) return { available: false };
            const narration = await producer.narration?.(owner, registration.configuration);
            return narration && 'code' in narration
              ? { available: false, ...narration }
              : { available: true };
          },
          videoRender: async (value) => {
            // Read the live settings, never the registration snapshot:
            // the plugin page owns these paths and applies edits at once.
            if (!producer?.videoPaths) throw new Error('app_host_capability_unavailable');
            const paths = await producer.videoPaths();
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
            const narration = await producer?.narration?.(owner, registration.configuration);
            if (narration && 'code' in narration)
              throw Object.assign(new Error(narration.code), { userGuidance: narration.message });
            const provider = narration?.provider ?? registration.configuration['speechProvider'];
            const voice = narration?.voice ?? registration.configuration['speechVoice'] ?? '';
            const ttsModel =
              provider === 'gateway-tts'
                ? (narration?.modelId ?? registration.configuration['speechTtsModel'])
                : undefined;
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
                    producer?.speechGuidance?.routeChanged ?? '所选语音模型已不可用，请重新选择。'
                });
              }
            }
            if (provider === 'gateway-tts' && !ttsModel) {
              throw Object.assign(new Error('app_host_speech_unavailable'), {
                userGuidance: producer?.speechGuidance?.modelRequired ?? '请选择语音模型和音色。'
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
            if (!producer?.projectSource || !host.pluginProjectSource)
              throw new Error('app_host_project_source_unavailable');
            return host.pluginProjectSource(input, value);
          },
          validatePlugin: async (value) => {
            if (!producer?.validate) throw new Error('app_host_package_authoring_unavailable');
            return producer.validate(value);
          },
          installPlugin: async (value) => {
            if (!producer?.install) throw new Error('app_host_package_authoring_unavailable');
            return producer.install(value, {
              input,
              owner,
              ...(producer.projectSource && host.pluginProjectSource
                ? { source: (value) => host.pluginProjectSource!(input, value) }
                : {}),
              withOrigin: async (install) => {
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
              }
            });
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
              !partial && document?.kind === 'brief'
                ? producer?.deliveryPlan?.(pluginSource.operation, run.binding?.pluginComposition)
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
