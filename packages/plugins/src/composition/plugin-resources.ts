import type { BoundSkill, ExecutionPrincipal } from '@keeco/agent-runtime';
import type { AppStoreOwner } from '@keeco/contracts';
import type { ArtifactService } from '@keeco/artifacts';
import factories, {
  type ResourceExtensions,
  type ResourceFactory,
  type ResourceProvider
} from './bindings/resource.provider.js';
import type { InstallationProvider } from '@keeco/plugin-platform/composition/portable';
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

interface ResourceServices {
  readonly catalog: AppStoreCatalog;
  readonly installations: AppStoreInstallations;
  readonly management: AppStoreManagementService;
  attachInsights(insights: NonNullable<AppStoreManagementAdapters['insights']>): void;
  attachSecrets(secrets: NonNullable<AppStoreManagementAdapters['secrets']>): void;
  readonly externalStore: ExternalPublicationStore;
  readonly externalPublication: ExternalPublicationService | undefined;
  attachExternalPublication(
    artifacts: ArtifactService,
    scanner: ExternalContentScanner | undefined,
    options: ExternalPublicationOptions
  ): ExternalPublicationService;
  resolveSkillInstallation(
    principal: ExecutionPrincipal,
    id: string,
    skillId?: string,
    installationRevisionId?: string
  ): Promise<BoundSkill>;
  assertSkillInstallation(principal: ExecutionPrincipal, pin: BoundSkill): Promise<void>;
}
export interface PluginResourceServices extends ResourceServices, Partial<ResourceExtensions> {}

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
        const externalStore =
          'sqlite' in options
            ? await openSqliteExternalPublicationStore(ctx.sqliteDatabase)
            : new ExternalPublicationStore(
                postgresEngine(options.pool),
                postgresCommitFence(options.pool)
              );
        let externalPublication: ExternalPublicationService | undefined;
        let disposed = false;
        const scope = { catalog, installations, disposed: () => disposed };
        const publishers = new Map<string, NonNullable<ResourceProvider['publication']>>();
        const extensions: ResourceProvider[] = [];
        const providers: InstallationProvider[] = [];
        const components = new Map([
          ...('sqlite' in options ? [] : (options.adapters?.nativeComponents ?? [])),
          ['http-service', {}] as const
        ]);
        for (const create of factories as readonly ResourceFactory[]) {
          const extension = create(scope, (identity) => publishers.get(identity)?.source);
          extensions.push(extension);
          const { installation, publication } = extension;
          if (installation) {
            if (installation.component) {
              const [key, component] = installation.component;
              if (components.has(key)) throw new AppStoreError('app_store_admission_denied');
              components.set(key, component);
            }
            providers.push(installation);
          }
          if (publication) {
            if (publishers.has(publication.identity))
              throw new AppStoreError('app_store_admission_denied');
            publishers.set(publication.identity, publication);
          }
        }
        const consumers = () =>
          providers.map((provider) => provider.current).filter((host) => !!host);
        let insights: AppStoreManagementAdapters['insights'] =
          'sqlite' in options ? undefined : options.adapters?.insights;
        let secrets: AppStoreManagementAdapters['secrets'] =
          'sqlite' in options ? undefined : options.adapters?.secrets;
        ctx.effect(() => async () => {
          disposed = true;
          const errors: unknown[] = [];
          const release = async (work: () => void | Promise<void> | undefined) => {
            try {
              await work();
            } catch (error) {
              errors.push(error);
            }
          };
          for (const provider of providers) await release(() => provider.current?.dispose());
          for (const publisher of publishers.values())
            await release(() => publisher.source?.dispose?.());
          await release(() => externalPublication?.dispose());
          if (errors.length) throw new AggregateError(errors, 'resource_provider_cleanup_failed');
        });
        const developerSource = (identity: string) => {
          if (disposed) throw new AppStoreError('app_store_unavailable');
          const publisher = publishers.get(identity);
          if (!publisher) throw new AppStoreError('app_store_admission_denied');
          return publisher.source;
        };
        // Use the original published identity, never a caller-supplied kind.
        const providerFor = async ({
          itemId,
          versionId
        }: {
          itemId: string;
          versionId: string;
        }) => {
          const owner = await catalog.getSourceOwner(itemId);
          const source = owner && (await catalog.getSource(owner, itemId, versionId));
          if (!source) return;
          const matches = providers.filter((provider) => provider.matches(source));
          if (matches.length > 1) throw new AppStoreError('app_store_admission_denied');
          return matches[0];
        };
        const installedProvider = async (owner: AppStoreOwner, id: string, selecting = false) => {
          if (disposed) throw new AppStoreError('app_store_host_unavailable');
          const installation = await installations.get(owner, id);
          if (!installation && selecting) throw new AppStoreError('app_store_not_found');
          const revision = installation?.effectiveRevisionId
            ? await installations.getRevision(owner, installation.effectiveRevisionId)
            : null;
          const plan = revision ? await installations.getPlan(owner, revision.planId) : null;
          return plan ? providerFor(plan) : undefined;
        };
        const sessionConsumer = async (owner: AppStoreOwner, id: string, selecting = false) => {
          const consumer = (await installedProvider(owner, id, selecting))?.consumer;
          if (!consumer) throw new AppStoreError('app_store_host_unavailable');
          return consumer;
        };
        const skillConsumer = (principal: ExecutionPrincipal, id: string) => {
          if (!principal.localOwnerAuthentication)
            throw new AppStoreError('app_store_host_unavailable');
          return sessionConsumer(
            { kind: 'local-owner', id: principal.localOwnerAuthentication.ownerId },
            id
          );
        };
        const management = new AppStoreManagementService(catalog, installations, {
          ...('sqlite' in options ? {} : (options.adapters ?? {})),
          nativeComponents: components,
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
              for (const consumer of consumers()) {
                if (
                  sameOwner(consumer.host.owner, operation.owner) &&
                  consumer.host.target.kind === operation.target?.kind &&
                  consumer.host.target.host === operation.target.host &&
                  consumer.host.target.hostId === operation.target.hostId
                )
                  consumer.wake();
              }
            },
            resolve: async (owner, host) =>
              consumers().find(
                (consumer) =>
                  consumer.host.owner.kind === owner.kind &&
                  consumer.host.owner.id === owner.id &&
                  consumer.host.target.host === host
              )?.host.target ??
              ('sqlite' in options
                ? null
                : ((await options.adapters?.host?.resolve(owner, host)) ?? null)),
            async sessionSelection(owner, installationId) {
              const consumer = await sessionConsumer(owner, installationId, true);
              return consumer.resolveSelection(owner, installationId);
            },
            async inspectActions(owner, installationId) {
              if (disposed || !consumers().some((host) => host.inspectActions)) return {};
              const provider = await installedProvider(owner, installationId);
              return provider?.current?.inspectActions?.(owner, installationId) ?? {};
            },
            async validatePlan(plan) {
              if (disposed) throw new AppStoreError('app_store_host_unavailable');
              await (await providerFor(plan))?.validatePlan?.(plan);
            },
            async requireSupported(owner, input, target) {
              if (disposed) throw new AppStoreError('app_store_host_unavailable');
              const consumer = (await providerFor(input))?.current;
              if (consumer) {
                await consumer.requireSupported(owner, input, target);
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
              for (const publisher of publishers.values())
                if (await publisher.isRevoked?.(itemId, versionId)) return true;
              return false;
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
        const services: ResourceServices = {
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
          async resolveSkillInstallation(principal, id, skillId, installationRevisionId) {
            const consumer = await skillConsumer(principal, id);
            return consumer.resolveSkillInstallation(
              principal,
              id,
              skillId,
              installationRevisionId
            );
          },
          async assertSkillInstallation(principal, pin) {
            if (!pin.storeInstallation) throw new AppStoreError('app_store_admission_denied');
            const consumer = await skillConsumer(principal, pin.storeInstallation.installationId);
            await consumer.assertSkillInstallation(principal, pin);
          }
        };
        // Host getters must observe late attachment and the original Cordis lifetime.
        for (const provider of extensions) {
          if (Object.keys(provider.services).some((key) => Object.hasOwn(services, key)))
            throw new AppStoreError('app_store_unavailable');
          Object.defineProperties(services, Object.getOwnPropertyDescriptors(provider.services));
        }
        ctx.provide('pluginResources', services as PluginResourceServices);
      }
    }
  };
}
