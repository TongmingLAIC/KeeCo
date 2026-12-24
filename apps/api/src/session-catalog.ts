import { channel } from 'node:diagnostics_channel';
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
  createSessionCatalogRanker,
  isCatalogKindQuery,
  planSessionCatalog,
  sessionCatalogContracts,
  sessionCatalogLive,
  sessionCatalogProducts,
  sessionCatalogRead,
  externalAgentProviderSchema,
  sessionPluginSelectionKey,
  type CatalogAssetKind,
  type ExternalAgentAvailability,
  type SessionCatalogItem,
  type SessionCatalogQuery,
  type SessionCatalogResult,
  type SessionCatalogSearchRow,
  type SessionPluginSelection
} from '@keeco/contracts';
import type { SessionSkillCatalog } from '@keeco/plugins/composition/libraries/catalog/skill-providers';
import type { CatalogSkillPin } from '@keeco/contracts';
import type { AgentPinAuthority, AgentSubmissionReference } from '@keeco/agent-runtime';
import { AgentPlatformError } from '@keeco/agent-platform';
import type { ExecutionPrincipal } from '@keeco/agent-runtime';
import type { AgentLifecycleService, AgentReleaseRecord } from '@keeco/agent-platform';
import type { LinkeeCommunity } from '@keeco/plugins/composition/libraries/community/client';
import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import type { AgentReleaseAccess } from './agent-center.js';
import { agentItems, publishedAgentItems, externalAgentItems } from './session-catalog/agents.js';
import { bundledProductPackages } from './bundled-plugin-metadata.js';
import { productItems, readyDocument } from './session-catalog/products.js';
import { skillItems } from './session-catalog/skills.js';
import { skillSearchKeywords } from './session-skill-search.js';
import { marketReaders } from './session-catalog/market.js';
import { modelItems, type CatalogModel } from './session-catalog/models.js';
import {
  workflowItems,
  type CatalogWorkflows,
  type WorkflowInterfaces
} from './session-catalog/workflows.js';
import { CatalogInstallations } from './session-catalog/installations.js';
import { createGraphSummary, type CatalogRead } from './session-catalog/details.js';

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
export type CatalogSources = {
  allowed(actor: Actor): Promise<boolean>;
  canManageGrants?(actor: Actor): Promise<boolean>;
  standardProducts?(actor: Actor): Promise<SessionStandardProduct[]>;
  plugins(
    actor: Actor,
    kind: 'plugin' | 'mcp' | undefined,
    installations: CatalogInstallations
  ): Promise<readonly CordisPluginDocument[]>;
  workflows?(actor: Actor): Promise<CatalogWorkflows | null>;
  models?(actor: Actor): Promise<readonly CatalogModel[]>;
  connectedModels?(actor: Actor): Promise<readonly CatalogModel[]>;
  skills(actor: Actor): Promise<SessionSkillCatalog>;
  agents(): {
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

export type CatalogDelegate = {
  name?: string;
  description?: string;
  keywords?: readonly string[];
} & (
  | { kind: 'skill'; id: string; skills: CatalogSkillPin[] }
  | { kind: 'agent'; id: string; agent: AgentSubmissionReference }
);

function skillDelegates(entries: SessionSkillCatalog['data']) {
  return entries.flatMap((entry) => {
    const pins = entry.versions[0]?.selections;
    return entry.invocation?.model !== false && pins?.length
      ? [
          {
            kind: 'skill' as const,
            id: installedSkillId(entry),
            skills: pins,
            name: entry.invocationName ?? entry.name,
            description: localizedAssetField(entry, 'description'),
            keywords: skillSearchKeywords(entry)
          }
        ]
      : [];
  });
}

export function selectedPluginSkills(skills: CatalogSources['skills']) {
  return async (principal: ExecutionPrincipal, plugins: readonly SessionPluginSelection[]) => {
    const catalog = await skills(catalogActor(principal));
    const installations = new Set<string>();
    const packages = new Set<string>();
    for (const plugin of plugins) {
      if ('installationId' in plugin) installations.add(plugin.installationId);
      else {
        const { sourceNamespace, packageKey } = plugin.cordis;
        const shipped = sourceNamespace === 'bundled' && bundledProductPackages.get(packageKey);
        packages.add(shipped || packageKey);
      }
    }
    return skillDelegates(
      catalog.data.filter(
        ({ source }) =>
          (source.kind === 'standard' && installations.has(source.installationId)) ||
          ((source.kind === 'standard' || source.kind === 'builtin') &&
            packages.has(source.packageKey))
      )
    );
  };
}

type ReadDelegates = (
  principal: ExecutionPrincipal,
  wanted?: import('@keeco/contracts').SessionCatalogTarget,
  model?: ExecutionBinding['model'],
  kind?: CatalogDelegate['kind']
) => Promise<CatalogDelegate[]>;

export function registeredSessionDelegates(
  registry: import('@keeco/plugins/composition/libraries/catalog/agent-providers').SessionAgentProviders,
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
  return async (principal, wanted, model, kind) => {
    const scope = wanted?.kind ?? kind;
    const found = await Promise.allSettled([
      scope === 'agent'
        ? []
        : skills(catalogActor(principal)).then((catalog) =>
            skillDelegates(
              wanted
                ? catalog.data.filter((entry) => installedSkillId(entry) === wanted.id)
                : catalog.data
            )
          ),
      scope === 'skill' ? [] : registry.list(principal, wanted, model)
    ]);
    const rows: CatalogDelegate[] = [];
    for (const part of found) if (part.status === 'fulfilled') rows.push(...part.value);
    return rows;
  };
}
export async function sessionRuntimeSummaries(
  read: ReadDelegates,
  principal: ExecutionPrincipal,
  model: ExecutionBinding['model'],
  kind?: CatalogDelegate['kind']
) {
  return (await read(principal, undefined, model, kind)).map((item) => ({
    kind: item.kind,
    id: item.id,
    name: item.name || item.id,
    description: item.description ?? '',
    ...(item.keywords?.length ? { keywords: item.keywords } : {}),
    digest: catalogDelegateDigest(item)
  }));
}

export type CatalogRow = SessionCatalogItem &
  Pick<SessionCatalogSearchRow, 'keywords' | 'contracts'>;
function itemOf({
  keywords: _search,
  contracts: _contracts,
  ...item
}: CatalogRow): SessionCatalogItem {
  return item;
}

export type CatalogReaders = Record<
  string,
  (actor: Actor, unavailable: (source: string) => void) => Promise<CatalogRow[]>
>;

function hostReaders(
  sources: CatalogSources,
  kinds: CatalogAssetKind[],
  searching: boolean,
  products?: Promise<SessionStandardProduct[]>,
  exact?: CatalogRead,
  workflowInterfaces?: WorkflowInterfaces
) {
  const { externalAgents, store, connectedModels } = sources;
  const installations = new CatalogInstallations(kinds);
  async function documents(actor: Actor, kind: 'plugin' | 'mcp' | undefined) {
    const docs = await sources.plugins(actor, kind, installations);
    return products ? withSessionProductCatalog(docs, await products) : docs;
  }
  let joint: ReturnType<typeof documents> | undefined;
  async function readProducts(actor: Actor, kind: 'plugin' | 'mcp') {
    // A mixed grant request must check both facets against the same live permissions.
    const combined =
      actor[sessionGrantTargets] && kinds.includes('plugin') && kinds.includes('mcp');
    const rows = combined ? (joint ??= documents(actor, undefined)) : documents(actor, kind);
    return productItems(actor, await rows, kind, exact?.id, exact && (await products));
  }
  const agent: CatalogReaders = {};
  // External protocol aliases cannot collide with host-generated entity IDs.
  const external =
    exact && kinds.includes('agent')
      ? externalAgentProviderSchema.safeParse(exact.id).success
      : undefined;
  if (external !== true) {
    agent.agents = (actor) => agentItems(sources, actor, exact?.id, searching);
    if (store)
      agent['published-agents'] = async (actor, unavailable) => {
        const catalog = await store(actor);
        return catalog
          ? publishedAgentItems(
              catalog,
              () => unavailable('published-agents'),
              exact?.id,
              searching
            )
          : [];
      };
  }
  if (external !== false && externalAgents)
    agent['external-agents'] = async (actor) =>
      externalAgentItems(
        actor,
        await externalAgents(actor),
        sources.externalAgentAuthorized,
        exact?.id,
        searching
      );
  const host: Record<CatalogAssetKind, CatalogReaders> = {
    agent,
    skill: {
      skills: async (actor, unavailable) =>
        skillItems(await sources.skills(actor), unavailable, await products, exact?.id, searching)
    },
    plugin: {
      plugins: (actor) => readProducts(actor, 'plugin')
    },
    mcp: {
      mcp: (actor) => readProducts(actor, 'mcp')
    },
    workflow: {
      workflows: async (actor, unavailable) =>
        workflowItems(
          (await sources.workflows?.(actor)) ?? null,
          actor,
          unavailable,
          exact,
          searching || exact ? workflowInterfaces : undefined
        )
    },
    model: {
      models: async (actor) => {
        if (!sources.models) throw new Error('model_catalog_unavailable');
        return modelItems(await sources.models(actor), exact?.id, searching);
      },
      ...(connectedModels
        ? {
            'connected-models': async (actor) =>
              modelItems(await connectedModels(actor), exact?.id, searching)
          }
        : {})
    }
  };
  return kinds.flatMap((kind) => Object.entries(host[kind]));
}

const catalogMetrics = channel('keeco.session.catalog.stage');

function catalogRead(
  sources: CatalogSources,
  actor: Actor,
  source: SessionCatalogQuery['source'],
  context = false,
  exact?: CatalogRead,
  searching = false,
  workflowInterfaces?: WorkflowInterfaces
) {
  const candidates: CatalogRow[] = [];
  const unavailable = new Set<string>();
  let products: Promise<SessionStandardProduct[]> | undefined;
  const read = async (kinds: CatalogAssetKind[]) => {
    const started = performance.now();
    if (
      !context &&
      source === 'host' &&
      kinds.some((kind) => kind === 'plugin' || kind === 'mcp' || kind === 'skill')
    ) {
      products ??= sources.standardProducts?.(actor).catch(() => {
        unavailable.add('standard-products');
        return [];
      });
    }
    const readers =
      source === 'market'
        ? Object.entries(marketReaders(sources, kinds, exact?.id))
        : hostReaders(sources, kinds, searching, products, exact, workflowInterfaces);
    const results = await Promise.allSettled(
      readers.map(async ([, fetchRows]) => fetchRows(actor, (name) => unavailable.add(name)))
    );
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') unavailable.add(readers[index]![0]);
      else for (const row of result.value) candidates.push(row);
    }
    if (catalogMetrics.hasSubscribers)
      catalogMetrics.publish({
        stage: 'read',
        context,
        kinds,
        ms: performance.now() - started,
        sources: readers.length
      });
  };
  return { candidates, unavailable, read };
}

/** Only visible rows take part in ranking. Tool admission stays with the current Run. */
export function createSessionCatalog(sources: CatalogSources, rank = createSessionCatalogRanker()) {
  const graph = createGraphSummary();
  const workflowInterfaces: WorkflowInterfaces = new Map();
  const search: SessionCatalogSearch = async (actor, query, purpose) => {
    if (!(await sources.allowed(actor))) throw new Error('catalog_access_denied');
    const context = purpose === 'context' || !!query[sessionCatalogProducts];
    const target = query[sessionCatalogRead];
    if (target && (!target.id || !query.kind || query.reviewRequests || context))
      throw new Error('catalog_read_invalid');
    if (query.reviewRequests === true && !context) {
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
    const wanted = planSessionCatalog(query);
    const host = !target && !context && query.source === 'host';
    const live = host && query[sessionCatalogLive];
    const describe = host && query.query && query[sessionCatalogContracts];
    const {
      candidates,
      unavailable,
      read: readHost
    } = catalogRead(
      sources,
      actor,
      query.source,
      context,
      target && { id: target.id, graph },
      host && !!query.query && !isCatalogKindQuery(query.query),
      workflowInterfaces
    );
    let sessionRows = false;
    const read =
      !live && !describe
        ? readHost
        : async (kinds: CatalogAssetKind[]) => {
            const start = candidates.length;
            await readHost(kinds);
            const domains = kinds.filter((kind) => kind === 'skill' || kind === 'agent');
            const rows =
              live && domains.length
                ? await live(domains.length === 1 ? domains[0] : undefined)
                : [];
            if (rows.length) {
              // A live pin cannot override the host's current status, revision or grants.
              const seen = new Set(candidates.map((row) => row.kind + '/' + row.id));
              for (const row of rows) {
                const key = row.kind + '/' + row.id;
                if (!domains.includes(row.kind) || seen.has(key)) continue;
                seen.add(key);
                candidates.push(row);
                sessionRows = true;
              }
            }
            if (describe && (kinds.includes('plugin') || kinds.includes('mcp'))) {
              const ready = candidates
                .slice(start)
                .filter(
                  (row) => row.status === 'ready' && (row.kind === 'plugin' || row.kind === 'mcp')
                );
              if (!ready.length) return;
              // A bundle and its MCP servers may share an installation ID.
              const current = await describe(ready);
              for (const row of ready) {
                const contracts = current.get(row);
                if (contracts?.length) row.contracts = contracts;
              }
            }
          };
    const select = (kinds: CatalogAssetKind[]) => {
      const started = performance.now();
      const before = catalogMetrics.hasSubscribers ? rank.stats() : null;
      const page = rank(
        candidates,
        query.query,
        // Workspace metadata belongs to this run and must not survive in the shared index.
        sessionRows
          ? undefined
          : JSON.stringify([
              actor.tenantId,
              actor.userId,
              actor.authentication?.accountId,
              query.source,
              kinds
            ]),
        query.limit + 1
      );
      if (before) {
        const after = rank.stats();
        catalogMetrics.publish({
          stage: 'rank',
          context,
          kinds,
          ms: performance.now() - started,
          rows: candidates.length,
          bytes: after.bytes,
          hits: after.hits - before.hits,
          misses: after.misses - before.misses,
          postingHits: after.postingHits - before.postingHits,
          postingMisses: after.postingMisses - before.postingMisses
        });
      }
      return page;
    };

    const first =
      query.prefer && query.source === 'host' && query.query
        ? wanted.filter((kind) => query.prefer!.includes(kind))
        : [];
    const rest = wanted.filter((kind) => !first.includes(kind));
    let ranked;
    let searchedKinds: CatalogAssetKind[] | undefined;
    if (target) {
      await read(wanted);
      // An exact resource read cannot select a similar name or guess between two authorities.
      const matches = candidates.filter((row) => row.kind === query.kind && row.id === target.id);
      ranked = { rows: matches.length === 1 ? matches : [], match: 'all' as const };
    } else if (first.length && rest.length) {
      await read(first);
      ranked = select(first);
      if (
        !unavailable.size &&
        ranked.match === 'all' &&
        ranked.rows.slice(0, query.limit).some((row) => row.status === 'ready')
      ) {
        searchedKinds = first;
      } else {
        // Preserve the first wave's visible rows. Missing and partial sources cannot establish coverage.
        await read(rest);
        ranked = select([...first, ...rest]);
      }
    } else {
      await read(wanted);
      ranked = select(wanted);
    }
    const hasMore = ranked.rows.length > query.limit;
    let products: SessionCatalogItem[] | undefined;
    if (!target && query.source === 'host' && query.query && !ranked.rows.length) {
      products = candidates
        .filter((row) => (row.kind === 'plugin' || row.kind === 'mcp') && row.status === 'ready')
        .map(itemOf);
    } else if (
      query.source === 'host' &&
      !query.query &&
      query[sessionCatalogProducts] &&
      hasMore &&
      wanted.length === 2 &&
      wanted.includes('plugin') &&
      wanted.includes('mcp')
    ) {
      // Context assembly has a per-kind budget. A large plugin list must not crowd out MCP.
      products = wanted.flatMap((kind) =>
        rank(
          candidates.filter((row) => row.kind === kind && row.status === 'ready'),
          undefined,
          undefined,
          query.limit
        ).rows.map(itemOf)
      );
    }
    const items = ranked.rows.slice(0, query.limit).map(itemOf);
    const blocked = items.filter(
      (item) =>
        item.status === 'unauthorized' && item.admissionReason === 'enterprise_grant_required'
    );
    if (blocked.length && !context && (await sources.canManageGrants?.(actor).catch(() => false))) {
      const kinds = { plugin: 'Plugin', skill: 'Skill', agent: 'Agent', mcp: 'Mcp' } as const;
      for (const item of blocked) {
        if (item.kind === 'workflow' || item.kind === 'model') continue;
        const params = new URLSearchParams({
          tid: actor.tenantId,
          kind: kinds[item.kind],
          q: item.name
        });
        item.grantUrl = '/console/resource-grants?' + params;
      }
    }
    return {
      ...(searchedKinds ? { searchedKinds } : {}),
      items,
      ...(products ? { [sessionCatalogProducts]: products } : {}),
      hasMore,
      unavailableSources: [...unavailable].sort(),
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
    const { candidates, unavailable, read } = catalogRead(
      sources,
      { ...actor, [sessionGrantTargets]: grants },
      'host'
    );
    await read([...new Set(targets.map((target) => target.kind))]);
    if (unavailable.size) throw new Error('catalog_unavailable');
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
