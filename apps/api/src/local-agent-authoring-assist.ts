import type { FastifyInstance } from 'fastify';
import {
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  resolveAuthorizedModelById,
  type ModelCatalogService,
  type ModelCatalogStore
} from '@keeco/model-gateway';
import { createGovernedAdHocModelCall } from '@keeco/execution-plane';
import {
  ASSIST_DEADLINE_MS,
  registerAgentAuthoringAssistRoutes
} from './agent-authoring-assist.js';
import { isConnectedModel, type LocalConnectedModels } from './local-connected-models.js';

/**
 * Personal-local mounting of the shared ✦ AI 自动创建 route. The route keeps
 * ONE suggestion path; this adapter supplies the LOCAL model authority in
 * place of the PostgreSQL catalog resolver that app.ts wires: the default
 * binding resolves through the SAME default-view the local session surfaces
 * use (saved preference, catalog default, then the owner's connected models),
 * and dispatch runs through the governed ad-hoc gateway — or the connection
 * transport for connected models. Authorization is the local owner-identity
 * check: the personal host has no RBAC verb space, the live owner holds every
 * authoring verb, and a stale session actor never matches.
 */

type LocalAdHocGovernance = Pick<
  Parameters<typeof createGovernedAdHocModelCall>[0],
  'goalBudget' | 'quotaGuard' | 'usageMeter' | 'traceSink' | 'onError' | 'fetchImpl'
>;

export interface LocalAgentAuthoringAssistOptions {
  /** Local SQLite model catalog — the personal host's model authority. */
  readonly catalog: ModelCatalogStore;
  /** Assembled catalog service; source of the saved default-preference view. */
  readonly modelService: ModelCatalogService;
  readonly connectedModels: Pick<LocalConnectedModels, 'defaultView' | 'completeText'>;
  /** Governed ad-hoc call governance (quota guard, usage meter, traces, budget). */
  readonly modelGovernance: LocalAdHocGovernance;
  readonly credentials: ProviderCredentialResolver;
  readonly billingWrap?: Parameters<typeof createGovernedAdHocModelCall>[0]['wrap'];
  /** The live local owner; route identity must match it on every re-check. */
  readonly resolveCurrentActor: () => Promise<{ tenantId: string; userId: string } | null>;
}

export function registerLocalAgentAuthoringAssistRoutes(
  app: FastifyInstance,
  options: LocalAgentAuthoringAssistOptions
): void {
  const policy = new PersonalLocalModelAccessPolicy(options.catalog, async (principal) => [
    principal
  ]);
  const ownerMatches = async (actor: { tenantId: string; userId: string }) => {
    const current = await options.resolveCurrentActor();
    return !!current && current.tenantId === actor.tenantId && current.userId === actor.userId;
  };
  registerAgentAuthoringAssistRoutes(app, {
    resolveActor: async (request) => {
      const actor = request.localActor;
      return actor && (await ownerMatches(actor))
        ? { tenantId: actor.tenantId, userId: actor.userId }
        : null;
    },
    authorize: async (actor) => ownerMatches(actor),
    resolveDefaultModel: async (actor) => {
      const selected = await options.connectedModels.defaultView(
        { ...actor, admin: false },
        options.modelService,
        options.catalog
      );
      if (!selected.available || !selected.effectiveModelId) return null;
      if (isConnectedModel(selected.effectiveModelId))
        return { modelIdentifier: selected.effectiveModelId };
      const binding = await resolveAuthorizedModelById(
        options.catalog,
        policy,
        actor,
        selected.effectiveModelId
      );
      return { modelIdentifier: binding.model.id, ingressProtocol: binding.route.protocol };
    },
    modelCall: async (input) => {
      if (isConnectedModel(input.modelIdentifier)) {
        const turn = [...input.generate.transcript]
          .reverse()
          .find(
            (message): message is { role: 'user'; content: string } =>
              (message as { role?: unknown } | undefined)?.role === 'user' &&
              typeof (message as { content?: unknown } | undefined)?.content === 'string'
          );
        if (!turn) throw new Error('authoring_assist_transcript_unsupported');
        const content = await options.connectedModels.completeText(input, input.modelIdentifier, {
          instruction: (input.generate.instructions ?? []).join('\n'),
          prompt: turn.content,
          signal: input.generate.signal ?? AbortSignal.timeout(ASSIST_DEADLINE_MS),
          ...(input.generate.responseFormat
            ? { responseFormat: input.generate.responseFormat }
            : {}),
          beforeDispatch: async () => {
            await input.generate.beforeDispatch?.({}, input.generate.signal);
          }
        });
        return { content };
      }
      const response = await createGovernedAdHocModelCall({
        ...options.modelGovernance,
        store: options.catalog,
        policy,
        credentials: options.credentials,
        ...(options.billingWrap ? { wrap: options.billingWrap } : {})
      })({
        tenantId: input.tenantId,
        userId: input.userId,
        modelIdentifier: input.modelIdentifier,
        ...(input.ingressProtocol ? { ingressProtocol: input.ingressProtocol } : {}),
        generate: input.generate
      });
      return {
        content: response.content ?? null,
        ...(response.usage
          ? {
              usage: {
                ...(response.usage.promptTokens !== undefined
                  ? { promptTokens: response.usage.promptTokens }
                  : {}),
                ...(response.usage.completionTokens !== undefined
                  ? { completionTokens: response.usage.completionTokens }
                  : {})
              }
            }
          : {})
      };
    }
  });
}
