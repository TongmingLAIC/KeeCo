import { sessionContentReferences } from './local-peer-sync-content.js';
import { readingPositionOf } from '@keeco/session';
import { remoteRunContinuationReference } from '@keeco/agent-runtime';
import { PeerTrustError } from '@keeco/identity';
import type { PeerConnectionsService } from '@keeco/connections';
import type { AgentRunService, RunRecord, RunStore } from '@keeco/agent-runtime';
import type { SessionStore, SessionContextService, SessionGoalStore } from '@keeco/session';
import type { LocalPeerDelegation } from './local-peer-delegation.js';

/** Explicit agent operation over the original stopped Run and delegation owners. */
export class LocalRunContinuation {
  constructor(
    private readonly deps: {
      runs: RunStore;
      agent(): Promise<AgentRunService | null>;
      peer: PeerConnectionsService;
      refresh(tenantId: string, sessionId: string): Promise<void>;
      convergeStop(runId: string): Promise<void>;
      attachmentMetadata(
        actor: { tenantId: string; userId: string },
        id: string
      ): Promise<{ artifactId: string; digest: string; name: string; mediaType: string }>;
      sessions: SessionStore & Pick<SessionGoalStore, 'listGoals'>;
      context: SessionContextService;
      tasks: LocalPeerDelegation;
      actor(): Promise<{ tenantId: string; userId: string; ownerId?: string } | null>;
    }
  ) {}
  async prepare(
    caller: RunRecord,
    input: { runId: string; target: string; sourceGrantId: string; delegationId: string }
  ) {
    const actor = await this.deps.actor();
    const source = await this.deps.runs.getRun(input.runId);
    if (
      !actor?.ownerId ||
      caller.tenantId !== actor.tenantId ||
      caller.input.principal?.subject.id !== actor.userId ||
      !source ||
      source.id === caller.id ||
      source.tenantId !== actor.tenantId ||
      source.input.principal?.subject.kind !== 'user' ||
      source.input.principal.subject.id !== actor.userId ||
      !source.sessionId ||
      !this.deps.runs.sealRemoteContinuation
    )
      throw new PeerTrustError('run_continuation_not_owned');
    const session = await this.deps.sessions.getSession(
      { tenantId: actor.tenantId },
      source.sessionId
    );
    if (
      !session ||
      session.lifecycle === 'tombstoned' ||
      session.mainRunId !== source.id ||
      session.ownerType !== 'human' ||
      session.ownerId !== actor.userId
    )
      throw new PeerTrustError('run_continuation_session_changed');
    const members = await this.deps.sessions.listMemberships(
      { tenantId: actor.tenantId },
      source.sessionId
    );
    if (
      members.some(
        (member) =>
          member.status === 'active' &&
          member.principalType === 'human' &&
          member.principalId !== actor.userId
      )
    )
      throw new PeerTrustError('peer_material_audience_denied');
    const target = (await this.deps.tasks.targets(actor.ownerId)).find(
      (item) => item.target === input.target && 'execution' in item
    );
    if (
      !target ||
      !('execution' in target) ||
      !target.execution ||
      !target.capabilities?.includes('task.continuation')
    )
      throw new PeerTrustError('peer_task_target_unavailable');
    const match = /^device:([a-f0-9-]{36}):([a-f0-9-]{36})$/.exec(input.target);
    const pair = match
      ? (await this.deps.peer.trust.pairsForOwner(actor.ownerId)).find(
          (value) => value.state === 'paired' && value.peerDeviceId === match[1]
        )
      : null;
    if (!pair) throw new PeerTrustError('peer_not_authorized');
    const assert = async () => {
      // A sealed Run cannot stop a separate goal from admitting its next wake.
      // The user must first pause/stop the source goal; transfer never renews its budget.
      const goals = await this.deps.sessions.listGoals(
        { tenantId: actor.tenantId },
        source.sessionId!
      );
      if (goals.some((goal) => goal.status === 'active'))
        throw new PeerTrustError('run_continuation_goal_active', 409);
      const current = await this.deps.runs.getRun(caller.id);
      if (
        !current ||
        current.status !== 'running' ||
        current.barrier.active ||
        !(await this.deps.runs.revalidateSessionRun?.(caller.id))?.ok
      )
        throw new PeerTrustError('peer_task_source_unavailable');
      const grant = await this.deps.peer.authorization.grantById(pair.id, input.sourceGrantId);
      if (
        !grant ||
        grant.revoked ||
        Date.parse(grant.expiresAt) <= Date.now() ||
        grant.action !== 'resource.sync' ||
        grant.sync?.resourceKind !== 'session' ||
        !grant.sync.includeContent ||
        !grant.sync.resourceIds.includes(source.sessionId!)
      )
        throw new PeerTrustError('run_continuation_history_not_authorized');
    };
    await assert();
    if (['pending', 'running', 'canceling'].includes(source.status)) {
      const agent = await this.deps.agent();
      if (!agent) throw new PeerTrustError('peer_task_unavailable', 503);
      await agent.cancel(source.id);
      await this.deps.convergeStop(source.id);
      // Cancellation is a request. Only the original stopped ledger and drained writer permit sealing.
      throw new PeerTrustError('run_continuation_stop_pending', 409);
    }
    await this.deps.refresh(actor.tenantId, source.sessionId);
    const history = await this.deps.context.buildSnapshot(
      { tenantId: actor.tenantId },
      source.sessionId,
      { position: readingPositionOf(session, members, 'human', actor.userId)! }
    );
    const prepared = await sessionContentReferences(history.sections, (id) =>
      this.deps.attachmentMetadata(actor, id)
    );
    await assert();
    const snapshot = await this.deps.runs.sealRemoteContinuation({
      runId: source.id,
      sourceGrantId: input.sourceGrantId,
      tenantId: actor.tenantId,
      userId: actor.userId,
      sourceDeviceId: pair.localDeviceId,
      targetDeviceId: pair.peerDeviceId,
      targetScope: input.target,
      targetCapabilities: target.execution.capabilities ?? [],
      delegationId: input.delegationId,
      maxCalls: target.execution.maxCalls,
      deadlineAt: Math.min(
        Date.parse(target.expiresAt!),
        Date.now() + target.execution.runDeadlineMs - 1000
      ),
      contentRefs: prepared.contentRefs,
      history: prepared.sections.map((section) => ({
        role: section.role,
        text: section.text,
        inputId: section.inputId,
        ...(section.attachmentVersionIds?.length
          ? { attachmentVersionIds: [...section.attachmentVersionIds] }
          : {})
      }))
    });
    await assert();
    return remoteRunContinuationReference(snapshot);
  }
}
