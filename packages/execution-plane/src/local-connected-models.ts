import {
  DEVICE_MODEL_CONVERSATION_BYTES,
  DeviceModelRequestTooLargeError,
  packetizeDeviceModelConversation,
  PROVIDER_MODEL_CAPABILITIES
} from '@keeco/contracts';
import type { ContextModelCapacity } from '@keeco/agent-protocol';
import { RouteError } from '@keeco/contracts/host-route';
import { CatalogError } from '@keeco/model-gateway/portable';
import { generateWithEmptyCompletionRetry, ProviderHttpError } from '@keeco/model-adapters';
import { verifyConnectionInstance } from './device-authorization.js';
import { assetI18nSchema } from '@keeco/contracts';

import { assetLocalization, compatibleTextSchema, localizedText } from '@keeco/contracts';
import { z } from 'zod';
import { withGoalModelBudget, GoalModelBudgetError } from './goal-model-budget.js';
import type { PersonalLocalModelTargetOptions } from './personal-local-execution.js';
import {
  ModelAuthorityError,
  MODEL_EXECUTION_TIMEOUT_MS,
  modelSemanticDigest,
  validateModelDispatch,
  type ModelStreamDelta,
  type ModelAuthority,
  type ModelClient
} from '@keeco/agent-runtime/portable';
import type {
  AccountConnection,
  OutboundCredentialPort,
  AccountConnections
} from '@keeco/identity/portable';
import type {
  CatalogActor,
  ModelCatalogService,
  ModelCatalogStore,
  ModelView
} from '@keeco/model-gateway/portable';

import { DEVICE_MODEL_STREAM_TYPE, readDeviceModelResponse } from './device-model-stream.js';

const UNSENT = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT'
]);

/** A peer request that failed in transport. Unless it provably never left this
 * device, the peer may have run it. */
function peerFailure(error: unknown, unsent: boolean): unknown {
  if (!(error instanceof Error)) return error;
  if (!(error instanceof TypeError) && !(unsent && error.name === 'TimeoutError')) return error;
  const code = (error.cause as { code?: string } | undefined)?.code ?? '';
  return new ProviderHttpError(
    'provider_unreachable',
    0,
    'provider_unreachable',
    undefined,
    unsent || UNSENT.has(code) ? undefined : false
  );
}

/**
 * Enterprise connected-models registrar (phase 5d enterprise, 2026-10-23),
 * extracted from apps/api/src/local-connected-models.ts so the desktop local
 * host and the mobile trusted host federate the SAME enterprise device-model
 * wire through ONE implementation. The ONLY things that stayed desktop-side
 * are the speech relay rows (`speechModels`/`openSpeech` and the 'all' view
 * merge) — they dial a Node websocket (`@keeco/asr`), a transport the trusted
 * realm does not carry; the Node wrapper subclasses this class to layer them
 * back, so desktop behavior is unchanged. Everything else — availability
 * probing, resolution, authority/client composition, goal-budget wrapping,
 * views and the default-model owner split — is this module, verbatim.
 */

export const connectedResourceSchema = z.object({
  id: z.string(),
  name: z.string().max(200),
  i18n: assetI18nSchema.optional(),
  modelId: z.string(),
  upstreamModelId: z.string().optional(),
  providerName: compatibleTextSchema(200).nullable(),
  providerId: z.string().optional(),
  source: z.object({ id: z.string(), name: z.string(), kind: z.string() }),
  preferred: z.boolean().optional(),
  contextLength: z.number().nullable().optional(),
  maxOutputTokens: z.number().nullable().optional(),
  inferenceBudgetProtocol: z.string().optional(),
  reasoningReplayProtocol: z.string().optional(),
  displayReasoningSummary: z.boolean().optional(),
  outputContinuationProtocol: z.string().optional(),
  pricing: z.record(z.string(), z.unknown()).nullable().optional(),
  modelTypes: z.array(z.string()).optional(),
  modelFeatures: z.array(z.string()).optional(),
  providerCapabilities: z
    .array(z.string())
    .transform((capabilities) =>
      PROVIDER_MODEL_CAPABILITIES.filter((capability) => capabilities.includes(capability))
    )
    .optional(),
  protocolCapabilities: z.unknown().optional()
});
export type ConnectedResource = z.infer<typeof connectedResourceSchema>;
export type ConnectedModel = {
  connection: AccountConnection;
  resource: ConnectedResource;
  identifier: string;
};
export type ConnectedPrincipal = { tenantId: string; userId: string };
export function modelCatalogRouteFailure(error: unknown): RouteError {
  if (error instanceof CatalogError)
    return new RouteError(error.httpStatus, error.code, error.message);
  if (error instanceof ModelAuthorityError)
    return new RouteError(
      error.code === 'model_not_authorized' ? 403 : 409,
      error.code,
      error.message
    );
  throw error;
}

const prefix = 'connected/';
export const isConnectedModel = (identifier: string) => identifier.startsWith(prefix);
// This is an external resource locator, never a local entity ID. Device identity
// pins the authorization generation: reconnecting cannot revive an admitted run.
export const connectedIdentifierOf = (connection: AccountConnection, model: ConnectedResource) =>
  prefix +
  [connection.id, connection.deviceId!, model.source.id, model.id]
    .map(encodeURIComponent)
    .join('/');

/** Federation belongs to the trusted host. No remote provider keys, model rows,
 * memberships or accounts are copied into the personal database. */
export class LocalConnectedModels {
  constructor(
    protected readonly deps: {
      links: Pick<AccountConnections, 'list' | 'finish'>;
      credentials: Pick<OutboundCredentialPort, 'outboundCredentialOf'>;
      actor(): Promise<(ConnectedPrincipal & { ownerId?: string }) | null>;
      fetchImpl?: typeof fetch;
    }
  ) {}

  protected async owner(principal: ConnectedPrincipal) {
    const actor = await this.deps.actor();
    if (
      !actor?.ownerId ||
      actor.tenantId !== principal.tenantId ||
      actor.userId !== principal.userId
    )
      throw new ModelAuthorityError('model_not_authorized', '当前账号不能使用此连接。');
    return { ...actor, ownerId: actor.ownerId };
  }

  protected async request(
    connection: AccountConnection,
    action: string,
    input: unknown,
    signal?: AbortSignal,
    stream?: { onDelta?: (delta: ModelStreamDelta) => void },
    beforeDispatch?: () => Promise<void>
  ) {
    const current = (await this.deps.links.list(connection.ownerId)).find(
      (item) =>
        item.id === connection.id &&
        item.deviceId === connection.deviceId &&
        item.state === 'connected'
    );
    if (!current) throw new ModelAuthorityError('model_not_authorized', 'device_access_revoked');
    await verifyConnectionInstance(current, this.deps.fetchImpl ?? fetch).catch(
      (error: unknown) => {
        throw peerFailure(error, true);
      }
    );
    const credential = await this.deps.credentials.outboundCredentialOf(current.targetScope);
    if (
      credential?.kind !== 'ok' ||
      new URL(credential.baseUrl).href !== new URL(current.baseUrl).href
    )
      throw new ModelAuthorityError('model_not_authorized', '企业设备授权已失效。');
    const idle = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () =>
          idle.abort(
            new ProviderHttpError('provider_timeout', 0, 'provider_timeout', undefined, false)
          ),
        180_000
      );
      idleTimer.unref?.();
    };
    if (stream) touch();
    const active = AbortSignal.any([
      AbortSignal.timeout(
        stream ? MODEL_EXECUTION_TIMEOUT_MS : action === 'conversation' ? 180_000 : 15_000
      ),
      idle.signal,
      ...(signal ? [signal] : [])
    ]);
    try {
      await beforeDispatch?.();
      active.throwIfAborted();
      const response = await (this.deps.fetchImpl ?? fetch)(
        `${current.baseUrl}/api/v1/device-resources/${action}`,
        {
          method: 'POST',
          redirect: 'error',
          signal: active,
          headers: {
            'content-type': 'application/json',
            ...(stream ? { accept: DEVICE_MODEL_STREAM_TYPE } : {}),
            authorization: `Bearer ${credential.deviceKey}`
          },
          body: JSON.stringify(
            action === 'conversation' ? packetizeDeviceModelConversation(input) : input
          )
        }
      ).catch((error: unknown) => {
        throw active.aborted ? error : peerFailure(error, action !== 'conversation');
      });
      if (response.status === 401) {
        await this.deps.links.finish(current);
        throw new ModelAuthorityError('model_not_authorized', 'device_access_revoked');
      }
      if (response.status === 413) throw new DeviceModelRequestTooLargeError();
      // Provider failures use a safe error envelope under 502/504. Read it
      // through the same bounded parser as streaming errors, without revoking
      // the person's still-valid device connection on an upstream 401.
      if (!response.ok && response.status !== 502 && response.status !== 504)
        throw new ModelAuthorityError(
          response.status === 403 ? 'model_not_authorized' : 'model_unavailable',
          response.status === 403 ? 'connected_model_not_authorized' : 'connected_model_unavailable'
        );
      return await readDeviceModelResponse(response, {
        signal: active,
        onProgress: touch,
        ...(stream?.onDelta ? { onDelta: stream.onDelta } : {}),
        assertCurrent: async () => {
          if (
            !(await this.deps.links.list(current.ownerId)).some(
              (item) =>
                item.id === current.id &&
                item.deviceId === current.deviceId &&
                item.state === 'connected'
            )
          )
            throw new ModelAuthorityError('model_not_authorized', 'device_access_revoked');
        }
      });
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
    }
  }

  async list(
    principal: ConnectedPrincipal,
    onUnavailable?: (connection: AccountConnection, error: unknown) => void
  ): Promise<ConnectedModel[]> {
    const actor = await this.owner(principal);
    const connections = (await this.deps.links.list(actor.ownerId)).filter(
      (item) => item.state === 'connected'
    );
    const lists = await Promise.all(
      connections.map(async (connection) => {
        try {
          const catalog = z
            .object({ accountId: z.string(), models: z.array(connectedResourceSchema) })
            .parse(await this.request(connection, 'catalog', {}));
          if (catalog.accountId !== connection.accountId) return [];
          return catalog.models.map((model) => ({
            connection,
            resource: model,
            identifier: connectedIdentifierOf(connection, model)
          }));
        } catch (error) {
          onUnavailable?.(connection, error);
          // An unavailable connection must not take the person's local models away.
          // Actual dispatch resolves the exact connection and fails closed below.
          return [];
        }
      })
    );
    return lists.flat();
  }

  private async resolve(principal: ConnectedPrincipal, identifier: string) {
    let offline: unknown;
    const model = (
      await this.list(principal, (connection, error) => {
        if (
          identifier.startsWith(`${prefix}${encodeURIComponent(connection.id)}/`) &&
          error instanceof ProviderHttpError &&
          error.code === 'provider_unreachable'
        )
          offline = error;
      })
    ).find((item) => item.identifier === identifier);
    if (!model && offline) throw offline;
    if (!model)
      throw new ModelAuthorityError(
        'model_not_authorized',
        '所选企业模型不可用，请检查设备授权或选择其他模型。'
      );
    return model;
  }

  private semantics(model: ConnectedModel) {
    return {
      enterpriseProvided: model.resource.source.kind === 'organization',
      modelOrigin:
        model.resource.source.kind === 'organization'
          ? ('cloud-enterprise' as const)
          : ('cloud-personal' as const),
      modelCatalogId: null,
      routeId: null,
      providerId: model.connection.id,
      routeProtocol: 'keeco.device-model',
      upstreamModelId: model.resource.upstreamModelId ?? model.resource.modelId,
      providerBaseUrl: model.connection.baseUrl,
      protocolCapabilities: model.resource.protocolCapabilities
    };
  }

  private description(model: ConnectedModel) {
    const identifier = model.identifier;
    return {
      identifier,
      fingerprint: modelSemanticDigest({ identifier, ...this.semantics(model) }),
      contextWindowTokens: model.resource.contextLength ?? 0,
      modelOutputTokens: model.resource.maxOutputTokens ?? 0,
      inferenceBudgetProtocol: model.resource.inferenceBudgetProtocol ?? null
    };
  }

  /** Live authorized semantics for auxiliary inference; never a local catalog row. */
  async describe(principal: ConnectedPrincipal, identifier: string) {
    return this.description(await this.resolve(principal, identifier));
  }

  /** Live planning facts for history reduction. */
  async capacity(
    principal: ConnectedPrincipal,
    identifier: string
  ): Promise<ContextModelCapacity | null> {
    const { resource } = await this.resolve(principal, identifier);
    return {
      modelId: null,
      routeId: null,
      protocol: 'keeco.device-model',
      upstreamModelId: resource.upstreamModelId ?? resource.modelId,
      contextWindowTokens: resource.contextLength ?? null,
      maxOutputTokens: resource.maxOutputTokens ?? null,
      ...(resource.reasoningReplayProtocol === 'assistant-reasoning-v1'
        ? {}
        : { assistantReasoning: 'omit' as const }),
      maxRequestBytes: DEVICE_MODEL_CONVERSATION_BYTES
    };
  }

  async describeAll(principal: ConnectedPrincipal) {
    return (await this.list(principal)).map((model) => ({
      name: model.resource.name,
      ...this.description(model)
    }));
  }

  authority(local: ModelAuthority, store: ModelCatalogStore): ModelAuthority {
    return {
      defaultIdentifier: async (principal) => {
        const identifier = await local.defaultIdentifier(principal);
        if (identifier || (await store.getCatalogDefault(principal.tenantId))) return identifier;
        return (
          (await this.list(principal)).find((item) => item.resource.preferred)?.identifier ?? null
        );
      },
      resolveAuthorized: async (principal, identifier, catalogId, ...options) => {
        if (!isConnectedModel(identifier))
          return local.resolveAuthorized(principal, identifier, catalogId, ...options);
        if (catalogId != null)
          throw new ModelAuthorityError('model_not_authorized', '企业模型引用不匹配。');
        return this.semantics(await this.resolve(principal, identifier));
      }
    };
  }

  private remote(model: ConnectedModel): ModelClient {
    return {
      id: 'connected-model-conversation',
      generate: async (request) => {
        if (request.callBudget && model.resource.inferenceBudgetProtocol !== 'single-inference-v1')
          throw new GoalModelBudgetError('goal_token_budget_unverifiable');
        await validateModelDispatch(request);
        // Text/tool context from THIS conversation only. Local attachment/provider
        // references cannot be resolved by the cloud and must never be silently dropped.
        const transcript = request.transcript.map((message) => {
          if (message.contentParts?.some((part) => part.type !== 'text'))
            throw new Error('connected_model_media_unsupported');
          return {
            role: message.role,
            content:
              message.contentParts
                ?.map((part) => (part.type === 'text' ? part.text : ''))
                .join('\n') ?? message.content,
            ...(message.toolCallId ? { toolCallId: message.toolCallId } : {}),
            ...(message.toolName ? { toolName: message.toolName } : {}),
            ...(message.toolCalls ? { toolCalls: message.toolCalls } : {}),
            // Older peers retain the text/tool protocol. Do not send fields
            // they did not negotiate or mix reasoning into visible text.
            ...(message.role === 'assistant' &&
            message.reasoning !== undefined &&
            model.resource.reasoningReplayProtocol === 'assistant-reasoning-v1'
              ? { reasoning: message.reasoning }
              : {})
          };
        });
        await request.beforeInferenceDispatch?.(request, request.signal);
        const result = z
          .object({
            response: z.object({
              content: z.string().nullable(),
              reasoning: z.string().optional(),
              reasoningSummary: z.string().optional(),
              termination: z.literal('max-tokens').optional(),
              toolCalls: z.array(
                z.object({ id: z.string(), name: z.string(), arguments: z.string() })
              ),
              usage: z
                .object({
                  promptTokens: z.number(),
                  completionTokens: z.number(),
                  totalTokens: z.number()
                })
                .optional()
            })
          })
          .parse(
            await this.request(
              model.connection,
              'conversation',
              {
                tenantId: model.resource.source.id,
                resourceId: model.resource.id,
                transcript,
                tools: request.tools,
                instructions: request.instructions ?? [],
                ...(model.resource.displayReasoningSummary
                  ? { displayReasoningSummary: true }
                  : {}),
                ...(request.acceptTruncatedOutput &&
                model.resource.outputContinuationProtocol === 'durable-output-v1'
                  ? { outputContinuationProtocol: 'durable-output-v1' }
                  : {}),
                ...(request.responseFormat ? { responseFormat: request.responseFormat } : {}),
                ...(request.callBudget
                  ? {
                      inferenceBudget: {
                        ...request.callBudget,
                        protocol: 'single-inference-v1'
                      }
                    }
                  : {})
              },
              request.signal,
              request.stream
                ? { ...(request.onDelta ? { onDelta: request.onDelta } : {}) }
                : undefined,
              () => validateModelDispatch(request, request.signal)
            )
          );
        // The native session driver persists the normal response and tool calls.
        // No parallel temporary result pane or alternative conversation store.
        return {
          content: result.response.content,
          ...(result.response.termination ? { termination: result.response.termination } : {}),
          ...(result.response.reasoningSummary
            ? { reasoningSummary: result.response.reasoningSummary }
            : {}),
          ...(result.response.reasoning !== undefined
            ? { reasoning: result.response.reasoning }
            : {}),
          toolCalls: result.response.toolCalls,
          ...(result.response.usage ? { usage: result.response.usage } : {})
        };
      }
    };
  }

  /** Auxiliary app inference keeps the parent goal but gets an independent audit identity.
   * No synthetic native dispatch or provider credential crosses the app boundary. */
  async generateAuxiliary(
    principal: ConnectedPrincipal,
    identifier: string,
    fingerprint: string,
    request: Omit<Parameters<ModelClient['generate']>[0], 'invocation'>,
    origin: import('@keeco/agent-protocol').InvocationContext,
    governance: NonNullable<PersonalLocalModelTargetOptions['governance']>,
    callBudget: 'enforced' | 'advisory' = 'enforced'
  ) {
    if (
      origin.principal.subjectKind !== 'user' ||
      origin.principal.tenantId !== principal.tenantId ||
      origin.principal.subjectId !== principal.userId
    )
      throw new Error('connected_model_user_required');
    return generateWithEmptyCompletionRetry(async (request) => {
      const model = await this.resolve(principal, identifier);
      if (this.description(model).fingerprint !== fingerprint)
        throw new ModelAuthorityError('model_not_authorized', '企业模型授权已变化，请重新发送。');
      const remote = this.remote(model);
      if (governance.goalBudget && (await governance.goalBudget(origin))) {
        const reservations = governance.quotaGuard.reservations;
        if (!reservations || model.resource.inferenceBudgetProtocol !== 'single-inference-v1')
          throw new GoalModelBudgetError('goal_token_budget_unverifiable');
        return withGoalModelBudget(
          remote,
          {
            model: {
              contextLength: model.resource.contextLength ?? null,
              maxOutputTokens: model.resource.maxOutputTokens ?? null
            }
          },
          { origin, resolve: governance.goalBudget, reservations, singleInferencePeer: true }
        ).generate(request);
      }
      return remote.generate(
        callBudget === 'advisory' ? this.withEnforceableBudget(model, request) : request
      );
    }, request);
  }

  /** A host's own cost cap on maintenance inference is not a goal limit: a peer
   * that cannot enforce it still performs the one bounded request. */
  private withEnforceableBudget<T extends { callBudget?: unknown }>(
    model: ConnectedModel,
    request: T
  ): T {
    if (model.resource.inferenceBudgetProtocol === 'single-inference-v1') return request;
    const { callBudget: _unenforceable, ...unbounded } = request;
    return unbounded as T;
  }

  /** Host-owned session maintenance has no run to charge. It keeps the live
   * grant and sealed-identity checks and performs exactly one inference. */
  async generateMaintenance(
    principal: ConnectedPrincipal,
    identifier: string,
    fingerprint: string | undefined,
    request: Omit<Parameters<ModelClient['generate']>[0], 'invocation'>
  ) {
    const model = await this.resolve(principal, identifier);
    const current = this.description(model).fingerprint;
    if (fingerprint !== undefined && fingerprint !== current)
      throw new ModelAuthorityError('model_not_authorized', '企业模型授权已变化，请重新发送。');
    return {
      ...(await this.remote(model).generate(this.withEnforceableBudget(model, request))),
      modelFingerprint: current
    };
  }

  client(
    local: ModelClient,
    governance?: PersonalLocalModelTargetOptions['governance']
  ): ModelClient {
    const client: ModelClient = {
      id: 'personal-and-connected-models',
      generate: async (request) => {
        const invocation = request.invocation;
        if (!invocation?.modelIdentifier || !isConnectedModel(invocation.modelIdentifier))
          return local.generate(request);
        if (invocation.principal.subjectKind !== 'user')
          throw new Error('connected_model_user_required');
        const principal = {
          tenantId: invocation.principal.tenantId,
          userId: invocation.principal.subjectId
        };
        const model = await this.resolve(principal, invocation.modelIdentifier);
        if (
          invocation.modelSemanticDigest !==
          modelSemanticDigest({ identifier: model.identifier, ...this.semantics(model) })
        )
          throw new ModelAuthorityError('model_not_authorized', '企业模型授权已变化，请重新发送。');
        const remote = this.remote(model);
        if (governance?.goalBudget && (await governance.goalBudget(invocation))) {
          const reservations = governance.quotaGuard.reservations;
          if (model.resource.inferenceBudgetProtocol !== 'single-inference-v1' || !reservations)
            throw new GoalModelBudgetError('goal_token_budget_unverifiable');
          // A local token count does not prove the remote provider's input size.
          // Reserve its advertised capacity until the remote usage receipt arrives.
          const boundedRequest = { ...request };
          delete boundedRequest.contextBudget;
          return withGoalModelBudget(
            remote,
            {
              model: {
                contextLength: model.resource.contextLength ?? null,
                maxOutputTokens: model.resource.maxOutputTokens ?? null
              }
            },
            { resolve: governance.goalBudget, reservations, singleInferencePeer: true }
          ).generate(boundedRequest);
        }
        return remote.generate(request);
      }
    };
    return {
      id: client.id,
      generate: (request) => {
        if (!isConnectedModel(request.invocation?.modelIdentifier ?? ''))
          return local.generate(request);
        // Native Session owns retries and preserves the partial receipt when the call fails.
        if (request.streamToolDeclarations) return client.generate(request);
        // Each terminal-failure retry re-resolves grants, checks the sealed
        // binding and allocates its own goal reservation. The remote endpoint
        // still executes exactly one inference per authorized request.
        return generateWithEmptyCompletionRetry(client.generate, request);
      }
    };
  }

  /** Text-only background work uses the same live account, grant and resource checks. */
  async completeText(
    principal: ConnectedPrincipal,
    identifier: string,
    input: {
      instruction: string;
      prompt: string;
      signal: AbortSignal;
      responseFormat?: 'json_object';
      beforeDispatch?: () => Promise<void>;
    }
  ): Promise<string | null> {
    const model = await this.resolve(principal, identifier);
    const result = z.object({ response: z.object({ content: z.string().nullable() }) }).parse(
      await this.request(
        model.connection,
        'conversation',
        {
          tenantId: model.resource.source.id,
          resourceId: model.resource.id,
          transcript: [{ role: 'user', content: input.prompt }],
          tools: [],
          ...(input.responseFormat ? { responseFormat: input.responseFormat } : {}),
          instructions: [input.instruction]
        },
        input.signal,
        undefined,
        input.beforeDispatch
      )
    );
    return result.response.content;
  }

  /**
   * Authorized catalog rows for this principal's connected models. The
   * operation parameter keeps the desktop call sites' shape; THIS portable
   * registrar answers both values with the language rows it owns — the
   * speech-relay rows for 'all' exist only where a speech transport does
   * (the Node wrapper subclasses this method to merge them). The trusted
   * mobile host has no speech relay and asks for language rows only.
   */
  async views(
    principal: ConnectedPrincipal,
    operation: 'language' | 'all' = 'language'
  ): Promise<ModelView[]> {
    void operation;
    return (await this.list(principal)).map(({ connection, resource: model, identifier }) => ({
      enterpriseProvided: model.source.kind === 'organization',
      modelAccessSource: model.source.kind === 'organization' ? 'enterprise' : 'account-authorized',
      modelOrigin: model.source.kind === 'organization' ? 'cloud-enterprise' : 'cloud-personal',
      id: model.id,
      tenantId: model.source.id,
      providerId: model.providerId ?? connection.id,
      ownerUserId: null,
      modelId: identifier,
      legacyModelIds: [],
      upstreamModelId: model.modelId,
      upstreamModelName: null,
      baseModelName: null,
      ...assetLocalization(model),
      name: assetLocalization(model).name ?? model.modelId,
      modelVendor: null,
      providerName: localizedText(model.providerName ?? undefined) || model.source.name,
      modelTypes: model.modelTypes ?? ['text'],
      modelFeatures: (model.modelFeatures ?? []).filter((feature) => feature === 'tools'),
      ...(model.providerCapabilities?.length
        ? {
            providerCapabilities: model.providerCapabilities.filter(
              (capability) =>
                capability === 'text-input' ||
                capability === 'text-output' ||
                capability === 'tools'
            )
          }
        : {}),
      // This transport currently carries text/tool turns; provider generation
      // controls are not advertised until their sealed protocol is supported.
      protocolCapabilities: {},
      webSearchEnabled: false,
      contextLength: model.contextLength ?? null,
      maxOutputTokens: model.maxOutputTokens ?? null,
      modelSource: 'enterprise',
      pricing: model.pricing ?? null,
      status: 'enabled',
      createdAt: '',
      updatedAt: ''
    }));
  }

  async defaultView(actor: CatalogActor, service: ModelCatalogService, store: ModelCatalogStore) {
    const local = await service.defaultPreferenceView(actor);
    if (
      local.available ||
      (local.defaultModelId !== 'auto' && !isConnectedModel(local.defaultModelId))
    )
      return local;
    if (local.defaultModelId === 'auto' && (await store.getCatalogDefault(actor.tenantId)))
      return local;
    const models = await this.list({ tenantId: actor.tenantId, userId: actor.userId! });
    const chosen =
      local.defaultModelId === 'auto'
        ? models.find((item) => item.resource.preferred)
        : models.find((item) => item.identifier === local.defaultModelId);
    return {
      defaultModelId: local.defaultModelId,
      effectiveModelId: chosen?.identifier ?? null,
      displayName: chosen ? chosen.resource.name : local.displayName,
      ...(chosen
        ? {
            modelAccessSource:
              chosen.resource.source.kind === 'organization'
                ? ('enterprise' as const)
                : ('account-authorized' as const),
            modelOrigin:
              chosen.resource.source.kind === 'organization'
                ? ('cloud-enterprise' as const)
                : ('cloud-personal' as const)
          }
        : {}),
      i18n: chosen?.resource.i18n
        ? {
            defaultLocale: chosen.resource.i18n.defaultLocale,
            translations: Object.fromEntries(
              Object.entries(chosen.resource.i18n.translations).map(([locale, messages]) => [
                locale,
                {
                  ...messages,
                  ...(messages.name?.trim() ? { displayName: messages.name } : {})
                }
              ])
            )
          }
        : local.i18n,
      available: Boolean(chosen)
    };
  }

  async saveDefault(actor: CatalogActor, identifier: string, store: ModelCatalogStore) {
    const model = await this.resolve(
      { tenantId: actor.tenantId, userId: actor.userId! },
      identifier
    );
    return store.savePreference({
      tenantId: actor.tenantId,
      userId: actor.userId!,
      modelScope: 'personal',
      defaultModelId: identifier,
      defaultModelName: assetLocalization(model.resource).name ?? identifier
    });
  }
}
