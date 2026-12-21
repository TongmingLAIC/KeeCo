import {
  catalogAssetKind,
  catalogDetailTools,
  catalogDiscoveryTools,
  catalogReadTool,
  catalogSearchTool,
  isCatalogKindQuery,
  type SessionCatalogItem
} from '@keeco/contracts';

function toolName(name: unknown): name is string {
  return typeof name === 'string' && !!name && name.length <= 256;
}

/** Other setup suggestions do not make a uniquely named ready resource ambiguous. */
export function catalogReadIndex(items: readonly SessionCatalogItem[], query: string) {
  if (items.length === 1) return 0;
  const name = query.trim().normalize('NFKC').toLowerCase();
  let found = -1;
  for (const [index, item] of items.entries()) {
    const exact =
      item?.id === query.trim() ||
      (typeof item?.name === 'string' && item.name.normalize('NFKC').toLowerCase() === name);
    if (!exact && item?.status !== 'ready') continue;
    if (!exact || item?.status !== 'ready' || found !== -1) return -1;
    found = index;
  }
  return found;
}

/** Reconstruct only explicit next steps. A listing, free text and secondary
 * operation pages never request a load, including when replaying a receipt. */
export function catalogFollowupNames(
  source: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>
): string[] {
  const detail = catalogDetailTools.includes(source);
  const key = args[detail ? 'id' : 'query'];
  if (
    !catalogDiscoveryTools.includes(source) ||
    typeof key !== 'string' ||
    !key.trim() ||
    (!detail && isCatalogKindQuery(key)) ||
    (args.source !== undefined && args.source !== 'host') ||
    args.reviewRequests ||
    !Array.isArray(result.items) ||
    (detail && result.items.length !== 1) ||
    result.hasMore !== false ||
    result.match === 'partial' ||
    !Array.isArray(result.unavailableSources) ||
    result.unavailableSources.length
  )
    return [];
  const item = result.items[catalogReadIndex(result.items, key)] as SessionCatalogItem;
  if (
    item?.status !== 'ready' ||
    item.setup ||
    typeof item.id !== 'string' ||
    !item.id ||
    !catalogAssetKind.options.includes(item.kind)
  )
    return [];
  const matches = detail
    ? catalogReadTool(item.kind) === source &&
      key === item.id &&
      (args.revision === undefined || args.revision === item.revision)
    : source === 'catalog.search'
      ? (!args.kind || item.kind === args.kind) &&
        (!args.kinds || (Array.isArray(args.kinds) && args.kinds.includes(item.kind)))
      : catalogSearchTool(item.kind) === source;
  if (!matches) return [];
  const { kind, id, read, revision } = item;
  const use = result.items.length === 1 ? item.use : undefined;
  const names =
    use?.tool === 'tools.load' && Array.isArray(use.names)
      ? [
          ...new Set(
            use.names.filter((name) => toolName(name) && !catalogDetailTools.includes(name))
          )
        ]
      : [];
  if (
    (use?.tool === 'skill.read' && kind === 'skill' && use.name === id) ||
    (use?.tool === 'workspace.files.read' && kind === 'skill') ||
    (use?.tool === 'catalog.consult' && (kind === 'agent' || kind === 'skill'))
  )
    names.push(use.tool);
  if (
    !detail &&
    read?.tool === catalogReadTool(kind) &&
    catalogDetailTools.includes(read.tool) &&
    read.arguments?.source === 'host' &&
    read.arguments.id === id &&
    read.arguments.revision === revision
  ) {
    // Keep the first useful operation ahead of optional metadata in the shared budget.
    names.splice(1, 0, read.tool);
  }
  return names;
}

/** The ledger stores native receipts, not grants. Restore names only from the
 * pinned discovery entry point and, for automatic loads, its own offered action. */
export function nativeDiscoveryNames(
  source: string,
  intent:
    | {
        notDispatched?: unknown;
        executionPin?: { capability?: unknown; operation?: unknown };
        arguments?: Record<string, unknown>;
        sideEffect?: unknown;
      }
    | undefined,
  result: unknown
): string[] {
  const pin = intent?.executionPin;
  if (
    !intent ||
    'notDispatched' in intent ||
    !pin ||
    pin.capability !== source ||
    'operation' in pin ||
    !result ||
    typeof result !== 'object'
  )
    return [];
  const value = result as Record<string, unknown>;
  if (value.toolDiscovery !== 'catalog-v2' || !Array.isArray(value.loadedTools)) return [];
  const loaded = value.loadedTools.filter(toolName);
  if (source === 'tools.load') return loaded;
  if (
    intent.sideEffect !== 'none' ||
    !intent.arguments ||
    loaded.length !== value.loadedTools.length
  )
    return [];
  const offered = new Set(catalogFollowupNames(source, intent.arguments, value));
  return loaded.every((name) => offered.has(name)) ? loaded : [];
}
