import { sessionCatalogOwnsTool } from '@keeco/plugin-platform/composition/portable';
export { sessionCatalogOwnsTool } from '@keeco/plugin-platform/composition/portable';
import { z } from 'zod';
import {
  catalogResourceQuery,
  catalogReadTool,
  catalogDetailTools,
  catalogUseTools,
  isCatalogUseTool,
  sessionCatalogLive,
  sessionCatalogRead,
  isCatalogKindQuery,
  catalogSearchTool,
  catalogSearchTools,
  rankSessionCatalog,
  sessionCatalogProducts,
  type CatalogAssetKind,
  type SessionCatalogQuery,
  type SessionCatalogItem
} from '@keeco/contracts';
import type { ModelToolSpec, RunRecord } from '@keeco/agent-runtime';
import { catalogReadIndex } from '@keeco/agent-runtime/portable';
import { catalogOperations } from './catalog-operations.js';
import { detailTool, operationPage, type DetailKind } from './resource-details.js';
import type { BuiltinToolContribution } from '../types.js';
import {
  defaultToolSearchLimit,
  rankToolQuery,
  resolveToolName,
  searchToolCatalog,
  selectToolNames,
  toolDiscoveryUnavailableMessage,
  unloadedTools
} from './discovery.js';

import type {
  CapabilityDiscoveryCatalog,
  LiveSessionAsset
} from '../../libraries/evidence/ports.js';
export type { CapabilityDiscoveryCatalog } from '../../libraries/evidence/ports.js';
function liveItem(row: LiveSessionAsset, run: RunRecord) {
  return {
    kind: row.kind,
    id: row.id,
    name: row.name,
    description: row.description,
    status: 'ready' as const,
    url: row.file
      ? '/session/' + encodeURIComponent(run.input.sessionContext!.sessionId)
      : '/market/' + (row.kind === 'agent' ? 'agents' : 'skills')
  };
}

const maxLoadNames = 20;
/** A product's first recommended load. Every loaded definition is resent with each
 * later model request, so a large product is opened a few operations at a time. */
const firstLoadNames = 8;
/** Matches agent.result's page cap so a limit asked for one discovery tool is valid on the other. */
const maxLoadLimit = 50;

function setupFor(item: SessionCatalogItem): SessionCatalogItem['setup'] {
  switch (item.status) {
    case 'not-installed':
      return 'install';
    case 'disabled':
      return 'enable';
    case 'setup-required':
      return 'configure';
    case 'unauthorized':
      if (item.admissionReason !== 'enterprise_grant_required') return 'authorize';
      return item.grantUrl ? 'manage-grant' : 'contact-admin';
  }
}

/** Words of a name before its action: `todos.read` is about to-dos, not about reading. */
function subjectOf(name: string) {
  const words = name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return (words.length > 1 ? words.slice(0, -1) : words).map((word) => word.replace(/s$/, ''));
}
function sharesSubject(name: string, candidate: string) {
  const subject = subjectOf(name);
  return subjectOf(candidate).some((word) => subject.includes(word));
}

function setupGuidance(items: SessionCatalogItem[], sources: string[]) {
  const actions = new Set(items.map((item) => item.setup));
  const hints = [
    items.some((item) => item.setup && !item.read) &&
      'With setup and no read, the status and setup instructions suffice. Skip a detail lookup just to confirm them.',
    actions.has('contact-admin') &&
      'For contact-admin, name the needed resource. Guide the user to select only that resource, check the purpose and submit the access request card if shown. Otherwise ask an enterprise administrator for access. A chat confirmation cannot grant enterprise access.',
    actions.has('manage-grant') &&
      'For manage-grant, guide the administrator to review the request for this account in Resource grants via the card or supplied grantUrl. Confirm the applicant and resource before approval. Never grant access yourself.',
    items.some(
      (item) => item.setup && item.setup !== 'contact-admin' && item.setup !== 'manage-grant'
    ) &&
      'For a required item with setup, briefly state its status and next step. Link its name once in Markdown as [name](url) using the exact supplied url. Never display the raw path or query as text or code. Recheck after the change before using it. If work finishes without it, include the missing item and its link in the final reply.',
    items.some((item) => item.status === 'listed' && item.kind !== 'workflow') &&
      'A market listing does not establish installation or access. Check the host catalog for current state.',
    (sources.length || items.some((item) => item.status === 'unavailable')) &&
      'A missing source or unavailable item does not establish installation, enablement or permission. Mention it only when the answer depends on that item.'
  ];
  return hints.filter(Boolean).join(' ');
}

const resourceSearch = {
  agent: {
    operation: { zh: '查找智能体', en: 'Find agents' },
    summary: {
      zh: '按任务或名称查找当前可见的智能体。',
      en: 'Find visible agents by name or task.'
    }
  },
  skill: {
    operation: { zh: '查找技能', en: 'Find skills' },
    summary: {
      zh: '按名称或用途查找技能与使用说明。',
      en: 'Find available skills and instructions by name or purpose.'
    }
  },
  mcp: {
    operation: { zh: '查找 MCP 服务', en: 'Find MCP services' },
    summary: {
      zh: '按用途查找 MCP 服务，查看连接状态。',
      en: 'Find MCP services by name or purpose and check their connection status.'
    }
  },
  workflow: {
    operation: { zh: '查找工作流', en: 'Find workflows' },
    summary: {
      zh: '按名称或处理流程查找工作流，查看发布和安装状态。',
      en: 'Find workflows by name or purpose and check their release and installation status.'
    }
  },
  model: {
    operation: { zh: '查找模型', en: 'Find models' },
    summary: {
      zh: '按名称或能力查找已获授权的模型，保留当前模型设置。',
      en: 'Find authorized models by name or capability without switching the current model.'
    }
  },
  plugin: {
    operation: { zh: '查找插件', en: 'Find plugins' },
    summary: {
      zh: '按名称或用途查找插件，查看安装或配置状态。',
      en: 'Find plugins by name or purpose and check their setup status.'
    }
  }
} satisfies Record<
  CatalogAssetKind,
  Omit<NonNullable<BuiltinToolContribution['display']>, 'provider'>
>;

/** Visible products are descriptive, including products outside this Run's authority. */
export function productCatalogTool(
  authority: CapabilityDiscoveryCatalog,
  target: CatalogAssetKind | { read: DetailKind },
  moduleForCapability?: (id: string) => string | undefined
): BuiltinToolContribution {
  const reading = typeof target === 'object' ? detailTool(target.read) : undefined;
  const kind = typeof target === 'object' ? target.read : target;
  const id = reading?.id ?? catalogSearchTool(kind);
  const search = resourceSearch[kind];
  return {
    ...(reading ?? {
      id,
      description: search.summary.en,
      display: { provider: '会话与任务协作', ...search },
      schema: catalogResourceQuery
    }),
    sideEffect: 'none',
    parallelRead: true,
    async run(input, run, signal, dispatch) {
      const exact = reading?.schema.parse(input);
      const query: SessionCatalogQuery = exact
        ? { kind, source: exact.source, limit: 1, [sessionCatalogRead]: { id: exact.id } }
        : { ...catalogResourceQuery.parse(input), kind };
      let live: readonly LiveSessionAsset[] | undefined;
      let joined = false;
      if (
        !exact &&
        !query.reviewRequests &&
        query.source === 'host' &&
        authority.liveSessionAssets &&
        (kind === 'agent' || kind === 'skill')
      ) {
        // Keep file targets with the run. Only searchable summaries enter the host's page.
        const contribute: SessionCatalogQuery[typeof sessionCatalogLive] = async (domain) => {
          signal?.throwIfAborted();
          const rows = await authority.liveSessionAssets!(run, domain);
          signal?.throwIfAborted();
          joined = true;
          if (!rows) return [];
          live = live ? [...live, ...rows] : rows;
          return rows.map((row) => liveItem(row, run));
        };
        Object.defineProperty(query, sessionCatalogLive, { value: contribute });
      }
      const pins = new Map(run.binding?.tools.map((pin) => [pin.capability, pin]));
      const pinFor = (tool: ModelToolSpec) => {
        const id = tool.capabilityId ?? tool.id;
        const pin = pins.get(id);
        const op = tool.operation;
        if (op === undefined || pin?.operations?.includes(op)) return pin;
        return run.binding?.tools.find(
          (pin) => pin.capability === id && pin.operations?.includes(op)
        );
      };
      const tools: ModelToolSpec[] = (
        dispatch?.toolCatalog ?? [...pins.keys()].map((id) => ({ id, capabilityId: id }))
      ).filter(
        (tool) =>
          pinFor(tool) &&
          !catalogSearchTools.includes(tool.id) &&
          !catalogDetailTools.includes(tool.id)
      );
      const owns = (item: SessionCatalogItem, tool: ModelToolSpec) => {
        const pin = pinFor(tool);
        return !!pin && sessionCatalogOwnsTool(item, pin, moduleForCapability);
      };
      const operations = catalogOperations(
        kind === 'plugin' || kind === 'mcp' ? query : undefined,
        tools,
        owns,
        (tool) => {
          const pin = pinFor(tool);
          // A multi-operation MCP binding has one display label for the dispatcher.
          if (tool.operation && pin?.operations?.length !== 1) return '';
          const name = pin?.display?.operation;
          return typeof name === 'string' ? name : [name?.zh, name?.en].join(' ');
        },
        (tool) => {
          const pin = pins.get(tool.capabilityId ?? tool.id);
          if (
            !pin ||
            pin.plugin ||
            tool.operation ||
            pin.capability !== tool.id ||
            !pin.capabilityVersion
          )
            return undefined;
          const declared = authority.describeCapability(tool.id);
          if (declared?.version !== pin.capabilityVersion || declared.sideEffectForInput)
            return undefined;
          if (declared.sideEffect === 'none') return true;
          return declared.sideEffect === 'idempotent' ? false : undefined;
        },
        authority.filterDiscoverable
          ? async (names) => {
              const allowed = await authority.filterDiscoverable!(run, names, undefined, live);
              signal?.throwIfAborted();
              return allowed;
            }
          : undefined
      );
      const result = await authority.searchAssets?.(run, query);
      signal?.throwIfAborted();
      if (query.reviewRequests) {
        const reviewUrl = query.source === 'host' && result?.reviewUrl;
        return {
          items: [],
          hasMore: false,
          unavailableSources: result?.unavailableSources ?? ['catalog'],
          ...(reviewUrl ? { reviewUrl } : {}),
          nextAction: reviewUrl
            ? 'Open reviewUrl for the administrator to check the applicant, resource and reason, then explicitly approve or reject in Resource grants. This lookup does not read requests or grant access.'
            : 'No verified review page is available. Ask an enterprise administrator with resource grant permissions to review the request.'
        };
      }
      if (!result) {
        const canLoad = tools.some((tool) => (tool.capabilityId ?? tool.id) === 'tools.load');
        return {
          items: [],
          hasMore: false,
          unavailableSources: ['catalog'],
          nextAction:
            `The catalog is unavailable this turn. Installation status is unknown. Do not retry ${id}. ` +
            (canLoad
              ? 'If you have not already checked, search tools.load once by purpose. If no operation fits, explain the limitation.'
              : 'Use available operations or explain the limitation.')
        };
      }
      if (exact) {
        const [current] = result.items;
        if (
          result.hasMore ||
          result.items.length !== 1 ||
          current?.kind !== kind ||
          current?.id !== exact.id
        )
          return {
            items: [],
            hasMore: false,
            unavailableSources: result.unavailableSources,
            nextAction:
              'No unique visible resource with this ID. Recheck the source and search again.'
          };
        if (exact.revision !== undefined && exact.revision !== current.revision)
          return {
            items: [],
            hasMore: false,
            unavailableSources: result.unavailableSources,
            revisionChanged: true,
            nextAction: 'The revision changed. Search again before using this resource.'
          };
      }
      let items = result.items.filter((row) => row.kind === kind);
      let hasMore = result.hasMore;
      let match: 'partial' | 'operations' | undefined = result.match;
      // Exact reads still need current pins. Older hosts cannot merge before pagination.
      if (
        !joined &&
        query.source === 'host' &&
        authority.liveSessionAssets &&
        (kind === 'agent' || kind === 'skill')
      ) {
        live = await authority.liveSessionAssets(run, kind);
        signal?.throwIfAborted();
        if (!exact && live?.length) {
          const fresh = rankSessionCatalog(
            live.filter((row) => row.kind === kind),
            query.query
          );
          if (
            fresh.rows.length &&
            (fresh.match === 'all' || !items.length || match === 'partial')
          ) {
            if (fresh.match === 'all' && match === 'partial') {
              items = [];
              hasMore = false;
            }
            match = fresh.match === 'partial' ? 'partial' : undefined;
            for (const row of fresh.rows) {
              if (!items.some((item) => item.id === row.id && item.kind === row.kind))
                items.push(liveItem(row, run));
            }
          }
        }
      }
      const detailTarget = () => {
        if (
          exact ||
          query.source !== 'host' ||
          !query.query ||
          isCatalogKindQuery(query.query) ||
          hasMore ||
          items.length > query.limit ||
          match === 'partial' ||
          result.unavailableSources.length
        )
          return;
        const index = catalogReadIndex(items, query.query);
        const single = items[index];
        if (single?.status !== 'ready' || single.kind === 'skill') return;
        const name = catalogReadTool(single.kind);
        return pins.has(name) ? { index, name } : undefined;
      };
      let read = detailTarget();
      // A product can match the words even when it still needs setup. Look for
      // callable operations independently and leave each product's status intact.
      let ranked: string[] = [];
      if (query.query && query.source === 'host' && (kind === 'mcp' || kind === 'plugin')) {
        const findOwners = async () => {
          let inventory = result[sessionCatalogProducts];
          if (!inventory) {
            const all = await authority.searchAssets?.(run, {
              source: 'host',
              limit: 50,
              kind
            });
            signal?.throwIfAborted();
            inventory = all?.items ?? [];
          }
          return inventory.filter(
            (item) => item.kind === kind && item.status === 'ready' && operations.allowsOwner(item)
          );
        };
        // A restricted lookup may only suggest actions owned by a selected product.
        const owners = !items.length && tools.length ? await findOwners() : undefined;
        const scope = tools.filter(
          (tool) =>
            (!owners || operations.candidate(tool)) &&
            (owners ?? items).some((item) => item.status === 'ready' && owns(item, tool))
        );
        ranked = await operations.rank(
          scope,
          items.slice(0, query.limit),
          !items.length || match === 'partial',
          read?.name
        );
        const fitting = ranked.slice(0, defaultToolSearchLimit);
        if (fitting.length && !items.length) {
          const inventory = owners ?? (await findOwners());
          const matched = scope
            .filter((tool) => fitting.includes(tool.id))
            .sort((a, b) => fitting.indexOf(a.id) - fitting.indexOf(b.id));
          items = [
            ...new Set(matched.flatMap((tool) => inventory.filter((item) => owns(item, tool))))
          ];
          match = 'operations';
          read = detailTarget();
        }
      }
      const page = items.slice(0, query.limit);
      const candidates = tools.filter((tool) => {
        const capability = tool.capabilityId ?? tool.id;
        const pin = pins.get(capability);
        return page.some((item) => {
          if (item.status !== 'ready') return false;
          if (item.kind === 'skill' || item.kind === 'agent')
            return (
              isCatalogUseTool(item.kind, capability) ||
              (item.kind === 'agent' && pin?.applicationAgent === item.id)
            );
          return owns(item, tool);
        });
      });
      const visible = await operations.authorize(candidates, read?.name);
      signal?.throwIfAborted();
      const permitted = visible.filter(
        (tool) => !page.some((row) => owns(row, tool)) || operations.compatible(tool)
      );
      const rank = new Map(ranked.map((name, index) => [name, index]));
      const listed = page.map((row): SessionCatalogItem => {
        const {
          providerKey: _providerKey,
          nativeOperations: _nativeOperations,
          read: _read,
          use: _use,
          additionalUses: _additionalUses,
          setup: _setup,
          ...item
        } = row;
        if (item.status !== 'ready') {
          const setup = setupFor(item);
          return setup ? { ...item, setup } : item;
        }
        if (exact && (item.kind === 'mcp' || item.kind === 'plugin')) {
          // An exact lookup has one owner. Only this run's visible operations may be described.
          const offset = 'offset' in exact && typeof exact.offset === 'number' ? exact.offset : 0;
          const detail = operationPage(permitted, offset);
          const names = detail.operations!.map((t) => t.name);
          return {
            ...item,
            detail: { ...item.detail, ...detail },
            ...(names.length ? { use: { tool: 'tools.load' as const, names } } : {})
          };
        }
        const current = live?.find((row) => row.kind === item.kind && row.id === item.id);
        if (current?.file && permitted.some((t) => t.id === catalogUseTools.file))
          return { ...item, use: { tool: catalogUseTools.file, arguments: current.file } };
        const target =
          (!live || !!current) &&
          run.binding?.catalogCandidates?.some((c) => c.kind === item.kind && c.id === item.id);
        if (
          target &&
          item.kind === 'skill' &&
          permitted.some((t) => (t.capabilityId ?? t.id) === catalogUseTools.instructions)
        )
          return { ...item, use: { tool: catalogUseTools.instructions, name: item.id } };
        if (target && permitted.some((t) => (t.capabilityId ?? t.id) === catalogUseTools.consult))
          return { ...item, use: { tool: catalogUseTools.consult } };
        const operations = permitted
          .filter((t) =>
            item.kind === 'agent'
              ? pins.get(t.capabilityId ?? t.id)?.applicationAgent === item.id
              : owns(row, t)
          )
          .map((t) => t.id)
          // The operations that answered the query are the ones to load first.
          .sort((a, b) => (rank.get(a) ?? rank.size) - (rank.get(b) ?? rank.size));
        if (!operations.length) return item;
        const relevant = operations.filter((name) => rank.has(name));
        const initial =
          relevant.length && relevant.length < operations.length
            ? selectToolNames(relevant, permitted)
            : operations.slice(0, firstLoadNames);
        const remaining = operations.filter((name) => !initial.includes(name));
        const load = (names: string[]) => ({
          tool: 'tools.load' as const,
          names
        });
        const additionalUses = [];
        for (let offset = 0; offset < remaining.length; offset += maxLoadNames)
          additionalUses.push(load(remaining.slice(offset, offset + maxLoadNames)));
        return {
          ...item,
          use: load(initial),
          ...(additionalUses.length ? { additionalUses } : {})
        };
      });
      if (read && operations.canRead(read.name) && permitted.length === visible.length) {
        const single = listed[read.index]!;
        single.read = {
          tool: read.name,
          arguments: {
            id: single.id,
            source: query.source,
            ...(single.revision ? { revision: single.revision } : {})
          }
        };
      }
      const setupAction = setupGuidance(listed, result.unavailableSources);
      const mcpAction =
        query.source === 'host' &&
        listed.some((item) => item.kind === 'mcp' && item.status === 'ready' && !item.use)
          ? 'A ready MCP entry without a use action has no callable operation listed for this turn. Search tools.load by purpose to find available operations within the current permissions.'
          : undefined;
      const nextAction =
        match === 'operations'
          ? 'No product text matches these words, but bound operations do. Use the matching operations directly or load missing names with tools.load.'
          : match === 'partial'
            ? 'No entry contains every word. Judge partial matches by their descriptions.'
            : !listed.length && query.query && !result.unavailableSources.length
              ? 'Nothing matches these words. This is not proof that the capability is absent: retry with one or two different words, omit query to list every entry of the kind, use tools.load for a callable operation, or source=market for installable products.'
              : undefined;
      return {
        unavailableSources: result.unavailableSources,
        hasMore: hasMore || items.length > query.limit,
        items: listed,
        ...(match ? { match } : {}),
        ...(nextAction || mcpAction || setupAction
          ? { nextAction: [nextAction, mcpAction, setupAction].filter(Boolean).join(' ') }
          : {})
      };
    }
  };
}

/** Load callable schemas from the host-verified execution binding. */
export function capabilityDiscoveryTool(
  authority: CapabilityDiscoveryCatalog,
  previouslyLoaded?: (runId: string) => Promise<string[]> | undefined,
  moduleForCapability?: (id: string) => string | undefined
): BuiltinToolContribution {
  const searchCap = authority.maxSearchTools ?? maxLoadLimit;
  if (!Number.isSafeInteger(searchCap) || searchCap < 1)
    throw new RangeError('Invalid discovery search limit');
  return {
    id: 'tools.load',
    sideEffect: 'none',
    parallelRead: true,
    streamingRead: true,
    description:
      'Load callable operations for the next step, including creating, revising or testing resources. Pass names for exact tool names or query for the concrete action and object. Search directly; use overview or module alone only when you need an inventory of names. Combine module with query to load matching operations in one call. Call a loaded tool to perform the work. For existing resources and setup status, use the visible search tool for the resource type.',
    schema: z.strictObject({
      overview: z
        .boolean()
        .describe('Count bound operations per module instead of loading definitions.')
        .optional(),
      module: z
        .string()
        .trim()
        .min(1)
        .max(256)
        .describe(
          'Restrict discovery to this module, e.g. project-files or sessions. Alone, lists operation names without loading definitions; combine with query or names to load them.'
        )
        .optional(),
      query: z
        .string()
        .trim()
        .min(1)
        .max(500)
        .describe(
          'Concrete action and object. Operation names are English: keep the user’s words and add the English action word, e.g. "导出文档 export". Returns only the definitions that fit, best first.'
        )
        .optional(),
      names: z
        .array(z.string().min(1))
        .min(1)
        .max(maxLoadNames)
        .describe(
          `Exact callable names or unambiguous MCP operation names. At most ${maxLoadNames} per call.`
        )
        .optional(),
      limit: z
        .number()
        .int()
        .min(1)
        .max(maxLoadLimit)
        .describe(
          `Maximum definitions to return (1-${maxLoadLimit}). Omit it to receive only close matches, at most 5. A size budget applies either way; matches beyond it are listed by name in more.`
        )
        .optional()
    }),
    async run(input, run, _signal, dispatch) {
      if (input['query'] || input['names'] || input['overview'] || input['module']) {
        const allowed = new Set(run.binding!.tools.map((tool) => tool.capability));
        const catalog = (
          dispatch?.toolCatalog ??
          run.binding!.tools.map((tool) => {
            const definition = authority.describeCapability(tool.capability);
            return {
              id: tool.capability,
              capabilityId: tool.capability,
              description: definition?.description ?? JSON.stringify(tool.display ?? {}),
              ...(definition?.inputSchema ? { inputSchema: definition.inputSchema } : {})
            };
          })
        ).filter((tool) => allowed.has(tool.capabilityId ?? tool.id));
        const pins = new Map(run.binding!.tools.map((tool) => [tool.capability, tool]));
        const owner = (tool: (typeof catalog)[number]) => {
          const id = tool.capabilityId ?? tool.id;
          const pin = pins.get(id);
          return (
            moduleForCapability?.(id) ??
            pin?.cordis?.packageKey ??
            pin?.plugin?.provider?.protocol ??
            id.split('.')[0]!
          );
        };
        // Search declared metadata first. Only matching operations cross the live
        // authorization boundary; an unrelated installation never delays a lookup.
        const module = input['module'];
        const scoped =
          typeof module === 'string'
            ? catalog.filter((tool) => {
                const root = owner(tool);
                return (
                  root === module ||
                  (module.startsWith(root + '.') && tool.id.startsWith(module + '.'))
                );
              })
            : catalog;
        const driver = run.driverState;
        // A purpose search ranks against what this Run already holds: loaded
        // definitions do not take a slot from a new match, and the modules in use
        // outrank look-alike names elsewhere. Every pass shares one corpus, so an
        // authorized page keeps the order of the full ranking.
        const purpose = typeof input['query'] === 'string' && !input['names'];
        const held =
          !purpose && !input['names']
            ? []
            : run.executionKind === 'harness'
              ? await previouslyLoaded?.(run.id)?.catch(() => undefined)
              : driver &&
                  typeof driver === 'object' &&
                  'discoveredTools' in driver &&
                  Array.isArray(driver.discoveredTools)
                ? (driver.discoveredTools as string[])
                : undefined;
        _signal?.throwIfAborted();
        const loaded = new Set(held ?? []);
        const inUse = new Set(catalog.filter((tool) => loaded.has(tool.id)).map(owner));
        const ranking = {
          corpus: scoped,
          moduleScoped: !!input['module'],
          owner,
          ...(loaded.size
            ? { loaded, related: (tool: (typeof catalog)[number]) => inUse.has(owner(tool)) }
            : {})
        };
        const given = Array.isArray(input['names']) ? (input['names'] as string[]) : undefined;
        const unknown = given?.filter((name) => resolveToolName(scoped, name) === undefined) ?? [];
        const searchInput = {
          ...(typeof input['query'] === 'string' ? { query: input['query'] } : {}),
          ...(given ? { names: given.filter((name) => !unknown.includes(name)) } : {}),
          ...(typeof input['limit'] === 'number' ? { limit: input['limit'] } : {})
        };
        // Rank once against the complete corpus. Authorization consumes this order
        // without changing the relevance floor or reintroducing schema-only hits.
        const ranked = purpose ? rankToolQuery(scoped, searchInput, ranking) : undefined;
        const matches = ranked
          ? { toolDiscovery: 'catalog-v2' as const, loadedTools: ranked.names, hasMore: false }
          : input['names']
            ? searchToolCatalog(scoped, searchInput, ranking)
            : undefined;
        const byName = new Map(scoped.map((tool) => [tool.id, tool]));
        const matched = matches ? matches.loadedTools.map((id) => byName.get(id)!) : scoped;
        const visible: typeof matched = [];
        const available = new Set<string>();
        const deferred = new Map<string, string>();
        const wanted = purpose
          ? Math.min(
              searchInput.limit ?? defaultToolSearchLimit,
              input['overview'] ? maxLoadLimit : searchCap
            )
          : matched.length;
        let offset = 0;
        while (offset < matched.length && visible.length < wanted) {
          const page = matched.slice(offset, offset + wanted - visible.length);
          const permitted = await authority.filterDiscoverable?.(
            run,
            page.map((tool) => tool.id),
            deferred
          );
          _signal?.throwIfAborted();
          for (const tool of page) {
            if (permitted && !permitted.has(tool.id)) continue;
            available.add(tool.id);
            visible.push(tool);
          }
          offset += page.length;
        }
        // A previous receipt does not establish current access. Recheck held matches
        // before mentioning them, even when a new definition fills the search limit.
        let alreadyLoaded: string[] = [];
        if (ranked?.held && (!visible.length || !input['overview'])) {
          const names = visible.length ? ranked.held.slice(0, wanted) : ranked.held;
          const permitted = await authority.filterDiscoverable?.(run, names, deferred);
          _signal?.throwIfAborted();
          const allowed = names.filter((id) => !permitted || permitted.has(id)).slice(0, wanted);
          if (visible.length) alreadyLoaded = allowed;
          else visible.push(...allowed.map((id) => byName.get(id)!));
        }
        if (matches) matches.hasMore = offset < matched.length;
        if (input['overview']) {
          const counts = new Map<string, number>();
          for (const tool of visible) {
            const module = owner(tool);
            counts.set(module, (counts.get(module) ?? 0) + 1);
          }
          return {
            modules: [...counts]
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([module, operations]) => ({ module, operations }))
          };
        }
        const candidates = visible;
        if (input['module'] && !input['query'] && !input['names'])
          return { module: input['module'], operations: candidates.map((tool) => tool.id) };
        const deferredAction = [...new Set(deferred.values())].join(' ');
        if (searchInput.names && matches) {
          const unavailable = matches.loadedTools.filter((name) => !available.has(name));
          matches.loadedTools = candidates.map((tool) => tool.id);
          const absent = [...unknown, ...unavailable.filter((name) => !deferred.has(name))];
          if (absent.length) {
            const reasons = absent.flatMap((name) => {
              const reason = authority.unavailableReason?.(run, name);
              return reason ? [`Tool unavailable: ${name}. ${reason}`] : [];
            });
            if (!reasons.length) {
              // Only names this Run may use are suggested.
              const near = rankToolQuery(
                scoped,
                { query: absent.join(' ').replace(/[._-]+/g, ' ') },
                { corpus: scoped, owner }
              ).names.filter(
                (name) => !available.has(name) && absent.some((item) => sharesSubject(item, name))
              );
              const page = near.slice(0, defaultToolSearchLimit);
              const permitted = await authority.filterDiscoverable?.(run, page);
              _signal?.throwIfAborted();
              reasons.push(
                toolDiscoveryUnavailableMessage(
                  absent,
                  page.filter((name) => !permitted || permitted.has(name))
                )
              );
            }
            // The other names still load: one wrong name must not cost another request.
            if (!candidates.length && !unavailable.some((name) => deferred.has(name)))
              throw new Error(reasons.join(' '));
            return {
              ...matches,
              nextAction: [...reasons, ...(deferredAction ? [deferredAction] : [])].join(' ')
            };
          }
          if (unavailable.length) return { ...matches, nextAction: deferredAction };
        }
        const found: ReturnType<typeof searchToolCatalog> & {
          more?: ReturnType<typeof unloadedTools>;
        } = purpose
          ? {
              toolDiscovery: 'catalog-v2' as const,
              loadedTools: selectToolNames(
                candidates.map((tool) => tool.id),
                candidates,
                searchInput.limit
              ),
              hasMore: matches?.hasMore ?? false
            }
          : (matches ?? searchToolCatalog(candidates, searchInput, ranking));
        const kept = new Set(found.loadedTools);
        const more = unloadedTools(candidates.filter((tool) => !kept.has(tool.id)));
        if (more.length) {
          found.hasMore = true;
          found.more = more;
        }
        const firstMatch = ranked?.names[0];
        const firstDeferral = firstMatch && deferred.get(firstMatch);
        if (firstDeferral) return { ...found, nextAction: firstDeferral };
        if (!found.loadedTools.length)
          return {
            ...found,
            nextAction:
              deferredAction ||
              'No matching operation is loaded. Do not repeat the same search. ' +
                (module ? 'Omit module if you have not checked other modules. ' : '') +
                'Continue with the supplied material or equivalent authorized tools. Check the resource catalog only if available and not already checked. Otherwise explain the limitation.'
          };
        const single = found.loadedTools.length === 1 ? found.loadedTools[0] : undefined;
        const repeats = found.loadedTools.filter((name) => loaded.has(name));
        if (repeats.length || alreadyLoaded.length) {
          const repeat = single && repeats.length ? single : undefined;
          const required = repeat && byName.get(repeat)?.inputSchema?.['required'];
          return {
            ...found,
            alreadyLoaded: [...alreadyLoaded, ...repeats],
            ...(repeat ? { nextTool: repeat } : {}),
            ...(Array.isArray(required) &&
            required.length &&
            required.every((key) => typeof key === 'string')
              ? { required }
              : {}),
            nextAction:
              'These operations are available now. Do not reload them. Call a matching operation only if you have its required inputs. If none fits, use another authorized source or explain the limitation.'
          };
        }
        const query =
          typeof input['query'] === 'string' ? input['query'].trim().toLowerCase() : undefined;
        if (
          single &&
          (Array.isArray(input['names']) ||
            single.toLowerCase() === query ||
            query?.match(/[\p{L}\p{N}]+/gu)?.includes(single.toLowerCase().split('.').at(-1)!))
        )
          return { ...found, nextTool: single, nextAction: 'Use this loaded operation.' };
        if (more.length)
          return {
            ...found,
            nextAction:
              'The closest definitions are loaded. Load an operation listed in more by its exact name only when none of them fits.'
          };
        if (single && found.hasMore)
          return {
            ...found,
            nextAction: 'The matching operation is loaded. Additional matches are optional.'
          };
        return { ...found };
      }
      const available = await authority.filterDiscoverable?.(
        run,
        run.binding!.tools.map((tool) => tool.capability)
      );
      _signal?.throwIfAborted();
      return {
        tools: run
          .binding!.tools.filter((tool) => !available || available.has(tool.capability))
          .map(({ capability, capabilityVersion }) => ({
            id: capability,
            version: capabilityVersion
          }))
      };
    }
  };
}
