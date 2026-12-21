import { catalogContractEvaluator, type CompiledContracts } from './session-catalog-contract.js';
import { capabilityTerm, translatedCapabilityNames } from './capability-lexicon.js';
import { relatedTerms } from './capability-query.js';
import type { CatalogAssetKind, SessionCatalogSearchRow } from './session-catalog.js';

export const catalogKindWords: Readonly<Record<CatalogAssetKind, string>> = {
  plugin: 'plugin plugins 插件',
  skill: 'skill skills 技能',
  mcp: 'mcp',
  agent: 'agent agents 智能体',
  workflow: 'workflow workflows 工作流',
  model: 'model models 模型'
};

const normalize = (s: string) => s.normalize('NFKC').toLowerCase();
const categoryTerms = new Map(
  (Object.keys(catalogKindWords) as CatalogAssetKind[]).flatMap((kind) =>
    catalogKindWords[kind].split(' ').map((word) => [word, kind] as const)
  )
);
export function isCatalogKindQuery(query: string): boolean {
  return normalize(query)
    .trim()
    .split(/\s+/)
    .every((term) => categoryTerms.has(term));
}

const byStatus = (a: SessionCatalogSearchRow, b: SessionCatalogSearchRow) =>
  Number(b.status === 'ready') - Number(a.status === 'ready') ||
  a.name.localeCompare(b.name) ||
  a.id.localeCompare(b.id) ||
  a.kind.localeCompare(b.kind);

function searchable({ kind, id, name, keywords, description }: SessionCatalogSearchRow) {
  // Never retain a source row, its live status, a grant or an action in the index.
  const tags = keywords ? [...keywords] : [];
  const fields = [name, tags.join(' '), id, description, catalogKindWords[kind]].map(normalize);
  return { kind, id, name, description, tags, fields };
}
type Document = ReturnType<typeof searchable> & { contract?: ContractEntry | undefined };
function unchanged(d: Document, row: SessionCatalogSearchRow) {
  return (
    d.kind === row.kind &&
    d.id === row.id &&
    d.name === row.name &&
    d.description === row.description &&
    d.tags.length === (row.keywords?.length ?? 0) &&
    d.tags.every((v, i) => v === row.keywords![i])
  );
}

const resourceTerms = [
  'transcribe transcription dictation 听写 转写 转录 逐字稿 语音识别',
  'schedule recurring 定期 周期 定时',
  'spreadsheet excel worksheet 工作簿 电子表格',
  'slides presentation slideshow ppt pptx 幻灯片 演示文稿',
  'image vision 图片 图像 视觉'
].map((group) => group.split(' '));

// Grammatical fragments may be part of a literal title, but should not
// independently retrieve a resource in a natural-language fallback.
const filler = new Set(
  'a an the and or by do does did is are was can could would shall should which will it i we you me my your our this that there what how when where please help need want for to at with of in on into from about using use find show get give list search 查找 查一 搜索 查询 检索 寻找 帮忙 请问 看看 可用 可以 有没有 哪些 什么 一下'.split(
    ' '
  )
);
const particles = /[的了吗呢吧啊我你她它这那]/u;
const han = /\p{Script=Han}/u;

function termsFor(text: string) {
  const terms = new Set<string>();
  for (const piece of text.match(/\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu) ?? []) {
    if (!han.test(piece)) {
      if (!filler.has(piece) && piece.length > 1) terms.add(piece);
      continue;
    }
    const chars = Array.from(piece);
    if (chars.length > 2 && chars.length <= 32 && !filler.has(piece)) terms.add(piece);
    for (let i = 1; i < chars.length; i++) {
      const pair = chars[i - 1]! + chars[i]!;
      if (!particles.test(pair) && !filler.has(pair)) terms.add(pair);
    }
  }
  return terms;
}

function expand(text: string, terms: Set<string>) {
  const keys = new Set(terms);
  for (const term of terms) if (/^[a-z]+$/.test(term)) keys.add(capabilityTerm(term));
  const related = relatedTerms(keys);
  for (const term of keys) if (!terms.has(term)) related.add(term);
  for (const token of translatedCapabilityNames(text)) related.add(token);
  // An overlapping pair inside a recognized compound is weaker evidence than the whole concept.
  const fragments = new Set<string>();
  for (const group of resourceTerms) {
    let active = false;
    for (const word of group) {
      if (keys.has(word)) active = true;
      if (word.length <= 2 || !han.test(word) || !text.includes(word)) continue;
      active = true;
      for (let i = 1; i < word.length; i++) fragments.add(word.slice(i - 1, i + 1));
    }
    if (active) for (const term of group) related.add(term);
  }
  const aliases = [...related].filter(
    (word) => !terms.has(word) && !filler.has(word) && word.length > 1
  );
  return { aliases, fragments };
}

// Posting slots encode the document, the first matching field and whether
// the Latin match is embedded inside another word. Literal substring search
// stays available for identifiers, but a fragment is not evidence of intent.
const fragment = 8;
const exactTag = 5;
const latin = /^[a-z0-9]+$/;
const alphanumeric = /[a-z0-9]/;
function boundary(value: string, term: string, start: number) {
  for (let i = start; i >= 0; i = value.indexOf(term, i + 1)) {
    if (alphanumeric.test(value[i - 1] ?? '')) continue;
    const end = i + term.length;
    if (!alphanumeric.test(value[end] ?? '')) return true;
    // Recognize a whole inflected word in the declaration as well as in the
    // query. Never accept a prefix of a longer compound or version number.
    if (
      value[end] === 's' &&
      /^[a-z]+$/.test(term) &&
      !alphanumeric.test(value[end + 1] ?? '') &&
      capabilityTerm(term + 's') === term
    )
      return true;
  }
  return false;
}
const fieldWeights = [1.7, 1.35, 1.35, 1, 0.65];
const fieldLengths = [24, 120, 24, 40, 24];
function fieldScore(doc: Document, field: number) {
  // Localized summaries and short tags share the keyword field. A whole
  // label retains its weight regardless of how long the other translations are.
  if (field === exactTag) return fieldWeights[0]!;
  return fieldWeights[field]! / (0.8 + (0.2 * doc.fields[field]!.length) / fieldLengths[field]!);
}

type Hit = { index: number; score: number };
// A single character never admits a candidate. Bound its contribution to reranking,
// including for long prompts with a large amount of boilerplate.
function characterOverlap(doc: Document, glyphs: readonly string[]) {
  if (glyphs.length < 3) return 0;
  let shared = 0;
  for (const c of glyphs) {
    if (doc.fields[0]!.includes(c)) shared += 2;
    else if (doc.fields[3]!.includes(c)) shared++;
    if (shared >= 8) break;
  }
  return shared > 1 ? Math.min(shared, 8) / Math.sqrt(1 + doc.fields[3]!.length / 60) : 0;
}

function partialMatches(
  text: string,
  documents: Document[],
  lookup: (term: string) => Uint32Array,
  counts: Uint16Array,
  scores: Float64Array,
  matches: Hit[],
  fit?: Int8Array
) {
  const terms = termsFor(text);
  const { aliases, fragments } = expand(text, terms);
  const glyphs = [...new Set(text.match(/\p{Script=Han}/gu) ?? [])]
    .filter((c) => !particles.test(c))
    .slice(0, 32);
  const synonym = new Float64Array(documents.length);
  // A short lookup can stand on one term. A longer purpose needs independent
  // evidence. Multiple spellings of one term do not establish that evidence.
  const compact = terms.size <= 3 || (glyphs.length > 0 && glyphs.length <= 4 && terms.size <= 4);
  const hasSubject = [...terms].some((term) => !categoryTerms.has(term));
  const firstTerm: (string | undefined)[] = [];
  const confirmed = new Uint8Array(documents.length);
  function collect(term: string, alias: boolean) {
    const list = lookup(term);
    if (!list.length) return;
    const kind = categoryTerms.get(term);
    const root = capabilityTerm(term);
    const rarity =
      (fragments.has(term) ? 0.5 : 1) *
      (1 + Math.log((documents.length + 1) / (list.length + 0.5)));
    for (const slot of list) {
      if (slot & fragment) continue;
      const i = slot >>> 4;
      const doc = documents[i]!;
      const relevance =
        rarity * fieldScore(doc, slot & 7) * (kind ? (kind === doc.kind ? 3 : 0.4) : 1);
      if (!kind) {
        firstTerm[i] ??= root;
        if (firstTerm[i] !== root || (!alias && (slot & 7) === exactTag)) confirmed[i] = 1;
      }
      // Many equivalent aliases for one concept should count at most once.
      if (alias) synonym[i] = Math.max(synonym[i]!, relevance);
      else {
        scores[i]! += relevance;
        counts[i]!++;
      }
    }
  }
  for (const term of terms) collect(term, false);
  for (const term of aliases) collect(term, true);
  let best = 0;
  let supported = 0;
  let rejected = 0;
  for (let i = 0; i < documents.length; i++) {
    const direct = scores[i]!;
    const strength = fit?.[i] ?? 0;
    if (!direct && !synonym[i] && strength < 2) continue;
    const doc = documents[i]!;
    const name = doc.fields[0]!;
    const named =
      name.length > 1 &&
      (latin.test(name) ? boundary(text, name, text.indexOf(name)) : text.includes(name));
    const evidence = direct + synonym[i]! * (direct ? 0.25 : 0.8) + characterOverlap(doc, glyphs);
    const lexical = (named ? 1.5 : 1) * evidence * (counts[i]! >= 2 ? 1.3 : 1);
    if (strength < 0) {
      rejected = Math.max(rejected, lexical);
      continue;
    }
    const score = strength >= 2 ? lexical + strength * (1 + Math.log1p(documents.length)) : lexical;
    best = Math.max(best, score);
    if (named || confirmed[i] || strength >= 2) supported = Math.max(supported, score);
    matches.push({ index: i, score });
  }
  if (!matches.length) return 'empty';
  // Removing a strong but impossible match must not promote a stray word.
  if (rejected && rejected > supported && rejected >= best) {
    matches.length = 0;
    return 'abstained';
  }
  // A kind is a scope hint. It cannot establish that the named object exists.
  if (hasSubject && !firstTerm.some(Boolean) && !fit?.some((value) => value >= 2)) {
    matches.length = 0;
    return 'abstained';
  }
  if (compact) return 'compact';
  // Absolute scores depend on the visible corpus. A far weaker match must
  // not validate the entire page. Retain alternatives for ambiguous requests.
  let kept = 0;
  for (const hit of matches) if (hit.score >= best / 4) matches[kept++] = hit;
  matches.length = kept;
  if (supported >= best / 2) return 'supported';
  if (corroborates(matches, documents, firstTerm, glyphs, terms)) return 'recovered';
  matches.length = 0;
  return 'abstained';
}

// Check weak matches locally. A character on its own never admits a row,
// and a word form can support only a different term on the same resource.
function corroborates(
  matches: Hit[],
  documents: Document[],
  firstTerm: (string | undefined)[],
  glyphs: readonly string[],
  terms: Set<string>
) {
  const forms = glyphs.length
    ? []
    : [...terms]
        .filter((word) => /^[a-z]{4,}$/.test(word))
        .slice(0, 8)
        .flatMap((word) =>
          ['ly', 'ing', 'ed'].map((suffix) => ({ root: capabilityTerm(word), form: word + suffix }))
        );
  for (const { index } of matches) {
    if (!firstTerm[index]) continue;
    const fields = documents[index]!.fields;
    let shared = 0;
    for (const c of glyphs) {
      if ((fields[0]!.includes(c) || fields[3]!.includes(c)) && ++shared >= 3) return true;
    }
    for (const { root, form } of forms) {
      if (
        root !== firstTerm[index] &&
        fields.some((field) => boundary(field, form, field.indexOf(form)))
      )
        return true;
    }
  }
  return false;
}

function select<T extends SessionCatalogSearchRow>(rows: readonly T[], hits: Hit[], limit: number) {
  const order = (a: Hit, b: Hit) =>
    b.score - a.score || byStatus(rows[a.index]!, rows[b.index]!) || a.index - b.index;
  if (limit >= hits.length) return hits.sort(order).map((hit) => rows[hit.index]!);
  // The public page has at most 50 entries plus one lookahead. Keep the worst hit at the root.
  const heap = hits.slice(0, limit);
  function sink(i: number) {
    while (2 * i + 1 < heap.length) {
      let child = 2 * i + 1;
      if (child + 1 < heap.length && order(heap[child + 1]!, heap[child]!) > 0) child++;
      if (order(heap[child]!, heap[i]!) <= 0) break;
      [heap[i], heap[child]] = [heap[child]!, heap[i]!];
      i = child;
    }
  }
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) sink(i);
  for (let i = limit; i < hits.length; i++)
    if (order(hits[i]!, heap[0]!) < 0) {
      heap[0] = hits[i]!;
      sink(0);
    }
  return heap.sort(order).map((hit) => rows[hit.index]!);
}

// A missing adjacent pair rules out a substring. Hash collisions only
// cause an extra scan, and misses never store a user's free text.
function checkPairs(pairs: Uint8Array, text: string, add: boolean) {
  for (let i = 1; i < text.length; i++) {
    const key = (text.charCodeAt(i - 1) * 257 + text.charCodeAt(i)) & (pairBytes * 8 - 1);
    const byte = key >>> 3;
    const bit = 1 << (key & 7);
    if (add) pairs[byte]! |= bit;
    else if (!(pairs[byte]! & bit)) return false;
  }
  return true;
}

const emptyList = new Uint32Array(0);
const pairBytes = 8192;
const defaultIndexBytes = 4 * 1024 * 1024;
type Contracts = NonNullable<SessionCatalogSearchRow['contracts']>;
const lists = ['objects', 'inputs', 'outputs', 'parameters', 'constraints'] as const;
interface ContractEntry {
  compiled: CompiledContracts;
  fields: (string | number | boolean | undefined)[];
  bytes: number;
}

// A producer may mutate a nested list or recycle its row. Compare the public
// scalar values and their boundaries rather than trusting references or a hash.
function sameContracts(entry: ContractEntry, contracts: Contracts) {
  const fields = entry.fields;
  let i = 0;
  for (const c of contracts) {
    if (fields[i++] !== c.operation || fields[i++] !== c.readOnly) return false;
    for (const key of lists) {
      const list = c[key];
      if (fields[i++] !== list?.length) return false;
      if (list) for (const value of list) if (fields[i++] !== value) return false;
    }
  }
  return i === fields.length;
}

function publicFeatures(contracts: Contracts, compiled: ContractEntry['compiled']) {
  const fields: ContractEntry['fields'] = [];
  for (const c of contracts) {
    fields.push(c.operation, c.readOnly);
    for (const key of lists) {
      const list = c[key];
      fields.push(list?.length);
      if (list) for (const value of list) fields.push(value);
    }
  }
  let bytes = compiled.bytes + 128 + 16 * fields.length;
  for (const value of fields) if (typeof value === 'string') bytes += 24 + 2 * value.length;
  return { compiled, fields, bytes };
}

interface Snapshot {
  pairs?: Uint8Array;
  documents: Document[];
  postings: Map<string, Uint32Array>;
  bytes: number;
  priority: number;
  baseBytes: number;
  contractBytes: number;
  uses: number;
}

function setFeatures(index: Snapshot, doc: Document, entry: ContractEntry | undefined) {
  const delta = (entry?.bytes ?? 0) - (doc.contract?.bytes ?? 0);
  doc.contract = entry;
  index.bytes += delta;
  index.baseBytes += delta;
  index.contractBytes += delta;
}
export interface SessionCatalogRankingOptions {
  maxBytes?: number;
  eviction?: 'cost' | 'lru';
}

export function createSessionCatalogRanker(options: SessionCatalogRankingOptions = {}) {
  const budget = options.maxBytes ?? defaultIndexBytes;
  if (!Number.isSafeInteger(budget) || budget < 0)
    throw new RangeError('Invalid catalog index budget');
  const cache = new Map<string, Snapshot>();
  const partial = { empty: 0, compact: 0, supported: 0, recovered: 0, abstained: 0 };
  let bytes = 0,
    clock = 0,
    age = 0,
    hits = 0,
    misses = 0,
    evictions = 0,
    contractHits = 0,
    contractMisses = 0,
    contractBypasses = 0,
    postingHits = 0,
    postingMisses = 0;
  function remove(key: string, snapshot: Snapshot) {
    cache.delete(key);
    bytes -= snapshot.bytes;
  }
  function retain(key: string, snapshot: Snapshot) {
    if (snapshot.bytes > budget || cache.has(key)) return;
    while (cache.size >= 32 || bytes + snapshot.bytes > budget) {
      let victim: string | undefined;
      for (const [scope, item] of cache)
        if (victim === undefined || item.priority < cache.get(victim)!.priority) victim = scope;
      const dropped = cache.get(victim!)!;
      age = dropped.priority;
      remove(victim!, dropped);
      evictions++;
    }
    // Each materialized list costs another pass over the document fields to rebuild.
    const work =
      snapshot.baseBytes + (snapshot.baseBytes - snapshot.contractBytes) * snapshot.postings.size;
    snapshot.priority =
      options.eviction === 'cost'
        ? age + (work * Math.log2(1 + ++snapshot.uses)) / snapshot.bytes
        : ++clock;
    cache.set(key, snapshot);
    bytes += snapshot.bytes;
  }
  function rank<T extends SessionCatalogSearchRow>(
    rows: readonly T[],
    query: string | undefined,
    scope?: string,
    limit = rows.length
  ): { rows: T[]; match: 'all' | 'partial' } {
    const text = normalize(query ?? '').trim();
    if (!rows.length && scope) {
      const old = cache.get(scope);
      if (old) remove(scope, old);
    }
    if (!rows.length || !Number.isSafeInteger(limit) || limit < 1)
      return { rows: [], match: text ? 'partial' : 'all' };
    if (!text)
      return {
        rows: select(
          rows,
          rows.map((_, index) => ({ index, score: 0 })),
          limit
        ),
        match: 'all'
      };
    const useCache = !!scope && budget > 0;
    let snapshot = useCache ? cache.get(scope) : undefined;
    let previous: Map<string, ContractEntry> | undefined;
    if (snapshot) {
      remove(scope!, snapshot);
      if (
        snapshot.documents.length !== rows.length ||
        !snapshot.documents.every((d, i) => unchanged(d, rows[i]!))
      ) {
        // Insertions and reordering invalidate posting slots, but a declaration
        // with the same owner and fields can still reuse its compiled features.
        if (snapshot.contractBytes) {
          previous = new Map();
          for (const d of snapshot.documents)
            if (d.contract) previous.set(d.kind + '/' + d.id, d.contract);
        }
        snapshot = undefined;
      }
    }
    const reused = !!snapshot;
    if (snapshot) {
      hits++;
    } else {
      misses++;
      const documents = rows.map(searchable);
      const size = documents.reduce(
        (sum, d) => sum + 320 + d.tags.length * 24 + 4 * d.fields.reduce((n, f) => n + f.length, 0),
        256 + 2 * (scope?.length ?? 0)
      );
      snapshot = {
        documents,
        postings: new Map(),
        bytes: size,
        baseBytes: size,
        contractBytes: 0,
        uses: 0,
        priority: 0
      };
    }
    const index = snapshot;
    // Materialize only terms that occur in the visible corpus. Field and row share a 32-bit slot.
    const postingSize = (term: string, list: Uint32Array) =>
      list.byteLength + 128 + term.length * 2;
    const postingLimit = Math.min(1024, Math.max(256, index.documents.length * 4));
    let scans = 0;
    let corpus: string | undefined;
    let ends: Uint32Array | undefined;
    const lookup = (term: string) => {
      const known = index.postings.get(term);
      if (known) {
        index.postings.delete(term);
        index.postings.set(term, known);
        postingHits++;
        return known;
      }
      postingMisses++;
      // One-off lookups need neither auxiliary index. For longer cold
      // searches scan one contiguous string and verify hits field by field.
      if (!index.pairs && ++scans === 5 && rows.length >= 32) {
        if (reused && index.bytes + pairBytes <= budget) {
          index.pairs = new Uint8Array(pairBytes);
          index.bytes += pairBytes;
          index.baseBytes += pairBytes;
          for (const doc of index.documents)
            for (const field of doc.fields) checkPairs(index.pairs, field, true);
        } else if (index.baseBytes <= defaultIndexBytes) {
          let offset = 0;
          ends = new Uint32Array(rows.length);
          const parts: string[] = [];
          for (const doc of index.documents) {
            const value = doc.fields.join(' ');
            offset += value.length + 1;
            ends[parts.length] = offset;
            parts.push(value);
          }
          corpus = parts.join(' ');
        }
      }

      if (index.pairs && !checkPairs(index.pairs, term, false)) return emptyList;
      const found: number[] = [];
      const checkWord = latin.test(term);
      for (let i = 0; i < index.documents.length; i++) {
        if (corpus && ends) {
          const pos = corpus.indexOf(term, i === 0 ? 0 : ends[i - 1]!);
          if (pos < 0) break;
          while (ends[i]! <= pos) i++;
        }
        const fields = index.documents[i]!.fields;
        let slot = -1;
        for (let f = 0; f < fields.length; f++) {
          const field = fields[f]!;
          const start = field.indexOf(term);
          if (start < 0) continue;
          if (!checkWord || boundary(field, term, start)) {
            const whole =
              f === 1 && index.documents[i]!.tags.some((tag) => normalize(tag) === term);
            slot = i * 16 + (whole ? exactTag : f);
            break;
          }
          if (slot < 0) slot = i * 16 + f + fragment;
        }
        if (slot >= 0) found.push(slot);
      }
      const list = Uint32Array.from(found);
      const cost = postingSize(term, list);
      if (useCache && list.length && term.length <= 64 && index.baseBytes + cost <= budget) {
        while (index.postings.size >= postingLimit || index.bytes + cost > budget) {
          const [oldest, old] = index.postings.entries().next().value!;
          index.postings.delete(oldest);
          index.bytes -= postingSize(oldest, old);
        }
        index.postings.set(term, list);
        index.bytes += cost;
      }
      return list;
    };
    const words = [...new Set(text.split(/\s+/))];
    const counts = new Uint16Array(rows.length);
    const scores = new Float64Array(rows.length);
    const matches: Hit[] = [];
    const local = new Map<string, Uint32Array>();
    const browse = words.every((word) => categoryTerms.has(word));
    let fit: Int8Array | undefined;
    if (!browse && (index.contractBytes || rows.some((row) => row.contracts?.length))) {
      const evaluate = catalogContractEvaluator(text);
      fit = new Int8Array(rows.length);
      for (let i = 0; i < rows.length; i++) {
        const doc = index.documents[i]!;
        const { contracts, status } = rows[i]!;
        if (
          !contracts?.length ||
          !useCache ||
          index.baseBytes > budget ||
          (status && status !== 'ready') ||
          contracts.some((c) => c.volatile)
        ) {
          if (doc.contract) setFeatures(index, doc, undefined);
          if (contracts?.length) {
            contractBypasses++;
            fit[i] = evaluate(contracts);
          }
          continue;
        }
        const prior = doc.contract ?? previous?.get(doc.kind + '/' + doc.id);
        if (prior && sameContracts(prior, contracts)) {
          contractHits++;
          if (!doc.contract && index.bytes + prior.bytes <= budget) setFeatures(index, doc, prior);
          fit[i] = evaluate(contracts, prior.compiled);
          continue;
        }
        contractMisses++;
        if (doc.contract) setFeatures(index, doc, undefined);
        const compiled = evaluate.compile(contracts);
        fit[i] = evaluate(contracts, compiled);
        if (index.bytes + compiled.bytes + 128 <= budget) {
          const entry = publicFeatures(contracts, compiled);
          if (index.bytes + entry.bytes <= budget) setFeatures(index, doc, entry);
        }
      }
    }
    for (const word of words) {
      const list = lookup(word);
      if (local.size < 8) local.set(word, list);
      if (!list.length) break;
      for (const slot of list) {
        const i = slot >>> 4;
        const doc = index.documents[i]!;
        const f = slot & 7;
        if (!browse) scores[i]! += fieldScore(doc, f) * (slot & fragment ? 0.5 : 1);
        if (++counts[i]! !== words.length) continue;
        const [name, , id] = doc.fields;
        const strength = fit?.[i] ?? 0;
        if (strength < 0 && name !== text && id !== text) continue;
        const score =
          name === text || id === text
            ? 10
            : browse
              ? 0
              : (words.every((w) => name!.includes(w)) ? 4 : 0) +
                scores[i]! / words.length +
                strength / 2;
        matches.push({ index: i, score });
      }
    }
    const match = matches.length ? 'all' : 'partial';
    if (!matches.length) {
      counts.fill(0);
      scores.fill(0);
      const outcome = partialMatches(
        text,
        index.documents,
        (term) => local.get(term) ?? lookup(term),
        counts,
        scores,
        matches,
        fit
      );
      partial[outcome]++;
    }
    if (useCache) retain(scope, index);
    return { rows: select(rows, matches, limit), match };
  }
  return Object.assign(rank, {
    stats: () => ({
      hits,
      misses,
      postingHits,
      postingMisses,
      contractHits,
      contractMisses,
      contractBypasses,
      contractBytes: [...cache.values()].reduce((sum, snapshot) => sum + snapshot.contractBytes, 0),
      partial: { ...partial },
      evictions,
      bytes,
      entries: cache.size
    })
  });
}

export const rankSessionCatalog = createSessionCatalogRanker({ maxBytes: 0 });
