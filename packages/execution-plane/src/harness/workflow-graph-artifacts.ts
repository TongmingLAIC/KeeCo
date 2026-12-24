import type { AgentPlatformStore } from '@keeco/agent-platform';
import type {
  WorkflowExecutionRecord,
  WorkflowExecutionStore
} from './workflow-execution-store.js';

export type WorkflowGraphReference = Pick<
  WorkflowExecutionRecord,
  'tenantId' | 'workflowId' | 'runtimeAuthority' | 'runtimeRevisionId'
>;
export interface AgentPluginArtifactReference {
  tenantId: string;
  agentId: string;
  candidateId: string;
  bindingId: string;
  resolutionDigests: readonly string[];
}
export interface WorkflowGraphArtifactPort {
  execution(
    tenantId: string,
    executionId: string,
    runId: string
  ): Promise<WorkflowExecutionRecord | null>;
  sealedSpec(reference: WorkflowGraphReference): Promise<unknown | null>;
  pluginDigest(reference: WorkflowGraphReference, bindingId: string): Promise<string | undefined>;
  agentPluginDigest(input: AgentPluginArtifactReference): Promise<string | undefined>;
  agentDebugPluginDigest(input: {
    tenantId: string;
    agentId: string;
    snapshotId: string;
    bindingId: string;
  }): Promise<string | undefined>;
}

/** Immutable graph facts, never current drafts or implicit authorization. The run's sealed binding and dispatch authority still revalidate execution. */
export class StoredWorkflowGraphArtifacts implements WorkflowGraphArtifactPort {
  constructor(
    private readonly platform: AgentPlatformStore,
    private readonly executions?: WorkflowExecutionStore
  ) {}

  async execution(tenantId: string, executionId: string, runId: string) {
    if (!this.executions)
      throw Object.assign(new Error('Workflow execution storage is unavailable'), {
        code: 'workflow_storage_unavailable'
      });
    const record = await this.executions.get(tenantId, executionId);
    return record?.agentRunId === runId ? record : null;
  }

  private async artifact(reference: WorkflowGraphReference): Promise<{
    spec: unknown;
    candidateId: string | null;
    pluginDigests: readonly string[];
  } | null> {
    const { tenantId, workflowId, runtimeRevisionId } = reference;
    if (reference.runtimeAuthority === 'debug') {
      const revision = await this.platform.getWorkflowDebugRevision(tenantId, runtimeRevisionId);
      if (!revision || revision.workflowId !== workflowId) return null;
      const snapshot = await this.platform.getWorkflowSnapshot(tenantId, revision.snapshotId);
      if (
        !snapshot ||
        snapshot.workflowId !== workflowId ||
        snapshot.purpose !== 'debug' ||
        snapshot.canonicalSpec == null
      )
        return null;
      return {
        spec: snapshot.canonicalSpec,
        candidateId: revision.candidateId ?? null,
        pluginDigests: revision.pluginResolutionDigests ?? []
      };
    }
    if (reference.runtimeAuthority !== 'production') return null;
    const runtime = await this.platform.getWorkflowRuntimeRevision(tenantId, runtimeRevisionId);
    if (!runtime || runtime.workflowId !== workflowId) return null;
    const revision = await this.platform.getWorkflowRevision(tenantId, runtime.revisionId);
    if (
      !revision ||
      revision.workflowId !== workflowId ||
      revision.revisionDigest !== runtime.revisionDigest
    )
      return null;
    return {
      spec: revision.canonicalSpec,
      candidateId: revision.candidateId,
      pluginDigests: runtime.pluginResolutionDigests
    };
  }

  async sealedSpec(reference: WorkflowGraphReference): Promise<unknown | null> {
    // Historical observation can read a revoked artifact. This read grants no execution right.
    return (await this.artifact(reference))?.spec ?? null;
  }

  async pluginDigest(reference: WorkflowGraphReference, bindingId: string) {
    const artifact = await this.artifact(reference);
    if (!artifact?.candidateId) return undefined;
    const candidate = await this.platform.getWorkflowCandidate(
      reference.tenantId,
      artifact.candidateId
    );
    if (!candidate || candidate.workflowId !== reference.workflowId) return undefined;
    const pins = await this.platform.listWorkflowPluginResolutions(
      reference.tenantId,
      artifact.candidateId
    );
    return pins.find(
      (pin) =>
        pin.workflowId === reference.workflowId &&
        pin.bindingId === bindingId &&
        artifact.pluginDigests.includes(pin.resolutionDigest)
    )?.resolutionDigest;
  }

  async agentPluginDigest(input: AgentPluginArtifactReference) {
    const candidate = await this.platform.getCandidate(input.tenantId, input.candidateId);
    if (!candidate || candidate.agentId !== input.agentId) return undefined;
    const pins = await this.platform.listPluginResolutions(input.tenantId, input.candidateId);
    return pins.find(
      (pin) =>
        pin.agentId === input.agentId &&
        pin.bindingId === input.bindingId &&
        input.resolutionDigests.includes(pin.resolutionDigest)
    )?.resolutionDigest;
  }

  async agentDebugPluginDigest(input: {
    tenantId: string;
    agentId: string;
    snapshotId: string;
    bindingId: string;
  }) {
    const snapshot = await this.platform.getAgentSnapshot(input.tenantId, input.snapshotId);
    if (!snapshot || snapshot.agentId !== input.agentId || snapshot.purpose !== 'debug')
      return undefined;
    return snapshot.capabilityResolutions.find(
      (seal) =>
        seal.tenantId === input.tenantId &&
        seal.agentId === input.agentId &&
        seal.snapshotId === snapshot.id &&
        seal.bindingId === input.bindingId
    )?.sealDigest;
  }
}
