import type { BoundSkill, ExecutionPrincipal } from '@keeco/agent-runtime';
import {
  AgentInstallationHost,
  type NativeAgentHost
} from '../modules/agents/installation-host.js';
import type { ModelPublicationSource } from '../modules/model-routing/publication.js';
import type { AppStoreOwner } from '@keeco/contracts';
import type { SkillPublicationSource } from '../modules/skills/publication.js';
import {
  SkillInstallationHost,
  type NativeSkillHost
} from '../modules/skills/installation-host.js';
import {
  FeishuCalendarInstallationHost,
  type FeishuAppNativeHost
} from '../modules/feishu/calendar-installation-host.js';
import { NATIVE_SKILL_PRODUCER } from '@keeco/skills';
import type { ArtifactService } from '@keeco/artifacts';
import type { AgentPublicationSource } from '../modules/agents/publication.js';
import { FeishuCalendarSource } from '../modules/feishu/calendar-source.js';
import type { Pool } from 'pg';
import { postgresCommitFence, postgresEngine } from '@keeco/storage';
import {
  ExternalPublicationService,
  ExternalPublicationStore,
  openSqliteExternalPublicationStore,
  type ExternalContentScanner,
  type ExternalPublicationOptions,
  AppStoreError,
  AppStoreManagementService,
  sameOwner,
  SqlAppStoreCatalog,
  SqlAppStoreInstallations,
  openSqliteAppStoreCatalog,
  openSqliteAppStoreInstallations,
  type AppStoreCatalog,
  type AppStoreInstallations,
  type AppStoreManagementAdapters
} from '@keeco/plugin-platform/resources';
import type { PluginRegistration } from './mount.js';

export interface PluginResourceServices {
  readonly catalog: AppStoreCatalog;
  readonly installations: AppStoreInstallations;
  readonly management: AppStoreManagementService;
  attachInsights(insights: NonNullable<AppStoreManagementAdapters['insights']>): void;
  attachSecrets(secrets: NonNullable<AppStoreManagementAdapters['secrets']>): void;
  readonly feishuHost: FeishuCalendarInstallationHost | undefined;
  attachFeishuHost(host: FeishuAppNativeHost): FeishuCalendarInstallationHost;
  readonly feishuSource: FeishuCalendarSource;
  readonly externalStore: ExternalPublicationStore;
  readonly externalPublication: ExternalPublicationService | undefined;
  attachExternalPublication(
    artifacts: ArtifactService,
    scanner: ExternalContentScanner | undefined,
    options: ExternalPublicationOptions
  ): ExternalPublicationService;
  attachAgentSource(source: AgentPublicationSource): void;
  readonly agentHost: AgentInstallationHost | undefined;
  attachAgentHost(host: NativeAgentHost): AgentInstallationHost;
  resolveSkillInstallation(
    principal: ExecutionPrincipal,
    id: string,
    skillId?: string,
    installationRevisionId?: string
  ): Promise<BoundSkill>;
  assertSkillInstallation(principal: ExecutionPrincipal, pin: BoundSkill): Promise<void>;
  attachSkillSource(source: SkillPublicationSource): void;
  verifySkillDependency: SkillPublicationSource['verifyDependency'];
  verifyInstalledSkillDependency: SkillPublicationSource['verifyInstalledDependency'];
  readonly skillHost: SkillInstallationHost | undefined;
  attachSkillHost(host: NativeSkillHost): SkillInstallationHost;
  attachModelSource(source: ModelPublicationSource): void;
}
declare module '@keeco/cordis' {
  interface Context {
    pluginResources: PluginResourceServices;
  }
}

/** Borrow the root's database. Cordis owns the service scope, never the shared DB. */
export function pluginResourceRegistration(
  options: { pool: Pool; adapters?: AppStoreManagementAdapters } | { sqlite: true }
): PluginRegistration {
  return {
    name: '@keeco/plugin-platform/resources',
    plugin: {
      name: 'keeco-plugin-resources',
      ...('sqlite' in options ? { inject: ['sqliteDatabase'] } : {}),
      provide: ['pluginResources'],
      async apply(ctx) {
        const catalog =
          'sqlite' in options
            ? await openSqliteAppStoreCatalog(ctx.sqliteDatabase)
            : new SqlAppStoreCatalog(postgresEngine(options.pool));
        const installations =
          'sqlite' in options
            ? await openSqliteAppStoreInstallations(ctx.sqliteDatabase)
            : new SqlAppStoreInstallations(postgresEngine(options.pool), {
                fence: postgresCommitFence(options.pool)
              });
        const feishuSource = new FeishuCalendarSource(catalog);
        const externalStore =
          'sqlite' in options
            ? await openSqliteExternalPublicationStore(ctx.sqliteDatabase)
            : new ExternalPublicationStore(
                postgresEngine(options.pool),
                postgresCommitFence(options.pool)
              );
        let externalPublication: ExternalPublicationService | undefined;
        let skillHost: SkillInstallationHost | undefined;
        let agentHost: AgentInstallationHost | undefined;
        let feishuHost: FeishuCalendarInstallationHost | undefined;
        let disposed = false;
        let insights: AppStoreManagementAdapters['insights'] =
          'sqlite' in options ? undefined : options.adapters?.insights;
        let secrets: AppStoreManagementAdapters['secrets'] =
          'sqlite' in options ? undefined : options.adapters?.secrets;
        ctx.effect(() => async () => {
          disposed = true;
          await agentHost?.dispose();
          await skillHost?.dispose();
          await feishuHost?.dispose();
          skillSource?.dispose();
          modelSource?.dispose();
          await externalPublication?.dispose();
        });
        let agentSource: AgentPublicationSource | undefined;
        let skillSource: SkillPublicationSource | undefined;
        let modelSource: ModelPublicationSource | undefined;
        const developerSource = (identity: string) => {
          if (disposed) throw new AppStoreError('app_store_unavailable');
          if (identity === 'keeco.native-agent-builder') return agentSource;
          if (identity === 'keeco.native-skill-builder') return skillSource;
          if (identity === 'keeco.model-descriptor-authoring') return modelSource;
          throw new AppStoreError('app_store_admission_denied');
        };
        // Route by the original installation's published source, never by caller-supplied kind.
        const skillConsumer = async (principal: ExecutionPrincipal, id: string) => {
          if (disposed || !principal.localOwnerAuthentication)
            throw new AppStoreError('app_store_host_unavailable');
          const owner: AppStoreOwner = {
            kind: 'local-owner',
            id: principal.localOwnerAuthentication.ownerId
          };
          const installation = await installations.get(owner, id);
          const revision = installation?.effectiveRevisionId
            ? await installations.getRevision(owner, installation.effectiveRevisionId)
            : null;
          const plan = revision ? await installations.getPlan(owner, revision.planId) : null;
          const sourceOwner = plan && (await catalog.getSourceOwner(plan.itemId));
          const source =
            plan && sourceOwner
              ? await catalog.getSource(sourceOwner, plan.itemId, plan.versionId)
              : null;
          if (source?.sourceIdentity === 'keeco.native-agent-builder' && agentHost)
            return agentHost;
          if (
            (source?.sourceIdentity === NATIVE_SKILL_PRODUCER ||
              source?.sourceIdentity === 'external-upload-v1') &&
            skillHost
          )
            return skillHost;
          throw new AppStoreError('app_store_host_unavailable');
        };
        const management = new AppStoreManagementService(catalog, installations, {
          ...('sqlite' in options ? {} : (options.adapters ?? {})),
          secrets: {
            async authorize(owner, references, uses) {
              if (disposed || !secrets) throw new AppStoreError('app_store_unavailable');
              return secrets.authorize(owner, references, uses);
            }
          },
          insights: {
            async usage(installation, query) {
              if (disposed) throw new AppStoreError('app_store_unavailable');
              return insights
                ? insights.usage(installation, query)
                : { available: false, records: [], nextCursor: null };
            },
            async uninstallImpact(installation) {
              if (disposed) throw new AppStoreError('app_store_unavailable');
              return insights
                ? insights.uninstallImpact(installation)
                : {
                    installationId: installation.id,
                    controlRevision: installation.controlRevision,
                    available: false,
                    effects: null,
                    activeRunIds: [],
                    moreActiveRuns: false
                  };
            }
          },
          host: {
            onOperationQueued(operation) {
              if (disposed || operation.phase !== 'pending') return;
              for (const consumer of [skillHost, agentHost, feishuHost]) {
                if (
                  consumer &&
                  sameOwner(consumer.host.owner, operation.owner) &&
                  consumer.host.target.kind === operation.target?.kind &&
                  consumer.host.target.host === operation.target.host &&
                  consumer.host.target.hostId === operation.target.hostId
                )
                  consumer.wake();
              }
            },
            resolve: async (owner, host) =>
              [skillHost, agentHost, feishuHost]
                .filter((consumer) => !!consumer)
                .find(
                  (consumer) =>
                    consumer.host.owner.kind === owner.kind &&
                    consumer.host.owner.id === owner.id &&
                    consumer.host.target.host === host
                )?.host.target ??
              ('sqlite' in options
                ? null
                : ((await options.adapters?.host?.resolve(owner, host)) ?? null)),
            async sessionSelection(owner, installationId) {
              if (disposed) throw new AppStoreError('app_store_host_unavailable');
              const installation = await installations.get(owner, installationId);
              if (!installation) throw new AppStoreError('app_store_not_found');
              const revision = installation.effectiveRevisionId
                ? await installations.getRevision(owner, installation.effectiveRevisionId)
                : null;
              const plan = revision ? await installations.getPlan(owner, revision.planId) : null;
              const sourceOwner = plan && (await catalog.getSourceOwner(plan.itemId));
              const mapped =
                plan && sourceOwner
                  ? await catalog.getSource(sourceOwner, plan.itemId, plan.versionId)
                  : null;
              if (mapped?.sourceIdentity === 'keeco.native-agent-builder' && agentHost)
                return agentHost.resolveSelection(owner, installationId);
              if (
                !skillHost ||
                (mapped?.sourceIdentity !== NATIVE_SKILL_PRODUCER &&
                  mapped?.sourceIdentity !== 'external-upload-v1')
              )
                throw new AppStoreError('app_store_host_unavailable');
              return { skills: await skillHost.resolveSelections(owner, installationId) };
            },
            async inspectFeishuCalendars(owner, installationId) {
              if (disposed || !feishuHost) return false;
              await feishuHost.resolve(owner, installationId);
              return true;
            },
            async validatePlan(plan) {
              if (disposed) throw new AppStoreError('app_store_host_unavailable');
              const sourceOwner = await catalog.getSourceOwner(plan.itemId);
              const mapped =
                sourceOwner && (await catalog.getSource(sourceOwner, plan.itemId, plan.versionId));
              if (
                mapped?.sourceIdentity === 'keeco.native-descriptions' &&
                mapped.sourceKey === 'feishu'
              ) {
                if (!feishuHost) throw new AppStoreError('app_store_host_unavailable');
                await feishuHost.validatePlan(plan);
              }
            },
            async requireSupported(owner, input, target) {
              if (disposed) throw new AppStoreError('app_store_host_unavailable');
              const sourceOwner = await catalog.getSourceOwner(input.itemId);
              const mapped =
                sourceOwner &&
                (await catalog.getSource(sourceOwner, input.itemId, input.versionId));
              if (mapped?.sourceIdentity === 'keeco.native-agent-builder' && agentHost) {
                await agentHost.requireSupported(owner, input, target);
                return;
              }
              if (
                (mapped?.sourceIdentity === NATIVE_SKILL_PRODUCER ||
                  mapped?.sourceIdentity === 'external-upload-v1') &&
                skillHost
              ) {
                await skillHost.requireSupported(owner, input, target);
                return;
              }
              if (
                mapped?.sourceIdentity === 'keeco.native-descriptions' &&
                mapped.sourceKey === 'feishu' &&
                feishuHost
              ) {
                await feishuHost.requireSupported(owner, input, target);
                return;
              }
              if (!('sqlite' in options) && options.adapters?.host?.requireSupported)
                return options.adapters.host.requireSupported(owner, input, target);
              throw new AppStoreError('app_store_host_unavailable');
            }
          },
          source: {
            async isAgentPublicationRevoked(itemId, versionId) {
              if (disposed) throw new AppStoreError('app_store_unavailable');
              return (await agentSource?.isPublicationRevoked(itemId, versionId)) ?? false;
            },
            async revalidate(owner, graph) {
              if (disposed) throw new AppStoreError('app_store_unavailable');
              for (const node of graph) {
                const sourceOwner = await catalog.getSourceOwner(node.itemId);
                if (!sourceOwner) continue;
                const mapped = await catalog.getSource(sourceOwner, node.itemId, node.versionId);
                if (mapped?.sourceClass === 'developer-tool') {
                  const producer = developerSource(mapped.sourceIdentity);
                  if (!producer) throw new AppStoreError('app_store_unavailable');
                  await producer.revalidate(owner, [node]);
                } else if (mapped?.sourceClass === 'external') {
                  if (!externalPublication) throw new AppStoreError('app_store_unavailable');
                  await externalPublication.source.revalidate(owner, [node]);
                }
              }
            }
          }
        });
        // Publication sources share the existing catalog; runtime preparation remains a separate gate.
        const services: PluginResourceServices = {
          catalog,
          installations,
          management,
          attachInsights(adapter) {
            if (disposed || insights) throw new AppStoreError('app_store_unavailable');
            insights = adapter;
          },
          attachSecrets(adapter) {
            if (disposed || secrets) throw new AppStoreError('app_store_unavailable');
            secrets = adapter;
          },
          get feishuHost() {
            return feishuHost;
          },
          attachFeishuHost(host) {
            if (disposed || feishuHost) throw new AppStoreError('app_store_unavailable');
            feishuHost = new FeishuCalendarInstallationHost(catalog, installations, host);
            feishuHost.start();
            return feishuHost;
          },
          feishuSource,
          get skillHost() {
            return skillHost;
          },
          attachSkillHost(host) {
            if (disposed || skillHost || !skillSource)
              throw new AppStoreError('app_store_unavailable');
            skillHost = new SkillInstallationHost(catalog, installations, skillSource, host);
            skillHost.start();
            return skillHost;
          },
          externalStore,
          get externalPublication() {
            return externalPublication;
          },
          attachExternalPublication(artifacts, scanner, settings) {
            if (disposed || externalPublication) throw new AppStoreError('app_store_unavailable');
            externalPublication = new ExternalPublicationService(
              catalog,
              externalStore,
              artifacts,
              scanner,
              settings
            );
            externalPublication.start();
            return externalPublication;
          },
          attachModelSource(source) {
            if (disposed) throw new AppStoreError('app_store_unavailable');
            if (modelSource && modelSource !== source)
              throw new AppStoreError('app_store_source_drift');
            modelSource = source;
          },
          verifySkillDependency(...args) {
            if (disposed || !skillSource) throw new AppStoreError('app_store_unavailable');
            return skillSource.verifyDependency(...args);
          },
          verifyInstalledSkillDependency(...args) {
            if (disposed || !skillSource) throw new AppStoreError('app_store_unavailable');
            return skillSource.verifyInstalledDependency(...args);
          },
          attachSkillSource(source) {
            if (disposed) throw new AppStoreError('app_store_unavailable');
            if (skillSource && skillSource !== source)
              throw new AppStoreError('app_store_source_drift');
            skillSource = source;
          },
          get agentHost() {
            return agentHost;
          },
          attachAgentHost(host) {
            if (disposed || agentHost || !agentSource || !skillSource)
              throw new AppStoreError('app_store_unavailable');
            agentHost = new AgentInstallationHost(
              catalog,
              installations,
              agentSource,
              skillSource,
              host
            );
            agentHost.start();
            return agentHost;
          },
          async resolveSkillInstallation(principal, id, skillId, installationRevisionId) {
            const consumer = await skillConsumer(principal, id);
            return consumer instanceof AgentInstallationHost
              ? consumer.resolveSkillInstallation(principal, id, skillId, installationRevisionId)
              : consumer.resolveInstallation(principal, id, skillId, installationRevisionId);
          },
          async assertSkillInstallation(principal, pin) {
            if (!pin.storeInstallation) throw new AppStoreError('app_store_admission_denied');
            const consumer = await skillConsumer(principal, pin.storeInstallation.installationId);
            if (consumer instanceof AgentInstallationHost)
              await consumer.assertSkillInstallation(principal, pin);
            else await consumer.assertInstallation(principal, pin);
          },
          attachAgentSource(source) {
            if (disposed) throw new AppStoreError('app_store_unavailable');
            if (agentSource && agentSource !== source)
              throw new AppStoreError('app_store_source_drift');
            agentSource = source;
          }
        };
        ctx.provide('pluginResources', services);
      }
    }
  };
}
