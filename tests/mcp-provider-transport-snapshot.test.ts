import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  assertProviderGate,
  decodePluginProviderRevisionSnapshot,
  decodeWorkflowPluginResolutionSnapshot,
  encodePluginProviderRevisionSnapshot,
  encodeWorkflowPluginResolutionSnapshot,
  newPluginDefinition,
  newPluginProviderRevision,
  newWorkflowPluginResolution,
  normalizeMcpProviderSnapshot,
  type McpProviderSnapshot,
  type PluginProviderRevisionRecord,
  type WorkflowPluginResolutionRecord
} from '../packages/agent-platform/src/plugin-resolution.js';

// Captured by executing the pre-stdio Git revision named in this fixture.
// Pure wire metadata; no protocol server, model, database or execution substitute.
const legacy = JSON.parse(
  readFileSync(new URL('./fixtures/http-mcp-provider-before-stdio.json', import.meta.url), 'utf8')
) as {
  provider: {
    wire: Record<string, unknown>;
    persisted: Omit<PluginProviderRevisionRecord, 'createdAt'> & { createdAt: string };
  };
  workflow: {
    wire: Record<string, unknown>;
    persisted: Omit<WorkflowPluginResolutionRecord, 'createdAt'> & { createdAt: string };
  };
};
const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
const stdio: McpProviderSnapshot = {
  serverIdentity: 'digest-service',
  transport: 'stdio',
  executableId: 'node-runtime',
  isolationProfile: 'local-approved',
  authorizationPolicyRef: 'policy/files',
  discoverySchemaDigest: digest('4'),
  allowedMethods: ['file_digest']
};
function records() {
  const now = new Date(),
    actor = newEntityId(),
    tenantId = newEntityId();
  const definition = newPluginDefinition({
    id: newEntityId(),
    key: 'file-digest',
    interfaceSchemaDigest: digest('1'),
    operations: ['file_digest'],
    actor,
    now
  });
  const provider = newPluginProviderRevision({
    id: newEntityId(),
    tenantId,
    definition,
    kind: 'package',
    protocol: 'mcp',
    sourceId: newEntityId(),
    sourceRevisionId: 'mcp:files',
    sourceRevisionDigest: digest('2'),
    operations: ['file_digest'],
    policyDigest: digest('3'),
    mcp: stdio,
    revoked: false,
    actor,
    now
  });
  const resolution = newWorkflowPluginResolution({
    id: newEntityId(),
    candidate: {
      id: newEntityId(),
      tenantId,
      workflowId: newEntityId(),
      candidateDigest: digest('5')
    },
    dependency: { id: definition.key, kind: 'plugin', revisionDigest: definition.revisionDigest },
    binding: { id: 'files', pluginDependencyId: definition.key, operations: ['file_digest'] },
    definition,
    provider,
    actor,
    now
  });
  return { provider, resolution };
}

it('retains the exact prior HTTP provider and workflow wire bytes and digests', () => {
  const provider = decodePluginProviderRevisionSnapshot(legacy.provider.wire, {
    ...legacy.provider.persisted,
    createdAt: new Date(legacy.provider.persisted.createdAt)
  });
  const resolution = decodeWorkflowPluginResolutionSnapshot(legacy.workflow.wire, {
    ...legacy.workflow.persisted,
    createdAt: new Date(legacy.workflow.persisted.createdAt)
  });
  expect(JSON.stringify(encodePluginProviderRevisionSnapshot(provider))).toBe(
    JSON.stringify(legacy.provider.wire)
  );
  expect(JSON.stringify(encodeWorkflowPluginResolutionSnapshot(resolution))).toBe(
    JSON.stringify(legacy.workflow.wire)
  );
  expect(provider.revisionDigest).toBe(legacy.provider.persisted.revisionDigest);
  expect(resolution.resolutionDigest).toBe(legacy.workflow.persisted.resolutionDigest);
  expect(() => assertProviderGate(resolution, provider)).not.toThrow();
});

it('round trips stdio provider and workflow seals without an HTTP endpoint', () => {
  const { provider, resolution } = records();
  expect(
    decodePluginProviderRevisionSnapshot(encodePluginProviderRevisionSnapshot(provider), provider)
  ).toEqual(provider);
  expect(
    decodeWorkflowPluginResolutionSnapshot(
      encodeWorkflowPluginResolutionSnapshot(resolution),
      resolution
    )
  ).toEqual(resolution);
  expect(provider.mcp).not.toHaveProperty('endpoint');
  expect(() => assertProviderGate(resolution, provider)).not.toThrow();
});

it.each([
  { command: 'node' },
  { args: ['script.js'] },
  { environment: { TOKEN: 'test' } },
  { endpoint: 'https://mcp.example.test/files' },
  { transport: 'sse' },
  { executableId: '' },
  { isolationProfile: '' },
  { executableId: 'token=unsafe' },
  { allowedMethods: ['another_method'] }
])('rejects unapproved stdio snapshot fields or values: %j', (patch) => {
  const malformed = { ...stdio, ...patch } as unknown as McpProviderSnapshot;
  expect(() => normalizeMcpProviderSnapshot(malformed, 'mcp', ['file_digest'])).toThrow();
  const { provider } = records();
  const wire = { ...encodePluginProviderRevisionSnapshot(provider), mcp: malformed };
  expect(() => decodePluginProviderRevisionSnapshot(wire, provider)).toThrow();
});

it.each([
  { executableId: 'other-runtime' },
  { isolationProfile: 'other-profile' },
  { authorizationPolicyRef: 'policy/other' },
  { serverIdentity: 'other-server' },
  { discoverySchemaDigest: digest('6') }
])('rejects changed stdio identity even if a caller keeps an old digest: %j', (patch) => {
  const { provider, resolution } = records();
  const drifted = { ...provider, mcp: { ...stdio, ...patch } };
  expect(() => assertProviderGate(resolution, drifted)).toThrow('Plugin MCP identity drifted');
  expect(() => encodePluginProviderRevisionSnapshot(drifted)).toThrow('digest does not match');
});

it('rejects switching transports under an existing seal', () => {
  const { provider, resolution } = records();
  expect(() =>
    assertProviderGate(resolution, { ...provider, mcp: legacy.provider.persisted.mcp })
  ).toThrow('Plugin MCP identity drifted');
});
