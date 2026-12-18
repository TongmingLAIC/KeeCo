import { z } from 'zod';

export const catalogAssetKind = z.enum(['plugin', 'skill', 'mcp', 'agent']);
export type CatalogAssetKind = z.infer<typeof catalogAssetKind>;

export const sessionCatalogQuery = z.strictObject({
  reviewRequests: z
    .boolean()
    .describe(
      'Use true only to help an administrator review pending enterprise resource requests. Returns the protected review page instead of catalog results. Does not approve anything.'
    )
    .optional(),
  kind: catalogAssetKind.describe('Restrict results to one asset kind.').optional(),
  query: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe(
      'One or two name or purpose words; matches names, descriptions and tags. Omit it to list every entry of the kind.'
    )
    .optional(),
  source: z
    .enum(['host', 'market'])
    .describe(
      'host checks visible resources and their current state. market searches listings, which alone do not establish installation or access.'
    )
    .default('host'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .describe('Maximum catalog entries to return (1-50; default 8).')
    .default(8)
});
export type SessionCatalogQuery = z.infer<typeof sessionCatalogQuery>;

/** Discovery references are descriptive. Only the resource owner can create an execution pin. */
export const sessionCatalogTarget = z.strictObject({
  kind: z.enum(['agent', 'skill']),
  id: z.string().min(1).max(512)
});
export type SessionCatalogTarget = z.infer<typeof sessionCatalogTarget>;
export interface SessionCatalogItem {
  setup?: 'install' | 'enable' | 'configure' | 'authorize' | 'contact-admin' | 'manage-grant';
  grantUrl?: string;
  use?:
    | { tool: 'catalog.consult' }
    | { tool: 'skill.read'; name: string }
    | { tool: 'tools.load'; names: string[] }
    | { tool: 'workspace.files.read'; arguments: { path: string; expectedVersion: number } }
    | undefined;
  additionalUses?: { tool: 'tools.load'; names: string[] }[];
  providerKey?: string;
  nativeOperations?: readonly string[];
  kind: CatalogAssetKind;
  id: string;
  name: string;
  description: string;
  status:
    | 'ready'
    | 'setup-required'
    | 'not-installed'
    | 'disabled'
    | 'unauthorized'
    | 'listed'
    | 'unavailable';
  admissionReason?: 'enterprise_grant_required';
  url: string;
  revision?: string;
}

export interface SessionCatalogResult {
  reviewUrl?: string;
  items: SessionCatalogItem[];
  unavailableSources: string[];
  hasMore: boolean;
  /** Present when no entry contains every query word and the items only share some of them. */
  match?: 'partial';
}

/** A catalog row as the search sees it. keywords are search-only vocabulary such
 * as tags and names in other locales; they are never part of a result. */
export interface SessionCatalogSearchRow {
  kind: CatalogAssetKind;
  id: string;
  name: string;
  description: string;
  status?: SessionCatalogItem['status'];
  keywords?: readonly string[];
}

/** A query that names the kind itself ("插件", "skills") lists that kind rather
 * than only the rows whose description happens to contain the word. */
const kindWords: Record<CatalogAssetKind, string> = {
  plugin: 'plugin plugins 插件',
  skill: 'skill skills 技能',
  mcp: 'mcp',
  agent: 'agent agents 智能体'
};

const categoryTerms = new Set(Object.values(kindWords).flatMap((terms) => terms.split(' ')));
export function isCatalogKindQuery(query: string): boolean {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((term) => categoryTerms.has(term));
}

/**
 * Deterministic catalog match shared by the host catalog and live session assets.
 * Rows containing every query word are returned exactly as before. When none
 * does, rows sharing some words are ranked by how rare and how prominent the
 * shared words are and reported as a partial match, so one unmatched word no
 * longer turns an installed product into "nothing found".
 */
export function rankSessionCatalog<T extends SessionCatalogSearchRow>(
  rows: readonly T[],
  query: string | undefined
): { rows: T[]; match: 'all' | 'partial' } {
  const byStatus = (a: T, b: T) =>
    Number(b.status === 'ready') - Number(a.status === 'ready') ||
    a.name.localeCompare(b.name) ||
    a.id.localeCompare(b.id);
  const lower = query?.toLocaleLowerCase().trim() ?? '';
  if (!lower) return { rows: [...rows].sort(byStatus), match: 'all' };
  const indexed = rows.map((row) => {
    const fields = {
      name: row.name.toLocaleLowerCase(),
      keywords: (row.keywords ?? []).join(' ').toLocaleLowerCase(),
      id: row.id.toLocaleLowerCase(),
      description: row.description.toLocaleLowerCase(),
      kind: kindWords[row.kind]
    };
    return { row, fields, text: Object.values(fields).join(' ') };
  });
  const words = lower.split(/\s+/);
  const complete = indexed.filter((entry) => words.every((word) => entry.text.includes(word)));
  if (complete.length) {
    const named = (entry: (typeof indexed)[number]) => {
      if (entry.fields.id === lower || entry.fields.name === lower) return 2;
      return Number(words.every((word) => entry.fields.name.includes(word)));
    };
    return {
      rows: complete
        .sort((a, b) => named(b) - named(a) || byStatus(a.row, b.row))
        .map((entry) => entry.row),
      match: 'all'
    };
  }
  // Chinese purposes have no spaces: compare bigrams as well as whole words. A run
  // of n characters holds about n/2 words, shared by its n-1 overlapping bigrams.
  const terms = new Map<string, number>();
  for (const word of lower.match(/[\p{L}\p{N}]+/gu) ?? []) terms.set(word, 1);
  for (const phrase of lower.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    const weight = phrase.length / 2 / (phrase.length - 1);
    for (let i = 0; i < phrase.length - 1; i++) {
      const term = phrase.slice(i, i + 2);
      terms.set(term, Math.max(terms.get(term) ?? 0, weight));
    }
  }
  const weights = { name: 4, keywords: 3, id: 2, description: 1, kind: 1 } as const;
  const scored = indexed
    .map((entry) => {
      let score = 0;
      for (const [term, weight] of terms) {
        if (!entry.text.includes(term)) continue;
        const found = indexed.filter((other) => other.text.includes(term)).length;
        const rarity = Math.log(1 + (indexed.length - found + 0.5) / (found + 0.5));
        const field = (Object.keys(weights) as (keyof typeof weights)[]).find((key) =>
          entry.fields[key].includes(term)
        )!;
        score += weight * rarity * weights[field];
      }
      return { row: entry.row, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || byStatus(a.row, b.row));
  return { rows: scored.map((entry) => entry.row), match: 'partial' };
}
