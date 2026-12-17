import type { ModelToolSpec } from '@keeco/agent-runtime';

export const defaultToolSearchLimit = 5;
export const defaultToolSearchBytes = 10_000;
export const toolDiscoveryUnavailableMessage =
  'Only tools currently available for this run can be discovered. Use query for a purpose or an ambiguous short name.';

/** Bound the next load by the model-facing declarations. Always admit the best
 * match even when it alone exceeds the budget, so a large operation stays usable. */
export function selectToolNames(
  names: readonly string[],
  tools: readonly ModelToolSpec[],
  limit?: number
): string[] {
  if (limit !== undefined) return names.slice(0, limit);
  const byName = new Map(tools.map((tool) => [tool.id, tool]));
  const selected: string[] = [];
  let bytes = 0;
  for (const name of names) {
    const tool = byName.get(name);
    if (!tool) continue;
    const size = new TextEncoder().encode(
      JSON.stringify({
        name,
        description: tool.description ?? '',
        parameters: tool.inputSchema ?? {}
      })
    ).length;
    if (selected.length && bytes + size > defaultToolSearchBytes) break;
    selected.push(name);
    bytes += size;
    if (selected.length === defaultToolSearchLimit) break;
  }
  return selected;
}

export interface ToolSearchContext {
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

/** Operation names are English. Everyday Chinese action and object words map to
 * the name tokens they conventionally denote, so a Chinese purpose can reach an
 * operation whose owner declared no Chinese copy. */
const NAME_TOKENS: Record<string, readonly string[]> = {
  创建: ['create'],
  新建: ['create'],
  新增: ['create', 'add'],
  添加: ['add'],
  修改: ['edit', 'update'],
  编辑: ['edit', 'update'],
  更新: ['update'],
  替换: ['edit', 'replace'],
  删除: ['delete', 'remove'],
  移除: ['remove'],
  读取: ['read'],
  查看: ['read', 'inspect'],
  检查: ['inspect', 'validate'],
  列出: ['list'],
  搜索: ['search'],
  检索: ['search', 'recall', 'retrieve'],
  查找: ['search', 'find'],
  查询: ['search', 'query'],
  运行: ['run'],
  执行: ['run', 'execute'],
  导出: ['export'],
  导入: ['import'],
  上传: ['upload'],
  下载: ['download'],
  发送: ['send'],
  发布: ['publish'],
  安装: ['install'],
  移动: ['move'],
  复制: ['copy'],
  重命名: ['rename', 'move'],
  写入: ['write'],
  保存: ['write', 'save'],
  渲染: ['render'],
  预览: ['render', 'preview'],
  文件: ['file', 'files'],
  目录: ['directory', 'files'],
  项目: ['project'],
  项目文件: ['workspace'],
  工作区: ['workspace'],
  会话: ['session'],
  命令: ['command', 'process'],
  网页: ['browser', 'web'],
  浏览器: ['browser'],
  截图: ['screenshot'],
  待办: ['todo', 'todos'],
  白板: ['whiteboard'],
  记忆: ['memory'],
  技能: ['skill'],
  智能体: ['agent'],
  会议: ['meeting'],
  通知: ['notification', 'notifications'],
  表格: ['table', 'sheet'],
  文档: ['document']
};
/** Name matches weigh eight times a schema match. Translation must stay below
 * direct purpose evidence, or incidental words like "already created" win. */
const TRANSLATED_WEIGHT = 0.125;
/** Without an explicit limit, a result must reach this share of the best score. */
const RELEVANCE_FLOOR = 0.5;
/** Work usually continues inside one module: prefer the modules this Run already
 * uses and the module of the best match over look-alike names elsewhere. */
const RELATED_BOOST = 1.25;
const SAME_OWNER_BOOST = 1.25;
/** A description several times the catalog average is a manual: it contains most
 * words and is the most expensive definition to load. Discount its prose matches
 * by the square root of the excess; ordinary descriptions are unaffected. */
const MANUAL_LENGTH = 4;

interface Term {
  text: string;
  weight: number;
  /** Translated terms match whole name tokens only, never substrings or prose. */
  nameToken: boolean;
}

function queryTerms(query: string): Term[] {
  const lower = query.toLowerCase();
  const terms = new Map<string, Term>();
  const add = (text: string, weight: number, nameToken = false) => {
    const known = terms.get(text);
    if (!known) terms.set(text, { text, weight, nameToken });
    else if (!nameToken && (known.nameToken || known.weight < weight))
      terms.set(text, { text, weight: Math.max(known.weight, weight), nameToken: false });
  };
  for (const word of lower.match(/[\p{L}\p{N}]+/gu) ?? []) add(word, 1);
  // Natural Chinese requests have no spaces; match purpose bigrams as well as exact
  // words. A run of n characters holds about n/2 words, so its n-1 overlapping
  // bigrams share that weight instead of letting long words outvote short ones.
  for (const phrase of lower.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    const weight = phrase.length / 2 / (phrase.length - 1);
    for (let i = 0; i < phrase.length - 1; i++) add(phrase.slice(i, i + 2), weight);
  }
  for (const [word, tokens] of Object.entries(NAME_TOKENS))
    if (lower.includes(word)) for (const token of tokens) add(token, TRANSLATED_WEIGHT, true);
  return [...terms.values()];
}

interface Indexed {
  name: string;
  nameTokens: ReadonlySet<string>;
  description: string;
  schema: string;
}
function indexTool(tool: ModelToolSpec): Indexed {
  const name = [tool.id, tool.operation].filter(Boolean).join(' ').toLowerCase();
  return {
    name,
    nameTokens: new Set(name.split(/[^\p{L}\p{N}]+/u)),
    description: (tool.description ?? '').toLowerCase(),
    schema: JSON.stringify(tool.inputSchema ?? {}).toLowerCase()
  };
}
const inName = (tool: Indexed, term: Term) =>
  term.nameToken ? tool.nameTokens.has(term.text) : tool.name.includes(term.text);
const inPurpose = (tool: Indexed, term: Term) =>
  inName(tool, term) || (!term.nameToken && tool.description.includes(term.text));
const anywhere = (tool: Indexed, term: Term) =>
  inPurpose(tool, term) || (!term.nameToken && tool.schema.includes(term.text));

/** Rank comparable matches before applying a page size or checking live authorization. */
export function rankToolQuery(
  tools: readonly ModelToolSpec[],
  input: { query?: string; limit?: number },
  context: ToolSearchContext = {}
) {
  const terms = queryTerms(input.query ?? '');
  const indexed = tools.map(indexTool);
  // A word shared by most of the catalog (owner boilerplate, "file", "document")
  // says little about which operation is meant; a rare word says a lot.
  const corpus =
    context.corpus && context.corpus !== tools ? context.corpus.map(indexTool) : indexed;
  const average =
    corpus.reduce((total, tool) => total + tool.description.length, 0) / (corpus.length || 1) || 1;
  const rarity = new Map(
    terms.map((term) => {
      const found = corpus.filter((tool) => anywhere(tool, term)).length;
      return [term, Math.log(1 + (corpus.length - found + 0.5) / (found + 0.5))];
    })
  );
  const owner = context.owner ?? ((tool: ModelToolSpec) => tool.id.split('.')[0]!);
  const matches = tools
    .map((tool, index) => {
      const entry = indexed[index]!;
      const purposeMatch = terms.some((term) => inPurpose(entry, term));
      const prose =
        2 / Math.sqrt(Math.max(1, entry.description.length / (average * MANUAL_LENGTH)));
      const score = terms.reduce(
        (total, term) =>
          total +
          term.weight *
            rarity.get(term)! *
            ((inName(entry, term) ? 8 : 0) +
              (!term.nameToken && entry.description.includes(term.text) ? prose : 0) +
              (!term.nameToken && entry.schema.includes(term.text) ? 1 : 0)),
        0
      );
      return {
        id: tool.id,
        owner: owner(tool),
        score: score * (context.related?.(tool) ? RELATED_BOOST : 1),
        index,
        purposeMatch
      };
    })
    .filter((tool) => tool.score > 0);
  const best = matches.reduce<(typeof matches)[number] | undefined>(
    (top, tool) => (!top || tool.score > top.score ? tool : top),
    undefined
  );
  for (const tool of matches) if (tool.owner === best!.owner) tool.score *= SAME_OWNER_BOOST;
  // Parameter examples often mention unrelated tools. Use schema-only matches
  // as a fallback, or when the caller explicitly asks for a broader selection.
  const usePurpose = input.limit === undefined && matches.some((tool) => tool.purposeMatch);
  const ranked = matches
    .filter((tool) => !usePurpose || tool.purposeMatch)
    .sort((a, b) => b.score - a.score || a.index - b.index);
  // Providers commonly add format or product keywords and a default limit
  // around an operation name. A unique, whole operation token still identifies
  // its schema. Ambiguous names and purpose-only queries retain ranked results.
  const query = input.query?.trim().toLowerCase();
  const words = new Set(terms.filter((term) => !term.nameToken).map((term) => term.text));
  const exact = ranked.filter(({ id }) => id.toLowerCase() === query);
  const namespaces = new Set(tools.flatMap(({ id }) => id.toLowerCase().split('.').slice(0, -1)));
  const named = exact.length
    ? exact
    : ranked.filter(({ id }) => {
        const suffix = id.toLowerCase().split('.').at(-1)!;
        return (
          suffix === query || (suffix.length >= 5 && !namespaces.has(suffix) && words.has(suffix))
        );
      });
  if (named.length === 1) return { names: [named[0]!.id], matchCount: matches.length };
  // An unstated limit asks for what fits the purpose, not for five definitions:
  // every loaded schema is resent with each later model request.
  const floor = input.limit === undefined ? (ranked[0]?.score ?? 0) * RELEVANCE_FLOOR : 0;
  // Several modules can declare "create". Their context scores still decide
  // the owner, but naming that operation takes precedence over prose mentioning
  // it; otherwise the byte budget can be spent entirely on preparatory tools.
  const competitiveNamed = named.filter(
    (tool) => tool.score >= (ranked[0]?.score ?? 0) * RELEVANCE_FLOOR
  );
  const namedIds = new Set(competitiveNamed.map((tool) => tool.id));
  const ordered =
    competitiveNamed.length > 1
      ? [...competitiveNamed, ...ranked.filter((tool) => !namedIds.has(tool.id))]
      : ranked;
  const relevant = ordered.filter((tool) => tool.score >= floor);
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
