import type { SkillUseRecorder } from '@keeco/agent-runtime';
import type { ArtifactService } from '@keeco/artifacts';
import type { AppConfig } from '@keeco/config';
import { SkillPublicationSource } from '@keeco/plugins/composition';
import { communitySkillSource } from '@keeco/plugins/linkee-community';
import {
  PgSkillHubStore,
  PgSkillPublicationStore,
  SkillHubAcquisitionService,
  SkillHubClient,
  SkillPublicationService,
  type HubSourceConfig,
  type SkillService
} from '@keeco/plugins/skills';
import { PgPolicyStore } from '@keeco/plugins/websearch';
import type { StandardPluginService } from '@keeco/plugin-platform';
import type { SecretsBox } from '@keeco/secrets';
import type { createPool } from '@keeco/storage';
import { DNSAddressResolver, SafeWebTransport } from '@keeco/websearch';
import type { FastifyInstance } from 'fastify';
import { platform as hostPlatform } from 'node:os';
import { installedMemoryGuide } from '../../memory-guide.js';
import { publicSkillSource } from '../../public-skill-network.js';
import type { StandardMcpSession } from '../../standard-mcp-session.js';
import type { StandardSkillOwner } from '../../standard-skill-owner.js';
import {
  createPgSkillHubCredentialReader,
  createPgSkillHubCredentialWriter
} from '../../storage/skill-hub-credentials-pg.js';
import { pgSkillStoreAuthority } from '../../skill-store-authority.js';
import type { InstalledCatalogOptions } from '../../installed-skill-catalog.js';
import type { PlatformRuntime } from '../../runtime.js';
import type { createSkillAuthorizer } from './request-identity.js';

type Pool = ReturnType<typeof createPool>;

type HostBundles = NonNullable<InstalledCatalogOptions['hostBundles']>;

export interface SkillsHubAssemblyDeps {
  readonly pool: Pool | null;
  readonly config: AppConfig;
  readonly app: FastifyInstance;
  readonly runtime: PlatformRuntime;
  readonly skills: SkillService | null;
  readonly artifacts: ArtifactService | null;
  readonly secretsBox: SecretsBox | null;
  readonly authorizeSkill: ReturnType<typeof createSkillAuthorizer>;
  readonly standardPlugins: StandardPluginService | null;
  readonly standardSkillOwner: StandardSkillOwner | null;
  readonly nativeBundles: HostBundles;
  readonly accountBundles: HostBundles;
  readonly feishuBundle: HostBundles[number];
  /** Late-bound: the standard MCP session is wired by the MCP session plane below. */
  readonly standardMcpSession: () => StandardMcpSession | null;
}

export interface SkillsHubAssembly {
  readonly skillPublications: SkillPublicationService | null;
  readonly skillStoreSource: SkillPublicationSource | null;
  readonly skillHubTarget: {
    operatingSystem: 'darwin' | 'win32' | 'linux';
    clientType: 'web';
  };
  readonly skillHubCredentialWriter: ReturnType<typeof createPgSkillHubCredentialWriter> | null;
  readonly skillHubFor: (
    tenantId: string
  ) => { client: SkillHubClient; acquisitions: SkillHubAcquisitionService } | null;
  readonly skillHubUseRecorder: SkillUseRecorder | null;
  readonly installedCatalogOptions: InstalledCatalogOptions;
}

/**
 * Skills domain (E01 round-4/6) publications + Skill Hub (community /
 * linkee.ac.cn, 2026-10-01 §7): the hub is a skill SOURCE adapter, never a
 * second registry. YAML carries only origins, timeouts and caps; per-tenant
 * API keys are sealed through the SecretsBox and resolve per request. Clients
 * are per-tenant because the API key (and therefore the cache) must never
 * cross tenants. Without a pool, artifacts, publications or configured
 * sources the hub surface answers "not configured" — it never pretends an
 * empty catalog is a live one.
 */
export function assembleSkillsHub(deps: SkillsHubAssemblyDeps): SkillsHubAssembly {
  const { pool, config, app, runtime, skills, artifacts, secretsBox } = deps;
  const { authorizeSkill, standardPlugins, standardSkillOwner } = deps;
  const dbSchema = config.database?.schema ?? 'keeco';
  const skillPublications =
    pool && skills ? new SkillPublicationService(skills, new PgSkillPublicationStore(pool)) : null;
  const skillStoreSource =
    pool && skills && skillPublications
      ? new SkillPublicationSource(
          runtime.context.pluginResources.catalog,
          skills,
          skillPublications,
          pgSkillStoreAuthority(pool, authorizeSkill)
        )
      : null;
  if (skillStoreSource) {
    runtime.context.pluginResources.attachSkillSource(skillStoreSource);
  }
  const skillHubStore = pool ? new PgSkillHubStore(pool) : null;
  const skillHubPlatform = hostPlatform();
  const skillHubTarget = {
    operatingSystem:
      skillHubPlatform === 'darwin' || skillHubPlatform === 'win32'
        ? skillHubPlatform
        : ('linux' as const),
    clientType: 'web' as const
  };
  const skillHubSources: HubSourceConfig[] = config.skillHub
    ? config.skillHub.sources.map((source) => ({
        key: source.key,
        origin: source.origin,
        ...(source.publishOrigin
          ? {
              publishOrigin:
                source.key === 'community'
                  ? communitySkillSource(source).publishOrigin
                  : source.publishOrigin
            }
          : {}),
        timeoutMs: source.timeoutMs,
        searchRows: source.searchRows,
        ...(source.searchCacheMs !== undefined ? { searchCacheMs: source.searchCacheMs } : {}),
        ...(source.detailCacheMs !== undefined ? { detailCacheMs: source.detailCacheMs } : {}),
        ...(source.maxPackageBytes !== undefined ? { maxPackageBytes: source.maxPackageBytes } : {})
      }))
    : [communitySkillSource(config.pluginCommunity)];
  const skillHubClientCache = new Map<
    string,
    { client: SkillHubClient; acquisitions: SkillHubAcquisitionService }
  >();
  const skillHubCredentialWriter =
    pool && secretsBox ? createPgSkillHubCredentialWriter(pool, secretsBox) : null;
  const publicSkillNetwork = new SafeWebTransport({
    proxyMode: config.websearch.proxyMode,
    proxyUrl: config.websearch.proxyUrl,
    noProxy: config.websearch.noProxy,
    resolver: new DNSAddressResolver(config.websearch.dnsServers)
  });
  app.addHook('onClose', () => publicSkillNetwork.close());
  const skillHubFor = (
    tenantId: string
  ): { client: SkillHubClient; acquisitions: SkillHubAcquisitionService } | null => {
    if (!pool || !skills || !artifacts || !skillPublications || !skillHubStore) return null;
    const cached = skillHubClientCache.get(tenantId);
    if (cached) return cached;
    const policies = new PgPolicyStore(pool, dbSchema, config.websearch.defaultProvider);
    const client = new SkillHubClient({
      publicSkills: publicSkillSource(
        publicSkillNetwork,
        async () => tenantId,
        async (id) => (await policies.read(id)).internetBlacklist
      ),
      sources: skillHubSources,
      credentials: createPgSkillHubCredentialReader(pool, secretsBox, tenantId)
    });
    const acquisitions = new SkillHubAcquisitionService(
      client,
      skills,
      artifacts,
      skillPublications,
      skillHubStore,
      { target: skillHubTarget }
    );
    const entry = { client, acquisitions };
    if (skillHubClientCache.size >= 64) {
      const oldest = skillHubClientCache.keys().next().value;
      if (oldest !== undefined) skillHubClientCache.delete(oldest);
    }
    skillHubClientCache.set(tenantId, entry);
    return entry;
  };

  const installedCatalogOptions: InstalledCatalogOptions = {
    service: skills,
    memoryGuide: (actor, service) =>
      installedMemoryGuide(deps.standardMcpSession(), actor, 'http-session', service),
    hostBundles: [...deps.nativeBundles, ...deps.accountBundles, deps.feishuBundle],
    acquisitionsFor: (tenantId) => skillHubFor(tenantId)?.acquisitions ?? null,
    resourceManagement: () => runtime.context.get('pluginResources')?.management,
    standard: standardPlugins,
    workspaceId: config.runtime.workspaceId,
    ...(standardSkillOwner
      ? {
          standardSkillPublication: (tenantId: string, acquisitionKey: string) =>
            standardSkillOwner.publicationOf(tenantId, acquisitionKey)
        }
      : {})
  };
  // §7.5 use-fact evidence sink for the execution authority: 'read'/'applied'
  // facts arrive only from real dispatch assembly (verified bytes served /
  // sealed pin accepted with a ledger run row). Hub ownership is tested per
  // fact — locally authored skills record nothing. Facts are best-effort
  // telemetry: a recorder failure is swallowed (the authority also guards)
  // and never fails a run.
  const skillHubUseRecorder: SkillUseRecorder | null = skillHubStore
    ? {
        record: async (fact) => {
          const hub = skillHubFor(fact.tenantId);
          if (!hub) return;
          const acquisition = await hub.acquisitions.acquisitionOfSkill(
            fact.tenantId,
            fact.skillId
          );
          if (!acquisition) return;
          await hub.acquisitions.recordUse({
            tenantId: fact.tenantId,
            principalUserId: fact.principal
              ? fact.principal.kind === 'user'
                ? fact.principal.id
                : `${fact.principal.kind}:${fact.principal.id}`
              : '',
            runId: fact.runId,
            skillId: fact.skillId,
            revisionId: fact.revisionId,
            entryContentDigest: fact.entryContentDigest,
            useKind: fact.useKind,
            dedupeKey: `hub:${fact.useKind}:${fact.runId ?? 'unbound'}:${fact.revisionId}`
          });
        }
      }
    : null;
  return {
    skillPublications,
    skillStoreSource,
    skillHubTarget,
    skillHubCredentialWriter,
    skillHubFor,
    skillHubUseRecorder,
    installedCatalogOptions
  };
}
