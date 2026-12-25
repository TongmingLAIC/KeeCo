import {
  CatalogError,
  modelParameterCapabilities,
  ProviderCredentialResolver,
  resolveAuthorizedModelById,
  resolveDefaultModelIdentifier,
  resolveNativeBinding,
  type ModelAccessPolicy,
  type ModelCatalogStore,
  type ModelRecord
} from '@keeco/model-gateway/portable';
import { ModelAuthorityError, type ModelAuthority } from '@keeco/agent-runtime';

/**
 * E01 model-gateway adapter, extracted from `adapters.ts` (phase 5d,
 * 2026-10-23) so the mobile trusted bundle can compose the SAME authority
 * without dragging adapters.ts's Node-only siblings (identity's pg reads,
 * agent/skill plugin barrels, the workflow harness) into its closure. The
 * `adapters.ts` re-exports this authority. Catalog models expose a logical
 * routing reference; personal provider references retain their ownership pin.
 */

async function hasFailover(
  store: ModelCatalogStore,
  model: { readonly tenantId: string; readonly id: string | null }
): Promise<boolean> {
  const row = model.id ? await store.getProtocolRouteGraph?.(model.tenantId, model.id) : null;
  const graph = row?.graph as { routing?: { maxAttempts?: unknown } } | null | undefined;
  return Number(graph?.routing?.maxAttempts) > 1;
}

/**
 * Model-gateway adapter: one authorized resolution + the principal's default
 * identifier. Without a credential resolver the adapter REFUSES resolution —
 * a sealed model fact that could never be decrypted must not exist.
 */
export function modelAuthorityOf(
  store: ModelCatalogStore,
  policy: ModelAccessPolicy,
  credentials: ProviderCredentialResolver | null
): ModelAuthority {
  return {
    async resolveAuthorized(
      principal,
      identifier,
      catalogId,
      ingressProtocol,
      useOptionalParameters
    ) {
      if (!credentials)
        throw new ModelAuthorityError(
          'model_unavailable',
          'provider credential authority unavailable; runs are refused rather than executed without decryption'
        );
      try {
        const resolved =
          catalogId == null
            ? await resolveNativeBinding(
                store,
                policy,
                principal,
                identifier,
                ingressProtocol,
                true
              )
            : await resolveAuthorizedModelById(
                store,
                policy,
                principal,
                catalogId,
                ingressProtocol,
                true
              );
        if (catalogId === null && resolved.model.id !== null)
          throw new ModelAuthorityError('model_unavailable', 'Personal provider binding changed');
        credentials.resolve(resolved.provider);
        const enterpriseProvided =
          resolved.model.id !== null &&
          (await policy.isEnterpriseResource?.(resolved.model as ModelRecord)) === true;
        return {
          ...(resolved.model.id
            ? {
                routing: {
                  version: 1 as const,
                  protocol: ingressProtocol ?? resolved.route.protocol
                }
              }
            : {}),
          enterpriseProvided,
          modelOrigin: enterpriseProvided ? 'cloud-enterprise' : policy.personalModelOrigin,
          modelCatalogId: resolved.model.id,
          routeId: resolved.route.id,
          providerId: resolved.provider.id,
          routeProtocol: resolved.route.protocol,
          upstreamModelId: resolved.route.upstreamModelId,
          providerBaseUrl: resolved.provider.baseUrl,
          failover: await hasFailover(store, resolved.model),
          protocolCapabilities: modelParameterCapabilities(
            resolved,
            ingressProtocol,
            useOptionalParameters
          )
        };
      } catch (error) {
        if (error instanceof CatalogError) {
          if (error.code === 'model_not_authorized')
            throw new ModelAuthorityError(
              'model_not_authorized',
              `model ${identifier} is not available to this principal`
            );
          if (error.code === 'modelhub_not_found' || error.code === 'model_route_unavailable')
            throw new ModelAuthorityError(
              'model_unavailable',
              `model ${identifier} has no usable route`
            );
        }
        throw new ModelAuthorityError('authority_failed', 'model authority failed');
      }
    },
    defaultIdentifier(principal) {
      return resolveDefaultModelIdentifier(store, policy, principal);
    }
  };
}
