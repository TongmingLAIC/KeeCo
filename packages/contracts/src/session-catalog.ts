import { z } from 'zod';

export const catalogAssetKind = z.enum(['plugin', 'skill', 'mcp', 'agent', 'workflow', 'model']);
export type CatalogAssetKind = z.infer<typeof catalogAssetKind>;
// The plugin.* namespace executes installed packages under a sealed operation grant.
export const catalogSearchTool = (kind: CatalogAssetKind) =>
  kind === 'plugin' ? 'plugins.search' : kind + '.search';
export const catalogSearchTools: readonly string[] =
  catalogAssetKind.options.map(catalogSearchTool);

export const catalogReadTool = (kind: CatalogAssetKind) =>
  kind === 'plugin' ? 'plugins.read' : kind + '.read';
export const catalogReadTools: readonly string[] = catalogAssetKind.options.map(catalogReadTool);
// skill.read is owned by the skills plugin and reads the verified instruction revision.
export const catalogDetailKinds = catalogAssetKind.options.filter((kind) => kind !== 'skill');
export const catalogDetailTools: readonly string[] = catalogDetailKinds.map(catalogReadTool);
export const catalogDiscoveryTools: readonly string[] = [
  ...catalogSearchTools,
  ...catalogDetailTools
];
// The Session driver owns these protocol operations across tool providers.
export const sessionToolLoader = 'tools.load';
export const sessionControlTools: readonly string[] = [
  sessionToolLoader,
  ...catalogDiscoveryTools,
  'catalog.consult',
  'catalog.result',
  'agent.plan',
  'agent.executePlan',
  'agent.finish',
  'agent.result'
];
export const sessionPrimitiveTools = {
  runtime: [
    'session.member.result',
    'session.prompt',
    'session.attachment.read',
    'session.evidence.read',
    'session.targets',
    'session.delegation.events',
    'session.delegation.respond',
    'session.delegation.cancel',
    'session.delegate',
    'session.continue.remote',
    'session.delegations',
    'session.surface.publish',
    'session.resource.read',
    'session.resource.link',
    'session.title'
  ],
  questions: ['session.question'],
  management: [
    'session.search',
    'session.read',
    'session.messages.read',
    'session.status',
    'session.current',
    'session.create',
    'session.update',
    'session.archive',
    'session.restore',
    'session.project.assign'
  ]
} as const;
export const sessionCatalogRead = Symbol('sessionCatalogRead');
/** The host requests run-visible summaries only for domains it actually searches. */
export const sessionCatalogLive = Symbol('sessionCatalogLive');
/** The current Run can contribute already authorized metadata, never new execution pins. */
export const sessionCatalogContracts = Symbol('sessionCatalogContracts');
export const catalogReadQuery = z.strictObject({
  id: z.string().min(1).max(512).describe('Exact resource ID returned by search.'),
  source: z.enum(['host', 'market']).default('host'),
  revision: z.string().min(1).max(512).describe('Reject a different revision.').optional()
});
export const catalogResourceQuery = z.strictObject({
  reviewRequests: z
    .boolean()
    .describe(
      'Use true only to help an administrator review pending enterprise resource requests. Returns the protected review page instead of catalog results. Does not approve anything.'
    )
    .optional(),
  query: z.string().trim().min(1).max(500).describe('Name or purpose. Omit to browse.').optional(),
  source: z
    .enum(['host', 'market'])
    .describe(
      'host checks visible resources and their current state. market searches listings, which alone do not establish installation or access.'
    )
    .default('host'),
  limit: z.number().int().min(1).max(50).default(8)
});
export const sessionCatalogQuery = catalogResourceQuery
  .extend({
    kind: catalogAssetKind.describe('Restrict results to one asset kind.').optional(),
    kinds: z
      .array(catalogAssetKind)
      .min(1)
      .max(catalogAssetKind.options.length)
      .describe('Only these types, instead of kind.')
      .optional(),
    prefer: z
      .array(catalogAssetKind)
      .min(1)
      .max(catalogAssetKind.options.length)
      .describe(
        'Host query only, without kind/kinds. Stop on a ready full match. Omit for comparisons.'
      )
      .optional()
  })
  .refine(
    ({ kind, kinds, prefer, query, source }) =>
      !(kind && kinds) && (!prefer || (!kind && !kinds && !!query && source === 'host')),
    'Use one of kind, kinds or prefer. prefer requires a host query.'
  );
export type SessionCatalogQuery = z.infer<typeof sessionCatalogQuery> & {
  [sessionCatalogContracts]?: (
    items: readonly SessionCatalogItem[]
  ) => Promise<ReadonlyMap<SessionCatalogItem, readonly CatalogCapabilityContract[]>>;
  [sessionCatalogProducts]?: true;
  [sessionCatalogRead]?: { id: string };
  [sessionCatalogLive]?: (
    kind?: SessionCatalogTarget['kind']
  ) => Promise<readonly (SessionCatalogItem & SessionCatalogTarget)[]>;
};

export function planSessionCatalog(query: SessionCatalogQuery): CatalogAssetKind[] {
  if (query.kind) return [query.kind];
  if (query.kinds) return [...new Set(query.kinds)];
  return [...catalogAssetKind.options];
}

/** Discovery references are descriptive. Only the resource owner can create an execution pin. */
export const sessionCatalogTarget = z.strictObject({
  kind: z.enum(['agent', 'skill']),
  id: z.string().min(1).max(512)
});
export type SessionCatalogTarget = z.infer<typeof sessionCatalogTarget>;
export interface SessionCatalogDetail {
  tags?: readonly string[];
  publisher?: string;
  version?: string;
  distribution?: string;
  permissions?: readonly string[];
  capabilityPolicy?: string;
  networkPolicy?: string;
  deploymentTarget?: string;
  capabilities?: readonly string[];
  dependencyKinds?: readonly string[];
  triggers?: readonly string[];
  inputs?: readonly string[];
  outputs?: readonly string[];
  nodeCount?: number;
  nodeKinds?: readonly string[];
  definition?: 'draft' | 'release' | 'installed';
  maxOutputTokens?: number;
  webSearchEnabled?: boolean;
  pricing?: { currency?: string; inputPer1k?: string; outputPer1k?: string };
  invocationName?: string;
  operations?: readonly {
    name: string;
    description?: string;
    parameters?: readonly string[];
    required?: readonly string[];
  }[];
  nextOffset?: number;
}
export const catalogUseTools = {
  consult: 'catalog.consult',
  instructions: 'skill.read',
  file: 'workspace.files.read'
} as const;

export function isCatalogUseTool(kind: CatalogAssetKind, tool: string) {
  if (tool === catalogUseTools.consult) return kind === 'agent' || kind === 'skill';
  return (
    kind === 'skill' && (tool === catalogUseTools.instructions || tool === catalogUseTools.file)
  );
}

export interface SessionCatalogItem {
  detail?: SessionCatalogDetail;
  read?: { tool: string; arguments: z.infer<typeof catalogReadQuery> };
  setup?: 'install' | 'enable' | 'configure' | 'authorize' | 'contact-admin' | 'manage-grant';
  grantUrl?: string;
  model?: {
    types: readonly string[];
    features: readonly string[];
    protocols: readonly string[];
    capabilities: readonly string[];
    contextLength: number | null;
  };
  workflow?: {
    tags: readonly string[];
    releaseStatus: 'not_released' | 'revoked' | 'stable' | 'beta' | 'canary';
    installed: boolean;
  };
  use?:
    | { tool: typeof catalogUseTools.consult }
    | { tool: typeof catalogUseTools.instructions; name: string }
    | { tool: typeof sessionToolLoader; names: string[] }
    | { tool: typeof catalogUseTools.file; arguments: { path: string; expectedVersion: number } }
    | undefined;
  additionalUses?: { tool: typeof sessionToolLoader; names: string[] }[];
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

export function catalogDirectUse({
  kind,
  id,
  use
}: Pick<SessionCatalogItem, 'kind' | 'id' | 'use'>) {
  if (!use || !isCatalogUseTool(kind, use.tool)) return;
  if (use.tool === catalogUseTools.instructions && use.name !== id) return;
  return use.tool;
}

/** The host can resolve operation ownership without serializing other visible products. */
export const sessionCatalogProducts = Symbol('sessionCatalogProducts');
export interface SessionCatalogResult {
  reviewUrl?: string;
  [sessionCatalogProducts]?: readonly SessionCatalogItem[];
  searchedKinds?: CatalogAssetKind[];
  items: SessionCatalogItem[];
  unavailableSources: string[];
  hasMore: boolean;
  /** Present when no entry contains every query word and the items only share some of them. */
  match?: 'partial';
}

/** Each entry describes one operation. Missing fields are unknown, not a denial. */
export interface CatalogCapabilityContract {
  /** Run-local projections must not survive an authorization check. */
  volatile?: boolean;
  operation?: string;
  objects?: readonly string[];
  /** Parameter names are hints, not an exhaustive input format declaration. */
  parameters?: readonly string[];
  inputs?: readonly string[];
  outputs?: readonly string[];
  constraints?: readonly string[];
  readOnly?: boolean;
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
  contracts?: readonly CatalogCapabilityContract[];
}

export {
  catalogContractMatch,
  isCatalogFormat,
  hasCatalogContractIntent,
  catalogContractEvaluator
} from './session-catalog-contract.js';
export {
  catalogKindWords,
  isCatalogKindQuery,
  createSessionCatalogRanker,
  rankSessionCatalog,
  type SessionCatalogRankingOptions
} from './session-catalog-ranking.js';
