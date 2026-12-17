import { sessionParameters, type SessionParameters } from './catalog/model-parameters.js';
import type { ModelCatalogStore } from './catalog/port.js';
import { syncModelServicePolicy } from './model-service-policy.js';
import {
  connectionModelServiceSetup,
  modelServiceBinding
} from '@keeco/contracts/omniroute/model-service-setup';
import { CatalogError, type ProviderRecord } from './catalog/types.js';
import {
  currentProviderOrFail,
  protocolAllowsProvider,
  resolveAuthorizedModel,
  validateAuthorizedModelBinding,
  type AuthorizedModelBinding,
  type ModelAccessPolicy,
  type ModelPrincipal
} from './resolver.js';

/** A request address, not a persisted model/route entity. Never invent catalog IDs. */
export interface PersonalProviderBinding extends SessionParameters {
  readonly kind: 'personal-provider';
  readonly resourcePrincipal?: ModelPrincipal;
  readonly provider: ProviderRecord;
  readonly model: {
    readonly id: null;
    readonly tenantId: string;
    readonly modelId: string;
    readonly contextLength: null;
    readonly maxOutputTokens: null;
    readonly pricing: null;
    readonly protocolCapabilities: null;
  };
  readonly route: {
    readonly id: null;
    readonly upstreamModelId: string;
    readonly protocol: string;
  };
}

export type AuthorizedNativeBinding = AuthorizedModelBinding | PersonalProviderBinding;

export async function resolveNativeBinding(
  store: ModelCatalogStore,
  policy: ModelAccessPolicy,
  principal: ModelPrincipal,
  identifier: string,
  protocol?: string,
  allowTranslatedCatalog = false
): Promise<AuthorizedNativeBinding> {
  const separator = identifier.indexOf('/');
  if (separator > 0) {
    const explicit = identifier.startsWith('personal/');
    const parts = identifier.slice(separator + 1);
    const split = parts.indexOf('/');
    const providerKey = explicit ? parts.slice(0, split) : identifier.slice(0, separator);
    const upstreamModelId = explicit ? (split > 0 ? parts.slice(split + 1) : '') : parts;
    const subjects = (await policy.subjects?.(principal)) ?? [principal];
    const owned = (
      await Promise.all(
        subjects.map((subject) =>
          store.listProviders(subject.tenantId, { ownerUserId: subject.userId })
        )
      )
    )
      .flat()
      .filter((provider) =>
        explicit ? provider.id === providerKey : provider.providerKey === providerKey
      );
    const providers = [...new Map(owned.map((provider) => [provider.id, provider])).values()];
    if (providers.length > 1)
      throw new CatalogError(
        'modelhub_invalid_request',
        400,
        'Personal provider name is ambiguous'
      );
    const provider = providers[0];
    if (provider) {
      if (
        !upstreamModelId ||
        upstreamModelId.length > 256 ||
        /\s/.test(upstreamModelId) ||
        [...upstreamModelId].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
      )
        throw new CatalogError(
          'modelhub_invalid_request',
          400,
          'An upstream model name is required'
        );
      if (provider.status !== 'active')
        throw new CatalogError('model_route_unavailable', 503, 'Personal provider is disabled');
      if (!provider.credentialRef)
        throw new CatalogError(
          'modelhub_credential_unavailable',
          503,
          'Personal provider credential is unavailable'
        );
      const owner = subjects.find(
        (subject) =>
          subject.tenantId === provider.tenantId && subject.userId === provider.ownerUserId
      )!;
      await syncModelServicePolicy(store, provider.tenantId);
      const route = {
        id: null,
        upstreamModelId,
        protocol: protocol ?? personalProviderProtocol(provider)
      };
      if (
        modelServiceBinding(provider)?.state === 'unavailable' ||
        !protocolAllowsProvider(route.protocol, provider)
      )
        throw new CatalogError(
          'model_route_unavailable',
          503,
          'Personal model service is unavailable'
        );
      return {
        kind: 'personal-provider',
        ...(await sessionParameters(store, provider, route, null)),
        provider,
        ...(owner.tenantId !== principal.tenantId || owner.userId !== principal.userId
          ? { resourcePrincipal: owner }
          : {}),
        model: {
          id: null,
          tenantId: provider.tenantId,
          modelId: identifier,
          contextLength: null,
          maxOutputTokens: null,
          pricing: null,
          protocolCapabilities: null
        },
        route
      };
    }
    if (explicit)
      throw new CatalogError('model_not_authorized', 403, 'Personal provider is unavailable');
  }
  // Exact catalog UUIDs and existing aliases retain the catalog authorization path.
  return resolveAuthorizedModel(
    store,
    policy,
    principal,
    identifier,
    protocol,
    allowTranslatedCatalog
  );
}

export async function validateNativeBinding(
  store: ModelCatalogStore,
  policy: ModelAccessPolicy,
  principal: ModelPrincipal,
  binding: AuthorizedNativeBinding,
  requiredTags?: readonly string[]
): Promise<void> {
  if (!('kind' in binding))
    return validateAuthorizedModelBinding(store, policy, principal, binding, requiredTags);
  const current = await currentProviderOrFail(
    (id) => store.getProvider(binding.provider.tenantId, id),
    binding
  );
  const subjects = (await policy.subjects?.(principal)) ?? [principal];
  if (
    !current.ownerUserId ||
    !subjects.some(
      (subject) => subject.tenantId === current.tenantId && subject.userId === current.ownerUserId
    )
  )
    throw new CatalogError(
      'model_not_authorized',
      403,
      'Personal provider ownership is no longer available'
    );
  // A request admitted under old limits must not transmit after a policy change.
  if (
    ['ownerUserId', 'providerKey', 'rpmLimit', 'tpmLimit', 'spendLimitMicros'].some(
      (key) =>
        current[key as keyof ProviderRecord] !== binding.provider[key as keyof ProviderRecord]
    )
  )
    throw new CatalogError(
      'model_revision_drift',
      409,
      'Personal provider changed before dispatch'
    );
}

/** A known Model service declares its protocol; any other endpoint is read from its address, never a model name. */
function personalProviderProtocol(provider: ProviderRecord): string {
  const declared = connectionModelServiceSetup(provider)?.protocol;
  if (declared) return declared;
  const url = new URL(provider.baseUrl);
  if (url.hostname === 'api.anthropic.com' || /(?:^|\/)anthropic(?:\/|$)/.test(url.pathname))
    return 'anthropic.messages';
  if (url.hostname === 'generativelanguage.googleapis.com') return 'gemini.generate_content';
  return 'openai.chat';
}
