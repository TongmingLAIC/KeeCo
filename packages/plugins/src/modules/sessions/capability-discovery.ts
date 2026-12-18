import { z } from 'zod';
import {
  rankSessionCatalog,
  sessionCatalogQuery,
  type SessionCatalogQuery,
  type SessionCatalogItem,
  type SessionCatalogResult
} from '@keeco/contracts';
import type { BoundTool, RunRecord, ToolCapability } from '@keeco/agent-runtime';
import type { BuiltinToolContribution } from '../types.js';
import {
  defaultToolSearchLimit,
  rankToolQuery,
  searchToolCatalog,
  selectToolNames,
  toolDiscoveryUnavailableMessage
} from './discovery.js';

export interface CapabilityDiscoveryCatalog {
  /** Per-search declaration cap. Exact names and inventory listings are independent. */
  maxSearchTools?: number;
  searchAssets?(
    run: RunRecord,
    query: SessionCatalogQuery
  ): Promise<SessionCatalogResult | undefined>;
  liveSessionAssets?(run: RunRecord): Promise<
    | readonly {
        kind: 'agent' | 'skill';
        id: string;
        name: string;
        description: string;
        file?: { path: string; expectedVersion: number };
      }[]
    | undefined
  >;
  describeCapability(id: string): ToolCapability | null;
  filterDiscoverable?(
    run: RunRecord,
    ids: readonly string[],
    deferred?: Map<string, string>
  ): Promise<ReadonlySet<string>>;
  unavailableReason?(run: RunRecord, id: string): string | undefined;
}

const maxLoadNames = 20;
/** A product's first recommended load. Every loaded definition is resent with each
 * later model request, so a large product is opened a few operations at a time. */
const firstLoadNames = 8;
/** Matches agent.result's page cap so a limit asked for one discovery tool is valid on the other. */
const maxLoadLimit = 50;

export function sessionCatalogOwnsTool(
  item: SessionCatalogItem,
  pin: BoundTool,
  moduleForCapability?: (id: string) => string | undefined
): boolean {
  if (item.kind !== 'plugin' && item.kind !== 'mcp') return false;
  const installationId =
    pin.sessionPlugin && 'installationId' in pin.sessionPlugin
      ? pin.sessionPlugin.installationId
      : pin.plugin?.installationId;
  // Sibling installations of a package may belong to different accounts.
  if (installationId) return installationId === item.id;
  const module = moduleForCapability?.(pin.capability);
  return (
    !!item.providerKey &&
    (pin.cordis?.packageKey === item.providerKey ||
      pin.sessionPluginProduct?.packageKey === item.providerKey ||
      !!item.nativeOperations?.includes(pin.capability) ||
      (!!module && !!item.nativeOperations?.some((name) => moduleForCapability?.(name) === module)))
  );
}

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

function setupGuidance(items: SessionCatalogItem[], sources: string[]) {
  const actions = new Set(items.map((item) => item.setup));
  const hints = [
    actions.has('contact-admin') &&
      'For contact-admin, name the needed resource. Guide the user to select only that resource, check the purpose and submit the access request card if shown. Otherwise ask an enterprise administrator for access. A chat confirmation cannot grant enterprise access.',
    actions.has('manage-grant') &&
      'For manage-grant, guide the administrator to review the request for this account in Resource grants via the card or supplied grantUrl. Confirm the applicant and resource before approval. Never grant access yourself.',
    items.some(
      (item) => item.setup && item.setup !== 'contact-admin' && item.setup !== 'manage-grant'
    ) &&
      'For a required item with setup, give its name, current status and supplied url, and guide the user to the indicated action. Recheck after the change before trying to use it.',
    items.some((item) => item.status === 'listed') &&
      'A market listing does not establish installation or access. Check the host catalog for current state.',
    (sources.length || items.some((item) => item.status === 'unavailable')) &&
      'A missing source or unavailable item does not establish installation, enablement or permission. Report uncertainty for affected items.'
  ];
  return hints.filter(Boolean).join(' ');
}

/** Visible products are descriptive, including products outside this Run's authority. */
export function productCatalogTool(
  authority: CapabilityDiscoveryCatalog,
  moduleForCapability?: (id: string) => string | undefined
): BuiltinToolContribution {
  return {
    id: 'catalog.search',
    description:
      'Find MCP connections, plugins, skills or agents by name or purpose. Check host status before declaring a resource missing. Follow use for callable operations. For a blocked resource explain its status and guide the user through setup. Use source=market for listings. Results grant no execution authority.',
    sideEffect: 'none',
    schema: sessionCatalogQuery,
    async run(input, run, signal, dispatch) {
      const query = sessionCatalogQuery.parse(input);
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
      const pins = new Map(run.binding?.tools.map((pin) => [pin.capability, pin]));
      const tools = (
        dispatch?.toolCatalog ?? [...pins.keys()].map((id) => ({ id, capabilityId: id }))
      ).filter((tool) => pins.has(tool.capabilityId ?? tool.id));
      if (!result) {
        const canLoad = tools.some((tool) => (tool.capabilityId ?? tool.id) === 'tools.load');
        return {
          items: [],
          hasMore: false,
          unavailableSources: ['catalog'],
          nextAction:
            'The catalog is unavailable this turn. Installation status is unknown. Do not retry catalog.search. ' +
            (canLoad
              ? 'If you have not already checked, search tools.load once by purpose. If no operation fits, explain the limitation.'
              : 'Use available operations or explain the limitation.')
        };
      }
      const live = query.source === 'host' ? await authority.liveSessionAssets?.(run) : undefined;
      signal?.throwIfAborted();
      let items = [...result.items];
      let hasMore = result.hasMore;
      let match: 'partial' | 'operations' | undefined = result.match;
      // Live session assets follow the host's match rule. Complete matches replace
      // approximate ones, and an approximate row never joins complete matches.
      const fresh = rankSessionCatalog(
        (live ?? []).filter((row) => !query.kind || row.kind === query.kind),
        query.query
      );
      if (fresh.rows.length && (fresh.match === 'all' || !items.length || match === 'partial')) {
        if (fresh.match === 'all' && match === 'partial') {
          items = [];
          hasMore = false;
        }
        match = fresh.match === 'partial' ? 'partial' : undefined;
        for (const row of fresh.rows) {
          if (items.some((item) => item.id === row.id && item.kind === row.kind)) continue;
          items.push({
            kind: row.kind,
            id: row.id,
            name: row.name,
            description: row.description,
            status: 'ready',
            url: row.file
              ? '/session/' + encodeURIComponent(run.input.sessionContext!.sessionId)
              : '/market/' + (row.kind === 'agent' ? 'agents' : 'skills')
          });
        }
      }
      const owns = (item: SessionCatalogItem, tool: (typeof tools)[number]) => {
        const pin = pins.get(tool.capabilityId ?? tool.id);
        return !!pin && sessionCatalogOwnsTool(item, pin, moduleForCapability);
      };
      // A product can match the words even when it still needs setup. Look for
      // callable operations independently and leave each product's status intact.
      const fitting: string[] = [];
      let ranked: string[] = [];
      if (
        query.query &&
        query.source === 'host' &&
        query.kind !== 'skill' &&
        query.kind !== 'agent'
      ) {
        ranked = rankToolQuery(tools, { query: query.query }).names;
        // Denied candidates leave room for the next comparable matches. The
        // relevance threshold comes from the whole ranking and stays fixed.
        for (
          let offset = 0;
          offset < ranked.length && fitting.length < defaultToolSearchLimit;
          offset += defaultToolSearchLimit
        ) {
          const page = ranked.slice(offset, offset + defaultToolSearchLimit);
          const allowed = await authority.filterDiscoverable?.(run, page);
          signal?.throwIfAborted();
          fitting.push(
            ...page
              .filter((id) => !allowed || allowed.has(id))
              .slice(0, defaultToolSearchLimit - fitting.length)
          );
        }
        if (fitting.length && !items.length) {
          const { query: _words, ...unfiltered } = query;
          const all = await authority.searchAssets?.(run, { ...unfiltered, limit: 50 });
          signal?.throwIfAborted();
          const matched = tools.filter((tool) => fitting.includes(tool.id));
          items = (all?.items ?? []).filter(
            (item) => item.status === 'ready' && matched.some((tool) => owns(item, tool))
          );
          match = 'operations';
        }
      }
      const page = items.slice(0, query.limit);
      const candidates = tools.filter((tool) => {
        const capability = tool.capabilityId ?? tool.id;
        const pin = pins.get(capability);
        return page.some((item) => {
          if (item.status !== 'ready') return false;
          if (item.kind === 'skill')
            return ['skill.read', 'catalog.consult', 'workspace.files.read'].includes(capability);
          if (item.kind === 'agent')
            return capability === 'catalog.consult' || pin?.applicationAgent === item.id;
          return owns(item, tool);
        });
      });
      const visible = candidates.length
        ? await authority.filterDiscoverable?.(
            run,
            candidates.map((tool) => tool.id)
          )
        : undefined;
      signal?.throwIfAborted();
      const permitted = candidates.filter((tool) => !visible || visible.has(tool.id));
      const rank = new Map(ranked.map((name, index) => [name, index]));
      const listed = page.map((row): SessionCatalogItem => {
        const {
          providerKey: _providerKey,
          nativeOperations: _nativeOperations,
          use: _use,
          additionalUses: _additionalUses,
          setup: _setup,
          ...item
        } = row;
        if (item.status !== 'ready') {
          const setup = setupFor(item);
          return setup ? { ...item, setup } : item;
        }
        const current = live?.find((row) => row.kind === item.kind && row.id === item.id);
        if (current?.file && permitted.some((t) => t.id === 'workspace.files.read'))
          return { ...item, use: { tool: 'workspace.files.read', arguments: current.file } };
        const target =
          (!live || !!current) &&
          run.binding?.catalogCandidates?.some((c) => c.kind === item.kind && c.id === item.id);
        if (
          target &&
          item.kind === 'skill' &&
          permitted.some((t) => (t.capabilityId ?? t.id) === 'skill.read')
        )
          return { ...item, use: { tool: 'skill.read', name: item.id } };
        if (target && permitted.some((t) => (t.capabilityId ?? t.id) === 'catalog.consult'))
          return { ...item, use: { tool: 'catalog.consult' } };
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
      const owned = new Set(
        listed.flatMap((item) =>
          item.use?.tool === 'tools.load'
            ? [item.use, ...(item.additionalUses ?? [])].flatMap((use) => use.names)
            : []
        )
      );
      const unowned = selectToolNames(
        fitting.filter(
          (id) =>
            !owned.has(id) && (!visible || visible.has(id) || !candidates.some((t) => t.id === id))
        ),
        tools
      );
      const operationAction =
        'Bound operations also match these words. Load the listed operations with tools.load when they fit the task.';
      const setupAction = setupGuidance(listed, result.unavailableSources);
      const mcpAction =
        query.source === 'host' &&
        listed.some((item) => item.kind === 'mcp' && item.status === 'ready' && !item.use)
          ? 'A ready MCP entry without a use action has no callable operation listed for this turn. Search tools.load by purpose to find available operations within the current permissions.'
          : undefined;
      const nextAction =
        match === 'operations'
          ? 'No product text matches these words, but bound operations do. Load the listed operations with tools.load to do the work; a product is listed when it owns them.'
          : match === 'partial'
            ? 'No entry contains every word; these share some of them. Judge each by its description before using or dismissing it.' +
              (unowned.length ? ' ' + operationAction : '')
            : unowned.length
              ? operationAction
              : !listed.length && query.query && !result.unavailableSources.length
                ? 'Nothing matches these words. This is not proof that the capability is absent: retry with one or two different words, omit query to list every entry of the kind, use tools.load for a callable operation, or source=market for installable products.'
                : undefined;
      return {
        unavailableSources: result.unavailableSources,
        hasMore: hasMore || items.length > query.limit,
        items: listed,
        ...(match ? { match } : {}),
        ...(unowned.length ? { operations: { tool: 'tools.load' as const, names: unowned } } : {}),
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
    streamingRead: true,
    description:
      'Load callable operations for the next step, including creating, revising or testing resources. Pass names for exact tool names or query for the concrete action and object. Search directly; use overview or module alone only when you need an inventory of names. Combine module with query to load matching operations in one call. Call a loaded tool to perform the work. Use catalog.search to find existing products or resources and their installation status.',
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
          `Maximum definitions to return (1-${maxLoadLimit}). Omit it to receive only close matches, at most 5.`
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
        let knownRead: Promise<string[] | undefined> | undefined;
        const readKnown = () =>
          (knownRead ??= Promise.resolve(
            run.executionKind === 'harness'
              ? previouslyLoaded?.(run.id)?.catch(() => undefined)
              : driver &&
                  typeof driver === 'object' &&
                  'discoveredTools' in driver &&
                  Array.isArray(driver.discoveredTools)
                ? (driver.discoveredTools as string[])
                : undefined
          ));
        // A purpose search ranks against what this Run already holds: loaded
        // definitions do not take a slot from a new match, and the modules in use
        // outrank look-alike names elsewhere. Every pass shares one corpus, so an
        // authorized page keeps the order of the full ranking.
        const held = typeof input['query'] === 'string' && !input['names'] ? await readKnown() : [];
        _signal?.throwIfAborted();
        const loaded = new Set(held ?? []);
        const inUse = new Set(catalog.filter((tool) => loaded.has(tool.id)).map(owner));
        const ranking = {
          corpus: scoped,
          owner,
          ...(loaded.size
            ? { loaded, related: (tool: (typeof catalog)[number]) => inUse.has(owner(tool)) }
            : {})
        };
        const purpose = typeof input['query'] === 'string' && !input['names'];
        const searchInput = {
          ...(typeof input['query'] === 'string' ? { query: input['query'] } : {}),
          ...(Array.isArray(input['names']) ? { names: input['names'] as string[] } : {}),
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
        if (ranked && !visible.length && loaded.size) {
          const heldNames = rankToolQuery(scoped, searchInput, {
            corpus: scoped,
            owner,
            ...(ranking.related ? { related: ranking.related } : {})
          }).names.filter((id) => loaded.has(id));
          const permitted = heldNames.length
            ? await authority.filterDiscoverable?.(run, heldNames, deferred)
            : undefined;
          _signal?.throwIfAborted();
          visible.push(
            ...heldNames
              .filter((id) => !permitted || permitted.has(id))
              .slice(0, wanted)
              .map((id) => byName.get(id)!)
          );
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
          if (unavailable.length && unavailable.every((name) => deferred.has(name)))
            return {
              ...matches,
              loadedTools: candidates.map((tool) => tool.id),
              nextAction: deferredAction
            };
          for (const name of unavailable) {
            const reason = authority.unavailableReason?.(run, name);
            if (reason) throw new Error(`Tool unavailable: ${name}. ${reason}`);
          }
          if (unavailable.length) throw new Error(toolDiscoveryUnavailableMessage);
        }
        const found = purpose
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
        found.hasMore ||= candidates.length > found.loadedTools.length;
        const firstMatch = ranked?.names[0];
        const firstDeferral = firstMatch && deferred.get(firstMatch);
        if (firstDeferral) return { ...found, nextAction: firstDeferral };
        if (!found.loadedTools.length)
          return {
            ...found,
            nextAction:
              deferredAction ||
              'No matching operation is loaded. Continue with the supplied material or equivalent authorized general tools. If a required operation is missing, check the catalog only if available and not already checked. Otherwise explain the limitation.'
          };
        const single = found.loadedTools.length === 1 ? found.loadedTools[0] : undefined;
        const query =
          typeof input['query'] === 'string' ? input['query'].trim().toLowerCase() : undefined;
        if (
          single &&
          (Array.isArray(input['names']) ||
            single.toLowerCase() === query ||
            query?.match(/[\p{L}\p{N}]+/gu)?.includes(single.toLowerCase().split('.').at(-1)!))
        )
          return { ...found, nextTool: single, nextAction: 'Use this loaded operation directly.' };
        const known = await readKnown();
        _signal?.throwIfAborted();
        if (known && found.loadedTools.every((name) => known.includes(name)))
          return {
            ...found,
            nextAction:
              'These definitions were already loaded. Use the matching operation now. Search again only for a specific missing capability.'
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
