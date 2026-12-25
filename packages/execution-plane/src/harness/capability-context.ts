import type { ExecutionBinding } from '@keeco/agent-runtime';
import {
  catalogSearchTool,
  catalogSearchTools,
  rankSessionCatalog,
  type SessionCatalogItem,
  type SessionCatalogSearchRow
} from '@keeco/contracts';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import type { AssembledContext } from '@keeco/harness/runtime/context';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { sessionCatalogOwnsTool } from '@keeco/plugin-platform/composition/portable';

const sections = {
  skill: 'available_skills',
  mcp: 'available_mcp_servers',
  plugin: 'available_plugins'
} as const;

export type CapabilityEntry = Pick<SessionCatalogItem, 'id' | 'name' | 'description'> &
  Pick<SessionCatalogSearchRow, 'keywords'> & { kind: keyof typeof sections };

export function boundProductSummaries(
  products: readonly SessionCatalogItem[],
  binding: Pick<ExecutionBinding, 'tools'>,
  registered: readonly ToolDefinition[]
): CapabilityEntry[] {
  return products.flatMap((item) => {
    const { kind, id, name } = item;
    if ((kind !== 'mcp' && kind !== 'plugin') || item.status !== 'ready') return [];
    const pins = binding.tools.filter((pin) => sessionCatalogOwnsTool(item, pin));
    if (!pins.length) return [];
    let description = item.description;
    if (kind === 'mcp') {
      const operations = registered.filter(({ executionPin }) =>
        pins.some(
          (pin) =>
            pin.capability === executionPin?.capability &&
            executionPin.operation !== undefined &&
            pin.operations.includes(executionPin.operation)
        )
      );
      if (!operations.length) return [];
      if (!description.trim() || description.trim().toLowerCase() === name.trim().toLowerCase())
        description =
          operations.find((tool) => tool.sideEffect === 'none')?.description ??
          operations[0]!.description;
    }
    return [{ kind, id, name, description }];
  });
}

export function searchableProducts(products: CapabilityEntry[], tools: ReadonlySet<string>) {
  return tools.has('tools.load')
    ? products.filter((item) => tools.has(catalogSearchTool(item.kind)))
    : [];
}

const maxCatalogBytes = 6 * 1024;
const maxDescriptionCharacters = 96;
const capabilityGuidance =
  'If an answer depends on information the user or project already has, check the available capabilities below for a relevant source before searching generic locations or asking where the information is.';

export function capabilityContexts(
  entries: readonly CapabilityEntry[],
  query?: string,
  preferred?: CapabilityEntry,
  tools?: ReadonlySet<string>,
  /** Keep the listing the same for every request, and name what this one may need apart from it. */
  fixed = false
): AssembledContext[] {
  if (fixed) {
    const listing = capabilityContexts(entries, undefined, undefined, tools);
    const relevant = matchingCapabilities(entries, listing, query, preferred);
    return relevant ? [...listing, relevant] : listing;
  }
  const groups = (Object.keys(sections) as CapabilityEntry['kind'][]).map((kind) => {
    const tag = sections[kind];
    const items = [
      ...new Map(entries.filter((row) => row.kind === kind).map((row) => [row.id, row])).values()
    ];
    const occurrences = new Map<string, number>();
    for (const item of items) {
      const name = item.name.trim().toLowerCase();
      occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
    }
    const { rows: ranked } = rankSessionCatalog(items, query?.slice(0, 500));
    const matched = new Set(ranked.map((row) => row.id));
    const ordered = [
      ...ranked,
      ...rankSessionCatalog(items, undefined).rows.filter((row) => !matched.has(row.id))
    ];
    if (preferred?.kind === kind) {
      const index = ordered.findIndex((item) => item.id === preferred.id);
      if (index > 0) ordered.unshift(...ordered.splice(index, 1));
    }
    const pending = ordered.flatMap((item) => {
      const name = item.name.trim();
      const label =
        name && name.length <= 500 && occurrences.get(name.toLowerCase()) === 1 ? name : item.id;
      if (!label || label.length > 500) return [];
      const description = Array.from(item.description.replace(/\s+/g, ' ').trim())
        .slice(0, maxDescriptionCharacters)
        .join('');
      return [JSON.stringify({ name: label, description })];
    });
    return { tag, pending, rows: [] as string[] };
  });

  const searches = catalogSearchTools.filter((name) => tools?.has(name));
  const loaders = [
    groups[0]!.pending.length ? 'Read a matching Skill by name with skill.read.' : '',
    searches.length
      ? `Check missing resources by name with the matching search (${searches.join(', ')}). Explain the confirmed status and guide setup using the supplied link or request card. For enterprise administrator review use the relevant search with reviewRequests=true. Only a human can submit or approve. Never infer permission from a listing. After a change verify access again.`
      : ''
  ].filter(Boolean);
  const guidance = [entries.length && capabilityGuidance, ...loaders].filter(Boolean).join(' ');
  const total = groups.reduce((count, group) => count + group.pending.length, 0);
  // An unlisted capability must not read as a missing one.
  const omission = (count: number) =>
    ` ${count} more are available but not listed below. Look them up with ${
      searches.length ? 'the searches above or ' : ''
    }tools.load before concluding that one is missing.`;
  let remaining = maxCatalogBytes - utf8ByteLength(guidance) - utf8ByteLength(omission(total)) - 2;
  for (let index = 0; groups.some((group) => index < group.pending.length); index++) {
    for (const group of groups) {
      const row = group.pending[index];
      if (!row) continue;
      const added = utf8ByteLength(row) + (group.rows.length ? 1 : group.tag.length + 7);
      if (added > remaining) continue;
      group.rows.push(row);
      remaining -= added;
    }
  }
  const omitted = total - groups.reduce((count, group) => count + group.rows.length, 0);
  const catalogs = groups.flatMap(({ tag, rows }) =>
    rows.length
      ? [{ name: tag, interpolate: false, text: '{"' + tag + '":[' + rows.join(',') + ']}' }]
      : []
  );
  return catalogs.length || searches.length
    ? [
        {
          name: 'session_capabilities',
          interpolate: false,
          text: guidance + (omitted ? omission(omitted) : '')
        },
        ...catalogs
      ]
    : [];
}

/** Unlisted entries that match the request, and the one a strategy prefers. */
function matchingCapabilities(
  entries: readonly CapabilityEntry[],
  listing: readonly AssembledContext[],
  query: string | undefined,
  preferred: CapabilityEntry | undefined
): AssembledContext | undefined {
  const listed = listing.map((context) => context.text).join('\n');
  const unlisted = entries.filter((entry) => !listed.includes(JSON.stringify(entry.name.trim())));
  const matches = query ? rankSessionCatalog(unlisted, query.slice(0, 500)).rows.slice(0, 5) : [];
  const names = new Set([
    ...(preferred ? [preferred.name] : []),
    ...matches.map((entry) => entry.name)
  ]);
  return names.size
    ? {
        name: 'matching_capabilities',
        interpolate: false,
        text: `Capabilities that match this request: ${JSON.stringify([...names])}`
      }
    : undefined;
}
