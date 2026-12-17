import {
  modelServiceDirectory,
  type ModelServiceRegistration
} from '@keeco/contracts/omniroute/model-service-setup';
import {
  compileModelService,
  type ModelServiceResource
} from '@keeco/model-adapters/model-services/compile';
import { validateModelServiceAdapters } from '@keeco/model-adapters/providers/adapter-sandbox';
import { markModelServicesCurrent } from './model-service-policy.js';

interface ModelServiceComponentContext {
  readonly actor: { readonly tenantId: string };
  readonly acquisitionKey: string;
  readonly component: { readonly kind: string; readonly descriptor: Record<string, unknown> };
}

/**
 * Owns installed `model-service` components: acquiring one compiles the declaration against the
 * protocols this host implements and registers it for the tenant; releasing it unregisters it.
 * Structural, so every host that runs the plugin service supplies the same owner.
 */
export class ModelServiceOwner {
  private readonly held = new Map<string, { tenantId: string; serviceId: string }>();

  async acquire(context: ModelServiceComponentContext) {
    if (context.component.kind !== 'model-service') throw Error('Expected a Model service');
    const tenantId = context.actor.tenantId;
    const registration = compileModelService(
      context.component.descriptor['declaration'] as ModelServiceResource,
      'installed'
    );
    await validateModelServiceAdapters(registration);
    const prior = this.held.get(context.acquisitionKey);
    if (prior && prior.serviceId !== registration.service.id)
      throw Error('Acquisition already holds another Model service');
    this.configure(tenantId, registration.service.id, registration);
    this.held.set(context.acquisitionKey, { tenantId, serviceId: registration.service.id });
    return { resourceId: registration.service.id, acquisitionKey: context.acquisitionKey };
  }

  async release(context: ModelServiceComponentContext) {
    const held = this.held.get(context.acquisitionKey);
    if (!held) return;
    this.configure(held.tenantId, held.serviceId);
    this.held.delete(context.acquisitionKey);
  }

  private configure(tenantId: string, serviceId: string, registration?: ModelServiceRegistration) {
    const installed = modelServiceDirectory
      .installed(tenantId)
      .filter(({ service }) => service.id !== serviceId);
    modelServiceDirectory.configure(tenantId, {
      installed: registration ? [...installed, registration] : installed
    });
    // The platform records the transition after the owner returns; until then this is newer.
    markModelServicesCurrent(tenantId);
  }
}
