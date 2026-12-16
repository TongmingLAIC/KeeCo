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
const translations = Object.entries(NAME_TOKENS);
export function* translatedCapabilityNames(text: string) {
  for (const [word, tokens] of translations) if (text.includes(word)) yield* tokens;
}
/** Without an explicit limit, a result must reach this share of the best score. */
export const capabilityRelevanceFloor = 0.5;
/** Prefer other operations from the best match’s module over look-alike names elsewhere. */
export const sameOwnerBoost = 1.25;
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
  for (const token of translatedCapabilityNames(lower)) add(token, TRANSLATED_WEIGHT, true);
  return [...terms.values()];
}

interface Indexed {
  name: string;
  nameTokens: ReadonlySet<string>;
  description: string;
  schema: string;
}
const inName = (tool: Indexed, term: Term) =>
  term.nameToken ? tool.nameTokens.has(term.text) : tool.name.includes(term.text);
const inPurpose = (tool: Indexed, term: Term) =>
  inName(tool, term) || (!term.nameToken && tool.description.includes(term.text));
const anywhere = (tool: Indexed, term: Term) =>
  inPurpose(tool, term) || (!term.nameToken && tool.schema.includes(term.text));

export function createCapabilityScorer(query: string, corpus: readonly Indexed[]) {
  const terms = queryTerms(query);
  const average =
    corpus.reduce((total, tool) => total + tool.description.length, 0) / (corpus.length || 1) || 1;
  const rarity = new Map(
    terms.map((term) => {
      const found = corpus.filter((tool) => anywhere(tool, term)).length;
      return [term, Math.log(1 + (corpus.length - found + 0.5) / (found + 0.5))];
    })
  );
  const words = new Set(terms.filter((term) => !term.nameToken).map((term) => term.text));
  // Only a unique declared phrase can outweigh a namespace match.
  // Explicit operation names retain their normal weight.
  const phrases = new Map<string, string>();
  for (const match of query.toLowerCase().matchAll(/\b(?=([a-z]{3,})\s+([a-z]{3,})\b)/gu)) {
    const prefix = match[1]!;
    const phrase = prefix + ' ' + match[2];
    if (
      corpus.some((tool) => tool.name.startsWith(prefix + '.')) &&
      corpus.filter((tool) => tool.description.includes(phrase)).length === 1
    )
      phrases.set(prefix, phrase);
  }
  return {
    words,
    score(entry: Indexed) {
      const purposeMatch = terms.some((term) => inPurpose(entry, term));
      const prose =
        2 / Math.sqrt(Math.max(1, entry.description.length / (average * MANUAL_LENGTH)));
      const score = terms.reduce((total, term) => {
        const phrase = phrases.get(term.text);
        const namespaceOnly =
          phrase &&
          entry.name.startsWith(term.text + '.') &&
          !entry.name.startsWith(phrase.replace(' ', '.')) &&
          !entry.description.includes(phrase);
        return (
          total +
          term.weight *
            rarity.get(term)! *
            ((inName(entry, term) && !namespaceOnly ? 8 : 0) +
              (!term.nameToken && entry.description.includes(term.text) ? prose : 0) +
              (!term.nameToken && entry.schema.includes(term.text) ? 1 : 0))
        );
      }, 0);
      return { score, purposeMatch };
    }
  };
}
