import type { AgentDebugPluginSealRecord } from './plugin-resolution.js';
import type { AgentSpec } from './spec.js';

/**
 * Agent authoring snapshot record. The legacy agent debug
 * compile chain — `AgentDebugService`, its `/api/v1/agents/debug-snapshots*`
 * routes, and the `agent_debug_runtime_revisions` store surface — was retired
 * in the 2026-10 agent development cycle: it had no product consumers, and
 * debug conversations now run through the unified session debug authority
 * (`packages/execution-plane/src/agent-session-debug.ts`), which seals its
 * own purpose='debug' snapshots through `insertAgentSnapshot` /
 * `getAgentSnapshot` / `purgeExpiredDebugSnapshots`. Historical
 * `agent_debug_revisions` rows are preserved; no writer remains.
 */

export interface AgentAuthoringSnapshotRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly agentId: string;
  readonly purpose: 'admission' | 'debug';
  readonly behaviorDigest: string;
  readonly authorityDigest: string;
  readonly workflowBindings: readonly Record<string, unknown>[];
  /** Sealed plugin capability evidence; empty for every historical row. */
  readonly capabilityResolutions: readonly AgentDebugPluginSealRecord[];
  readonly viewDigest: string;
  readonly canonicalSpec: AgentSpec | undefined;
  readonly createdBy: string;
  readonly createdAt: Date;
}
