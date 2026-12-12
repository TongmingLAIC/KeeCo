import { postgresEngine } from '@keeco/storage';
import { seedTrustedPluginFixture } from './plugin-trust-fixture.js';
import type { Pool } from 'pg';
import { recordApprovalFixture } from './approved-agent-fixture.js';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  newCandidateConfigurationResolution,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { PluginPlatformService, pgPluginPlatformStore } from '@keeco/plugin-platform';
const digest = `sha256:${'a'.repeat(64)}`;
/** Approved release fixture only: not evidence that self-service candidate
 * resolution/validation is complete. All runtime reads use production stores. */
export async function approvedOfficeAgent(
  pool: Pool,
  tenantId: string,
  actor: string,
  key: string,
  operations: string[] = ['create', 'inspect']
) {
  const platform = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
    personalDataOwner: 'accountId'
  });
  const lifecycle = new AgentLifecycleService(platform);
  const { agent } = await new AgentAuthoringService(platform).createAgent({
    tenantId,
    name: key,
    actor,
    spec: {
      apiVersion: 'agent.tlaic.io/v1alpha1',
      kind: 'Agent',
      metadata: { key, name: key },
      instructions: { system: 'Create a native Office document with the available tool.' },
      executionRequirements: {
        networkPolicy: 'isolated',
        deploymentTarget: 'platform',
        sandboxProvider: ''
      },
      dependencyRequirements: [{ id: 'office', kind: 'plugin', revisionDigest: digest }],
      pluginBindings: [{ id: 'office-tools', pluginDependencyId: 'office', operations }],
      graph: { nodes: [], controlEdges: [] },
      triggerContract: { triggers: [{ id: 'chat', kind: 'conversation' }] }
    }
  });
  const { candidate } = await lifecycle.createCandidate({
    tenantId,
    agentId: agent.id,
    actor,
    requiredSuites: ['fixture']
  });
  await platform.createOrGetCandidateConfigurationResolution(
    newCandidateConfigurationResolution({
      tenantId,
      id: `cfg_${key}`,
      agentId: agent.id,
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest!,
      artifactRevisionId: 'fixture-artifact',
      artifactRevisionDigest: digest,
      dependencies: [
        { id: 'office', kind: 'plugin', revisionId: 'fixture-resolution', revisionDigest: digest }
      ],
      models: [],
      plugins: [
        {
          dependencyId: 'office',
          bindingId: 'office-tools',
          pluginKey: 'keeco-office',
          resolutionId: 'fixture-resolution',
          resolutionDigest: digest,
          definitionRevisionDigest: digest,
          providerRevisionId: 'fixture-provider',
          providerRevisionDigest: digest,
          providerKind: 'platform',
          providerProtocol: 'builtin',
          sourceId: 'fixture-source',
          sourceRevisionId: 'fixture-source-revision',
          sourceRevisionDigest: digest,
          interfaceSchemaDigest: digest,
          policyDigest: digest,
          allowedOperations: operations,
          mcp: null
        }
      ],
      actor,
      now: new Date()
    })
  );
  const { revision } = await recordApprovalFixture(platform, lifecycle, {
    tenantId,
    candidateId: candidate.id,
    outcome: 'approved',
    evidenceSetDigest: digest,
    waiverSetDigest: `sha256:${'0'.repeat(64)}`,
    policyRevision: 'fixture',
    attestationKeyId: 'fixture',
    attestation: 'fixture',
    actor
  });
  if (!revision) throw new Error('Missing approved revision');
  const { release } = await lifecycle.publishRelease({
    tenantId,
    agentId: agent.id,
    revisionId: revision.id,
    channel: 'stable',
    releaseNotes: 'fixture',
    actor
  });
  const installation = await lifecycle.install({
    tenantId,
    agentId: agent.id,
    releaseId: release.id,
    actor
  });
  return { agentId: agent.id, installationId: installation.id };
}
export async function installOffice(pool: Pool, tenantId: string) {
  // The fixture's Office runtime is mounted by its execution host; this
  // activator represents that pre-existing owned service for the grant row.
  const store = pgPluginPlatformStore(pool);
  const plugins = new PluginPlatformService(store, {
    activator: { activate: async () => ({ release: async () => {} }) }
  });
  const pkg = await seedTrustedPluginFixture(store, {
    tenantId,
    sourceNamespace: 'first-party',
    packageKey: 'keeco-office',
    version: '1.0.0',
    digest,
    kind: 'tool'
  });
  const { installation } = await plugins.install({
    tenantId,
    packageId: pkg.id,
    scopeKind: 'tenant',
    idempotencyKey: 'office-fixture'
  });
  await plugins.enable(tenantId, installation.id, installation.controlVersion);
}
