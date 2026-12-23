import type { SkillPublicationPort } from '../../../libraries/publication/skill.js';
import {
  ExternalSkillPublicationSource,
  externalSkillPackageAccess
} from '../external-publication.js';
import { AppStoreError, type AppStoreSourceRecord } from '@keeco/plugin-platform/resources';
import { NATIVE_SKILL_PRODUCER } from '@keeco/skills';
import type {
  InstallationScope,
  SessionConsumer
} from '../../../composition/installation-providers.js';
import { SkillInstallationHost, type NativeSkillHost } from '../installation-host.js';
import { SkillPublicationSource } from '../publication.js';

export { SkillPublicationSource, type SkillPublicationAuthority } from '../publication.js';
export { SkillInstallationHost, type NativeSkillHost };
export {
  externalSkillPackageAccess,
  ExternalSkillPublicationSource
} from '../external-publication.js';

export interface SkillPublicationServices {
  readonly SkillPublicationSource: typeof SkillPublicationSource;
  readonly ExternalSkillPublicationSource: typeof ExternalSkillPublicationSource;
  readonly externalSkillPackageAccess: typeof externalSkillPackageAccess;
  attachSkillSource(source: SkillPublicationSource): void;
  verifySkillDependency: SkillPublicationSource['verifyDependency'];
  verifyInstalledSkillDependency: SkillPublicationSource['verifyInstalledDependency'];
  readonly skillHost: SkillInstallationHost | undefined;
  attachSkillHost(host: NativeSkillHost): SkillInstallationHost;
}

export function skillPublication(scope: InstallationScope) {
  let source: SkillPublicationSource | undefined;
  let current: SkillInstallationHost | undefined;
  const services: SkillPublicationServices = {
    SkillPublicationSource,
    ExternalSkillPublicationSource,
    externalSkillPackageAccess,
    attachSkillSource(value) {
      if (scope.disposed()) throw new AppStoreError('app_store_unavailable');
      if (source && source !== value) throw new AppStoreError('app_store_source_drift');
      source = value;
    },
    verifySkillDependency(...args) {
      if (scope.disposed() || !source) throw new AppStoreError('app_store_unavailable');
      return source.verifyDependency(...args);
    },
    verifyInstalledSkillDependency(...args) {
      if (scope.disposed() || !source) throw new AppStoreError('app_store_unavailable');
      return source.verifyInstalledDependency(...args);
    },
    get skillHost() {
      return current;
    },
    attachSkillHost(host) {
      if (scope.disposed() || current || !source) throw new AppStoreError('app_store_unavailable');
      current = new SkillInstallationHost(scope.catalog, scope.installations, source, host);
      current.start();
      return current;
    }
  };
  return {
    services: services satisfies SkillPublicationPort,
    identity: NATIVE_SKILL_PRODUCER,
    get source() {
      return source;
    },
    get current() {
      return current;
    },
    matches({ sourceIdentity }: AppStoreSourceRecord) {
      return sourceIdentity === NATIVE_SKILL_PRODUCER || sourceIdentity === 'external-upload-v1';
    },
    get consumer(): SessionConsumer | undefined {
      const host = current;
      if (!host) return;
      return {
        resolveSelection: async (owner, id) => ({
          skills: await host.resolveSelections(owner, id)
        }),
        resolveSkillInstallation: host.resolveInstallation.bind(host),
        assertSkillInstallation: host.assertInstallation.bind(host)
      };
    }
  };
}
