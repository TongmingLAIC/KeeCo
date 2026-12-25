/** Operation names are English. Everyday Chinese action and object words map to
 * the name tokens they conventionally denote, so a Chinese purpose can reach an
 * operation whose owner declared no Chinese copy. */
const ACTION_TOKENS: Record<string, readonly string[]> = {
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
  设置: ['set'],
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
  预览: ['render', 'preview']
};
const NAME_TOKENS: Record<string, readonly string[]> = {
  ...ACTION_TOKENS,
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
  待办: ['todo', 'todos', 'reminder', 'reminders'],
  提醒: ['reminder', 'reminders'],
  日程: ['event', 'events', 'calendar'],
  日历: ['calendar', 'calendars', 'event', 'events'],
  通讯录: ['contact', 'contacts'],
  联系人: ['contact', 'contacts'],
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

export function capabilityTerm(word: string) {
  return word.length > 4 ? word.replace(/ies$/, 'y').replace(/([^sui])s$/, '$1') : word;
}

interface Term {
  text: string;
  weight: number;
  word?: string;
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
  for (const word of lower.match(/[a-z0-9]+|\p{Script=Han}+|[\p{L}\p{N}]+/gu) ?? []) add(word, 1);
  // Natural Chinese requests have no spaces; match purpose bigrams as well as exact
  // words. A run of n characters holds about n/2 words, so its n-1 overlapping
  // bigrams share that weight instead of letting long words outvote short ones.
  for (const phrase of lower.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    const weight = phrase.length / 2 / (phrase.length - 1);
    for (let i = 0; i < phrase.length - 1; i++) add(phrase.slice(i, i + 2), weight);
  }
  for (const token of translatedCapabilityNames(lower)) add(token, TRANSLATED_WEIGHT, true);
  // A Latin fragment inside another word is not evidence. Keep Han bigrams
  // searchable without requiring spaces at language boundaries.
  for (const term of terms.values())
    if (!term.nameToken && /^[a-z0-9]+$/u.test(term.text)) term.word = capabilityTerm(term.text);
  return [...terms.values()];
}

interface Indexed {
  name: string;
  nameTokens: ReadonlySet<string>;
  description: string;
  schema: string;
}

export function createCapabilityScorer(query: string, corpus: readonly Indexed[]) {
  const terms = queryTerms(query);
  const tokens = new Map<string, ReadonlySet<string>>();
  const contains = (field: string, term: Term) => {
    if (!term.word) return field.includes(term.text);
    let stems = tokens.get(field);
    if (!stems) {
      stems = new Set((field.match(/[a-z0-9]+/gu) ?? []).map(capabilityTerm));
      tokens.set(field, stems);
    }
    return stems.has(term.word);
  };
  const inName = (entry: Indexed, term: Term) =>
    term.nameToken ? entry.nameTokens.has(term.text) : contains(entry.name, term);
  const anywhere = (entry: Indexed, term: Term) =>
    inName(entry, term) ||
    (!term.nameToken && contains(entry.description, term)) ||
    (!term.nameToken && contains(entry.schema, term));
  const average =
    corpus.reduce((total, tool) => total + tool.description.length, 0) / (corpus.length || 1) || 1;
  const rarity = new Map(
    terms.map((term) => {
      const found = corpus.filter((tool) => anywhere(tool, term)).length;
      return [term, Math.log(1 + (corpus.length - found + 0.5) / (found + 0.5))];
    })
  );
  const words = new Set(terms.filter((term) => !term.nameToken).map((term) => term.text));
  const objects = [...words].filter(
    (word) => /^\p{Script=Han}{2}$/u.test(word) && !ACTION_TOKENS[word]
  );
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
      let purposeMatch = false;
      let wordMatches = 0;
      let nameMatches = 0;
      const objectMatch = objects.some(
        (word) =>
          entry.description.includes(word) ||
          NAME_TOKENS[word]?.some((token) => entry.nameTokens.has(token))
      );
      const prose =
        2 / Math.sqrt(Math.max(1, entry.description.length / (average * MANUAL_LENGTH)));
      const score = terms.reduce((total, term) => {
        const phrase = phrases.get(term.text);
        const namespaceOnly =
          phrase &&
          entry.name.startsWith(term.text + '.') &&
          !entry.name.startsWith(phrase.replace(' ', '.')) &&
          !entry.description.includes(phrase);
        const name = inName(entry, term) && !namespaceOnly;
        const description = !term.nameToken && contains(entry.description, term);
        if (name) nameMatches++;
        if (name || description) {
          purposeMatch = true;
          if (term.word) wordMatches++;
        }
        // Repeating a name in help text or schema examples adds no evidence.
        const identifier = term.word && !entry.nameTokens.has(term.text) ? 4 : 8;
        const field = name
          ? identifier
          : description
            ? prose
            : !term.nameToken && contains(entry.schema, term)
              ? 1
              : 0;
        return total + term.weight * rarity.get(term)! * field;
      }, 0);
      return { score, purposeMatch, wordMatches, nameMatches, objectMatch };
    }
  };
}
