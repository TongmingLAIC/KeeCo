import { z } from 'zod';

export const catalogAssetKind = z.enum(['plugin', 'skill', 'mcp', 'agent']);
export type CatalogAssetKind = z.infer<typeof catalogAssetKind>;

export const sessionCatalogQuery = z.strictObject({
  kind: catalogAssetKind.describe('Restrict results to one asset kind.').optional(),
  query: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe('Name or purpose text; matches catalog titles and descriptions.')
    .optional(),
  source: z
    .enum(['host', 'market'])
    .describe('host searches installed products; market searches what can be installed.')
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
  use?:
    | { tool: 'catalog.consult' }
    | { tool: 'skill.read'; name: string }
    | { tool: 'tools.load'; names: string[] }
    | { tool: 'project.files.read'; arguments: { path: string; expectedVersion: number } }
    | undefined;
  additionalUses?: { tool: 'tools.load'; names: string[] }[];
  providerKey?: string;
  nativeOperations?: readonly string[];
  kind: CatalogAssetKind;
  id: string;
  name: string;
  description: string;
  status: 'ready' | 'setup-required' | 'not-installed' | 'listed' | 'unavailable';
  url: string;
  revision?: string;
}

export interface SessionCatalogResult {
  items: SessionCatalogItem[];
  unavailableSources: string[];
  hasMore: boolean;
}
