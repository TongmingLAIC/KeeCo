import type { SkillUseRecorder } from '@keeco/agent-runtime';
import type { ArtifactService } from '@keeco/artifacts';
import type { AppConfig } from '@keeco/config';
import { currentHostPlatform } from '@keeco/connections';
import skillFactories, { type WebSkills } from '@keeco/plugins/composition/bindings/web.skills';
import hubProviders, {
  type WebSkillHub,
  type SkillHubTarget
} from '@keeco/plugins/composition/bindings/web.skill-hub';
import publicationProviders, {
  type WebSkillPublication
} from '@keeco/plugins/composition/bindings/web.skill-publication';
import sourceProviders, {
  type WebSkillSourceProvider
} from '@keeco/plugins/composition/bindings/web.skill-source';
import networkProviders, {
  type PublicNetworkProvider
} from '@keeco/plugins/composition/bindings/web.public-network';
import type { SkillHubRouteOptions } from '../../skill-hub.js';
import type { SkillRouteOptions } from '../../skill.js';
import type { registerSkillStorePublication } from '../../skill-store-publication.js';
import type { StandardPluginService } from '@keeco/plugin-platform';
import type { SecretsBox } from '@keeco/secrets';
import { postgresEngine, postgresIsolatedEngine, type createPool } from '@keeco/storage';
import type { FastifyInstance } from 'fastify';
import { fetchPublicSkill } from '../../public-skill-fetch.js';
import type { StandardMcpSession } from '../../standard-mcp-session.js';
import type { StandardSkillOwner } from '../../standard-skill-owner.js';
import {
  createSkillHubCredentialReader,
  createSkillHubCredentialWriter
} from '../../storage/skill-hub-credentials.js';
import { pgSkillStoreAuthority } from '../../skill-store-authority.js';
import type { InstalledCatalogOptions } from '../../installed-skill-catalog.js';
import type { PlatformRuntime } from '../../runtime.js';
import type { createSkillAuthorizer } from './request-identity.js';

type Pool = ReturnType<typeof createPool>;
type Skills = NonNullable<InstalledCatalogOptions['service']>;
type Publications = NonNullable<SkillRouteOptions['publications']>;
type Source = Parameters<typeof registerSkillStorePublication>[2];
type Client = NonNullable<ReturnType<SkillHubRouteOptions['clientFor']>>;
type Acquisitions = NonNullable<ReturnType<SkillHubRouteOptions['acquisitionsFor']>>;
type Store = NonNullable<SkillHubRouteOptions['contributions']>['store'];
type SkillArtifacts = NonNullable<SkillHubRouteOptions['contributions']>['artifacts'];
type TenantHub = { client: Client; acquisitions: Acquisitions };

function exclusive<T>(providers: readonly T[], slot: string): T | undefined {
  if (providers.length > 1) throw new Error('Ambiguous provider for ' + slot);
  return providers[0];
}

export function openWebSkills(pool: Pool, artifacts: SkillArtifacts | undefined): Skills | null {
  const createSkills = exclusive<WebSkills<Skills, SkillArtifacts>>(skillFactories, 'web.skills');
  return createSkills ? createSkills(postgresEngine(pool, { detached: true }), artifacts) : null;
}

type HostBundles = NonNullable<InstalledCatalogOptions['hostBundles']>;

export interface SkillsHubAssemblyDeps {
  readonly pool: Pool | null;
  readonly config: AppConfig;
  readonly app: FastifyInstance;
  readonly runtime: PlatformRuntime;
  readonly skills: InstalledCatalogOptions['service'];
  readonly artifacts: ArtifactService | null;
  readonly secretsBox: SecretsBox | null;
  readonly authorizeSkill: ReturnType<typeof createSkillAuthorizer>;
  readonly standardPlugins: StandardPluginService | null;
  readonly standardSkillOwner: StandardSkillOwner | null;
  readonly webBundles: HostBundles;
  /** Late-bound: the standard MCP session is wired by the MCP session plane below. */
  readonly standardMcpSession: () => StandardMcpSession | null;
  readonly builtinSkills?: InstalledCatalogOptions['builtinSkills'];
}

export interface SkillsHubAssembly {
  readonly skillPublications: Publications | null;
  readonly skillStoreSource: Source | null;
  readonly skillHubTarget: SkillHubTarget;
  readonly skillHubCredentialWriter: SkillHubRouteOptions['credentialWriter'];
  readonly skillHubContributionStore: Store | null;
  readonly skillHubLinkedPublisher: boolean;
  readonly skillHubFor: (tenantId: string) => TenantHub | null;
  readonly skillHubUseRecorder: SkillUseRecorder | null;
  readonly installedCatalogOptions: InstalledCatalogOptions;
}

export function assembleSkillsHub(deps: SkillsHubAssemblyDeps): SkillsHubAssembly {
  const {
    pool,
    config,
    app,
    runtime,
    skills,
    artifacts,
    secretsBox,
    authorizeSkill,
    standardPlugins,
    standardSkillOwner
  } = deps;
  const provider = exclusive<WebSkillHub<Skills, Publications, Client, Acquisitions, Store>>(
    hubProviders,
    'web.skill-hub'
  );
  const publish = exclusive<WebSkillPublication<Skills, Publications, Source>>(
    publicationProviders,
    'web.skill-publication'
  );
  const network = exclusive<PublicNetworkProvider>(networkProviders, 'web.public-network');
  const engine = pool && skills && provider ? postgresEngine(pool, { detached: true }) : null;
  const skillPublications =
    provider && engine && skills ? provider.publications(skills, engine) : null;
  const resources = skillPublications && publish ? runtime.context.pluginResources : undefined;
  const skillStoreSource =
    pool && skills && skillPublications && publish && resources?.attachSkillSource
      ? publish(
          resources.catalog,
          skills,
          skillPublications,
          pgSkillStoreAuthority(pool, authorizeSkill)
        )
      : null;
  if (skillStoreSource) resources?.attachSkillSource?.(skillStoreSource);

  const skillHubTarget: SkillHubTarget = {
    operatingSystem: currentHostPlatform(),
    clientType: 'web'
  };
  const adapters: readonly WebSkillSourceProvider[] = sourceProviders;
  const sources = adapters.flatMap((provide) =>
    provide({ skillHub: config.skillHub, pluginCommunity: config.pluginCommunity })
  );
  const order = new Map(config.skillHub?.sources.map(({ key }, index) => [key, index]));
  sources.sort((a, b) => (order.get(a.key) ?? order.size) - (order.get(b.key) ?? order.size));
  const configured = new Set(sources.map((source) => source.key));
  if (configured.size !== sources.length) throw new Error('ambiguous_skill_hub_source');
  const { proxyMode, proxyUrl, noProxy, dnsServers } = config.websearch;
  const publicNetwork = provider && network?.open({ proxyMode, proxyUrl, noProxy, dnsServers });
  if (publicNetwork) app.addHook('onClose', () => publicNetwork.close());
  const hub =
    provider &&
    engine &&
    pool &&
    skills &&
    artifacts &&
    skillPublications &&
    (sources.length || publicNetwork)
      ? provider.open({
          engine,
          isolatedEngine: postgresIsolatedEngine(pool),
          skills,
          artifacts,
          publications: skillPublications,
          target: skillHubTarget,
          sources: sources.map(({ linkedPublisher: _linked, ...source }) => source)
        })
      : null;
  const writer =
    hub && engine && secretsBox && sources.length
      ? createSkillHubCredentialWriter(engine, secretsBox)
      : null;
  const skillHubCredentialWriter =
    writer && provider
      ? {
          ...writer,
          async save(tenantId: string, sourceKey: string, apiKey: string) {
            if (!configured.has(sourceKey))
              throw provider.error('hub_source_not_configured', 'No hub source is configured.');
            await writer.save(tenantId, sourceKey, apiKey);
          }
        }
      : null;

  // An API key and the cached results obtained with it are scoped to one tenant.
  const clients = new Map<string, TenantHub>();
  const skillHubFor = (tenantId: string): TenantHub | null => {
    if (!engine || !provider || !hub) return null;
    const cached = clients.get(tenantId);
    if (cached) return cached;
    const credentials = createSkillHubCredentialReader(engine, secretsBox, tenantId, (message) =>
      provider.error('hub_credential_unavailable', message)
    );
    const entry = hub.tenant({
      credentials: {
        async resolveApiKey(key) {
          if (!configured.has(key))
            throw provider.error('hub_source_not_configured', 'No hub source is configured.');
          return credentials.resolveApiKey(key);
        }
      },
      ...(network && publicNetwork
        ? {
            readPublic: (url: URL, limit: number) =>
              fetchPublicSkill(
                publicNetwork,
                network.classify,
                provider.error,
                tenantId,
                url,
                limit
              )
          }
        : {})
    });
    if (clients.size >= 64) {
      const oldest = clients.keys().next().value;
      if (oldest !== undefined) clients.delete(oldest);
    }
    clients.set(tenantId, entry);
    return entry;
  };

  const installedCatalogOptions: InstalledCatalogOptions = {
    service: skills,
    ...(deps.builtinSkills ? { builtinSkills: deps.builtinSkills } : {}),
    guideHost: { session: () => deps.standardMcpSession(), source: 'http-session' },
    hostBundles: deps.webBundles,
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
  const skillHubUseRecorder: SkillUseRecorder | null = hub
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
    skillHubContributionStore: sources.length ? (hub?.contributions ?? null) : null,
    skillHubLinkedPublisher: !!hub && sources.some((source) => source.linkedPublisher),
    skillHubFor,
    skillHubUseRecorder,
    installedCatalogOptions
  };
}
