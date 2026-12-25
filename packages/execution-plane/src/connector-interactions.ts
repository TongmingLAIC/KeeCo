import { isDeepStrictEqual } from 'node:util';
import {
  isBindingIntact,
  type ExecutionPrincipal,
  type RunStore,
  type RunConnectionRequestRecord
} from '@keeco/agent-runtime';
import {
  connectionInteractionDecisionSchema,
  type ConnectionInteractionDecision,
  type ConnectionInteractionAnswerResult,
  type ConnectionInteractionView,
  type Principal
} from '@keeco/contracts';
import {
  ConnectionInvokeError,
  type ConnectionInvocationService,
  type PreparedConnection
} from '@keeco/connections';
import type { RunLedgerPort } from '@keeco/harness';
import { connectorAccount, matchesAccountScopes } from './connector-account.js';

export interface ConnectorConnectionInteractionsOptions {
  store: RunStore;
  ledger: Pick<RunLedgerPort, 'resolveRunForSession'>;
  invocation: () => ConnectionInvocationService | null;
  principalOf: (runId: string) => Promise<Principal | null>;
  /** Recheck current authenticated credential; a subject id alone is insufficient. */
  actorActive: (principal: ExecutionPrincipal) => Promise<boolean>;
}
export interface ConnectionInteractionActor {
  runId: string;
  principal: ExecutionPrincipal;
}
export interface SessionConnectionInteractionActor {
  sessionId: string;
  principal: ExecutionPrincipal;
}
export interface ConnectionInteractionAnswer
  extends ConnectionInteractionActor, ConnectionInteractionDecision {
  requestId: string;
}
export type { ConnectionInteractionAnswerResult } from '@keeco/contracts';
const refused = (
  missing = false,
  reason = '连接请求或授权已变化，请刷新后重试'
): ConnectionInteractionAnswerResult => ({ ok: false, missing, reason });

/** The UI submits a resource reference; the Run remains the only choice authority. */
export class ConnectorConnectionInteractions {
  constructor(private readonly options: ConnectorConnectionInteractionsOptions) {}

  async listSession(
    input: SessionConnectionInteractionActor
  ): Promise<ConnectionInteractionView[] | null> {
    const principal = input.principal;
    if (
      !input.sessionId ||
      principal.subject.kind !== 'user' ||
      !ownerOf(principal) ||
      !(await this.options.actorActive(principal))
    )
      return null;
    const runIds = await this.options.store.listSessionConnectionRequestRunIds({
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      sessionId: input.sessionId,
      userId: principal.subject.id
    });
    const batches: { runId: string; views: ConnectionInteractionView[] }[] = [];
    for (const runId of runIds) {
      const views = await this.list({ runId, principal });
      if (views?.length) batches.push({ runId, views });
    }
    const result: ConnectionInteractionView[] = [];
    // A later resource read may outlive a membership or delegation revocation
    // affecting an earlier batch. Recheck every batch before returning it.
    for (const batch of batches) {
      const current = await this.actor({ runId: batch.runId, principal });
      if (current?.run.input.sessionContext?.sessionId === input.sessionId)
        result.push(...batch.views);
    }
    return (await this.options.actorActive(principal)) ? result : null;
  }

  async list(input: ConnectionInteractionActor): Promise<ConnectionInteractionView[] | null> {
    if (!(await this.actor(input))) return null;
    const rows = await this.options.store.listConnectionRequests(input.runId);
    const views: ConnectionInteractionView[] = [];
    for (const row of rows) {
      const current = await this.load(input, row.id);
      if (!current) continue;
      const live =
        !current.expired && ['pending', 'selected'].includes(current.request.status)
          ? await this.prepare(current)
          : undefined;
      views.push(
        this.view(current.request, current.expired, live?.prepared, live?.pinnedConnectionId)
      );
    }
    return (await this.actor(input)) ? views : null;
  }

  async respond(input: ConnectionInteractionAnswer): Promise<ConnectionInteractionAnswerResult> {
    const parsed = connectionInteractionDecisionSchema.safeParse({
      requestDigest: input.requestDigest,
      expectedRevision: input.expectedRevision,
      response: input.response
    });
    if (!parsed.success) return refused(false, '连接答复无效');
    try {
      const current = await this.load(input, input.requestId);
      if (!current) return refused(true);
      if (current.expired || current.request.requestDigest !== input.requestDigest)
        return refused();
      let prepared: PreparedConnection | undefined;
      let account;
      if (input.response.kind === 'selected') {
        ({ prepared, account } = await this.prepare(current, input.response.selection));
        if (prepared.kind !== 'ready') return refused(false, '连接尚未就绪，请完成所需授权');
      }
      // Repeat authenticated actor/Session checks after the resource lookup. A
      // callback that crossed a writer replacement cannot borrow the new fence.
      const latest = await this.load(input, input.requestId);
      if (!latest || latest.expired || !isDeepStrictEqual(latest.reference, current.reference))
        return refused();
      const request = current.request;
      const result = await this.options.store.respondConnectionRequest({
        requestId: request.id,
        expectedRevision: input.expectedRevision,
        actor: current.owner,
        response: parsed.data.response,
        ...(account ? { account } : {}),
        preparation: {
          reference: current.reference,
          capabilityId: request.capabilityId,
          argumentsDigest: request.argumentsDigest,
          schemaDigest: request.schemaDigest,
          sideEffect: request.sideEffect,
          requirement: request.requirement,
          expiresAt: request.expiresAt
        }
      });
      return result ? { ok: true, interaction: this.view(result, false, prepared) } : refused();
    } catch (error) {
      return refused(
        false,
        error instanceof ConnectionInvokeError ? error.message : '暂时无法处理连接答复，请重试'
      );
    }
  }

  private async actor(input: ConnectionInteractionActor) {
    const run = await this.options.store.getRun(input.runId);
    const actor = input.principal;
    const accepted = run?.binding?.principal;
    if (
      !run ||
      !accepted ||
      !run.binding ||
      !isBindingIntact(run.binding) ||
      !isDeepStrictEqual(run.input.principal, accepted) ||
      actor.subject.kind !== 'user' ||
      accepted.subject.kind !== 'user' ||
      actor.subject.id !== accepted.subject.id ||
      actor.tenantId !== run.tenantId ||
      actor.workspaceId !== run.workspaceId
    )
      return null;
    const owner = ownerOf(actor),
      original = ownerOf(accepted);
    if (
      !owner ||
      !original ||
      !isDeepStrictEqual(owner, original) ||
      !(await this.options.actorActive(actor)) ||
      !(await this.options.store.revalidateSessionRun?.(run.id))?.ok
    )
      return null;
    const principal = await this.options.principalOf(run.id);
    return principal?.kind === 'agent-run' && principal.runId === run.id
      ? { run, principal, owner }
      : null;
  }

  private async load(input: ConnectionInteractionActor, requestId: string) {
    const actor = await this.actor(input);
    if (!actor) return null;
    const request = (await this.options.store.listConnectionRequests(input.runId)).find(
      (row) => row.id === requestId
    );
    if (!request || !isDeepStrictEqual(request.owner, actor.owner)) return null;
    const mapping = await this.options.ledger.resolveRunForSession(
      request.firstReference.runtimeSessionId
    );
    if (!mapping || mapping.runId !== actor.run.id || mapping.tenantId !== actor.run.tenantId)
      return null;
    const reference = {
      ...request.firstReference,
      writerFence: mapping.writerFence,
      generation: actor.run.leaseGeneration
    };
    const observed = await this.options.store.readPreparedConnectionRequest(reference);
    if (observed?.kind !== 'request' || observed.request.id !== requestId) return null;
    return { ...actor, reference, request: observed.request, expired: observed.expired };
  }

  private async prepare(
    current: NonNullable<Awaited<ReturnType<ConnectorConnectionInteractions['load']>>>,
    choice?: { kind: 'local'; connectionId: string }
  ) {
    const invocation = this.options.invocation();
    const request = current.request;
    const requirement = request.requirement;
    const operation = invocation?.operationOf(requirement.connectorId, requirement.operationId);
    if (
      !invocation ||
      !operation ||
      operation.version !== requirement.operationVersion ||
      !matchesAccountScopes(operation, requirement.requestedScopes)
    )
      throw new Error('connection_operation_changed');
    const selected =
      choice ?? (request.response?.kind === 'selected' ? request.response.selection : null);
    const account = await connectorAccount(
      this.options.store,
      invocation,
      current.run.id,
      requirement.connectorId
    );
    const { pinned } = account;
    if (requirement.providerId !== account.scope.providerId)
      throw new Error('connection_provider_changed');
    if (selected && pinned && !isDeepStrictEqual(selected, pinned))
      throw new Error('connection_pin_conflict');
    const resolve = selected ?? pinned;
    const prepared = await invocation.prepare({
      principal: current.principal,
      connectorId: requirement.connectorId,
      operationId: requirement.operationId,
      operationVersion: requirement.operationVersion,
      ...(current.run.input.sessionContext?.sessionId
        ? { sessionRef: current.run.input.sessionContext.sessionId }
        : {}),
      ...(resolve
        ? { resolveBinding: async () => resolve }
        : { includeCandidateAuthorization: true })
    });
    return {
      prepared,
      pinnedConnectionId: pinned?.kind === 'local' ? pinned.connectionId : undefined,
      account: prepared.kind === 'ready' ? account.verify(prepared.subject) : null
    };
  }

  private view(
    request: RunConnectionRequestRecord,
    expired: boolean,
    prepared?: PreparedConnection,
    pinnedConnectionId?: string
  ): ConnectionInteractionView {
    const requirement = prepared?.kind === 'required' ? prepared.requirement : request.requirement;
    const currentRequirement = {
      ...requirement,
      ...(this.options
        .invocation()
        ?.authorizationMetadataOf(requirement.connectorId, [
          ...requirement.requestedScopes,
          ...requirement.candidates.flatMap((candidate) =>
            candidate.kind === 'local' ? (candidate.authorization?.requestedScopes ?? []) : []
          )
        ]) ?? {
        authorizationScopes: []
      })
    };
    return {
      id: request.id,
      runId: request.runId,
      callId: request.callId,
      requestDigest: request.requestDigest,
      revision: request.revision,
      status: expired ? 'expired' : request.status,
      ...(request.status === 'pending' && pinnedConnectionId && { pinnedConnectionId }),
      requirement:
        prepared?.kind === 'required'
          ? currentRequirement
          : request.status === 'pending' &&
              prepared?.kind === 'ready' &&
              prepared.selection.kind === 'local'
            ? {
                ...currentRequirement,
                reason: 'choose',
                candidates: [
                  {
                    ...prepared.selection,
                    label:
                      request.requirement.candidates.find(
                        (candidate) =>
                          candidate.kind === 'local' &&
                          candidate.connectionId === prepared.selection.connectionId
                      )?.label ?? request.requirement.providerTitle
                  }
                ]
              }
            : currentRequirement,
      selection: request.response?.kind === 'selected' ? request.response.selection : null,
      expiresAt: request.expiresAt,
      ready: request.status === 'selected' && !expired && prepared?.kind === 'ready'
    };
  }
}
function ownerOf(principal: ExecutionPrincipal): RunConnectionRequestRecord['owner'] | null {
  const account = principal.accountAuthentication,
    local = principal.localOwnerAuthentication;
  if (principal.subject.kind !== 'user' || (!account && !local) || (account && local)) return null;
  return {
    kind: local ? 'local-owner' : 'account',
    id: local?.ownerId ?? account!.accountId,
    tenantId: principal.tenantId,
    userId: principal.subject.id
  };
}
