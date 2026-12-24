import type { RunRecord } from '@keeco/agent-runtime';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { DesktopToolDisplay } from './desktop.files.js';

type Actor = { tenantId: string; userId: string };
type Owner = Actor & { ownerId: string; deviceId: string };
type Access = (run: RunRecord) => Promise<boolean>;
export interface DesktopPathSearch {
  guidance: string;
  access(
    folders: { canSearchPaths(actor: Actor, sessionId: string): Promise<boolean> },
    residentFor?: (
      tenantId: string,
      sessionId: string
    ) => Promise<{
      agentId: string;
      installationId: string;
      ownerId: string;
      ownerUserId: string;
    } | null>
  ): Access;
  tool(
    folders: {
      searchPaths(
        actor: Actor,
        sessionId: string,
        query: { name: string; kind?: 'file' | 'directory' | undefined },
        signal?: AbortSignal
      ): Promise<{
        matches: { path: string; kind: 'file' | 'directory' }[];
        partial: boolean;
        scope: string;
      }>;
    },
    provider: {
      display: DesktopToolDisplay;
      read<T>(identity: Owner, task: () => Promise<T>): Promise<T>;
    },
    allowed: Access
  ): BuiltinToolContribution;
}
