import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isEntityId } from '@keeco/ids';
import { authorizationSnapshotDigest } from '@keeco/identity';
import type { AgentCreationEvidence } from './creation-evidence.js';
import type { AgentCandidateRecord } from './lifecycle.js';
import {
  marshalConstructionSource,
  type ConstructionInput,
  type ConstructionRun
} from './construction.js';
import { AgentPlatformError, type AgentDraftRecord } from './types.js';

const entity = z.string().refine(isEntityId, 'Expected a canonical UUID v7');
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const agentDerivationSourceSchema = z.strictObject({ id: entity, digest });
export type AgentDerivationSource = z.infer<typeof agentDerivationSourceSchema>;
const snapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  tenantId: z.string().min(1),
  agentId: entity,
  draftId: entity,
  draftVersion: z.number().int().positive(),
  draftDigest: digest,
  history: z.enum(['recorded', 'legacy-incomplete']),
  creation: z.strictObject({ id: entity, contentDigest: digest }).nullable(),
  // Same-authority immutable candidate references. No copied upstream ownership or grants.
  derivations: z
    .array(
      z.strictObject({
        agentId: entity,
        candidateId: entity,
        candidateDigest: digest
      })
    )
    .min(1)
    .max(16)
    .optional(),
  // References to existing input records, never a second source registry or a trust assertion.
  constructions: z
    .array(
      z.strictObject({
        runId: entity,
        inputId: entity,
        inputDigest: digest,
        kind: z.enum(['git', 'template', 'oci']),
        baseDraftVersion: z.number().int().positive(),
        appliedDraftVersion: z.number().int().positive()
      })
    )
    .max(4096)
});
export const agentDraftSourceEvidenceSchema = snapshotSchema.extend({ contentDigest: digest });
export type AgentDraftSourceEvidence = z.infer<typeof agentDraftSourceEvidenceSchema>;

/** Host-only context; the store resolves and locks the original run and input. */
export interface DraftConstructionSource {
  runId: string;
  fenceToken: number;
}

const invalid = (): never => {
  throw new AgentPlatformError(
    'agent_source_evidence_invalid',
    'Draft source evidence is inconsistent'
  );
};

function seal(value: z.infer<typeof snapshotSchema>): AgentDraftSourceEvidence {
  const result = snapshotSchema.safeParse(value);
  if (!result.success) return invalid();
  const snapshot = result.data;
  return { ...snapshot, contentDigest: authorizationSnapshotDigest(snapshot) };
}

export function initialDraftSourceEvidence(
  draft: AgentDraftRecord,
  creation: AgentCreationEvidence | null,
  upstream?: AgentCandidateRecord
): AgentDraftSourceEvidence {
  if (draft.sourceEvidence !== undefined) invalid();
  if (
    creation &&
    (creation.agentId !== draft.agentId ||
      creation.draftId !== draft.id ||
      creation.scope.tenantId !== draft.tenantId ||
      creation.draftDigest !== draft.digest)
  )
    invalid();
  if (upstream && (upstream.tenantId !== draft.tenantId || upstream.agentId === draft.agentId))
    invalid();
  return seal({
    schemaVersion: 1,
    tenantId: draft.tenantId,
    agentId: draft.agentId,
    draftId: draft.id,
    draftVersion: draft.version,
    draftDigest: draft.digest,
    history: 'recorded',
    creation: creation ? { id: creation.id, contentDigest: creation.contentDigest } : null,
    ...(upstream
      ? {
          derivations: [
            {
              agentId: upstream.agentId,
              candidateId: upstream.id,
              candidateDigest: upstream.candidateDigest
            }
          ]
        }
      : {}),
    constructions: []
  });
}

/** Validate on read as well as write. Missing history is not equivalent to an empty history. */
export function readDraftSourceEvidence(
  value: unknown,
  draft: Pick<AgentDraftRecord, 'id' | 'tenantId' | 'agentId' | 'version' | 'digest'>
): AgentDraftSourceEvidence {
  const result = agentDraftSourceEvidenceSchema.safeParse(value);
  if (!result.success) return invalid();
  const parsed = result.data;
  const { contentDigest, ...snapshot } = parsed;
  if (
    contentDigest !== authorizationSnapshotDigest(snapshot) ||
    parsed.tenantId !== draft.tenantId ||
    parsed.agentId !== draft.agentId ||
    parsed.draftId !== draft.id ||
    parsed.draftVersion !== draft.version ||
    parsed.draftDigest !== draft.digest ||
    (parsed.history === 'legacy-incomplete' && parsed.creation !== null)
  )
    invalid();
  let version = 0;
  const ancestors = new Set<string>();
  for (const reference of parsed.derivations ?? []) {
    if (reference.agentId === draft.agentId || ancestors.has(reference.candidateId)) invalid();
    ancestors.add(reference.candidateId);
  }
  const inputs = new Set<string>();
  for (const source of parsed.constructions) {
    if (
      source.appliedDraftVersion !== source.baseDraftVersion + 1 ||
      source.appliedDraftVersion > draft.version ||
      source.baseDraftVersion < version ||
      inputs.has(source.inputId)
    )
      invalid();
    inputs.add(source.inputId);
    version = source.appliedDraftVersion;
  }
  return parsed;
}

export function draftWithValidatedSource(draft: AgentDraftRecord): AgentDraftRecord {
  return draft.sourceEvidence === undefined
    ? structuredClone(draft)
    : {
        ...structuredClone(draft),
        sourceEvidence: readDraftSourceEvidence(draft.sourceEvidence, draft)
      };
}

/** Existing draft CAS owns the history. A caller cannot replace it through a draft object. */
export function preserveDraftSource(
  current: AgentDraftRecord,
  next: AgentDraftRecord,
  construction?: {
    reference: DraftConstructionSource;
    run: ConstructionRun;
    input: ConstructionInput;
  }
): AgentDraftRecord {
  if (
    current.id !== next.id ||
    current.tenantId !== next.tenantId ||
    current.agentId !== next.agentId
  )
    invalid();
  const previous =
    current.sourceEvidence === undefined
      ? undefined
      : readDraftSourceEvidence(current.sourceEvidence, current);
  if (next.sourceEvidence !== undefined && !isDeepStrictEqual(next.sourceEvidence, previous))
    invalid();
  let evidence = previous;
  if (construction) {
    const { reference, run, input } = construction;
    if (
      run.id !== reference.runId ||
      run.fenceToken !== reference.fenceToken ||
      run.status !== 'validating' ||
      run.tenantId !== current.tenantId ||
      run.agentId !== current.agentId ||
      input.runId !== run.id ||
      input.agentId !== current.agentId ||
      input.tenantId !== current.tenantId ||
      input.baseDraftVersion !== current.version ||
      next.version !== current.version + 1 ||
      input.createdBy !== next.updatedBy ||
      run.createdBy !== input.createdBy
    )
      invalid();
    const payload = marshalConstructionSource(input.source);
    if (
      `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}` !== input.sourceDigest
    )
      invalid();
    if (input.source.kind !== 'native') {
      const snapshot = evidence ?? {
        schemaVersion: 1 as const,
        tenantId: current.tenantId,
        agentId: current.agentId,
        draftId: current.id,
        history: 'legacy-incomplete' as const,
        creation: null,
        constructions: []
      };
      evidence = seal({
        schemaVersion: snapshot.schemaVersion,
        tenantId: snapshot.tenantId,
        agentId: snapshot.agentId,
        draftId: snapshot.draftId,
        draftVersion: next.version,
        draftDigest: next.digest,
        history: snapshot.history,
        creation: snapshot.creation,
        ...('derivations' in snapshot && snapshot.derivations
          ? { derivations: snapshot.derivations }
          : {}),
        constructions: [
          ...snapshot.constructions,
          {
            runId: run.id,
            inputId: input.id,
            inputDigest: input.sourceDigest,
            kind: input.source.kind,
            baseDraftVersion: current.version,
            appliedDraftVersion: next.version
          }
        ]
      });
    }
  }
  const { sourceEvidence: _ignored, ...body } = next;
  if (evidence === undefined) return structuredClone(body);
  const { contentDigest: _previousDigest, ...snapshot } = evidence;
  return draftWithValidatedSource({
    ...body,
    sourceEvidence: seal({ ...snapshot, draftVersion: next.version, draftDigest: next.digest })
  });
}
