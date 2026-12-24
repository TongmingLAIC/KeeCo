import type {
  AgentSpec,
  ArtifactConfigurationBinding,
  Expression
} from '@keeco/contracts/graph-definition';
import type { ConversationalModelPin } from './conversationalTemplate';

const DIGEST_REF =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*@sha256:[a-f0-9]{64}$/i;

function normalizeDigest(value: string | undefined) {
  const trimmed = value?.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('sha256:') ? trimmed.toLowerCase() : `sha256:${trimmed.toLowerCase()}`;
}

/** Prefill the image field from package declaration + currently installed digest. */
export function buildEditableArtifactReference(declaredImageRef: string, installedDigest?: string) {
  const declared = declaredImageRef.trim();
  const digest = normalizeDigest(installedDigest);
  const at = declared.lastIndexOf('@');
  const repo = (at >= 0 ? declared.slice(0, at) : declared).trim();
  const placeholder =
    !repo || repo.includes('registry.invalid') || /@sha256:0{10,}/i.test(declared);

  if (digest && !placeholder) {
    return `${repo}@${digest}`;
  }
  if (!placeholder && DIGEST_REF.test(declared.toLowerCase())) {
    return declared.toLowerCase();
  }
  return '';
}

export function readSandboxModelDependencyId(spec: AgentSpec): string | undefined {
  return spec.dependencyRequirements.find(({ kind }) => kind === 'model')?.id;
}

/** Pin a model via dependencyRequirements (ArtifactExecution path; no AgentStep). */
export function applySandboxModelPin(spec: AgentSpec, pin: ConversationalModelPin): AgentSpec {
  const dependencyId = pin.modelCatalogId.trim().toLowerCase();
  const revisionDigest = pin.revisionDigest.trim();
  if (!dependencyId || !revisionDigest) {
    throw new Error('模型绑定信息不完整');
  }
  return {
    ...spec,
    dependencyRequirements: [
      ...spec.dependencyRequirements.filter(({ kind }) => kind !== 'model'),
      {
        id: dependencyId,
        kind: 'model',
        revisionDigest
      }
    ]
  };
}

export function clearSandboxModelPin(spec: AgentSpec): AgentSpec {
  return {
    ...spec,
    dependencyRequirements: spec.dependencyRequirements.filter(({ kind }) => kind !== 'model')
  };
}

export function findArtifactExecutionNode(spec: AgentSpec) {
  return spec.graph.nodes.find((node) => node.kind === 'ArtifactExecution');
}

export function readArtifactServiceName(spec: AgentSpec): string | undefined {
  const node = findArtifactExecutionNode(spec);
  if (!node || node.kind !== 'ArtifactExecution') return undefined;
  const name = node.config.artifactExecution.serviceName?.trim();
  return name || undefined;
}

/** Bind ArtifactExecution + matching experience surfaces to a declared package service. */
export function writeArtifactServiceName(spec: AgentSpec, serviceName: string): AgentSpec {
  const nextService = serviceName.trim();
  if (!nextService) return spec;
  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes: spec.graph.nodes.map((node) => {
        if (node.kind !== 'ArtifactExecution') return node;
        return {
          ...node,
          config: {
            artifactExecution: {
              ...node.config.artifactExecution,
              serviceName: nextService
            }
          }
        };
      })
    },
    experience: {
      ...spec.experience,
      surfaces: spec.experience.surfaces.map((surface) =>
        surface.serviceName !== undefined && surface.serviceName.trim() !== ''
          ? { ...surface, serviceName: nextService }
          : surface
      )
    }
  };
}

export function readArtifactConfiguration(spec: AgentSpec): ArtifactConfigurationBinding[] {
  const node = findArtifactExecutionNode(spec);
  if (!node || node.kind !== 'ArtifactExecution') return [];
  return [...(node.config.artifactExecution.configuration ?? [])];
}

export function writeArtifactConfiguration(
  spec: AgentSpec,
  configuration: ArtifactConfigurationBinding[]
): AgentSpec {
  return {
    ...spec,
    graph: {
      ...spec.graph,
      nodes: spec.graph.nodes.map((node) => {
        if (node.kind !== 'ArtifactExecution') return node;
        return {
          ...node,
          config: {
            artifactExecution: {
              ...node.config.artifactExecution,
              configuration: [...configuration]
            }
          }
        };
      })
    }
  };
}

export function literalConfigExpression(value: string, type: string): Expression {
  const trimmed = value.trim();
  if (type === 'bool') {
    const lower = trimmed.toLowerCase();
    return {
      kind: 'literal',
      literal: { value: { kind: 'boolean', boolean: lower === 'true' || lower === '1' } }
    };
  }
  if (type === 'number') {
    if (/^-?\d+$/.test(trimmed)) {
      return {
        kind: 'literal',
        literal: { value: { kind: 'integer', integer: Number(trimmed) } }
      };
    }
    return {
      kind: 'literal',
      literal: { value: { kind: 'number', number: trimmed } }
    };
  }
  return {
    kind: 'literal',
    literal: { value: { kind: 'string', string: value } }
  };
}

export function readConfigurationLiteral(
  binding: ArtifactConfigurationBinding | undefined
): string {
  if (!binding || !('value' in binding) || !binding.value) return '';
  const expression = binding.value;
  if (expression.kind !== 'literal') return '';
  const scalar = expression.literal.value;
  switch (scalar.kind) {
    case 'string':
      return scalar.string ?? '';
    case 'boolean':
      return scalar.boolean ? 'true' : 'false';
    case 'integer':
      return String(scalar.integer ?? '');
    case 'number':
      return scalar.number;
    default:
      return '';
  }
}

export function readConfigurationSecretRef(
  binding: ArtifactConfigurationBinding | undefined
): string {
  if (!binding || !('secretRef' in binding)) return '';
  return binding.secretRef ?? '';
}

const SECRET_REF_PATTERN = /^secret:\/\/[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)+$/;

export function isValidSecretRef(value: string) {
  return SECRET_REF_PATTERN.test(value.trim());
}
