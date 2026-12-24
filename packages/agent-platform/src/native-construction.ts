import {
  digestJSON,
  newConstructionInput,
  newConstructionInputId,
  newConstructionRun,
  newConstructionRunId,
  newConstructionStepId,
  newSourceSnapshot,
  newSourceSnapshotId,
  type ConstructionRun,
  type ConstructionStepEvidence
} from './construction.js';
import {
  NATIVE_BUILD_VERSION,
  type NativeBuildCommand,
  type NativeBuildResult
} from './native-build.js';
import { AgentPlatformError, type AgentDraftRecord } from './types.js';

export interface NativeConstructionCommand extends NativeBuildCommand {
  idempotencyKey: string;
}

export interface NativeConstructionResult {
  run: ConstructionRun;
  replayed: boolean;
}

export function nativeConstructionFingerprint(command: NativeConstructionCommand): string {
  // This identifies the native/v1 REQUEST protocol, not today's compiler.
  // Replay precedes reading the current draft and must keep historical results.
  // The artifact's builderIdentity/buildPlanDigest pin the actual compiler.
  return digestJSON({
    builder: NATIVE_BUILD_VERSION,
    source: 'native/v1',
    agentId: command.agentId,
    actor: command.actor,
    expectedDraftVersion: command.expectedDraftVersion
  });
}

export function replayNativeConstruction(
  run: ConstructionRun,
  command: NativeConstructionCommand
): NativeConstructionResult {
  if (
    run.tenantId !== command.tenantId ||
    run.agentId !== command.agentId ||
    run.createdBy !== command.actor ||
    run.idempotencyFingerprint !== nativeConstructionFingerprint(command) ||
    run.status !== 'succeeded' ||
    !run.candidateId
  )
    throw new AgentPlatformError(
      'construction_idempotency_conflict',
      'construction key belongs to another request or an earlier construction protocol'
    );
  return { run, replayed: true };
}

/** Called only after actual native compilation. These are construction facts,
 * not validation/admission results. No asynchronous execution is queued. */
export function nativeConstructionRecords(
  draft: AgentDraftRecord,
  built: NativeBuildResult,
  command: NativeConstructionCommand
) {
  const snapshot = newSourceSnapshot(
    newSourceSnapshotId(),
    command.tenantId,
    command.agentId,
    'native',
    'native/v1',
    built.artifact.evidence.provenance,
    built.artifact.sourceDigest,
    [],
    command.now,
    command.actor,
    command.now
  );
  const run: ConstructionRun = {
    ...newConstructionRun(
      newConstructionRunId(),
      command.tenantId,
      command.agentId,
      command.actor,
      command.now
    ),
    status: 'succeeded',
    candidateId: built.candidate.id,
    sourceSnapshotId: snapshot.id,
    idempotencyKey: command.idempotencyKey,
    idempotencyFingerprint: nativeConstructionFingerprint(command),
    fenceToken: 1,
    attemptCount: 1
  };
  const input = newConstructionInput(
    newConstructionInputId(),
    run,
    command.expectedDraftVersion,
    { kind: 'native', version: 'native/v1', native: { spec: draft.spec } },
    command.actor,
    command.now
  );
  const step: ConstructionStepEvidence = {
    id: newConstructionStepId(),
    tenantId: command.tenantId,
    runId: run.id,
    stage: 'succeeded',
    outcome: 'completed',
    attempt: 1,
    fenceToken: 1,
    inputDigest: input.sourceDigest,
    outputDigest: built.candidate.candidateDigest,
    reasonCodes: [],
    occurredAt: command.now
  };
  return { run, input, snapshot, step };
}
