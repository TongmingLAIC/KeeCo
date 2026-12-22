import {
  capabilityRelevanceFloor,
  capabilityTerm,
  catalogAssetKind,
  catalogKindWords,
  catalogDetailTools,
  catalogReadTool,
  catalogSearchTool,
  catalogSearchTools,
  createCapabilityScorer,
  sameOwnerBoost,
  translatedCapabilityNames
} from '@keeco/contracts';
import type { ModelToolSpec } from '@keeco/agent-runtime';

export const defaultToolSearchLimit = 5;
export const defaultToolSearchBytes = 10_000;
export const toolDiscoveryUnavailableMessage =
  'Only tools currently available for this run can be discovered. Use query for a purpose or an ambiguous short name.';

/** A purpose search can return a single oversized match. An automatic load
 * must stay within budget, leaving oversized operations available by name. */
export function selectToolNames(
  names: readonly string[],
  tools: readonly ModelToolSpec[],
  limit?: number | 'automatic'
): string[] {
  if (typeof limit === 'number') return names.slice(0, limit);
  const byName = new Map(tools.map((tool) => [tool.id, tool]));
  const selected: string[] = [];
  let bytes = 0;
  let operationsFull = false;
  for (const name of names) {
    const detail = limit === 'automatic' && catalogDetailTools.includes(name);
    if (operationsFull && !detail) continue;
    const tool = byName.get(name);
    if (!tool) continue;
    const size = new TextEncoder().encode(
      JSON.stringify({
        name,
        description: tool.description ?? '',
        parameters: tool.inputSchema ?? {}
      })
    ).length;
    if ((selected.length || limit === 'automatic') && bytes + size > defaultToolSearchBytes) {
      if (limit !== 'automatic') break;
      // An oversized operation still permits its small, independent detail definition and vice versa.
      if (!detail) operationsFull = true;
      continue;
    }
    selected.push(name);
    bytes += size;
    if (selected.length === defaultToolSearchLimit) break;
  }
  return selected;
}

export interface ToolSearchContext {
  moduleScoped?: boolean;
  /** A fallback can turn a single operation into a product recommendation and automatic load. */
  catalogFallback?: boolean;
  /** Catalog used for term rarity. Defaults to the searched tools; pass the whole
   * catalog when ranking a subset so a filtered page keeps the same order. */
  corpus?: readonly ModelToolSpec[];
  /** Definitions this Run already holds. They rank normally but never occupy a
   * result slot while a comparable new match exists. */
  loaded?: ReadonlySet<string>;
  /** Tools owned by a module this Run already works with. A tie-breaker, never a filter. */
  related?: (tool: ModelToolSpec) => boolean;
  /** Owning module of a tool. Defaults to the first segment of its name. */
  owner?: (tool: ModelToolSpec) => string;
}

const RELATED_BOOST = 1.25;
function indexTool(tool: ModelToolSpec) {
  const name = [tool.id, tool.operation].filter(Boolean).join(' ').toLowerCase();
  return {
    name,
    nameTokens: new Set(name.split(/[^\p{L}\p{N}]+/u)),
    description: (tool.description ?? '').toLowerCase(),
    schema: JSON.stringify(tool.inputSchema ?? {}).toLowerCase()
  };
}

const sessionSource = /会话|聊天记录|对话记录|\b(?:sessions?|chat history)\b/iu;

export function publicWebLookup(query: string): 'search' | 'fetch' | undefined {
  if (
    sessionSource.test(query) ||
    /本地|聊天|对话|工作区|项目文件|我的消息|收件箱|离线|(?:不要|不用|禁止|无需|别)(?:联网|上网|搜索|访问|打开链接)|\b(?:local|workspace|files?|chats?|inbox|offline|no web search|(?:do not|don't) (?:browse|search|open|fetch|use the web))\b/iu.test(
      query
    )
  )
    return;
  if (/https?:\/\//iu.test(query)) return 'fetch';
  if (
    /新闻(?!稿)|实时(?:资讯|行情)|最新消息|有消息[吗么]|(?:上网|网络|联网|网页)(?:检索|搜|查)|\b(?:news|(?:web|internet|online)[ ._-]+search|search (?:the )?(?:web|internet|online)|latest updates?)\b/iu.test(
      query
    )
  )
    return 'search';
}

function lookupSources(query: string) {
  if (sessionSource.test(query) && /搜索|检索|查找|查询|\bsearch\b/iu.test(query))
    return ['session.search'];
  const lookup = publicWebLookup(query);
  if (lookup === 'fetch') return ['web.fetch', 'browser.open'];
  return lookup === 'search' ? ['web.search', 'browser.open'] : [];
}

const resourceSearchIds = new Set([...catalogSearchTools, ...catalogDetailTools]);
const resourceNames = new Map(
  catalogAssetKind.options.flatMap((kind) =>
    catalogKindWords[kind].split(' ').map((term) => [term, kind] as const)
  )
);
const resourceTokens = new RegExp(
  `[a-z0-9]+|${[...resourceNames.keys()].join('|')}|\\p{Script=Han}`,
  'gu'
);
const searchActions = new Set(['search', 'list', 'find', 'discover', 'browse', 'lookup']);
const genericActions = new Set([
  ...searchActions,
  'read',
  'write',
  'create',
  'update',
  'delete',
  'get',
  'open',
  'run',
  'export',
  'import'
]);
function resourceLookups(query: string) {
  const tokens = query.match(resourceTokens) ?? [];
  const kinds = new Set<(typeof catalogAssetKind.options)[number]>();
  let lookup = false;
  let read = false;
  for (const [index, token] of tokens.entries()) {
    const name = resourceNames.get(token);
    if (!name) continue;
    kinds.add(name);
    // An action next to one resource can govern a list of kinds. Co-occurrence
    // elsewhere in a long task alone does not request discovery.
    const nearby = tokens.slice(Math.max(0, index - 4), index + 5);
    read ||=
      nearby.some((word) => ['read', 'inspect', 'describe', 'detail', 'details'].includes(word)) ||
      /读取|详情|详细信息/.test(nearby.join(''));
    lookup ||=
      nearby.some((word) => searchActions.has(word)) ||
      [...translatedCapabilityNames(nearby.join(''))].some((word) => searchActions.has(word));
  }
  if (lookup) return [...kinds].map(catalogSearchTool);
  return read ? [...kinds].map(catalogReadTool) : [];
}

function describesSubject(
  description: string,
  query: ReadonlySet<string>,
  subjects: ReadonlySet<string>,
  coverage: number
) {
  // Keep references like alarm.set intact so they cannot supply another tool's purpose.
  return description.split(/[.!?]\s+|\n/u).some((sentence) => {
    const words = sentence.match(/[\w-]+(?:\.[\w-]+)*/gu) ?? [];
    const matches = new Set(
      words
        .filter((word) => word.length >= 3)
        .map(capabilityTerm)
        .filter((word) => query.has(word))
    );
    return matches.size > coverage && [...matches].some((word) => subjects.has(word));
  });
}

/** Rank comparable matches before applying a page size or checking live authorization. */
export function rankToolQuery(
  tools: readonly ModelToolSpec[],
  input: { query?: string; limit?: number },
  context: ToolSearchContext = {}
) {
  const query = input.query?.trim().toLowerCase() ?? '';
  const sources = lookupSources(query);
  let corpusTools = context.corpus ?? tools;
  // Resource discovery must not change term rarity or crowd out ordinary operations.
  if (!context.moduleScoped && corpusTools.some((tool) => resourceSearchIds.has(tool.id))) {
    const requested = resourceLookups(query);
    const include = (tool: ModelToolSpec) =>
      !resourceSearchIds.has(tool.id) || requested.includes(tool.id);
    const scoped = tools.filter(include);
    corpusTools = corpusTools === tools ? scoped : corpusTools.filter(include);
    tools = scoped;
    if (!sources.length) sources.push(...requested);
  }
  const indexed = tools.map(indexTool);
  // A word shared by most of the catalog (owner boilerplate, "file", "document")
  // says little about which operation is meant; a rare word says a lot.
  const corpus = corpusTools !== tools ? corpusTools.map(indexTool) : indexed;
  const { words, score: scoreEntry } = createCapabilityScorer(input.query ?? '', corpus);
  const namespace = (id: string) => id.toLowerCase().split('.').slice(0, -1).map(capabilityTerm);
  const namespaces = new Set(corpusTools.flatMap(({ id }) => namespace(id)));
  const terms = new Set([...words].map(capabilityTerm));
  const subjects = new Set([...terms].filter((word) => namespaces.has(word)));
  const latin = [...words].filter((word) => /^[a-z0-9]+$/u.test(word)).length;
  const owner = context.owner ?? ((tool: ModelToolSpec) => tool.id.split('.')[0]!);
  const scored = tools
    .map((tool, index) => {
      const { score, purposeMatch, wordMatches, nameMatches, objectMatch } = scoreEntry(
        indexed[index]!
      );
      const subject = new Set(namespace(tool.id).filter((word) => subjects.has(word))).size;
      return {
        id: tool.id,
        owner: owner(tool),
        score: score * (context.related?.(tool) ? RELATED_BOOST : 1),
        action: nameMatches > subject,
        subject,
        wordMatches,
        objectMatch,
        index,
        purposeMatch: sources.includes(tool.id) || purposeMatch
      };
    })
    .filter((tool) => tool.score > 0 || sources.includes(tool.id));
  const closest = scored.reduce((count, tool) => Math.max(count, tool.subject), 0);
  // A namespace can also be an ordinary word in another tool's purpose.
  // Only widen the search if the description accounts for more of the request.
  if (closest === 1) {
    const coverage = scored.reduce(
      (max, tool) => (tool.subject ? Math.max(max, tool.wordMatches) : max),
      1
    );
    for (const tool of scored)
      if (
        !tool.subject &&
        tool.wordMatches > coverage &&
        describesSubject(indexed[tool.index]!.description, terms, subjects, coverage)
      )
        tool.subject = 1;
  }
  const corroborated = scored.some((tool) => tool.wordMatches >= 2);
  // For a localized request an action alone cannot displace an object
  // named in the catalog. Keep action-only discovery when no object matches.
  const localized = !latin && scored.some((tool) => tool.objectMatch);
  const translated =
    context.catalogFallback && words.size > 1
      ? new Set(translatedCapabilityNames(query))
      : undefined;
  const mixedAction =
    translated && latin === 1 && [...terms].some((word) => genericActions.has(word));
  const requestedActions =
    translated && latin > 1 ? [...terms].filter((word) => genericActions.has(word)) : [];
  const matches = scored.filter((tool) => {
    if (sources.includes(tool.id) || tool.id.toLowerCase() === query) return true;
    if (context.catalogFallback && !tool.purposeMatch) return false;
    // A two-word purpose can otherwise restore a rejected product on the verb alone.
    if (requestedActions.length && tool.wordMatches === 1 && !tool.objectMatch) {
      const entry = indexed[tool.index]!;
      if (
        requestedActions.some((action) => entry.nameTokens.has(action)) ||
        entry.description
          .match(/[a-z0-9]+/g)
          ?.some((word) => requestedActions.includes(capabilityTerm(word)))
      )
        return false;
    }
    // A shared verb alone does not identify the requested object. Preserve
    // a declared subject even when its translation spans more than two characters.
    if (
      translated &&
      !tool.subject &&
      !tool.objectMatch &&
      (!tool.wordMatches || mixedAction) &&
      !indexed[tool.index]!.name.includes(query) &&
      !namespace(tool.id).some((term) => translated.has(term))
    )
      return false;
    if (localized) return tool.objectMatch;
    if (subjects.size && words.size > 1) return tool.subject === closest;
    if (latin < 2 || (latin === 2 && corroborated)) return true;
    return tool.wordMatches >= 2;
  });
  // With the object fixed, prefer a named action. Localized purpose text
  // can disambiguate siblings when no identifier declares that action.
  const namedAction = matches.some((tool) => tool.subject && tool.action);
  for (const tool of matches) {
    if (!tool.subject) continue;
    if (!namedAction)
      tool.action = [...translatedCapabilityNames(indexed[tool.index]!.description)].some((term) =>
        words.has(term)
      );
    if (tool.action) tool.score *= 2;
  }
  type Match = (typeof matches)[number];
  const compare = (a: Match, b: Match) =>
    b.score - a.score || Number(b.action) - Number(a.action) || a.index - b.index;
  const best = matches.reduce<Match | undefined>(
    (top, tool) => (!top || compare(tool, top) < 0 ? tool : top),
    undefined
  );
  for (const tool of matches) if (tool.owner === best!.owner) tool.score *= sameOwnerBoost;
  // Parameter examples often mention unrelated tools. Use schema-only matches
  // as a fallback, or when the caller explicitly asks for a broader selection.
  const usePurpose = input.limit === undefined && matches.some((tool) => tool.purposeMatch);
  const ranked = matches.filter((tool) => !usePurpose || tool.purposeMatch).sort(compare);
  // Providers commonly add format or product keywords and a default limit
  // around an operation name. A unique, whole operation token still identifies
  // its schema. Ambiguous names and purpose-only queries retain ranked results.
  const exact = ranked.filter(({ id }) => id.toLowerCase() === query);
  const explicitlyNamed = ({ id }: { id: string }) => {
    const suffix = id.toLowerCase().split('.').at(-1)!;
    return (
      suffix === query ||
      (suffix.length >= 5 && !namespaces.has(capabilityTerm(suffix)) && words.has(suffix))
    );
  };
  const named = exact.length ? exact : ranked.filter(explicitlyNamed);
  // "web search" describes a source. A local *.search suffix cannot identify it,
  // even when it is the only literal operation name in the catalog.
  const preferred =
    !exact.length && named.every(({ id }) => id.endsWith('.search'))
      ? sources.flatMap((id) => ranked.filter((tool) => tool.id === id))
      : [];
  if (
    !preferred.length &&
    named.length === 1 &&
    (exact.length || corpusTools.filter(explicitlyNamed).length === 1)
  )
    return { names: [named[0]!.id], matchCount: matches.length };
  // An unstated limit asks for what fits the purpose, not for five definitions:
  // every loaded schema is resent with each later model request.
  const floor = input.limit === undefined ? (ranked[0]?.score ?? 0) * capabilityRelevanceFloor : 0;
  // Several modules can declare "create". Their context scores still decide
  // the owner, but naming that operation takes precedence over prose mentioning
  // it; otherwise the byte budget can be spent entirely on preparatory tools.
  const competitiveNamed = named.filter(
    (tool) => tool.score >= (ranked[0]?.score ?? 0) * capabilityRelevanceFloor
  );
  const namedIds = new Set(competitiveNamed.map((tool) => tool.id));
  const ordered =
    named.length > 1 ? [...named, ...ranked.filter((tool) => !namedIds.has(tool.id))] : ranked;
  const relevant = [
    ...preferred,
    ...ordered.filter((tool) => tool.score >= floor && !preferred.includes(tool))
  ];
  const fresh = relevant.filter((tool) => !context.loaded?.has(tool.id));
  return {
    names: (fresh.length ? fresh : relevant).map((tool) => tool.id),
    matchCount: matches.length
  };
}

/** Deterministic keyword search over the authorized catalog; no model call or side effects. */
export function searchToolCatalog(
  tools: readonly ModelToolSpec[],
  input: { query?: string; names?: string[]; limit?: number },
  context: ToolSearchContext = {}
): { toolDiscovery: 'catalog-v2'; loadedTools: string[]; hasMore: boolean } {
  if (input.names) {
    const allowed = new Set(tools.map((tool) => tool.id));
    const names = input.names.map((name) => {
      if (allowed.has(name)) return name;
      const suffix = name.includes('.') ? undefined : `.${name}`;
      const matches = tools.filter(
        (tool) => tool.operation === name || (suffix && tool.id.endsWith(suffix))
      );
      if (matches.length === 1) return matches[0]!.id;
      throw new Error(toolDiscoveryUnavailableMessage);
    });
    return { toolDiscovery: 'catalog-v2', loadedTools: [...new Set(names)], hasMore: false };
  }
  const { names, matchCount } = rankToolQuery(tools, input, context);
  const loadedTools = selectToolNames(names, tools, input.limit);
  return {
    toolDiscovery: 'catalog-v2',
    loadedTools,
    hasMore: matchCount > loadedTools.length
  };
}
