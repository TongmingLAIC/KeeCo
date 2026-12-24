import type { AgentResearch } from '@keeco/contracts';
import type { ArtifactService } from '@keeco/artifacts';
import type { WebSearchService } from '@keeco/websearch';
import type { z } from 'zod';
export interface ResearchTools {
  availability(): { webFetch: boolean; htmlReports: boolean };
  invoke(
    policy: AgentResearch,
    actor: { tenantId: string; userId: string },
    id: string,
    input: unknown,
    key: string,
    signal?: AbortSignal,
    observedUrls?: readonly string[]
  ): Promise<Record<string, unknown>>;
}
export interface ResearchProvider {
  open(options: {
    web(): Pick<WebSearchService, 'fetch'> | null;
    artifacts: ArtifactService | null;
    workspaceId: string;
  }): ResearchTools;
  definitions: readonly {
    id: string;
    description: string;
    schema: z.ZodType;
    sideEffect: 'none' | 'idempotent';
  }[];
}
