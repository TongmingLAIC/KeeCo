import type { AssetPresentation } from '@keeco/contracts';

type CatalogEntry = AssetPresentation & { id: string };
type Draft = { version: number; digest: string };

export interface ConversionInstallations {
  resolveInstalledConfig(input: {
    tenantId: string;
    agentId: string;
  }): Promise<{ installation: { id: string; releaseId: string } }>;
}

export interface ConversionDrafts {
  findAgentByIdempotencyKey(tenantId: string, key: string): Promise<CatalogEntry | null>;
  findWorkflowByIdempotencyKey(tenantId: string, key: string): Promise<CatalogEntry | null>;
  getDraft(tenantId: string, agentId: string): Promise<Draft | null>;
  getWorkflowDraft(tenantId: string, workflowId: string): Promise<Draft | null>;
}

export interface ConversionSkills {
  getSkill(tenantId: string, reference: { key: string }): Promise<CatalogEntry>;
  getDraft(
    tenantId: string,
    skillId: string,
    ownerUserId: string
  ): Promise<{ contentDigest: string } | null>;
  createSkill(input: {
    tenantId: string;
    key: string;
    name: string;
    actor: string;
  }): Promise<CatalogEntry>;
  putDraft(input: {
    tenantId: string;
    skillId: string;
    ownerUserId: string;
    sourceRef: string;
    sourceDigest: string;
    content: string;
  }): Promise<{ contentDigest: string }>;
}
