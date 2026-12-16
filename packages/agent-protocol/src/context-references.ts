import {
  requireDefaultAgentProtocolDeepEqual,
  requireDefaultAgentProtocolHash
} from './platform-facilities.js';
import type { AgentContextAssemblyRequest, AgentContextAssembly } from './context.js';
import type { DriverTranscriptEntry } from './messages.js';

/** Authorized retrieval facts; no model, transcript, tool schema or execution loop. */
export type AgentReferenceRequest = Pick<
  AgentContextAssemblyRequest,
  'runId' | 'principal' | 'scope' | 'reference' | 'sessionId' | 'signal'
> & {
  /** Hashes of visible native receipts, never tool arguments or file contents. */
  readonly visibleProjectOperations?: {
    readonly edits: readonly string[];
    readonly commands: readonly string[];
  };
};

export interface AgentReferenceMaterial {
  readonly id: string;
  readonly version: string;
  readonly content: string;
}

/** A trusted source reports an authorized revision change before adoption.
 * This is only a request to retrieve a fresh draft, never permission to reuse
 * an old input or retry a model/tool operation. Revocation uses ordinary errors. */
export class ReferenceMaterialChangedError extends Error {
  constructor(
    readonly sourceId: string,
    message = 'context_reference_material_changed'
  ) {
    super(message);
    this.name = 'ReferenceMaterialChangedError';
  }
}

export interface AgentReferenceAssembly {
  readonly version: 'agent-references-v1';
  /** Binds this derived view to one authorized retrieval, never grants authority. */
  readonly request: Omit<AgentReferenceRequest, 'signal'>;
  readonly references: readonly (AgentReferenceMaterial & { readonly digest: string })[];
  readonly exclusions?: readonly {
    readonly source: string;
    readonly reason: 'retrieval-timeout';
  }[];
}

/** Shared by ordinary execution and native Harness; implementations own retrieval policy. */
export interface AgentReferenceComposer {
  assembleReferences(request: AgentReferenceRequest): Promise<AgentReferenceAssembly>;
  validateReferences?(
    request: AgentReferenceRequest,
    assembly: AgentReferenceAssembly
  ): Promise<void>;
}

/** Older replacement ports must prove saved material is still current by reading it again. */
export async function validateReferenceAdoption(
  composer: AgentReferenceComposer,
  request: AgentReferenceRequest,
  assembly: AgentReferenceAssembly
): Promise<void> {
  const expected = projectReferenceAssembly(request, assembly);
  request.signal?.throwIfAborted();
  if (composer.validateReferences) {
    await composer.validateReferences(request, assembly);
  } else if (assembly.references.length) {
    const current = await composer.assembleReferences({
      ...referenceRequestFacts(request),
      ...(request.signal ? { signal: request.signal } : {})
    });
    if (
      !requireDefaultAgentProtocolDeepEqual().deepStrictEqual(
        expected,
        projectReferenceAssembly(request, current)
      )
    )
      throw new Error('reference_adoption_changed');
  }
  request.signal?.throwIfAborted();
}

/** Explicit allowlist: large transcripts and arbitrary request properties never reach retrieval. */
export function referenceRequestFacts(
  request: AgentReferenceRequest
): Omit<AgentReferenceRequest, 'signal'> {
  const visible = request.visibleProjectOperations;
  if (
    visible &&
    [visible.edits, visible.commands].some(
      (rows) =>
        !Array.isArray(rows) ||
        rows.length > 32 ||
        rows.some((hash) => typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
    )
  )
    throw new Error('invalid_visible_project_operations');
  return structuredClone({
    runId: request.runId,
    ...(request.principal !== undefined ? { principal: request.principal } : {}),
    ...(request.scope !== undefined ? { scope: request.scope } : {}),
    ...(request.reference !== undefined ? { reference: request.reference } : {}),
    ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
    ...(visible
      ? {
          visibleProjectOperations: {
            edits: [...visible.edits],
            commands: [...visible.commands]
          }
        }
      : {})
  });
}

function digest(content: string): string {
  return `sha256:${requireDefaultAgentProtocolHash().sha256Hex(content)}`;
}

/** Read the literal projection emitted by this port, never infer references from user prose. */
export function readReferenceProjection(
  request: AgentReferenceRequest,
  text: string
): AgentReferenceAssembly {
  const values = text
    ? text.split('\n\n').map(
        (part) =>
          JSON.parse(part) as {
            kind: string;
            source: string;
            version: string;
            digest: string;
            content: string;
          }
      )
    : [];
  if (values.some((value) => value.kind !== 'reference'))
    throw new Error('reference_projection_invalid');
  const assembly: AgentReferenceAssembly = {
    version: 'agent-references-v1',
    request: referenceRequestFacts(request),
    references: values.map((value) => ({
      id: value.source,
      version: value.version,
      digest: value.digest,
      content: value.content
    }))
  };
  const projected = projectReferenceAssembly(request, assembly)
    .transcript.map((entry) => entry.content)
    .join('\n\n');
  if (projected !== text) throw new Error('reference_projection_invalid');
  return assembly;
}

export function createReferenceAssembly(
  request: AgentReferenceRequest,
  materials: readonly AgentReferenceMaterial[],
  exclusions?: AgentReferenceAssembly['exclusions']
): AgentReferenceAssembly {
  return {
    version: 'agent-references-v1',
    request: referenceRequestFacts(request),
    ...(exclusions?.length ? { exclusions: structuredClone(exclusions) } : {}),
    references: materials.map(({ id, version, content }) => ({
      id,
      version,
      content,
      digest: digest(content)
    }))
  };
}

export function renderReferenceContent(
  material: AgentReferenceAssembly['references'][number]
): string {
  return JSON.stringify({
    kind: 'reference',
    source: material.id,
    version: material.version,
    digest: material.digest,
    content: material.content
  });
}

/** Validate a replaceable port's output and serialize references identically on both paths.
 * Identity metadata stays out of model input; arbitrary fields cannot become instructions. */
export function projectReferenceAssembly(
  request: AgentReferenceRequest,
  assembly: AgentReferenceAssembly
): {
  transcript: DriverTranscriptEntry[];
  contributions: NonNullable<AgentContextAssembly['contributions']>;
} {
  if (
    !assembly ||
    assembly.version !== 'agent-references-v1' ||
    !assembly.request ||
    !Array.isArray(assembly.references) ||
    !requireDefaultAgentProtocolDeepEqual().deepStrictEqual(
      referenceRequestFacts(request),
      referenceRequestFacts(assembly.request)
    )
  )
    throw new Error('reference_assembly_identity_mismatch');
  const ids = new Set<string>();
  const transcript: DriverTranscriptEntry[] = [];
  const contributions: NonNullable<AgentContextAssembly['contributions']>[number][] = [];
  for (const material of assembly.references) {
    if (
      !material ||
      typeof material.id !== 'string' ||
      !material.id ||
      typeof material.version !== 'string' ||
      !material.version ||
      typeof material.content !== 'string' ||
      ids.has(material.id) ||
      material.digest !== digest(material.content)
    )
      throw new Error('reference_assembly_material_invalid');
    ids.add(material.id);
    if (!material.content) continue;
    contributions.push({
      id: material.id,
      version: material.version,
      digest: material.digest,
      characters: material.content.length
    });
    transcript.push({
      role: 'user',
      content: renderReferenceContent(material)
    });
  }
  return { transcript, contributions };
}
