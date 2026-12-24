import {
  capabilityTerm,
  capabilityRelevanceFloor,
  translatedCapabilityNames,
  sameOwnerBoost
} from './capability-lexicon.js';
import { actionText, declaredOwners, relatedTerms } from './capability-query.js';
import type { CatalogAssetKind } from './session-catalog.js';
import { utf8ByteLength } from './utf8.js';

export const CAPABILITY_INDEX_VERSION = 3;

interface GroupText {
  title: string;
  summary: string;
}

export interface CapabilityDocument {
  name: string;
  owner: string;
  kind?: CatalogAssetKind | 'operation';
  title?: string;
  ownerTitles?: readonly string[];
  description: string;
  keywords?: readonly string[];
  tags?: readonly string[];
  parameters?: unknown;
  groups?: readonly (GroupText & {
    id: string;
    translations?: Readonly<Record<string, GroupText>> | undefined;
  })[];
}

export interface CapabilityRouteConfig {
  minScore: number;
  minOwnerShare: number;
  coverDistinctTerms?: boolean;
  topK: number;
  maxTools: number;
  maxBytes: number;
  maxRouteBytes?: number;
  preset?: readonly string[];
  recent?: readonly string[];
}

interface CapabilityRef {
  name: string;
  owner: string;
  bytes: number;
}

export interface CapabilityRoute {
  selected: (CapabilityRef & { source: 'preset' | 'recent' | 'route' })[];
  bytes: number;
  routeBytes: number;
  score: number;
  ownerShare: number;
  reason: 'matched' | 'no_match' | 'below_threshold' | 'ambiguous' | 'budget' | 'held';
}

export interface CapabilityIndex {
  readonly modules: readonly { owner: string; title: string; count: number }[];
  readonly cards: readonly (CapabilityRef & {
    title: string;
    required: readonly string[];
    groups: readonly string[];
  })[];
  rank(query: string): (CapabilityRef & { score: number })[];
  route(query: string, config: CapabilityRouteConfig): CapabilityRoute;
}

function validateConfig(config: CapabilityRouteConfig) {
  const { minScore, minOwnerShare, topK, maxTools, maxBytes, maxRouteBytes = maxBytes } = config;
  if (
    !Number.isFinite(minScore) ||
    minScore < 0 ||
    !Number.isFinite(minOwnerShare) ||
    minOwnerShare < 0 ||
    minOwnerShare > 1 ||
    !Number.isSafeInteger(topK) ||
    topK < 1 ||
    ![maxTools, maxBytes, maxRouteBytes].every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    throw new RangeError('Invalid capability route configuration');
}

function parameterFields(schema: unknown) {
  const names = new Set<string>();
  const required: string[] = [];
  const queue = [schema];
  while (queue.length) {
    const entry = queue.pop();
    if (!entry || typeof entry !== 'object') continue;
    const node = entry as Record<string, unknown>;
    if (entry === schema && Array.isArray(node.required))
      for (const key of node.required) if (typeof key === 'string') required.push(key);
    if (node.properties && typeof node.properties === 'object') {
      for (const [name, field] of Object.entries(node.properties)) {
        names.add(name);
        queue.push(field);
      }
    }
    queue.push(node.items);
    for (const branch of [node.oneOf, node.anyOf, node.allOf])
      if (Array.isArray(branch)) for (const child of branch) queue.push(child);
  }
  return { fields: [...names], required };
}

// Whole words keep short English fragments from matching inside an identifier.
const stop = new Set(
  (
    'a all an and any are as at be before but by can could do does during for from has have how i if in into is it its just may me my of on or our please should so some that the their these this those to was we were what when where which who will with would you your ' +
    'about after again already also am been did down each even first get give help here last like many more now off one only other out right show still take then there through up use want while yet ' +
    '比较 一份 这次 上面 当前 一个 一下 一些 什么 这个 那个 这些 那些 我的 现在 请你 给我 看看 能否 可以 需要 是否 如何 怎么 已经 里面 哪些 哪个'
  ).split(' ')
);

function words(value: string) {
  const text = value
    .normalize('NFKC')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase();
  const result = new Set<string>();
  for (const token of text.match(/[a-z0-9]+|\p{Script=Han}+\d*/gu) ?? []) {
    if (/\p{Script=Han}/u.test(token)) {
      const chars = Array.from(token);
      for (let i = 1; i < chars.length; i++) {
        const pair = chars[i - 1]! + chars[i]!;
        if (!stop.has(pair)) result.add(pair);
      }
    } else if (token.length > 1 && !stop.has(token)) {
      result.add(capabilityTerm(token));
    }
  }
  return result;
}

// Repeated labels, translations and group copy are a single piece of evidence.
function evidence(document: CapabilityDocument, fields: string[]) {
  const terms = new Map<string, number>();
  function add(value: string | undefined, weight: number) {
    if (!value) return;
    for (const term of words(value)) terms.set(term, Math.max(weight, terms.get(term) ?? 0));
  }
  const parts = document.name.split('.');
  add(parts.pop(), 5);
  for (const part of parts) add(part, 3);
  add(document.owner, 1.5);
  if (document.title !== document.name) add(document.title, 5);
  for (const keyword of document.keywords ?? []) add(keyword, 3);
  add(
    document.description,
    Math.max(1, 2.5 / Math.sqrt(Math.max(1, document.description.length / 120)))
  );
  for (const group of document.groups ?? []) {
    for (const text of [group, ...Object.values(group.translations ?? {})]) {
      add(text.title, 1.5);
      add(text.summary, 1);
    }
  }
  for (const tag of document.tags ?? []) add(tag, 0.75);
  for (const field of fields) add(field, 0.4);
  return terms;
}

function indexDocument(document: CapabilityDocument) {
  const { name, owner, description, title, parameters = {}, groups = [] } = document;
  if (!name.trim() || !owner.trim()) throw new Error('Missing capability name or owner');
  const operation = document.kind === undefined || document.kind === 'operation';
  const bytes = operation ? utf8ByteLength(JSON.stringify({ name, description, parameters })) : 0;
  const { fields, required } = parameterFields(operation ? parameters : undefined);
  return {
    name,
    owner,
    bytes,
    operation,
    title: (title || description || name).split(/[\r\n]/u, 1)[0]!,
    required,
    groups: groups.map((group) => group.id).sort(),
    fields
  };
}

const acknowledgement =
  /^(?:请你?|麻烦你?|那就|好[的嘞哒]?|可以|没问题|行|吧|嗯|啊|收到|谢谢|继续(?:下去|执行|做)?|接着[来做]?|进入|下一步|下一个(?:步骤|环节)?|ok(?:ay)?|yes|yep|sure|please|continue|proceed|go(?:on|ahead)|carryon|next(?:step)?|soundsgood|thanks|thankyou)+$/iu;
const compareName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Supply only the caller's discoverable bindings. Search never grants execution authority. */
export function createCapabilityIndex(documents: readonly CapabilityDocument[]): CapabilityIndex {
  type Entry = Omit<ReturnType<typeof indexDocument>, 'fields'>;
  const postings = new Map<string, { matches: [Entry, number, boolean][]; operations: number }>();
  const entries = documents
    .map((document) => {
      const { fields, ...entry } = indexDocument(document);
      const names = words(entry.name);
      for (const [term, weight] of evidence(document, fields)) {
        let list = postings.get(term);
        if (!list) {
          list = { matches: [], operations: 0 };
          postings.set(term, list);
        }
        list.matches.push([entry, weight, names.has(term)]);
        if (entry.operation) list.operations++;
      }
      return entry;
    })
    .sort((a, b) => compareName(a.name, b.name));
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  if (entries.length !== byName.size) throw new Error('Duplicate capability name');
  const modules = new Map<string, { owner: string; title: string; count: number }>();
  const cards: CapabilityIndex['cards'][number][] = [];
  for (const { name, owner, operation, title, bytes, required, groups } of entries) {
    if (!operation) continue;
    cards.push({ name, owner, title, bytes, required, groups: [...groups] });
    const module = modules.get(owner) ?? {
      owner,
      title: byName.get(owner)?.operation === false ? byName.get(owner)!.title : owner,
      count: 0
    };
    module.count++;
    modules.set(owner, module);
  }

  const identifyOwners = declaredOwners(documents);

  function matches(query: string, operationsOnly: boolean) {
    const scores = new Map<Entry, { total: number; purpose: boolean }>();
    const text = actionText(query, operationsOnly);
    if (!text.trim()) return [];
    const { intent, named } = identifyOwners(text);
    if (!operationsOnly)
      for (const owner of named) {
        const product = byName.get(owner);
        if (product && !product.operation && product.owner === owner)
          scores.set(product, { total: 5, purpose: true });
      }
    const terms = words(intent);
    if (/(?:how many|几[个件项条]|多少|数一下)/iu.test(intent)) terms.add('count');
    if (/(?:what.{0,20}status|how far|到哪一步|进展如何|是否成功)/iu.test(intent))
      terms.add('status');
    if (/(?:call off|终止|撤掉)/iu.test(intent)) terms.add('cancel');
    const aliases = words([...translatedCapabilityNames(intent)].join(' '));
    const related = relatedTerms(terms);
    for (const token of new Set([...terms, ...aliases, ...related])) {
      const list = postings.get(token);
      if (!list) continue;
      const corpusSize = operationsOnly ? cards.length : entries.length;
      const frequency = operationsOnly ? list.operations : list.matches.length;
      const direct = terms.has(token);
      const weight =
        Math.log((corpusSize + 1) / (frequency + 0.5)) *
        (direct ? 1 : related.has(token) ? 0.55 : 0.25);
      for (const [entry, strength, inName] of list.matches) {
        if (operationsOnly && !entry.operation) continue;
        if (!direct && !inName && (!related.has(token) || strength < 2)) continue;
        const hit = scores.get(entry) ?? { total: 0, purpose: false };
        hit.total += strength * weight;
        if (strength > 0.75) hit.purpose = true;
        scores.set(entry, hit);
      }
    }
    const ranked = [];
    let bestScore = 0;
    let bestOwner: string | undefined;
    for (const [entry, { total, purpose }] of scores) {
      const score = named.has(entry.owner) ? 2.5 * total + 14 : total;
      if (operationsOnly && !purpose) continue;
      ranked.push({ name: entry.name, owner: entry.owner, bytes: entry.bytes, score });
      if (score > bestScore) {
        bestScore = score;
        bestOwner = entry.owner;
      } else if (score === bestScore && entry.owner !== bestOwner) bestOwner = undefined;
    }
    // A tie across owners must not become a confident route through the owner boost.
    for (const match of ranked) if (match.owner === bestOwner) match.score *= sameOwnerBoost;
    return ranked.sort((a, b) => b.score - a.score || compareName(a.name, b.name));
  }

  function route(query: string, config: CapabilityRouteConfig): CapabilityRoute {
    validateConfig(config);
    const { maxTools, maxBytes, maxRouteBytes = maxBytes, topK } = config;
    const result: CapabilityRoute = {
      selected: [],
      bytes: 0,
      routeBytes: 0,
      score: 0,
      ownerShare: 0,
      reason: 'no_match'
    };
    const held = new Set<string>();
    function admit(name: string, source: CapabilityRoute['selected'][number]['source']) {
      const entry = byName.get(name);
      if (!entry?.operation || held.has(name) || result.selected.length >= maxTools) return;
      const { owner, bytes } = entry;
      if (
        bytes > 8192 ||
        bytes + result.bytes > maxBytes ||
        (source === 'route' && bytes + result.routeBytes > maxRouteBytes)
      )
        return;
      result.selected.push({ name, owner, bytes, source });
      held.add(name);
      result.bytes += bytes;
      if (source === 'route') result.routeBytes += bytes;
    }
    for (const name of config.preset ?? []) admit(name, 'preset');
    for (const name of config.recent ?? []) admit(name, 'recent');

    const text = query.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
    if (!text || acknowledgement.test(text)) return result;
    const ranked = matches(query, true);
    const best = ranked[0];
    if (!best) return result;
    result.score = best.score;
    // Tied entries share the remaining slots. Neither catalog order nor a large
    // family of equally weak alternatives should change the size of the vote.
    const cutoff = ranked[topK - 1]?.score;
    let total = 0,
      own = 0,
      above = 0,
      atCutoff = 0,
      ownAtCutoff = 0,
      tied = false;
    for (const match of ranked) {
      if (cutoff !== undefined && match.score < cutoff) break;
      const same = match.owner === best.owner;
      if (!same && match.score === best.score) tied = true;
      if (match.score === cutoff) {
        atCutoff++;
        if (same) ownAtCutoff++;
      } else {
        above++;
        total += match.score;
        if (same) own += match.score;
      }
    }
    if (cutoff !== undefined) {
      const remaining = (topK - above) * cutoff;
      total += remaining;
      own += remaining * (ownAtCutoff / atCutoff);
    }
    result.ownerShare = own / total;
    // Multiple independently named subjects may split the owner vote. Spend
    // one slot per new term, never on incidental matches in long descriptions.
    if (
      config.coverDistinctTerms &&
      best.score >= config.minScore &&
      (tied || result.ownerShare < config.minOwnerShare)
    ) {
      const uncovered = words(actionText(query, true));
      for (const match of ranked.slice(0, topK)) {
        if (match.score < Math.max(config.minScore, best.score * capabilityRelevanceFloor)) break;
        const entry = byName.get(match.name)!;
        const terms = words(entry.title + ' ' + entry.name.split('.').slice(1).join(' '));
        const added = [...terms].filter((term) => uncovered.has(term));
        if (!added.length) continue;
        admit(match.name, 'route');
        if (held.has(match.name)) for (const term of added) uncovered.delete(term);
        if (result.selected.length >= maxTools) break;
      }
      if (result.routeBytes) {
        result.reason = 'matched';
        return result;
      }
    }
    if (best.score < config.minScore) result.reason = 'below_threshold';
    else if (tied || result.ownerShare < config.minOwnerShare) result.reason = 'ambiguous';
    else {
      const groups = new Set(byName.get(best.name)!.groups);
      for (const match of ranked) {
        if (match.score < best.score * capabilityRelevanceFloor) break;
        if (
          match !== best &&
          (match.owner !== best.owner ||
            !byName.get(match.name)!.groups.some((id) => groups.has(id)))
        )
          continue;
        admit(match.name, 'route');
        if (!held.has(best.name) || result.selected.length === maxTools) break;
      }
      result.reason = result.routeBytes ? 'matched' : held.has(best.name) ? 'held' : 'budget';
    }
    return result;
  }
  return {
    modules: [...modules.values()].sort((a, b) => compareName(a.owner, b.owner)),
    cards,
    rank: (query) => matches(query, false),
    route
  };
}
