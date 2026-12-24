import type { WebSearchService } from '@keeco/websearch';
import type { RunRecord } from '@keeco/agent-runtime';
export interface WebSearchToolsHost {
  web: () => Pick<WebSearchService, 'search' | 'fetch'> | null;
  authorizeRun?: (run: RunRecord) => Promise<boolean>;
}
