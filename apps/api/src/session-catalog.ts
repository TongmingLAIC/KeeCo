import { sessionPluginSelectionPolicy } from '@keeco/plugins/composition';
import {
  catalogDelegateDigest,
  modelDispatchDigest,
  type ExecutionBinding
} from '@keeco/agent-runtime';
import {
  installedSkillId,
  isWithdrawnBuiltinPackage,
  localizedAssetField,
  rankSessionCatalog,
  sessionPluginSelectionKey,
  type CatalogAssetKind,
  type ExternalAgentAvailability,
  type SessionCatalogItem,
  type SessionCatalogQuery,
  type SessionCatalogResult,
  type SessionPluginSelection
} from '@keeco/contracts';
import type { CatalogSkillPin, InstalledSkillCatalog } from '@keeco/contracts';
import type { AgentPinAuthority, AgentSubmissionReference } from '@keeco/agent-runtime';
import { AgentPlatformError } from '@keeco/plugins/agents';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import type {
  AgentAuthoringService,
  AgentLifecycleService,
  AgentReleaseRecord
} from '@keeco/plugins/agents';
import type { LinkeeCommunity } from '@keeco/plugins/linkee-community';
import type { CordisCatalogReader } from './cordis-plugin-views.js';
import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import { executableAgentConfigs, type AgentReleaseAccess } from './agent-center.js';

export type SessionCatalogActor = {
  tenantId: string;
  userId: string;
  authentication?: ExecutionPrincipal['accountAuthentication'];
};
type Actor = SessionCatalogActor;
export function catalogActor(principal: ExecutionPrincipal): Actor {
  return {
    tenantId: principal.tenantId,
    userId: principal.subject.id,
    authentication: principal.accountAuthentication
  };
}
type Search = (actor: Actor, query: SessionCatalogQuery) => Promise<SessionCatalogResult>;
export type SessionCatalogStore = NonNullable<CatalogSources['store']>;
type CatalogSources = {
  allowed(actor: Actor): Promise<boolean>;
  plugins: CordisCatalogReader;
  skills(actor: Actor): Promise<InstalledSkillCatalog>;
  agents(): {
    authoring: AgentAuthoringService;
    lifecycle: AgentLifecycleService;
    grantedReleases?: AgentReleaseAccess;
  } | null;
  externalAgents?(actor: Actor): Promise<readonly ExternalAgentAvailability[]>;
  store?(actor: Actor): Promise<{
    service: import('@keeco/plugin-platform/resources').AppStoreManagementService;
    owner: import('@keeco/contracts').AppStoreOwner;
  } | null>;
  community(actor: Actor): Promise<Pick<LinkeeCommunity, 'search'> | null>;
};

const directories = { plugin: 'plugins', skill: 'skills', mcp: 'mcp', agent: 'agents' } as const;
const kinds = Object.keys(directories) as CatalogAssetKind[];

function readyDocument(document: CordisPluginDocument) {
  return (
    document.context.installation === 'installed' &&
    document.context.health === 'available' &&
    document.context.admission === 'session_available' &&
    document.context.configuration !== 'required' &&
    !!document.sessionExecution?.selection.operations.length
  );
}

export function readySessionSelections(
  documents: readonly CordisPluginDocument[],
  nativeTools: readonly string[] = []
): SessionPluginSelection[] {
  const families = new Map<string, Map<string, SessionPluginSelection>>();
  for (const document of documents) {
    const selection = document.sessionExecution?.selection;
    const policy = sessionPluginSelectionPolicy(document.product.packageKey);
    if (
      policy?.requiresExplicitSelection ||
      isWithdrawnBuiltinPackage(document.product.packageKey) ||
      !readyDocument(document) ||
      !selection ||
      document.sessionExecution?.browserStartUrl ||
      document.sessionModule?.capabilities.every((id) => nativeTools.includes(id))
    )
      continue;
    const familyKey =
      policy?.family ??
      JSON.stringify([document.product.sourceNamespace, document.product.packageKey]);
    const family = families.get(familyKey) ?? new Map<string, SessionPluginSelection>();
    family.set(sessionPluginSelectionKey(selection), selection);
    families.set(familyKey, family);
  }
  // A shared product key may be installed for multiple accounts or scopes.
  // Leave that choice with the user instead of guessing an installation.
  return [...families.values()].flatMap((family) =>
    family.size === 1 ? [...family.values()] : []
  );
}

export type CatalogDelegate = { name?: string; description?: string } & (
  | { kind: 'skill'; id: string; skills: CatalogSkillPin[] }
  | { kind: 'agent'; id: string; agent: AgentSubmissionReference }
);

type ReadDelegates = (
  principal: ExecutionPrincipal,
  wanted?: import('@keeco/contracts').SessionCatalogTarget,
  model?: ExecutionBinding['model']
) => Promise<CatalogDelegate[]>;

export function registeredSessionDelegates(
  registry: import('@keeco/plugins/agents').SessionAgentProviders,
  skills: CatalogSources['skills'],
  agents: CatalogSources['agents'],
  published: {
    store: SessionCatalogStore;
    pins: () => Pick<AgentPinAuthority, 'resolveInstalledRelease'> | null | undefined;
  }
): ReadDelegates {
  registry.registerProvider('installed', async (principal, wanted, model) => {
    const actor = catalogActor(principal);
    const parts: Promise<Extract<CatalogDelegate, { kind: 'agent' }>[]>[] = [];
    const acceptsRelease = (
      release: Awaited<ReturnType<AgentPinAuthority['resolveInstalledRelease']>>
    ) => {
      const models = release.configuration?.models ?? [];
      return (
        !release.graph &&
        (!model ||
          !models.length ||
          (models.length === 1 &&
            modelDispatchDigest(model) ===
              modelDispatchDigest({ ...models[0]!, identifier: models[0]!.modelId })))
      );
    };
    const owner = agents();
    if (owner && (!wanted || wanted.kind === 'agent'))
      parts.push(
        (async () => {
          const releases: AgentReleaseRecord[] = [];
          const rows = await owner.lifecycle.listInstallations(actor.tenantId),
            result: Extract<CatalogDelegate, { kind: 'agent' }>[] = [];
          for (const row of rows) {
            if (row.status !== 'installed' || (wanted && row.agentId !== wanted.id)) continue;
            try {
              const live = await owner.lifecycle.resolveInstalledConfig({
                tenantId: actor.tenantId,
                agentId: row.agentId,
                personalUseBy: actor.userId
              });
              if (model && live.revision.candidateId) {
                const pins = published.pins();
                if (
                  !pins ||
                  !acceptsRelease(
                    await pins.resolveInstalledRelease({
                      tenantId: actor.tenantId,
                      agentId: row.agentId,
                      installationId: live.installation.id,
                      principal
                    })
                  )
                )
                  continue;
              }
              releases.push(live.release);
              result.push({
                kind: 'agent',
                id: row.agentId,
                name: localizedAssetField(live.canonicalSpec.metadata, 'name'),
                description: localizedAssetField(live.canonicalSpec.metadata, 'description'),
                agent: {
                  agentId: row.agentId,
                  installationId: live.installation.id,
                  expected: {
                    installationVersion: live.installation.version,
                    releaseId: live.release.id,
                    revisionId: live.revision.id,
                    revisionDigest: live.revision.revisionDigest
                  }
                }
              });
            } catch (error) {
              if (!(error instanceof AgentPlatformError)) throw error;
            }
          }
          if (!owner.grantedReleases || !releases.length) return result;
          const visible = await owner.grantedReleases(actor, releases);
          return result.filter((_, index) => visible.has(releases[index]!.id));
        })()
      );
    if (published && (!wanted || wanted.kind === 'agent'))
      parts.push(
        (async () => {
          const authority = published.pins();
          const store = await published.store(actor);
          if (!authority || !store) return [];
          const rows = await store.service.listInstallations(store.owner, 'agent');
          const results = await Promise.allSettled(
            rows
              .filter(
                (row) =>
                  (!wanted || wanted.id === row.id) &&
                  row.admissionOpen &&
                  row.desiredState === 'enabled' &&
                  row.realizationState === 'ready'
              )
              .map(async (row): Promise<Extract<CatalogDelegate, { kind: 'agent' }> | null> => {
                const selection = await store.service.sessionSelection(
                  store.owner,
                  row.id,
                  8,
                  true
                );
                const revisionId = selection.agentInstallationRevisionId ?? row.effectiveRevisionId;
                if (!selection.agentId || selection.agentInstallationId !== row.id || !revisionId)
                  return null;
                const release = await authority.resolveInstalledRelease({
                  tenantId: actor.tenantId,
                  agentId: selection.agentId,
                  installationId: row.id,
                  installationRevisionId: revisionId,
                  principal
                });
                const installed = release.storeInstallation;
                if (
                  installed?.installationRevisionId !== revisionId ||
                  release.installation.id !== row.id ||
                  !acceptsRelease(release)
                )
                  return null;
                return {
                  kind: 'agent',
                  id: row.id,
                  name: (await store.service.detail(store.owner, row.itemId)).item.name,
                  agent: {
                    agentId: selection.agentId,
                    installationId: row.id,
                    installationRevisionId: installed.installationRevisionId,
                    expected: {
                      installationVersion: release.installation.version,
                      releaseId: release.release.id,
                      revisionId: release.revision.id,
                      revisionDigest: release.revision.revisionDigest
                    }
                  }
                };
              })
          );
          return results.flatMap((result) =>
            result.status === 'fulfilled' && result.value ? [result.value] : []
          );
        })()
      );
    const found = await Promise.allSettled(parts);
    return found.flatMap((part) => (part.status === 'fulfilled' ? part.value : []));
  });
  return async (principal, wanted, model) => {
    const found = await Promise.allSettled([
      wanted?.kind === 'agent'
        ? []
        : skills(catalogActor(principal)).then((catalog) =>
            catalog.data.flatMap((entry) => {
              const id = installedSkillId(entry),
                pins = entry.versions[0]?.selections;
              return entry.invocation?.model !== false &&
                (!wanted || wanted.id === id) &&
                pins?.length
                ? [
                    {
                      kind: 'skill' as const,
                      id,
                      skills: pins,
                      name: entry.invocationName ?? entry.name,
                      description: localizedAssetField(entry, 'description')
                    }
                  ]
                : [];
            })
          ),
      wanted?.kind === 'skill' ? [] : registry.list(principal, wanted, model)
    ]);
    const rows: CatalogDelegate[] = [];
    for (const part of found) if (part.status === 'fulfilled') rows.push(...part.value);
    return rows;
  };
}
export async function sessionRuntimeSummaries(
  read: ReadDelegates,
  principal: ExecutionPrincipal,
  model: ExecutionBinding['model']
) {
  return (await read(principal, undefined, model)).map((item) => ({
    kind: item.kind,
    id: item.id,
    name: item.name || item.id,
    description: item.description ?? '',
    digest: catalogDelegateDigest(item)
  }));
}
/** Catalog rows before ranking. keywords stay inside the search and are dropped from results. */
type CatalogRow = SessionCatalogItem & { keywords?: readonly string[] };

function pluginItems(documents: readonly CordisPluginDocument[]): CatalogRow[] {
  return documents
    .filter((d) => d.context.admission !== 'platform_service')
    .map((d) => {
      const mcp = d.catalogKind === 'mcp';
      const selected = d.sessionExecution?.selection;
      const installationId =
        (selected && 'installationId' in selected ? selected.installationId : undefined) ??
        d.sessionInstallation?.id ??
        d.native?.installationId;
      return {
        kind: mcp ? 'mcp' : 'plugin',
        id: installationId ?? d.product.packageKey,
        name: localizedAssetField(d.product, 'name'),
        description: localizedAssetField(d.product, 'summary'),
        status:
          d.context.installation === 'not-installed'
            ? 'not-installed'
            : d.context.configuration === 'required'
              ? 'setup-required'
              : readyDocument(d)
                ? 'ready'
                : 'unavailable',
        url:
          (mcp ? '/market/mcp' : '/market/plugins') +
          '?' +
          new URLSearchParams({
            plugin: d.product.packageKey,
            ...(installationId ? { installation: installationId } : {})
          }),
        ...(d.sessionExecution
          ? {
              providerKey: d.product.packageKey,
              nativeOperations: d.sessionModule?.capabilities ?? []
            }
          : {}),
        ...(d.sessionExecution?.version ? { revision: d.sessionExecution.version } : {}),
        // Declared tags and the other locale are how people name a product they
        // have not opened yet; the visible name and summary stay zh-CN.
        keywords: [
          ...(d.product.sceneTags ?? []),
          localizedAssetField(d.product, 'name', 'en'),
          localizedAssetField(d.product, 'summary', 'en')
        ].filter(Boolean)
      };
    });
}

async function publishedAgentItems(
  store: NonNullable<Awaited<ReturnType<SessionCatalogStore>>>,
  onPartial: () => void
): Promise<SessionCatalogItem[]> {
  const rows = await store.service.listInstallations(store.owner, 'agent');
  const live = rows.filter((row) => row.realizationState !== 'uninstalled');
  const results = await Promise.allSettled(
    live.map(async (row): Promise<SessionCatalogItem> => {
      const detail = await store.service.installation(store.owner, row.id, 8, true);
      const resource = detail.resource ?? (await store.service.detail(store.owner, row.itemId));
      if (
        detail.installation.id !== row.id ||
        resource.item.kind !== 'agent' ||
        resource.item.id !== detail.installation.itemId
      )
        throw new Error('agent_installation_selection_mismatch');
      const { installation } = detail;
      const ready =
        installation.desiredState === 'enabled' &&
        installation.realizationState === 'ready' &&
        installation.admissionOpen &&
        detail.actions.useInSessionAvailable;
      return {
        kind: 'agent',
        id: installation.id,
        name: resource.item.name,
        description: resource.item.summary,
        ...(installation.effectiveRevisionId ? { revision: installation.effectiveRevisionId } : {}),
        status: ready
          ? 'ready'
          : installation.desiredState === 'enabled' && installation.realizationState === 'pending'
            ? 'setup-required'
            : 'unavailable',
        url:
          '/market/agents?' +
          new URLSearchParams({
            plugin: 'resource:' + resource.item.id,
            installation: installation.id
          })
      };
    })
  );
  if (results.some((result) => result.status === 'rejected')) onPartial();
  return results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
}

/** Host-owned, actor-scoped projection shared by the model and the discovery API.
 * A catalog result is never an executable tool definition or a grant. */
export function createSessionCatalog(sources: CatalogSources): Search {
  return async (actor, query) => {
    if (!(await sources.allowed(actor))) throw new Error('catalog_access_denied');
    const wanted = query.kind ? [query.kind] : kinds;
    const unavailableSources: string[] = [];
    const tasks = new Map<string, Promise<CatalogRow[]>>();
    if (query.source === 'market') {
      const community = await sources.community(actor).catch(() => null);
      if (sources.store)
        tasks.set(
          'store',
          (async () => {
            const store = await sources.store!(actor);
            if (!store) throw new Error('store_unavailable');
            const results: SessionCatalogItem[] = [];
            for (const kind of wanted) {
              if (kind === 'mcp') continue;
              let after: string | undefined;
              do {
                const rows = await store.service.browse(store.owner, { kind, limit: 100, after });
                for (const { item, version } of rows)
                  results.push({
                    kind,
                    id: item.id,
                    name: item.name,
                    description: item.summary,
                    revision: version.id,
                    status: 'listed',
                    url:
                      '/market/' +
                      directories[kind] +
                      '?plugin=' +
                      encodeURIComponent('resource:' + item.id)
                  });
                after = rows.length === 100 ? rows.at(-1)?.item.id : undefined;
              } while (after);
            }
            return results;
          })()
        );
      if (!community) unavailableSources.push('community');
      // Only retrieve public directory metadata. User queries stay on the host.
      if (community)
        for (const kind of wanted)
          tasks.set(
            kind,
            community
              .search(
                { tenantId: actor.tenantId, subjectId: actor.userId },
                { category: directories[kind], locale: 'zh-CN', q: '' }
              )
              .then(({ items: rows }) =>
                rows.map((row) => ({
                  kind,
                  id: row.id,
                  name: row.name,
                  description: row.summary ?? '',
                  status: 'listed',
                  url: row.detailUrl,
                  ...(row.version ? { revision: row.version } : {})
                }))
              )
          );
    } else {
      if (wanted.includes('plugin') || wanted.includes('mcp'))
        tasks.set('plugins', sources.plugins(actor).then(pluginItems));
      if (wanted.includes('skill'))
        tasks.set(
          'skills',
          sources.skills(actor).then((catalog) => {
            unavailableSources.push(...catalog.unavailable.map((source) => 'skills.' + source));
            return catalog.data.map((entry) => {
              const pin = entry.versions[0]?.selections[0];
              return {
                kind: 'skill',
                id: installedSkillId(entry),
                name: localizedAssetField(entry, 'name'),
                description: localizedAssetField(entry, 'description'),
                keywords: [
                  localizedAssetField(entry, 'name', 'en'),
                  localizedAssetField(entry, 'description', 'en')
                ].filter(Boolean),
                status: pin ? 'ready' : 'setup-required',
                ...(pin ? { revision: pin.revisionId } : {}),
                url:
                  (entry.source.kind === 'builtin' ? '/market/plugins?' : '/market/skills?') +
                  new URLSearchParams(
                    entry.source.kind === 'standard'
                      ? { plugin: entry.source.packageKey, member: entry.source.memberKey }
                      : entry.source.kind === 'builtin'
                        ? {
                            plugin: entry.source.packageKey,
                            panel: 'skill',
                            member: entry.source.memberKey
                          }
                        : {
                            plugin:
                              entry.source.kind === 'published'
                                ? 'resource:' + entry.source.itemId
                                : 'skill:' + entry.skillId
                          }
                  ).toString()
              };
            });
          })
        );
      if (wanted.includes('agent')) {
        if (sources.store)
          tasks.set(
            'published-agents',
            sources
              .store(actor)
              .then((store) =>
                store
                  ? publishedAgentItems(store, () => unavailableSources.push('published-agents'))
                  : []
              )
          );
        tasks.set(
          'agents',
          (async () => {
            const agents = sources.agents();
            if (!agents) throw new Error('agent_catalog_unavailable');
            const configs = await executableAgentConfigs(
              agents.lifecycle,
              actor.tenantId,
              undefined,
              actor.userId,
              agents.grantedReleases?.bind(null, actor)
            );
            return (await agents.authoring.listAgents(actor.tenantId))
              .filter((agent) => configs.has(agent.id))
              .map((agent) => {
                const metadata = configs.get(agent.id)?.metadata;
                return {
                  kind: 'agent',
                  id: agent.id,
                  name: localizedAssetField(metadata ?? agent, 'name'),
                  description: localizedAssetField(metadata, 'description'),
                  status: 'ready',
                  url: '/market/agents'
                };
              });
          })()
        );
        if (sources.externalAgents)
          tasks.set(
            'external-agents',
            sources.externalAgents(actor).then((rows) =>
              rows.map((row) => ({
                kind: 'agent',
                id: row.provider,
                name: row.name,
                description: row.message,
                status: row.available
                  ? 'ready'
                  : row.state === 'not-installed'
                    ? 'not-installed'
                    : row.state === 'unsupported'
                      ? 'unavailable'
                      : 'setup-required',
                url: '/market/agents?external=' + encodeURIComponent(row.provider)
              }))
            )
          );
      }
    }
    const candidates: CatalogRow[] = [];
    const results = await Promise.allSettled(tasks.values());
    const names = [...tasks.keys()];
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') {
        unavailableSources.push(names[index]!);
        continue;
      }
      for (const item of result.value) if (wanted.includes(item.kind)) candidates.push(item);
    }
    const ranked = rankSessionCatalog(candidates, query.query);
    return {
      items: ranked.rows.slice(0, query.limit).map(({ keywords: _search, ...item }) => item),
      hasMore: ranked.rows.length > query.limit,
      unavailableSources,
      ...(ranked.match === 'partial' && ranked.rows.length ? { match: 'partial' as const } : {})
    };
  };
}
