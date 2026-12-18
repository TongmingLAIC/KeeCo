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
  type AppStoreInstallation,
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
import type { AgentReleaseAccess } from './agent-center.js';

import { sessionSkillItems, uninstalledSkillItems } from './session-skill-search.js';
import {
  withSessionProductCatalog,
  type SessionStandardProduct
} from './session-product-catalog.js';

export type SessionGrantRef = { kind: 'Plugin' | 'Skill' | 'Mcp' | 'Agent'; id: string };
// Only this live read can associate a denied row with its resources. Never put
// installation components or skill pins on the catalog item sent to the model.
export const sessionGrantTargets = Symbol('sessionGrantTargets');
export type SessionCatalogActor = {
  tenantId: string;
  userId: string;
  authentication?: ExecutionPrincipal['accountAuthentication'];
  [sessionGrantTargets]?: WeakMap<object, SessionGrantRef[]>;
};
type Actor = SessionCatalogActor;
export function catalogActor(principal: ExecutionPrincipal): Actor {
  return {
    tenantId: principal.tenantId,
    userId: principal.subject.id,
    authentication: principal.accountAuthentication
  };
}
export type SessionCatalogSearch = (
  actor: Actor,
  query: SessionCatalogQuery,
  purpose?: 'context'
) => Promise<SessionCatalogResult>;
export type SessionCatalogStore = NonNullable<CatalogSources['store']>;
type CatalogSources = {
  allowed(actor: Actor): Promise<boolean>;
  canManageGrants?(actor: Actor): Promise<boolean>;
  plugins: CordisCatalogReader;
  standardProducts?(actor: Actor): Promise<SessionStandardProduct[]>;
  skills(actor: Actor): Promise<InstalledSkillCatalog>;
  agents(): {
    authoring: AgentAuthoringService;
    lifecycle: AgentLifecycleService;
    grantedReleases?: AgentReleaseAccess;
    ungrantedCards?(actor: Actor, releases: readonly AgentReleaseRecord[]): Promise<Set<string>>;
  } | null;
  externalAgents?(actor: Actor): Promise<readonly ExternalAgentAvailability[]>;
  externalAgentAuthorized?(
    actor: Actor,
    provider: ExternalAgentAvailability['provider']
  ): Promise<boolean | undefined>;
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

function pluginStatus(d: CordisPluginDocument): SessionCatalogItem['status'] {
  const installation = d.sessionInstallation ?? d.native;
  if (d.lifecycle?.action === 'install') return 'not-installed';
  if (
    d.lifecycle?.action === 'enable' ||
    installation?.desiredState === 'disabled' ||
    installation?.observedState === 'installed_disabled'
  )
    return 'disabled';
  if (d.context.installation === 'not-installed') return 'not-installed';
  if (d.context.configuration === 'required') return 'setup-required';
  if (
    d.context.admissionReason === 'enterprise_grant_required' &&
    d.context.admission === 'session_unavailable' &&
    d.context.installation === 'installed'
  )
    return 'unauthorized';
  return readyDocument(d) ? 'ready' : 'unavailable';
}

function pluginItems(actor: Actor, documents: readonly CordisPluginDocument[]): CatalogRow[] {
  return documents
    .filter((d) => d.context.admission !== 'platform_service')
    .map((d) => {
      const mcp = d.catalogKind === 'mcp';
      const status = pluginStatus(d);
      const selected = d.sessionExecution?.selection;
      const installationId =
        (selected && 'installationId' in selected ? selected.installationId : undefined) ??
        d.sessionInstallation?.id ??
        d.native?.installationId;
      const item: CatalogRow = {
        kind: mcp ? 'mcp' : 'plugin',
        id: installationId ?? d.product.packageKey,
        name: localizedAssetField(d.product, 'name'),
        description: localizedAssetField(d.product, 'summary'),
        status,
        ...(status === 'unauthorized' && d.context.admissionReason
          ? { admissionReason: d.context.admissionReason }
          : {}),
        url:
          (mcp ? '/market/mcp' : '/market/plugins') +
          '?' +
          new URLSearchParams({
            plugin:
              d.product.sourceNamespace === 'bundled' && d.sessionModule?.name
                ? d.sessionModule.name
                : d.product.packageKey,
            ...(installationId ? { installation: installationId } : {})
          }),
        ...(status === 'ready' && d.sessionExecution
          ? {
              providerKey: d.product.packageKey,
              nativeOperations: d.sessionModule?.capabilities ?? []
            }
          : {}),
        ...(status === 'ready' && d.sessionExecution?.version
          ? { revision: d.sessionExecution.version }
          : {}),
        // Declared tags and the other locale are how people name a product they
        // have not opened yet; the visible name and summary stay zh-CN.
        keywords: [
          ...(d.product.sceneTags ?? []),
          localizedAssetField(d.product, 'name', 'en'),
          localizedAssetField(d.product, 'summary', 'en')
        ].filter(Boolean)
      };
      const grants = actor[sessionGrantTargets];
      const refs = grants?.get(d);
      if (refs) grants?.set(item, refs);
      return item;
    });
}

async function nativeAgentItems(
  actor: Actor,
  read: CatalogSources['agents']
): Promise<SessionCatalogItem[]> {
  const agents = read();
  if (!agents) throw new Error('agent_catalog_unavailable');
  const rows = await agents.lifecycle.listInstallations(actor.tenantId);
  const candidates: { release: AgentReleaseRecord; item: SessionCatalogItem }[] = [];
  for (const row of rows) {
    const { tenantId, agentId } = row;
    if (tenantId !== actor.tenantId || (row.status !== 'installed' && row.status !== 'uninstalled'))
      continue;
    try {
      const installed = row.status === 'installed';
      const { release, canonicalSpec } = installed
        ? await agents.lifecycle.resolveInstalledConfig({
            tenantId,
            agentId,
            personalUseBy: actor.userId
          })
        : await agents.lifecycle.resolveReleaseConfig({
            tenantId,
            agentId,
            releaseId: row.releaseId
          });
      // An uninstalled pin still needs a live release and the same audience as an installed one.
      if (release.audience === 'personal' && release.createdBy !== actor.userId) continue;
      candidates.push({
        release,
        item: {
          kind: 'agent',
          id: agentId,
          name: localizedAssetField(canonicalSpec.metadata, 'name'),
          description: localizedAssetField(canonicalSpec.metadata, 'description'),
          status: installed ? 'ready' : 'not-installed',
          url: '/market/agents'
        }
      });
    } catch (error) {
      if (!(error instanceof AgentPlatformError)) throw error;
    }
  }
  if (!candidates.length || !agents.grantedReleases) return candidates.map(({ item }) => item);
  const granted = await agents.grantedReleases(
    actor,
    candidates.map(({ release }) => release)
  );
  const denied = candidates.filter(
    ({ release, item }) =>
      item.status === 'ready' && release.audience === 'store' && !granted.has(release.id)
  );
  const items = candidates.filter(({ release }) => granted.has(release.id)).map(({ item }) => item);
  if (denied.length && agents.ungrantedCards) {
    const visible = await agents.ungrantedCards(
      actor,
      denied.map(({ release }) => release)
    );
    for (const { release, item } of denied) {
      if (!visible.has(release.id) || release.agentId !== item.id) continue;
      item.status = 'unauthorized';
      item.admissionReason = 'enterprise_grant_required';
      actor[sessionGrantTargets]?.set(item, [{ kind: 'Agent', id: release.agentId }]);
      items.push(item);
    }
  }
  return items;
}

function externalAgentStatus(row: ExternalAgentAvailability): SessionCatalogItem['status'] {
  switch (row.state) {
    case 'not-installed':
    case 'disabled':
      return row.state;
    case 'authorization-required':
      return 'unauthorized';
    case 'unsupported':
      return 'unavailable';
    case 'available':
      return row.installed && row.available ? 'ready' : 'unavailable';
    default:
      return 'setup-required';
  }
}

async function publishedAgentItems(
  store: NonNullable<Awaited<ReturnType<SessionCatalogStore>>>,
  onPartial: () => void
): Promise<SessionCatalogItem[]> {
  const rows = await store.service.listInstallations(store.owner, 'agent');
  const results = await Promise.allSettled(
    rows.map(async (row): Promise<SessionCatalogItem> => {
      const detail = await store.service.installation(store.owner, row.id, 8, true);
      const { installation } = detail;
      const uninstalled = installation.realizationState === 'uninstalled';
      // A retained installation record does not establish current catalog visibility.
      const resource =
        !uninstalled && detail.resource
          ? detail.resource
          : await store.service.detail(store.owner, row.itemId);
      if (
        installation.id !== row.id ||
        resource.item.kind !== 'agent' ||
        resource.item.id !== installation.itemId
      )
        throw new Error('agent_installation_selection_mismatch');
      const { desiredState, realizationState } = installation;
      let status: SessionCatalogItem['status'] = 'unavailable';
      if (uninstalled) status = 'not-installed';
      else if (desiredState === 'disabled' || realizationState === 'disabled') status = 'disabled';
      else if (desiredState === 'enabled') {
        if (realizationState === 'pending') status = 'setup-required';
        if (
          realizationState === 'ready' &&
          installation.admissionOpen &&
          detail.actions.useInSessionAvailable
        )
          status = 'ready';
      }
      return {
        kind: 'agent',
        id: installation.id,
        name: resource.item.name,
        description: resource.item.summary,
        ...(!uninstalled && installation.effectiveRevisionId
          ? { revision: installation.effectiveRevisionId }
          : {}),
        status,
        url:
          '/market/agents?' +
          new URLSearchParams({
            plugin: 'resource:' + resource.item.id,
            ...(!uninstalled ? { installation: installation.id } : {})
          })
      };
    })
  );
  if (results.some((result) => result.status === 'rejected')) onPartial();
  return results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
}

function marketStatus(
  itemId: string,
  installations: readonly AppStoreInstallation[] | undefined
): SessionCatalogItem['status'] {
  if (!installations) return 'listed';
  const current = installations.filter(
    (row) => row.itemId === itemId && row.realizationState !== 'uninstalled'
  );
  if (!current.length) return 'not-installed';
  if (
    current.every((row) => row.desiredState === 'disabled' || row.realizationState === 'disabled')
  )
    return 'disabled';
  return 'listed';
}

/** Host-owned, actor-scoped projection shared by the model and the discovery API.
 * A catalog result is never an executable tool definition or a grant. */
export function createSessionCatalog(sources: CatalogSources) {
  async function readRows(
    actor: Actor,
    source: SessionCatalogQuery['source'],
    wanted: CatalogAssetKind[],
    purpose?: 'context'
  ) {
    const unavailableSources: string[] = [];
    const tasks = new Map<string, Promise<CatalogRow[]>>();
    if (source === 'market') {
      const community = await sources.community(actor).catch(() => null);
      if (sources.store && wanted.some((kind) => kind !== 'mcp'))
        tasks.set(
          'store',
          (async () => {
            const store = await sources.store!(actor);
            if (!store) throw new Error('store_unavailable');
            const installations = await store.service.listInstallations(store.owner).catch(() => {
              unavailableSources.push('store-installations');
              return undefined;
            });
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
                    status: marketStatus(item.id, installations),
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
      const products =
        purpose !== 'context' && wanted.some((kind) => kind !== 'agent')
          ? sources.standardProducts?.(actor).catch(() => {
              unavailableSources.push('standard-products');
              return [];
            })
          : undefined;
      if (wanted.includes('plugin') || wanted.includes('mcp'))
        tasks.set(
          'plugins',
          sources
            .plugins(actor)
            .then(async (documents) =>
              pluginItems(
                actor,
                products ? withSessionProductCatalog(documents, await products) : documents
              )
            )
        );
      if (wanted.includes('skill'))
        tasks.set(
          'skills',
          sources.skills(actor).then(async (catalog) => {
            unavailableSources.push(...catalog.unavailable.map((source) => 'skills.' + source));
            const entries = sessionSkillItems(catalog);
            if (products) entries.push(...uninstalledSkillItems(await products, catalog));
            return entries;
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
        tasks.set('agents', nativeAgentItems(actor, sources.agents));
        if (sources.externalAgents)
          tasks.set(
            'external-agents',
            sources.externalAgents(actor).then((rows) =>
              Promise.all(
                rows.map(async (row): Promise<SessionCatalogItem> => {
                  let status = externalAgentStatus(row);
                  let description = row.message;
                  if (status === 'ready') {
                    const allowed = await sources
                      .externalAgentAuthorized?.(actor, row.provider)
                      .catch(() => undefined);
                    if (allowed !== true) {
                      status = allowed === false ? 'unauthorized' : 'unavailable';
                      description =
                        allowed === false
                          ? '请在智能体设置中启用此智能体'
                          : '暂时无法确认此智能体的授权状态';
                    }
                  }
                  return {
                    kind: 'agent',
                    id: row.provider,
                    name: row.name,
                    description,
                    status,
                    url: '/market/agents?external=' + encodeURIComponent(row.provider)
                  };
                })
              )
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
    return { candidates, unavailableSources };
  }
  const search: SessionCatalogSearch = async (actor, query, purpose) => {
    if (!(await sources.allowed(actor))) throw new Error('catalog_access_denied');
    if (query.reviewRequests === true && purpose !== 'context') {
      const review =
        query.source === 'host' && (await sources.canManageGrants?.(actor).catch(() => false));
      return {
        items: [],
        hasMore: false,
        unavailableSources: [],
        ...(review
          ? {
              reviewUrl:
                '/console/resource-grants?tid=' +
                encodeURIComponent(actor.tenantId) +
                '&requests=pending'
            }
          : {})
      };
    }
    const { candidates, unavailableSources } = await readRows(
      actor,
      query.source,
      query.kind ? [query.kind] : kinds,
      purpose
    );
    const ranked = rankSessionCatalog(candidates, query.query);
    const items = ranked.rows.slice(0, query.limit).map(({ keywords: _search, ...item }) => item);
    const blocked = items.filter(
      (item) =>
        item.status === 'unauthorized' && item.admissionReason === 'enterprise_grant_required'
    );
    if (
      blocked.length &&
      purpose !== 'context' &&
      (await sources.canManageGrants?.(actor).catch(() => false))
    ) {
      const kinds = { plugin: 'Plugin', skill: 'Skill', agent: 'Agent', mcp: 'Mcp' } as const;
      for (const item of blocked) {
        const params = new URLSearchParams({
          tid: actor.tenantId,
          kind: kinds[item.kind],
          q: item.name
        });
        item.grantUrl = '/console/resource-grants?' + params;
      }
    }
    return {
      items,
      hasMore: ranked.rows.length > query.limit,
      unavailableSources,
      ...(ranked.match === 'partial' && ranked.rows.length ? { match: 'partial' as const } : {})
    };
  };
  async function requestable(
    actor: Actor,
    targets: readonly Pick<SessionCatalogItem, 'kind' | 'id'>[]
  ): Promise<SessionGrantRef[]> {
    if (!targets.length) return [];
    if (
      !actor.tenantId ||
      !actor.userId ||
      !actor.authentication?.accountId ||
      !(await sources.allowed(actor))
    )
      throw new Error('catalog_access_denied');
    const grants = new WeakMap<object, SessionGrantRef[]>();
    const { candidates, unavailableSources } = await readRows(
      { ...actor, [sessionGrantTargets]: grants },
      'host',
      [...new Set(targets.map((target) => target.kind))]
    );
    if (unavailableSources.length) throw new Error('catalog_unavailable');
    const missing = new Map<string, SessionGrantRef>();
    for (const { kind, id } of targets) {
      const matches = candidates.filter((row) => row.kind === kind && row.id === id);
      const item = matches[0];
      if (
        !id ||
        matches.length !== 1 ||
        item?.status !== 'unauthorized' ||
        item.admissionReason !== 'enterprise_grant_required'
      )
        continue;
      for (const ref of grants.get(item) ?? []) missing.set(ref.kind + ':' + ref.id, ref);
    }
    return [...missing.values()];
  }
  return Object.assign(search, { requestable });
}
