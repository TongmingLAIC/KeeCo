import type { ModelPublicationPort } from '../../../libraries/publication/model.js';
import { AppStoreError } from '@keeco/plugin-platform/resources';
import { MODEL_DESCRIPTOR_PRODUCER } from '@keeco/model-gateway';
import type { InstallationScope } from '../../../composition/installation-providers.js';
import { ModelPublicationSource } from '../publication.js';

export { ModelPublicationSource, type ModelPublicationAuthority } from '../publication.js';

export interface ModelPublicationServices {
  readonly ModelPublicationSource: typeof ModelPublicationSource;
  attachModelSource(source: ModelPublicationSource): void;
}

export function modelPublication(scope: InstallationScope) {
  let source: ModelPublicationSource | undefined;
  const services: ModelPublicationServices = {
    ModelPublicationSource,
    attachModelSource(value) {
      if (scope.disposed()) throw new AppStoreError('app_store_unavailable');
      if (source && source !== value) throw new AppStoreError('app_store_source_drift');
      source = value;
    }
  };
  return {
    services: services satisfies ModelPublicationPort,
    identity: MODEL_DESCRIPTOR_PRODUCER,
    get source() {
      return source;
    }
  };
}
