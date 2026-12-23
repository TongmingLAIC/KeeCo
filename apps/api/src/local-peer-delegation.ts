import { peerMaterialProvenance, peerMaterialSeparator } from './local-peer-material-provenance.js';
import {
  remoteRunContinuationTaskPrompt,
  readRemoteRunContinuation,
  readRemoteRunContinuationRef,
  remoteRunContinuationReference
} from '@keeco/agent-runtime';
import { z } from 'zod';
import type { RunToolApprovalPort } from '@keeco/harness';
import type { PeerFiles } from '@keeco/plugins/composition/libraries/workspace/peers';
import type { Plugin } from '@keeco/cordis';
import {
  runBudgetSchema,
  PeerCredentialSchema,
  PeerGrantViewSchema,
  PeerHelloSchema,
  delegationOrderIdentitySchema,
  delegationOrderPayloadSchema,
  delegationReceiveOrderResponseSchema,
  delegationInboxReceiptSchema,
  delegationCancelOutcomeSchema,
  delegationRenewOutcomeSchema,
  delegationReadResultResponseSchema
} from '@keeco/contracts';
import { PeerTrustError, type PeerCertificate, type PeerGrant } from '@keeco/identity';
import type { PeerConnectionsService } from '@keeco/connections';
import { readRunScope, type AgentRunService, type RunStore } from '@keeco/agent-runtime';
import {
  RemoteDelegationService,
  fenceSessionAuthority,
  storeDerivedSelf,
  type HandoffStore,
  type DelegationAuthorityFencePort,
  type DelegationAuthoritySelfSource,
  createAgentRunDelegationExecution,
  delegationOrderDigest,
  delegationMaterialsDigest,
  delegationReservationId,
  canonicalJson,
  type DelegationInboxStore,
  type DelegationBudgetLedgerPort,
  type RemoteDelegationExecutionPort,
  type TargetTransportResolver,
  type DelegationTransportPort,
  type DelegationOrderPayload,
  type DelegationInboxReceipt,
  type RemoteOrderResult,
  type ReceiveCancelOutcome,
  type RenewOrderOutcome
} from '@keeco/session';
import { DelegationTransportError } from './delegation-transport.js';

const ceiling = z.strictObject({
  capabilities: z.array(z.string().min(1).max(120)).max(32),
  budget: runBudgetSchema
});
// Onward delegation requires its own future policy; a tool grant cannot imply it.
const onwardDelegation = new Set([
  'session.delegate',
  'session.continue.remote',
  'session.delegation.respond'
]);
const ref = z.strictObject({ protocolVersion: z.literal(1), orderKey: z.string().min(1).max(150) });
const submit = z.strictObject({
  protocolVersion: z.literal(1),
  identity: delegationOrderIdentitySchema,
  payload: delegationOrderPayloadSchema
});
const eventsRequest = ref.extend({
  after: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(50),
  waitMs: z.number().int().min(0).max(1000)
});
const respondRequest = ref.extend({
  callId: z.string().min(1).max(200),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(['approved', 'rejected'])
});
const materialRefs = z
  .array(
    z.strictObject({
      grantId: z.uuidv7(),
      transferId: z.uuidv7(),
      digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
      version: z.number().int().positive()
    })
  )
  .max(4);
const materialRequests = z
  .array(z.strictObject({ grantId: z.uuidv7(), path: z.string().min(1).max(1000) }))
  .max(4);
const renewal = ref.extend({
  renewalSeq: z.number().int().positive(),
  extendedDeadline: z.number().int().positive(),
  requestedAt: z.number().int().positive()
});
const request = z.strictObject({
  pairingId: z.uuidv7(),
  grantId: z.uuidv7(),
  request: z.unknown()
});
type Actor = { ownerId: string; tenantId: string; userId: string };
type Binding = {
  pairingId: string;
  grantId: string;
  revision: number;
  deviceId: string;
  ownerId: string;
  sourceDigest: string;
  sourceCeiling: unknown;
  sourceBudget: string | null;
  limits: NonNullable<PeerGrant['execution']>;
};
const keyOf = (deviceId: string, key: string) => `peer:${deviceId}:${key}`;
const bindingOf = (ceiling: unknown): Binding | null =>
  (ceiling as { peerDelegation?: Binding } | null)?.peerDelegation ?? null;
const wireReceipt = <T extends { orderKey: string }>(receipt: T, key: string): T => ({
  ...receipt,
  orderKey: key
});

/** LAN transport and admission adapter. All durable task facts stay in the original inbox/run owners. */
export class LocalPeerDelegation {
  get continuationAvailable() {
    return Boolean(this.options.continuation);
  }
  readonly service: RemoteDelegationService;
  readonly execution: RemoteDelegationExecutionPort;
  private closed = true;
  private readonly authorityFence: DelegationAuthorityFencePort;
  private readonly selfAuthority: DelegationAuthoritySelfSource;
  private readonly credentials = new Map<string, z.infer<typeof PeerCredentialSchema>>();
  constructor(
    private readonly options: {
      peer: PeerConnectionsService;
      handoffs: Pick<HandoffStore, 'listByResource'>;
      inbox: DelegationInboxStore;
      budget: DelegationBudgetLedgerPort;
      base: RemoteDelegationExecutionPort;
      runs: RunStore;
      agent(): Promise<AgentRunService | null>;
      actor(): Promise<Actor | null>;
      workspaceId: string;
      kick(runId: string): void;
      convergeStop(runId: string): Promise<void>;
      retentionMs?: number;
      files?(): PeerFiles | undefined;
      capabilityAvailable?(id: string): boolean;
      approvals?: RunToolApprovalPort;
      readMaterial?(
        actor: Actor,
        id: string,
        digest: string,
        assert: () => Promise<void>
      ): Promise<{
        text: string;
        contentDigest: string;
        contentParts: readonly import('@keeco/agent-runtime').ModelContentPart[];
      }>;
      continuation?(
        actor: Actor,
        pairingId: string,
        reference: import('@keeco/agent-runtime').RemoteRunContinuationRef,
        assert: () => Promise<void>
      ): Promise<{
        snapshot: import('@keeco/agent-runtime').RemoteRunContinuation;
        materials: { sourceResourceId: string; attachmentId: string; digest: string }[];
      }>;
    }
  ) {
    const native = createAgentRunDelegationExecution({
      store: options.runs,
      service: {
        submit: async (input, context) => {
          const agent = await options.agent();
          if (!agent)
            return {
              outcome: 'refused',
              reason: 'missing_service',
              message: 'Execution unavailable'
            };
          return agent.submit(input, context);
        }
      },
      principalFor: async (order) => {
        const binding = bindingOf(order.authorityCeiling);
        if (!binding) return null;
        const actor = await this.live(binding);
        if (!actor || actor.tenantId !== order.tenantId) return null;
        return {
          tenantId: actor.tenantId,
          workspaceId: options.workspaceId,
          subject: { kind: 'user', id: actor.userId },
          source: 'trusted-local',
          delegatedBy: null
        };
      },
      prepare: async (order, input) => {
        const binding = bindingOf(order.authorityCeiling)!;
        if (!(await this.live(binding)) || (await this.deadlineExpired(order.hardDeadline)))
          return null;
        const requested = ceiling.parse(binding.sourceCeiling).capabilities;
        if (
          requested.some(
            (c) => onwardDelegation.has(c) || !(binding.limits.capabilities ?? []).includes(c)
          )
        )
          throw new PeerTrustError('peer_task_capability_denied');
        if (
          this.options.capabilityAvailable &&
          requested.some((c) => !this.options.capabilityAvailable!(c))
        )
          throw new PeerTrustError('peer_task_tools_pending', 503);
        const assertPreparationAuthority = async () => {
          const current = await options.inbox.getOrder(order.tenantId, order.orderKey);
          if (
            !(await this.live(binding)) ||
            !current ||
            !['received', 'accepted'].includes(current.state) ||
            (await this.deadlineExpired(current.hardDeadline))
          )
            throw new PeerTrustError('peer_task_authority_revoked');
        };
        const materials = [];
        for (const [index, item] of materialRefs.parse(order.materials ?? []).entries()) {
          const files = this.options.files?.();
          if (!files || !this.options.readMaterial)
            throw new PeerTrustError('peer_material_pending', 503);
          const actor = await this.live(binding);
          if (!actor) throw new PeerTrustError('peer_task_authority_revoked');
          const result = await files.receiveDelegation(
            {
              actor,
              sessionId: order.sessionRef,
              requestKey: `${order.orderKey}:material:${index}`,
              signal: AbortSignal.timeout(4000),
              assert: assertPreparationAuthority
            },
            binding.pairingId,
            item,
            order.delegationRef
          );
          if (!result.material) throw new PeerTrustError('peer_material_pending', 503);
          materials.push({
            ...result.material,
            content: await this.options.readMaterial(
              actor,
              result.material.attachmentId,
              item.digest,
              assertPreparationAuthority
            )
          });
        }
        let context = order.context;
        let taskPrompt = order.taskPrompt;
        const continuationValue = (
          context as { inputs?: { sealedRunContinuation?: unknown } } | null
        )?.inputs?.sealedRunContinuation;
        if (continuationValue) {
          const reference = readRemoteRunContinuationRef(continuationValue);
          const actor = await this.live(binding);
          if (!actor || !this.options.continuation)
            throw new PeerTrustError('peer_material_pending', 503);
          const prepared = await this.options.continuation(
            actor,
            binding.pairingId,
            reference,
            assertPreparationAuthority
          );
          const snapshot = prepared.snapshot;
          if (prepared.materials.length && !this.options.readMaterial)
            throw new PeerTrustError('peer_material_pending', 503);
          for (const material of prepared.materials)
            materials.push({
              ...material,
              content: await this.options.readMaterial!(
                actor,
                material.attachmentId,
                material.digest,
                assertPreparationAuthority
              )
            });
          context = { ...(context as object), inputs: { sealedRunContinuation: snapshot } };
          taskPrompt = snapshot.prompt;
        }
        const envelope = canonicalJson({
          context,
          materials: materials.map(({ content, ...material }) => ({
            ...material,
            content: content.text,
            contentDigest: content.contentDigest
          }))
        });
        return {
          ...input,
          approvalMode: binding.limits.approvalMode ?? 'on_demand',
          materialParts: materials
            .filter((material) =>
              material.content.contentParts.some((part) => part.type !== 'text')
            )
            .flatMap((material) => material.content.contentParts),
          materialProvenance: peerMaterialProvenance(order.orderKey, envelope, materials),
          prompt: taskPrompt + peerMaterialSeparator + envelope,
          tools: requested,
          budget: {
            maxCalls: Math.min(
              binding.limits.maxCalls,
              ceiling.parse(binding.sourceCeiling).budget.maxCalls ?? Infinity
            ),
            maxAttemptsPerCall: 1,
            runDeadlineMs: Math.min(
              binding.limits.runDeadlineMs,
              Math.max(1000, order.hardDeadline - order.receivedAt)
            )
          }
        };
      }
    });
    const executionFor = async (id: string) => {
      const run = await options.runs.getRun(id);
      const order = run ? await options.inbox.findOrderByRun(run.tenantId, id) : null;
      return bindingOf(order?.authorityCeiling) ? native : options.base;
    };
    this.execution = {
      ...options.base,
      onAccepted: (id) => options.kick(id),
      submit: async (order) => {
        if (!bindingOf(order.authorityCeiling)) return options.base.submit(order);
        try {
          const prior = await options.runs.getRunByIdempotency(
            { tenantId: order.tenantId, workspaceId: options.workspaceId },
            order.orderKey
          );
          if (prior && prior.createdAt.getTime() >= order.receivedAt) {
            const binding = bindingOf(order.authorityCeiling)!;
            const actor = await this.live(binding);
            if (
              !actor ||
              prior.input.principal?.subject.id !== actor.userId ||
              canonicalJson(prior.input.tools) !==
                canonicalJson(ceiling.parse(binding.sourceCeiling).capabilities)
            )
              throw new PeerTrustError('peer_task_order_conflict');
            return { outcome: 'submitted', runId: prior.id };
          }
          return await native.submit(order);
        } catch (error) {
          if (
            (error instanceof PeerTrustError &&
              (error.statusCode === 503 || error.code === 'peer_transfer_busy')) ||
            (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))
          )
            return {
              outcome: 'waiting',
              reason:
                error instanceof PeerTrustError && error.code === 'peer_task_tools_pending'
                  ? 'tools'
                  : 'materials'
            };
          throw error;
        }
      },
      cancel: async (id) => {
        const execution = await executionFor(id);
        const result = await execution.cancel(id);
        if (execution === native) await options.convergeStop(id);
        return result;
      },
      loadResult: async (id) => (await executionFor(id)).loadResult(id),
      extendBudget: async (input) => {
        const execution = await executionFor(input.runId);
        return execution.extendBudget?.(input) ?? { outcome: 'unavailable' };
      },
      inspect: async (id) => {
        const run = await options.runs.getRun(id);
        const order = run ? await options.inbox.findOrderByRun(run.tenantId, id) : null;
        const binding = bindingOf(order?.authorityCeiling);
        if (
          binding &&
          (!(await this.live(binding)) || (await this.deadlineExpired(order!.hardDeadline)))
        ) {
          await native.cancel(id);
          await options.convergeStop(id);
        }
        return binding ? native.inspect(id) : options.base.inspect(id);
      }
    };
    this.authorityFence = {
      sessionHandoffRecords: (tenantId, sessionRef) =>
        options.handoffs.listByResource(tenantId, 'session', sessionRef)
    };
    this.selfAuthority = (context) => {
      const nodeId = options.peer.authorityNodeId();
      if (!nodeId) throw new PeerTrustError('peer_local_unavailable', 503);
      return storeDerivedSelf(nodeId)(context);
    };
    this.service = new RemoteDelegationService({
      inbox: options.inbox,
      execution: this.execution,
      authorityFence: this.authorityFence,
      selfAuthority: () => this.selfAuthority,
      budget: options.budget,
      now: () => new Date(options.peer.trust.sampleNowMs()),
      ...(options.retentionMs === undefined ? {} : { retentionMs: options.retentionMs })
    });
  }

  private async deadlineExpired(deadline: number | string): Promise<boolean> {
    const trust = this.options.peer.trust;
    const trustTime = await trust.trustTime();
    const at = typeof deadline === 'number' ? deadline : Date.parse(deadline);
    if (at > Date.parse(trustTime.effective)) return false;
    await trust.checkpointExpiries([new Date(at).toISOString()], trustTime);
    return true;
  }

  private async live(binding: Binding): Promise<Actor | null> {
    if (this.closed) return null;
    const actor = await this.options.actor();
    if (!actor || actor.ownerId !== binding.ownerId) return null;
    try {
      const pair = await this.options.peer.trust.ownedByOwner(actor.ownerId, binding.pairingId);
      if (pair.state !== 'paired' || pair.peerDeviceId !== binding.deviceId) return null;
      const grant = (await this.options.peer.authorization.grants(pair.id)).find(
        (g) => g.id === binding.grantId
      );
      if (
        !grant ||
        grant.action !== 'task.execute' ||
        grant.revoked ||
        grant.revision !== binding.revision ||
        (await this.deadlineExpired(grant.expiresAt)) ||
        canonicalJson(grant.execution) !== canonicalJson(binding.limits)
      )
        return null;
      return actor;
    } catch (error) {
      if (error instanceof PeerTrustError) return null;
      throw error;
    }
  }

  async materialOrder(
    run: Pick<
      import('@keeco/agent-runtime').RunRecord,
      'id' | 'tenantId' | 'idempotencyKey' | 'input'
    >
  ): Promise<string | null> {
    const order =
      (await this.options.inbox.findOrderByRun(run.tenantId, run.id)) ??
      (run.idempotencyKey.startsWith('peer:')
        ? await this.options.inbox.getOrder(run.tenantId, run.idempotencyKey)
        : null);
    if (!order || !bindingOf(order.authorityCeiling)) {
      if (
        run.input.materialProvenance ||
        run.input.materialParts?.length ||
        run.idempotencyKey.startsWith('peer:')
      )
        throw new PeerTrustError('peer_task_binding_missing');
      return null;
    }
    if (
      order.orderKey !== run.idempotencyKey ||
      (order.runId && order.runId !== run.id) ||
      !['received', 'accepted'].includes(order.state)
    )
      throw new PeerTrustError('peer_task_authority_revoked');
    // Old caches have no private producer fact: require the original accepted order/Run link.
    if (!run.input.materialProvenance && order.runId !== run.id)
      throw new PeerTrustError('peer_task_binding_missing');
    await this.assertRun(run.id, run.tenantId);
    return order.orderKey;
  }

  async requiresApproval(runId: string, tenantId: string) {
    return (
      bindingOf((await this.options.inbox.findOrderByRun(tenantId, runId))?.authorityCeiling)
        ?.limits.approvalMode === 'always_ask'
    );
  }
  /** Called by the original dispatch revalidator, including after restart. */
  async assertRun(runId: string, tenantId: string) {
    const order = await this.options.inbox.findOrderByRun(tenantId, runId);
    const binding = bindingOf(order?.authorityCeiling);
    // The submit/attach crash window is covered by reading the original run key.
    const run = order ? null : await readRunScope(this.options.runs, runId);
    const pending =
      !order && run?.idempotencyKey.startsWith('peer:')
        ? await this.options.inbox.getOrder(tenantId, run.idempotencyKey)
        : null;
    const effective = binding ?? bindingOf(pending?.authorityCeiling);
    if (!effective && run?.idempotencyKey.startsWith('peer:'))
      throw new PeerTrustError('peer_task_binding_missing');
    if (
      effective &&
      (!(await this.live(effective)) ||
        (await this.deadlineExpired((order ?? pending)!.hardDeadline)))
    )
      throw new PeerTrustError('peer_task_authority_revoked');
    const bound = order ?? pending;
    if (effective && bound) {
      const verdict = await fenceSessionAuthority(
        this.authorityFence,
        this.selfAuthority,
        tenantId,
        bound.sessionRef
      );
      if (verdict.verdict !== 'current') throw new PeerTrustError('peer_task_authority_sealed');
    }
  }

  async remote(
    deviceId: string,
    peer: PeerCertificate,
    path: string,
    body: unknown,
    token: string | null
  ): Promise<unknown> {
    try {
      return await this.handle(deviceId, peer, path, body, token);
    } catch (error) {
      if (error instanceof z.ZodError) throw new PeerTrustError('peer_request_invalid', 400);
      throw error;
    }
  }

  private async handle(
    deviceId: string,
    peer: PeerCertificate,
    path: string,
    body: unknown,
    token: string | null
  ) {
    if (this.closed) throw new PeerTrustError('peer_service_closed', 503);
    const envelope = request.parse(body);
    if (!token) throw new PeerTrustError('peer_use_credential_required', 401);
    const grant = await this.options.peer.authorization.authorize(
      deviceId,
      peer,
      token,
      deviceId,
      'task.execute'
    );
    if (grant.id !== envelope.grantId || grant.pairingId !== envelope.pairingId || !grant.execution)
      throw new PeerTrustError('peer_task_grant_mismatch');
    const actor = await this.options.actor();
    const local = (await this.options.peer.trust.key(deviceId)).device;
    if (!actor || actor.ownerId !== local.ownerId)
      throw new PeerTrustError('peer_task_owner_unavailable');
    const limits = grant.execution;
    if (path === '/v1/tasks/submit') {
      const input = submit.parse(envelope.request);
      ref.parse({ protocolVersion: input.protocolVersion, orderKey: input.identity.orderKey });
      if (delegationOrderDigest(input.payload) !== input.identity.orderDigest)
        throw new PeerTrustError('peer_task_digest_mismatch', 409);
      materialRefs.parse(input.payload.materials ?? []);
      if (
        (input.payload.materials === null
          ? null
          : delegationMaterialsDigest(input.payload.materials)) !== input.payload.materialsDigest
      )
        throw new PeerTrustError('peer_task_materials_digest_mismatch');
      const requested = ceiling.parse(input.payload.authorityCeiling);
      const continuationValue = (
        input.payload.context as { inputs?: { sealedRunContinuation?: unknown } } | null
      )?.inputs?.sealedRunContinuation;
      if (continuationValue) {
        const predecessor = readRemoteRunContinuationRef(continuationValue);
        if (
          predecessor.sourceDeviceId !== peer.deviceId ||
          predecessor.targetDeviceId !== deviceId ||
          predecessor.targetScope !== `device:${deviceId}:${grant.id}` ||
          predecessor.delegationId !== input.payload.delegationRef ||
          input.payload.taskPrompt !== remoteRunContinuationTaskPrompt(predecessor) ||
          input.payload.hardDeadline > predecessor.deadlineAt ||
          (requested.budget.maxCalls ?? Infinity) > predecessor.maxCalls ||
          requested.capabilities.some((c) => !predecessor.capabilities.includes(c))
        )
          throw new PeerTrustError('run_continuation_boundary_mismatch');
      }

      if (
        requested.capabilities.some(
          (c) => onwardDelegation.has(c) || !(limits.capabilities ?? []).includes(c)
        )
      )
        throw new PeerTrustError('peer_task_capability_denied');
      const key = keyOf(peer.deviceId, input.identity.orderKey);
      const existing = await this.options.inbox.getOrder(actor.tenantId, key);
      const previous = bindingOf(existing?.authorityCeiling);
      if (
        previous &&
        (previous.grantId !== grant.id ||
          previous.revision !== grant.revision ||
          previous.sourceDigest !== input.identity.orderDigest)
      )
        throw new PeerTrustError('peer_task_order_conflict', 409);
      const trust = this.options.peer.trust;
      const sampled = await trust.time();
      const time = Date.parse(sampled);
      if (Date.parse(grant.expiresAt) <= time) {
        await trust.checkpointExpiries?.([grant.expiresAt], sampled);
        throw new PeerTrustError('peer_task_authority_revoked');
      }
      if (
        !existing &&
        (input.payload.hardDeadline > time + limits.runDeadlineMs ||
          input.payload.hardDeadline > Date.parse(grant.expiresAt))
      )
        throw new PeerTrustError('peer_task_deadline_exceeds_grant', 403);
      const binding: Binding = previous ?? {
        pairingId: grant.pairingId,
        grantId: grant.id,
        revision: grant.revision,
        deviceId: peer.deviceId,
        ownerId: actor.ownerId,
        sourceDigest: input.identity.orderDigest,
        sourceCeiling: input.payload.authorityCeiling,
        sourceBudget: input.payload.budgetReference,
        limits
      };
      const budgetReference = delegationReservationId(actor.tenantId, key);
      const payload: DelegationOrderPayload = {
        ...input.payload,
        authorityCeiling: { peerDelegation: binding },
        budgetReference
      };
      // Reservation is authorized by the target's finite grant, never by a sender's
      // claimed account or source-side budget. Existing terminal orders never reserve again.
      const barred = await this.options.inbox.hasCancellation?.(actor.tenantId, key);
      const authority =
        !existing && !barred
          ? await fenceSessionAuthority(
              this.authorityFence,
              this.selfAuthority,
              actor.tenantId,
              input.payload.sessionRef
            )
          : null;
      const intakeTrustTime = await trust.trustTime();
      const intakeNowMs = Date.parse(intakeTrustTime.effective);
      if (input.payload.hardDeadline <= intakeNowMs)
        await trust.checkpointExpiries(
          [new Date(input.payload.hardDeadline).toISOString()],
          intakeTrustTime
        );
      let reserved = false;
      if (
        !existing &&
        !barred &&
        authority?.verdict === 'current' &&
        input.payload.hardDeadline > intakeNowMs
      ) {
        if (
          !(await this.options.budget.reserve({
            id: budgetReference,
            tenantId: actor.tenantId,
            bucket: `peer-task:${grant.id}`,
            amount: limits.budgetCents,
            limit: limits.budgetCents,
            windowMs: 86400000,
            requestId: key
          }))
        )
          throw new PeerTrustError('peer_task_budget_unavailable', 409);
        reserved = true;
      }
      const result = await this.service.receiveOrder(
        actor.tenantId,
        {
          ...input.identity,
          orderKey: key,
          initiatorScope: `device:${peer.deviceId}`,
          orderDigest: delegationOrderDigest(payload)
        },
        payload
      );
      if (
        reserved &&
        'receipt' in result &&
        result.receipt.runId === null &&
        ['rejected', 'cancel_barred'].includes(result.receipt.state)
      ) {
        const detached = await this.options.runs.getRunByIdempotency(
          { tenantId: actor.tenantId, workspaceId: this.options.workspaceId },
          key
        );
        if (!detached) await this.options.budget.settle(budgetReference, 0);
      }
      const receivedAt = await trust.trustTime();
      if (
        input.payload.hardDeadline <= Date.parse(receivedAt.effective) ||
        (result.kind === 'rejected' && result.receipt.rejectReason === 'hard_deadline_passed')
      )
        await trust.checkpointExpiries(
          [new Date(input.payload.hardDeadline).toISOString()],
          receivedAt
        );
      return 'receipt' in result
        ? { ...result, receipt: wireReceipt(result.receipt, input.identity.orderKey) }
        : result;
    }
    const input =
      path === '/v1/tasks/renew'
        ? renewal.parse(envelope.request)
        : path === '/v1/tasks/events'
          ? eventsRequest.parse(envelope.request)
          : path === '/v1/tasks/respond'
            ? respondRequest.parse(envelope.request)
            : ref.parse(envelope.request);
    const key = keyOf(peer.deviceId, input.orderKey);
    const order = await this.options.inbox.getOrder(actor.tenantId, key);
    const binding = bindingOf(order?.authorityCeiling);
    if (binding && (binding.grantId !== grant.id || binding.revision !== grant.revision))
      throw new PeerTrustError('peer_task_grant_mismatch');
    switch (path) {
      case '/v1/tasks/events': {
        if (!order?.runId || !binding)
          return {
            events: [],
            cursor: 0,
            head: 0,
            snapshotRequired: false,
            approvals: [],
            waiting: order?.state ?? 'unknown',
            waitingReason: order?.state === 'received' ? (order.preparationWaiting ?? null) : null
          };
        const query = eventsRequest.parse(envelope.request);
        const until = Date.now() + query.waitMs;
        let page;
        do {
          if (!(await this.live(binding))) throw new PeerTrustError('peer_task_authority_revoked');
          page = await this.options.runs.listEvents(order.runId, query.after, query.limit);
          if (page.events.length || page.snapshotRequired || Date.now() >= until) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        } while (Date.now() <= until);
        const approvals = (await this.options.approvals?.listApprovals(order.runId)) ?? [];
        const legacy = await this.options.runs.listCalls(order.runId);
        const trust = this.options.peer.trust;
        const sampled = await trust.time();
        const approvalNow = Date.parse(sampled);
        const orderLive = order.hardDeadline > approvalNow;
        const expired = orderLive ? [] : [new Date(order.hardDeadline).toISOString()];
        const pending = [
          ...approvals
            .filter((a) => {
              if (a.status !== 'pending') return false;
              if (a.expiresAt && Date.parse(a.expiresAt) <= approvalNow) {
                expired.push(a.expiresAt);
                return false;
              }
              return orderLive;
            })
            .map((a) => ({
              callId: a.callId,
              toolName: a.toolName,
              requestDigest: a.argumentsDigest,
              argumentsJson: a.argumentsJson,
              expiresAt: new Date(
                Math.min(order.hardDeadline, a.expiresAt ? Date.parse(a.expiresAt) : Infinity)
              ).toISOString()
            })),
          ...legacy
            .filter((c) => c.approval?.status === 'pending' && orderLive)
            .map((c) => ({
              callId: c.id,
              toolName: c.capabilityId,
              requestDigest: c.approval!.requestDigest,
              argumentsJson: JSON.stringify(c.input),
              expiresAt: new Date(order.hardDeadline).toISOString()
            }))
        ];
        if (expired.length) await trust.checkpointExpiries?.(expired, sampled);
        const result = {
          ...page,
          events: page.events.map((e) => ({
            eventSeq: e.eventSeq,
            eventId: e.eventId,
            type: e.type,
            occurredAt: e.occurredAt
          })),
          approvals: pending,
          receipt: wireReceipt(
            (await this.service.readReceipt(actor.tenantId, key))!,
            input.orderKey
          )
        };
        if (Buffer.byteLength(JSON.stringify(result)) > 65536)
          throw new PeerTrustError('peer_task_result_too_large', 413);
        return result;
      }
      case '/v1/tasks/respond': {
        if (!binding || !order?.runId || !limits.respond || !(await this.live(binding)))
          throw new PeerTrustError('peer_task_response_denied');
        const run = await this.options.runs.getRun(order.runId);
        if (!run) throw new PeerTrustError('peer_task_response_stale');
        const response = respondRequest.parse(envelope.request);
        const bridged = (await this.options.approvals?.listApprovals(run.id))?.find(
          (a) => a.callId === response.callId
        );
        const legacy = bridged
          ? null
          : (await this.options.runs.listCalls(run.id)).find((c) => c.id === response.callId)
              ?.approval;
        if (
          (bridged?.argumentsDigest === response.requestDigest &&
            bridged.status === response.decision) ||
          (legacy?.requestDigest === response.requestDigest && legacy.status === response.decision)
        )
          return { outcome: 'duplicate' };
        await this.assertRun(order.runId, actor.tenantId);
        if (!['running', 'pending'].includes(run.status) || run.barrier.active)
          throw new PeerTrustError('peer_task_response_stale');
        let result;
        if (bridged) {
          result = await this.options.approvals!.decideApproval({
            ...response,
            runId: run.id,
            decidedBy: `peer:${peer.deviceId}:grant:${grant.id}`,
            now: new Date()
          });
        } else {
          if (!run.input.principal) throw new PeerTrustError('peer_task_response_denied');
          result = await this.options.runs.decideApproval({
            ...response,
            runId: run.id,
            principal: run.input.principal,
            now: new Date()
          });
        }
        if (result?.outcome === 'decided')
          await this.options.runs.appendEvent(
            run.id,
            {
              type: 'delegation.approval.responded',
              payload: {
                sourceDeviceId: peer.deviceId,
                grantId: grant.id,
                callId: response.callId,
                requestDigest: response.requestDigest,
                decision: response.decision
              }
            },
            new Date()
          );
        this.options.kick(run.id);
        return result;
      }
      case '/v1/tasks/cancel': {
        const result = await this.service.receiveCancel(actor.tenantId, key, true);
        return 'receipt' in result && result.receipt
          ? { ...result, receipt: wireReceipt(result.receipt, input.orderKey) }
          : result;
      }
      case '/v1/tasks/receipt': {
        await this.service.converge(actor.tenantId, 50);
        const receipt = await this.service.readReceipt(actor.tenantId, key);
        return receipt ? wireReceipt(receipt, input.orderKey) : null;
      }
      case '/v1/tasks/result': {
        await this.service.converge(actor.tenantId, 50);
        const value = await this.service.readResult(actor.tenantId, key);
        const result = value === null ? { status: 'unavailable' } : { status: 'loaded', value };
        if (Buffer.byteLength(JSON.stringify(result)) > 65536)
          throw new PeerTrustError('peer_task_result_too_large', 413);
        return result;
      }
      case '/v1/tasks/renew': {
        const renew = renewal.parse(envelope.request);
        if (
          !order ||
          renew.extendedDeadline > order.receivedAt + limits.runDeadlineMs ||
          renew.extendedDeadline > Date.parse(grant.expiresAt)
        )
          throw new PeerTrustError('peer_task_deadline_exceeds_grant');
        const trust = this.options.peer.trust;
        await trust.trustTime();
        const result = await this.service.renew(actor.tenantId, key, renew);
        if (
          result.outcome === 'rejected' &&
          result.reason === 'expired' &&
          result.receipt?.hardDeadline != null
        )
          await trust.checkpointExpiries(
            [new Date(result.receipt.hardDeadline).toISOString()],
            await trust.trustTime()
          );
        return {
          ...result,
          receipt: result.receipt ? wireReceipt(result.receipt, input.orderKey) : null
        };
      }
      default:
        throw new PeerTrustError('peer_operation_unavailable', 404);
    }
  }

  async targets(ownerId: string) {
    if (this.closed) return [];
    const items = [];
    for (const pair of await this.options.peer.trust.pairsForOwner(ownerId)) {
      if (pair.state !== 'paired') continue;
      try {
        let hello = PeerHelloSchema.parse(
          await this.options.peer.call(pair, '/v1/hello', {
            version: 1,
            capabilities: ['task.execute']
          })
        );
        try {
          hello = PeerHelloSchema.parse(
            await this.options.peer.call(pair, '/v1/hello', {
              version: 1,
              capabilities: [
                'task.execute',
                'task.events',
                'task.respond',
                'task.materials',
                'task.continuation'
              ]
            })
          );
        } catch (error) {
          if (!(error instanceof PeerTrustError) || ![400, 404].includes(error.statusCode))
            throw error;
        }
        if (hello.deviceId !== pair.peerDeviceId || !hello.capabilities.includes('task.execute'))
          continue;
        const grants = z.array(PeerGrantViewSchema).parse(
          await this.options.peer.call(pair, '/v1/grants', {
            version: 1,
            pairingId: pair.id,
            action: 'task.execute'
          })
        );
        for (const grant of grants)
          if (
            !grant.revoked &&
            grant.execution &&
            grant.resourceId === pair.peerDeviceId &&
            grant.pairingId === pair.id
          )
            items.push({
              target: `device:${pair.peerDeviceId}:${grant.id}`,
              label: pair.label,
              execution: grant.execution,
              expiresAt: grant.expiresAt,
              tools: grant.execution.capabilities ?? [],
              capabilities: hello.capabilities.filter((c) => c.startsWith('task.')),
              materials: (await this.options.peer.authorization.grants(pair.id))
                .filter((g) => g.action === 'project.files.read' && !g.revoked)
                .map((g) => ({ grantId: g.id, scope: g.scope, expiresAt: g.expiresAt }))
            });
      } catch (error) {
        items.push({
          target: `device:${pair.peerDeviceId}`,
          label: pair.label,
          available: false,
          reason: error instanceof PeerTrustError ? error.code : 'peer_unreachable'
        });
      }
    }
    return items;
  }

  private senders = new Map<
    string,
    (tenant: string, action: string, value: unknown) => Promise<unknown>
  >();
  async source(tenantId: string, target: string, action: 'events' | 'respond', value: unknown) {
    this.resolver(() => {
      throw new PeerTrustError('peer_task_target_unavailable');
    })(target);
    const send = this.senders.get(target);
    if (!send) throw new PeerTrustError('peer_task_target_unavailable');
    return send(tenantId, action, value);
  }
  async prepareSource(
    run: import('@keeco/agent-runtime').RunRecord,
    target: string,
    key: string,
    input: unknown
  ) {
    const actor = await this.options.actor();
    const files = this.options.files?.();
    if (
      !actor ||
      actor.tenantId !== run.tenantId ||
      actor.userId !== run.input.principal?.subject.id ||
      !files
    )
      throw new PeerTrustError('peer_resource_denied');
    const pair = (await this.options.peer.trust.pairsForOwner(actor.ownerId)).find(
      (p) => target.startsWith(`device:${p.peerDeviceId}:`) && p.state === 'paired'
    );
    if (!pair) throw new PeerTrustError('peer_not_authorized');
    const prepared = [];
    for (const [index, item] of materialRequests.parse(input).entries()) {
      prepared.push(
        await files.prepareDelegation(
          {
            actor,
            sessionId: run.input.sessionContext!.sessionId,
            requestKey: `${key}:material:${index}`,
            signal: AbortSignal.timeout(4000),
            assert: async () => {
              const live = await this.options.runs.getRun(run.id);
              if (
                !live ||
                live.status !== 'running' ||
                live.barrier.active ||
                (live.input.sessionContext &&
                  !(await this.options.runs.revalidateSessionRun?.(live.id))?.ok)
              )
                throw new PeerTrustError('peer_task_source_unavailable');
            }
          },
          pair.id,
          item.grantId,
          item.path
        )
      );
    }
    return prepared;
  }

  resolver(fallback: TargetTransportResolver): TargetTransportResolver {
    return (target) => {
      const match = /^device:([a-f0-9-]{36}):([a-f0-9-]{36})$/.exec(target);
      if (!match) return fallback(target);
      const send = async (tenantId: string, action: string, value: unknown): Promise<unknown> => {
        const actor = await this.options.actor();
        if (this.closed || !actor || actor.tenantId !== tenantId)
          throw new DelegationTransportError(403, 'permission_denied', 'Local account unavailable');
        const pair = (await this.options.peer.trust.pairsForOwner(actor.ownerId)).find(
          (p) => p.peerDeviceId === match[1] && p.state === 'paired'
        );
        if (!pair)
          throw new DelegationTransportError(403, 'permission_denied', 'Peer pairing unavailable');
        try {
          let credential = this.credentials.get(target);
          if (!credential || Date.parse(credential.expiresAt) <= Date.now() + 1000) {
            credential = PeerCredentialSchema.parse(
              await this.options.peer.call(pair, '/v1/credentials', {
                version: 1,
                pairingId: pair.id,
                grantId: match[2]
              })
            );
            if (
              credential.action !== 'task.execute' ||
              credential.resourceId !== pair.peerDeviceId ||
              credential.grantId !== match[2]
            )
              throw new PeerTrustError('peer_response_invalid', 502);
            if (this.credentials.size >= 200) this.credentials.clear();
            this.credentials.set(target, credential);
          }
          if (action === 'submit') {
            const predecessorValue = (
              value as { payload?: { context?: { inputs?: { sealedRunContinuation?: unknown } } } }
            )?.payload?.context?.inputs?.sealedRunContinuation;
            if (predecessorValue) {
              const predecessor = readRemoteRunContinuationRef(predecessorValue);
              const checkpoint = await this.options.runs.getCheckpoint(predecessor.checkpointId);
              const grant = (await this.options.peer.authorization.grants(pair.id)).find(
                (g) => g.id === predecessor.sourceGrantId
              );
              if (
                !checkpoint ||
                JSON.stringify(
                  remoteRunContinuationReference(readRemoteRunContinuation(checkpoint.state))
                ) !== JSON.stringify(predecessor) ||
                !grant ||
                grant.revoked ||
                grant.action !== 'resource.sync' ||
                !grant.sync?.includeContent ||
                grant.sync.resourceKind !== 'session' ||
                !grant.sync.resourceIds.includes(predecessor.sourceSessionId)
              )
                throw new PeerTrustError('run_continuation_history_not_authorized');
              if (await this.deadlineExpired(grant.expiresAt))
                throw new PeerTrustError('run_continuation_history_not_authorized');
            }
          }
          return await this.options.peer.call(
            pair,
            `/v1/tasks/${action}`,
            { pairingId: pair.id, grantId: match[2], request: value },
            credential.token
          );
        } catch (error) {
          if (error instanceof PeerTrustError) {
            if (error.statusCode === 503) return 'unreachable';
            this.credentials.delete(target);
            throw new DelegationTransportError(error.statusCode, 'permission_denied', error.code);
          }
          throw error;
        }
      };
      if (this.senders.size >= 200) this.senders.clear();
      this.senders.set(target, send);
      const transport: DelegationTransportPort = {
        receiveOrder: async (tenant, identity, payload) => {
          const result = await send(tenant, 'submit', { protocolVersion: 1, identity, payload });
          return result === 'unreachable'
            ? { kind: 'unreachable' }
            : (delegationReceiveOrderResponseSchema.parse(result) as RemoteOrderResult);
        },
        receiveCancel: async (tenant, orderKey) => {
          const result = await send(tenant, 'cancel', { protocolVersion: 1, orderKey });
          return result === 'unreachable'
            ? { outcome: 'unreachable' }
            : (delegationCancelOutcomeSchema.parse(result) as ReceiveCancelOutcome);
        },
        readReceipt: async (tenant, orderKey) => {
          const result = await send(tenant, 'receipt', { protocolVersion: 1, orderKey });
          return result === 'unreachable' || result === null
            ? result
            : (delegationInboxReceiptSchema.parse(result) as DelegationInboxReceipt);
        },
        readResult: async (tenant, orderKey) => {
          const result = await send(tenant, 'result', { protocolVersion: 1, orderKey });
          return result === 'unreachable'
            ? result
            : delegationReadResultResponseSchema.parse(result);
        },
        renewOrder: async (tenant, orderKey, renewal) => {
          const result = await send(tenant, 'renew', { protocolVersion: 1, orderKey, ...renewal });
          return result === 'unreachable'
            ? { outcome: 'unreachable' }
            : (delegationRenewOutcomeSchema.parse(result) as RenewOrderOutcome);
        }
      };
      return transport;
    };
  }

  plugin(): Plugin.Object {
    return {
      name: 'keeco-peer-delegation',
      inject: ['peerConnections'],
      apply: (ctx) => {
        this.closed = false;
        const detach = ctx.peerConnections.service.attachTasks(this);
        ctx.effect(() => () => {
          this.closed = true;
          this.credentials.clear();
          this.senders.clear();
          detach();
        });
      }
    };
  }
}
