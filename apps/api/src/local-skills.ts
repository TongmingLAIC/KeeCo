import { publicSkillSource } from './public-skill-network.js';
import { installedSkillCatalog, type InstalledCatalogOptions } from './installed-skill-catalog.js';
import { communitySkillSource } from '@keeco/plugins/linkee-community';
import {
  SkillPublicationSource,
  type PluginResourceServices,
  type SkillInstallationHost
} from '@keeco/plugins/composition';
import { createAutomationSkillsPlugin } from '@keeco/automation/skills';
import type { Composition } from '@keeco/plugins';
import { createCodingPlugin } from '@keeco/plugins/coding';
import type { FastifyInstance } from 'fastify';
import type { SqliteDatabase } from '@keeco/storage';
import type { ArtifactService } from '@keeco/artifacts';
import type { StandardPluginService } from '@keeco/plugin-platform';
import {
  SkillService,
  type SkillExternalPackageAccess,
  openSqliteSkillStore,
  SqlSkillPublicationStore,
  SkillPublicationService
} from '@keeco/plugins/skills';
import {
  SkillHubClient,
  SkillHubAcquisitionService,
  SqlSkillHubStore,
  SqlHubContributionStore,
  type HubSourceConfig
} from '@keeco/plugins/skills';
import { currentHostPlatform } from '@keeco/connections';
import { artifactsSkillAccess, skillAuthorityOf } from '@keeco/execution-plane';
import type { ProductDomains } from './shared-domains.js';
import { StandardSkillOwner } from './standard-skill-owner.js';
import { openSqliteStandardSkillOwnerStore } from './standard-skill-owner-store.js';
import { mountLocalSkillDirectory } from './local-skill-directory.js';
import {
  applySkillHubContributionSchema,
  applySkillHubSchema,
  applySkillPublicationSchema
} from '@keeco/local-schema';
import { sqliteEngine } from '@keeco/storage/driver';

export async function createLocalSkillService(
  db: SqliteDatabase,
  artifacts: ArtifactService,
  externalPackages?: SkillExternalPackageAccess
) {
  return new SkillService(
    await openSqliteSkillStore(db),
    undefined,
    artifactsSkillAccess(artifacts),
    externalPackages
  );
}

/** Standard-plugin admission guards mount after the plugin and tool storage migrations. */
export async function createLocalSkillServices(
  db: SqliteDatabase,
  artifacts: ArtifactService,
  existingService?: SkillService,
  externalPackages?: SkillExternalPackageAccess
) {
  const service =
    existingService ?? (await createLocalSkillService(db, artifacts, externalPackages));
  await applySkillPublicationSchema(db);
  const publications = new SkillPublicationService(
    service,
    new SqlSkillPublicationStore(sqliteEngine(db))
  );
  const owner = new StandardSkillOwner(
    await openSqliteStandardSkillOwnerStore(db),
    artifacts,
    service,
    publications
  );
  return { service, publications, owner };
}

export async function openLocalSkills(options: {
  /** Where the host mounts the skill routes. */
  routes: ProductDomains['skills'];
  pluginResources?: PluginResourceServices;
  pluginResourcesCurrent?: () => PluginResourceServices | undefined;
  app: FastifyInstance;
  composition: Composition;
  db: SqliteDatabase;
  directory?: string;
  artifacts: ArtifactService;
  standard?: StandardPluginService;
  workspaceId: string;
  services?: Awaited<ReturnType<typeof createLocalSkillServices>>;
  hostBundles?: InstalledCatalogOptions['hostBundles'];
  memoryGuide?: InstalledCatalogOptions['memoryGuide'];
  builtinSkills?: InstalledCatalogOptions['builtinSkills'];
  skillOrigins?: InstalledCatalogOptions['skillOrigins'];
  publicSkillNetwork?: import('@keeco/websearch').SafeWebTransport;
  community?: import('./community-plugin-catalog.js').ResolveCommunity;
  hubSources?: HubSourceConfig[];
  prepareMeetingSkills(tenantId: string): Promise<void>;
  prepareOfficeSkills?(tenantId: string): Promise<void>;
  actor(): Promise<{ tenantId: string; userId: string; ownerId: string } | null>;
}) {
  let installedRuntime:
    Pick<SkillInstallationHost, 'resolveInstallation' | 'assertInstallation'> | undefined;
  const { service, publications, owner } =
    options.services ?? (await createLocalSkillServices(options.db, options.artifacts));
  const coding = await options.composition.mount({
    name: '@keeco/plugins/coding',
    plugin: createCodingPlugin(service)
  });
  const automation = await options.composition.mount({
    name: '@keeco/automation/skills',
    plugin: createAutomationSkillsPlugin(service)
  });
  let publication: Parameters<ProductDomains['skills']>[0]['publication'] = null;
  if (options.pluginResources) {
    const source = new SkillPublicationSource(
      options.pluginResources.catalog,
      service,
      publications,
      {
        async authorize(principal, skill) {
          const actor = await options.actor();
          return (
            principal.kind === 'local-owner' &&
            !!actor &&
            principal.ownerId === actor.ownerId &&
            principal.scope.userId === actor.userId &&
            principal.scope.tenantId === actor.tenantId &&
            skill.tenantId === actor.tenantId
          );
        },
        async owner(creation, skill) {
          const actor = await options.actor();
          return actor &&
            creation.creator.kind === 'local-owner' &&
            creation.creator.id === actor.ownerId &&
            creation.scope.tenantId === actor.tenantId &&
            creation.scope.userId === actor.userId &&
            skill.createdBy === actor.userId
            ? creation.creator
            : null;
        }
      }
    );
    options.pluginResources.attachSkillSource(source);
    publication = {
      skills: service,
      source,
      services: options.pluginResources,
      current: options.pluginResourcesCurrent ?? (() => options.pluginResources)
    };
  }
  const catalogOptions: InstalledCatalogOptions = {
    service,
    hostBundles: options.hostBundles,
    ...(options.memoryGuide ? { memoryGuide: options.memoryGuide } : {}),
    ...(options.builtinSkills ? { builtinSkills: options.builtinSkills } : {}),
    ...(options.skillOrigins ? { skillOrigins: options.skillOrigins } : {}),
    acquisitionsFor: () => hub,
    resourceManagement: () =>
      (options.pluginResourcesCurrent ? options.pluginResourcesCurrent() : options.pluginResources)
        ?.management,
    standardSkillPublication: (tenantId, key) => owner.publicationOf(tenantId, key),
    ...(options.standard ? { standard: options.standard } : {}),
    workspaceId: options.workspaceId
  };
  // Builtin instruction skills only change through skill-store writes, and every
  // such write advances skill_owner_state.revision. Reuse a completed catalog
  // pass while the revision is unchanged instead of re-reading each catalog.
  const preparedRevisions = new Map<string, number>();
  const preparingCatalog = new Map<string, Promise<void>>();
  const skillStoreRevision = async (tenantId: string): Promise<number | null> => {
    const row = (
      await options.db.query('SELECT revision FROM skill_owner_state WHERE tenant_id=?', [tenantId])
    ).rows[0];
    return row ? Number(row['revision']) : null;
  };
  const ensureCatalog = async (tenantId: string, active: ReadonlySet<string>) => {
    await coding.ctx.codingSkills.ensure(tenantId);
    await automation.ctx.automationSkills.ensure(tenantId);
    if (active.has('@keeco/plugins/meeting')) await options.prepareMeetingSkills(tenantId);
    if (active.has('@keeco/plugins/documents')) await options.prepareOfficeSkills?.(tenantId);
  };
  const prepareCatalog = async (tenantId: string, active: ReadonlySet<string>) => {
    const key = JSON.stringify([tenantId, ...[...active].sort()]);
    const inFlight = preparingCatalog.get(key);
    if (inFlight) return inFlight;
    const initial = await skillStoreRevision(tenantId);
    if (initial !== null && preparedRevisions.get(key) === initial) return;
    const existing = preparingCatalog.get(key);
    if (existing) return existing;
    const pending = (async () => {
      for (let pass = 0; pass < 2; pass += 1) {
        const before = await skillStoreRevision(tenantId);
        if (before !== null && preparedRevisions.get(key) === before) return;
        await ensureCatalog(tenantId, active);
        const after = await skillStoreRevision(tenantId);
        if (after === null) return;
        if (before !== null && after === before) {
          preparedRevisions.set(key, after);
          return;
        }
      }
    })();
    preparingCatalog.set(key, pending);
    try {
      await pending;
    } finally {
      if (preparingCatalog.get(key) === pending) preparingCatalog.delete(key);
    }
  };
  const localFiles = options.directory
    ? await mountLocalSkillDirectory({
        app: options.app,
        db: options.db,
        root: options.directory,
        service,
        artifacts: options.artifacts,
        owner: options.actor
      })
    : undefined;
  const hubClient = new SkillHubClient({
    publicSkills:
      options.publicSkillNetwork &&
      publicSkillSource(options.publicSkillNetwork, async () => {
        const actor = await options.actor();
        if (!actor) throw new Error('local_owner_required');
        return actor.tenantId;
      }),
    sources: options.hubSources ?? [communitySkillSource()],
    credentials: { resolveApiKey: async () => null }
  });
  const target = { operatingSystem: currentHostPlatform(), clientType: 'desktop' as const };
  await applySkillHubSchema(options.db);
  await applySkillHubContributionSchema(options.db);
  const hub = new SkillHubAcquisitionService(
    hubClient,
    service,
    options.artifacts,
    publications,
    new SqlSkillHubStore(sqliteEngine(options.db)),
    { target }
  );
  options.routes({
    authorize: async (actor) => {
      const current = await options.actor();
      return current?.tenantId === actor.tenantId && current.userId === actor.userId;
    },
    publication,
    catalog: {
      ...catalogOptions,
      artifacts: options.artifacts,
      prepareCatalog,
      publications,
      ...(localFiles ? { localFiles } : {}),
      enterpriseSource: async () => false
    },
    hub: {
      ...(options.community ? { community: options.community } : {}),
      target,
      contributions: {
        skills: service,
        artifacts: artifactsSkillAccess(options.artifacts),
        store: new SqlHubContributionStore(sqliteEngine(options.db))
      },
      clientFor: () => hubClient,
      acquisitionsFor: () => hub,
      credentialWriter: null
    }
  });
  return {
    service,
    publications,
    hub,
    hubClient,
    target,
    async listInstalled(actor: import('./app-core.js').LocalActor, metadataOnly = false) {
      return installedSkillCatalog(
        { ...catalogOptions, metadataOnly },
        actor,
        { owner: { kind: 'local-owner', id: actor.ownerId } },
        true
      );
    },
    attachInstalledRuntime(host: NonNullable<typeof installedRuntime>) {
      if (installedRuntime) throw new Error('skill_runtime_already_attached');
      installedRuntime = host;
    },
    authority: skillAuthorityOf(
      service,
      {
        async resolveInstallation(principal, id, skillId) {
          const host = installedRuntime;
          if (!host) throw new Error('skill_application_host_unavailable');
          return host.resolveInstallation(principal, id, skillId);
        },
        async assertInstallation(principal, pin) {
          const host = installedRuntime;
          if (!host) throw new Error('skill_application_host_unavailable');
          await host.assertInstallation(principal, pin);
        }
      },
      options.standard
    )
  };
}
