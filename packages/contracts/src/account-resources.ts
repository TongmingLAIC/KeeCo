import { z } from 'zod';
import type { StarmapAgentGroup } from './starmap-agent-groups.js';
import type { AssetPresentation, AssetText } from './asset-localization.js';

export const enterpriseCapabilityKinds = [
  'agents',
  'skills',
  'plugins',
  'workflows',
  'mcp',
  'directories'
] as const;
export type EnterpriseCapabilityKind = (typeof enterpriseCapabilityKinds)[number];

export interface AccountResourceCatalogEntry extends AssetPresentation {
  id: string;
  name: AssetText;
  providerName?: AssetText | null;
  source: { id: string; name: string; kind: string };
}

export interface AccountResourceCatalog {
  models: AccountResourceCatalogEntry[];
  speechModels?: AccountResourceCatalogEntry[];
  agents: AccountResourceCatalogEntry[];
  agentGroups?: (StarmapAgentGroup & { source: AccountResourceCatalogEntry['source'] })[];
  skills?: AccountResourceCatalogEntry[];
  plugins?: AccountResourceCatalogEntry[];
  workflows?: AccountResourceCatalogEntry[];
  mcp?: AccountResourceCatalogEntry[];
  directories?: AccountResourceCatalogEntry[];
  enterpriseCatalog?: Partial<
    Record<
      EnterpriseCapabilityKind | 'agentGroups',
      {
        denied?: string[];
        unavailable?: string[];
      }
    >
  >;
}

export const accountResourceActionSchema = z.enum([
  'catalog',
  'summary',
  'model',
  'agent',
  'result',
  'cancel',
  'approval'
]);

export const accountResourceRequestSchema = z.strictObject({
  connectionId: z.string().min(1).max(200),
  input: z.record(z.string(), z.unknown()).default({})
});

export const accountResourceCommandSchema = accountResourceRequestSchema.extend({
  action: accountResourceActionSchema
});

export const accountResourceResultSchema = z.strictObject({
  status: z.number().int().min(200).max(599),
  body: z.json()
});

export type AccountResourceCommand = z.infer<typeof accountResourceCommandSchema>;
export type AccountResourceResult = z.infer<typeof accountResourceResultSchema>;
