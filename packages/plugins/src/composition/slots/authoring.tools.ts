import type { RunRecord } from '@keeco/agent-runtime';
import type { BuiltinToolContribution } from '../../modules/types.js';

export interface AuthoringToolHost {
  actor(run: RunRecord): Promise<{ tenantId: string; actor: string }>;
}
export type AuthoringTools = (host: AuthoringToolHost) => readonly BuiltinToolContribution[];
