import {
  assetLocalization,
  deviceModelConversationSchema,
  DEVICE_MODEL_CONVERSATION_BYTES,
  enterpriseCapabilityKinds,
  type AccountResourceCatalog,
  type AccountResourceCatalogEntry
} from '@keeco/contracts';
import {
  starmapTenantScope,
  type AgentGroupStore
} from '@keeco/plugins/composition/libraries/agent-groups';
import { registerAsrStreamRouteAt, type AsrActor } from './asr.js';
import type { SpeechModelResources } from './speech-models.js';
import type { AsrService } from '@keeco/asr';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { DEVICE_MODEL_STREAM_TYPE, deviceModelErrorCode } from './device-model-stream.js';
import { MonthlyBudgetService } from '@keeco/usage';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import {
  readResourceIdentity,
  enterpriseResourceKey,
  allowedEnterpriseResources,
  type DeviceAuthorizationPort,
  type DeviceResourceAuthentication,
  type ResourceIdentityMember
} from '@keeco/identity';
import type {
  ModelCatalogService,
  ModelCatalogStore,
  createAdHocModelCall
} from '@keeco/model-gateway';
import type {
  AgentAuthoringService,
  AgentLifecycleService,
  AgentSpec
} from '@keeco/agent-platform';
import {
  approvalDigest,
  toolUserArguments,
  type RunStore,
  type ModelStreamDelta,
  type AgentRunService
} from '@keeco/agent-runtime';
import type { RunRoutesOptions } from './runs.js';
import {
  enterpriseGroupMembers,
  visibleEnterpriseGroups,
  isSharedAgentTenant,
  listEnterpriseMemberAgents,
  mayUseMemberAgentRelease,
  memberResourceSource
} from './enterprise-member-agents.js';
import type { DeviceCapabilityMetadata } from './device-enterprise-capabilities.js';
import {
  launchAgentRuntimeSession,
  type AgentRuntimeSessionStore,
  type AgentRuntimeTrigger
} from './agent-runtime-sessions.js';

export const DEVICE_RESOURCE_PATHS = [
  '/api/v1/device-resources/todos',
  '/api/v1/device-resources/catalog',
  '/api/v1/device-resources/summary',
  '/api/v1/device-resources/model',
  '/api/v1/device-resources/conversation',
  '/api/v1/device-resources/agent',
  '/api/v1/device-resources/result',
  '/api/v1/device-resources/cancel',
  '/api/v1/device-resources/approval'
] as const;
const MODEL_STREAM_HEARTBEAT_MS = 10_000;
const reference = z.string().min(1).max(200);
const deviceCapabilityKinds = enterpriseCapabilityKinds.filter((kind) => kind !== 'agents');
const resourceInput = z.strictObject({ tenantId: reference, resourceId: reference });
const modelInput = resourceInput.extend({
  messages: z
    .array(
      z.strictObject({ role: z.enum(['user', 'assistant']), text: z.string().min(1).max(12000) })
    )
    .min(1)
    .max(20)
});
const conversationInput = deviceModelConversationSchema;
const agentInput = resourceInput.extend({ prompt: z.string().min(1).max(12000) });
class ResourceError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}
export interface DeviceResourceOptions {
  pool: Pool;
  speech?: { models: SpeechModelResources; service: AsrService };
  devices: DeviceAuthorizationPort;
  models: ModelCatalogService;
  catalog: ModelCatalogStore;
  modelCall: ReturnType<typeof createAdHocModelCall>;
  agents: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  agentGroups?: Pick<AgentGroupStore, 'list'>;
  sessions: AgentRuntimeSessionStore;
  trigger: AgentRuntimeTrigger;
  ledger: RunStore;
  runs: Pick<AgentRunService, 'cancel'>;
  bridgedApprovals?: RunRoutesOptions['bridgedApprovals'];
  cancelBridgedRun?: RunRoutesOptions['cancelBridgedRun'];
  kickExecution?: () => void;
  checkGraph?: (spec: AgentSpec) => void;
  enterpriseCapabilities?: Partial<
    Record<
      (typeof deviceCapabilityKinds)[number],
      (actor: { tenantId: string; userId: string }) => Promise<DeviceCapabilityMetadata[] | null>
    >
  >;
  canViewUsage?(actor: { tenantId: string; userId: string }): Promise<boolean>;
  canUse(actor: { tenantId: string; userId: string }): Promise<boolean>;
}

/** Narrow use-only protocol. No cookie exchange, arbitrary proxy, configuration
 * writes or credential export. Resource owners remain the billing authority. */
export function registerDeviceResources(app: FastifyInstance, deps: DeviceResourceOptions) {
  const authenticate = async (request: FastifyRequest) => {
    const deviceKey = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')?.[1];
    const device = deviceKey ? await deps.devices.resolveDevicePrincipal({ deviceKey }) : null;
    if (!device)
      throw new ResourceError(401, 'device_access_revoked', '设备授权已失效，请在 Web 重新授权。');
    const proof: DeviceResourceAuthentication = {
      kind: 'device-resource',
      accountId: device.accountId,
      deviceId: device.deviceId,
      generation: device.generation
    };
    const identity = await readResourceIdentity(deps.pool, { account: proof });
    if (!identity) throw new ResourceError(401, 'device_access_revoked', '设备授权已失效。');
    const owner = identity.members.find((member) => member.id === device.ownerUserId);
    if (!owner)
      throw new ResourceError(403, 'account_resource_unavailable', '账号使用身份暂不可用。');
    return {
      proof,
      members: identity.members,
      actor: {
        tenantId: owner.tenant_id,
        userId: owner.id,
        admin: false,
        accountAuthentication: proof
      }
    };
  };
  const memberActor = (member: ResourceIdentityMember) => ({
    tenantId: member.tenant_id,
    userId: member.id
  });
  const resourceContext = async (request: FastifyRequest) => {
    const auth = await authenticate(request);
    const usable = new Set(
      (
        await Promise.all(
          auth.members.map(async (member) =>
            (await deps.canUse(memberActor(member))) ? member.tenant_id : null
          )
        )
      ).filter((id) => id !== null)
    );
    return { auth, usable };
  };
  const listModels = async (
    auth: Awaited<ReturnType<typeof authenticate>>,
    usable: ReadonlySet<string>
  ) => {
    const models = [];
    const visible = await deps.models.listModelsForUser(auth.actor, 'execution');
    const preferred = await deps.models.defaultPreferenceView(auth.actor);
    for (const member of auth.members) {
      if (!usable.has(member.tenant_id)) continue;
      const source = memberResourceSource(member);
      for (const model of visible) {
        const row = await deps.catalog.getModel(member.tenant_id, model.id);
        if (!row) continue;
        models.push({
          id: model.id,
          ...assetLocalization(row),
          name: assetLocalization(row).name ?? model.modelId,
          providerId: model.providerId,
          providerName:
            (await deps.catalog.getProvider(member.tenant_id, model.providerId))?.name ?? null,
          modelId: model.modelId,
          upstreamModelId: model.upstreamModelId,
          preferred:
            preferred.available &&
            [model.id, model.modelId].includes(preferred.effectiveModelId ?? ''),
          contextLength: model.contextLength,
          maxOutputTokens: model.maxOutputTokens,
          inferenceBudgetProtocol: 'single-inference-v1',
          reasoningReplayProtocol: 'assistant-reasoning-v1',
          displayReasoningSummary: true,
          outputContinuationProtocol: 'durable-output-v1',
          modelTypes: model.modelTypes,
          modelFeatures: model.modelFeatures,
          providerCapabilities: model.providerCapabilities,
          protocolCapabilities: model.protocolCapabilities,
          source,
          pricing: model.pricing,
          ownerUserId: model.ownerUserId
        });
      }
    }
    return models;
  };
  const modelCatalog = async (request: FastifyRequest) => {
    const { auth, usable } = await resourceContext(request);
    return { auth, models: await listModels(auth, usable) };
  };
  const readEnterpriseCapabilities = async (
    accountId: string,
    members: ResourceIdentityMember[],
    usable: ReadonlySet<string>
  ) => {
    const denied = members
      .filter((member) => !usable.has(member.tenant_id))
      .map((member) => member.tenant_id);
    const enterpriseCatalog: NonNullable<AccountResourceCatalog['enterpriseCatalog']> = {
      agents: { denied }
    };
    const resources: Partial<
      Record<(typeof deviceCapabilityKinds)[number], AccountResourceCatalogEntry[]>
    > = {};
    await Promise.all(
      deviceCapabilityKinds.map(async (kind) => {
        const read = deps.enterpriseCapabilities?.[kind];
        if (!read) return;
        const outcomes = await Promise.allSettled(
          members.map(async (member) => {
            if (!usable.has(member.tenant_id)) return null;
            const items = await read(memberActor(member));
            if (!items?.length) return items;
            const resourceKinds = {
              skills: 'Skill',
              plugins: 'Plugin',
              workflows: 'Workflow',
              mcp: 'Mcp',
              directories: 'Plugin'
            } as const;
            const refs = items.map(({ id }) => ({
              kind: resourceKinds[kind],
              id: kind === 'directories' ? 'directory' : id
            }));
            const allowed = await allowedEnterpriseResources(
              deps.pool,
              accountId,
              member.tenant_id,
              refs
            );
            return items.filter((_, index) => allowed.has(enterpriseResourceKey(refs[index]!)));
          })
        );
        const state = { denied: [] as string[], unavailable: [] as string[] };
        const entries: AccountResourceCatalogEntry[] = [];
        outcomes.forEach((outcome, index) => {
          const source = memberResourceSource(members[index]!);
          if (outcome.status === 'rejected') state.unavailable.push(source.id);
          else if (!outcome.value) state.denied.push(source.id);
          else entries.push(...outcome.value.map((item) => ({ ...item, source })));
        });
        enterpriseCatalog[kind] = state;
        resources[kind] = entries;
      })
    );
    return { ...resources, enterpriseCatalog };
  };
  const receipt = async (accountId: string, requestId: string) =>
    (
      await deps.pool.query(
        `SELECT request_id AS "requestId",funding_kind AS "fundingKind",funding_owner_id AS "fundingOwnerId",
       billing_mode AS "billingMode",cost_decimal::text AS "costDecimal",currency,total_tokens AS "totalTokens"
     FROM usage_events WHERE account_id=$1 AND logical_request_id=$2 ORDER BY attempt_index`,
        [accountId, requestId]
      )
    ).rows;
  const handlers = {
    summary: async (request: FastifyRequest) => {
      const auth = await authenticate(request);
      const budgets = new MonthlyBudgetService(deps.pool);
      const enterprises = [];
      for (const member of auth.members) {
        if (member.kind !== 'organization') continue;
        const actor = { tenantId: member.tenant_id, userId: member.id };
        const source = { tenantId: member.tenant_id, tenantName: member.name, kind: member.kind };
        if (!(await deps.canUse(actor)) || !(await deps.canViewUsage?.(actor))) {
          enterprises.push({ ...source, status: 'unavailable' });
          continue;
        }
        const quota = (await budgets.isManaged(member.tenant_id))
          ? await budgets.userView(member.tenant_id, member.id)
          : null;
        // Only this account's enterprise-funded usage. Never expose the whole
        // enterprise ledger through a use-only device credential.
        const usage = (
          await deps.pool.query(
            `SELECT currency, SUM(total_tokens)::text AS tokens,
             CASE WHEN COUNT(cost_decimal)=COUNT(*) THEN SUM(cost_decimal)::text ELSE NULL END AS cost, COUNT(*)::text AS calls
           FROM usage_events WHERE account_id=$1 AND funding_kind='enterprise'
             AND funding_owner_id=$2 AND status='succeeded'
             AND created_at >= (date_trunc('month', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')
           GROUP BY currency ORDER BY currency`,
            [auth.proof.accountId, member.tenant_id]
          )
        ).rows;
        enterprises.push({
          ...source,
          status: quota ? 'available' : 'not_configured',
          ...(quota ? { quota } : {}),
          usage
        });
      }
      // A revoke while reading billing data must not return a stale privileged view.
      const current = await authenticate(request);
      return {
        enterprises: enterprises.filter((item) =>
          current.members.some(
            (member) => member.tenant_id === item.tenantId && member.kind === 'organization'
          )
        )
      };
    },
    catalog: async (request: FastifyRequest) => {
      const { auth, usable } = await resourceContext(request);
      const recipients = auth.members.filter((member) => usable.has(member.tenant_id));
      const [models, agentsByMember] = await Promise.all([
        listModels(auth, usable),
        Promise.all(recipients.map((member) => listEnterpriseMemberAgents(deps, member)))
      ]);
      const speechModels = [];
      for (const model of (await deps.speech?.models.list(auth.actor)) ?? []) {
        for (const member of auth.members) {
          const row = await deps.catalog.getModel(member.tenant_id, model.modelId);
          if (!row || !usable.has(member.tenant_id)) continue;
          speechModels.push({
            id: row.id,
            name: model.name,
            i18n: model.i18n,
            modelId: row.modelId,
            upstreamModelId: row.upstreamModelId,
            providerId: row.providerId,
            providerName: model.source,
            source: { id: member.tenant_id, name: member.name, kind: member.kind }
          });
        }
      }

      const includeCapabilities =
        (request.body as { includeEnterpriseCapabilities?: unknown } | null)
          ?.includeEnterpriseCapabilities === true;
      if (!includeCapabilities)
        return {
          accountId: auth.proof.accountId,
          models,
          agents: agentsByMember.flat(),
          speechModels
        };

      const { enterpriseCatalog, ...capabilities } = await readEnterpriseCapabilities(
        auth.proof.accountId,
        auth.members.filter(isSharedAgentTenant),
        usable
      );
      const groupStore = deps.agentGroups;
      const visibleGroups: AccountResourceCatalog['agentGroups'] = groupStore ? [] : undefined;
      if (groupStore && visibleGroups) {
        const tenants = auth.members.filter(isSharedAgentTenant);
        const state = {
          denied: tenants
            .filter((member) => !usable.has(member.tenant_id))
            .map((member) => member.tenant_id),
          unavailable: [] as string[]
        };
        enterpriseCatalog.agentGroups = state;
        const stored = await Promise.allSettled(
          recipients.map((member, index) =>
            isSharedAgentTenant(member)
              ? groupStore.list(
                  starmapTenantScope(member.tenant_id),
                  enterpriseGroupMembers(agentsByMember[index]!)
                )
              : []
          )
        );
        const checked = await Promise.all(
          stored.map(async (result, index) => {
            const member = recipients[index]!;
            if (result.status === 'rejected') {
              state.unavailable.push(member.tenant_id);
              return [];
            }
            if (!result.value.some((group) => group.members.length)) return [];
            // Release access can change while another resource directory is being read.
            const current = await listEnterpriseMemberAgents(deps, member);
            agentsByMember[index] = current;
            return visibleEnterpriseGroups(result.value, current).map((group) => ({
              ...group,
              source: memberResourceSource(member)
            }));
          })
        );
        visibleGroups.push(...checked.flat());
      }
      const withdrawn = new Set(
        (
          await Promise.all(
            auth.members
              .filter((member) => usable.has(member.tenant_id))
              .map(async (member) =>
                (await deps.canUse(memberActor(member))) ? null : member.tenant_id
              )
          )
        ).filter((id) => id !== null)
      );
      const current = await authenticate(request);
      if (
        current.proof.accountId !== auth.proof.accountId ||
        current.proof.deviceId !== auth.proof.deviceId ||
        current.proof.generation !== auth.proof.generation
      )
        throw new ResourceError(401, 'device_access_revoked', '设备授权已失效。');
      const currentMembers = new Set(
        current.members
          .filter((member) =>
            auth.members.some(
              (previous) => previous.id === member.id && previous.tenant_id === member.tenant_id
            )
          )
          .map((member) => member.tenant_id)
      );
      const visible = <T extends { source: AccountResourceCatalogEntry['source'] }>(rows: T[]) =>
        rows.filter((row) => currentMembers.has(row.source.id) && !withdrawn.has(row.source.id));
      for (const kind of deviceCapabilityKinds) {
        const entries = capabilities[kind];
        if (entries) capabilities[kind] = visible(entries);
      }
      for (const state of Object.values(enterpriseCatalog)) {
        state.denied = [...new Set([...(state.denied ?? []), ...withdrawn])].filter((id) =>
          currentMembers.has(id)
        );
        if (state.unavailable)
          state.unavailable = state.unavailable.filter(
            (id) => currentMembers.has(id) && !withdrawn.has(id)
          );
      }
      return {
        accountId: auth.proof.accountId,
        models: visible(models),
        agents: visible(agentsByMember.flat()),
        ...(visibleGroups ? { agentGroups: visible(visibleGroups) } : {}),
        speechModels: visible(speechModels),
        ...capabilities,
        enterpriseCatalog
      };
    },
    model: async (request: FastifyRequest) => {
      const body = modelInput.parse(request.body);
      const { auth, models } = await modelCatalog(request);
      const model = models.find(
        (item) => item.id === body.resourceId && item.source.id === body.tenantId
      );
      if (!model)
        throw new ResourceError(403, 'resource_not_authorized', '此模型已不可用或未获授权。');
      const requestId = newEntityId();
      const response = await deps.modelCall({
        ...auth.actor,
        modelCatalogId: model.id,
        modelIdentifier: model.modelId,
        generate: {
          transcript: body.messages.map((message) => ({
            role: message.role,
            content: [{ type: 'text', text: message.text }]
          })),
          tools: [],
          stream: false,
          auditRequestId: requestId,
          beforeDispatch: async () => {
            const current = await authenticate(request);
            if (
              current.proof.deviceId !== auth.proof.deviceId ||
              current.proof.generation !== auth.proof.generation
            )
              throw new ResourceError(401, 'device_access_revoked', '设备授权已失效。');
            const member = current.members.find((item) => item.tenant_id === body.tenantId);
            if (!member || !(await deps.canUse({ tenantId: member.tenant_id, userId: member.id })))
              throw new ResourceError(403, 'resource_not_authorized', '此模型已不可用或未获授权。');
          }
        }
      });
      return {
        requestId,
        text: response.content ?? '',
        usage: response.usage,
        receipts: await receipt(auth.proof.accountId, requestId)
      };
    },
    conversation: async (request: FastifyRequest, reply: FastifyReply) => {
      const body = conversationInput.parse(request.body);
      const { auth, models } = await modelCatalog(request);
      const model = models.find(
        (item) => item.id === body.resourceId && item.source.id === body.tenantId
      );
      if (!model)
        throw new ResourceError(403, 'resource_not_authorized', '此模型已不可用或未获授权。');
      const requestId = newEntityId();
      const guard = async () => {
        const current = await authenticate(request);
        if (
          current.proof.deviceId !== auth.proof.deviceId ||
          current.proof.generation !== auth.proof.generation
        )
          throw new ResourceError(401, 'device_access_revoked', '设备授权已失效。');
        const member = current.members.find((item) => item.tenant_id === body.tenantId);
        if (!member || !(await deps.canUse({ tenantId: member.tenant_id, userId: member.id })))
          throw new ResourceError(403, 'resource_not_authorized', '企业资源授权已停止。');
      };
      const controller = new AbortController();
      const disconnect = () => {
        if (!reply.raw.writableEnded) controller.abort();
      };
      reply.raw.once('close', disconnect);
      const streaming = request.headers.accept === DEVICE_MODEL_STREAM_TYPE;
      const startedAt = Date.now();
      let firstProgressMs: number | undefined;
      let lastProgressMs: number | undefined;
      const write = (frame: Record<string, unknown>) => {
        controller.signal.throwIfAborted();
        if (reply.raw.destroyed || reply.raw.writableLength > 1_048_576) {
          controller.abort();
          throw new Error('device_model_consumer_disconnected');
        }
        reply.raw.write(`${JSON.stringify(frame)}\n`);
      };
      if (streaming) {
        reply.hijack();
        reply.raw.writeHead(200, {
          'content-type': `${DEVICE_MODEL_STREAM_TYPE}; charset=utf-8`,
          'cache-control': 'no-store, no-transform',
          'x-accel-buffering': 'no'
        });
        reply.raw.flushHeaders();
      }
      // Readers skip blank lines but count them as activity while the model is still thinking.
      const heartbeat = streaming
        ? setInterval(() => {
            if (!reply.raw.destroyed && !reply.raw.writableEnded && !reply.raw.writableNeedDrain)
              reply.raw.write('\n');
          }, MODEL_STREAM_HEARTBEAT_MS)
        : undefined;
      try {
        let dispatched = false;
        const response = await deps.modelCall({
          ...auth.actor,
          modelCatalogId: model.id,
          modelIdentifier: model.modelId,
          generate: {
            transcript: body.transcript,
            tools: body.tools,
            instructions: body.instructions,
            ...(body.outputContinuationProtocol === 'durable-output-v1'
              ? { acceptTruncatedOutput: true }
              : {}),
            ...(body.responseFormat ? { responseFormat: body.responseFormat } : {}),
            stream: streaming,
            ...(streaming
              ? {
                  onDelta: (delta: ModelStreamDelta) => {
                    if (delta.reasoningSummary && !body.displayReasoningSummary) {
                      delta = { ...delta };
                      delete delta.reasoningSummary;
                      if (Object.keys(delta).length === 0) return;
                    }
                    if (
                      delta.reasoningSummary ||
                      delta.text ||
                      delta.reasoning ||
                      delta.toolCall?.arguments ||
                      delta.toolCall?.name ||
                      delta.toolCall?.id
                    ) {
                      lastProgressMs = Date.now() - startedAt;
                      firstProgressMs ??= lastProgressMs;
                    }
                    write({ type: 'delta', delta });
                  }
                }
              : {}),
            signal: controller.signal,
            auditRequestId: requestId,
            beforeDispatch: guard,
            ...(body.inferenceBudget
              ? {
                  callBudget: {
                    maxInputTokens: body.inferenceBudget.maxInputTokens,
                    maxOutputTokens: body.inferenceBudget.maxOutputTokens,
                    inputAccounting: body.inferenceBudget.inputAccounting,
                    ...(body.inferenceBudget.outputReservationTokens === undefined
                      ? {}
                      : {
                          outputReservationTokens: body.inferenceBudget.outputReservationTokens
                        })
                  },
                  beforeInferenceDispatch: async () => {
                    await guard();
                    if (dispatched)
                      throw Object.assign(new Error('connected_model_inference_budget_exhausted'), {
                        code: 'connected_model_inference_budget_exhausted'
                      });
                    dispatched = true;
                  }
                }
              : {})
          }
        });
        await guard();
        const result = {
          requestId,
          response: {
            content: response.content ?? null,
            ...(body.displayReasoningSummary && response.reasoningSummary
              ? { reasoningSummary: response.reasoningSummary }
              : {}),
            ...(response.reasoning !== undefined ? { reasoning: response.reasoning } : {}),
            ...(response.termination ? { termination: response.termination } : {}),
            toolCalls: response.toolCalls ?? [],
            ...(response.usage ? { usage: response.usage } : {})
          },
          receipts: await receipt(auth.proof.accountId, requestId)
        };
        if (!streaming) return result;
        write({ type: 'result', data: result });
      } catch (error) {
        const code = deviceModelErrorCode(error);
        request.log.warn(
          {
            requestId,
            code,
            streaming,
            elapsedMs: Date.now() - startedAt,
            firstProgressMs,
            lastProgressMs
          },
          'Device model call failed'
        );
        if (!streaming) {
          if (error instanceof ResourceError) throw error;
          return reply.code(code === 'provider_timeout' ? 504 : 502).send({ error: { code } });
        }
        if (!controller.signal.aborted && !reply.raw.destroyed) write({ type: 'error', code });
      } finally {
        clearInterval(heartbeat);
        reply.raw.off('close', disconnect);
        if (streaming && !reply.raw.destroyed) reply.raw.end();
      }
      return reply;
    },
    agent: async (request: FastifyRequest) => {
      const body = agentInput.parse(request.body);
      const auth = await authenticate(request);
      const member = auth.members.find((item) => item.tenant_id === body.tenantId);
      if (
        !member ||
        !(await deps.canUse(memberActor(member))) ||
        !(await listEnterpriseMemberAgents(deps, member)).some(
          (item) => item.id === body.resourceId
        )
      )
        throw new ResourceError(403, 'resource_not_authorized', '此智能体已不可用或未获授权。');
      const actor = {
        tenantId: member.tenant_id,
        userId: member.id,
        accountAuthentication: auth.proof
      };
      const launched = await launchAgentRuntimeSession(
        deps.sessions,
        deps.lifecycle,
        actor,
        body.resourceId
      );
      if (!launched.ok) throw new ResourceError(launched.status, launched.code, launched.message);
      const context = z
        .object({ runtimeSessionId: reference, triggerId: reference })
        .parse(launched.view.context);
      const result = await deps.trigger.trigger(
        actor,
        {
          runtimeSessionId: context.runtimeSessionId,
          triggerId: context.triggerId,
          kind: 'manual',
          requestKey: newEntityId(),
          payload: { question: body.prompt }
        },
        async (binding) => {
          if (binding.agentId !== body.resourceId) return false;
          const current = await authenticate(request);
          const live = current.members.find(
            (item) => item.tenant_id === actor.tenantId && item.id === actor.userId
          );
          if (
            !live ||
            current.proof.accountId !== auth.proof.accountId ||
            current.proof.deviceId !== auth.proof.deviceId ||
            current.proof.generation !== auth.proof.generation ||
            !(await deps.canUse(actor))
          )
            return false;
          const release = (await deps.lifecycle.listReleases(actor.tenantId, binding.agentId)).find(
            (item) => item.id === binding.releaseId
          );
          return !!release && mayUseMemberAgentRelease(deps.pool, live, release);
        }
      );
      if (!result.ok) throw new ResourceError(result.status, result.code, result.message);
      return { executionId: result.executionId };
    },
    cancel: async (request: FastifyRequest): Promise<unknown> => handlers.result(request, 'cancel'),
    approval: async (request: FastifyRequest): Promise<unknown> =>
      handlers.result(request, 'approval'),
    result: async (
      request: FastifyRequest,
      action: 'result' | 'cancel' | 'approval' = 'result'
    ) => {
      const decision =
        action === 'approval'
          ? z
              .strictObject({
                executionId: reference,
                callId: reference,
                requestDigest: reference,
                decision: z.enum(['approved', 'rejected'])
              })
              .parse(request.body)
          : null;
      const body = decision ?? z.strictObject({ executionId: reference }).parse(request.body);
      const auth = await authenticate(request);
      const row = (
        await deps.pool.query<{ native_run_id: string; tenant_id: string; created_by: string }>(
          'SELECT native_run_id,tenant_id,created_by FROM agent_executions WHERE id=$1',
          [body.executionId]
        )
      ).rows[0];
      if (
        !row ||
        !auth.members.some(
          (member) => member.id === row.created_by && member.tenant_id === row.tenant_id
        )
      )
        throw new ResourceError(404, 'execution_not_found', '未找到此任务。');
      const run = await deps.ledger.getRun(row.native_run_id);
      const proof = run?.input.principal?.accountAuthentication;
      if (
        !run ||
        proof?.kind !== 'device-resource' ||
        proof.deviceId !== auth.proof.deviceId ||
        proof.generation !== auth.proof.generation
      )
        throw new ResourceError(404, 'execution_not_found', '未找到此设备的任务。');
      if (!(await deps.canUse({ tenantId: row.tenant_id, userId: row.created_by })))
        throw new ResourceError(403, 'resource_not_authorized', '此任务的使用授权已失效。');
      if (decision) {
        if (run.status !== 'running' || run.barrier.active)
          throw new ResourceError(409, 'approval_changed', '任务状态已变化。');
        const bridged = (await deps.bridgedApprovals?.listApprovals(run.id))?.find(
          (item) => item.callId === decision.callId
        );
        const result =
          bridged && deps.bridgedApprovals
            ? await deps.bridgedApprovals.decideApproval({
                ...decision,
                runId: run.id,
                decidedBy: row.created_by,
                now: new Date()
              })
            : await deps.ledger.decideApproval({
                ...decision,
                runId: run.id,
                principal: run.input.principal!,
                now: new Date()
              });
        if (result.outcome === 'refused' || result.outcome === 'rejected')
          throw new ResourceError(409, 'approval_changed', '操作请求已变化，请刷新后重试。');
        deps.kickExecution?.();
        return { outcome: 'decided' };
      }
      if (action === 'cancel') {
        const result = await deps.runs.cancel(run.id, run.driverVersion);
        if (result.outcome === 'rejected')
          throw new ResourceError(409, 'execution_changed', '任务状态已变化，请刷新后重试。');
        await deps.cancelBridgedRun?.(run.id);
        return { executionId: body.executionId, status: result.run.status };
      }
      const receipts = (
        await deps.pool.query(
          `SELECT u.request_id AS "requestId",u.funding_kind AS "fundingKind",u.funding_owner_id AS "fundingOwnerId",
          u.billing_mode AS "billingMode",u.cost_decimal::text AS "costDecimal",u.currency,u.total_tokens AS "totalTokens"
         FROM usage_events u WHERE u.account_id=$1 AND EXISTS (
          SELECT 1 FROM agent_attempts a JOIN agent_calls c ON c.id=a.call_id
          WHERE c.run_id=$2 AND (coalesce(u.logical_request_id,u.request_id)='attempt:'||a.id OR coalesce(u.logical_request_id,u.request_id) LIKE 'attempt:'||a.id||':recovery:%'))`,
          [auth.proof.accountId, run.id]
        )
      ).rows;
      const approvals =
        run.status === 'running' && !run.barrier.active
          ? [
              ...(await deps.ledger.listCalls(run.id))
                .filter(
                  (call) =>
                    call.status === 'intended' &&
                    call.approval?.status === 'pending' &&
                    call.generation === run.leaseGeneration &&
                    call.approval.requestDigest === approvalDigest(run, call)
                )
                .map((call) => ({
                  callId: call.id,
                  name: call.capabilityId,
                  arguments: toolUserArguments(call.input),
                  requestDigest: call.approval!.requestDigest
                })),
              ...((await deps.bridgedApprovals?.listApprovals(run.id)) ?? [])
                .filter(
                  (item) => item.status === 'pending' && Date.parse(item.expiresAt) > Date.now()
                )
                .map((item) => ({
                  callId: item.callId,
                  name: item.toolName,
                  arguments: item.argumentsJson ? JSON.parse(item.argumentsJson) : {},
                  requestDigest: item.argumentsDigest
                }))
            ]
          : [];
      return {
        executionId: body.executionId,
        approvals,
        status: run.status,
        output: run.output,
        failure: run.failure,
        receipts
      };
    }
  };
  for (const action of [
    'catalog',
    'summary',
    'model',
    'conversation',
    'agent',
    'result',
    'cancel',
    'approval'
  ] as const)
    app.post(
      `/api/v1/device-resources/${action}`,
      { bodyLimit: action === 'conversation' ? DEVICE_MODEL_CONVERSATION_BYTES : 65_536 },
      async (request, reply) => {
        if (action === 'catalog') reply.header('cache-control', 'private, no-store');
        try {
          return action === 'conversation'
            ? await handlers.conversation(request, reply)
            : await handlers[action](request);
        } catch (error) {
          if (error instanceof z.ZodError)
            return reply
              .code(400)
              .send({ error: { code: 'invalid_resource_request', message: '资源请求格式无效。' } });
          if (error instanceof ResourceError)
            return reply
              .code(error.statusCode)
              .send({ error: { code: error.code, message: error.message } });
          throw error;
        }
      }
    );
  // Registered only after the host has installed its WebSocket router.
  return () => {
    if (!deps.speech) return;
    const resolveSpeechActor = async (request: FastifyRequest): Promise<AsrActor> => {
      const auth = await authenticate(request);
      const query = request.query as Record<string, unknown>;
      const member = auth.members.find((item) => item.tenant_id === query['tenantId']);
      if (
        !member ||
        typeof query['modelId'] !== 'string' ||
        !(await deps.catalog.getModel(member.tenant_id, query['modelId'])) ||
        !(await deps.canUse({ tenantId: member.tenant_id, userId: member.id }))
      )
        throw new ResourceError(403, 'model_not_authorized', '转写模型未授权。');
      return auth.actor;
    };
    registerAsrStreamRouteAt(app, '/api/v1/device-resources/speech', {
      requireModel: true,
      service: deps.speech.service,
      models: deps.speech.models,
      resolveActor: resolveSpeechActor,
      revalidate: async (request) => {
        await resolveSpeechActor(request);
      }
    });
  };
}
