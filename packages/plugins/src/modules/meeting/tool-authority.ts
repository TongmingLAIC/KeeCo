import type { MeetingPermissions, NativeGuard } from '../../composition/slots/session.records.js';
import { personalDataOwnerId, personalDataOwnerRef } from '@keeco/identity/portable';
import type { MeetingToolOwners } from './tools.js';
import type { MeetingActor, MeetingEvidenceQuery, MeetingEvidencePage } from './service.js';
import { permissionSource } from '@keeco/plugin-permissions';
import { meetingTools, isMeetingTool } from './tool-contract.js';

import { jsonDomainDeepEqual } from '@keeco/contracts/json-domain';
import type { RunRecord, RunToolEvidence } from '@keeco/agent-runtime';
import { meetingEvidenceQuery } from './service.js';

/** A receipt is not a permission grant. Re-read current authority before replaying it. */
export async function authorizeSessionMeetingReceipt(
  read: NonNullable<MeetingToolOwners['meetingEvidence']>,
  run: RunRecord,
  evidence: RunToolEvidence,
  signal?: AbortSignal
) {
  if (!isMeetingTool(evidence.tool) || !evidence.arguments)
    throw new Error('meeting_evidence_unsupported');
  const argumentsValue = JSON.parse(evidence.arguments.content);
  const recorded = JSON.parse(evidence.result.content) as MeetingEvidencePage;
  if (evidence.tool === meetingTools.update || String(recorded.status) === 'input_pending') {
    await read(run, { after: 0, through: 0 }, signal, evidence.callId);
    return;
  }
  const query = meetingEvidenceQuery.parse(
    evidence.tool === meetingTools.wait
      ? { after: argumentsValue.after, through: recorded.through }
      : argumentsValue
  );
  const current = await read(run, query, signal, evidence.callId);
  if (
    recorded.meetingId !== current.meetingId ||
    recorded.section !== current.section ||
    !jsonDomainDeepEqual(recorded.captureIssues ?? [], current.captureIssues ?? []) ||
    !Array.isArray(recorded.items) ||
    !jsonDomainDeepEqual(recorded.items, current.items.slice(0, recorded.items.length)) ||
    (recorded.section !== 'transcript' && recorded.revision !== current.revision)
  )
    throw new Error('meeting_evidence_source_changed');
}

export function meetingRunEvidence(owners: MeetingToolOwners) {
  return {
    async meeting(run: RunRecord, evidence: RunToolEvidence, signal?: AbortSignal) {
      if (!owners.meetingEvidence) throw new Error('meeting_evidence_unavailable');
      await authorizeSessionMeetingReceipt(owners.meetingEvidence, run, evidence, signal);
    }
  };
}

/** All scope comes from the sealed run and current identity authority, never model arguments. */
export function createSessionMeetingEvidenceReader(
  permissions: MeetingPermissions,
  read: (
    actor: MeetingActor,
    sessionId: string,
    query: MeetingEvidenceQuery
  ) => Promise<MeetingEvidencePage>
): NonNullable<MeetingToolOwners['meetingEvidence']> {
  return async (run, query, signal, callId) => {
    const principal = run.input.principal;
    const sessionId = run.input.sessionContext?.sessionId;
    if (!principal || principal.subject.kind !== 'user' || !sessionId)
      throw new Error('meeting_session_authority_required');
    signal?.throwIfAborted();
    await permissions.assertCall(run, meetingTools.read, query, callId);
    const source = permissionSource(principal);
    const owner = personalDataOwnerRef(await permissions.identity(source));
    const result = await read(
      {
        ...owner,
        tenantId: principal.tenantId,
        userId: principal.subject.id,
        ...(principal.accountAuthentication
          ? { accountAuthentication: principal.accountAuthentication }
          : {})
      },
      sessionId,
      query
    );
    signal?.throwIfAborted();
    await permissions.assertCall(run, meetingTools.read, query, callId);
    if (personalDataOwnerId(await permissions.identity(source)) !== personalDataOwnerId(owner))
      throw new Error('meeting_account_authority_changed');
    return result;
  };
}

/** Native meeting tools use the same per-call authorization as the existing read tool. */
export function createSessionMeetingTaskTools(
  permissions: MeetingPermissions,
  resolve: () => Pick<import('./service.js').MeetingService, 'next' | 'update'>,
  nativeGuard?: NativeGuard
): NonNullable<MeetingToolOwners['meetingTask']> {
  const authorize = async (
    run: RunRecord,
    tool: string,
    input: Record<string, unknown>,
    callId: string
  ) => {
    const principal = run.input.principal;
    const sessionId = run.input.sessionContext?.sessionId;
    if (!principal || principal.subject.kind !== 'user' || !sessionId)
      throw new Error('meeting_session_authority_required');
    await permissions.assertCall(run, tool, input, callId);
    const owner = personalDataOwnerRef(await permissions.identity(permissionSource(principal)));
    return {
      sessionId,
      actor: {
        ...owner,
        tenantId: principal.tenantId,
        userId: principal.subject.id,
        ...(principal.accountAuthentication
          ? { accountAuthentication: principal.accountAuthentication }
          : {})
      }
    };
  };
  return {
    async next(run, after, signal, callId) {
      const input = { after };
      const { actor, sessionId } = await authorize(run, meetingTools.wait, input, callId);
      const revalidate = async () => {
        signal.throwIfAborted();
        const current = await authorize(run, meetingTools.wait, input, callId);
        if (personalDataOwnerId(current.actor) !== personalDataOwnerId(actor))
          throw new Error('meeting_account_authority_changed');
      };
      const result = await resolve().next(actor, sessionId, after, signal, revalidate, run.id);
      await revalidate();
      return result;
    },
    async update(run, input, signal, callId, native) {
      signal.throwIfAborted();
      const { actor, sessionId } = await authorize(run, meetingTools.update, input, callId);
      const guard = await nativeGuard?.(run, meetingTools.update, input, native);
      const revalidate = async () => {
        signal.throwIfAborted();
        const current = await authorize(run, meetingTools.update, input, callId);
        if (personalDataOwnerId(current.actor) !== personalDataOwnerId(actor))
          throw new Error('meeting_account_authority_changed');
      };
      const result = await resolve().update(actor, sessionId, input, {
        runId: run.id,
        callId,
        modelId: run.binding?.model?.identifier ?? 'unknown',
        revalidate,
        ...(guard
          ? { withCommitGuard: <T>(action: () => Promise<T>) => guard.withCommitGuard(action) }
          : {})
      });
      await revalidate();
      return result;
    }
  };
}
