import { z } from 'zod';
import { isAccountReferenceIncludingLegacy, isEntityId, newEntityId } from '@keeco/ids';
import { creatorDigest } from './registry.js';
import { CreatorError, type CreatorActor, type CreatorJob } from './types.js';

const entityId = z.string().refine(isEntityId);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const scope = z.strictObject({ tenantId: z.string().min(1), userId: z.string().min(1) });
const creator = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('account'),
    id: z.string().refine(isAccountReferenceIncludingLegacy)
  }),
  z.strictObject({ kind: z.literal('local-owner'), id: entityId })
]);
const subjectSchema = z.strictObject({ scope, creator, deviceId: entityId.nullable() });
const execution = {
  runId: entityId,
  delegationId: entityId,
  generation: z.number().int().positive(),
  bindingDigest: digest,
  capabilityId: z.string().min(1),
  capabilityVersion: z.string().min(1),
  argumentsDigest: digest
};
const sourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('host') }),
  z.strictObject({
    kind: z.literal('session-input'),
    inputId: entityId,
    inputSeq: z.number().int().positive()
  }),
  // Native call/attempt identifiers are protocol correlations, not new entity IDs.
  z.strictObject({
    kind: z.literal('native-tool'),
    ...execution,
    callId: z.string().min(1),
    attemptId: z.string().min(1)
  }),
  z.strictObject({
    kind: z.literal('ledger-tool'),
    ...execution,
    callId: entityId,
    attemptId: entityId
  })
]);
const snapshotSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: entityId,
  jobId: entityId,
  sessionId: entityId,
  scope,
  creator,
  deviceId: entityId.nullable(),
  authority: z.enum(['account', 'device']),
  origin: z.literal('trusted-job-create'),
  source: sourceSchema,
  requestDigest: digest,
  command: z.string().min(1),
  capability: z.string().min(1),
  createdAt: z.iso.datetime()
});
export const creatorCreationEvidenceSchema = snapshotSchema.extend({ contentDigest: digest });
export type CreatorCreationEvidence = z.infer<typeof creatorCreationEvidenceSchema>;

/** Separate host argument, never part of model input, a CreatorActor or a persisted job. */
export interface CreatorCreationContext {
  readonly subject: z.infer<typeof subjectSchema>;
  readonly source: z.infer<typeof sourceSchema>;
  assertCurrent(): Promise<void>;
}

function invalid(): never {
  throw new CreatorError('creator_creation_evidence_invalid');
}

function sameCreator(
  left: z.infer<typeof subjectSchema>,
  right: z.infer<typeof subjectSchema>
): boolean {
  return (
    left.creator.kind === right.creator.kind &&
    left.creator.id === right.creator.id &&
    (left.creator.kind !== 'local-owner' || left.deviceId === right.deviceId)
  );
}

export function validateCreatorCreationEvidence(value: unknown): CreatorCreationEvidence {
  const result = creatorCreationEvidenceSchema.safeParse(value);
  if (!result.success) return invalid();
  const { contentDigest, ...snapshot } = result.data;
  if (
    creatorDigest(snapshot) !== contentDigest ||
    (snapshot.creator.kind === 'account') !== (snapshot.authority === 'account') ||
    (snapshot.creator.kind === 'local-owner' && snapshot.deviceId === null)
  )
    return invalid();
  return result.data;
}

/** Reads keep old missing evidence missing; malformed evidence is never treated as legacy. */
export function validateCreatorCreationJob(
  job: CreatorJob,
  actor?: CreatorActor,
  id?: string
): CreatorJob {
  if (
    actor &&
    (job.tenantId !== actor.tenantId ||
      job.userId !== actor.userId ||
      job.sessionId !== actor.sessionId)
  )
    return invalid();
  if (id !== undefined && job.id !== id) return invalid();
  if (job.creation === undefined) return job;
  const evidence = validateCreatorCreationEvidence(job.creation);
  if (
    evidence.jobId !== job.id ||
    evidence.scope.tenantId !== job.tenantId ||
    evidence.scope.userId !== job.userId ||
    evidence.sessionId !== job.sessionId ||
    evidence.requestDigest !== job.requestDigest ||
    evidence.command !== job.command ||
    evidence.capability !== job.capability ||
    evidence.createdAt !== job.createdAt
  )
    return invalid();
  if (evidence.source.kind === 'session-input') {
    if (
      !job.origin ||
      evidence.source.inputId !== job.origin.inputId ||
      evidence.source.inputSeq !== job.origin.inputSeq
    )
      return invalid();
    if (
      job.requestDigest !==
      creatorDigest({
        command: job.command,
        inputId: job.origin.inputId,
        inputSeq: job.origin.inputSeq,
        requirement: job.origin.requirement
      })
    )
      return invalid();
  } else if (job.origin) return invalid();
  if (
    (evidence.source.kind === 'native-tool' || evidence.source.kind === 'ledger-tool') &&
    evidence.source.capabilityId !== `${job.command.replaceAll('-', '_')}_create`
  )
    return invalid();
  return job;
}

export async function captureCreatorCreation(
  job: CreatorJob,
  context: CreatorCreationContext
): Promise<CreatorCreationEvidence> {
  const subject = subjectSchema.safeParse(context.subject);
  const source = sourceSchema.safeParse(context.source);
  if (!subject.success || !source.success) return invalid();
  const snapshot = snapshotSchema.parse({
    schemaVersion: 1,
    id: newEntityId(),
    jobId: job.id,
    sessionId: job.sessionId,
    ...subject.data,
    authority: subject.data.creator.kind === 'account' ? 'account' : 'device',
    origin: 'trusted-job-create',
    source: source.data,
    requestDigest: job.requestDigest,
    command: job.command,
    capability: job.capability,
    createdAt: job.createdAt
  });
  const evidence = { ...snapshot, contentDigest: creatorDigest(snapshot) };
  validateCreatorCreationJob({ ...job, creation: evidence });
  await context.assertCurrent();
  return evidence;
}

/** A fresh operation can continue an old task, but cannot change who originally created it. */
export async function assertCreatorCreationActor(
  job: CreatorJob,
  context: CreatorCreationContext
): Promise<void> {
  validateCreatorCreationJob(job);
  const subject = subjectSchema.safeParse(context.subject);
  if (
    !subject.success ||
    subject.data.scope.tenantId !== job.tenantId ||
    subject.data.scope.userId !== job.userId ||
    (job.creation && !sameCreator(job.creation, subject.data))
  )
    throw new CreatorError('creator_creation_identity_invalid');
  await context.assertCurrent();
}

/** Retrying an old job does not rewrite its root or fabricate one for a legacy job. */
export function assertCreatorCreationReplay(proposed: CreatorJob, saved: CreatorJob): void {
  validateCreatorCreationJob(proposed);
  validateCreatorCreationJob(saved, proposed);
  if (saved.requestDigest !== proposed.requestDigest)
    throw new CreatorError('creator_request_conflict');
  if (saved.creation && (!proposed.creation || !sameCreator(saved.creation, proposed.creation)))
    throw new CreatorError('creator_creation_identity_invalid');
}

/** Enforced by the original checkpoint writers, including cancellation/resumption merges. */
export function assertCreatorCreationUnchanged(next: CreatorJob, current: CreatorJob): void {
  validateCreatorCreationJob(current);
  validateCreatorCreationJob(next);
  if (creatorDigest(next.creation ?? null) !== creatorDigest(current.creation ?? null))
    throw new CreatorError('creator_creation_evidence_immutable');
}
