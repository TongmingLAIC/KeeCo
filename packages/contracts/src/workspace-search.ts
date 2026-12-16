import { z } from 'zod';
import type { HostRoute } from './host-route.js';

export const WORKSPACE_SEARCH_PAGE_SIZE = 20;

export const workspaceSearchRequestSchema = z.object({
  language: z.enum(['zh', 'en']).default('zh'),
  query: z.string().trim().max(120).default(''),
  category: z
    .enum([
      'all',
      'files',
      'projects',
      'knowledge',
      'sessions',
      'matters',
      'memory',
      'capabilities',
      'other'
    ])
    .default('all'),
  offset: z.number().int().min(0).max(2000).default(0)
});

export type WorkspaceSearchInput = z.infer<typeof workspaceSearchRequestSchema>;
export interface WorkspaceSearchSource {
  category: Exclude<WorkspaceSearchCategory, 'all'>;
  search(query: string, take: number): Promise<SearchRow[]>;
}

export type WorkspaceSearchCategory = z.infer<typeof workspaceSearchRequestSchema>['category'];
export interface WorkspaceSearchResult {
  id: string;
  kind: string;
  category: Exclude<WorkspaceSearchCategory, 'all'>;
  title: string;
  excerpt: string;
  location: string;
  href: string;
  updatedAt: string;
  matchedField: 'title' | 'content';
}

export type SearchRow = {
  id: string;
  kind: string;
  title: string;
  excerpt: string;
  location: string;
  updated_at: Date;
  matched_field: 'title' | 'content';
  parent_id?: string;
  scope?: string;
};

// Keep the original bridge's bounded page sizes and session-only default.
export const mobileWorkspaceSearchSchema = z.strictObject({
  query: z.string().trim().max(200),
  category: workspaceSearchRequestSchema.shape.category
    .unwrap()
    .extract(['all', 'sessions', 'projects', 'files'])
    .optional(),
  offset: z.number().int().min(0).max(10000).default(0),
  limit: z.number().int().min(1).max(50).default(WORKSPACE_SEARCH_PAGE_SIZE)
});

type Category = WorkspaceSearchResult['category'];

export interface WorkspaceSearchResponse {
  items: WorkspaceSearchResult[];
  unavailable: Category[];
  hasMore: boolean;
  categories?: Category[] | undefined;
}

export interface WorkspaceSearchGrant {
  run<T>(read: () => Promise<T>): Promise<T>;
  check(): Promise<void>;
}

export interface WorkspaceSearchContext {
  sources: readonly WorkspaceSearchSource[];
  authorize?(category: Category): Promise<WorkspaceSearchGrant>;
  failed?(category: Category, error: unknown): void;
}

export function personalWorkspaceSearchSources(read: {
  sessions: WorkspaceSearchSource['search'];
  projects?:
    | ((
        query: string,
        take: number
      ) => Promise<
        readonly {
          id: string;
          name: string;
          description: string;
          updatedAt: string;
        }[]
      >)
    | undefined;
  files?:
    | ((
        query: string,
        take: number
      ) => Promise<
        readonly {
          id: string;
          kind: string;
          name: string;
          excerpt: string;
          parentId?: string | null | undefined;
          updatedAt: string;
          matchedField: 'title' | 'content';
        }[]
      >)
    | undefined;
}): WorkspaceSearchSource[] {
  const sources: WorkspaceSearchSource[] = [{ category: 'sessions', search: read.sessions }];
  const { projects, files } = read;
  if (projects)
    sources.push({
      category: 'projects',
      async search(query, take) {
        return (await projects(query, take)).map((row) => ({
          id: row.id,
          kind: 'project',
          title: row.name,
          excerpt: row.description.slice(0, 180),
          location: '',
          updated_at: new Date(row.updatedAt),
          matched_field: row.name.toLocaleLowerCase().includes(query) ? 'title' : 'content'
        }));
      }
    });
  if (files)
    sources.push({
      category: 'files',
      async search(query, take) {
        return (await files(query, take)).map((row) => ({
          id: row.id,
          kind: row.kind,
          title: row.name,
          excerpt: row.excerpt,
          location: '',
          ...(row.parentId ? { parent_id: row.parentId } : {}),
          updated_at: new Date(row.updatedAt),
          matched_field: row.matchedField
        }));
      }
    });
  return sources;
}

function href(row: SearchRow): string {
  const id = encodeURIComponent(row.id);
  switch (row.kind) {
    case 'project':
      return `/projects?project=${id}`;
    case 'folder':
      return `/files?folderId=${id}`;
    case 'document':
    case 'attachment':
      return `/files?${row.parent_id ? `folderId=${encodeURIComponent(row.parent_id)}&` : ''}fileKind=${row.kind}&fileId=${id}`;
    case 'knowledge-base':
      return `/knowledge?scope=${row.scope}&id=${id}`;
    case 'knowledge-document':
      return `/knowledge?scope=${row.scope}&id=${encodeURIComponent(row.parent_id ?? '')}&documentId=${id}`;
    case 'session':
      return `/session/${id}`;
    case 'matter':
      return `/matter?matterId=${id}`;
    case 'todo':
      return `/?homeView=todos&todoId=${id}`;
    case 'memory':
      return '/memory/personal';
    case 'agent':
      return `/market/agent?id=${id}`;
    case 'skill':
      return `/market/skill?id=${id}`;
    case 'workflow':
      return `/market/workflow?id=${id}`;
    case 'plugin':
      return `/market/plugin?id=${id}&sourceId=${encodeURIComponent(row.scope ?? '')}`;
    case 'standard-plugin':
      return `/market/plugins?plugin=${encodeURIComponent(row.scope!)}`;
    case 'model':
      return '/market/models';
    case 'automation':
      return `/automations?id=${id}`;
    default:
      return '/notifications';
  }
}

export const workspaceSearchRoute = {
  method: 'POST',
  path: '/api/v1/search/query',
  operation: 'session.search',
  body: workspaceSearchRequestSchema,
  handler: (context, { body }) => searchWorkspace(context, body)
} satisfies HostRoute<WorkspaceSearchContext, unknown, unknown, WorkspaceSearchInput>;

export async function searchWorkspace(
  context: WorkspaceSearchContext,
  input: Pick<WorkspaceSearchInput, 'query' | 'category' | 'offset'> & { limit?: number }
): Promise<WorkspaceSearchResponse> {
  const { sources } = context;
  const selected = sources.filter(
    (source) => input.category === 'all' || source.category === input.category
  );
  const limit =
    input.category === 'all'
      ? Math.min(input.limit ?? WORKSPACE_SEARCH_PAGE_SIZE, 5)
      : (input.limit ?? WORKSPACE_SEARCH_PAGE_SIZE);
  const offset = input.category === 'all' ? 0 : input.offset;
  const query = input.query.toLocaleLowerCase();
  const settled = await Promise.allSettled(
    selected.map(async (source) => {
      const use = await context.authorize?.(source.category);
      const read = () => source.search(query, limit + offset + 1);
      return { rows: use ? await use.run(read) : await read(), use };
    })
  );
  const results: WorkspaceSearchResult[] = [];
  const unavailable = new Set<Category>();
  if (!selected.length && input.category !== 'all') unavailable.add(input.category);
  let hasMore = false;
  const grouped = new Map<Category, SearchRow[]>();
  for (const [index, outcome] of settled.entries()) {
    const category = selected[index]!.category;
    try {
      if (outcome.status === 'rejected') throw outcome.reason;
      // A lease may have ended while another source was still reading.
      await outcome.value.use?.check();
      grouped.set(category, [...(grouped.get(category) ?? []), ...outcome.value.rows]);
    } catch (error) {
      context.failed?.(category, error);
      unavailable.add(category);
    }
  }
  for (const [category, candidates] of grouped) {
    const unique = new Map(candidates.map((row) => [`${row.kind}:${row.id}`, row]));
    const rows = [...unique.values()].sort((a, b) => {
      if (category === 'sessions' && a.matched_field !== b.matched_field)
        return a.matched_field === 'title' ? -1 : 1;
      return b.updated_at.getTime() - a.updated_at.getTime() || a.id.localeCompare(b.id);
    });
    if (rows.length > offset + limit) hasMore = true;
    for (const row of rows.slice(offset, offset + limit)) {
      results.push({
        id: row.id,
        kind: row.kind,
        category,
        title: row.title,
        excerpt: row.excerpt ?? '',
        location: row.location,
        href: href(row),
        updatedAt: row.updated_at.toISOString(),
        matchedField: row.matched_field
      });
    }
  }
  results.sort((a, b) => {
    if (a.matchedField !== b.matchedField) return a.matchedField === 'title' ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return {
    items: results,
    unavailable: [...unavailable],
    hasMore,
    categories: [...new Set(sources.map((source) => source.category))]
  };
}
