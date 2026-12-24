import { z } from 'zod';
import { isAccountReferenceIncludingLegacy, isEntityId, newEntityId } from '@keeco/ids';
import type { AuthorizationBasisRef, Principal } from '@keeco/contracts';
import { authorizationSnapshotDigest } from '@keeco/identity';
import {
  AgentPlatformError,
  type AgentDraftRecord,
  type AgentRecord,
  type DraftEditorDocumentRecord
} from './types.js';

const entityId = z.string().refine(isEntityId, 'Expected a canonical UUID v7');
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const creationExecutionFields = {
  runId: entityId,
  delegationId: entityId,
  generation: z.number().int().positive(),
  bindingDigest: digest,
  capabilityId: z.literal('agent-authoring.create'),
  capabilityVersion: z.string().min(1),
  argumentsDigest: digest
};
export const agentCreationExecutionSchema = z.discriminatedUnion('kind', [
  // Native callId/attemptId are admitted protocol correlations, not KeeCo entity IDs.
  z.strictObject({
    ...creationExecutionFields,
    kind: z.literal('native-tool'),
    callId: z.string().min(1),
    attemptId: z.string().min(1)
  }),
  z.strictObject({
    ...creationExecutionFields,
    kind: z.literal('ledger-tool'),
    callId: entityId,
    attemptId: entityId
  })
]);
export type AgentCreationExecution = z.infer<typeof agentCreationExecutionSchema>;
/** Host callback reads the original ledger; this is not serializable input or a new grant. */
export interface AgentCreationExecutionContext {
  readonly evidence: AgentCreationExecution;
  assertCurrent(): Promise<void>;
}
const creationSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: entityId,
  agentId: entityId,
  scope: z.strictObject({ tenantId: z.string().min(1), userId: z.string().min(1) }),
  authority: z.enum(['device', 'account']),
  creator: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('account'),
      id: z.string().refine(isAccountReferenceIncludingLegacy)
    }),
    z.strictObject({ kind: z.literal('local-owner'), id: entityId })
  ]),
  deviceId: entityId.nullable(),
  origin: z.literal('trusted-create'),
  draftId: entityId,
  draftDigest: digest,
  createdAt: z.iso.datetime()
});
const executedCreationSnapshotSchema = creationSnapshotSchema.extend({
  schemaVersion: z.literal(2),
  execution: agentCreationExecutionSchema
});
export const agentCreationJobSourceSchema = z.strictObject({
  jobId: entityId,
  creationId: entityId,
  creationDigest: digest,
  sessionId: entityId,
  operationKeyDigest: digest
});
export const agentCreationJobSubjectSchema = creationSnapshotSchema.pick({
  scope: true,
  creator: true,
  deviceId: true
});
/** Host-only reference to a persisted Creator origin and its current admitted write intent. */
export interface AgentCreationJobContext {
  readonly purpose: 'create' | 'recover';
  readonly subject: z.infer<typeof agentCreationJobSubjectSchema>;
  readonly source: z.infer<typeof agentCreationJobSourceSchema>;
  /** Live host identity for source authorization; historical creator metadata is insufficient. */
  readPrincipal?(): Promise<Principal>;
  assertCurrent(): Promise<void>;
}
const jobCreationSnapshotSchema = creationSnapshotSchema.extend({
  schemaVersion: z.literal(3),
  origin: z.literal('creator-job'),
  source: agentCreationJobSourceSchema
});
export const agentCreationEvidenceSchema = z.discriminatedUnion('schemaVersion', [
  creationSnapshotSchema.extend({ contentDigest: digest }),
  executedCreationSnapshotSchema.extend({ contentDigest: digest }),
  jobCreationSnapshotSchema.extend({ contentDigest: digest })
]);
export type AgentCreationEvidence = z.infer<typeof agentCreationEvidenceSchema>;

/** Only a host-resolved principal can establish the internal creation root.
 * This does not attest copyright, imported sources, publication rights, or service permission. */
export function creationSubject(
  principal: Principal,
  tenantId: string,
  actor: string,
  execution?: AgentCreationExecution
) {
  if (principal.kind === 'agent-run') {
    if (!execution)
      throw new AgentPlatformError(
        'agent_creation_identity_invalid',
        'Execution evidence is required'
      );
    const observed = agentCreationExecutionSchema.parse(execution);
    if (
      observed.runId !== principal.runId ||
      observed.delegationId !== principal.delegationId ||
      principal.scope.tenantId !== tenantId ||
      principal.scope.userId !== actor
    )
      throw new AgentPlatformError(
        'agent_creation_identity_invalid',
        'Execution identity does not match the creation'
      );
    principal = principal.initiator;
  } else if (execution) {
    throw new AgentPlatformError(
      'agent_creation_identity_invalid',
      'Execution evidence requires a run principal'
    );
  }
  if (
    (principal.kind !== 'account' && principal.kind !== 'local-owner') ||
    principal.scope.tenantId !== tenantId ||
    principal.scope.userId !== actor
  )
    throw new AgentPlatformError(
      'agent_creation_identity_invalid',
      'Creation principal does not match the command'
    );
  const id = principal.kind === 'account' ? principal.accountId : principal.ownerId;
  if (
    (principal.kind === 'account' ? !isAccountReferenceIncludingLegacy(id) : !isEntityId(id)) ||
    (principal.kind === 'local-owner' && !isEntityId(principal.deviceId))
  )
    throw new AgentPlatformError(
      'agent_creation_identity_invalid',
      'Creation requires an authoritative identity'
    );
  return { kind: principal.kind, id };
}

export function newAgentCreationEvidence(
  agent: AgentRecord,
  draft: AgentDraftRecord,
  principal: Principal,
  execution?: AgentCreationExecution
): AgentCreationEvidence {
  const creator = creationSubject(principal, agent.tenantId, agent.createdBy, execution);
  const initiator = principal.kind === 'agent-run' ? principal.initiator : principal;
  const snapshot = (execution ? executedCreationSnapshotSchema : creationSnapshotSchema).parse({
    schemaVersion: execution ? 2 : 1,
    id: newEntityId(),
    agentId: agent.id,
    scope: { tenantId: agent.tenantId, userId: agent.createdBy },
    authority: creator.kind === 'account' ? 'account' : 'device',
    creator,
    deviceId: initiator.kind === 'local-owner' ? initiator.deviceId : null,
    origin: 'trusted-create',
    draftId: draft.id,
    draftDigest: draft.digest,
    createdAt: agent.createdAt.toISOString(),
    ...(execution ? { execution } : {})
  });
  return { ...snapshot, contentDigest: authorizationSnapshotDigest(snapshot) };
}

/** Validate on both write and read. Corruption is never treated as legacy missing evidence. */
export function validateAgentCreationEvidence(value: unknown): AgentCreationEvidence {
  const parsed = agentCreationEvidenceSchema.parse(value);
  const { contentDigest, ...snapshot } = parsed;
  if (
    contentDigest !== authorizationSnapshotDigest(snapshot) ||
    (parsed.creator.kind === 'account') !== (parsed.authority === 'account') ||
    (parsed.creator.kind === 'local-owner' && parsed.deviceId === null) ||
    (parsed.schemaVersion !== 3 && parsed.creator.kind === 'account' && parsed.deviceId !== null)
  )
    throw new AgentPlatformError(
      'agent_creation_evidence_invalid',
      'Creation evidence is inconsistent'
    );
  return parsed;
}

export function newAgentJobCreationEvidence(
  agent: AgentRecord,
  draft: AgentDraftRecord,
  context: Pick<AgentCreationJobContext, 'subject' | 'source'>
): AgentCreationEvidence {
  const subject = agentCreationJobSubjectSchema.parse(context.subject);
  if (subject.scope.tenantId !== agent.tenantId || subject.scope.userId !== agent.createdBy)
    throw new AgentPlatformError('agent_creation_identity_invalid', 'Creator scope does not match');
  const snapshot = jobCreationSnapshotSchema.parse({
    schemaVersion: 3,
    id: newEntityId(),
    agentId: agent.id,
    ...subject,
    authority: subject.creator.kind === 'account' ? 'account' : 'device',
    origin: 'creator-job',
    source: context.source,
    draftId: draft.id,
    draftDigest: draft.digest,
    createdAt: agent.createdAt.toISOString()
  });
  return validateAgentCreationEvidence({
    ...snapshot,
    contentDigest: authorizationSnapshotDigest(snapshot)
  });
}

/** Must run before the owning store publishes any of the atomic create records. */
export function validateAgentCreationCommit(
  agent: AgentRecord,
  draft: AgentDraftRecord,
  editor: DraftEditorDocumentRecord,
  value: AgentCreationEvidence
): AgentCreationEvidence {
  const evidence = validateAgentCreationEvidence(value);
  if (
    evidence.agentId !== agent.id ||
    evidence.scope.tenantId !== agent.tenantId ||
    evidence.scope.userId !== agent.createdBy ||
    evidence.draftId !== draft.id ||
    evidence.draftDigest !== draft.digest ||
    draft.agentId !== agent.id ||
    draft.tenantId !== agent.tenantId ||
    draft.createdBy !== agent.createdBy ||
    editor.tenantId !== agent.tenantId ||
    editor.agentId !== agent.id ||
    editor.draftId !== draft.id ||
    editor.createdBy !== agent.createdBy ||
    evidence.createdAt !== agent.createdAt.toISOString()
  )
    throw new AgentPlatformError(
      'agent_creation_evidence_invalid',
      'Creation evidence does not bind these records'
    );
  return evidence;
}

export function readAgentCreationEvidence(
  value: unknown,
  tenantId: string,
  agentId: string
): AgentCreationEvidence {
  const evidence = validateAgentCreationEvidence(value);
  if (evidence.scope.tenantId !== tenantId || evidence.agentId !== agentId)
    throw new AgentPlatformError(
      'agent_creation_evidence_invalid',
      'Creation evidence index mismatch'
    );
  return evidence;
}

export function agentCreationBasis(value: AgentCreationEvidence): AuthorizationBasisRef {
  const evidence = validateAgentCreationEvidence(value);
  return {
    authority: evidence.authority,
    domain: 'agent',
    scope: evidence.scope,
    id: evidence.id,
    revision: '1',
    contentDigest: evidence.contentDigest
  };
}
