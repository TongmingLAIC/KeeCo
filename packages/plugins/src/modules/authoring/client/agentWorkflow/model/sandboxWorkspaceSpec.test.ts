import { describe, expect, it } from 'vitest';
import type { AgentSpec } from '@keeco/contracts/graph-definition';
import {
  applySandboxModelPin,
  buildEditableArtifactReference,
  clearSandboxModelPin,
  literalConfigExpression,
  readArtifactServiceName,
  readSandboxModelDependencyId,
  writeArtifactConfiguration,
  writeArtifactServiceName
} from './sandboxWorkspaceSpec';

const baseSpec = {
  dependencyRequirements: [
    {
      id: 'artifact-runtime',
      kind: 'artifact',
      revisionDigest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    }
  ],
  experience: {
    surfaces: [{ id: 'main', kind: 'workspace', title: 'TL-Claw', serviceName: 'ui' }]
  },
  graph: {
    nodes: [
      {
        id: 'run-artifact',
        kind: 'ArtifactExecution',
        kindVersion: 'v1',
        failurePolicy: { mode: 'fail' },
        inputs: [],
        outputs: [],
        config: {
          artifactExecution: {
            artifactDependencyId: 'artifact-runtime',
            serviceName: 'ui',
            configuration: []
          }
        }
      }
    ]
  }
} as unknown as AgentSpec;

describe('sandboxWorkspaceSpec', () => {
  it('pins and clears model dependencyRequirements without requiring AgentStep', () => {
    const pinned = applySandboxModelPin(baseSpec, {
      modelCatalogId: 'ModelCatalog1',
      modelId: 'zai/glm-5.2',
      revisionDigest: 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    });
    expect(readSandboxModelDependencyId(pinned)).toBe('modelcatalog1');
    expect(pinned.dependencyRequirements.some(({ kind }) => kind === 'artifact')).toBe(true);
    expect(readSandboxModelDependencyId(clearSandboxModelPin(pinned))).toBeUndefined();
  });

  it('writes operatorConfig values onto ArtifactExecution.configuration', () => {
    const next = writeArtifactConfiguration(baseSpec, [
      { name: 'LOG_LEVEL', value: literalConfigExpression('debug', 'string') },
      { name: 'API_TOKEN', secretRef: 'secret://agent/api-token' }
    ]);
    const node = next.graph.nodes.find((item) => item.kind === 'ArtifactExecution');
    expect(
      node?.kind === 'ArtifactExecution' && node.config.artifactExecution.configuration
    ).toEqual([
      { name: 'LOG_LEVEL', value: literalConfigExpression('debug', 'string') },
      { name: 'API_TOKEN', secretRef: 'secret://agent/api-token' }
    ]);
  });

  it('rewrites ArtifactExecution and experience serviceName together', () => {
    expect(readArtifactServiceName(baseSpec)).toBe('ui');
    const next = writeArtifactServiceName(baseSpec, 'control-gateway');
    expect(readArtifactServiceName(next)).toBe('control-gateway');
    expect(next.experience.surfaces[0]?.serviceName).toBe('control-gateway');
  });

  it('uses the declared repository for installed digests and leaves undeclared repositories blank', () => {
    const digest = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    expect(
      buildEditableArtifactReference(
        'registry.invalid/tlaic/tl-claw@sha256:0000000000000000000000000000000000000000000000000000000000000000',
        digest
      )
    ).toBe('');
    expect(buildEditableArtifactReference('registry.example.org/agents/demo', digest)).toBe(
      `registry.example.org/agents/demo@${digest}`
    );
  });
});
