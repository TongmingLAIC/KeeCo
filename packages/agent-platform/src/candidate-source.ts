import { z } from 'zod';
import { isEntityId } from '@keeco/ids';
import { authorizationSnapshotDigest } from '@keeco/identity';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { authorityDigest, type AgentCandidateRecord } from './lifecycle.js';
import { agentDraftSourceEvidenceSchema, readDraftSourceEvidence } from './source-evidence.js';
import { canonicalizeSpec } from './spec.js';
import { AgentPlatformError, type AgentDraftRecord } from './types.js';
import type { AgentPlatformStore } from './store.js';
import type { AgentCreationEvidence } from './creation-evidence.js';
import { marshalConstructionSource } from './construction.js';

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const entity = z.string().refine(isEntityId);
const snapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  tenantId: z.string().min(1),
  agentId: entity,
  draftId: entity,
  draftVersion: z.number().int().positive(),
  draftDigest: digest,
  behaviorDigest: digest,
  compilerVersion: z.string().min(1),
  source: agentDraftSourceEvidenceSchema.nullable(),
  workflowBindings: z.array(
    z.strictObject({
      workflowId: z.string().min(1),
      workflowReleaseId: z.string().min(1),
      workflowRevisionId: z.string().min(1),
      workflowRevisionDigest: digest
    })
  )
});
export const agentCandidateSourceEvidenceSchema = snapshotSchema.extend({ contentDigest: digest });
export type AgentCandidateSourceEvidence = z.infer<typeof agentCandidateSourceEvidenceSchema>;

const invalid = (): never => {
  throw new AgentPlatformError(
    'agent_source_evidence_invalid',
    'Candidate source evidence is inconsistent'
  );
};

/** Called with the owning store's draft. This preserves facts; it does not grant source trust. */
export function candidateWithSource(
  candidate: AgentCandidateRecord,
  draft: AgentDraftRecord,
  workflowBindings: AgentCandidateSourceEvidence['workflowBindings'] = []
): AgentCandidateRecord {
  if (candidate.tenantId !== draft.tenantId || candidate.agentId !== draft.agentId) invalid();
  // A rebuild of an untracked historical draft cannot manufacture source history.
  if (draft.sourceEvidence === undefined) {
    if (candidate.sourceEvidence !== undefined) invalid();
    return structuredClone(candidate);
  }
  const snapshot = snapshotSchema.parse({
    schemaVersion: 1,
    tenantId: draft.tenantId,
    agentId: draft.agentId,
    draftId: draft.id,
    draftVersion: draft.version,
    draftDigest: draft.digest,
    behaviorDigest: candidate.behaviorDigest,
    compilerVersion: candidate.compilerVersion,
    source: draft.sourceEvidence ? readDraftSourceEvidence(draft.sourceEvidence, draft) : null,
    workflowBindings
  });
  const sourceEvidence = { ...snapshot, contentDigest: authorizationSnapshotDigest(snapshot) };
  return candidateWithValidatedSource({
    ...structuredClone(candidate),
    sourceEvidence,
    candidateDigest: authorityDigest(
      candidate.behaviorDigest,
      workflowBindings,
      sourceEvidence.contentDigest
    )
  });
}

/** Immutable candidate bytes are checked without reading today's mutable draft. */
export function candidateWithValidatedSource(
  candidate: AgentCandidateRecord
): AgentCandidateRecord {
  if (candidate.sourceEvidence === undefined) return structuredClone(candidate);
  const result = agentCandidateSourceEvidenceSchema.safeParse(candidate.sourceEvidence);
  if (!result.success) return invalid();
  const evidence = result.data;
  const { contentDigest, ...snapshot } = evidence;
  const canonical = canonicalizeSpec(candidate.canonicalSpec);
  if (
    contentDigest !== authorizationSnapshotDigest(snapshot) ||
    evidence.tenantId !== candidate.tenantId ||
    evidence.agentId !== candidate.agentId ||
    evidence.behaviorDigest !== candidate.behaviorDigest ||
    evidence.compilerVersion !== candidate.compilerVersion ||
    canonical.digest !== candidate.behaviorDigest ||
    canonical.compilerVersion !== candidate.compilerVersion ||
    authorityDigest(candidate.behaviorDigest, evidence.workflowBindings, contentDigest) !==
      candidate.candidateDigest
  )
    invalid();
  if (evidence.source)
    readDraftSourceEvidence(evidence.source, {
      id: evidence.draftId,
      agentId: evidence.agentId,
      tenantId: evidence.tenantId,
      version: evidence.draftVersion,
      digest: evidence.draftDigest
    });
  return { ...structuredClone(candidate), sourceEvidence: evidence };
}

/** Generic candidate insertion is for exact draft bytes. Native builds use their original atomic compiler. */
export function validateCandidateSourceCommit(
  candidate: AgentCandidateRecord,
  draft: AgentDraftRecord
): void {
  candidateWithValidatedSource(candidate);
  if (canonicalizeSpec(draft.spec).digest !== candidate.behaviorDigest) invalid();
  if (draft.sourceEvidence === undefined && candidate.sourceEvidence === undefined) return;
  if (
    !candidate.sourceEvidence ||
    !isDeepStrictEqual(
      candidateWithSource(candidate, draft, candidate.sourceEvidence.workflowBindings)
        .sourceEvidence,
      candidate.sourceEvidence
    )
  )
    invalid();
}

/** Historical facts only. The caller must retain the original resource authorization.
 * Inputs remain untrusted publication sources even when their recorded bytes match. */
async function readCandidateSourceNode(
  store: AgentPlatformStore,
  tenantId: string,
  candidateId: string
): Promise<{
  agentId: string;
  candidateId: string;
  candidateDigest: string;
  evidence: AgentCandidateSourceEvidence | null;
  creation: AgentCreationEvidence | null;
}> {
  const candidate = await store.getCandidate(tenantId, candidateId);
  if (!candidate || candidate.tenantId !== tenantId || candidate.id !== candidateId)
    throw new AgentPlatformError('agent_candidate_not_found', 'Candidate not found');
  candidateWithValidatedSource(candidate);
  const evidence = candidate.sourceEvidence ?? null;
  let creation: AgentCreationEvidence | null = null;
  if (evidence?.source?.creation) {
    creation = await store.getCreationEvidence(tenantId, candidate.agentId);
    if (
      !creation ||
      creation.id !== evidence.source.creation.id ||
      creation.contentDigest !== evidence.source.creation.contentDigest ||
      creation.agentId !== candidate.agentId ||
      creation.scope.tenantId !== tenantId ||
      creation.draftId !== evidence.draftId
    )
      invalid();
  }
  for (const reference of evidence?.source?.constructions ?? []) {
    const run = await store.getConstructionRun(tenantId, reference.runId);
    const input = await store.getConstructionInput(tenantId, reference.runId);
    if (
      !run ||
      run.tenantId !== tenantId ||
      run.agentId !== candidate.agentId ||
      run.id !== reference.runId ||
      !input ||
      input.tenantId !== tenantId ||
      input.agentId !== candidate.agentId ||
      input.runId !== reference.runId ||
      input.id !== reference.inputId ||
      input.sourceDigest !== reference.inputDigest ||
      input.source.kind !== reference.kind ||
      input.baseDraftVersion !== reference.baseDraftVersion ||
      `sha256:${createHash('sha256').update(marshalConstructionSource(input.source), 'utf8').digest('hex')}` !==
        reference.inputDigest
    )
      invalid();
  }
  return structuredClone({
    agentId: candidate.agentId,
    candidateId,
    candidateDigest: candidate.candidateDigest,
    evidence,
    creation
  });
}

/** Bounded traversal over original immutable candidates; missing legacy proof stays missing. */
export async function readCandidateSourceChain(
  store: AgentPlatformStore,
  tenantId: string,
  candidateId: string
) {
  type Node = Awaited<ReturnType<typeof readCandidateSourceNode>>;
  const nodes = new Map<string, Node>();
  const heights = new Map<string, number>();
  const active = new Set<string>();
  async function visit(id: string, depth: number): Promise<Node> {
    if (depth > 32 || active.has(id)) return invalid();
    const prior = nodes.get(id);
    if (prior) {
      if (depth + heights.get(id)! > 32) return invalid();
      return prior;
    }
    if (nodes.size >= 128) return invalid();
    active.add(id);
    const node = await readCandidateSourceNode(store, tenantId, id);
    nodes.set(id, node);
    let height = 0;
    for (const reference of node.evidence?.source?.derivations ?? []) {
      const parent = await visit(reference.candidateId, depth + 1);
      if (
        parent.agentId !== reference.agentId ||
        parent.candidateDigest !== reference.candidateDigest
      )
        invalid();
      height = Math.max(height, heights.get(reference.candidateId)! + 1);
    }
    active.delete(id);
    heights.set(id, height);
    return node;
  }
  const root = await visit(candidateId, 0);
  return structuredClone({
    ...root,
    maxDepth: heights.get(candidateId)!,
    upstream: [...nodes.values()].filter((node) => node.candidateId !== candidateId)
  });
}
