import type { FastifyRequest } from 'fastify';
import type { CatalogActor, ModelDescriptorRevisionService } from '@keeco/model-gateway';
import type { ModelPublicationSource } from '@keeco/plugins/composition/libraries/publication/model';
import type { Host, HostActor } from './host.js';
import type { ModelCatalogRouteOptions } from './model-catalog.js';
import type { ModelRootSourceAuthority } from './model-store-authority.js';
import type { PlatformRuntime } from './runtime.js';
import type { ProductDomains } from './shared-domains.js';

/**
 * What a host supplies for the model catalog: its catalog service and gateway,
 * who authors a model source, and what it publishes to the store.
 */
export interface HostModels {
  catalog: Omit<ModelCatalogRouteOptions, 'resolveActor' | 'validateGrantSubject' | 'sourceAuthor'>;
  authority: ModelRootSourceAuthority | null;
  publication: {
    source: ModelPublicationSource;
    descriptors: ModelDescriptorRevisionService;
    admin(actor: HostActor): Promise<boolean>;
  } | null;
}

/** The management permission a model catalog route asks for. */
const permissionOf = (request: FastifyRequest) =>
  request.routeOptions.url?.startsWith('/api/v1/model-grants') ? 'model.grant' : 'model.manage';

/** `admin` is the host's judgment of managing shared catalog rows; it never decides ownership. */
function catalogActorOf(
  host: Host,
  admin: (request: FastifyRequest, actor: HostActor) => Promise<boolean>
) {
  return async (request: FastifyRequest): Promise<CatalogActor> => {
    const actor = host.actor(request);
    if (!actor) throw new Error('Model catalog route reached without a signed-in actor');
    const authentication = host.principal(request)?.accountAuthentication;
    return {
      tenantId: actor.tenantId,
      userId: actor.userId,
      ...(authentication ? { accountAuthentication: authentication } : {}),
      admin: await admin(request, actor)
    };
  };
}

/**
 * Supplies the model catalog on a host that has one. Shared catalog rows are
 * managed by whoever the request's management authority names, judged per
 * route at the moment of use.
 */
export async function mountModelCatalog(d: {
  host: Host;
  product: ProductDomains;
  runtime: PlatformRuntime;
  models: HostModels | null;
}) {
  const { host, product, runtime, models } = d;
  if (!models) return {};
  const { authority, publication } = models;
  if (authority && publication)
    product.modelStorePublication({
      source: publication.source,
      descriptors: publication.descriptors,
      authority,
      services: runtime.context.pluginResources,
      current: () => runtime.context.pluginResources,
      actor: catalogActorOf(host, (_request, actor) => publication.admin(actor))
    });
  product.modelCatalog({
    ...models.catalog,
    ...(authority ? { sourceAuthor: authority.author } : {}),
    resolveActor: catalogActorOf(host, async (request) => {
      const manager = host.manager(request);
      return !!manager && host.manages(manager, permissionOf(request));
    })
  });
  return {};
}
