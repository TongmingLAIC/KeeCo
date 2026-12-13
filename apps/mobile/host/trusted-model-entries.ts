import { ModelAuthorityError } from '@keeco/agent-runtime/portable';
import { RouteError } from '@keeco/contracts/host-route';
import { trustedRouteEntry } from './trusted-route-entry.js';
import { isConnectedModel } from '@keeco/execution-plane/portable';
import {
  CatalogError,
  availableModelsRoute,
  defaultModelRoute,
  modelCheckRoute,
  saveDefaultModelRoute,
  type CatalogActor,
  type ModelCatalogRouteContext,
  type ModelCheckRouteContext
} from '@keeco/model-gateway/portable';
import {
  nativeRuntimeModeReadiness,
  runtimeModesRoute,
  type RuntimeModeRouteContext
} from '@keeco/plugins/agents';

import { TrustedEntryFailure, type TrustedEntryHandler } from './trusted-engine-core.js';
import type { TrustedChatServices } from './trusted-chat-entries.js';
import type { TrustedLocalOwnerView } from './trusted-entries.js';

/** Narrowing guard for the typed refusal crossing a facts computation. */
const isModelRefusal = (value: unknown): value is TrustedModelRefusal =>
  isObject(value) && value['ok'] === false;

/**
 * The live owner principal every model entry scopes by: derived from the
 * revalidated session, never caller-supplied. `actor` is the SAME non-admin
 * CatalogActor the desktop model routes resolve.
 */
interface ModelOwnerPrincipal {
  ownerId: string;
  tenantId: string;
  userId: string;
  actor: CatalogActor;
}

/** The live capability facts the readiness entries share. */
interface ExecutionFacts {
  owner: ModelOwnerPrincipal;
  catalogRows: number;
  connectedRows: number;
  fetchPresent: boolean;
}

export const trustedBuiltInAgent = { id: 'keeco-agent', name: 'KeeCo Agent' } as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function failInvalid(detail: string): never {
  throw new TrustedEntryFailure('trusted_payload_invalid', detail);
}

/**
 * The model domain's typed refusal — desktop route parity. Like the
 * connection lane's refusals, it crosses as the entry's OWN result (never a
 * generic `trusted_entry_failed` throw) so the transport answers the SAME
 * status and code the desktop model routes do.
 */
interface TrustedModelRefusal {
  ok: false;
  code: string;
  status: number;
  message: string;
}

/**
 * The service's/registrar's OWN verdict, crossed as that typed refusal
 * result: CatalogError keeps its own status+code; a ModelAuthority failure is
 * an authorization verdict (403) or an availability conflict (409). Anything
 * else propagates unchanged — the entry invents no policy.
 */
function refusalOf(error: unknown): TrustedModelRefusal {
  if (error instanceof ModelAuthorityError) {
    return {
      ok: false,
      code: error.code,
      status: error.code === 'model_not_authorized' ? 403 : 409,
      message: error.message
    };
  }
  if (error instanceof CatalogError) {
    return { ok: false, code: error.code, status: error.httpStatus, message: error.message };
  }
  throw error;
}

/**
 * Builds the authorized-model entry handlers. `services` is a GETTER (the
 * engine may suspend/close between calls; the core refuses calls while not
 * initialized); `resolveOwner` revalidates the live session on every call —
 * the same authority `owner.current` uses.
 */
export function buildTrustedModelEntries(
  services: () => TrustedChatServices,
  resolveOwner: () => Promise<TrustedLocalOwnerView | null>
): Map<string, TrustedEntryHandler> {
  const requireOwner = async () => {
    const localOwner = await resolveOwner();
    if (localOwner === null) {
      throw new TrustedEntryFailure(
        'trusted_entry_failed',
        'no live local owner session; bootstrap first'
      );
    }
    if (localOwner.scope === null) {
      throw new TrustedEntryFailure(
        'trusted_entry_failed',
        'the local owner has no user scope; the model entries require one'
      );
    }
    return {
      ownerId: localOwner.ownerId,
      tenantId: localOwner.scope.tenantId,
      userId: localOwner.scope.userId,
      actor: {
        tenantId: localOwner.scope.tenantId,
        userId: localOwner.scope.userId,
        admin: false
      } as const
    };
  };

  /**
   * The live capability facts `runtime.modes` and `agent.catalog` share —
   * desktop's exact readiness inputs (authorized execution catalog OR live
   * connected models), plus the realm's fetch facility, which the desktop
   * host always has and a trusted realm may not. A typed catalog/authority
   * failure crosses as the refusal result (same rule as the read entries).
   */
  const executionFacts = async (): Promise<ExecutionFacts | TrustedModelRefusal> => {
    const owner = await requireOwner();
    const chat = services();
    let catalogRows: number;
    try {
      catalogRows = (
        await chat.stores.catalogService.listModelsForUser(owner.actor, 'execution', 'language')
      ).length;
    } catch (error) {
      return refusalOf(error);
    }
    let connectedRows = 0;
    if (chat.connectedModels !== null) {
      try {
        connectedRows = (
          await chat.connectedModels.list({
            tenantId: owner.tenantId,
            userId: owner.userId
          })
        ).length;
      } catch (error) {
        return refusalOf(error);
      }
    }
    return {
      owner,
      catalogRows,
      connectedRows,
      fetchPresent: typeof (globalThis as { fetch?: unknown }).fetch === 'function'
    };
  };

  const invalid = {
    ok: false as const,
    status: 400,
    code: 'modelhub_invalid_request',
    message: 'Request body failed validation'
  };
  const catalogContext = async (): Promise<ModelCatalogRouteContext> => {
    const owner = await requireOwner();
    const chat = services();
    const connected = chat.connectedModels;
    const principal = { tenantId: owner.tenantId, userId: owner.userId };
    return {
      actor: { ...owner.actor, managementScope: 'own' },
      service: chat.stores.catalogService,
      ...(connected
        ? {
            connected: {
              list: (operation) => connected.views(principal, operation),
              defaultView: () =>
                connected.defaultView(owner.actor, chat.stores.catalogService, chat.stores.catalog),
              // The registrar resolves the live connection, so a revoked one is refused.
              saveDefault: (identifier) =>
                connected.saveDefault(owner.actor, identifier, chat.stores.catalog)
            }
          }
        : {})
    };
  };
  const catalogMount = { invalid, failure: refusalOf, context: catalogContext };
  const optionalObject = {
    safeParse: (raw: unknown) =>
      raw === null || raw === undefined
        ? { success: true as const, data: {} }
        : isObject(raw)
          ? { success: true as const, data: raw }
          : { success: false as const }
  };
  const modelCatalog = trustedRouteEntry(availableModelsRoute, {
    ...catalogMount,
    payload: optionalObject
  });
  const modelDefaultGet = trustedRouteEntry(defaultModelRoute, {
    ...catalogMount,
    payload: optionalObject
  });
  const modelDefaultSave = trustedRouteEntry(saveDefaultModelRoute, {
    ...catalogMount,
    payload: optionalObject
  });

  const modelCheck = trustedRouteEntry<ModelCheckRouteContext>(modelCheckRoute, {
    payload: {
      safeParse: (raw) => ({ success: true, data: isObject(raw) ? raw : {} })
    },
    invalid,
    failure: refusalOf,
    async context() {
      const owner = await requireOwner();
      const connected = services().connectedModels;
      return {
        caller: [owner.ownerId, owner.tenantId, owner.userId],
        defaults: async () => defaultModelRoute.handler(await catalogContext()),
        // An enterprise model is governed by its connection. This host has no
        // quota, usage or trace authority for a personal provider call.
        checker: (identifier) =>
          isConnectedModel(identifier) && connected
            ? async (signal) => {
                await connected.completeText(
                  { tenantId: owner.tenantId, userId: owner.userId },
                  identifier,
                  {
                    instruction: 'Reply with OK only.',
                    prompt: 'Check model availability.',
                    signal
                  }
                );
              }
            : null
      };
    }
  });

  const runtimeModes = trustedRouteEntry<RuntimeModeRouteContext>(runtimeModesRoute, {
    payload: optionalObject,
    invalid: { ok: false, status: 400, code: 'invalid_request', message: 'Invalid request' },
    failure: refusalOf,
    async context() {
      const owner = await resolveOwner();
      if (!owner?.scope) throw new RouteError(401, 'E100002', 'Authentication required');
      return {
        tenantId: owner.scope.tenantId,
        userId: owner.scope.userId,
        async readiness() {
          const facts = await executionFacts();
          if (isModelRefusal(facts)) throw new RouteError(facts.status, facts.code, facts.message);
          return nativeRuntimeModeReadiness(
            facts.fetchPresent && (facts.catalogRows > 0 || facts.connectedRows > 0)
          );
        }
      };
    }
  });

  /**
   * The native agent catalog: the ONE built-in agent this runtime itself
   * executes, with `missing` computed from the same live facts the runtime
   * modes use — never asserted, never a second mobile agent authority.
   */
  const agentCatalog: TrustedEntryHandler = async (payload) => {
    if (payload !== null && payload !== undefined) {
      failInvalid('agent.catalog takes no payload');
    }
    const facts = await executionFacts();
    if (isModelRefusal(facts)) return facts;
    const missing: string[] = [];
    if (facts.catalogRows === 0 && facts.connectedRows === 0) {
      missing.push('model_configuration');
    }
    if (!facts.fetchPresent) {
      missing.push('model_transport');
    }
    return {
      agents: [
        {
          ...trustedBuiltInAgent,
          description: '内置 KeeCo 智能体，运行在本机受信执行域',
          builtIn: true,
          executionAvailable: missing.length === 0,
          missing
        }
      ]
    };
  };

  return new Map<string, TrustedEntryHandler>([
    ['model.catalog', modelCatalog],
    ['model.check', modelCheck],
    ['model.default.get', modelDefaultGet],
    ['model.default.save', modelDefaultSave],
    ['runtime.modes', runtimeModes],
    ['agent.catalog', agentCatalog]
  ]);
}
