import type { Principal, AppStoreOwner, AppStoreItem, AppStoreVersion } from '@keeco/contracts';
export interface ModelPublicationAuthority {
  authorize(
    principal: Principal,
    tenantId: string,
    modelId: string,
    owner: AppStoreOwner
  ): Promise<boolean>;
  ownerAvailable(owner: AppStoreOwner, tenantId: string): Promise<boolean>;
}
export interface ModelPublicationSource {
  authorizeResource(
    principal: Principal,
    tenantId: string,
    modelId: string,
    owner: AppStoreOwner
  ): Promise<void>;
  publish(input: {
    principal: Principal;
    owner: AppStoreOwner;
    tenantId: string;
    modelId: string;
    descriptorRevisionId: string;
    idempotencyKey: string;
    visibility: 'owner' | 'public';
  }): Promise<{
    item: AppStoreItem;
    version: AppStoreVersion;
  }>;
}

import type { ModelDescriptorRevisionService } from '@keeco/model-gateway';

import type { AppStoreCatalog } from '@keeco/plugin-platform/resources';
import type {} from '../../composition/slots/resource.provider.js';
export interface ModelPublicationPort {
  readonly ModelPublicationSource: new (
    catalog: AppStoreCatalog,
    descriptors: ModelDescriptorRevisionService,
    authority: ModelPublicationAuthority
  ) => ModelPublicationSource;
  attachModelSource(source: ModelPublicationSource): void;
}
declare module '../../composition/slots/resource.provider.js' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Optional services consumed through this port.
  interface ResourceExtensions extends ModelPublicationPort {}
}
